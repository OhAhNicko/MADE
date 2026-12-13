import type { AppStore } from "../store";
import type { PaneLayout, TerminalType } from "../types";

// Work on Zustand's freshly decoded JSON before the workspace can spawn a PTY.
// Never rewrite project names, paths, prompts, commands or other user text.
function retired(value: unknown): boolean {
  return value === "gemini";
}

function migrateLayout(layout?: PaneLayout | null, types?: Record<string, TerminalType>) {
  if (layout?.type === "split") {
    for (const child of layout.children) migrateLayout(child, types);
  } else if (layout?.type === "terminal" &&
    (retired(layout.terminalType) || retired(types?.[layout.terminalId]))) {
    layout.terminalType = "agy";
    // Google uses a different conversation store. Never pass the old UUID.
    delete layout.sessionResumeId;
  }
}

function migratePreference<T>(record: Partial<Record<TerminalType, T>> | undefined, transfer = true) {
  const values = record as Record<string, T> | undefined;
  if (!values || !Object.prototype.hasOwnProperty.call(values, "gemini")) return;
  if (transfer && !Object.prototype.hasOwnProperty.call(values, "agy")) values.agy = values.gemini;
  delete values.gemini;
}

export function migrateAntigravity(state: Partial<AppStore>) {
  for (const tab of state.tabs ?? []) migrateLayout(tab.layout);
  for (const project of state.recentProjects ?? []) {
    migrateLayout(project.lastLayout);
    const template = project.lastTemplate;
    if (template?.slotTypes) template.slotTypes = template.slotTypes.map(t => retired(t) ? "agy" : t);
  }
  for (const config of state.launchConfigs ?? []) {
    migrateLayout(config.layout, config.terminalTypes);
    for (const [id, type] of Object.entries(config.terminalTypes ?? {})) {
      if (retired(type)) config.terminalTypes[id] = "agy";
    }
  }
  for (const task of state.tasks ?? []) if (retired(task.agentType)) task.agentType = "agy";
  // Retain time totals without attributing another CLI’s work to Antigravity.
  for (const burst of state.aiTimeBursts ?? []) if (retired(burst.cli)) burst.cli = "retired";
  if (retired(state.jiraCli)) state.jiraCli = "agy";
  migratePreference(state.cliFontSizes);
  migratePreference(state.cliFontFamilies);
  migratePreference(state.statuslineToggles);
  // A bypass granted to one CLI does not grant another CLI the same access.
  migratePreference(state.cliYolo, false);

  // Keep old registry metadata for recovery, outside every resume picker.
  for (const [path, sessions] of Object.entries(state.projectSessions ?? {})) {
    const old = sessions.filter(s => retired(s.type));
    if (old.length) {
      state.retiredSessions = { ...state.retiredSessions, [path]: old };
      state.projectSessions![path] = sessions.filter(s => !retired(s.type));
    }
  }
  const old = state as Record<string, unknown>;
  delete old.defaultGeminiMdPath;
  delete old.geminiNotifSeeded;
  delete old.jiraGeminiModel;
  // Old probes never looked for agy, even when they found no agents at all.
  if (!state.antigravityProbed) {
    for (const server of state.servers ?? []) delete server.detectedCliShells;
    state.antigravityProbed = true;
  }
}
