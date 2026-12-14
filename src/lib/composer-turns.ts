/** Structured image metadata only. Inline transcript bytes are loaded by
 * record offset, byte length and slot once a thumbnail enters the viewport. */
export interface ChatImage {
  path?: string;
  source?: [number, number, number];
  localPath?: string;
  capture?: boolean;
  dataUri?: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "command" | "agent" | "image" | "complete";
  phase?: "progress" | "final";
  images?: ChatImage[];
  text: string;
  id?: string;
  output?: string;
}

export interface ChatTurn {
  prompt: string;
  reply: string;
}

/** One entry per rendered user bubble, even when two prompts are identical.
 * Keep the latest assistant reply, skipping command output and agent events. */
export function conversationTurns(rows: readonly ChatMessage[], pending?: string): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const row of rows) {
    if (row.role === "user") turns.push({ prompt: row.text || "Image attachment", reply: "" });
    if (row.role === "assistant" && turns.length) turns[turns.length - 1].reply = row.text;
  }
  if (pending) turns.push({ prompt: pending, reply: "" });
  return turns;
}

/** Read the turn crossing the top inset. The final prompt may never reach
 * that inset, so the bottom of the scroll range always selects the last one. */
export function visibleTurn(offsets: number[], top: number, height: number, scrollHeight: number) {
  if (!offsets.length) return -1;
  if (top + height >= scrollHeight - 1) return offsets.length - 1;
  const line = top + Math.min(height / 4, 80);
  let i = offsets.length - 1;
  while (i > 0 && offsets[i] > line) i--;
  return i;
}
