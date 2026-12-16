import type { ChatMessage } from "./composer-turns";
import type { TerminalBackend } from "../types";
import type { AiCli } from "./cli-catalog";

export type AccessScope = "User" | "Project" | "Local" | "Session";
export interface ToolServer {
  name: string;
  scope: AccessScope;
  transport: "stdio" | "HTTP" | "SSE" | "Unknown";
  disabled: boolean;
  allowed: string[];
  excluded: string[];
  tools: string[];
}
export interface AccessSummary {
  servers: ToolServer[];
  hooks: { scope: AccessScope; event: string; count: number }[];
  rules: { scope: AccessScope; action: string; decision: string; count: number }[];
  issues: string[];
}

export function emptyAccess(): AccessSummary {
  return { servers: [], hooks: [], rules: [], issues: [] };
}

export const scopeDetail: Record<AccessScope, string> = {
  User: "Your CLI profile on this host. Changes can affect other projects.",
  Local: "Only your local settings for this project.",
  Project: "This project. Team members may share its configuration.",
  Session: "Seen in this conversation. The CLI controls its configuration.",
};

export function uniqueRegistration(server: ToolServer, summary: AccessSummary) {
  return server.scope !== "Session" && server.name.toLowerCase() !== "all"
    && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(server.name) && !summary.issues.length
    && summary.servers.filter(row => row.name === server.name).length === 1;
}

export function canAuthenticate(cli: AiCli, backend: TerminalBackend, server: ToolServer, summary: AccessSummary) {
  return cli !== "agy" && backend !== "ssh" && !server.disabled && server.scope === "User"
    && (server.transport === "HTTP" || server.transport === "SSE") && uniqueRegistration(server, summary);
}

// Only the public tool name is relevant. Never inspect tool arguments,
// command output, agent prose or activity before a context reset.
export function serverActivity(summary: AccessSummary, rows: readonly ChatMessage[]) {
  const seen = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.role === "event" && row.text === "Context cleared") seen.clear();
    if (row.role !== "command" || row.action === "command") continue;
    const match = /^mcp__([a-z0-9_:.@-]{1,120}?)__([a-z0-9_:.@-]{1,120})$/i.exec(row.text);
    if (!match) continue;
    const [, name, tool] = match;
    if (!seen.has(name)) seen.set(name, new Set());
    seen.get(name)!.add(tool);
  }
  const sources = [...summary.servers];
  for (const name of seen.keys()) {
    // When multiple scopes define a name, do not attribute its tools to
    // either registration without the provider reporting the winner.
    if (summary.servers.filter(row => row.name === name).length !== 1)
      sources.push({ name, scope: "Session", transport: "Unknown", disabled: false, allowed: [], excluded: [], tools: [] });
  }
  return sources.map(server => {
    const used = server.scope === "Session" || !sources.some(row => row.name === server.name && row.scope === "Session")
      ? seen.get(server.name) : undefined;
    const entries = Array.from(new Set([...server.tools, ...server.allowed, ...server.excluded, ...(used ?? [])]))
      .sort().map(name => ({
        name, seen: used?.has(name) ?? false,
        state: server.disabled || server.excluded.includes(name) || (server.allowed.length && !server.allowed.includes(name))
          ? "Disabled" : server.allowed.includes(name) ? "Allowed" : used?.has(name) ? "Seen in chat" : "Configured",
      }));
    return { ...server, key: server.scope + "/" + server.name, entries, used: !!used?.size };
  });
}
