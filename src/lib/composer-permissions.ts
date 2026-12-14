import type { TerminalType } from "../types";

export type PermissionMode = "ask" | "auto" | "full";

/** Only the mode used for the current spawn counts, never a pending selection. */
export function allowsPromptList(launched?: PermissionMode): launched is "auto" | "full" {
  return launched === "auto" || launched === "full";
}

interface LaunchOptions {
  override?: PermissionMode;
  globalYolo: boolean;
  remote: boolean;
  ticket: boolean;
}

/** Resolve once per spawn. The header and menu receive the same decision as
 * the PTY. Unset means the CLI owns its defaults. Local YOLO never leaks to SSH. */
export function launchPermission(cli: TerminalType, options: LaunchOptions): PermissionMode | undefined {
  if (cli === "shell" || cli === "devserver") return;
  if (options.override) return options.override;
  if (cli === "claude" && options.ticket) return "auto";
  if (options.globalYolo && !options.remote) return "full";
}

/** Always emit one mutually exclusive mode, including on resume and pooled spawns. */
export function permissionArgs(cli: TerminalType, mode?: PermissionMode): string[] {
  if (!mode) return [];
  switch (cli) {
    case "codex":
      if (mode === "auto") return ["--approve-for-me"];
      if (mode === "full") return ["--dangerously-bypass-approvals-and-sandbox"];
      return ["--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "approvals_reviewer=user"];
    case "claude":
      return ["--permission-mode", { ask: "default", auto: "auto", full: "bypassPermissions" }[mode]];
    case "agy":
      // Antigravity can start in auto mode. Request review explicitly for
      // this session only. "default" isn't accepted as a --mode value.
      if (mode === "ask") return ["--settings", '{"agentMode":"", "toolPermission":"request-review"}'];
      if (mode === "auto") return ["--mode", "accept-edits"];
      return ["--dangerously-skip-permissions"];
    default:
      return [];
  }
}
