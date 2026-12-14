import test from "node:test";
import assert from "node:assert/strict";
import { filterHistory, historyAction, historyPanelBounds, historyPath, includesProject, isHistoryCommand } from "../src/lib/session-history.ts";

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

test("History follows the dock center and opens above the entire composer", () => {
  const dock = { x: 294, y: 906, width: 1354, height: 96 };
  const rect = historyPanelBounds(dock, true, 1918, 1020);
  assert.equal(rect.left + rect.width / 2, dock.x + dock.width / 2);
  assert.equal(rect.top + rect.height, dock.y - 8);
  const split = historyPanelBounds({ x: 820, y: 435, width: 620, height: 110 }, true, 1600, 575);
  assert.equal(split.left + split.width / 2, 1130);
  assert.equal(split.top, 10);
  assert.equal(split.top + split.height, 427);
  const narrow = historyPanelBounds({ x: 12, y: 680, width: 364, height: 96 }, true, 1400, 800);
  assert.equal(narrow.left, 12);
  assert.equal(narrow.width, 364);
});

test("header Resume opens below its button and stays in the viewport at the edges", () => {
  const header = { x: 420, y: 50, width: 97, height: 18 };
  const normal = historyPanelBounds(header, false, 1918, 1020);
  assert.equal(normal.left, 420);
  assert.equal(normal.top, 76);
  const right = historyPanelBounds({ ...header, x: 1394 }, false, 1500, 900);
  assert.equal(right.left + right.width, 1490);
  const lower = historyPanelBounds({ ...header, y: 740 }, false, 1100, 930);
  assert.equal(lower.top + lower.height, 732);
  const small = historyPanelBounds({ x: 10, y: 340, width: 300, height: 90 }, true, 320, 445);
  assert.deepEqual(small, { left: 10, top: 10, width: 300, height: 322 });
});
