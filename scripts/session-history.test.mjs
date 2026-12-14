import test from "node:test";
import assert from "node:assert/strict";
import { filterHistory, historyAction, historyPath, includesProject, isHistoryCommand } from "../src/lib/session-history.ts";

const source = { terminalId: "pane", cli:"codex", backend:"wsl", cwd:"/repo" };
const saved = { cli:"codex", cwd:"/repo", title:"Improve navigation", preview:"Updated the settings page", modifiedMs: 200, model:"gpt-test" };
const second = { cli:"claude", cwd:"/repo/ui", title:"Audit settings", preview:"Checked fixtures", modifiedMs: 100 };

test("workspace, project and all are path-segment aware", () => {
  assert.equal(includesProject("workspace", "/repo/ui", "/repo/ui", "/repo"), true);
  assert.equal(includesProject("workspace", "/repo/api", "/repo/ui", "/repo"), false);
  assert.equal(includesProject("project", "/repo/api", "/repo/ui", "/repo"), true);
  assert.equal(includesProject("project", "/repo-copy", "/repo/ui", "/repo"), false);
  assert.equal(includesProject("all", "/repo-copy", "/repo/ui", "/repo"), true);
  assert.equal(historyPath("C:\\Demo\\", "windows"), "c:/demo");
  assert.notEqual(historyPath("/Repo", "wsl"),historyPath("/repo", "wsl"));
});

test("history searches titles, replies and model and sorts without mutating input", () => {
  const rows = [second,saved];
  assert.deepEqual(filterHistory(rows, "settings GPT-test", "", false), [saved]);
  assert.deepEqual(filterHistory(rows, "settings", "claude", false), [second]);
  assert.deepEqual(filterHistory(rows, "", "", false), [saved,second]);
  assert.deepEqual(filterHistory(rows, "", "", true), [second,saved]);
  assert.deepEqual(rows,[second,saved]);
});

test("a history choice focuses an existing pane or resumes on a matching launch target", () => {
  assert.equal(historyAction(source, saved),"replace");
  assert.equal(historyAction(source, {...second,cwd:source.cwd}),"new");
  assert.equal(historyAction(source, {...saved,cwd:"/another"}),"new");
  assert.equal(historyAction(source, {...second,open:true}),"focus");
  assert.equal(historyAction(source, {...saved,current:true}),"focus");
});

test("bare /resume opens history in v2 Chat only, including the space added by autocomplete", () => {
  for (const text of ["/resume", "/resume ", "  /RESUME\n"]) {
    assert.equal(isHistoryCommand(text, true), true);
    assert.equal(isHistoryCommand(text, false), false);
    assert.equal(isHistoryCommand(text, true, true), false);
  }
  for (const text of ["/resume named-session", "/resume\nmore", "Explain /resume", "/resume-other", "/res"]) {
    assert.equal(isHistoryCommand(text, true), false);
  }
});
