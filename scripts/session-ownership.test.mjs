import { refreshPaneSession, registerSessionRefresh, sessionProbe } from "../src/lib/session-probe.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addSessionTitleArgs, boundSession, liveSessionIds, ownsSession, resolveSessionPrefix,
  sanitizeSessions, sessionBinding, sessionScope, sessionTitleReader, validSessionId, watchSessionTitle,
} from "../src/lib/session-ownership.ts";

const mine = "01a271e2-c4e7-7320-95c5-d46cb12a8100";
const other = "01a271e2-0010-7000-8000-0123456789ab";
const scope = sessionScope("codex", "wsl", "/repo", "Ubuntu");
const leaf = (id = mine, terminalId = "pane") => ({
  type: "terminal", terminalId, sessionResumeId: id, sessionBinding: sessionBinding(scope, id),
});
const bytes = s => new TextEncoder().encode(s);
const title = id => "\x1b]0;" + id.slice(0, 29) + "... \u28fb\x07";
const entries = [other, mine].map(sessionId => ({ sessionId }));

test("legacy and duplicate ids never authorize automatic launch, including across tabs", () => {
  const claimed = new Set();
  const first = leaf();
  const legacy = { ...leaf(other), sessionBinding: undefined };
  const duplicate = leaf(mine, "other-pane");
  sanitizeSessions({ type: "split", children: [legacy, first] }, claimed);
  sanitizeSessions(duplicate, claimed);
  assert.equal(legacy.sessionResumeId, undefined);
  assert.equal(duplicate.sessionResumeId, undefined);
  assert.equal(duplicate.sessionBinding, undefined);
  assert.equal(boundSession(first, scope), mine);
  const tabs = [{ layout: first }];
  assert.ok(liveSessionIds(tabs).has(mine));
  assert.equal(liveSessionIds(tabs, "pane").size, 0);
  assert.equal(liveSessionIds([]).size, 0);
});

test("explicit external resume survives restore without becoming a MADE session", () => {
  const saved = leaf();
  sanitizeSessions(saved);
  assert.equal(boundSession(saved, scope), mine);
  assert.equal(ownsSession({ id: mine }, scope), false);
  assert.ok(ownsSession({ id: mine, madeBinding: saved.sessionBinding }, scope));
  for (const mismatch of [
    sessionScope("codex", "wsl", "/Repo", "Ubuntu"),
    sessionScope("codex", "wsl", "/repo", "Debian"),
    sessionScope("claude", "wsl", "/repo", "Ubuntu"),
    sessionScope("codex", "ssh", "/repo", "Ubuntu"),
  ]) assert.equal(boundSession(saved, mismatch), undefined);
  assert.equal(boundSession({ ...saved, sessionResumeId: other }, scope), undefined);
  assert.equal(validSessionId(mine + " --last"), false);
  assert.equal(sessionScope("codex", "windows", "C:\\Repo\\"), sessionScope("codex", "windows", "c:/repo"));
});

test("Codex reads its own title, across arbitrary PTY chunks, never printed text", () => {
  for (const osc of [title(mine), "\x1b]2;" + mine + "\x1b\\"]) {
    const data = bytes(osc);
    for (let split = 1; split < data.length; split++) {
      const read = sessionTitleReader("codex", "");
      assert.equal(read(data.slice(0, split)), undefined);
      assert.equal(resolveSessionPrefix(read(data.slice(split)), entries), mine);
    }
  }
  const read = sessionTitleReader("codex", "");
  assert.equal(read(bytes("codex resume " + other + "\n\x1b]0;working " + other + "\x07")), undefined);
});

test("ambiguous prefixes, sidechains and unrelated recent entries fail closed", () => {
  const prefix = mine.slice(0, 29);
  assert.equal(resolveSessionPrefix(prefix, entries.slice(0, 1)), undefined);
  assert.equal(resolveSessionPrefix(prefix, [...entries, { sessionId: prefix + "aaaaaaa" }]), undefined);
  assert.equal(resolveSessionPrefix(prefix, [{sessionId: mine, isSidechain: true}]), undefined);
  assert.equal(resolveSessionPrefix(mine.slice(0, 28), entries), undefined);
});

test("two simultaneous launches in one directory wait for their own ids and never drift", async () => {
  let index = entries.slice(0, 1);
  const assigned = [];
  const watch = () => watchSessionTitle("codex", "", async () => index, id => assigned.push(id), 0);
  const a = watch(), b = watch();
  a.feed(bytes(title(mine)));
  b.feed(bytes(title(other)));
  await sleep(10);
  assert.deepEqual(assigned, [other]);
  index = entries;
  a.feed(bytes("First prompt"));
  await sleep(10);
  a.feed(bytes("codex resume " + other));
  await sleep(10);
  assert.deepEqual(assigned, [other, mine]);
});

test("a late index response cannot change a closed, restarted or switched pane", async () => {
  const assigned = [];
  let finish;
  const watch = watchSessionTitle("codex", "", () => new Promise(resolve => {finish = resolve}), id => assigned.push(id), 0);
  watch.feed(bytes(title(mine)));
  await sleep(10);
  watch.stop();
  finish(entries);
  await sleep(10);
  assert.deepEqual(assigned, []);
});

test("Antigravity requires the per-launch marker and preserves review settings", () => {
  const args = ["--settings", '{"toolPermission":"request-review"}'];
  addSessionTitleArgs("agy", "wsl", args, "made-run-");
  assert.equal(args.length, 2);
  assert.equal(JSON.parse(args[1]).toolPermission, "request-review");
  assert.match(JSON.parse(args[1]).title.command, /conversation_id/);
  const read = sessionTitleReader("agy", "made-run-");
  assert.equal(read(bytes("\x1b]0;made-old-" + other + "\x07")), undefined);
  assert.equal(read(bytes("\x1b]0;made-run-" + mine + "\x07")), mine);
});

test("Codex /resume replaces a bound conversation without another fresh claim", async () => {
  const calls = [], pending = [], assigned = [];
  const tracker = watchSessionTitle("codex", "", async (...args) => {
    calls.push(args);
    return entries;
  }, (...args) => assigned.push(args), 0, undefined, undefined, (...args) => pending.push(args));
  tracker.feed(bytes(title(mine)));
  await sleep(10);
  tracker.feed(bytes(title(mine) + title(other) + title(other)));
  await sleep(10);
  tracker.feed(bytes(title(other) + "codex resume " + mine));
  await sleep(10);
  tracker.stop();
  assert.deepEqual(assigned, [[mine, false], [other, true]]);
  assert.deepEqual(pending, [[mine.slice(0, 29), false], [other.slice(0, 29), true]]);
  assert.deepEqual(calls, pending);
});

test("coalesced fresh and resumed titles only resolve the last as a switch", async () => {
  const assigned = [], pending = [];
  const tracker = watchSessionTitle("codex", "", async () => entries,
    (...args) => assigned.push(args), 0, undefined, undefined, (...args) => pending.push(args));
  tracker.feed(bytes(title(mine) + title(other) + "\x1b]0;" + mine + " extra text\x07"));
  await sleep(10);
  tracker.stop();
  assert.deepEqual(pending, [[other.slice(0, 29), true]]);
  assert.deepEqual(assigned, [[other, true]]);
});

test("the first fresh id need not exist on disk for an in-process switch", async () => {
  const pending = [], assigned = [];
  let resolveFirst;
  const tracker = watchSessionTitle("codex", "", async (_, switching) => switching
    ? entries : new Promise(resolve => { resolveFirst = resolve; }),
    (...args) => assigned.push(args), 0, undefined, undefined, (...args) => pending.push(args));
  tracker.feed(bytes(title(mine)));
  await sleep(10);
  tracker.feed(bytes(title(other)));
  await sleep(10);
  resolveFirst(entries);
  await sleep(10);
  tracker.stop();
  assert.deepEqual(pending, [[mine.slice(0, 29), false], [other.slice(0, 29), true]]);
  assert.deepEqual(assigned, [[other, true]]);
});

test("a late A response cannot settle A → B → A before the latest request", async () => {
  const requests = [], assigned = [];
  const tracker = watchSessionTitle("codex", "", () => new Promise(resolve => requests.push(resolve)),
    (...args) => assigned.push(args), 0);
  for (const id of [mine, other, mine]) {
    tracker.feed(bytes(title(id)));
    await sleep(10);
  }
  assert.equal(requests.length, 3);
  requests[0](entries);
  requests[1](entries);
  await sleep(10);
  assert.deepEqual(assigned, []);
  requests[2](entries);
  await sleep(10);
  tracker.stop();
  assert.deepEqual(assigned, [[mine, true]]);
});

test("a resumed pane immediately restores its verified id when an in-flight switch reverts", async () => {
  const pending = [], assigned = [];
  let resolveSwitch;
  const tracker = watchSessionTitle("codex", "", () => new Promise(resolve => { resolveSwitch = resolve; }),
    (...args) => assigned.push(args), 0, undefined, mine, (...args) => pending.push(args));
  tracker.feed(bytes(title(mine) + title(other)));
  await sleep(10);
  tracker.feed(bytes(title(mine)));
  assert.deepEqual(assigned, [[mine, true]]);
  resolveSwitch(entries);
  await sleep(10);
  tracker.stop();
  assert.deepEqual(pending, [[other.slice(0, 29), true]]);
  assert.deepEqual(assigned, [[mine, true]]);
});

test("bounded idle retries handle delayed disk writes and stop cancels queued reads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const assigned = [];
  const tracker = watchSessionTitle("codex", "", async () => ++calls === 2 ? entries : [],
    id => assigned.push(id), 1500);
  async function tick() {
    t.mock.timers.tick(1500);
    await Promise.resolve();
  }
  tracker.feed(bytes(title(mine)));
  await tick();
  await tick();
  assert.deepEqual(assigned, [mine]);
  tracker.feed(bytes(title(other)));
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(calls, 6);
  tracker.feed(bytes("activity"));
  tracker.stop();
  await tick();
  assert.equal(calls, 6);
});

test("Claude accepts only a launch-marked full UUID for an active session change", async () => {
  const marker = "made-launch-";
  const read = sessionTitleReader("claude", marker);
  for (const invalid of [mine, "made-other-" + mine, marker + mine.slice(0, 29), marker + mine + " extra"]) {
    assert.equal(read(bytes("\x1b]0;" + invalid + "\x07")), undefined);
  }
  assert.equal(read(bytes(marker + mine)), undefined);
  const assigned = [];
  const tracker = watchSessionTitle("claude", marker, async () => entries,
    (...args) => assigned.push(args), 0, () => assert.fail("Claude cannot update AGY meters"), mine);
  const osc = id => "\x1b]2;" + marker + id + "\x1b\\";
  for (const b of bytes(osc(mine) + osc(other))) tracker.feed(Uint8Array.of(b));
  await sleep(10);
  tracker.stop();
  assert.deepEqual(assigned, [[other, true]]);
});

test("Antigravity changes conversation and keeps reporting only verified switches", async () => {
  const samples = [], assigned = [];
  const marker = "made-run-";
  const frame = (id, used) => "\x1b]0;" + marker + id + JSON.stringify(["Gemini", null, 100, used, null, []]) + "\x07";
  const tracker = watchSessionTitle("agy", marker, async () => entries,
    (...args) => assigned.push(args), 0, sample => samples.push(sample.percentLeft), mine);
  tracker.feed(bytes(frame(mine, 20) + frame(other, 50)));
  assert.deepEqual(samples, [80]);
  await sleep(10);
  tracker.feed(bytes(frame(other, 64)));
  tracker.stop();
  assert.deepEqual(samples, [80, 50, 36]);
  assert.deepEqual(assigned, [[other, true]]);
});

test("a verified process descriptor supersedes a stale lookup and is never reused as prefix proof", async () => {
  const assigned = [];
  let finish;
  let calls = 0;
  const watch = watchSessionTitle("codex", "", () => {
    calls++;
    return calls === 1 ? new Promise(resolve => {finish = resolve}) : Promise.resolve([]);
  }, (id,switched) => assigned.push([id,switched]), 0);
  watch.feed(bytes(title(mine)));
  await sleep(12);
  watch.verifyDescriptor(other);
  finish(entries);
  await sleep(12);
  assert.deepEqual(assigned, [[other,true]]);
  watch.feed(bytes(title(mine)));
  await sleep(12);
  assert.ok(calls > 1);
  assert.deepEqual(assigned, [[other,true]]);
  watch.stop();
  watch.verifyDescriptor(mine);
  assert.equal(assigned.length,1);
});

test("opening Chat rechecks only the current spawn in that pane", () => {
  const events = [];
  const old = registerSessionRefresh("one", () => events.push("stale"));
  const next = registerSessionRefresh("one", () => events.push("active"));
  const sibling = registerSessionRefresh("two", () => events.push("sibling"));
  old();
  refreshPaneSession("one");
  next();
  refreshPaneSession("one");
  sibling();
  assert.deepEqual(events, ["active"]);
});

test("late rollout identification works with no OSC title or further terminal output", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  let calls = 0;
  let found = false;
  const probe = sessionProbe(async () => { found = ++calls === 2; return false; }, () => found);
  probe.refresh();
  t.mock.timers.tick(0);
  await Promise.resolve();
  t.mock.timers.tick(2500);
  await Promise.resolve();
  assert.equal(found, true);
  t.mock.timers.tick(60000);
  assert.equal(calls, 2);
  probe.stop();
});

test("a last PTY frame arriving during a probe is not lost and idle retries stop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  let calls = 0;
  const probe = sessionProbe(async () => { calls++; return false; }, () => false);
  probe.activity();
  t.mock.timers.tick(600);
  probe.activity();
  await Promise.resolve();
  t.mock.timers.tick(2500);
  await Promise.resolve();
  assert.equal(calls, 2);
  probe.refresh();
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(5000); await Promise.resolve(); }
  assert.equal(calls, 5);
  probe.refresh();
  probe.stop();
  t.mock.timers.tick(5000);
  assert.equal(calls, 5);
});

test("Retry reuses only the pending title after the initial idle checks expire", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const assigned = [];
  let visible = false;
  const tracker = watchSessionTitle("codex", "", async prefix => {
    assert.equal(prefix, mine.slice(0, 29));
    return visible ? entries : [{ sessionId: other }];
  }, id => assigned.push(id), 1250);
  tracker.feed(bytes(title(mine)));
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(1500); await Promise.resolve(); }
  assert.deepEqual(assigned, []);
  visible = true;
  tracker.retry();
  t.mock.timers.tick(300);
  await Promise.resolve();
  assert.deepEqual(assigned, [mine]);
  tracker.stop();
});

test("a quiet pane gets one follow-up when the writable file appears after the last frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const probe = sessionProbe(async () => { calls++; return false; }, () => false);
  probe.activity();
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(3000); await Promise.resolve(); }
  assert.equal(calls, 2);
  probe.stop();
});
