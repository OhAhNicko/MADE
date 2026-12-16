import type { ProjectColorId } from "../store/recentProjectsSlice";
import type { Tab } from "../types";

export interface ProjectColorPlan {
  /** What to paint with in THIS render: the stored map plus this pass's picks. */
  colors: Record<string, ProjectColorId>;
  /** Picks the store does not hold yet. Commit them from an effect. */
  assigns: Array<[string, ProjectColorId]>;
}

/**
 * Give every visible project tab a colour and keep visible projects apart
 * for as long as the palette lasts.
 *
 * PURE, on purpose. This used to write to the store from inside both tab bars'
 * render, pick at random, and judge "free" against every project MADE had ever
 * remembered. With all eleven colours remembered, a ninth open project could
 * only be handed a colour another open tab already wore; the dedup pass then
 * reassigned it, to another worn colour, on every render. Each round was a
 * store write, and each write re-rendered the bar and re-serialised the whole
 * persisted store. The window never painted again (2026-12-16).
 *
 * Three rules make that impossible:
 *  1. No store access here. Callers paint from `colors` and commit `assigns`
 *     after render (`useProjectColors`).
 *  2. "Free" means not worn by a VISIBLE project. Colours that only hidden
 *     projects remember are exactly the ones to hand out.
 *  3. Nothing is reassigned unless a free colour exists. When the palette is
 *     exhausted, open projects share. Committing a plan and planning again
 *     therefore always yields no further assigns.
 *
 * Deterministic: equal input gives equal output, so two renders before the
 * commit lands paint the same colours.
 */
export function planProjectColors(
  visibleTabs: readonly Tab[],
  projectColors: Record<string, ProjectColorId>,
  palette: readonly string[],
): ProjectColorPlan {
  const colors = { ...projectColors };
  const assigns: Array<[string, ProjectColorId]> = [];

  const dirs: string[] = [];
  for (const tab of visibleTabs) {
    if (tab.isKanbanTab || tab.isDevServerTab || tab.isServersTab || tab.isSettingsTab) continue;
    const dir = (tab.workingDir ?? "").replace(/\\/g, "/");
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }

  // How often each colour is remembered at all. Breaks ties between free
  // colours, so the one fewest projects share goes first.
  const remembered = new Map<string, number>();
  for (const id of Object.values(colors)) if (id) remembered.set(id, (remembered.get(id) ?? 0) + 1);
  const leastRemembered = (candidates: readonly string[]) => {
    let best: string | undefined;
    for (const id of candidates) {
      if (best === undefined || (remembered.get(id) ?? 0) < (remembered.get(best) ?? 0)) best = id;
    }
    return best;
  };

  // Keep the first visible holder of each colour. Everything after it, and
  // every project with no colour yet, waits for a free one.
  const worn = new Set<string>();
  const waiting: string[] = [];
  for (const dir of dirs) {
    const id = colors[dir];
    // null is the user's explicit "no colour" and is never auto-filled.
    if (id === null) continue;
    if (id !== undefined && !worn.has(id)) worn.add(id);
    else waiting.push(dir);
  }

  for (const dir of waiting) {
    const free = leastRemembered(palette.filter((id) => !worn.has(id)));
    // No free colour: a duplicate keeps what it has. Only a project with no
    // colour at all still needs one, and takes the least shared.
    const pick = free ?? (colors[dir] === undefined ? leastRemembered(palette) : undefined);
    if (pick === undefined) continue;
    const previous = colors[dir];
    if (previous) remembered.set(previous, (remembered.get(previous) ?? 1) - 1);
    remembered.set(pick, (remembered.get(pick) ?? 0) + 1);
    worn.add(pick);
    colors[dir] = pick as ProjectColorId;
    assigns.push([dir, pick as ProjectColorId]);
  }

  return { colors, assigns };
}
