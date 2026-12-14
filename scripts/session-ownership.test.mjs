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
  a.feed(bytes(title(other)));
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
