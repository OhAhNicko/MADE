import type { PaneLayout, PaneLeaf, TerminalType } from "../types";
import {
  addPaneAsGrid,
  countLeafPanes,
  findKanbanPaneId,
  generatePaneId,
  generateTerminalId,
} from "./layout-utils.ts";

// Manual horizontal splits inside a vertical stack are a single cell to
// addPaneAsGrid. Count their actual leaves toward the 4x4 grid limit too.
// Full side columns wrap the grid and don't consume a cell.
function gridSize(layout: PaneLayout): number {
  if (layout.type === "split" && layout.direction === "horizontal") {
    const [left, right] = layout.children;
    const sidePane = (pane: PaneLayout) =>
      pane.type === "browser" || pane.type === "codereview" ||
      pane.type === "fileviewer" || pane.type === "game";
    if (sidePane(left)) return gridSize(right);
    if (sidePane(right)) return gridSize(left);
  }
  return countLeafPanes(layout);
}

function append(layout: PaneLayout | null, leaf: PaneLeaf, wideGrid: boolean): PaneLayout | null {
  if (!layout) return leaf;
  if (gridSize(layout) >= 16) return null;

  const next = addPaneAsGrid(layout, leaf, wideGrid);
  if (next === layout || countLeafPanes(next) !== countLeafPanes(layout) + 1) return null;

  // The grid helper recreates the board with a new ID when it reattaches it.
  // Keep the mounted board's identity across the whole batch.
  if (next.type === "split" && next.children[1].type === "kanban") {
    const id = findKanbanPaneId(layout);
    if (!id) return null;
    return { ...next, children: [next.children[0], { ...next.children[1], id }] };
  }
  return next;
}

/** Stage all panes before registering any terminals. IDs follow the requested
 * order, even when the grid fills gaps in earlier columns. */
export function planPaneBatch(
  layout: PaneLayout | null,
  types: readonly TerminalType[],
  wideGrid: boolean,
): { layout: PaneLayout; terminalIds: string[] } | null {
  const terminalIds: string[] = [];
  for (const terminalType of types) {
    const terminalId = generateTerminalId();
    layout = append(layout, { type: "terminal", id: generatePaneId(), terminalId, terminalType }, wideGrid);
    if (!layout) return null;
    terminalIds.push(terminalId);
  }
  return layout && terminalIds.length ? { layout, terminalIds } : null;
}

/** Probe the same insertion path as confirmation, including the Kanban limit
 * and layouts where a special pane becomes a side column after insertion. */
export function paneBatchCapacity(layout: PaneLayout | null, wideGrid: boolean): number {
  let capacity = 0;
  while (true) {
    const id = `capacity-${capacity}`;
    layout = append(layout, { type: "terminal", id, terminalId: id }, wideGrid);
    if (!layout) return capacity;
    capacity++;
  }
}
