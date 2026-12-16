import test from "node:test";
import assert from "node:assert/strict";
import {
  attachAtCaret, imageMarker, labeledDraft, markerRanges, removeMarker,
  replaceMarkers, restoreMarkers, snapSelection, visibleFiles,
} from "../src/lib/composer-attachments.ts";

const desktop = { id: "desktop", winPath: "C:\\drafts\\desktop.webp" };
const mobile = { id: "mobile", winPath: "C:\\drafts\\mobile.webp" };

test("insert at the caret and preserve the following text and whitespace", () => {
  const edit = attachAtCaret("Look here", 4, 4, [], [desktop], 1);
  assert.equal(labeledDraft(edit.text, edit.files), "Look [Image #1] here");
  assert.equal(edit.text.slice(edit.caret), "here");
  const second = attachAtCaret(edit.text, edit.caret, edit.caret, edit.files, [mobile], edit.nextSlot);
  assert.equal(labeledDraft(second.text, second.files), "Look [Image #1] [Image #2] here");
  assert.equal(second.text.slice(second.caret), "here");
  const selection = attachAtCaret("One\nreplace\nThree", 4, 11, [], [desktop, "code.ts", mobile], 1);
  assert.equal(labeledDraft(selection.text, selection.files), "One\n[Image #1] code.ts [Image #2]\nThree");
  assert.equal(selection.text.slice(selection.caret), "\nThree");
});

test("inserting earlier in the text preserves attachment order and path identity", () => {
  const a = attachAtCaret("Compare", 7, 7, [], [desktop], 8);
  const b = attachAtCaret(a.text, 0, 0, a.files, [mobile], a.nextSlot);
  assert.equal(labeledDraft(b.text, b.files), "[Image #2] Compare [Image #1] ");
  const paths = ["/tmp/desk.webp", "/tmp/mobile.webp"];
  assert.equal(replaceMarkers(b.text.trim(), b.files, i => paths[i]), "/tmp/mobile.webp Compare /tmp/desk.webp");
  const removed = removeMarker(b.text, a.first, b.caret);
  const remaining = visibleFiles(b.files, removed.text);
  assert.equal(remaining[0].id, mobile.id);
  assert.equal(labeledDraft(removed.text, remaining), "[Image #1] Compare ");
  assert.equal(removed.caret, b.caret);
  assert.equal(replaceMarkers(removed.text, remaining, i => remaining[i].winPath), mobile.winPath + " Compare ");
});

test("an image-only prompt and duplicate paste do not append duplicate paths", () => {
  const edit = attachAtCaret("", 0, 0, [], [desktop, desktop, { ...desktop, id: "again" }], 1);
  assert.equal(edit.files.length, 1);
  assert.equal(replaceMarkers(edit.text.trim(), edit.files, i => edit.files[i].winPath), desktop.winPath);
  assert.equal(attachAtCaret(edit.text, edit.caret, edit.caret, edit.files, [desktop], 2), undefined);
  assert.deepEqual(removeMarker(edit.text, edit.first, edit.caret), { text: "", caret: 0 });
});

test("selections expand across pills, arrows skip them, and replacing one leaves the others intact", () => {
  const edit = attachAtCaret("Example", 7, 7, [], [desktop, mobile], 9);
  const [a, b] = markerRanges(edit.text);
  assert.deepEqual(snapSelection(edit.text, a.from + 1, b.to - 1), { start: a.from, end: b.to });
  assert.equal(snapSelection(edit.text, b.from + 1, b.from + 1, 1).start, b.to);
  assert.equal(snapSelection(edit.text, b.to - 1, b.to - 1, -1).start, b.from);
  const replaced = attachAtCaret(edit.text, a.from + 1, a.to - 1, edit.files, ["example.ts"], edit.nextSlot);
  assert.equal(labeledDraft(replaced.text, replaced.files), "Example example.ts [Image #1] ");
  assert.deepEqual(replaced.files.map(f => f.id), ["mobile"]);
  const removed = removeMarker(edit.text, a.token, edit.caret);
  assert.equal(removed.caret, removed.text.length);
});

test("history and prompt text cannot accidentally attach a file, and rewrites keep real markers", () => {
  const edit = attachAtCaret("See", 3, 3, [], [desktop, mobile], 16);
  assert.deepEqual(visibleFiles(edit.files, "previous prompt [Image #1]"), []);
  assert.deepEqual(visibleFiles(edit.files, edit.text), edit.files);
  assert.equal(replaceMarkers("literal [Image #1]", edit.files, () => "path"), "literal [Image #1]");
  assert.equal(restoreMarkers(labeledDraft(edit.text, edit.files), edit.files), edit.text);
  assert.equal(restoreMarkers("[Image #2] then [Image #1]", edit.files), imageMarker(17) + " then " + imageMarker(16));
  assert.equal(replaceMarkers(edit.text, edit.files, () => "").trim(), "See");
  assert.deepEqual(visibleFiles([desktop], "legacy"), [desktop]);
});
