import type { TerminalType } from "../types";
import { agySelection } from "./agy-models.ts";
import { choiceFromArgs, modelArgs, type ComposerModel } from "./composer-models.ts";
import type { ChangeKind, ModelChange } from "./composer-control";

export interface ModelSelection extends ModelChange {
  model: ComposerModel;
  args: string[];
  fast: boolean;
}

/** Rebuild the desired settings from the last confirmed state. Nothing
 * from a superseded request should become a default or a paid speed change. */
export function modelSelection(cli: TerminalType, model: ComposerModel, kind: ChangeKind,
  active: { id: string; effort?: string; fast: boolean }, pending?: ModelSelection, selected?: string) {
  if (selected && !model.efforts.includes(selected)) return;
  const different = active.id.toLowerCase() !== model.id.toLowerCase();
  const previous = pending?.model.id === model.id ? pending : undefined;
  const fast = !!model.fast && (kind === "speed" ? !(previous?.fast ?? active.fast) : previous?.fast ?? active.fast);
  const variant = cli === "agy" ? agySelection(model, selected) : undefined;
  if (cli === "agy" && !variant) return;
  const previousEffort = previous?.choice.effort ?? active.effort;
  const effort = variant ? variant.effort : selected ??
    (cli === "claude" && different ? undefined : previousEffort && model.efforts.includes(previousEffort)
      ? previousEffort : cli === "codex" ? model.defaultEffort : undefined);
  const args = modelArgs(cli, variant ? { ...model, id: variant.id } : model, effort ?? "", fast);
  const choice = choiceFromArgs(args);
  if (!choice) return;
  if (!different && fast === active.fast && ((kind === "model" && !selected) || choice.effort === active.effort))
    return null;
  const pick: ModelSelection = { model, args, choice, fast, kind: different ? "model" : kind,
    variantName: variant?.name, speed: fast === active.fast ? undefined : fast ? "fast" : "standard" };
  return pick;
}

// Claude acknowledges /model and /effort separately. Persist each setting
// only after the corresponding command was confirmed.
export function modelSteps(cli: TerminalType, pick: ModelSelection): ModelSelection[] {
  if (cli !== "claude" || pick.kind !== "model" || !pick.choice.effort) return [pick];
  return [
    { ...pick, args: modelArgs(cli, pick.model, "", false), choice: {id: pick.choice.id} },
    { ...pick, kind: "effort" },
  ];
}
