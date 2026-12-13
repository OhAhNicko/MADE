import assert from "node:assert/strict";
import test from "node:test";
import {
  addBrowserPaneLeft,
  addBrowserPaneRight,
  addKanbanPane,
  buildLayoutFromTemplate,
  countLeafPanes,
  findAllTerminalLeaves,
  findKanbanPaneId,
  splitPane,
} from "../src/lib/layout-utils.ts";
import { paneBatchCapacity, planPaneBatch } from "../src/lib/pane-batch.ts";

const grid = (count) => buildLayoutFromTemplate("test", 4, 4, count).layout;
const shells = (n) => Array(n).fill("shell");

function leaves(layout) {
  if (!layout) return [];
  return layout.type === "split" ? layout.children.flatMap(leaves) : [layout];
}

function assertCapacity(layout, expected, wideGrid = false) {
  const before = structuredClone(layout);
  assert.equal(paneBatchCapacity(layout, wideGrid), expected);
  assert.equal(planPaneBatch(layout, shells(expected + 1), wideGrid), null);
  if (expected > 0) {
    const plan = planPaneBatch(layout, shells(expected), wideGrid);
    assert.equal(plan.terminalIds.length, expected);
    assert.equal(countLeafPanes(plan.layout), (layout ? countLeafPanes(layout) : 0) + expected);
    const planned = new Map(leaves(plan.layout).map((pane) => [pane.id, pane]));
    for (const pane of leaves(layout)) assert.deepEqual(planned.get(pane.id), pane);
    assert.equal(paneBatchCapacity(plan.layout, wideGrid), 0);
  }
  assert.deepEqual(layout, before);
}

test("empty projects accept a full grid and reject empty requests", () => {
  assert.equal(planPaneBatch(null, [], false), null);
  assert.equal(planPaneBatch(grid(4), [], false), null);
  assertCapacity(null, 16);
  assertCapacity(grid(15), 1);
  assertCapacity(grid(16), 0);
});

test("mixed and repeated additions keep running sessions and return IDs in request order", () => {
  const running = {
    type: "terminal", id: "original", terminalId: "running", terminalType: "claude",
    sessionResumeId: "resume-me", renderer: "native", cwd: "/home/user/repo",
  };
  const types = ["shell", "codex", "claude", "codex", "agy"];
  const first = planPaneBatch(running, types, true);
  const second = planPaneBatch(first.layout, types, true);
  const terminals = findAllTerminalLeaves(second.layout);
  const byId = new Map(terminals.map((leaf) => [leaf.terminalId, leaf]));
  assert.equal(byId.size, 11);
  assert.equal(byId.get("running"), running);
  assert.equal(new Set(terminals.map((leaf) => leaf.id)).size, 11);
  for (const plan of [first, second]) {
    assert.deepEqual(plan.terminalIds.map((id) => byId.get(id).terminalType), types);
  }
});

test("wide grid and compact grid place the third terminal differently", () => {
  const compact = planPaneBatch(null, shells(3), false).layout;
  const wide = planPaneBatch(null, shells(3), true).layout;
  assert.equal(compact.children[0].direction, "vertical");
  assert.equal(wide.children[0].direction, "horizontal");
});

test("full side columns stay outside the grid with their position and width intact", () => {
  for (const [wrap, side] of [[addBrowserPaneLeft, 0], [addBrowserPaneRight, 1]]) {
    const { layout } = wrap(grid(14), "http://localhost:3000", 28, "parent");
    assertCapacity(layout, 2);
    const plan = planPaneBatch(layout, shells(2), false);
    assert.equal(plan.layout.children[side], layout.children[side]);
    assert.deepEqual(plan.layout.sizes, layout.sizes);
  }
});

test("Kanban reserves space, retains its ID and refuses a partial batch", () => {
  const layout = addKanbanPane(grid(10));
  assertCapacity(layout, 2, true);
  const plan = planPaneBatch(layout, ["claude", "codex"], true);
  assert.equal(findKanbanPaneId(plan.layout), findKanbanPaneId(layout));
  assertCapacity(addKanbanPane(addBrowserPaneRight(grid(10), "about:blank").layout), 1);
  assertCapacity({ type: "kanban", id: "board" }, 0);
});

test("manual splits nested inside a row retain all leaves and count toward capacity", () => {
  const base = grid(14);
  const editor = { type: "editor", id: "source", filePath: "/src/test.ts", serverId: "remote" };
  const layout = splitPane(base, findAllTerminalLeaves(base)[0].id, "horizontal", editor);
  assertCapacity(layout, 1);
});
