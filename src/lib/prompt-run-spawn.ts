import { launchModel, type ModelChoice } from "./composer-models.ts";
import { allowsPromptList, type PermissionMode } from "./composer-permissions.ts";
import { validSessionId } from "./session-ownership.ts";
import type { TerminalBackend, TerminalType } from "../types";

export interface PromptRunLaunch {
  runId: string;
  path: string;
  sourcePath: string;
  terminalId: string;
  cli: TerminalType;
  backend: TerminalBackend;
  permission: PermissionMode;
  model?: ModelChoice;
  sessionId?: string;
}

export function promptFolder(path: string, backend: TerminalBackend) {
  const normal = path.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\/\/wsl\$\//i, "//wsl.localhost/");
  return backend === "windows" ? normal.toLowerCase() : normal;
}

/** Source ids are never resume targets in a new run. Only pass an id
 * proven by the calling pane's current CLI, directory and host binding. */
export function planPromptSpawn(args: PromptRunLaunch, cliDirectory: string, verifiedSource?: string) {
  const { runId, path, sourcePath, cli, backend, permission } = args;
  const dir = promptFolder(path, backend);
  if (!validSessionId(runId) || !["codex", "claude", "agy"].includes(cli) || !["native", "windows", "wsl"].includes(backend))
    throw new Error("Choose a local agent to run an isolated prompt list.");
  if (!allowsPromptList(permission)) throw new Error("Choose Auto or Full access before starting an isolated run.");
  // Windows CLI shims run under cmd.exe, which can silently switch an
  // unsupported UNC working directory to the Windows folder.
  if (backend === "windows" && !/^[a-z]:\//i.test(dir))
    throw new Error("Choose a local drive for a Windows worktree.");
  if (!sourcePath || !/^(?:[a-z]:\/|\/)/i.test(dir) || /[\x00-\x1f]/.test(dir) ||
      (backend !== "windows" && !cliDirectory.startsWith("/")) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(dir) || dir === promptFolder(sourcePath, backend))
    throw new Error("The isolated working folder could not be verified.");
  const modelArgs = launchModel(cli, args.model, [], false).args;
  const id = validSessionId(verifiedSource) && verifiedSource === args.sessionId ? verifiedSource : undefined;
  const assignedId = id && cli === "claude" ? crypto.randomUUID() : undefined;
  // Pin the new root explicitly, even when the parent transcript has a
  // different cwd. A Windows .cmd shim cannot safely echo arbitrary path
  // characters, so use the new PTY's own working directory in that case.
  const root = backend === "windows" && !/^[a-z]:[a-z0-9_.\\/-]+$/i.test(cliDirectory) ? "." : cliDirectory;
  const forkArgs = id && cli === "codex" ? ["fork", "--cd", root, id]
    : id && assignedId ? ["--resume", id, "--fork-session", "--session-id", assignedId]
    : [];
  return { dir, cli, backend, permission, modelArgs, forkArgs, assignedId };
}

export type PromptSpawn = ReturnType<typeof planPromptSpawn>;

// Keep launch-only options outside the persisted layout. A remount or
// restart must resume the child's own verified session, never fork again.
const pending = new Map<string, PromptSpawn>();

export function parkPromptSpawn(terminalId: string, plan: PromptSpawn) {
  pending.set(terminalId, plan);
}

export function promptSpawn(terminalId: string, path: string, cli: TerminalType, backend: TerminalBackend) {
  const plan = pending.get(terminalId);
  if (!plan) return;
  if (cli !== plan.cli || backend !== plan.backend || promptFolder(path, backend) !== plan.dir) {
    pending.delete(terminalId);
    return;
  }
  return plan;
}

export function finishPromptSpawn(terminalId: string) {
  pending.delete(terminalId);
}
