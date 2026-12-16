/** Codex 0.177 exposes asynchronous questions in the live follow-up stack.
 * The collapsed summary is not the answer editor. Never send an answer to
 * the ordinary prompt, a transcript item, a partial menu or scrollback. */
export type CodexQueued = { kind: "codex-queued"; count: number };
export type CodexQuestion = {
  kind: "codex-question"; title: string; options: string[]; selected: number;
  page: number; count: number; draft: string; next: boolean; previous: boolean;
  window?: { first: number; total: number; hasOther: boolean };
};
export type CodexCard = CodexQueued | CodexQuestion | { kind: "codex-review" };

const header = /^(?:•\s*)?Queued follow-up inputs\s*$/iu;
const option = /^([›»])?\s*(\d{1,2})\.\s+(.+)$/u;
const unsafe = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const review = {kind: "codex-review"} as const;
const nextKey = "\x1b[1;2D";
const prevKey = "\x1b[1;2C";

// A long file path can wrap mid-word. Only a physical line break may
// account for a missing space. Never normalize the rest of the answer.
export function readDraft(rows: string[], expected?: string) {
  const draft = rows.join(" ");
  if (!expected || rows.length < 2 || draft === expected) return draft;
  let offset = 0;
  for (const row of rows) {
    if (expected[offset] === " ") offset++;
    if (!expected.startsWith(row, offset)) return draft;
    offset += row.length;
  }
  return offset === expected.length ? expected : draft;
}

export function codexCard(lines: readonly string[], expectedDraft?: string): CodexCard | undefined {
  let start = lines.length - 1;
  while (start >= 0 && !header.test(lines[start].trim())) start--;
  if (start < 0) return;
  const raw = lines.slice(start + 1);
  while (raw.length && !raw[raw.length - 1].trim()) raw.pop();
  const rows = raw.map(s => s.trim());
  // A history search has its own Enter binding, even when the ordinary
  // question shortcuts are still visible under it.
  if (rows.some(s => /^(?:reverse|forward)-i-search:/i.test(s))) return review;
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
    // A clipped question may show only the heading and part of the text.
    if (rows.some((s,i) => /^[─━═]{3,}/u.test(s) && /^[›»](?:\s|$)/u.test(rows[i+1] ?? ""))) return;
    return review;
  }
  const hints = rows.slice(footer).join(" ").replace(/\s+/g," ").replace(/shift\+/gi,"⇧").trim();
  const layout = /^enter submit (?:\^|⌃|ctrl\+)\] skip(?: option (\d+)\/(\d+))? ⇧→ (?:main prompt|prev question)(?: ⇧← (?:next question|queued messages))?$/iu.exec(hints);
  if (!layout) return review;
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
  let split = rows.findIndex((s,i) => i > first && i < end && option.test(s));
  const firstNumber = split >= 0 ? Number(option.exec(rows[split])![2]) : 1;
  const total = Number(layout[2]);
  if (layout[1] && (total < 2 || total > 33 || split < 0)) return review;
  if (!firstNumber || (!layout[1] && firstNumber !== 1)) return review;
  let selected = -1;
  const options: string[] = [];
  let draft = "";
  let hasOther = false;
  if (split >= 0) {
    let lastOption = split;
    for (let i = split; i < end; i++) {
      if (!rows[i]) continue;
      const match = option.exec(rows[i]);
      if (!match) {
        if (!options.length || !/^\s{4,}/.test(raw[i])) return review;
        options[options.length - 1] += " " + rows[i];
        continue;
      }
      if (+match[2] !== firstNumber + options.length || options.length >= 33) return review;
      if (match[1]) {
        if (selected !== -1) return review;
        selected = options.length;
      }
      lastOption = i;
      options.push(match[3]);
    }
    if (selected < 0 || (!total && options.length < 2)) return review;
    const lastNumber = firstNumber + options.length - 1;
    if (total && (+layout[1] !== firstNumber + selected || lastNumber > total)) return review;
    if (!total || lastNumber === total) {
      hasOther = true;
      const last = options.pop()!;
      const placeholder = options.some(s => /^other$/i.test(s)) ? "Other (write an answer)" : "Other";
      if (last !== placeholder && !(total && last === "Other (write an answer)")) {
        if (selected !== options.length) return review;
        draft = readDraft([option.exec(rows[lastOption])![3], ...rows.slice(lastOption+1,end)], expectedDraft);
      }
    } else if (options.some(label => /^Other(?: \(write an answer\))?$/.test(label))) return review;
  } else {
    // A free-text-only question has one input block below its heading.
    split = end - 1;
    while (split > first && rows[split - 1]) split--;
    draft = readDraft(rows.slice(split,end), expectedDraft);
    if (draft === "Type your answer") draft = "";
    if (rows.slice(first,end).some(s => /^[›»]/u.test(s))) return review;
  }
  const title = rows.slice(first,split).filter(Boolean).join(" ");
  if (!title || title.length > 4096 || [title,...options].some(s => s.endsWith("…"))) return review;
  return { kind:"codex-question", title, options, selected, page, count, draft, previous, next,
    ...(total && { window: { first:firstNumber, total, hasOther } }) };
}

export const questionKey = (q: CodexQuestion) => JSON.stringify([q.title,q.options,q.page,q.count,q.window]);
export function questionButtonLabel(card: CodexQuestion, draft: string, hasImages = false) {
  return draft.trim() || hasImages ? "Submit" : card.page === card.count ? "Skip and submit" : "Skip";
}
export type QuestionAction = "open" | "previous" | "next" | "skip" | "up" | "down" | "accept" | { index: number } | { text: string };

// The follow-up editor accepts a single text answer. A separate paste
// into the normal composer would go to a different turn.
export function answerWithImages(answer: string, paths: string[]) {
  if (!paths.length || paths.some(path => !path.trim() || path.includes('"') || unsafe.test(path)))
    throw new Error("Could not prepare the image references.");
  const text = [answer.trim(), paths.length === 1 ? "View image" : "View images",
    ...paths.map(path => '"' + path + '"')].filter(Boolean).join(" ");
  if (unsafe.test(answer)) throw new Error("Use a single line of plain text for your reply.");
  if (text.length > 4096) throw new Error("Shorten the answer or remove an image to fit the question editor.");
  return text;
}

export interface QuestionTransport {
  read: () => Promise<{ lines: string[]; bottom: boolean }>;
  write: (keys: string) => boolean | Promise<boolean>;
  current: () => boolean;
  pause?: () => Promise<void>;
  attach?: (answer: string) => Promise<string | undefined>;
}

/** Each operation must still refer to the displayed question. Never assume
 * a delay means the CLI moved, accepted a paste, or is ready for Enter. */
export async function sendQuestionAction(card: CodexCard, action: QuestionAction,
  {read,write,current,pause = () => new Promise(resolve => setTimeout(resolve,80)),attach}: QuestionTransport): Promise<boolean> {
  async function fresh(expected?: string) {
    if (!current()) return;
    const frame = await read().catch(() => null);
    return frame?.bottom && current() ? codexCard(frame.lines, expected) : undefined;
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
  if (action === "accept") return !!live.draft && await write("\r");
  if (action === "up" || action === "down")
    return !!live.window && !live.draft && await write(action === "up" ? "\x1b[A" : "\x1b[B");
  if (typeof action === "string" || live.draft) return false;

  if ("index" in action && (!Number.isInteger(action.index) || action.index < 0 || action.index >= live.options.length)) return false;
  if (attach) {
    if (live.window && !live.window.hasOther) return false;
    // Validate the question before creating or uploading images, then
    // check it again after this potentially slow operation before typing.
    const text = await attach("index" in action ? live.options[action.index] : action.text);
    if (!text || !current()) return false;
    return sendQuestionAction(card, {text}, {read,write,current,pause});
  }
  if ("index" in action) {
    // A clipped list may shift after navigation. A visible numbered
    // shortcut commits in one step when the cursor isn't in the text editor.
    const number = (live.window?.first ?? 1) + action.index;
    if (live.window && live.selected < live.options.length && number <= 9) return await write(String(number));
    const delta = action.index - live.selected;
    if (!delta) return await write("\r");
    if (!await write((delta < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(delta)))) return false;
  } else {
    if (live.window && !live.window.hasOther) return false;
    const text = action.text.trim();
    if (!text || text.length > 4096 || unsafe.test(action.text) ||
        (live.options.length ? /^Other(?: \(write an answer\))?$/.test(text) : text === "Type your answer")) return false;
    if (!await write("\x1b[200~" + text + "\x1b[201~")) return false;
  }
  for (let i = 0; i < 15; i++) {
    await pause();
    const after = await fresh("text" in action ? action.text.trim() : undefined);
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
