import { parseUsedPercentage } from "./composer-usage";
import { invoke } from "@tauri-apps/api/core";
import { getCachedDistro } from "./wsl-cache";
import { useAppStore } from "../store";
import type { TerminalType, TerminalBackend } from "../types";

export interface ContextInfo {
  /** Percentage remaining (0-100, two decimal places) */
  percent: number;
  /** Tokens remaining (window - used) */
  remaining: number;
  /** Total context window size */
  window: number;
  /** Model identifier (e.g. "Claude Opus 4.6", "gpt-5.4") */
  model: string | null;
  /** Codex/Claude 5h used percentage, null if unavailable. */
  rateLimitFiveHour: number | null;
  /** Codex/Claude weekly used percentage, null if unavailable. */
  rateLimitWeekly: number | null;
  /** Reasoning effort level (e.g. "high", "xhigh"), null if unavailable */
  effort: string | null;
  /** Codex collaboration mode (e.g. "default", "plan"), null if unavailable */
  collabMode: string | null;
  /** Claude session cost in USD, null if unavailable */
  costUsd: number | null;
  /** Claude session duration in ms, null if unavailable */
  durationMs: number | null;
  /** Claude Code CLI version (e.g. "2.1.73"), null if unavailable */
  cliVersion: string | null;
  /** Claude speed mode (e.g. "standard", "fast"), null if unavailable */
  speed: string | null;
  /** Claude context compaction count, null if unavailable */
  compactCount: number | null;
  /** Claude project-wide total cost in USD, null if unavailable */
  projectCostUsd: number | null;
  /** CLI session name (Claude slug, Codex title), null if unavailable */
  sessionName: string | null;
}

/**
 * Known context window sizes by model pattern.
 * Claude Code's statusline may under-report the window (e.g. 200K for Opus
 * when the actual limit is 1M). This map lets us correct it.
 * Key: lowercase substring to match against model display name.
 * Value: actual context window size in tokens.
 */
const MODEL_CONTEXT_WINDOWS: [string, number][] = [
  ["opus", 1_000_000],
  ["fable", 1_000_000], // Fable 5 (claude-fable-5): 1M context
  // Sonnet/Haiku default to whatever the statusline reports (200K)
];

/** Return the true context window size, correcting statusline under-reporting. */
function resolveContextWindow(reportedWindow: number, model: string | null): number {
  if (!model) return reportedWindow;
  const lower = model.toLowerCase();
  for (const [pattern, knownWindow] of MODEL_CONTEXT_WINDOWS) {
    if (lower.includes(pattern) && reportedWindow < knownWindow) {
      return knownWindow;
    }
  }
  return reportedWindow;
}

/**
 * Read context info from CLI session data.
 *
 * Backend returns pipe-delimited fields:
 * - Claude:  "USED|WINDOW|MODEL|SL_USED_PCT:RL_5H:RL_WEEKLY|COST_USD|DURATION_MS|VERSION|SERVICE_TIER|SPEED|COMPACT_COUNT|PROJECT_COST|EFFORT|CUSTOM_TITLE"
 * - Codex:   "USED|WINDOW|MODEL|RL_5H|RL_WEEKLY|EFFORT|COLLAB_MODE|TITLE"
 */
export async function readSessionContext(
  terminalType: TerminalType,
  sessionId?: string,
  backend?: TerminalBackend,
  serverId?: string,
  /**
   * The pane's working directory IN THE BACKEND'S OWN NAMESPACE — the WSL path
   * for `wsl`, the remote path for `ssh`, the plain path otherwise.
   *
   * Scopes the `__latest__` read, which a pane performs until it locks its own
   * session id. Without it, Codex returned the newest session
   * ANYWHERE on the machine, so a pane that had just opened showed a different
   * project's model, context percentage and session name.
   */
  projectPath?: string,
): Promise<ContextInfo | null> {

  const supported = terminalType === "claude" || terminalType === "codex";
  if (!supported) return null;

  try {
    let raw: string;
    if (backend === "ssh") {
      const server = serverId
        ? useAppStore.getState().servers.find((s) => s.id === serverId)
        : undefined;
      if (!server || server.authMethod !== "ssh-key" || !server.sshKeyPath || !projectPath) return null;
      raw = await invoke<string>("read_session_context_ssh", {
        host: server.host,
        username: server.username,
        identityFile: server.sshKeyPath,
        terminalType,
        remoteProjectPath: projectPath,
        sessionId: sessionId || "__latest__",
      });
    } else if (backend === "native") {
      // macOS/Linux: read session context directly (same as Windows path but uses $HOME)
      raw = await invoke<string>("read_session_context_native", {
        terminalType,
        sessionId: sessionId || "__latest__",
        projectPath: projectPath ?? "",
      });
    } else if (backend === "windows") {
      raw = await invoke<string>("read_session_context_windows", {
        terminalType,
        sessionId: sessionId || "__latest__",
        projectPath: projectPath ?? "",
      });
    } else {
      const distro = getCachedDistro();
      raw = await invoke<string>("read_session_context", {
        terminalType,
        sessionId: sessionId || "__latest__",
        projectPath: projectPath ?? "",
        distro: distro || null,
      });
    }
    if (!raw || !raw.includes("|")) return null;

    const parts = raw.split("|");
    const used = parseInt(parts[0], 10);
    const reportedWindow = parseInt(parts[1], 10);
    const model = parts[2] || null;
    if (isNaN(used) || isNaN(reportedWindow) || reportedWindow <= 0) return null;

    // Correct under-reported context window (e.g. statusline says 200K for Opus but actual is 1M)
    const window = resolveContextWindow(reportedWindow, model);

    const remaining = window - used;
    const percent = Math.round((remaining / window) * 10000) / 100;
    const clampedPercent = Math.max(0, Math.min(100, percent));

    // Defaults
    let rateLimitFiveHour: number | null = null;
    let rateLimitWeekly: number | null = null;
    let effort: string | null = null;
    let collabMode: string | null = null;
    let costUsd: number | null = null;
    let durationMs: number | null = null;
    let cliVersion: string | null = null;
    let speed: string | null = null;
    let compactCount: number | null = null;
    let projectCostUsd: number | null = null;
    let sessionName: string | null = null;

    if (terminalType === "claude") {
      // Claude: |SL_USED_PCT:RL_5H:RL_WEEKLY|COST_USD|DURATION_MS|VERSION|SERVICE_TIER|SPEED|COMPACT_COUNT|PROJECT_COST|EFFORT
      // Older backends only send a context percentage in field 3.
      const [, short, week] = (parts[3] ?? "").split(":");
      rateLimitFiveHour = parseUsedPercentage(short);
      rateLimitWeekly = parseUsedPercentage(week);
      const cost = parts[4] ? parseFloat(parts[4]) : null;
      costUsd = cost !== null && !isNaN(cost) ? cost : null;
      const dur = parts[5] ? parseInt(parts[5], 10) : null;
      durationMs = dur !== null && !isNaN(dur) ? dur : null;
      cliVersion = parts[6] || null;
      speed = parts[8] || null;
      const cc = parts[9] ? parseInt(parts[9], 10) : null;
      compactCount = cc !== null && !isNaN(cc) ? cc : null;
      const pc = parts[10] ? parseFloat(parts[10]) : null;
      projectCostUsd = pc !== null && !isNaN(pc) ? pc : null;
      effort = parts[11] || null;
      sessionName = parts.slice(12).join("|") || null;
    } else if (terminalType === "codex") {
      // Codex: |RL_5H|RL_WEEKLY|EFFORT|COLLAB_MODE|TITLE
      rateLimitFiveHour = parseUsedPercentage(parts[3]);
      rateLimitWeekly = parseUsedPercentage(parts[4]);
      effort = parts[5] || null;
      collabMode = parts[6] || null;
      sessionName = parts.slice(7).join("|") || null;
    }

    return {
      percent: clampedPercent,
      remaining: Math.max(0, remaining),
      window,
      model,
      rateLimitFiveHour,
      rateLimitWeekly,
      effort,
      collabMode,
      costUsd,
      durationMs,
      cliVersion,
      speed,
      compactCount,
      projectCostUsd,
      sessionName,
    };
  } catch {
    return null;
  }
}
