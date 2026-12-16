/** Structured image metadata only. Inline transcript bytes are loaded by
 * record offset, byte length and slot once a thumbnail enters the viewport. */
export interface ChatImage {
  path?: string;
  source?: [number, number, number];
  revision?: string;
  sourceSession?: string;
  localPath?: string;
  capture?: boolean;
  dataUri?: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "command" | "agent" | "image" | "complete" | "event" | "continuation";
  phase?: "progress" | "candidate" | "final";
  /** One local reveal per live update. Never stored in the transcript. */
  reveal?: { from: number };
  images?: ChatImage[];
  /** A Codex exec wrapper reports the viewed path and image bytes under separate IDs. */
  codexView?: "nested" | "output";
  text: string;
  id?: string;
  output?: string;
  at?: string | number;
  /** A Codex answer to a queued question belongs to its existing turn. */
  question?: string;
  durationMs?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  action?: "command" | "coordinate" | "read" | "edit" | "search";
  failed?: boolean;
}

/** Local presentation events live only for this open conversation. Keep
 * their positions independent of cursor resets and partial transcript reads. */
export type ChatNotice = { at: number; text: string };

export function withChatNotices(rows: ChatMessage[], notices: readonly ChatNotice[]) {
  if (!notices.length) return rows;
  const result = [...rows];
  for (let i = notices.length - 1; i >= 0; i--) {
    const { at, text } = notices[i];
    const index = Math.min(rows.length, at);
    if ([rows[index], rows[index - 1]].some(row => row?.role === "event" && row.text === text)) continue;
    result.splice(index, 0, { role: "event", text });
  }
  return result;
}

/** Never send these rows back to the CLI. Keep image byte offsets attached
 * to the file they came from, even after the active session changes. */
export function beforeClear(rows: ChatMessage[], sessionId?: string): ChatMessage[] {
  const prior = rows.slice(-399).map(row => !row.images ? row : {
    ...row,
    images: row.images.map(image => image.source && !image.sourceSession
      ? { ...image, sourceSession: sessionId } : image),
  });
  return [...prior, { role: "event", text: "Context cleared" }];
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
