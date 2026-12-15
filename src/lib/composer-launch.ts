import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import type { TerminalType, TerminalBackend } from "../types";
import { codexMeterArgs, windowsClaudeStatusArgs, launchModel, type ModelDefaults } from "./composer-models";
import { getCachedDistro } from "./wsl-cache";

// Share only concurrent reads. Reopening a pane after changing the CLI's
// config should pick up the change without restarting MADE.
const pending = new Map<string, Promise<ModelDefaults | undefined>>();
export function readDefaults(cli: TerminalType, backend: TerminalBackend) {
  const distro = backend === "wsl" ? getCachedDistro() : null;
  const key = JSON.stringify([cli, backend, distro]);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = invoke<ModelDefaults>("composer_model_defaults", { cli, backend, distro })
    .catch(() => undefined)
    .finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

/** Resolve once per PTY after resume validation. Only a fresh launch uses
 * the last selection. Later changes elsewhere cannot rename a running pane. */
export async function prepareModelLaunch(
  cli: TerminalType, backend: TerminalBackend, override: string[],
  resume: boolean, ticketModel?: string | null,
) {
  const store = useAppStore.getState();
  const fresh = store.promptComposerEnabled && store.promptComposerV2 && !resume &&
    cli !== "shell" && cli !== "devserver";
  const preferred = fresh ? store.composerModels?.[cli] : undefined;
  const windowsClaude = cli === "claude" && backend === "windows" && store.promptComposerEnabled && store.promptComposerV2;
  const defaults = windowsClaude || (fresh && backend !== "ssh" && (cli === "codex" || (!preferred && !ticketModel && !override.length)))
    ? await readDefaults(cli, backend) : undefined;
  const launch = launchModel(cli, preferred, override, resume, ticketModel, defaults);
  if (windowsClaude && defaults?.hasStatusLine === false) {
    return { ...launch, args: [...launch.args, ...windowsClaudeStatusArgs()] };
  }
  if (fresh && cli === "codex") {
    return { ...launch, args: [...launch.args, ...codexMeterArgs(defaults?.statusLine)] };
  }
  return launch;
}
