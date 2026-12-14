import type { ChatMessage } from "./composer-turns";
import type { TerminalType } from "../types";

type Action = NonNullable<ChatMessage["action"]> | "think" | "draft";
const labels: Record<Action, string> = {
  command: "Running a command",
  read: "Reading a file",
  edit: "Editing a file",
  search: "Searching",
  coordinate: "Coordinating with another agent",
  draft: "Drafting a response",
  think: "Thinking through the request",
};

export function messageTime(row: ChatMessage) {
  const ms = typeof row.at === "string" ? Date.parse(row.at) : row.at;
  return ms && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** Each user row owns its own timing. Identical prompts and cleared
 * contexts must not share clocks. Never use the current time for history. */
export function turnProgress(rows: readonly ChatMessage[], cli: TerminalType, signal?: Action) {
  const durations = new Map<ChatMessage, number>();
  const pending = new Set<ChatMessage>();
  let prompt: ChatMessage | undefined;
  let latest: ChatMessage | undefined;
  for (const row of rows) {
    if (row.role === "user" || (row.role === "event" && row.text === "Context cleared")) {
      pending.clear();
      prompt = row.role === "user" ? row : undefined;
      latest = prompt;
      if (prompt?.durationMs != null) durations.set(prompt, prompt.durationMs);
      continue;
    }
    if (row.role === "event" || row.role === "image") continue;
    latest = row;
    if (row.phase === "final") {
      pending.clear();
      const start = prompt && messageTime(prompt);
      const end = messageTime(row);
      if (prompt && start && end && end >= start && prompt.durationMs == null) {
        durations.set(prompt, end - start);
      }
    }
    // Antigravity's tool calls are plans, without matching result records.
    // Its active command is identified by the current TUI status instead.
    if (cli !== "agy" && row.id && row.output === undefined && row.action &&
        (row.role === "command" || row.role === "agent")) pending.add(row);
  }
  if (cli === "agy" && signal === "command" && latest?.action === "command") pending.add(latest);
  return { durations, pending, prompt, latest, signal };
}

/** Inspect only live activity indicators. Terminal prose, tool bodies and
 * provider reasoning content never become status labels. */
export function screenAction(lines: readonly string[], stepAction?: string): Action | undefined {
  const rows = lines.map(s => s.trim()).filter(Boolean).slice(-14);
  if (stepAction) rows.push(stepAction);
  for (const line of rows.reverse()) {
    if (!/esc to (?:interrupt|cancel)|ctrl\+b to run in background|[↓↑]\s*[\d.,]+k?\s*tokens/i.test(line)
      && line !== stepAction && !/^[●◦○]\s+(?:Running\s+\(|\[\d\d:\d\d:\d\d\].+\brunning$)/i.test(line)) continue;
    const hint = line.replace(/^[^\p{L}\d\[]+/u, "");
    if (/^(?:running (?:a )?(?:command|test|\()|\[\d\d:\d\d:\d\d\].+\brunning$)/i.test(hint)) return "command";
    if (/^(?:thinking|reasoning|deliberating)\b/i.test(hint)) return "think";
    if (/^(?:drafting|writing a response|generating a response|responding)\b/i.test(hint)) return "draft";
    if (/^(?:coordinating|waiting for (?:an? |another )?agent)/i.test(hint)) return "coordinate";
    if (/^searching\b/i.test(hint)) return "search";
    if (/^reading\b/i.test(hint)) return "read";
    if (/^editing\b/i.test(hint)) return "edit";
  }
}

export function progressLabel(progress: ReturnType<typeof turnProgress>, agents: number, streaming = false) {
  const pending = Array.from(progress.pending);
  const action = progress.signal ?? pending[pending.length - 1]?.action ??
    (agents > 0 ? "coordinate" : streaming ? "draft" : undefined);
  return action ? labels[action] : "Working…";
}

export function commandSummary(group: ChatMessage[], pending: Set<ChatMessage>, running: boolean) {
  const active = running ? group.filter(row => pending.has(row)) : [];
  const count = active.length || group.length;
  const failed = group.filter(row => row.failed).length;
  const label = (active.length ? "Running " : "Ran ") + count + (count === 1 ? " command" : " commands");
  const latest = active[active.length - 1];
  return { label: label + (failed ? " · " + failed + " failed" : ""),
    preview: latest?.action === "command" ? latest.text : undefined };
}
