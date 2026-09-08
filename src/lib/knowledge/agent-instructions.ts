import * as api from "./api";

/** The files each CLI reads for standing instructions, in MADE's CLI order. */
export const AGENT_INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"] as const;

/**
 * Put MADE's NexusMind section into the repo's agent instruction files.
 *
 * Which files: every instruction file that already exists — a repo that has
 * an AGENTS.md is a repo whose owner runs Codex — and CLAUDE.md when none of
 * the three exist, so a fresh repo gets exactly one. Never all three blindly:
 * three new files in a repo that uses one CLI is noise the user would delete.
 * Append-if-absent on the service side, so calling this twice is harmless.
 */
export async function addAgentInstructions(projectPath: string): Promise<api.AgentInstructionsWrite[]> {
  const status = await api.agentInstructionsStatus(projectPath);
  const existing = status.filter((f) => f.exists).map((f) => f.name);
  const files = existing.length > 0 ? existing : ["CLAUDE.md"];
  return api.appendAgentInstructions(projectPath, files);
}

/** "In CLAUDE.md and AGENTS.md" / "Not added" — for a settings row. */
export function agentInstructionsSummary(status: api.AgentInstructionsFile[] | null): string {
  if (!status) return "";
  const present = status.filter((f) => f.present).map((f) => f.name);
  if (present.length === 0) return "Not added";
  if (present.length === 1) return `In ${present[0]}`;
  return `In ${present.slice(0, -1).join(", ")} and ${present[present.length - 1]}`;
}
