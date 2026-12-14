import { validSlug, type ComposerModel, type ModelChoice } from "./composer-models.ts";

export interface AgyEntry { id: string; name: string }
const order = ["none", "low", "medium", "high", "xhigh", "max"];
const suffix = /\s+\((none|low|medium|high|xhigh|extra high|max)\)$/i;
const clean = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

export function agyLabel(label: string) {
  const match = suffix.exec(label);
  return {
    name: match ? label.slice(0, match.index) : label,
    effort: match?.[1].toLowerCase().replace("extra high", "xhigh"),
  };
}

/** Keep CLI order. The listing has no release dates. Group before limiting
 * so a model with four levels uses one row and all four remain selectable. */
export function agyModels(entries: AgyEntry[]): ComposerModel[] {
  const families = new Map<string, ComposerModel>();
  for (const item of entries) {
    if (!validSlug(item.id) || typeof item.name !== "string" || !item.name.trim()) continue;
    const { name, effort } = agyLabel(item.name.trim());
    if (/^orchestrator(?:\s|$)/i.test(name) || /(?:^|-)orchestrator(?:-|$)/i.test(item.id)) continue;
    const key = clean(name);
    let family = families.get(key);
    if (!family) {
      family = { id: item.id, name, efforts: [], defaultEffort: effort };
      families.set(key, family);
    }
    if (effort && !family.efforts.includes(effort)) {
      family.efforts.push(effort);
      (family.variants ??= []).push({ ...item, effort });
    }
  }
  return Array.from(families.values()).slice(0, 5).map(model => ({
    ...model, efforts: order.filter(level => model.efforts.includes(level)),
  }));
}

export function agyVariant(model: ComposerModel, value: string) {
  const key = clean(value);
  return model.variants?.find(v => clean(v.id) === key || clean(v.name) === key);
}

export function activeAgyModel(models: ComposerModel[], value: string) {
  const key = clean(agyLabel(value).name);
  return models.find(m => clean(m.name) === key || clean(m.id) === key || agyVariant(m, value));
}

/** A level choice must use the exact variant returned by this account.
 * In particular, "xhigh" from Neon must never carry over to Carbon. */
export function agySelection(model: ComposerModel, selected?: string) {
  const variant = model.variants?.find(v => v.effort === (selected ?? model.defaultEffort));
  if (model.variants?.length && !variant) return;
  return { id: variant?.id ?? model.id, name: variant?.name ?? model.name, effort: variant?.effort };
}

// The status line may use the display label as its id. Only match the
// requested variant, never a sibling with another effort in the same family.
export function matchesAgyChoice(actual: ModelChoice | undefined, choice: ModelChoice, label?: string) {
  if (!actual?.id) return false;
  const observed = agyLabel(actual.id);
  const level = observed.effort ?? actual.effort?.toLowerCase();
  if (choice.effort && level && choice.effort !== level) return false;
  if (clean(actual.id) === clean(choice.id)) return true;
  if (!label || clean(observed.name) !== clean(agyLabel(label).name)) return false;
  return !choice.effort || level === choice.effort;
}
