export type StepStatus = "done" | "in_progress" | "pending" | "skipped" | "failed";
export interface AgyStep { status: StepStatus; title: string }
export interface Checklist {
  done: number;
  total: number;
  steps: AgyStep[];
  earlier?: number;
  more?: number;
  action?: string;
}

const statuses: Record<string, StepStatus> = {
  "✓": "done", "✔": "done", "●": "in_progress", "◉": "in_progress", "•": "in_progress",
  "○": "pending", "◯": "pending", "◌": "pending", "✕": "failed", "✗": "failed", "–": "skipped",
};

/** Fallback for remote panes and for the interval before the next JSONL
 * write. A list in an assistant reply is never enough to make a task card. */
export function screenChecklist(lines: string[]): Checklist | undefined {
  const clean = lines.map(s => s.trim());
  let prompt = clean.length - 1;
  while (prompt >= 0 && !/^>(?:\s|$)/.test(clean[prompt])) prompt--;
  if (prompt < 3 || !/^[─━═]{3,}/u.test(clean[prompt - 1]) ||
      !clean.slice(prompt + 1).some(s => /^esc to cancel\b/i.test(s))) return;
  let header = prompt - 2;
  while (header >= 0 && header > prompt - 30 && !/\b\d+\/\d+\s+steps?\b/i.test(clean[header])) header--;
  const match = /^(?:[\u2800-\u28ff]\s*)?(\d+)\/(\d+)\s+steps?\b(?:\s*[·•]\s*(.+))?$/iu.exec(clean[header] ?? "");
  if (!match) return;
  const done = Number(match[1]);
  const total = Number(match[2]);
  if (total > 128 || done >= total) return;
  const steps: AgyStep[] = [];
  let earlier = 0, more = 0;
  for (let i = header + 1; i < prompt - 1; i++) {
    const row = clean[i].replace(/^[└├│]\s*/u, "");
    if (!row) continue;
    const omitted = /^⋮\s*(\d+)\s+(earlier|more)\b/i.exec(row);
    if (omitted) {
      if (omitted[2].toLowerCase() === "earlier") earlier = Number(omitted[1]);
      else more = Number(omitted[1]);
      continue;
    }
    const status = statuses[row[0]];
    const title = row.slice(1).trim();
    if (status && title) steps.push({ title, status });
    else if (steps.length && /^\s{2,}/.test(lines[i])) steps[steps.length - 1].title += " " + row;
    else return;
  }
  if (steps.length + earlier + more !== total || !steps.some(step => step.status === "in_progress")) return;
  return { done, total, steps, earlier, more, action: match[3] };
}

export function checklist(steps?: AgyStep[], live?: Checklist): Checklist | undefined {
  if (!steps?.length) return live;
  const done = steps.filter(s => s.status === "done").length;
  if (!steps.some(s => s.status === "in_progress" || s.status === "pending")) return;
  // A new TUI frame can lead the transcript by a poll. Prefer that frame
  // if it already shows a later step, otherwise keep the complete list.
  if (live && live.total === steps.length && live.done > done) return live;
  return { total: steps.length, done, steps, action: live?.action };
}
