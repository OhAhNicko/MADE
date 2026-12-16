import type { PromptQueue } from "./prompt-queue";

export interface GitProbe {
  available: boolean;
  branch?: string;
  dirty: boolean;
  excluded?: string[];
  excludedCount?: number;
  reason?: string;
}

export interface PromptWorkspace {
  root: string;
  path: string;
  branch: string;
  sourceBranch: string;
  base: string;
  revision: string;
  isolated: boolean;
  activeItem?: number;
  items: Array<{ item: number; commit: string; files: string[]; state: "kept" | "discarded" | "reverted" }>;
  dirty?: boolean;
  merged?: boolean;
  dropped?: boolean;
  approved?: number[];
  recoveryPath?: string;
  verificationChanged?: boolean;
  conflict?: string;
  truncated?: boolean;
  diff?: string;
}

export type ReviewAction = "status" | "diff" | "discard" | "revert" | "restore" | "merge" | "drop";

export function validWorkspace(value: PromptWorkspace, count: number) {
  const path = (v: string) => typeof v === "string" && !!v && !/[\x00-\x1f]/.test(v);
  const index = (n: number) => Number.isInteger(n) && n >= 0 && n <= count;
  return !!value && path(value.root) && path(value.path) && path(value.revision) &&
    typeof value.isolated === "boolean" && sameProjectFolder(value.root,value.path) !== value.isolated &&
    typeof value.branch === "string" && typeof value.base === "string" &&
    (value.activeItem == null || index(value.activeItem)) &&
    Array.isArray(value.items) && value.items.every(row => index(row?.item) &&
      ["kept","discarded","reverted"].includes(row.state) && Array.isArray(row.files) &&
      row.files.every(file => typeof file === "string")) &&
    (value.approved == null || (Array.isArray(value.approved) && value.approved.every(index)));
}

export async function probeProject(directory: string, remote: boolean): Promise<GitProbe> {
  if (remote || !directory) return {available:false, dirty:false, reason:remote
    ? "Worktrees and Git checkpoints are available in local projects." : "Choose a project folder first."};
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<GitProbe>("prompt_git", {directory, runId:crypto.randomUUID(), action:"probe"})
    .catch(() => undefined) ?? {available:false, dirty:false, reason:"Git checkpoints are unavailable in this folder."};
}

export async function promptGit(directory: string, run: PromptQueue,
  action: ReviewAction | "create" | "begin" | "finish", item?: number, approved?: number[], expected?: string) {
  const { invoke } = await import("@tauri-apps/api/core");
  const result = await invoke<PromptWorkspace>("prompt_git", {
    directory, runId:run.id, action, item, approved, expected, isolated:!!run.isolated,
  });
  if (!validWorkspace(result,run.prompts.length) || result.isolated !== !!run.isolated ||
      !sameProjectFolder(directory,result.root) ||
      (run.workspace && !sameProjectFolder(result.path,run.workspace.path)))
    throw new Error("Could not verify this run’s Git workspace.");
  return result;
}

// Keep diffs out of localStorage. They are read from Git only on demand.
export function workspaceSnapshot(workspace: PromptWorkspace, changed = false): PromptWorkspace {
  const { diff: _diff, conflict: _conflict, truncated: _truncated, ...snapshot } = workspace;
  if (changed) snapshot.verificationChanged = true;
  return snapshot;
}

export function sameProjectFolder(left: string, right: string) {
  const normalize = (value: string) => {
    const path = value.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[a-z]:/i.test(path) ? path.toLowerCase() : path.replace(/^\/\/wsl\$\//i,"//wsl.localhost/");
  };
  return normalize(left) === normalize(right);
}

// The same logical feature can have several implementation turns. Close
// a checkpoint when it completes, is paused or yields to a different item.
export function checkpointTransition(previous: PromptQueue | null, next: PromptQueue): PromptQueue {
  const item = next.workspace?.activeItem;
  if (item == null || next.checkpoint || next.sent || next.paused || previous?.id !== next.id) return next;
  if (!next.ended && !next.pauseRequested && next.results[item] === previous.results[item] &&
    (next.revisit ?? next.results.length) === item) return next;
  return { ...next, ended: undefined, suite: undefined,
    checkpoint: {item, ended:next.ended, suite:next.suite, notes:next.notes?.length ?? 0} };
}

export function finishCheckpoint(run: PromptQueue, workspace: PromptWorkspace): PromptQueue {
  const pending = run.checkpoint;
  const final = pending?.ended && pending.notes === (run.notes?.length ?? 0);
  return { ...run, workspace:workspaceSnapshot(workspace), checkpoint:undefined,
    ...(final ? { ended:pending.ended, suite:pending.suite, pauseRequested:undefined } : {}) };
}
