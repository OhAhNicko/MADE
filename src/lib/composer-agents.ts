import type { TerminalType } from "../types";
import { AI_CLI_LABEL, isAiCli } from "./cli-catalog.ts";
import { elapsedLabel, type PaneActivity, type RunningAgent, type RecentWorker } from "./composer-activity.ts";
import { messageTime, turnProgress } from "./composer-progress.ts";
import type { ChatMessage } from "./composer-turns";

export type WorkStatus = RecentWorker["outcome"] | "running" | "idle" | "recorded";
export interface WorkItem {
  key: string;
  type: "session" | "agent" | "job" | "command";
  title: string;
  status: WorkStatus;
  startedAt?: number;
  elapsed?: number;
  detail?: string;
  request?: string;
  output?: string;
  anchor?: string;
}

export const workerKey = (worker: RunningAgent) =>
  (worker.job ? "job:" : "agent:") + worker.id + ":" + worker.startedAt;

export function workTime(item: WorkItem, now: number) {
  if (item.elapsed != null) return item.elapsed < 1000 ? "<1s" : elapsedLabel(0, item.elapsed);
  if (item.status === "running" && item.startedAt != null) return elapsedLabel(item.startedAt, now);
  return "";
}

export function providerControl(cli: TerminalType, type: WorkItem["type"]) {
  if (cli === "codex") return type === "command" ? "ps" : type === "agent" ? "subagents" : "agents";
  if (cli === "claude") return "tasks";
  if (cli === "agy") return type === "agent" || type === "session" ? "agents" : "tasks";
}

// Only use public rows already displayed in this pane. A worker is correlated
// by tool call ID, never by its name or by the time another pane was active.
export function paneWork(cli: TerminalType, activity: PaneActivity, rows: ChatMessage[],
  running: boolean, action: string, sentAt?: number): WorkItem[] {
  const name = isAiCli(cli) ? AI_CLI_LABEL[cli] : "Terminal";
  const progress = turnProgress(rows, cli);
  const recent = progress.prompt ? rows.slice(rows.lastIndexOf(progress.prompt) + 1) : [];
  const reply = [...recent].reverse().find(row => row.role === "assistant");
  const duration = progress.prompt && progress.durations.get(progress.prompt);
  const main: WorkItem = {
    key: "session", type: "session", title: name,
    status: running ? "running" : reply?.phase === "final" ? "completed" : "idle",
    startedAt: activity.startedAt ?? (progress.prompt && messageTime(progress.prompt)) ?? sentAt,
    elapsed: running ? undefined : duration,
    detail: action || undefined,
    request: progress.prompt?.text,
    output: reply?.text,
    anchor: progress.prompt ? "session" : undefined,
  };
  let boundary = rows.length - 1;
  while (boundary >= 0 && !(rows[boundary].role === "event" && rows[boundary].text === "Context cleared")) boundary--;
  const calls = new Map<string, { row: ChatMessage; request?: string }>();
  let request: string | undefined;
  for (const row of rows.slice(boundary + 1)) {
    if (row.role === "user" && !row.question) request = row.text;
    if (row.role === "agent" && row.id) calls.set(row.id, { row, request });
  }
  const tracked: (RunningAgent | RecentWorker)[] = [...activity.agents, ...activity.jobs, ...activity.recent];
  const workers: WorkItem[] = tracked.map(worker => {
    const match = !worker.job ? calls.get(worker.call || worker.id) : undefined;
    const call = match?.row;
    const finished = "outcome" in worker ? worker : undefined;
    const end = finished?.endedAt;
    const status = finished?.outcome ?? (running ? "running" : "unknown");
    return {
      key: workerKey(worker), type: worker.job ? "job" : "agent",
      title: worker.name, status,
      startedAt: worker.estimated ? undefined : worker.startedAt,
      elapsed: !worker.estimated && end && end >= worker.startedAt && status !== "unknown" ? end - worker.startedAt : undefined,
      detail: worker.path || (call?.text !== worker.name ? call?.text : undefined),
      request: match?.request,
      // A Codex spawn result is only a receipt. It is never the child's answer.
      output: cli === "claude" ? call?.output : undefined,
      anchor: call?.id,
    };
  });
  const commands: WorkItem[] = [];
  for (let i = rows.length - 1; i >= 0 && commands.length < 32; i--) {
    const row = rows[i];
    if (row.role === "event" && row.text === "Context cleared") break;
    if (row.role !== "command" || row.action !== "command" || !row.text) continue;
    const active = running && progress.pending.has(row);
    commands.push({
      key: "command:" + (row.id || i), type: "command", title: row.text, startedAt: messageTime(row),
      status: row.failed ? "failed" : active ? "running" : row.output !== undefined ? "finished" : "recorded",
      output: row.output, anchor: row.id,
    });
  }
  return [main, ...workers, ...commands];
}
