import test from "node:test";
import assert from "node:assert/strict";
import { captureRecentLayouts, restoreLayout, tabsToRestore } from "../src/lib/restore-sessions.ts";
import { sessionBinding, sessionScope } from "../src/lib/session-ownership.ts";

const env = {
  terminalBackend: "native", servers: [{ id: "host", host: "dev", username: "user" }],
  toWslPath: path => path.replace(/^C:\\/, "/mnt/c/"),
};
const id = "01900000-1000-4010-9abc-123456789abc";
const other = "01900000-1000-4010-9def-123456789def";
const scope = sessionScope("codex", "native", "/project");
const tab = { id: "work", workingDir: "/project" };
const leaf = (name, target = scope, sid = id) => ({
  type: "terminal", terminalType: "codex", terminalId: name,
  sessionResumeId: sid, sessionBinding: sessionBinding(target, sid),
});

test("missing restore preference defaults on, explicit off keeps pinned and system tabs", () => {
  const tabs = [tab, { isPinned: true }, { isSettingsTab: true }, { isHibernated: true }];
  assert.deepEqual(tabsToRestore(tabs), tabs);
  assert.deepEqual(tabsToRestore(tabs, false), tabs.slice(1, 3));
});

test("a stale or unverified sibling cannot claim a dormant pane's id", () => {
  const stale = leaf("stale", sessionScope("codex", "native", "/elsewhere"));
  const bare = { ...leaf("bare"), sessionBinding: undefined };
  const sibling = leaf("sibling", scope, other);
  const own = leaf("own");
  const duplicate = leaf("duplicate");
  const taken = new Set();
  restoreLayout({ type: "split", children: [stale, bare] }, tab, env, taken);
  restoreLayout({ type: "split", children: [own, sibling] }, { ...tab, isHibernated: true }, env, taken);
  restoreLayout(duplicate, tab, env, taken);
  assert.equal(own.sessionResumeId, id);
  assert.equal(sibling.sessionResumeId, other);
  for (const dropped of [stale, bare, duplicate]) assert.equal(dropped.sessionResumeId, undefined);
});

test("a pending switch never revives the previous id, including after an invalid candidate", () => {
  const pending = { prefix: other.slice(0, 29), scope, switching: true };
  for (const candidate of [pending, { ...pending, prefix: "bad" }, { ...pending, scope: "wrong" }]) {
    const node = { ...leaf("switch"), sessionPending: candidate };
    restoreLayout(node, tab, env);
    assert.equal(node.sessionResumeId, undefined);
    assert.equal(node.sessionBinding, undefined);
    assert.deepEqual(node.sessionPending, candidate === pending ? pending : undefined);
  }
  const template = { ...leaf("template"), sessionPending: pending };
  restoreLayout(template, null, env);
  assert.equal(template.sessionPending, undefined);
  assert.equal(template.sessionResumeId, undefined);
});

test("restore validates the SSH host, real split directory, CLI, WSL and Windows targets", () => {
  const ssh = sessionScope("codex", "ssh", "/project", JSON.stringify(["host", "dev", "user"]));
  const remote = { ...tab, serverId: "host" };
  const valid = leaf("remote", ssh);
  restoreLayout(valid, remote, env);
  assert.equal(valid.sessionResumeId, id);
  const stale = leaf("remote", ssh);
  restoreLayout(stale, remote, { ...env, servers: [{ ...env.servers[0], host: "new" }] });
  assert.equal(stale.sessionResumeId, undefined);
  const changed = { ...leaf("changed"), terminalType: "claude" };
  restoreLayout(changed, tab, env);
  assert.equal(changed.sessionResumeId, undefined);
  const dir = { ...leaf("split", sessionScope("codex", "windows", "C:/Project/Sub")), cwd: "C:\\project\\sub" };
  restoreLayout(dir, { ...tab, backend: "windows" }, env);
  assert.equal(dir.sessionResumeId, id);
  const wsl = { ...tab, backend: "wsl", workingDir: "C:\\project" };
  const ubuntu = leaf("wsl", sessionScope("codex", "wsl", "/mnt/c/project", "Ubuntu"));
  restoreLayout(ubuntu, wsl, env);
  assert.equal(ubuntu.sessionResumeId, id);
  restoreLayout(ubuntu, wsl, { ...env, wslDistro: "Debian" });
  assert.equal(ubuntu.sessionResumeId, undefined);
});

test("active tab wins over its duplicate, while server and closed layouts remain independent", () => {
  const active = { ...tab, layout: leaf("active") };
  const fresh = { ...tab, id: "new", layout: { type: "terminal", terminalId: "fresh" } };
  const remote = { ...tab, id: "remote", serverId: "host", layout: leaf("remote") };
  const projects = [{ path: "/project" }, { path: "/project", serverId: "host" }];
  const recent = captureRecentLayouts(projects, [active, fresh, remote], active.id);
  assert.equal(recent[0].lastLayout, active.layout);
  assert.equal(recent[1].lastLayout, remote.layout);
  const closed = captureRecentLayouts(recent, [fresh]);
  assert.equal(closed[0].lastLayout, fresh.layout);
  assert.equal(closed[1], recent[1]);
  assert.equal(projects[0].lastLayout, undefined);
});
