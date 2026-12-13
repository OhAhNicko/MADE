import type { ContextInfo } from "./context-parser";
import type { TerminalType } from "../types";

export type MeterMode = "used" | "remaining";
export type AccountUsage = Pick<ContextInfo, "rateLimitFiveHour" | "rateLimitWeekly">;
export type MeterLine = { label: string; value: string; percent: number; ring?: string };

export function parseUsedPercentage(raw?: string): number | null {
  if (!raw?.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
}

function compactTokens(tokens: number) {
  if (tokens >= 1_000_000) return Math.round(tokens / 100_000) / 10 + "M";
  if (tokens >= 1000) return Math.round(tokens / 100) / 10 + "k";
  return String(Math.round(tokens));
}

export function contextLine(info: Pick<ContextInfo, "window" | "remaining"> | null, mode: MeterMode = "used"): MeterLine | null {
  if (!info || !Number.isFinite(info.window) || info.window <= 0 || !Number.isFinite(info.remaining)) return null;
  const remaining = Math.max(0, Math.min(info.window, info.remaining));
  const amount = mode === "remaining" ? remaining : info.window - remaining;
  const percent = 100 * amount / info.window;
  return {
    label: mode === "remaining" ? "Context left" : "Context",
    value: compactTokens(amount) + "/" + compactTokens(info.window) + " (" + Math.round(percent) + "%)",
    percent,
  };
}

export function usageLines(cli: TerminalType, usage: AccountUsage | null, mode: MeterMode = "remaining"): MeterLine[] {
  if (!usage || (cli !== "claude" && cli !== "codex")) return [];
  const lines: MeterLine[] = [];
  function add(label: string, used: number | null) {
    if (used == null || !Number.isFinite(used)) return;
    const percent = Math.max(0, Math.min(100, mode === "used" ? used : 100 - used));
    lines.push({ label, percent, value: Math.round(percent * 10) / 10 + (mode === "used" ? "% used" : "% left") });
  }
  add("Weekly", usage.rateLimitWeekly);
  add("5h window", usage.rateLimitFiveHour);
  if (lines.length === 2) {
    lines[0].ring = "Outer ring";
    lines[1].ring = "Inner ring";
  }
  return lines;
}
