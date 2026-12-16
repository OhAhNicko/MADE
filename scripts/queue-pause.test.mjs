import assert from "node:assert/strict";
import test from "node:test";
import {
  acknowledgeQueue, activeQueue, dispatchTurn, inReview, newQueue, observeQueue,
  pauseInstruction, queueItem, queueReplay, queueReport, queueRequest, receipt,
  recoverInterruptedTurn, requestPause, resumeQueue, savedPause, steeringRequest,
  turnImages, visibleQueueChat, withQueueNote,
} from "../src/lib/prompt-queue.ts";
import { checkpoints, publishQueue, runningPane, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { canSteer, liveQueueReply, steer } from "../src/lib/queue-transport.ts";
import { queueWatch } from "../src/lib/queue-watch.ts";

const initial = () => newQueue(["Fix search", "Add shortcuts"], {team:false, awake:true}, "session", 100);
const start = (run = initial(), at = 200) => acknowledgeQueue(dispatchTurn(run, at));
const complete = {role:"complete", text:""};
const handoff = "Parser finished. Test the search field with a keyboard.\nRestart: none";
const stopped = run => ({role:"assistant", phase:"candidate", text:receipt(run) + " PAUSED\nHandoff: " + handoff + "\n" + receipt(run) + " STOPPED"});
const done = run => ({role:"assistant", phase:"final", text:receipt(run) +
  " DONE\nResult: Updated.\nChecks: 3 passed\nTest: 1. Try it.\nDecision: none"});

function storage() {
  const rows = new Map();
  return {
    get length() { return rows.size; }, key: i => [...rows.keys()][i],
    getItem: key => rows.get(key), setItem: (key, value) => rows.set(key, value),
  };
}

test("Pause saves immediately between tasks but retains ownership during a pending delivery", t => {
  const first = requestPause(initial());
  assert.ok(first.paused);
  assert.ok(!activeQueue(first));
  assert.equal(queueItem(resumeQueue(first, "session")), 0);

  const sent = dispatchTurn(initial(), 200);
  const pausing = requestPause(sent);
  assert.ok(pausing.pauseRequested && activeQueue(pausing));
  assert.equal(receipt(pausing), receipt(sent));
  assert.equal(requestPause(pausing), pausing);
  assert.throws(() => withQueueNote(pausing, "More changes", 0), /resume/);
  const store = storage();
  t.after(() => publishQueue("left"));
  saveQueue("s", "left", pausing, store);
  publishQueue("left", pausing);
  const [snapshot] = checkpoints("s", store);
  assert.equal(snapshot.runningIn, "left");
  assert.ok(snapshot.run.pauseRequested);
  assert.throws(() => saveQueue("s", "right", pausing, store), /another pane/);

  const accepted = observeQueue(pausing, [{role:"user", text:queueRequest(sent)}]);
  assert.ok(accepted.received && accepted.pauseRequested);
  const finishing = observeQueue(accepted, [done(sent)], 300, "claude");
  assert.equal(finishing.results[0].status, "done");
  assert.equal(finishing.sent, undefined);
  assert.ok(finishing.pauseRequested);
  publishQueue("left", finishing);
  assert.equal(runningPane(sent.id), "left");
  const paused = savedPause(finishing);
  publishQueue("left", paused);
  assert.equal(runningPane(sent.id), undefined);
  assert.match(queueRequest(resumeQueue(paused, "session")), /Task 2 of 2/);
});

test("a Codex pause needs a matching handoff and completion, and the control exchange stays out of chat", () => {
  const run = requestPause(start());
  const pause = {role:"user", text:pauseInstruction(run)};
  const candidate = stopped(run);
  assert.equal(observeQueue(run, [pause]), run);
  assert.equal(observeQueue(run, [stopped({...run, attempt:run.attempt + 1})]), run);
  const unsolicited = start();
  assert.equal(observeQueue(unsolicited, [stopped(unsolicited), complete], 300, "codex").handoff, undefined);
  const partial = observeQueue(run, [candidate], 300, "codex");
  assert.ok(partial.pauseRequested && partial.sent);
  assert.equal(partial.handoff, undefined);
  const finished = observeQueue(partial, [complete], 400, "codex");
  assert.equal(finished.handoff, handoff);
  assert.equal(finished.sent, undefined);
  assert.equal(finished.results.length, 0);
  assert.equal(finished.retries, 0);
  assert.equal(finished.mode, "recover");
  assert.notEqual(receipt(finished), receipt(run));
  assert.deepEqual(visibleQueueChat([pause, candidate], run.id), []);
  assert.deepEqual(visibleQueueChat([pause, candidate]), []);
});

test("a saved handoff, pending note and image resume only with the unfinished item", () => {
  const image = "f".repeat(64);
  const task = start({...initial(), imageIds:[[image], []]});
  const pausing = requestPause(withQueueNote(task, "Keep keyboard focus.", 0));
  assert.equal(steeringRequest(pausing), undefined);
  const paused = savedPause(observeQueue(pausing, [stopped(task), complete], 300, "codex"));
  const store = storage();
  saveQueue("s", "pane", paused, store);
  const [{run}] = checkpoints("s", store);
  assert.ok(run.paused && !run.pauseRequested);
  assert.ok(queueReport(run).includes(handoff));
  assert.throws(() => resumeQueue(run, "different"), /Confirm/);
  const resumed = resumeQueue(run, "session", 400);
  assert.deepEqual(turnImages(resumed), [image]);
  const request = queueRequest(resumed, ["/tmp/task.png"]);
  assert.ok(request.includes(handoff));
  assert.match(request, /Keep keyboard focus/);
  const running = start(resumed, 500);
  const next = observeQueue(running, [done(running)], 600);
  assert.equal(queueItem(next), 1);
  assert.equal(next.handoff, undefined);
  assert.deepEqual(turnImages(next), []);
  assert.doesNotMatch(queueRequest(next), /Parser finished|Keep keyboard focus|task\.png/);
  for (const bad of ["bad\x1b", "x".repeat(4001)]) {
    saveQueue("s", "pane", {...paused, handoff:bad}, store);
    assert.deepEqual(checkpoints("s", store), []);
  }
});

test("restarting before the pause response allows a late handoff after explicit Resume", () => {
  const pausing = requestPause(start());
  const store = storage();
  saveQueue("s", "pane", pausing, store);
  const [{run}] = checkpoints("s", store);
  assert.ok(run.paused && !activeQueue(run));
  const resumed = resumeQueue(run, "session", 400);
  assert.equal(receipt(resumed), receipt(pausing));
  const rows = queueReplay(resumed, [{role:"user", text:pauseInstruction(pausing)}, stopped(pausing), complete], "codex");
  const next = observeQueue(resumed, rows, 500, "codex");
  assert.equal(next.handoff, handoff);
  assert.equal(next.mode, "recover");
  assert.equal(next.sent, undefined);
  assert.equal(next.results.length, 0);
  assert.ok(activeQueue(next) && !next.pauseRequested);
  assert.equal(next.pauseReceipt, undefined);
  assert.ok(queueRequest(next).includes(handoff));
});

test("a new terminal ignores historical work markers but listens for late results and new activity", () => {
  const run = start();
  const rows = [{role:"user", text:queueRequest(run)}];
  for (const cli of ["codex", "agy"]) {
    const watch = queueWatch();
    watch.observe(run, cli, rows, true, [{kind:"turn"}], cli === "agy", 300, false);
    assert.ok(!watch.working(run));
    assert.equal(watch.idleFor(run, true, 300), 0);
    assert.equal(watch.idleFor(run, true, 6300), 6000);
    watch.observe(run, cli, [], false, [{kind:"turn"}], cli === "agy", 6400, false);
    assert.ok(watch.working(run));
    assert.equal(watch.idleFor(run, true, 65000), 0);
  }
  const recovered = recoverInterruptedTurn(run);
  assert.notEqual(receipt(recovered), receipt(run));
  assert.equal(recovered.mode, "recover");
  assert.equal(recoverInterruptedTurn({...run, mode:"report"}).mode, "report");
  const finished = observeQueue(run, queueReplay(run, [...rows, done(run)], "codex"), 700, "codex");
  assert.equal(queueItem(finished), 1);
});

test("a handoff cannot release a still-running background command or helper", () => {
  for (const cli of ["agy","codex"]) {
    const run = requestPause(start());
    const watch = queueWatch();
    const updates = cli === "codex" ? [{kind:"start",id:"child",name:"Helper"},{kind:"codexComplete"}] : [];
    watch.observe(run,cli,[stopped(run),complete],false,updates,cli === "agy",300);
    const settled = observeQueue(run,[stopped(run),complete],300,cli);
    assert.ok(settled.pauseRequested && !settled.sent);
    assert.ok(watch.working(settled));
    watch.observe(settled,cli,[],false,[],undefined,400);
    assert.ok(watch.working(settled));
    watch.observe(settled,cli,[],false,[{kind:"finish",id:"child"}],false,500);
    assert.ok(!watch.working(settled));
  }
});

test("pausing final verification keeps its own handoff and leaves all completed tasks intact", () => {
  const first = start();
  const second = start(observeQueue(first, [done(first)], 300), 400);
  const review = requestPause(start(observeQueue(second, [done(second)], 500), 600));
  const paused = savedPause(observeQueue(review, [stopped(review)], 700, "agy"));
  const resumed = resumeQueue(paused, "session", 800);
  assert.ok(inReview(resumed));
  assert.deepEqual(resumed.results, review.results);
  assert.ok(queueRequest(resumed).includes(handoff));
  const checking = start(resumed, 900);
  const pass = {role:"assistant", phase:"final", text:receipt(checking) + " PASS\nChecks: 5 tests passed.\nReview: Verified."};
  const final = observeQueue(requestPause(checking), [pass], 1000, "claude");
  assert.equal(final.suite.status, "pass");
  assert.ok(final.ended && !final.pauseRequested && !final.paused && !final.handoff);
});

test("live pause instructions need an empty working editor and a verified echo before submission", async () => {
  const run = requestPause(start());
  const message = pauseInstruction(run);
  const rule = "─".repeat(60);
  const frame = (...lines) => ({bottom:true, lines});
  const codex = text => frame("• Working (esc to interrupt)", rule, "» " + text, rule, "tab to queue message");
  const neon = text => frame(rule, "> " + text, rule, "esc to cancel · alt+m send now");
  const driver = (before, after) => {
    const writes = [];
    return { writes, current: () => true, delay: async () => {}, read: async () => writes.length ? after : before,
      write: keys => { writes.push(keys); return true; } };
  };
  for (const [cli, editor, key] of [["codex", codex, "\r"], ["agy", neon, "\x1bm"]]) {
    const io = driver(editor(""), editor(message));
    assert.equal(await steer(cli, message, io), "sent");
    assert.deepEqual(io.writes, ["\x1b[200~" + message + "\x1b[201~", key]);
    const blocked = driver(editor("My draft"), editor(message));
    assert.equal(await steer(cli, message, blocked), "busy");
    assert.deepEqual(blocked.writes, []);
    const changed = driver(editor(""), editor("Different input"));
    assert.equal(await steer(cli, message, changed), "review");
    assert.equal(changed.writes.length, 1);
  }
  assert.ok(!canSteer("claude", frame("❯", "esc to interrupt")));
  const reply = liveQueueReply(run, "agy", frame(receipt(run) + " PAUSED", ...("Handoff: " + handoff).split("\n"), receipt(run)+" STOPPED", rule, ">", rule));
  assert.equal(observeQueue(run, [reply], 300, "agy").handoff, handoff);
});
