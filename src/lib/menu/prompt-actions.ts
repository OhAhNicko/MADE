import { useLayoutEffect, useSyncExternalStore } from "react";
import { extractRefs } from "../knowledge/refs.ts";
import { getSurfaceActions, registerSurfaceActions, unregisterSurfaceActions, type SurfaceActions } from "../surface-actions.ts";

type Area = "library" | "builder";
type Kind = "panel" | "saved" | "list" | "sent" | "builder";
export type PromptAction = "new" | "saveDraft" | "saveChat" | "insert" | "useList" | "edit"
  | "duplicate" | "move" | "pin" | "copy" | "delete" | "insertSent" | "saveSent"
  | "copySent" | "deleteSent" | "up" | "down" | "remove" | "attachImage" | "togglePreview";

/** Reuse the authored message. Knowledge references are resolved again in
 * the destination project, so never copy their generated source documents. */
export function chatPromptText(text: string) {
  if (!text.trim() || /^MQ-[a-f0-9]{8}-\d+-\d+ · /.test(text) ||
      /^Prompt list · (?:Task \d+ of \d+|Final verification|Note \d+)$/.test(text)) return "";
  if (!text.trimEnd().endsWith("--- end project memory ---")) return text;
  const marker = /\r?\n\r?\n--- project memory \([^\r\n]+, knowledge revision \d+\) ---\r?\n/.exec(text);
  if (!marker) return text;
  const original = text.slice(0, marker.index);
  return extractRefs(original).length ? original : text;
}

export function promptSurface(terminalId: string, kind: Kind, id = "", pinned = false) {
  return {
    "data-ctx-surface": "prompts",
    "data-ctx-terminal-id": terminalId,
    "data-ctx-prompt-kind": kind,
    "data-ctx-id": id,
    "data-ctx-pinned": pinned ? "1" : "0",
    "data-ctx-compact": "1",
  };
}

// A saved prompt can appear in many panes simultaneously. Bind commands
// to the right-clicked pane and read its latest handler at execution time.
const role = (terminalId: string, area: Area) => `prompts:${area}:${terminalId}` as const;
type Handler = ((id: string) => void) & { disabledReason?: string };
export function promptAction(terminalId: string, area: Area, name: PromptAction): Handler | undefined {
  return getSurfaceActions(role(terminalId, area))?.[name];
}

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function chatSaveStatus(terminalId: string) {
  const save = promptAction(terminalId, "library", "saveChat");
  return save ? save.disabledReason ?? "" : undefined;
}

// The chat thread and the prompts panel are siblings. Track availability
// once per chat, including agents whose composer is temporarily unmounted.
export function useChatSaveStatus(terminalId: string) {
  return useSyncExternalStore(subscribe, () => chatSaveStatus(terminalId), () => undefined);
}

export function usePromptActions(
  terminalId: string,
  area: Area,
  actions: Partial<Record<PromptAction, (id: string) => void>>,
  disabled: Partial<Record<PromptAction, string>> = {},
) {
  const key = role(terminalId, area);
  useLayoutEffect(() => {
    const previous = chatSaveStatus(terminalId);
    const handlers: SurfaceActions = {};
    for (const name of Object.keys(actions) as PromptAction[]) {
      const action = actions[name];
      if (!action) continue;
      const disabledReason = disabled[name];
      handlers[name] = disabledReason ? Object.assign(() => {}, { disabledReason }) : action;
    }
    registerSurfaceActions(key, handlers);
    if (previous !== chatSaveStatus(terminalId)) for (const listener of listeners) listener();
  }, [key, terminalId, actions, disabled]);
  useLayoutEffect(() => () => {
    unregisterSurfaceActions(key);
    if (area === "library") for (const listener of listeners) listener();
  }, [key, area]);
}
