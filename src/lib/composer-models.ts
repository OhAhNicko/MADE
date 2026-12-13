import type { TerminalType } from "../types";
export interface ComposerModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
  fast?: boolean;
}

export const builtinModels: Partial<Record<TerminalType, ComposerModel[]>> = {
  claude: [
    { id: "opus", name: "Claude Opus", efforts: ["low", "medium", "high", "max"] },
    { id: "sonnet", name: "Claude Sonnet", efforts: ["low", "medium", "high"] },
    { id: "haiku", name: "Claude Haiku", efforts: [] },
  ],
  gemini: [
    { id: "auto", name: "Gemini Auto", efforts: [] },
    { id: "pro", name: "Gemini Pro", efforts: [] },
    { id: "flash", name: "Gemini Flash", efforts: [] },
    { id: "flash-lite", name: "Gemini Flash Lite", efforts: [] },
  ],
};

// These values can pass through cmd.exe shims. Never hand arbitrary text
// from a model cache, a transcript or a search field to a spawn command.
export function validSlug(s: unknown): s is string {
  return typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(s);
}

export function modelArgs(cli: TerminalType, model: ComposerModel, effort: string, fast: boolean) {
  if (!validSlug(model.id) || !["codex", "claude", "gemini"].includes(cli)) return [];
  const args = [cli === "claude" ? "--model" : "-m", model.id];
  if (effort && validSlug(effort) && model.efforts.includes(effort)) {
    if (cli === "codex") args.push("-c", "model_reasoning_effort=" + effort);
    if (cli === "claude") args.push("--effort", effort);
  }
  if (cli === "codex" && model.fast && fast) args.push("-c", "service_tier=fast");
  return args;
}
