import type { TerminalBackend } from "../types";

/** IDs are the executable names passed to the local and SSH probes. */
export const AI_CLIS = ["claude", "codex", "agy"] as const;
export type AiCli = typeof AI_CLIS[number];

export const AI_CLI_LABEL: Record<AiCli, string> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  agy: "Antigravity CLI",
};

/** Shell and dev-server panes are never gated. */
export function isAiCli(type: string | undefined): type is AiCli {
  return AI_CLIS.some((cli) => cli === type);
}

/** Preview exactly what cli_install.rs runs. Claude's second step is a fallback. */
export function installCommands(cli: AiCli, backend: TerminalBackend): string[] {
  const windows = backend === "windows";
  switch (cli) {
    case "agy":
      return windows
        ? ["irm https://antigravity.google/cli/install.ps1 | iex"]
        : ["curl -fsSL https://antigravity.google/cli/install.sh | bash"];
    case "codex":
      return ["npm install -g @openai/codex"];
    case "claude":
      return [
        windows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash",
        "npm install -g @anthropic-ai/claude-code",
      ];
  }
}
