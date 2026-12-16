import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { imageBlob, imageRows, promptImage, sameImages, validImages } from "../src/lib/prompt-images.ts";
import { attachListImages, detachListImage, editListItem, importListItems, moveListItem, pasteBlock } from "../src/lib/prompt-list-editor.ts";
import { createPromptLibrary } from "../src/lib/prompt-library.ts";
import { exportPrompts, importPrompts } from "../src/lib/prompt-workspace.ts";
import { storage } from "./prompt-memory-store.mjs";

// Two synthetic single-pixel PNGs, generated from red and blue canvases.
const red = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWL6z8DwHwAAAP//A3ONEwAAAAZJREFUAwAFCgIByRpMngAAAABJRU5ErkJggg==";
const blue = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWJiYPj/HwAAAP//SnIwEgAAAAZJREFUAwADDAIB6Pxv8AAAAABJRU5ErkJggg==";
const shot = data => promptImage(imageBlob("data:image/png;base64," + data));
const bytes = text => new TextEncoder().encode(text).buffer;
const ids = items => imageRows(items)?.map(row => row.map(image => image.id));
const reusable = { kind:"list", title:"UI corrections", folder:"", project:null, prompts:["Focus", "Focus"] };

test("gallery and pasted copies of the same PNG bytes have a stable content ID", async () => {
  const image = await shot(red);
  const raw = Buffer.from(red, "base64");
  const copy = await promptImage(new Blob([raw], {type:"image/png"}));
  assert.equal(image.id, createHash("sha256").update(raw).digest("hex"));
  assert.equal(copy.id, image.id);
  assert.equal(image.blob.type, "image/png");
  assert.deepEqual(Buffer.from(await image.blob.arrayBuffer()), raw);
  assert.ok(sameImages([image], [copy]));
  assert.ok(sameImages(undefined, []));
  assert.ok(!sameImages([image], [await shot(blue)]));
  assert.throws(() => imageBlob("data:text/plain;base64," + red));
  await assert.rejects(promptImage(new Blob([], {type:"image/png"})));
  await assert.rejects(promptImage(new Blob([raw], {type:"image/jpeg"})));
});

test("images bind to one duplicate prompt and follow it through edits, reorder and removal", async () => {
  const [a,b,aCopy] = await Promise.all([shot(red), shot(blue), shot(red)]);
  const input = [{text:"Focus"},{text:"Focus",ref:{id:"saved",version:2}},{text:"Tabs"}];
  assert.equal(imageRows(input), undefined);
  const attached = attachListImages(input, 1, [a,b,aCopy]);
  assert.deepEqual(ids(attached), [[],[a.id,b.id],[]]);
  assert.equal(attached[0], input[0]);
  assert.equal(input[1].images, undefined);
  assert.equal(attachListImages(attached, 1, [aCopy]), attached);
  const shared = attachListImages(attached, 0, [a]);
  const edited = editListItem(shared, 1, "Focus on keyboard entry");
  assert.equal(edited[1].ref, undefined);
  const moved = moveListItem(edited, 1, 2);
  assert.equal(moved[2].text, "Focus on keyboard entry");
  assert.deepEqual(ids(moved), [[a.id],[],[a.id,b.id]]);
  const removed = detachListImage(moved, 2, a.id);
  assert.deepEqual(ids(removed), [[a.id],[],[b.id]]);
  assert.equal(detachListImage(removed, 2, a.id), removed);
  assert.equal(detachListImage(removed, 2, b.id)[2].images, undefined);
  assert.throws(() => attachListImages(input, -1, [a]), /no longer/);
  assert.throws(() => attachListImages(input, input.length, [a]), /no longer/);
});

test("pasting and importing additional Markdown never reassign attachments from previously parsed rows", async () => {
  const [a,b] = await Promise.all([shot(red), shot(blue)]);
  const raw = pasteBlock([], undefined, "# A\n\n- Bullet\n-\n# B");
  const frozen = attachListImages(raw.items, 1, [a]);
  const added = pasteBlock(frozen, raw, "# C\n---\n# D");
  const imported = importListItems(added.items, "batch.md", bytes("# E\r\n-\r\n# F"));
  const more = attachListImages(imported, 4, [b]);
  const final = importListItems(more, "extra.md", bytes("# G\n—\n# H"));
  assert.deepEqual(final.map(row => row.text), ["# A\n\n- Bullet","# B","# C","# D","# E","# F","# G","# H"]);
  assert.deepEqual(ids(final), [[],[a.id],[],[],[b.id],[],[],[]]);
  assert.equal(final[1], frozen[1]);
  assert.equal(final[4], more[4]);
});

test("saved lists restore image bytes and image-only changes invalidate prior delivery versions", async () => {
  const [a,b] = await Promise.all([shot(red), shot(blue)]);
  const db = storage();
  const first = createPromptLibrary(db);
  const original = await first.save({...reusable, images:[[],[a,b]]});
  await first.mark(original, "working", "run", 10);
  const second = createPromptLibrary(db);
  await second.init();
  const restored = second.getSnapshot().items[0];
  assert.equal(restored.images[0].length, 0);
  assert.ok(sameImages(restored.images[1], [a,b]));
  assert.equal(Buffer.from(await restored.images[1][1].blob.arrayBuffer()).toString("base64"), blue);
  const renamed = await second.save({...restored, title:"Renamed"});
  assert.equal(renamed.version, original.version);
  assert.equal(renamed.status, "working");
  const reorder = await second.save({...renamed, images:[[],[b,a]]});
  assert.equal(reorder.version, original.version + 1);
  assert.equal(reorder.status, undefined);
  await second.mark(original, "done", "run", 10);
  assert.equal(second.getSnapshot().items[0].status, undefined);
  const moved = await second.save({...reorder, images:[[b,a],[]]});
  assert.equal(moved.version, reorder.version + 1);
  const detached = await second.save({...moved, images:undefined});
  assert.equal(detached.version, moved.version + 1);
  assert.equal(detached.images, undefined);
});

test("malformed image rows cannot overwrite a saved list", async () => {
  const a = await shot(red);
  const library = createPromptLibrary(storage());
  const saved = await library.save({...reusable, images:[[a],[]]});
  const empty = new Blob([], {type:"image/png"});
  for (const images of [[[a]], [[],[],[]], [null,[]], [[null],[]], [[{...a,id:""}],[]],
    [[{...a,blob:empty}],[]], [[{...a,blob:"file:///example.png"}],[]]]) {
    assert.ok(!validImages(images, 2));
    await assert.rejects(library.save({...saved, images}), /images/);
  }
  assert.equal(library.getSnapshot().items[0], saved);
});

test("library export, import and sent references cannot carry screenshot bytes or image metadata", async () => {
  const library = createPromptLibrary(storage());
  const a = await shot(red);
  const saved = await library.save({...reusable, images:[[],[a]]});
  const json = exportPrompts([saved]);
  assert.doesNotMatch(json, /images|blob|image\/png|base64/);
  assert.ok(!json.includes(a.id) && !json.includes(red));
  const bundle = JSON.parse(json);
  bundle.items[0].images = [[{id:a.id,blob:red}],[]];
  const [imported] = importPrompts(JSON.stringify(bundle), null);
  assert.equal(imported.images, undefined);
  assert.deepEqual(imported.prompts, reusable.prompts);
  await library.record({id:"sent", text:"Focus", source:"list", agent:"codex",
    project:null, terminalId:"pane", at:12, ref:saved});
  const [record] = (await library.querySent()).rows;
  assert.deepEqual(record.ref, {id:saved.id, version:saved.version});
  assert.equal(record.text, "Focus");
  assert.ok(!("images" in record));
  await library.clearSent();
  assert.ok(sameImages(library.getSnapshot().items[0].images[1], [a]));
});
