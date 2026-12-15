import type { PromptRef } from "./prompt-library.ts";
import { listError, MAX_LIST_BYTES, parsePromptList } from "./prompt-list.ts";

export type ListItem = { text: string; ref?: PromptRef };

export interface PasteBlock {
  source: string;
  items: ListItem[];
  start: number;
  explicit: boolean;
  problem: string;
}

// Only the trailing paste field is parsed as Markdown. Rows from the library,
// imported files and individually edited prompts already have firm boundaries.
// After an external append, those parsed rows become independent entries too.
export function pasteBlock(items: ListItem[], previous: PasteBlock | undefined, source: string): PasteBlock {
  const prefix = previous?.items === items ? items.slice(0, previous.start) : items;
  const problem = listError(source);
  const { prompts, explicit } = parsePromptList(problem ? "" : source);
  return {
    items: [...prefix, ...prompts.map(text => ({ text }))],
    start: prefix.length, explicit, source, problem,
  };
}

export function importListItems(items: ListItem[], filename: string, bytes: ArrayBuffer) {
  if (!/\.md$/i.test(filename)) throw new Error("Choose a .md file.");
  if (bytes.byteLength > MAX_LIST_BYTES) throw new Error("Choose a Markdown file up to 64 KB.");
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Save the Markdown file in UTF-8 and try again.");
  }
  const block = pasteBlock(items, undefined, source);
  if (block.problem) throw new Error(block.problem);
  if (block.items.length === items.length) throw new Error("This file has no prompts.");
  const problem = listError(block.items.map(row => row.text).join("\n\n"));
  if (problem) throw new Error(problem);
  return block.items;
}

export function moveListItem(items: ListItem[], from: number, to: number) {
  if (!items[from] || !items[to] || from === to) return items;
  const ordered = items.slice();
  ordered.splice(to, 0, ...ordered.splice(from, 1));
  return ordered;
}

// Keep the source link during reorder, but never mark the saved original as
// sent when the user has edited its content in this particular list.
export function editListItem(items: ListItem[], index: number, text: string) {
  if (!items[index] || items[index].text === text) return items;
  const edited = items.slice();
  edited[index] = { text };
  return edited;
}

export function editorProblem(items: ListItem[]) {
  const empty = items.findIndex(item => !item.text.trim());
  if (empty >= 0) return "Enter text for prompt " + (empty + 1) + " or remove it.";
  return listError(items.map(item => item.text).join("\n\n"));
}
