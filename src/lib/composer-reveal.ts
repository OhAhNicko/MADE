import { mergeMessages } from "./composer-images.ts";
import type { ChatMessage } from "./composer-turns";

/** Only strict extensions of a visible reply can animate in place.
 * A terminal redraw or a Markdown correction must not flash the old text. */
export function revealText(text: string, previous = "") {
  if (!text.trim() || !text.startsWith(previous) || !text.slice(previous.length).trim()) return;
  return { from: previous.length };
}

/** A terminal preview can arrive before the same text is persisted. Keep
 * that prefix still, as well as an existing final answer extended by Claude. */
export function mergeChatBatch(previous: ChatMessage[], incoming: ChatMessage[], live: boolean, preview?: string) {
  const rows = mergeMessages(previous, incoming);
  if (!live) return rows;
  for (let i = Math.max(0, previous.length - 1); i < rows.length; i++) {
    const row = rows[i];
    if (row.role !== "assistant" || row === previous[i]) continue;
    const prefix = previous[i]?.text ?? "";
    const added = row.text.slice(prefix.length).trimStart();
    let from = prefix;
    if (preview && added) {
      // The terminal may wrap a sentence or omit Markdown emphasis.
      const plain = (s: string) => s.replace(/[\s*`_]/g, "");
      if (plain(added) === plain(preview)) {
        preview = undefined;
        continue;
      }
      if (added.startsWith(preview)) {
        from = row.text.slice(0, row.text.length - added.length + preview.length);
        preview = undefined;
      }
    }
    const reveal = revealText(row.text, from);
    if (reveal) rows[i] = { ...row, reveal };
  }
  return rows;
}
