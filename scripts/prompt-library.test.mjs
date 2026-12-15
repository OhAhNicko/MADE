import test from "node:test";
import assert from "node:assert/strict";
import { createPromptLibrary, projectKey, SENT_LIMIT, SENT_LIMITS } from "../src/lib/prompt-library.ts";
import { historySignature, mightContain } from "../src/lib/sent-history.ts";
import { storage } from "./prompt-memory-store.mjs";

async function history(library, scope) {
  const rows = [];
  let after;
  do {
    const page = await library.querySent({scope, after});
    rows.push(...page.rows);
    after = page.after;
  } while (after);
  return rows;
}

const project = { path: "C:\\Dev\\Projects\\sample" };
const input = (title, overrides) => ({
  kind: "prompt", project, title, folder: "Review", prompts: ["Check " + title], ...overrides,
});
const row = (id, at, text = "Sort by date") => ({
  id: String(id), text, at, project, source: "composer", agent: "codex", terminalId: "pane-b", sessionId: "session-b",
});

test("project identity spans local Windows and mounted paths without merging remote or Linux projects", () => {
  const local = projectKey(project);
  assert.equal(local, projectKey({path: "c:/dev/projects/Sample/"}));
  assert.equal(local, projectKey({path: "/mnt/c/Dev/projects/sample/"}));
  const wsl = projectKey({path: "\\\\wsl$\\Ubuntu\\home\\Repo"});
  assert.equal(wsl, projectKey({path: "//wsl.localhost/ubuntu/home/Repo/"}));
  assert.notEqual(wsl, projectKey({path: "//wsl.localhost/ubuntu/home/repo"}));
  assert.notEqual(wsl, projectKey({path: "//wsl.localhost/debian/home/Repo"}));
  assert.notEqual(local, projectKey({...project, serverId: "server-1"}));
  assert.notEqual(projectKey(null), projectKey({path: "global"}));
  const remote = { path: "/app/Sample", serverId: "server-1" };
  assert.equal(projectKey(remote), projectKey({...remote, path: "/app/Sample/"}));
  assert.notEqual(projectKey(remote), projectKey({...remote, path: "/app/sample"}));
  assert.notEqual(projectKey(remote), projectKey({...remote, serverId: "server-2"}));
  assert.notEqual(projectKey({path: "/app/Sample"}), projectKey({path: "/app/sample"}));
});

test("simultaneous panes see committed saves, moves, pinning and ordering after reload", async () => {
  const db = storage();
  const library = createPromptLibrary(db);
  const changes = [];
  const off = library.subscribe(() => changes.push(library.getSnapshot()));
  const list = ["Step one\n\nStill one", "Step two\n---\ninside prompt two"];
  const [a, b, c] = await Promise.all([
    library.save(input("First")),
    library.save(input("Reusable", {kind: "list", prompts: list, project: null})),
    library.save(input("Third")),
  ]);
  assert.deepEqual(changes.map(s => s.items.length), [0,1,2,3]);
  off();
  assert.equal(library.getSnapshot(), library.getSnapshot());
  await library.reorder(c.id, a.id);
  await library.reorder(c.id, b.id);
  assert.deepEqual(library.getSnapshot().items.map(i => i.id), [c.id,b.id,a.id]);
  await library.pin(a.id, true);
  await library.save({...input("New name"), prompts: a.prompts, folder: "Checks", project: null, id: a.id, version: a.version});
  assert.equal(changes.length, 4);
  const reopened = createPromptLibrary(db);
  await reopened.init();
  assert.deepEqual(reopened.getSnapshot(), library.getSnapshot());
  assert.deepEqual(reopened.getSnapshot().items[1].prompts, list);
  const moved = reopened.getSnapshot().items[2];
  assert.ok(moved.pinned);
  assert.equal(moved.folder, "Checks");
  assert.equal(moved.project, null);
  await reopened.remove(a.id);
  assert.deepEqual(reopened.getSnapshot().items.map(i => i.id), [c.id,b.id]);
  await assert.rejects(reopened.save(moved), /no longer/);
});

test("content versions and run ownership protect against stale edits and late results", async () => {
  const library = createPromptLibrary(storage());
  const original = await library.save(input("First"));
  const item = () => library.getSnapshot().items[0];
  await library.mark(original, "working", "a", 10);
  await library.mark(original, "working", "b", 20);
  await library.mark(original, "blocked", "a", 10);
  await library.mark(original, "working", "a", 10);
  assert.equal(item().runId, "b");
  assert.equal(item().status, "working");
  await library.mark(original, "sent", "b", 20);
  assert.equal(item().status, "sent");
  await library.mark(original, "working", "b", 20);
  assert.equal(item().status, "working");
  await library.mark(original, "done", "b", 20);
  await library.pin(original.id, true);
  assert.equal(item().status, "done");
  await library.mark(original, "sent", undefined, 30);
  await library.mark(original, "blocked", "b", 20);
  assert.equal(item().status, "sent");
  const changed = await library.save({...item(), prompts: ["Revised"]});
  assert.equal(changed.version, original.version + 1);
  assert.equal(changed.status, undefined);
  assert.equal(changed.lastUsed, undefined);
  await library.mark(original, "working", "c", 40);
  await library.mark(original, "done", "c", 40);
  assert.equal(item().status, undefined);
  await assert.rejects(library.save({...original, title:"Stale edit"}), /Another pane/);
  await library.mark(changed, "working", "c", 40);
  await library.mark(changed, "blocked", "c", 40);
  assert.equal(item().status, "blocked");
  await library.remove(changed.id);
  await library.mark(changed, "done", "c", 40);
  assert.equal(library.getSnapshot().items.length, 0);
});

test("imports are atomic and preserve multiline bodies without accepting IDs or delivery metadata", async () => {
  const library = createPromptLibrary(storage());
  const a = await library.save(input("Existing"));
  const bundle = [{...a, status:"working", runId:"foreign"}, input("", {prompts:["# Check login\n\nVerify the redirect."]})];
  for (const bad of [input("Invalid", {prompts:["Bad\x1b[201~"]}), input("Too long", {prompts:["x".repeat(65537)]}),
    input("Two prompts", {prompts:["a", "b"]}), input("Empty", {prompts:["  "]}), input("Invalid", {folder: 3})]) {
    await assert.rejects(library.importItems([...bundle, bad]));
    assert.deepEqual(library.getSnapshot().items, [a]);
  }
  await library.importItems(bundle);
  const items = library.getSnapshot().items;
  assert.equal(items.length, 3);
  assert.notEqual(items[0].id, a.id);
  assert.equal(items[0].status, undefined);
  assert.equal(items[0].runId, undefined);
  assert.equal(items[1].title, "Check login");
  assert.deepEqual(items[1].prompts, bundle[1].prompts);
});

test("legacy history migrates once without inferred metadata, even after deleting entries and clearing history", async () => {
  const db = storage();
  const library = createPromptLibrary(db);
  const legacy = ["first", "second"];
  await library.init();
  await Promise.all([library.init(legacy), library.init(legacy), library.record(row("new", 200))]);
  const sent = await history(library);
  const [, original, other] = sent;
  assert.deepEqual(sent.map(e => e.text), ["Sort by date", ...legacy]);
  assert.equal(original.source, "legacy");
  assert.equal(original.project, null);
  assert.equal(original.at, 0);
  assert.equal(original.sessionId, undefined);
  await library.clearSent([original.id]);
  const second = createPromptLibrary(db);
  await second.init(legacy);
  assert.deepEqual((await history(second)).map(e => e.id), ["new", other.id]);
  await second.clearSent();
  const cleared = createPromptLibrary(db);
  await cleared.init(legacy);
  assert.deepEqual(await history(cleared), []);
});

test("history records every distinct send, ignores receipt replays and trims the oldest timestamps", async () => {
  const db = storage(Array.from({length: SENT_LIMIT}, (_,i) => row(i, SENT_LIMIT - i)));
  const library = createPromptLibrary(db);
  const entry = {...row("run:1", SENT_LIMIT + 10), source:"list", ref:{id:"saved", version:2}};
  await Promise.all([library.record(entry), library.record({...entry, at: SENT_LIMIT + 20}), library.record(row("pane-a", SENT_LIMIT + 5))]);
  const sent = await history(library);
  assert.equal(sent.length, SENT_LIMIT);
  assert.deepEqual(sent[0], entry);
  assert.equal(sent[1].id, "pane-a");
  assert.equal(sent.at(-1).at, 3);
});

const remote = { ...project, serverId: "server-1" };
const scope = projectKey(project);
const remoteScope = projectKey(remote);
const seed = (count, location = project) => Array.from({length:count}, (_,i) => ({
  ...row((location.serverId || "local") + i, count - i), project:location,
}));
const counts = library => Object.fromEntries(library.getSnapshot().projects
  .map(bucket => [projectKey(bucket.project), bucket.count]));

test("the search prefilter never excludes matching substrings, even in long or multilingual prompts", () => {
  const query = historySignature("query");
  assert.ok(mightContain(historySignature("search query"), query));
  assert.equal(mightContain(historySignature("search field focus restoration"), query), false);
  for (const text of ["Aa bb\n---\n\nVARIABLER: {{Färg}}", "漢字—Aa\u0301\u{1D11E}_ße", "ÅäÖ ".repeat(12000) + "Trailing match"]) {
    const body = text.toLowerCase();
    const signature = historySignature(body);
    for (const offset of [0, 1, 2, 6, Math.floor(body.length / 2), body.length - 8, body.length - 2]) {
      for (const length of [1,2,3,7,10]) {
        const snippet = body.slice(offset, offset + length);
        assert.ok(mightContain(signature, historySignature(snippet)), JSON.stringify(snippet));
      }
    }
  }
});

test("the 500 default applies independently per project and Saved opens without loading Sent", async () => {
  const db = storage([...seed(500), ...seed(500, remote)]);
  const library = createPromptLibrary(db);
  const read = db.querySent;
  const queries = [];
  db.querySent = async options => { queries.push(options); return read(options); };
  await library.init();
  await library.save(input("Reusable"));
  assert.equal(SENT_LIMIT, 500);
  assert.equal(library.getSnapshot().limit, 500);
  assert.ok(!("sent" in library.getSnapshot()));
  await library.record({...row("mounted", 501), project:{path:"/mnt/c/Dev/projects/sample/"}});
  await library.record(row("delayed", 0));
  assert.deepEqual(queries, []);
  assert.deepEqual(counts(library), {[scope]:500, [remoteScope]:500});
  const page = await library.querySent({scope, take:10});
  assert.equal(queries.length, 1);
  assert.equal(page.rows.length, 10);
  assert.equal(page.rows[0].id, "mounted");
  assert.equal((await history(library, scope)).at(-1).at, 2);
  assert.deepEqual(await history(library, remoteScope), seed(500, remote));
});

test("all retention choices persist, including unlimited, and pruning uses the newest per project", async () => {
  assert.deepEqual([...SENT_LIMITS].sort((a,b) => a - b), [0,50,100,250,500,1000]);
  const db = storage([...seed(500), ...seed(51, remote)]);
  const library = createPromptLibrary(db);
  const saved = await library.save(input("Preserve"));
  await assert.rejects(library.setLimit(-1, 0));
  assert.equal(library.getSnapshot().limit, 500);
  for (const limit of [1000, 0]) {
    await library.setLimit(limit, 0);
    const reopened = createPromptLibrary(db);
    await reopened.init();
    assert.equal(reopened.getSnapshot().limit, limit);
  }
  await library.record(row("first", 501));
  await library.record(row("second", 501));
  assert.deepEqual(counts(library), {[scope]:502, [remoteScope]:51});
  await library.setLimit(250, 252);
  await library.setLimit(100, 150);
  await library.setLimit(50, 51);
  assert.deepEqual(counts(library), {[scope]:50, [remoteScope]:50});
  const first = await history(library,scope);
  assert.deepEqual(first.slice(0,2).map(entry => entry.id), ["second", "first"]);
  assert.equal(first.at(-1).at, 453);
  assert.equal((await history(library, remoteScope)).at(-1).at, 2);
  assert.deepEqual(library.getSnapshot().items, [saved]);
  await library.setLimit(500, 0);
  const restored = createPromptLibrary(db);
  await restored.init();
  assert.deepEqual(counts(restored), {[scope]:50, [remoteScope]:50});
  assert.equal(restored.getSnapshot().limit, 500);
});

test("unlimited history exceeds 1,000 per project and returning to a finite limit prunes on new sends", async () => {
  const library = createPromptLibrary(storage(seed(500)));
  await library.setLimit(0, 0);
  await Promise.all(Array.from({length:501}, (_, i) => library.record(row(i, i + 501))));
  assert.deepEqual(counts(library), {[scope]:1001});
  await library.setLimit(1000, 1);
  await library.record(row("after", 1002));
  assert.deepEqual(counts(library), {[scope]:1000});
  assert.equal((await history(library, scope)).at(-1).at, 3);
});

test("stale cleanup counts from a second window cannot prune newer history", async () => {
  const db = storage([...seed(51), ...seed(2, remote)]);
  const a = createPromptLibrary(db), b = createPromptLibrary(db);
  await Promise.all([a.init(), b.init()]);
  await a.record(row("new", 52));
  await assert.rejects(b.setLimit(50, 1));
  await assert.rejects(b.clearScope(scope, 51));
  await assert.rejects(b.clearScope(undefined, 53));
  const reopened = createPromptLibrary(db);
  await reopened.init();
  assert.equal(reopened.getSnapshot().limit, 500);
  assert.deepEqual(counts(reopened), {[scope]:52, [remoteScope]:2});
  assert.equal((await history(reopened, scope))[0].id, "new");
});

test("a full project rejects stale confirmation even if the row count is unchanged", async () => {
  const db = storage(seed(500));
  const writer = createPromptLibrary(db);
  const settings = createPromptLibrary(db);
  await Promise.all([writer.init(), settings.init()]);
  const { historyVersion } = settings.getSnapshot();
  await writer.record(row("replacement", 501));
  await assert.rejects(settings.clearScope(scope, 500, historyVersion), /History changed/);
  assert.equal(settings.getSnapshot().historyVersion, writer.getSnapshot().historyVersion);
  await assert.rejects(settings.setLimit(250, 250, historyVersion), /History changed/);
  assert.equal(settings.getSnapshot().limit, 500);
  assert.equal((await history(settings, scope))[0].id, "replacement");
  await settings.setLimit(250, 250, settings.getSnapshot().historyVersion);
  assert.equal((await history(settings, scope)).length, 250);
});

test("scope cleanup, selective deletion and clear all keep saved workflows and the chosen limit", async () => {
  const db = storage([...seed(150), ...seed(4, remote)]);
  const library = createPromptLibrary(db);
  await library.init(["Earlier"]);
  const saved = await library.save(input("Workflow", {kind:"list", prompts:["A","B"]}));
  await library.setLimit(250, 0);
  await library.clearSent(["local0", "local0", "missing", "server-10"]);
  assert.deepEqual(counts(library), {[scope]:149, [remoteScope]:3, [projectKey(null)]:1});
  await library.clearScope(scope, 149);
  assert.deepEqual(counts(library), {[remoteScope]:3, [projectKey(null)]:1});
  assert.deepEqual(await history(library,scope), []);
  await library.clearScope(undefined, 4);
  const restored = createPromptLibrary(db);
  await restored.init(["Earlier"]);
  assert.deepEqual(await history(restored), []);
  assert.deepEqual(restored.getSnapshot().projects, []);
  assert.equal(restored.getSnapshot().limit, 250);
  assert.deepEqual(restored.getSnapshot().items, [saved]);
});

test("clearing saved items keeps history and rejects later status updates", async () => {
  const db = storage();
  const library = createPromptLibrary(db);
  const saved = await library.save(input("First"));
  await library.save(input("Global", {project:null}));
  await library.record({...row("1", 10), ref:saved});
  await library.clearItems();
  await library.mark(saved, "sent");
  const reopened = createPromptLibrary(db);
  await reopened.init();
  assert.deepEqual(reopened.getSnapshot().items, []);
  assert.deepEqual((await history(reopened))[0].ref, {id:saved.id, version:saved.version});
});

test("an unavailable database surfaces a retryable error and never overwrites the last saved rows", async () => {
  const db = storage();
  const first = createPromptLibrary(db);
  const existing = await first.save(input("First"));
  const load = db.load;
  db.load = async () => { throw new Error("Access denied"); };
  const next = createPromptLibrary(db);
  await assert.rejects(next.init(), /Access denied/);
  await assert.rejects(next.save(input("Missing")), /Access denied/);
  assert.equal(next.getSnapshot().ready, false);
  assert.match(next.getSnapshot().error, /Access denied/);
  db.load = load;
  await next.init();
  assert.equal(next.getSnapshot().ready, true);
  assert.equal(next.getSnapshot().error, undefined);
  assert.deepEqual(next.getSnapshot().items, [existing]);
});

test("failed transactions retain the previous snapshot and subsequent writes can recover", async () => {
  const db = storage();
  const library = createPromptLibrary(db);
  const original = await library.save(input("First"));
  const write = db.commit;
  const writeHistory = db.updateHistory;
  db.commit = async () => { throw new DOMException("Full", "QuotaExceededError"); };
  db.updateHistory = db.commit;
  await assert.rejects(library.save(input("Unsaved")), /space/);
  assert.match(library.getSnapshot().error, /space/);
  assert.deepEqual(library.getSnapshot().items, [original]);
  await assert.rejects(library.record(row("1", 200)), /space/);
  assert.match(library.getSnapshot().error, /space/);
  assert.equal(db.sent.length, 0);
  db.commit = write;
  db.updateHistory = writeHistory;
  await library.mark(original, "sent");
  assert.match(library.getSnapshot().error, /Sent history/);
  await library.record(row("2", 300));
  assert.equal(library.getSnapshot().error, undefined);
  assert.deepEqual((await history(library)).map(r => r.id), ["2"]);
});
