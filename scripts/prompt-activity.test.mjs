import test from "node:test";
import assert from "node:assert/strict";
import { createPromptLibrary } from "../src/lib/prompt-library.ts";
import { storage } from "./prompt-memory-store.mjs";
import { recordPrompt, trackPromptRun } from "../src/lib/prompt-activity.ts";
import { workingReceipt } from "../src/lib/queue-transport.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";
import {
  acknowledgeQueue, dispatchTurn, inReview, newQueue, nextNoteIndex, observeQueue, pauseQueue, queueItem,
  queueRequest, receipt, resumeQueue, steeringRequest, withQueueNote,
} from "../src/lib/prompt-queue.ts";

const target = { workingDir: "/projects/demo", serverId: "remote", terminalType: "codex",
  terminalId: "pane-a", sessionId: "session-a" };
const ref = ({ id, version }) => ({ id, version });
const done = "DONE\nResult: Updated.\nChecks: passed\nTest: 1. Check the result.\nDecision: none";
const pass = "PASS\nChecks: 5 tests passed.\nReview: Verified.";

async function setup() {
  const records = storage();
  const library = createPromptLibrary(records);
  const input = { project: null, folder: "", title: "", kind: "prompt" };
  const prompts = ["Fix focus", "Add keyboard shortcuts"];
  const first = await library.save({ ...input, prompts: [prompts[0]] });
  const second = await library.save({ ...input, prompts: [prompts[1]] });
  const list = await library.save({ ...input, kind: "list", prompts, title: "Keyboard" });
  const opts = { team: false, awake: false, promptRefs: [ref(first), ref(second)], listRef: ref(list) };
  let now = 100;
  let run = newQueue(prompts, opts, target.sessionId, now++);
  const status = () => [first, second, list].map(item => records.items.find(row => row.id === item.id)?.status);
  async function step(next) {
    trackPromptRun(library, target, run, next);
    run = next;
    // The adapter deliberately never waits on history writes. A serialized
    // init without legacy data gives this test a deterministic write barrier.
    await library.init();
    assert.equal(library.getSnapshot().error, undefined);
  }
  const send = () => step(dispatchTurn(run, now++));
  const observe = (...messages) => step(observeQueue(run, messages, now++, "codex"));
  const echo = () => ({ role: "user", text: queueRequest(run) });
  const answer = body => ({ role: "assistant", phase: "final", text: receipt(run) + " " + body });
  const finish = async (body = done) => {
    await send();
    await observe(echo(), answer(body));
  };
  return { library, first, second, status, step, send, observe, echo, answer, finish,
    get run() { return run; }, get sent() { return records.sent; } };
}

test("direct sends tick the saved version and record each send in the destination project and session", async () => {
  const x = await setup();
  recordPrompt(x.library, target, "Fix focus", ref(x.first));
  recordPrompt(x.library, target, "Fix focus");
  await x.library.init();
  assert.deepEqual(x.status(), ["sent", undefined, undefined]);
  assert.equal(x.sent.length, 2);
  assert.notEqual(x.sent[0].id, x.sent[1].id);
  assert.deepEqual(x.sent[1].ref, ref(x.first));
  assert.equal(x.sent[0].ref, undefined);
  for (const entry of x.sent) {
    assert.equal(entry.source, "composer");
    assert.equal(entry.text, "Fix focus");
    assert.equal(entry.agent, "codex");
    assert.equal(entry.sessionId, "session-a");
    assert.equal(entry.terminalId, "pane-a");
    assert.deepEqual(entry.project, {path: "/projects/demo", serverId: "remote"});
  }
});

test("only confirmed task receipts appear in Sent, including a tagged reply without a separate echo", async () => {
  const x = await setup();
  await x.send();
  await x.observe({ role: "command", text: queueRequest(x.run) }, { role: "assistant", phase: "progress", text: "Working" });
  assert.equal(x.sent.length, 0);
  assert.deepEqual(x.status(), [undefined, undefined, undefined]);
  await x.observe(x.echo());
  assert.deepEqual(x.status(), ["working", undefined, "working"]);
  assert.equal(x.sent[0].at, x.run.sent);
  assert.deepEqual(x.sent[0].ref, ref(x.first));
  await x.observe(x.answer(done));
  assert.deepEqual(x.status(), ["done", undefined, "working"]);
  await x.send();
  await x.observe(x.answer(done));
  assert.ok(inReview(x.run));
  assert.deepEqual(x.status(), ["done", "done", "working"]);
  await x.finish(pass);
  assert.deepEqual(x.status(), ["done", "done", "done"]);
  assert.deepEqual(x.sent.map(entry => entry.text), ["Add keyboard shortcuts", "Fix focus"]);
  assert.ok(x.sent.every(entry => entry.source === "list"));
  assert.deepEqual(x.sent[0].ref, ref(x.second));
});

test("a live terminal receipt counts once and survives clearing history, reloading and resuming", async () => {
  const x = await setup();
  await x.send();
  const screen = { bottom:true, lines:[queueRequest(x.run).split("\n")[0], "esc to interrupt"] };
  assert.ok(workingReceipt(x.run, screen));
  await x.step(acknowledgeQueue(x.run));
  assert.equal(x.sent.length, 1);
  assert.equal(x.sent[0].at, x.run.sent);
  await x.library.clearSent();
  const values = new Map();
  const db = {get length() { return values.size; }, key: i => [...values.keys()][i],
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)};
  saveQueue("test", target.terminalId, x.run, db);
  const saved = checkpoints("test", db)[0].run;
  assert.deepEqual(saved.deliveries, [x.run.sent]);
  await x.step(resumeQueue(saved, target.sessionId));
  await x.finish();
  assert.deepEqual(x.sent, []);
  assert.deepEqual(x.status(), ["done", undefined, "working"]);
});

test("a receipt arriving after pause is recorded without reactivating the saved prompt", async () => {
  const x = await setup();
  await x.send();
  await x.step(pauseQueue(x.run, "Manual"));
  assert.equal(x.sent.length, 0);
  assert.deepEqual(x.status(), [undefined, undefined, undefined]);
  await x.observe(x.echo());
  assert.equal(x.sent.length, 1);
  assert.deepEqual(x.status(), ["sent", undefined, "sent"]);
  await x.observe(x.answer(done));
  assert.deepEqual(x.status(), ["done", undefined, "sent"]);
});

test("pause, resume, live steering and report retries keep the original history entry", async () => {
  const x = await setup();
  await x.send();
  await x.observe(x.echo());
  const original = x.sent;
  await x.step(pauseQueue(x.run, "Manual"));
  assert.deepEqual(x.status(), ["sent", undefined, "sent"]);
  const accepted = x.run.sent;
  await x.step(resumeQueue(x.run, target.sessionId));
  assert.equal(x.run.sent, accepted);
  assert.deepEqual(x.status(), ["working", undefined, "working"]);
  await x.step(withQueueNote(x.run, "Select on focus.", 0));
  const text = steeringRequest(x.run);
  assert.match(text, /Select on focus/);
  await x.step({ ...x.run, steering: nextNoteIndex(x.run) });
  await x.observe({role:"user", text});
  await x.observe(x.answer("DONE\nResult: missing fields"));
  assert.equal(x.run.mode, "report");
  await x.finish();
  assert.deepEqual(x.status(), ["done", undefined, "working"]);
  assert.deepEqual(x.sent, original);
});

test("a same-batch echo and incomplete answer retain the original dispatch time and retries respect history deletion", async () => {
  const x = await setup();
  await x.send();
  const sentAt = x.run.sent;
  await x.observe(x.echo(), x.answer("DONE\nResult: missing fields"));
  assert.equal(x.run.mode, "report");
  assert.equal(x.sent.length, 1);
  assert.equal(x.sent[0].at, sentAt);
  assert.equal(x.sent[0].text, "Fix focus");
  assert.deepEqual(x.status(), ["working", undefined, "working"]);
  await x.step(pauseQueue(x.run, "Manual"));
  assert.deepEqual(x.status(), ["sent", undefined, "sent"]);
  await x.step(resumeQueue(x.run, target.sessionId));
  await x.library.clearSent();
  await x.finish();
  assert.deepEqual(x.sent, []);
  assert.deepEqual(x.status(), ["done", undefined, "working"]);
  await x.finish();
  assert.deepEqual(x.sent.map(entry => entry.text), ["Add keyboard shortcuts"]);
});

test("a late note revisits only its original saved item and does not create another history entry", async () => {
  const x = await setup();
  await x.finish("BLOCKED\nResult: Need a value.\nChecks: Not run.");
  await x.send();
  await x.observe(x.echo());
  await x.step(withQueueNote(x.run, "The value is 10.", 0));
  assert.deepEqual(x.status(), ["blocked", "working", "working"]);
  await x.observe(x.answer(done));
  assert.equal(queueItem(x.run), 0);
  await x.send();
  await x.observe(x.echo());
  assert.deepEqual(x.status(), ["working", "done", "working"]);
  await x.observe(x.answer(done));
  await x.finish(pass);
  assert.deepEqual(x.status(), ["done", "done", "done"]);
  assert.equal(x.sent.length, 2);
});

test("a superseded run cannot mark edited content or a later direct send", async () => {
  const x = await setup();
  await x.send();
  await x.observe(x.echo());
  await x.library.save({ ...x.first, prompts:["New work"] });
  await x.observe(x.answer(done));
  await x.finish();
  recordPrompt(x.library, target, "Add keyboard shortcuts", ref(x.second));
  await x.finish("FAIL\nChecks: 2 tests failed.\nReview: Not resolved.");
  assert.deepEqual(x.status(), [undefined, "sent", "blocked"]);
  assert.equal(x.sent.at(-1).text, "Fix focus");
});

test("unverified PASS claims request one correction and leave the list and saved items needing review", async () => {
  const x = await setup();
  await x.finish();
  await x.finish();
  const unsupported = "PASS\nChecks: No tests ran.\nReview: Unverified.";
  await x.finish(unsupported);
  assert.equal(x.run.mode, "report");
  assert.deepEqual(x.status(), ["done", "done", "working"]);
  await x.finish(unsupported);
  assert.ok(x.run.suite.issue);
  assert.deepEqual(x.status(), ["blocked", "blocked", "blocked"]);
  assert.equal(x.sent.length, 2);
});
