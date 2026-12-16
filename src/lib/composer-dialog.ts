import type { TerminalType } from "../types";
import { agyApproval, type AgyApproval } from "./agy-approval.ts";
import { codexCard, type CodexCard } from "./codex-questions.ts";
import { blockingCard, type BlockingCard } from "./codex-blocking.ts";

/** Never answer a question or approval from a transcript or scrollback. */
type Dialog =
  | CodexCard
  | BlockingCard
  | AgyApproval
  | { kind: "none" }
  | { kind: "terminal" }
  | { kind: "question"; question: string; options: string[]; selected: number;
      progress?: string; allowsSkip: boolean };

const option = /^([❯›>▶])?\s*(\d{1,2})[.)]\s+(.+)$/u;
const movement = /↑\s*[/,]?\s*↓|↓\s*[/,]?\s*↑|\b(?:up\s*(?:\/|and|or)\s*down|arrow keys)\b/i;
const enter = /\benter\s+(?:to\s+)?(?:select|submit|choose|answer)\b/i;
const permission = /\b(?:approv\w*|allow\w*|den[yi]\w*|permission\w*|trust\w*|security|safety|sandbox\w*|confirm\w*|authori[sz]\w*|password|credentials?|access|grant|execute|proceed|run|command|changes?|apply|delete|overwrite|install|restart|elevat\w*|sudo|danger\w*|always|never|remember|accept|reject|continue)\b/i;
const multiple = /(?:\[[ xX✓]?\]|☑|☐|multi[- ]?select|select (?:all|multiple|one or more)|space (?:to )?(?:toggle|select))/iu;

export function inspectDialog(lines: string[], cli?: TerminalType): Dialog {
  if (cli === "codex") {
    const card = blockingCard(lines) ?? codexCard(lines);
    if (card) return card;
  }
  if (cli === "agy") {
    const approval = agyApproval(lines);
    if (approval?.kind === "editor") return inspectDialog(approval.tail, cli);
    if (approval) return approval;
  }
  const rows = lines.map(line => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, ""))
    .filter(line => line && !/^[─━╭╮╯╰┌┐└┘┬┴┤├┼ ]+$/u.test(line));
  // Don't let an old approval or the agent's description of a menu take
  // over a fresh, empty prompt. A selected numbered option is never idle.
  const tailRows = rows.slice(-10);
  const lastIdle = tailRows.reduce((last, row, i) => /^[❯›>»]$/u.test(row) ? i : last, 0);
  // A pasted message may itself discuss permissions or keyboard shortcuts.
  // Ignore the prompt echo, retaining selection markers and actual menu hints.
  // Antigravity prints "esc to cancel" on every ordinary working turn.
  // Remove only that hint. Keep numbered options and approval prompts.
  const tail = tailRows.slice(lastIdle)
    .map(row => cli === "agy" ? row.replace(/\besc\s+to\s+cancel\b/gi, "") : row)
    .filter(line =>
    !/^[❯›>»]\s+/u.test(line) || option.test(line) || /^[❯›>»]\s+(?:yes|no|allow|deny|accept|reject)\b/iu.test(line)
  ).join("\n");
  const fallback: Dialog = { kind: "terminal" };
  const hints = rows[rows.length - 1] ?? "";
  if (!movement.test(hints) || !enter.test(hints)) {
    if (movement.test(tail) || enter.test(tail) || /space (?:to )?(?:toggle|select)/i.test(tail) ||
        /(?:^|\n)[❯›>▶]\s*\d+[.)]\s|(?:esc|enter)\s+(?:to\s+)?(?:cancel|confirm|accept|skip|clear|continue|approve|decline)|(?:\[y\/n\]|\(y\/n\))|resume session|trust this (?:folder|directory|workspace)|requires (?:approval|permission)|do you (?:want|trust|allow)|would you like to (?:allow|run|proceed)|allow (?:this|once|always)|[❯›>»]\s+(?:yes|no|allow|deny|accept|reject)\b.*\n(?:yes|no|allow|deny|accept|reject)\b|press y to/iu.test(tail)) {
      return fallback;
    }
    return { kind: "none" };
  }

  // Parse backwards so that stale menus above the last prompt cannot win.
  let start = rows.length - 1;
  while (start > 0 && option.test(rows[start - 1])) start--;
  const choices = rows.slice(start, -1);
  if (!start || choices.length < 2 || choices.length > 9) return fallback;
  const heading = rows[start - 1];
  const body = rows.slice(Math.max(0, start - 2)).join("\n");
  if (permission.test(body) || multiple.test(body) || /[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u.test(body)) return fallback;
  const progress = (heading + " " + hints + " " + (rows[start - 2] ?? "")).match(/\b\d+\s*(?:of|\/)\s*\d+\b/i)?.[0];
  const question = heading.replace(/^(?:question\s*)?\d+\s*(?:of|\/)\s*\d+[\s:·-]*/i, "")
    .replace(/\s*[\[(]?\d+\s*(?:of|\/)\s*\d+[\])]?\s*$/i, "").trim();
  if (!/^(?:which|what|how|where|when|who|why)\b.+\?$/i.test(question)) return fallback;

  const options: string[] = [];
  let selected = -1;
  for (const row of choices) {
    const match = row.match(option);
    if (!match || Number(match[2]) !== options.length + 1 ||
        /^(?:yes|no|ok|cancel|go ahead|not now)\b/i.test(match[3])) return fallback;
    if (match[1]) {
      if (selected !== -1) return fallback;
      selected = options.length;
    }
    options.push(match[3]);
  }
  if (selected === -1) return fallback;
  return { kind: "question", question, options, selected, progress,
    allowsSkip: /\besc(?:ape)?\s+(?:to\s+)?skip\b/i.test(hints) };
}

/** Re-read the live screen and compare to the displayed card before calling.
 * No prompt text, option text or user input is ever replayed into the PTY. */
export function chooseKeys(dialog: Extract<ReturnType<typeof inspectDialog>, { kind: "question" }>, index: number): string {
  if (dialog.kind !== "question" || dialog.options.length > 9 || ![index, dialog.selected].every(n =>
    Number.isInteger(n) && n >= 0 && n < dialog.options.length)) return "";
  const delta = index - dialog.selected;
  return (delta < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(delta)) + "\r";
}
