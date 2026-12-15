import type { TerminalType } from "../types";
export interface ComposerModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string;
  fast?: boolean;
  /** Antigravity lists a separate executable id for each effort level. */
  variants?: { id: string; name: string; effort: string }[];
}

export const builtinModels: Partial<Record<TerminalType, ComposerModel[]>> = {
  claude: [
    { id: "opus", name: "Claude Opus", efforts: ["low", "medium", "high", "max"] },
    { id: "sonnet", name: "Claude Sonnet", efforts: ["low", "medium", "high"] },
    { id: "haiku", name: "Claude Haiku", efforts: [] },
  ],
};

// These values can pass through cmd.exe shims. Never hand arbitrary text
// from a model cache, a transcript or a search field to a spawn command.
export function validSlug(s: unknown): s is string {
  return typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(s);
}

export function modelArgs(cli: TerminalType, model: ComposerModel, effort: string, fast: boolean) {
  if (!validSlug(model.id) || !["codex", "claude", "agy"].includes(cli)) return [];
  const args = [cli === "codex" ? "-m" : "--model", model.id];
  if (effort && validSlug(effort) && model.efforts.includes(effort)) {
    if (cli === "codex") args.push("-c", "model_reasoning_effort=" + effort);
    if (cli === "claude" || (cli === "agy" && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort))) {
      args.push("--effort", effort);
    }
  }
  if (cli === "codex" && model.fast && fast) args.push("-c", "service_tier=fast");
  return args;
}

/** Only explicitly confirmed choices belong in storage. Never persist a
 * launch argument list, permissions or a paid service tier as a default. */
export interface ModelChoice { id: string; effort?: string }
export interface ModelDefaults {
  model?: string;
  effort?: string;
  statusLine?: string[];
  hasStatusLine?: boolean;
  queuedMessages?: "queue" | "send-immediately";
}

export function choiceFromArgs(args: string[]): ModelChoice | undefined {
  if (!validSlug(args[1]) || (args[0] !== "-m" && args[0] !== "--model")) return;
  const effort = args.find(arg => arg.startsWith("model_reasoning_effort="))?.split("=")[1]
    ?? (args[2] === "--effort" ? args[3] : undefined);
  return validSlug(effort) ? { id: args[1], effort } : { id: args[1] };
}

export function launchModel(
  cli: TerminalType, preferred: ModelChoice | undefined, override: string[],
  resume: boolean, ticketModel?: string | null, defaults?: ModelDefaults,
) {
  // The ticket already supplies its model flag. Do not duplicate it.
  if (ticketModel) return { args: [], display: { id: ticketModel } };
  if (override.length) return { args: override, display: choiceFromArgs(override) };
  if (resume) return { args: [], display: undefined };
  if (preferred && validSlug(preferred.id)) {
    const effort = validSlug(preferred.effort) ? preferred.effort : "";
    const model = builtinModels[cli]?.find(m => m.id === preferred.id)
      ?? { id: preferred.id, name: preferred.id, efforts: effort ? [effort] : [] };
    const args = modelArgs(cli, model, effort, false);
    return { args, display: choiceFromArgs(args) };
  }
  // With no selection let the CLI resolve its own configuration. Do not
  // turn a display fallback into a command-line override.
  const display = validSlug(defaults?.model)
    ? { id: defaults.model, effort: validSlug(defaults.effort) ? defaults.effort : undefined }
    : undefined;
  return { args: [], display };
}

/** Request real startup readings from Codex. Keep the user's existing
 * status items, and never write settings back to the CLI config file. */
export function codexMeterArgs(line?: string[]) {
  const items = line ?? ["model-with-reasoning", "current-dir"];
  if (!Array.isArray(items) || !items.every(validSlug)) return [];
  const add: string[] = [];
  if (!items.some(key => key === "context-remaining" || key === "context-used")) add.push("context-remaining");
  for (const key of ["weekly-limit", "five-hour-limit"]) if (!items.includes(key)) add.push(key);
  if (!add.length) return [];
  return ["-c", "tui.status_line=[" + [...add, ...items].map(key => "'" + key + "'").join(",") + "]"];
}

// Claude on native Windows cannot use the POSIX /tmp statusline wrapper.
// Only the measured fields are written, never the raw status or transcript.
// PowerShell's UTF-16LE argument keeps the fixed script intact across Git
// Bash, cmd and native Windows argument parsing. No user text is executable.
export function windowsClaudeStatusArgs() {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$s=[Console]::In.ReadToEnd()|ConvertFrom-Json",
    "$id=[guid]::Parse($s.session_id).ToString()",
    "$dir=Join-Path $env:USERPROFILE '.made'",
    "[void][IO.Directory]::CreateDirectory($dir)",
    "$info=$s|Select-Object session_id,model,context_window,rate_limits,cost,version",
    "$path=Join-Path $dir ('claude-statusline-'+$id+'.json')",
    "[IO.File]::WriteAllText($path,($info|ConvertTo-Json -Compress -Depth 6))",
    "if($s.rate_limits){[IO.File]::WriteAllText((Join-Path $dir 'claude-statusline.json'),(@{rate_limits=$s.rate_limits}|ConvertTo-Json -Compress -Depth 5))}",
  ].join("; ");
  const command = "powershell.exe -NoProfile -NonInteractive -EncodedCommand " +
    btoa(Array.from(script, ch => ch + "\0").join(""));
  return ["--settings", JSON.stringify({ statusLine: { type: "command", command } })];
}
