import test from "node:test";
import assert from "node:assert/strict";
import { pasteBlock, moveListItem, editListItem, editorProblem, importListItems } from "../src/lib/prompt-list-editor.ts";

const bytes = source => new TextEncoder().encode(source).buffer;
const texts = rows => rows.map(row => row.text);
const saved = () => ({text: "Title\n\nBody\n---\nLiteral divider", ref: {id: "saved-1", version: 3}});

test("only the current pasted block is reparsed while typing and switching to explicit separators", () => {
  const item = saved();
  const first = pasteBlock([item], undefined, "A\n\nB");
  assert.deepEqual(texts(first.items), [item.text, "A", "B"]);
  const second = pasteBlock(first.items, first, "A\n\nB\n—\nC");
  assert.equal(second.explicit, true);
  assert.deepEqual(texts(second.items), [item.text, "A\n\nB", "C"]);
  assert.equal(second.items[0], item);
  const third = pasteBlock(second.items, second, "");
  assert.deepEqual(third.items, [item]);
});

test("saved and sent additions preserve earlier pasted prompts and subsequent Markdown boundaries", () => {
  const first = pasteBlock([], undefined, "A\n\nB");
  const item = saved();
  const sent = {text: "C\n\nD"};
  const appended = pasteBlock([...first.items, item, sent], first, "E\n---\nF");
  assert.deepEqual(texts(appended.items), ["A", "B", item.text, sent.text, "E", "F"]);
  const imported = importListItems(appended.items, "check.MD", bytes("\ufeffG\r\n\r\nExample\r\n—\r\nAnother"));
  assert.deepEqual(texts(imported), ["A", "B", item.text, sent.text, "E", "F", "G\n\nExample", "Another"]);
  assert.equal(imported[2], item);
});

test("duplicate text keeps the right reference through moves and editing disconnects that row alone", () => {
  const first = saved(), second = saved();
  const rows = [first, {text:"Middle"}, second];
  assert.equal(moveListItem(rows, 0, -1), rows);
  assert.equal(moveListItem(rows, 2, 3), rows);
  assert.equal(moveListItem(rows, 0, 0), rows);
  const ordered = moveListItem(rows, 0, 2);
  assert.equal(ordered[2], first);
  assert.equal(ordered[1], second);
  assert.equal(moveListItem(ordered, 2, 0)[0], first);
  assert.equal(editListItem(ordered, 1, second.text), ordered);
  const edited = editListItem(ordered, 1, "One\n\n---\nTwo");
  assert.equal(edited.length, 3);
  assert.equal(edited[1].ref, undefined);
  assert.equal(edited[2], first);
  assert.equal(rows[2], second);
  assert.equal(editorProblem(edited), "");
  assert.match(editorProblem(editListItem(edited, 1, "\n  ")), /prompt 2/);
});

test("bad input blocks execution and malformed or oversized file appends leave previous items intact", () => {
  const original = saved(), items = [original];
  for (const [file, blob, message] of [
    ["list.md", bytes("\x1b[201~"), /control/],
    ["list.txt", bytes("Wrong format"), /md/],
    ["list.md", bytes("---\n"), /no prompts/],
    ["list.md", new Uint8Array([0xC3]).buffer, /UTF-8/],
    ["list.md", bytes("å".repeat(32769)), /64 KB/],
    ["list.md", bytes("a".repeat(65535)), /64 KB/],
  ]) assert.throws(() => importListItems(items, file, blob), message);
  assert.deepEqual(items, [original]);
  assert.match(pasteBlock(items, undefined, "\x1b").problem, /control/);
  assert.match(editorProblem([{text:"a".repeat(65535)}, {text:"b"}]), /64 KB/);
  assert.equal(editorProblem([{text:"a".repeat(65533)}, {text:"b"}]), "");
});
