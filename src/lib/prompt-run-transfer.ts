import type { ChatMessage } from "./composer-turns";
import type { PromptQueue } from "./prompt-queue";
import { sameProjectFolder } from "./prompt-git.ts";
import { listError } from "./prompt-list.ts";

// Only an explicit Run/Resume can create an in-memory launch request.
// Checkpoints on disk always reopen for review, never automatic execution.
type Transfer = { run: PromptQueue; start: boolean; expires: number };
const requests = new Map<string, Transfer>();
const subscribers = new Set<() => void>();

export function watchTransfers(notify: () => void) {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}

export function sendRunToPane(terminalId: string, run: PromptQueue, start: boolean) {
  if (!run.workspace?.isolated || run.workspace.dropped || (start && (run.ended || run.workspace.merged)))
    throw new Error("This worktree is no longer available.");
  if (requests.get(terminalId)?.start) throw new Error("The agent is already starting.");
  requests.set(terminalId, {run, start, expires: Date.now() + 120000});
  for (const notify of subscribers) notify();
}

export function incomingRun(terminalId: string) {
  return requests.get(terminalId);
}

export function takeRun(terminalId: string, path: string, entry: Transfer) {
  if (requests.get(terminalId) !== entry) return;
  requests.delete(terminalId);
  for (const notify of subscribers) notify();
  if (!entry.run.workspace || !sameProjectFolder(path,entry.run.workspace.path) || Date.now() > entry.expires)
    return;
  return entry.run;
}

// Use only the most recent visible exchange. Never forward system text,
// command output, raw queue messages, hidden memory or image payloads.
export function conversationBrief(rows: readonly ChatMessage[]) {
  let answer = "";
  const clean = (text: string) => text.split(/\n--- project memory \(/)[0]
    .replace(/data:image\/[^\s]+/gi, "[image]").replace(/\s+/g," ").trim().slice(0,280);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "event" && row.text === "Context cleared") break;
    if (row.role === "assistant" && row.phase === "final" && !answer && !/^MQ-/.test(row.text))
      answer = clean(row.text);
    if (row.role !== "user" || row.question) continue;
    if (/^(MQ-|Prompt list · |\/)/.test(row.text.trim())) break;
    const request = clean(row.text);
    const brief = request && [request,answer].filter(Boolean).join(" / ");
    return brief && !listError(brief) ? brief : undefined;
  }
}
