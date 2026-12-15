import test from "node:test";
import assert from "node:assert/strict";
import { mergeChatBatch, revealText } from "../src/lib/composer-reveal.ts";
import { observeReply, queueTurn, visibleLiveRows } from "../src/lib/composer-live.ts";

const user = {role:"user", text:"Test"};
const reply = (text, phase = "final") => ({role:"assistant", phase, text});

test("history, phase updates and duplicate terminal previews stay still", () => {
  const prior = mergeChatBatch([], [user,reply("Done")], false);
  assert.equal(prior[1].reveal, undefined);
  const completed = mergeChatBatch([user,{role:"assistant",text:"Done"}], [{role:"complete",text:""}], true);
  assert.equal(completed[1].reveal, undefined);
  assert.equal(mergeChatBatch([user],[reply("**All done**")],true,"All\ndone")[1].reveal,undefined);
  assert.equal(revealText("Updated", "Original"), undefined);
  assert.equal(revealText("Final ", "Final"), undefined);
});

test("only fresh text animates in new, appended and confirmed replies", () => {
  const rows = mergeChatBatch([user],[reply("First")],true);
  assert.deepEqual(rows[1].reveal,{from:0});
  const more = mergeChatBatch(rows,[reply("Second")],true);
  assert.equal(more[1].text.slice(more[1].reveal.from).trim(),"Second");
  assert.notEqual(more[1].reveal, rows[1].reveal);
  const confirmed = mergeChatBatch([user],[reply("Started and finished.")],true,"Started");
  assert.equal(confirmed[1].text.slice(confirmed[1].reveal.from)," and finished.");
  const another = mergeChatBatch(more,[user,reply("First")],true);
  assert.equal(another[1],more[1]);
  assert.deepEqual(another[3].reveal,{from:0});
});

test("screen replay stays still and only a live preview's added words reveal", () => {
  const lines = ["› Test","• Started","› "];
  const replay = observeReply([], [], "codex", lines, true, 200, true);
  assert.equal(visibleLiveRows(replay)[1].reveal,undefined);
  const sent = queueTurn([], {text:"Test",at:100}, []);
  const first = observeReply(sent, [], "codex", lines, false, 200, true);
  assert.deepEqual(visibleLiveRows(first)[1].reveal,{from:0});
  const updated = observeReply(first, [], "codex", ["› Test","• Started writing","› "], false, 300, true);
  assert.deepEqual(visibleLiveRows(updated)[1].reveal,{from:7});
});
