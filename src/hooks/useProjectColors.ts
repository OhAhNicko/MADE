import { useEffect } from "react";
import { useAppStore } from "../store";
import { PROJECT_COLOR_PRESETS, type ProjectColorId } from "../store/recentProjectsSlice";
import { planProjectColors } from "../lib/tab-colors";
import type { Tab } from "../types";

const PALETTE = PROJECT_COLOR_PRESETS.map((preset) => preset.id);

/**
 * Project colours for a tab bar: paint from the returned map now, and let the
 * effect below remember any new picks.
 *
 * The store write MUST stay in the effect. Writing during render is what
 * turned an unsatisfiable colour dedup into an endless render loop that
 * re-serialised the persisted store on every pass (see `planProjectColors`).
 * The plan is deterministic and settles after one commit, so this effect runs
 * once per real change and then has nothing left to do.
 */
export function useProjectColors(visibleTabs: readonly Tab[]): Record<string, ProjectColorId> {
  const projectColors = useAppStore((s) => s.projectColors);
  const setProjectColor = useAppStore((s) => s.setProjectColor);
  const plan = planProjectColors(visibleTabs, projectColors, PALETTE);
  // A value, not the array: the array is new on every render and would re-run
  // the effect each time even with nothing to commit.
  const pending = JSON.stringify(plan.assigns);
  useEffect(() => {
    for (const [dir, colorId] of JSON.parse(pending) as Array<[string, ProjectColorId]>) {
      setProjectColor(dir, colorId);
    }
  }, [pending, setProjectColor]);
  return plan.colors;
}
