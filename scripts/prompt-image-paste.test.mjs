import test from "node:test";
import assert from "node:assert/strict";
import { hasPromptImageTarget, pastedImageFiles, readPastedImage } from "../src/lib/prompt-image-paste.ts";

const image = new File(["pixels"], "capture.png", { type: "image/png" });
const text = new File(["- a bullet"], "tasks.md", { type: "text/markdown" });
const fromFile = file => ({ kind: "file", type: file.type, getAsFile: () => file });

test("paste uses the event's ordered image files, once each, without mistaking text for an image", () => {
  const second = new File(["pixels"], "screenshot.JPG");
  const files = [image, text, second];
  assert.deepEqual(pastedImageFiles({ files, items: files.map(fromFile) }), [image, second]);
  assert.deepEqual(pastedImageFiles({ files: [], items: files.map(fromFile) }), [image, second]);
  assert.deepEqual(pastedImageFiles({ files: [text], items: [
    { kind: "string", type: "text/html", getAsFile: () => assert.fail("Cannot convert HTML to an attachment") },
    { kind: "file", type: "image/png", getAsFile: () => null },
  ] }), []);
  assert.deepEqual(pastedImageFiles({ files: [], items: [] }), []);
});

test("empty, oversized and undecodable images fail before being attached", async () => {
  await assert.rejects(readPastedImage({ size: 0 }), /empty/);
  await assert.rejects(readPastedImage({ size: 16 * 1024 * 1024 + 1 }), /16 MB/);
  const bitmap = globalThis.createImageBitmap;
  try {
    globalThis.createImageBitmap = async () => { throw new Error("Not an image"); };
    await assert.rejects(readPastedImage(image), /decode/);
  } finally {
    if (bitmap) globalThis.createImageBitmap = bitmap;
    else delete globalThis.createImageBitmap;
  }
});

test("validated PNG bytes are preserved and other formats are re-encoded within the size limit", async () => {
  const original = globalThis.document;
  const bitmap = globalThis.createImageBitmap;
  let drawings = 0, closed = 0;
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvI9AAAAABJRU5ErkJggg==", "base64");
  let converted = new Blob([bytes], {type:"image/png"});
  try {
    globalThis.createImageBitmap = async () => ({width:1, height:1, close() { closed++; }});
    globalThis.document = {createElement: () => ({
      getContext: () => ({drawImage() { drawings++; }}),
      toBlob(resolve, mime) { assert.equal(mime, "image/png"); resolve(converted); },
    })};
    const source = new File([bytes], "capture.png");
    const png = await readPastedImage(source);
    assert.equal(png.type, "image/png");
    assert.deepEqual(await png.arrayBuffer(), await source.arrayBuffer());
    assert.equal(drawings, 0);
    assert.equal(await readPastedImage(image), converted);
    converted = {size:16 * 1024 * 1024 + 1};
    await assert.rejects(readPastedImage(image), /16 MB/);
    assert.equal(drawings, 2);
    assert.equal(closed, 3);
  } finally {
    if (original) globalThis.document = original;
    else delete globalThis.document;
    if (bitmap) globalThis.createImageBitmap = bitmap;
    else delete globalThis.createImageBitmap;
  }
});

test("only a visible matching pane or the active gallery picker claims auto-insertion", () => {
  const original = globalThis.document;
  const markers = [];
  function marker(terminalId, visible, picker = false) {
    return {
      getClientRects: () => visible ? [{}] : [],
      closest: selector => selector === "[data-terminal-id]" ? {dataset: {terminalId}} : null,
      hasAttribute: key => key === "data-prompt-image-picker" && picker,
    };
  }
  try {
    globalThis.document = { querySelectorAll: () => markers };
    assert.equal(hasPromptImageTarget("left"), false);
    markers.push(marker("right", false), marker("left", true));
    assert.equal(hasPromptImageTarget("right"), false);
    assert.equal(hasPromptImageTarget("left"), true);
    assert.equal(hasPromptImageTarget(null), false);
    markers.push(marker("", true, true));
    assert.equal(hasPromptImageTarget("right"), true);
  } finally {
    if (original) globalThis.document = original;
    else delete globalThis.document;
  }
});
