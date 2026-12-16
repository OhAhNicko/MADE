import type { TerminalType } from "../types";
import type { ChatMessage } from "./composer-turns";
import { restartInstructions, stopInstructions, stopReport, type WorkCounts } from "./work-handoff.ts";

export const pausePrompt = (token: string, counts?: WorkCounts) =>
  token + " · Pause work. " + stopInstructions(token,counts);

export const resumePrompt = (token: string, handoff?: string) =>
  token + " · Resume work. Continue the unfinished work in this conversation. " + restartInstructions +
  (handoff ? " Saved handoff " + JSON.stringify(handoff) : "") + " Resume " + token + ".";

// Only an actual assistant report from this session can attest to the stop.
// The instruction itself quotes the marker, as can progress and tool output.
export function pauseHandoff(rows: readonly ChatMessage[], cli: TerminalType, token: string, counts?: WorkCounts) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "complete") continue;
    if (row.role !== "assistant" || (row.phase !== "final" && !(cli === "agy" && row.phase === "candidate"))) return;
    return stopReport(row.text,token,counts);
  }
}

export function resumeReceived(rows: readonly ChatMessage[], cli: TerminalType, token: string) {
  return rows.some((row,i) => {
    if (row.role !== "user" || row.question || !row.text.startsWith(token + " · Resume work.")) return false;
    const handoff = pauseHandoff(rows.slice(0,i),cli,token);
    return !!handoff && row.text.trim() === resumePrompt(token,handoff);
  });
}

export function visibleWorkRow(row: ChatMessage) {
  if (row.role === "user" && /^MP-[a-f0-9]{16} · (Pause|Resume) work\./.test(row.text))
    return { ...row, text: /^MP-[a-f0-9]{16} · Pause work\./.test(row.text) ? "Pause work" : "Resume work" };
  if (row.role === "assistant") {
    const token = /^[*#\x60 ]*(MP-[a-f0-9]{16}) PAUSED\b/.exec(row.text)?.[1];
    const handoff = token && stopReport(row.text,token);
    if (handoff) {
      const [summary,...entries] = handoff.split("\n");
      const details = entries.filter(line => !/^Restart:/i.test(line))
        .map(line => "- " + line.replace(/^(Agent|Process):/i,"**$1**").replace(/\s*\|\s*/," · ").replace(/\s*\|\s*/," → "));
      return { ...row, text:[summary,details.join("\n")].filter(Boolean).join("\n\n") };
    }
  }
  return row;
}

export type WorkPhase = "idle" | "running" | "pausing" | "paused" | "resuming" | "review";
export interface WorkView {
  id: string;
  session: string;
  queue?: string;
  label: string;
  phase: WorkPhase;
  detail?: string;
  draft?: boolean;
  canPause: boolean;
  canResume: boolean;
}

export type WorkTicket = Pick<WorkView, "id" | "session" | "queue">;
export function sameWork(a: WorkTicket, b: WorkTicket) {
  return !!a.session && a.session === b.session && a.id === b.id && a.queue === b.queue;
}

// An owner disappearing, changing process, or dropping out after a storage
// failure isn't success. Also veto work started after Pause and quit.
export function readyToQuit(requested: readonly WorkTicket[], current: readonly WorkView[]) {
  const paused = current.filter(p => p.phase === "paused");
  return requested.length > 0 && paused.length === requested.length &&
    new Set(requested.map(t => t.session)).size === requested.length &&
    current.every(p => !p.draft && (p.phase === "idle" || p.phase === "paused")) &&
    requested.every(ticket => paused.some(p => sameWork(p,ticket)));
}

export function quietWindow() {
  let since: number | undefined;
  return (idle: boolean, now: number) => {
    if (!idle) since = undefined;
    else since ??= now;
    return since != null && now - since >= 3000;
  };
}
