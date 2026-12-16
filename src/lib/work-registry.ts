import type { WorkView } from "./work-pause.ts";
import type { SavedOwner } from "./work-recovery";

export interface WorkOwner {
  view: WorkView;
  pause: () => void;
  resume: () => void;
  idle: () => Promise<boolean>;
  current: () => boolean;
  snapshot: () => Promise<SavedOwner>;
}

const owners = new Map<string, WorkOwner>();
const listeners = new Set<() => void>();
let snapshot: WorkView[] = [];
function refresh() {
  snapshot = Array.from(owners.values(), owner => owner.view);
  for (const listener of listeners) listener();
}
export const workViews = () => snapshot;
export function watchWork(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function registerWork(owner: WorkOwner) {
  const id = owner.view.id;
  owners.set(id, owner);
  refresh();
  return () => {
    if (owners.get(id) === owner) { owners.delete(id); refresh(); }
  };
}
export function workOwner(id: string) { return owners.get(id); }
export function workPending(id: string) {
  const phase = owners.get(id)?.view.phase;
  return phase === "pausing" || phase === "resuming";
}
export const hasWork = () => snapshot.some(p => p.phase !== "idle" || p.draft);
export const protectedWork = (id: string) => {
  const view = owners.get(id)?.view;
  return !!view && (view.phase !== "idle" || !!view.draft);
};
export function showWork() { window.dispatchEvent(new Event("made:work-panel")); }
