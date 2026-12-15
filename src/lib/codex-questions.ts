/** Codex 0.177 exposes asynchronous questions in the live follow-up stack.
 * The collapsed summary is not the answer editor. Never send an answer to
 * the ordinary prompt, a transcript item, a partial menu or scrollback. */
export type CodexQueued = { kind: "codex-queued"; count: number };
export type CodexQuestion = {
  kind: "codex-question"; title: string; options: string[]; selected: number;
  page: number; count: number; draft: string; next: boolean; previous: boolean;
};
export type CodexCard = CodexQueued | CodexQuestion | { kind: "codex-review" };

const header = /^(?:•\s*)?Queued follow-up inputs\s*$/iu;
const option = /^([›»])?\s*(\d{1,2})\.\s+(.+)$/u;
const unsafe = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const review = {kind: "codex-review"} as const;
const nextKey = "\x1b[1;2D";
const prevKey = "\x1b[1;2C";

export function codexCard(lines: readonly string[]): CodexCard | undefined {
  let start = lines.length - 1;
  while (start >= 0 && !header.test(lines[start].trim())) start--;
  if (start < 0) return;
  const raw = lines.slice(start + 1);
  while (raw.length && !raw[raw.length - 1].trim()) raw.pop();
  const rows = raw.map(s => s.trim());
  const summary = rows.findIndex(s => /^\?\s+\d+ questions?(?:\s*·.*)?$/i.test(s));
  if (summary >= 0) {
    const count = Number(rows[summary].match(/\d+/)?.[0]);
    const hint = rows[summary + 1] ?? "";
    const bottom = rows.slice(summary + 2).filter(Boolean);
    // The real collapsed stack sits immediately above the main editor.
    // Ignore a stale stack above a later answer or another dialog.
    if (bottom.some(s => /^(?:•|[›»]\s*\d+[.)])|enter to confirm|\[y\/n\]/iu.test(s))) return;
    const prompt = bottom.findIndex(s => /^[›»](?:\s|$)/u.test(s));
    if (prompt < 0) return review;
    if (prompt > 1 || (prompt === 1 && !/^[─━═]{3,}/u.test(bottom[0]))) return;
    if (count > 0 && count <= 32 && /^(?:shift\+|⇧)←\s+to answer$/iu.test(hint)) {
      return { kind: "codex-queued", count };
    }
    return review;
  }

  // Footer hints wrap on narrow panes. Only default bindings are safe to
  // automate. In particular, Escape may interrupt the running turn.
  let footer = rows.length - 1;
  while (footer >= 0 && !/^enter\s+submit\b/i.test(rows[footer])) footer--;
  if (footer < 0) {
    if (rows.some(s => /^(?:enter…|ente…|\d+ of\b)|\bsubmit\b|\bskip\b|^[›»]\s*\d+\./iu.test(s))) return review;
    return;
  }
  const hints = rows.slice(footer).join(" ").replace(/\s+/g," ").replace(/shift\+/gi,"⇧").trim();
  if (!/^enter submit (?:\^|⌃|ctrl\+)\] skip ⇧→ (?:main prompt|prev question)(?: ⇧← (?:next question|queued messages))?$/iu.test(hints)) {
    return review;
  }
  if (rows.some(s => unsafe.test(s))) return review;

  let first = 0;
  while (first < footer && !rows[first]) first++;
  if (/^↳/.test(rows[first])) {
    while (first < footer && rows[first]) first++;
    while (first < footer && !rows[first]) first++;
  }
  const position = /^(\d+) of (\d+)$/i.exec(rows[first] ?? "");
  const page = position ? +position[1] : 1;
  const count = position ? +position[2] : 1;
  const previous = /prev question/i.test(hints);
  const next = /next question/i.test(hints);
  if (!page || page > count || count > 32 || previous !== (page > 1) || next !== (page < count)) return review;
  if (position) first++;
  let end = footer;
  while (end > first && !rows[end - 1]) end--;
  let split = rows.findIndex((s,i) => i > first && i < end && /^([›»]\s*)?1\.\s+/u.test(s));
  let selected = -1;
  const options: string[] = [];
  let draft = "";
  if (split >= 0) {
    for (let i = split; i < end; i++) {
      if (!rows[i]) continue;
      const match = option.exec(rows[i]);
      if (!match) {
        if (!options.length || !/^\s{4,}/.test(raw[i])) return review;
        options[options.length - 1] += " " + rows[i];
        continue;
      }
      if (+match[2] !== options.length + 1 || options.length >= 33) return review;
      if (match[1]) {
        if (selected !== -1) return review;
        selected = options.length;
      }
      options.push(match[3]);
    }
    if (selected < 0 || options.length < 2) return review;
    const last = options.pop()!;
    const placeholder = options.some(s => /^other$/i.test(s)) ? "Other (write an answer)" : "Other";
    if (last !== placeholder) {
      if (selected !== options.length) return review;
      draft = last;
    }
  } else {
    // A free-text-only question has one input block below its heading.
    split = end - 1;
    while (split > first && rows[split - 1]) split--;
    draft = rows.slice(split,end).join(" ");
    if (draft === "Type your answer") draft = "";
    if (rows.slice(first,end).some(s => /^[›»]/u.test(s))) return review;
  }
  const title = rows.slice(first,split).filter(Boolean).join(" ");
  if (!title || title.length > 4096 || [title,...options].some(s => s.endsWith("…"))) return review;
  return { kind:"codex-question", title, options, selected, page, count, draft, previous, next };
}

export const questionKey = (q: CodexQuestion) => JSON.stringify([q.title,q.options,q.page,q.count]);
export function questionButtonLabel(card: CodexQuestion, draft: string) {
  return draft.trim() ? "Submit" : card.page === card.count ? "Skip and submit" : "Skip";
}
export type QuestionAction = "open" | "previous" | "next" | "skip" | { index: number } | { text: string };
interface Transport {
  read: () => Promise<{ lines: string[]; bottom: boolean }>;
  write: (keys: string) => boolean | Promise<boolean>;
  current: () => boolean;
  pause?: () => Promise<void>;
}

/** Each operation must still refer to the displayed question. Never assume
 * a delay means the CLI moved, accepted a paste, or is ready for Enter. */
export async function sendQuestionAction(card: CodexCard, action: QuestionAction,
  {read,write,current,pause = () => new Promise(resolve => setTimeout(resolve,80))}: Transport) {
  async function fresh() {
    if (!current()) return;
    const frame = await read().catch(() => null);
    return frame?.bottom && current() ? codexCard(frame.lines) : undefined;
  }
  const live = await fresh();
  if (!live || !current()) return false;
  if (card.kind === "codex-queued") {
    return action === "open" && live.kind === "codex-queued" && live.count === card.count && await write(nextKey);
  }
  if (card.kind !== "codex-question" || live.kind !== card.kind || questionKey(card) !== questionKey(live)
      || live.selected !== card.selected || live.draft !== card.draft) return false;
  if (action === "previous") return live.previous && await write(prevKey);
  if (action === "next") return live.next && await write(nextKey);
  if (action === "skip") return !live.draft && await write("\x1d");
  if (typeof action === "string" || live.draft) return false;

  if ("index" in action) {
    if (!Number.isInteger(action.index) || action.index < 0 || action.index >= live.options.length) return false;
    const delta = action.index - live.selected;
    if (!delta) return await write("\r");
    if (!await write((delta < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(delta)))) return false;
  } else {
    const text = action.text.trim();
    if (!text || text.length > 4096 || unsafe.test(action.text) ||
        (live.options.length ? /^Other(?: \(write an answer\))?$/.test(text) : text === "Type your answer")) return false;
    if (!await write("\x1b[200~" + text + "\x1b[201~")) return false;
  }
  for (let i = 0; i < 15; i++) {
    await pause();
    const after = await fresh();
    if (!after || !current()) return false;
    if (after.kind === "codex-review") continue;
    if (after.kind !== "codex-question" || questionKey(after) !== questionKey(card)) return false;
    if ("index" in action ? after.selected === action.index && !after.draft :
      after.draft === action.text.trim() && (after.selected < 0 || after.selected === after.options.length)) {
      return await write("\r");
    }
  }
  return false;
}
