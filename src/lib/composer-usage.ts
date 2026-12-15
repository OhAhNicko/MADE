import type { ContextInfo } from "./context-parser";
import type { TerminalType } from "../types";

export type MeterMode = "used" | "remaining";
export type AccountUsage = Pick<ContextInfo, "rateLimitFiveHour" | "rateLimitWeekly"> & {
  rateLimitPool?: number;
  percentLeft?: number;
};
export type MeterLine = { label: string; value: string; percent: number | null; ring?: string };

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

export function compactionCounts(before?: number, after?: number) {
  if (before == null || after == null || !Number.isSafeInteger(before) ||
      !Number.isSafeInteger(after) || after <= 0 || before <= after) return;
  return compactTokens(before) + " → " + compactTokens(after) + " tokens";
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
  if (!usage || (cli !== "claude" && cli !== "codex" && cli !== "agy")) return [];
  const lines: MeterLine[] = [];
  function add(label: string, used: number | null) {
    if (used == null || !Number.isFinite(used)) return;
    const percent = Math.max(0, Math.min(100, mode === "used" ? used : 100 - used));
    lines.push({ label, percent, value: Math.round(percent * 10) / 10 + (mode === "used" ? "% used" : "% left") });
  }
  add("Weekly", usage.rateLimitWeekly);
  add("5h window", usage.rateLimitFiveHour);
  if (cli === "agy" && lines.length < 2 && usage.rateLimitFiveHour == null) {
    add("Model quota", usage.rateLimitPool ?? null);
  }
  if (lines.length === 2) {
    lines[0].ring = "Outer ring";
    lines[1].ring = "Inner ring";
  }
  return lines;
}

/** A live percentage is still a measurement when a token capacity has
 * not been published. Never infer counts from an unrelated model. */
export function contextPercentage(left: number | undefined, mode: MeterMode): MeterLine | null {
  if (left == null || !Number.isFinite(left) || left < 0 || left > 100) return null;
  const percent = mode === "remaining" ? left : 100 - left;
  return { label: mode === "remaining" ? "Context left" : "Context",
    percent, value: Math.round(percent * 10) / 10 + (mode === "used" ? "% used" : "% left") };
}

export function quotaFields(cli: TerminalType, fields: string[]): AccountUsage {
  const values = cli === "claude" ? (fields[3] ?? "").split(":").slice(1) : fields.slice(3, 5);
  return { rateLimitFiveHour: parseUsedPercentage(values[0]), rateLimitWeekly: parseUsedPercentage(values[1]) };
}
