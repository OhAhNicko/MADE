import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgeQueue, dispatchTurn, missingQueueReply, newQueue, observeQueue,
  pauseQueue, queueRequest, receipt, resumeQueue } from "../src/lib/prompt-queue.ts";
import { deliver, editorInput, idleQueueEditor, queueWorking, workingReceipt } from "../src/lib/queue-transport.ts";
import { queueWatch } from "../src/lib/queue-watch.ts";

const rule = "─".repeat(80);
const sent = dispatchTurn(newQueue(["Fix search", "Add shortcuts"], {team:false, awake:true}, "session", 1), 2);
const running = acknowledgeQueue(sent);
const frame = (...lines) => ({ bottom:true, lines });
const editor = [rule, "» Ask Codex to do anything", rule, "GPT-6.3-Astra ultra · Context 85% left · project · main · Context 15%",
  "used · weekly 31% left · Standard", "← for agents · ? for shortcuts           2 warnings · /status to view"];

test("Codex background tools above a wrapped footer cannot trigger a second paste", async () => {
  for (const status of [
    "• Waiting for background terminal (7m 27s • esc to interrupt) · 2 background terminals",
    "• Working (2m 34s • esc to interrupt) · 1 background terminal running",
  ]) {
    const live = frame(receipt(sent) + " · Task 1 of 2", "• Progress: 80%", status,
      "  └ npm run build", "  └ Tip: Press f3 to search this conversation.", "", ...editor, ...Array(12).fill(""));
    assert.ok(queueWorking("codex", live));
    assert.ok(workingReceipt(sent, live, "codex"));
    assert.equal(editorInput("codex", live), undefined);
    assert.equal(idleQueueEditor("codex", live), false);
    const retry = missingQueueReply(running, 90001);
    assert.equal(await deliver("codex", queueRequest(retry), {
      current: () => true, read: async () => live, write: () => assert.fail("pasted during work"),
    }), "busy");
  }
  assert.ok(idleQueueEditor("codex", frame(...editor)));
  assert.ok(!idleQueueEditor("codex", frame(...editor, "tab to queue message")));
  assert.ok(!idleQueueEditor("codex", frame(...editor, "enter to steer")));
});

test("a new working signal after a paste suppresses Enter even with a matching chip", async () => {
  const live = frame("• Working (2m 34s • esc to interrupt) · 1 background terminal running",
    "", "", rule, "» [Pasted Content 1562 chars]", rule, ...editor.slice(3), "tab to queue message");
  const writes = [];
  assert.equal(await deliver("codex", queueRequest(sent), {
    current: () => true, delay: async () => {}, read: async () => writes.length ? live : frame(...editor),
    write: text => { writes.push(text); return true; },
  }), "review");
  assert.equal(writes.length, 1);
});

test("only uninterrupted idle time counts toward missing-report recovery, even when the CLI hides the spinner", () => {
  const watch = queueWatch();
  watch.observe(sent, "codex", [], false, [{kind:"turn"}], undefined, 10);
  assert.ok(watch.working(sent));
  assert.equal(watch.idleFor(sent, true, 180000), 0);
  assert.equal(watch.idleFor(running, true, 600000), 0);
  watch.observe(running, "codex", [], false, [{kind:"codexComplete"}], undefined, 600001);
  assert.equal(watch.idleFor(running, true, 600010), 0);
  assert.equal(watch.idleFor(running, true, 689010), 89000);
  watch.observe(running, "codex", [{role:"assistant",phase:"progress",text:"Checking"}], false, [], undefined, 689990);
  assert.equal(watch.idleFor(running, true, 690020), 30);
  assert.equal(watch.idleFor(running, false, 700000), 0);
  assert.equal(watch.idleFor(running, true, 800000), 0);
  assert.equal(watch.idleFor(running, true, 890000), 90000);
  assert.equal(watch.idleFor(missingQueueReply(running, 890000), true, 893000), 0);
});

test("replay, unrelated attempts and Neon planner steps do not latch a stale activity signal", () => {
  const watch = queueWatch();
  watch.observe(sent, "codex", [], true, [{kind:"turn"}], undefined, 10);
  assert.ok(!watch.working(sent));
  watch.observe(sent, "claude", [], false, [{kind:"turn"}], undefined, 20);
  assert.ok(watch.working(sent));
  assert.ok(!watch.working({...sent,attempt:sent.attempt+1}));
  watch.observe(sent, "claude", [], false, [{kind:"end"}], undefined, 50);
  assert.ok(!watch.working(sent));
  const live = frame("● [13:42:18] npm run build running", rule, ">", rule, "? for shortcuts");
  assert.ok(queueWorking("agy", live));
  assert.equal(idleQueueEditor("agy", live), false);
  watch.observe(sent, "agy", [], false, [{kind:"turn"}], true, 60);
  assert.ok(watch.working(sent));
  watch.observe(sent, "agy", [], false, [], false, 100000);
  assert.ok(!watch.working(sent));
});

test("same-session resume waits for the accepted turn and consumes its late answer once", () => {
  const paused = pauseQueue(running, "Paused");
  const resumed = resumeQueue(paused, "session", 120000);
  assert.equal(resumed.sent, running.sent);
  assert.equal(receipt(resumed), receipt(running));
  const answer = [{role:"assistant",phase:"candidate",text:receipt(running)+" DONE\nResult: Fixed\nChecks: passed\nTest: Type\nDecision: none"},
    {role:"complete",text:""}];
  const next = observeQueue(resumed, answer, 600000, "codex");
  assert.equal(next.results.length, 1);
  assert.equal(next.results[0].status, "done");
  assert.equal(observeQueue(next, answer, 600010, "codex"), next);
  assert.match(queueRequest(next), /Task 2 of 2/);
  assert.notEqual(receipt(resumeQueue(paused, "other", 120000, true)), receipt(running));
});

test("resuming a paused report paste from an older build never resends the original implementation", () => {
  const retry = missingQueueReply(running, 90001);
  const paused = pauseQueue(dispatchTurn(retry, 92000), "Could not confirm the pasted input.");
  const resumed = resumeQueue(paused, "session", 610000);
  assert.equal(resumed.mode, "report");
  assert.match(queueRequest(resumed), /Only return the missing report/);
  assert.doesNotMatch(queueRequest(resumed), /Requested work|Fix search/);
});
