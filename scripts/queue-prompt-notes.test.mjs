import test from "node:test";
import assert from "node:assert/strict";
import {
  activeQueue, attachNotes, dispatchTurn, inReview, missingQueueReply, newQueue, nextNoteIndex,
  observeQueue, pauseQueue, pendingNotes, queueItem, queueProgress, queueReport,
  queueRequest, receipt, resumeQueue, retryQueue, steeringRequest, withQueueNote,
} from "../src/lib/prompt-queue.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { queueAlert } from "../src/lib/queue-events.ts";

const initial = () => newQueue(["Fix search", "Use keyboard shortcuts", "Update the empty state"],
  {team: false, awake: true}, "session-a", 100);
const start = q => observeQueue(dispatchTurn(q, 200), [{role: "user", text: queueRequest(q)}], 210);
const reply = (q, text, status = "DONE") => ({role: "assistant", phase: "final",
  text: receipt(q) + " " + status + "\nResult: " + text +
    "\nChecks: passed\nTest: 1. Check " + text + "\nDecision: none"});
const finish = (q, text = "Updated task " + (queueItem(q) + 1), status) =>
  observeQueue(q, [reply(q, text, status)], q.itemStarted + 100);
const pass = (q, checks = "8/8 tests passed") => observeQueue(q, [{role: "assistant", phase: "final",
  text: receipt(q) + " PASS\nChecks: " + checks + "\nReview: Verified."}], 900);
const review = () => finish(start(finish(start(finish(start(initial()))))));
const ack = q => observeQueue({...q, steering: nextNoteIndex(q)},
  [{role: "user", text: steeringRequest(q)}], 220);
const storage = () => {
  const values = new Map();
  return {get length() {return values.size;}, key: i => [...values.keys()][i],
    setItem: (k,v) => values.set(k,v), getItem: k => values.get(k)};
};

test("a future prompt's note cannot steer, stall or rewrite the current task", () => {
  const first = withQueueNote(start(initial()), "/btw: Include an illustration.\r\n\r\n---\r\nKeep it small.", 2);
  assert.equal(steeringRequest(first), undefined);
  assert.equal(pendingNotes(first), false);
  assert.doesNotMatch(queueRequest(first), /illustration/);
  const second = finish(first);
  assert.equal(queueItem(second), 1);
  assert.doesNotMatch(queueRequest(second), /illustration/);
  const third = finish(start(second));
  assert.equal(queueItem(third), 2);
  assert.match(queueRequest(third), /\[Prompt 3 only\] Include an illustration\.\n\n---\nKeep it small\./);
  assert.equal(third.prompts.length, 3);
  assert.equal(third.prompts[2], "Update the empty state");
  const suite = finish(start(third));
  assert.ok(inReview(suite));
  assert.match(queueRequest(suite), /Prompt 3 only/);
  assert.match(queueReport(pass(start(suite))), /Prompt 3 only — Include an illustration/);
});

test("steering uses the exact note index even when future, current and general notes alternate", () => {
  let q = withQueueNote(start(initial()), "Only the third", 2);
  q = withQueueNote(q, "btw: Only the first", 0);
  q = withQueueNote(q, "Only the second", 1);
  q = withQueueNote(q, "General reminder");
  assert.equal(nextNoteIndex(q), 1);
  assert.match(steeringRequest(q), /Note 2\nApply this clarification to prompt 1 only/);
  assert.doesNotMatch(steeringRequest(q), /third|second|reminder/);
  const stale = observeQueue({...q,steering:0},[{role:"user", text:steeringRequest(q)}]);
  assert.equal(stale.sentNotes, 0);
  q = ack(q);
  assert.equal(nextNoteIndex(q), 3);
  assert.match(steeringRequest(q), /General reminder/);
  q = ack(q);
  assert.equal(pendingNotes(q), false);
  const second = finish(q);
  assert.match(queueRequest(second), /Only the second/);
  assert.match(queueRequest(second), /General reminder/);
  assert.doesNotMatch(queueRequest(second), /Only the first|Only the third/);
  const third = finish(start(second));
  assert.match(queueRequest(third), /Only the third/);
  assert.match(queueRequest(third), /General reminder/);
  assert.doesNotMatch(queueRequest(third), /Only the first|Only the second/);
});

test("an unacknowledged scoped note gets a same-prompt follow-up and never carries to the next task", () => {
  const first = withQueueNote(start(initial()), "Keep cursor focus", 0);
  const next = finish(first);
  assert.equal(next.followUp, true);
  assert.equal(queueItem(next), 0);
  assert.notEqual(receipt(first), receipt(next));
  assert.match(queueRequest(next), /Keep cursor focus/);
  assert.doesNotMatch(queueRequest(finish(start(next))), /Keep cursor focus/);
  const report = retryQueue(start(initial()), "report needed", 500, true);
  const future = withQueueNote(report, "Later change", 1);
  assert.equal(future.mode, "report");
  assert.doesNotMatch(queueRequest(future), /Later change/);
  assert.equal(withQueueNote(future, "Adjust first", 0).mode, "implement");
});

test("done and blocked prompts are revisited once per pending batch without replaying independent work", () => {
  const first = start(initial());
  const second = start(finish(first, "Kept focus"));
  let third = start(finish(second, "Missing shortcut", "BLOCKED"));
  third = withQueueNote(third, "Keyboard update", 1);
  third = withQueueNote(third, "Focus correction", 0);
  third = withQueueNote(third, "Second keyboard update", 1);
  assert.equal(pendingNotes(third), false);
  const updating = finish(third);
  assert.equal(queueItem(updating), 1);
  assert.equal(inReview(updating), false);
  assert.equal(updating.results.length, 3);
  assert.deepEqual(queueProgress(updating), {done: 1, blocked: 0, updates: new Set([1, 0])});
  assert.match(queueReport(updating), /1\/3 done · 0 blocked/);
  assert.match(queueReport(updating), /UPDATE PENDING/);
  assert.match(queueRequest(updating), /Task 2 of 3/);
  assert.match(queueRequest(updating), /Missing shortcut/);
  assert.match(queueRequest(updating), /Second keyboard update/);
  assert.doesNotMatch(queueRequest(updating), /Focus correction/);
  const active = start(updating);
  assert.equal(observeQueue(active, [reply(second, "Old answer")]), active);
  const next = finish(active, "Added shortcut");
  assert.equal(queueItem(next), 0);
  assert.match(queueRequest(next), /Focus correction/);
  assert.doesNotMatch(queueRequest(next), /keyboard update/i);
  const done = finish(start(next), "Corrected focus");
  assert.ok(inReview(done));
  assert.deepEqual(done.results.map(row => row.status), ["done","done","done"]);
  assert.match(done.results[0].body, /Corrected focus/);
  assert.equal(done.results[0].duration, 200);
  assert.match(done.results[1].body, /Added shortcut/);
  assert.deepEqual(done.results[2], updating.results[2]);
  assert.doesNotMatch(queueReport(done), /UPDATE PENDING/);
  assert.equal(new Set([first,second,third,updating,next,done].map(receipt)).size, 6);
  assert.ok(pass(start(done)).ended);
});

test("a note during verification invalidates its outcome and schedules fresh checks", () => {
  const suite = start(review());
  const changed = withQueueNote(suite, "Verify focus after Escape", 0);
  assert.equal(steeringRequest(changed), undefined);
  const adjustment = pass(changed);
  assert.equal(queueItem(adjustment), 0);
  assert.ok(!adjustment.suite && !adjustment.ended);
  assert.equal(queueAlert(changed, adjustment), undefined);
  const next = start(finish(start(adjustment)));
  assert.ok(inReview(next));
  assert.notEqual(receipt(suite), receipt(next));
  assert.match(queueRequest(next), /Verify focus after Escape/);
  assert.ok(pass(next).ended);
  const correcting = pass(suite, "1 test failed");
  assert.ok(correcting.correction);
  assert.equal(queueItem(withQueueNote(correcting, "Late note", 1)), 1);
  const late = withQueueNote(start(correcting), "Late note", 2);
  assert.equal(queueItem(missingQueueReply(late, 1200)), 2);
});

test("a note during a deferred paste survives a busy editor, preserving any provider cooldown", () => {
  const suite = review();
  const pending = withQueueNote(dispatchTurn(suite, 500), "Change the keyboard hint", 1);
  const ready = attachNotes(suite, pending.notes);
  assert.equal(queueItem(ready), 1);
  assert.match(queueRequest(ready), /Change the keyboard hint/);
  const wait = retryQueue(suite, "Waiting for quota", 123456);
  const waiting = withQueueNote(wait, "Apply a change", 0);
  assert.equal(waiting.retryAt, wait.retryAt);
  assert.equal(waiting.retryReason, wait.retryReason);
  assert.equal(queueItem(waiting), 0);
  const report = retryQueue(start(initial()), "Missing result", 500, true);
  const sent = withQueueNote(dispatchTurn(report, 500), "New adjustment", 0);
  assert.equal(attachNotes(report, sent.notes).mode, "implement");
});

test("scoped checkpoints survive pause, reload, retries and a confirmed conversation change", () => {
  const db = storage();
  const first = finish(start(initial()));
  const second = withQueueNote(withQueueNote(start(first), "For search only", 0), "Future note", 2);
  const updating = finish(second);
  saveQueue("s", "p", pauseQueue(updating, "Paused"), db);
  const saved = checkpoints("s", db)[0].run;
  assert.equal(queueItem(saved), 0);
  const restored = resumeQueue(saved, "session-b", 700, true);
  const retried = retryQueue(start(restored), "Try again", 800);
  assert.match(queueRequest(retried), /For search only/);
  assert.doesNotMatch(queueRequest(retried), /Future note/);
  const future = finish(start(retried));
  assert.equal(queueItem(future), 2);
  assert.match(queueRequest(future), /Future note/);
  assert.doesNotMatch(queueRequest(future), /For search only/);
  assert.ok(activeQueue(future));
  for (const bad of [{revisit: 2}, {revisit: 1}, {revisit: -1}, {notes:[{item:3,scope:"prompt",text:"invalid"}]},
    {notes:[{item:0,scope:"bad",text:"invalid"}]}, {results:[{...first.results[0],notesThrough:99}]}]) {
    saveQueue("s", "p", {...saved,...bad}, db);
    assert.deepEqual(checkpoints("s", db), []);
  }
});

test("resuming an interrupted review revisits a clarified prompt before one fresh review", () => {
  const db = storage();
  const suite = start(review());
  const changed = withQueueNote(suite, "Keep focus", 0);
  saveQueue("s", "p", changed, db);
  const saved = checkpoints("s", db)[0].run;
  assert.throws(() => resumeQueue(saved, "session-b"), /Confirm/);
  for (const session of ["session-a", "session-b"]) {
    const resumed = resumeQueue(saved, session, 800, session === "session-b");
    assert.equal(resumed.sessionId, session);
    assert.equal(queueItem(resumed), 0);
    assert.match(queueRequest(resumed), /Task 1 of 3 · Follow-up/);
    assert.match(queueRequest(resumed), /Keep focus/);
    const final = finish(start(resumed), "Focus fixed");
    assert.ok(inReview(final));
    assert.notEqual(receipt(final), receipt(suite));
    assert.equal(pass(start(final)).suite.status, "pass");
  }
});

test("paused and finished lists retain existing notes and reject new ones, including after reload", () => {
  const db = storage();
  const running = withQueueNote(initial(), "Keep focus", 0);
  const suite = start(finish(start(finish(start(finish(start(running)))))));
  const correcting = pass(suite, "1 failed");
  const unresolved = pass(start(correcting), "1 failed");
  assert.ok(unresolved.ended && unresolved.suite.issue);
  for (const q of [pauseQueue(running, "Paused"), pass(suite), unresolved]) {
    saveQueue("s", "p", q, db);
    const saved = checkpoints("s", db)[0].run;
    for (const inactive of [q, saved]) {
      const before = queueReport(inactive);
      assert.match(before, /Prompt 1 only — Keep focus/);
      assert.throws(() => withQueueNote(inactive, "too late", 0), /no longer/);
      assert.equal(attachNotes(inactive, [{scope:"prompt", item:0, text:"late"}]), inactive);
      assert.equal(queueReport(inactive), before);
    }
  }
  assert.throws(() => withQueueNote(running, "bad\x1b", 0), /control/);
  for (const target of [-1, 0.5, 3, NaN]) assert.throws(() => withQueueNote(initial(), "note", target), /no longer/);
});
