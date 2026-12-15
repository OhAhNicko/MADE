import { listError, MAX_LIST_BYTES } from "./prompt-list.ts";
import type { LibraryInput, LibraryItem, Project, SentPrompt } from "./prompt-library.ts";

// Named slots are replaced once, after item boundaries have been chosen.
// A value containing Markdown dividers or another template stays literal.
const slot = /\{\{\s*([\p{L}_][\p{L}\p{N}_. -]{0,62}?)\s*\}\}/gu;
export function templateVariables(prompts: string[]) {
  return [...new Set(prompts.flatMap(text => [...text.matchAll(slot)].map(m => m[1])))];
}
export function fillVariables(prompts: string[], values: Record<string, string>) {
  // Bound expansion before allocating one large string for repeated slots.
  let inserted = 0;
  const resolved = prompts.map(text => text.replace(slot, (_, key) => {
    const value = Object.prototype.hasOwnProperty.call(values, key) && values[key];
    if (!value || !value.trim()) throw new Error("Fill in " + key + ".");
    inserted += value.length;
    if (inserted > MAX_LIST_BYTES) throw new Error("Use shorter values to keep the list under 64 KB.");
    return value;
  }));
  const problem = listError(resolved.join("\n\n"));
  if (problem) throw new Error(problem);
  if (!resolved.length || resolved.some(text => !text.trim())) throw new Error("Enter a prompt first.");
  return resolved;
}

export function selectPrompts(previous: string[], order: string[], id: string, anchor?: string) {
  const start = anchor ? order.indexOf(anchor) : -1;
  const end = order.indexOf(id);
  if (end < 0) return previous;
  if (start >= 0) {
    const range = order.slice(Math.min(start,end), Math.max(start,end) + 1);
    return [...new Set([...previous, ...(start > end ? range.reverse() : range)])];
  }
  return previous.includes(id) ? previous.filter(key => key !== id) : [...previous, id];
}

export function sentInSession(entry: Pick<SentPrompt, "source" | "sessionId" | "terminalId">, terminalId: string, sessionId?: string) {
  if (entry.source === "legacy") return false;
  return entry.sessionId ? entry.sessionId === sessionId : entry.terminalId === terminalId;
}

export function sentOnDay(at: number, date: string) {
  if (!date) return true;
  if (!at) return false;
  const local = new Date(at);
  return [local.getFullYear(), String(local.getMonth() + 1).padStart(2, "0"),
    String(local.getDate()).padStart(2, "0")].join("-") === date;
}

export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
export function exportPrompts(items: LibraryItem[]) {
  // Never export history, session IDs, server addresses or delivery state.
  const text = JSON.stringify({ format: "made-prompts", version: 1,
    items: items.map(({ kind, title, prompts, folder, pinned }) => ({ kind, title, prompts, folder, pinned })) }, null, 2);
  if (new TextEncoder().encode(text).length > MAX_BUNDLE_BYTES) throw new Error("Select fewer prompts to export at once.");
  return text;
}

export function importPrompts(source: string, project: Project | null): LibraryInput[] {
  if (new TextEncoder().encode(source).length > MAX_BUNDLE_BYTES) throw new Error("Choose a prompt library up to 8 MB.");
  let data;
  try { data = JSON.parse(source.replace(/^\uFEFF/, "")); }
  catch { throw new Error("Choose a valid MADE prompts JSON file."); }
  if (data?.format !== "made-prompts" || data.version !== 1 || !Array.isArray(data.items) || !data.items.length)
    throw new Error("This file is not a supported MADE prompt library.");
  return data.items.map((row: Partial<LibraryItem>, i: number) => {
    if (!row || (row.kind !== "prompt" && row.kind !== "list") || typeof row.title !== "string"
      || typeof row.folder !== "string" || typeof row.pinned !== "boolean"
      || !Array.isArray(row.prompts) || !row.prompts.length || (row.kind === "prompt" && row.prompts.length !== 1)
      || row.prompts.some(text => typeof text !== "string" || !text.trim())
      || listError(row.prompts.join("\n\n")) || listError(row.title + row.folder))
      throw new Error("Check item " + (i + 1) + " in your library export.");
    return { kind: row.kind, title: row.title, prompts: row.prompts, folder: row.folder, pinned: row.pinned, project };
  });
}
