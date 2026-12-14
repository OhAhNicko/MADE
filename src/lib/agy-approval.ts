/** Permission decisions belong to the foreground CLI, never to the
 * transcript. Only expose controls for the complete Antigravity menu. */
export interface AgyApproval {
  kind: "approval";
  command: string;
  reason: string;
  options: string[];
  selected: number;
}

const rule = /^[─━═]{3,}/u;
const item = /^([>›❯▶])?\s*(\d+)[.)]\s+(.+)$/u;
const unsafe = /[\x00-\x08\x0b-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u;
const clipped = /…|\.{3}/u;

export function agyApproval(lines: string[]): AgyApproval | { kind: "terminal" } | { kind: "editor"; tail: string[] } | undefined {
  const rows = lines.map(line => line.trim());
  const title = rows.lastIndexOf("Command");
  const request = rows.lastIndexOf("Requesting permission for:");
  const question = rows.lastIndexOf("Run this command?");
  // A short pane can clip the entire question, including the selected row.
  const tail = rows.slice(-12).join(" ");
  const partial = /\btab\s+amend\b.*\bctrl\+g\b|\b[23]\. Yes, and always allow\b|\b4\. No, cancel\b/i.test(tail);
  if (!partial && request < 0 && question < 0 && !(title >= 0 && rule.test(rows[title + 1]))) return;

  // Ignore a previous request above a fresh editor. The numbered
  // selection itself is never an editor.
  for (let i = rows.length - 2; i > Math.max(question, request, title); i--) {
    if (rule.test(rows[i - 1]) && /^>(?:\s|$)/.test(rows[i]) && !item.test(rows[i]) && rule.test(rows[i + 1])) {
      // A newer trust or permission prompt can follow the editor.
      return { kind: "editor", tail: lines.slice(i + 2) };
    }
  }

  const review = { kind: "terminal" } as const;
  if (title < 0 || !rule.test(rows[title + 1]) || request <= title + 1 || question <= request + 1) return review;
  if (lines.slice(title).some(line => unsafe.test(line))) return review;
  const explanation = rows.slice(title + 2, request).filter(Boolean).join(" ");
  if (explanation && !explanation.startsWith("Reason: ")) return review;
  const command = lines.slice(request + 1, question).join("\n").trim();
  if (!command || clipped.test(command) || command.length > 8192) return review;

  const options: string[] = [];
  let selected = -1;
  let i = question + 1;
  for (; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (/^↑\s*[/,]?\s*↓\s+Navigate\b/i.test(row)) break;
    const match = row.match(item);
    if (!match) {
      if (![2, 3].includes(options.length) || /^[>›❯▶]/u.test(row)) return review;
      options[options.length - 1] += " " + row;
      continue;
    }
    if (+match[2] !== options.length + 1) return review;
    if (match[1]) {
      if (selected !== -1) return review;
      selected = options.length;
    }
    options.push(match[3]);
  }
  const hints = rows.slice(i).filter(Boolean).join(" ");
  if (options.length !== 4 || selected < 0 ||
      !/^Yes, run command$/i.test(options[0]) ||
      !/^Yes, and always allow in this conversation for commands that start with\b/i.test(options[1]) ||
      !/^Yes, and always allow for commands that start with\b/i.test(options[2]) ||
      !/\(Persist to settings\.json\)$/i.test(options[2]) ||
      !/^No, cancel$/i.test(options[3]) ||
      !/\btab\s+Amend\b/i.test(hints) || !/\besc\s+to\s+cancel\b/i.test(hints) ||
      rows.slice(i).some(row => /^[>›❯▶]/u.test(row))) return review;

  return { kind: "approval", command, reason: explanation.slice(8), options, selected };
}

export function needsTerminal(prompt: AgyApproval, index: number) {
  if (index !== 1 && index !== 2) return false;
  const label = prompt.options[index];
  return clipped.test(label) || !/start with (['"`]).+\1(?: \(Persist to settings\.json\))?$/i.test(label);
}

interface Controls {
  read: () => Promise<{ lines: string[]; bottom: boolean }>;
  current: () => boolean;
  write: (keys: string) => void;
}

/** Never replay command text. Navigation and submission are two distinct
 * operations, each guarded by a fresh read of this exact live prompt. */
export async function answerAgyApproval(prompt: AgyApproval, index: number, confirmed: boolean,
  { read, current, write }: Controls): Promise<boolean> {
  if (!Number.isInteger(index) || index < 0 || index > 3 || !current() || needsTerminal(prompt, index)) return false;
  if ((index === 1 || index === 2) && !confirmed) return false;
  const check = async (position: number) => {
    const screen = await read().catch(() => null);
    if (!screen?.bottom || !current()) return false;
    const live = agyApproval(screen.lines);
    return live?.kind === "approval" && live.selected === position && live.command === prompt.command &&
      live.reason === prompt.reason && live.options.every((text, i) => text === prompt.options[i]);
  };
  if (!await check(prompt.selected) || !current()) return false;
  if (index === 3) {
    write("\x1b");
    return true;
  }
  const delta = index - prompt.selected;
  if (delta) {
    write((delta < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(delta)));
    await new Promise(resolve => setTimeout(resolve, 160));
    if (!current() || !await check(index) || !current()) return false;
  }
  write("\r");
  return true;
}
