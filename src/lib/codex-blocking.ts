import { readDraft, type QuestionTransport } from "./codex-questions.ts";

// Codex request_user_input is a blocking form, distinct from the asynchronous
// Shift+Left queue. Its digit keys submit immediately. Escape interrupts work.
export interface FormOption { number: number; label: string; description: string }
export interface BlockingQuestion {
  kind: "codex-form";
  page: number;
  count: number;
  title: string;
  options: FormOption[];
  selected: number;
  total: number;
  mode: "choices" | "notes" | "text";
  draft: string;
  countdown?: string;
}
export interface ConfirmUnanswered { kind: "codex-confirm"; count: number; selected: number }
export type BlockingCard = BlockingQuestion | ConfirmUnanswered;

const review = {kind: "codex-review"} as const;
const header = /^Question\s+(\d+)\/(\d+)(?:\s+\((\d+) unanswered\))?(?:\s*·\s*auto-resolves in (.+))?$/i;
const confirmTitle = "Submit with unanswered questions?";
const option = /^(\s*)([›»])?\s*(\d{1,2})\.\s+(\S.*)$/u;
const unsafe = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const trim = (line: string) => line.replace(/^\s*[│┃] ?|[│┃]\s*$/gu, "").trimEnd();

function confirmation(rows: string[]): ConfirmUnanswered | typeof review {
  const count = /^(\d+) unanswered questions?$/i.exec(rows[0] ?? "");
  const selected = rows.find(row => /^[›»]\s*[12]\./u.test(row));
  if (!count || !+count[1] || !selected || rows.filter(row => /^[›»]/u.test(row)).length !== 1) return review;
  const body = rows.slice(1).join(" ").replace(/\s+/g," ");
  const exact = /^[›»]?\s*1\. Proceed Submit with (\d+) unanswered questions? [›»]?\s*2\. Go back Return to the first unanswered question Press enter to confirm or esc to go back$/iu.exec(body);
  if (!exact || exact[1] !== count[1]) return review;
  return {kind:"codex-confirm", count:+count[1], selected:/[›»]\s*1\./u.test(selected) ? 1 : 2};
}

// Split aligned descriptions at the column used by the CLI. Keep wraps
// belonging to a label and wraps in the explanation separate.
function parseOptions(lines: string[]) {
  const options: FormOption[] = [];
  let selected = 0;
  let column = 0;
  let indent = 0;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const match = option.exec(raw);
    if (match && (!indent || match[1].length < indent)) {
      const [, , arrow, digit, content] = match;
      if (!+digit || (options.length && +digit !== options[options.length-1].number + 1)) return;
      if (arrow) {
        if (selected) return;
        selected = +digit;
      }
      indent = raw.length - content.length;
      const separator = /\s{2,}/.exec(content);
      const label = separator ? content.slice(0,separator.index) : content;
      const description = content.slice(label.length).trim();
      column = description ? raw.length - description.length : 0;
      options.push({number:+digit, label, description});
    } else {
      const last = options[options.length-1];
      if (!last || raw.search(/\S/) < indent) return;
      const left = (column ? raw.slice(0, column) : raw).trim();
      const right = column ? raw.slice(column).trim() : "";
      if (left) last.label += " " + left;
      if (right) last.description += " " + right;
    }
  }
  return { options, selected };
}

export function blockingCard(lines: readonly string[], expectedDraft?: string): BlockingCard | typeof review | undefined {
  let index = lines.length - 1;
  for (; index >= 0; index--) {
    const row = trim(lines[index]).trim();
    if (row === confirmTitle || header.test(row)) break;
    if (/^(?:•\s*)?Queued follow-up inputs$/i.test(row)) return;
  }
  if (index < 0) return;
  const head = trim(lines[index]).trim();
  const raw = lines.slice(index + 1).map(trim);
  while (raw.length && !raw[raw.length-1]) raw.pop();
  const rows = raw.map(s => s.trim());
  // A later main editor supersedes every older question in scrollback.
  if (rows.some((line,i) => /^[─━═]{3,}/u.test(line) && /^[›»](?:\s|$)/u.test(rows[i+1] ?? ""))) return;
  if (rows.some(row => unsafe.test(row) || /^(?:reverse|forward)-i-search:/i.test(row))) return review;
  if (head === confirmTitle) return confirmation(rows.filter(Boolean));
  const parsed = header.exec(head)!;
  const page = +parsed[1], count = +parsed[2];
  if (!page || page > count || count > 32 || +parsed[3] > count) return review;
  let footer = rows.length;
  while (footer > 0 && /^(?:option \d+\/\d+|tab (?:to add|or esc to clear) notes|enter to submit (?:answer|all)|←\s*\/\s*→|(?:ctrl\+|⌃|\^)p\s*\/|esc to interrupt)/iu.test(rows[footer-1])) footer--;
  const hints = rows.slice(footer).join(" ").replace(/[\s|]+/g," ").replace(/(?:ctrl\+|⌃)/gi,"^").trim();
  const footerMatch = /^(?:option (\d+)\/(\d+) )?(?:(tab to add notes|tab or esc to clear notes) )?enter to submit (answer|all)(?: (←\s*\/\s*→ to navigate questions|\^p\s*\/\s*\^n change question))?( esc to interrupt)?$/iu.exec(hints);
  if (!footerMatch) {
    // A heading quoted in old prose isn't a dialog. Keep incomplete or
    // remapped forms visible without treating them as answerable.
    if (!rows.some(line => /to submit (?:answer|all)|^tab (?:to add|or esc)|^[›»]\s*\d+\.\s+|^option \d+\/\d+/iu.test(line))) return;
    return review;
  }
  if (footerMatch[4].toLowerCase() !== (page === count && count > 1 ? "all" : "answer")) return review;
  const notes = /clear notes/i.test(footerMatch[3] ?? "");
  if (!notes && !footerMatch[6]) return review;
  let end = footer;
  while (end && !rows[end-1]) end--;
  const firstOption = rows.findIndex((line,i) => i < end && option.test(line));
  const free = firstOption < 0;
  let input = end;
  let draft = "";
  if (free || notes) {
    input = rows.findIndex((line,i) => i < end && i > firstOption &&
      /^[›»](?:\s|$)/u.test(line) && !option.test(line));
    if (input < 1) return review;
    draft = readDraft([rows[input].slice(1).trim(), ...rows.slice(input+1,end)], expectedDraft);
    if (draft === (free ? "Type your answer (optional)" : "Add notes")) draft = "";
  }
  const title = rows.slice(0,free ? input : firstOption).filter(Boolean).join(" ");
  if (!title || title.length > 4096 || /…$/.test(title)) return review;
  const choices = free ? {options:[],selected:0} : parseOptions(raw.slice(firstOption,input));
  if (!choices) return review;
  const {options,selected} = choices;
  const total = footerMatch[2] ? +footerMatch[2] : options.length;
  if (total > 99 || (free && total) || (!free && !total) ||
      (footerMatch[1] && (+footerMatch[1] !== (selected || 1) || options.some(o => o.number > total))) ||
      (!footerMatch[1] && options.length && options[0].number !== 1) ||
      (!!selected !== !!footerMatch[3]) ||
      options.some(item => item.label.endsWith("…") || item.description.endsWith("…"))) return review;
  const nav = footerMatch[5] ?? "";
  if (count > 1 && !notes && (free ? !nav.startsWith("^") : !nav.startsWith("←"))) return review;
  if (count === 1 && nav) return review;
  return { kind:"codex-form", title, page, count, options, total, selected,
    mode:free ? "text" : notes ? "notes" : "choices", draft, countdown:parsed[4] };
}

export const formKey = (card: BlockingCard) => card.kind === "codex-confirm" ? "confirm:" + card.count
  : JSON.stringify([card.page, card.count, card.title, card.total]);

export function otherOption(card: BlockingQuestion) {
  return card.options.find(o => o.number === card.total && o.label === "None of the above" &&
    /^Optionally, add details in notes/i.test(o.description));
}

export type FormAction = "next" | "previous" | "skip" | "up" | "down" | "accept" |
  {choice:number} | {text:string; choice?:number};

function exact(a: BlockingCard, b: BlockingCard) {
  if (a.kind === "codex-confirm" || b.kind === "codex-confirm") return a.kind === b.kind && a.count === b.count && a.selected === b.selected;
  return formKey(a) === formKey(b) && a.selected === b.selected && a.mode === b.mode && a.draft === b.draft &&
    JSON.stringify(a.options) === JSON.stringify(b.options);
}

// Every step after a movement or paste needs a matching fresh frame.
// No answer is inferred from a timeout, history, a badge or a CLI footer alone.
export async function answerForm(card: BlockingCard, action: FormAction,
  { read, write, current, attach, pause = () => new Promise(resolve => setTimeout(resolve,70)) }: QuestionTransport): Promise<boolean> {
  async function fresh(expected?: string) {
    if (!current()) return;
    const frame = await read().catch(() => null);
    return frame?.bottom && current() ? blockingCard(frame.lines, expected) : undefined;
  }
  async function waitFor(match: (next: BlockingCard) => boolean, expected?: string) {
    for (let i=0; i<18; i++) {
      await pause();
      const next = await fresh(expected);
      if (!next || !current()) return false;
      if (next.kind === "codex-review") continue;
      if (formKey(card) !== formKey(next)) return false;
      if (next.kind === "codex-form" && card.kind === "codex-form" && next.options.some(option => {
        const original = card.options.find(o => o.number === option.number);
        return original && (original.label !== option.label || original.description !== option.description);
      })) return false;
      if (match(next)) return true;
    }
    return false;
  }
  const live = await fresh();
  if (!live || live.kind === "codex-review" || !current() || !exact(card, live)) return false;
  if (live.kind === "codex-confirm") {
    if (typeof action === "string" || "text" in action || (action.choice !== 1 && action.choice !== 2)) return false;
    if (action.choice !== live.selected && (!await write(String(action.choice)) ||
        !await waitFor(next => next.kind === "codex-confirm" && next.selected === action.choice))) return false;
    return current() && await write("\r");
  }
  if (action === "previous" || action === "next") {
    if (action === "previous" ? live.page <= 1 : live.page >= live.count) return false;
    if (live.mode === "choices") return await write(action === "previous" ? "\x1b[D" : "\x1b[C");
    return await write(action === "previous" ? "\x10" : "\x0e");
  }
  if (action === "accept") return !!live.draft && live.mode !== "choices" && await write("\r");
  if (live.draft) return false;
  if (action === "skip") {
    if (live.mode === "notes") {
      // Only a blank notes field can be cleared here. Tab returns to the
      // option list, whereas Escape could interrupt the whole turn.
      if (!await write("\t") || !await waitFor(next => next.kind === "codex-form" &&
          next.mode === "choices" && next.selected === live.selected && !next.draft)) return false;
    }
    if (live.selected && (!await write("\x7f") || !await waitFor(next => next.kind === "codex-form" &&
      next.mode === "choices" && !next.selected && !next.draft))) return false;
    return current() && await write("\r");
  }
  if (action === "up" || action === "down")
    return live.mode === "choices" && await write(action === "up" ? "\x1b[A" : "\x1b[B");
  if (typeof action === "string") return false;
  if (live.mode === "text" ? !("text" in action) || !!action.choice :
      !live.options.some(o => o.number === action.choice) ||
      (live.mode === "notes" && action.choice !== live.selected)) return false;

  if (attach) {
    // A blocking form attaches details to a specific option as notes, or
    // accepts a standalone text answer. Validate again after preparing files.
    if (live.mode === "choices" && !live.selected) return false;
    const text = await attach("text" in action ? action.text : "");
    if (!text || !current()) return false;
    return answerForm(card, { choice:action.choice, text }, { read, write, current, pause });
  }

  if (!("text" in action) && live.mode === "choices" && action.choice <= 9 && live.options.some(o => o.number === action.choice))
    return await write(String(action.choice));

  const text = "text" in action ? action.text.trim() : "";
  if ("text" in action && (!text || text.length > 4096 || unsafe.test(action.text) ||
      /^(?:Add notes|Type your answer \(optional\))$/.test(text))) return false;
  const choice = action.choice ?? 0;
  if (choice && choice !== live.selected) {
    if (live.mode !== "choices" || !live.selected) return false;
    const delta = choice - live.selected;
    if (!await write((delta < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(delta))) ||
        !await waitFor(next => next.kind === "codex-form" && next.mode === "choices" && next.selected === choice)) return false;
  }
  if (text) {
    if (!current() || !await write("\x1b[200~" + text + "\x1b[201~")) return false;
    if (!await waitFor(next => next.kind === "codex-form" && next.mode !== "choices" &&
      next.selected === choice && next.draft === text, text)) return false;
  }
  return current() && await write("\r");
}
