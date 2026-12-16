import type { TerminalType } from "../types";
import type { Screen } from "../hooks/useComposerScreen";
import { inspectDialog } from "./composer-dialog.ts";
import { loginPrompt } from "./cli-login.ts";
import { matchesAgyChoice } from "./agy-models.ts";
import { codexFooter } from "./cli-statusline.ts";
import { validSlug, type ModelChoice } from "./composer-models.ts";

export type ChangeKind = "model" | "effort" | "speed";
export interface ModelChange {
  kind: ChangeKind;
  choice: ModelChoice;
  speed?: "fast" | "standard";
  /** Exact display label for an Antigravity catalog variant. */
  variantName?: string;
}

export function changeCommand(cli: TerminalType, { choice, kind, speed, variantName }: ModelChange) {
  const { id, effort } = choice;
  if (!validSlug(id) || (effort && !validSlug(effort))) return;
  if (cli === "codex") {
    const parts = ["/model", id];
    if (effort) parts.push("--reasoning=" + effort);
    if (speed) parts.push("--speed=" + speed);
    return parts.join(" ");
  }
  if (cli !== "claude" && cli !== "agy") return;
  // With variant ids the effort is part of the id itself. Extra words
  // after /model <id> would start a one-off prompt in Antigravity.
  if (kind === "model" || (cli === "agy" && variantName)) return "/model " + id;
  if (kind === "effort" && effort && effort !== "default") return "/effort " + effort;
}

const rule = /^[─━═]{3,}$/u;
const agyRule = /^[─━═]{3,}\s+ctx\s+[\d.,]+[kmg%]?(?:\/[\d.,]+[kmg]?)?\s+[─━═]+$/iu;
const trim = (line: string) => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, "").trim();

/** A selection on an approval screen can have the same chevron. Require
 * the live editor and, before Enter, its complete echo of our own command. */
export function editorText(cli: TerminalType, screen: Screen, allowRunning = false): string | undefined {
  if (!screen.bottom) return;
  const editor = cli === "agy" && screen.editorLines ? screen.editorLines : screen.lines;
  // Validate both the physical and logical rows before submitting a wrapped command.
  // The pane's activity badge can stay lit after an earlier switch.
  // Check the fresh TUI frame, including right before pressing Enter.
  const blocked = (rows: string[]) => inspectDialog(rows, cli).kind !== "none" || loginPrompt(cli, rows, true) ||
    (!allowRunning && /esc to (?:interrupt|cancel)|ctrl\+b to run in background|[↓↑]\s*[\d.,]+k?\s*tokens/i.test(rows.slice(-18).join(" ")));
  if (blocked(screen.lines) || (editor !== screen.lines && blocked(editor))) return;
  const lines = editor.map(trim);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const prompt = cli === "codex" ? /^[›»](?:\s|$)/u : cli === "claude" ? /^❯(?:\s|$)/u : /^>(?:\s|$)/;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 16); i--) {
    if (!prompt.test(lines[i])) continue;
    if (cli === "agy" && /^[│┃]/u.test(editor[i].trimStart())) {
      return lines[i].slice(1).trim();
    }
    const end = lines.findIndex((line, n) => n > i && (rule.test(line) || (cli === "agy" && agyRule.test(line))));
    if (i < 1 || !rule.test(lines[i - 1]) || end < 0) return;
    return [lines[i].slice(1).trim(), ...lines.slice(i + 1, end)].join(" ").trim();
  }
}

function idle(cli: TerminalType, screen: Screen) {
  const value = editorText(cli, screen);
  return value !== undefined && (!value || (cli === "codex" && value === "Ask Codex to do anything")
    || (cli === "claude" && /^Try "[^"]+"$/.test(value))
    || (cli === "agy" && /^Ask (?:anything|Antigravity).*$/i.test(value)));
}

// Only new CLI acknowledgments count. Ignore earlier successes retained on
// screen, the typed command itself and ordinary assistant prose.
export function changeResult(cli: TerminalType, change: ModelChange, before: string[], after: string[]) {
  const { id, effort } = change.choice;
  const clean = (lines: string[]) => lines.map(trim).filter(Boolean).join("\n").toLowerCase();
  const old = clean(before);
  const next = clean(after);
  if (!next || next === old) return;
  const added = (regex: RegExp) => (next.match(regex)?.length ?? 0) > (old.match(regex)?.length ?? 0);
  if (added(/^(?:■|⎿|✗|error:)?\s*(?:unknown|unrecognized) (?:slash )?command\b/gm)) return "unsupported";
  if (added(/^(?:■|⎿|✗|error:)?\s*(?:(?:model|speed|reasoning level) .+? is unavailable|invalid (?:model|effort)|couldn't set (?:model|effort)|unsupported (?:model|effort))/gm)) return "rejected";
  if (cli === "codex") {
    const matches = (text: string) => {
      const expected = [id, effort, change.speed].filter(Boolean).join(" ").toLowerCase();
      return Array.from(text.matchAll(/^•\s+model changed to\s+([a-z0-9._\s-]+?)\s+for this session only\b/gm))
        .filter(m => {
          const value = m[1].replace(/\s+/g, " ");
          return value === expected || (!effort && !change.speed && value.split(" ")[0] === id.toLowerCase());
        }).length;
    };
    if (matches(next) > matches(old)) return "applied";
    const current = codexFooter(after).model;
    const previous = codexFooter(before).model;
    if (!change.speed && current?.id.toLowerCase() === id.toLowerCase() &&
        (!effort || current.effort === effort) &&
        (current.id !== previous?.id || current.effort !== previous?.effort)) return "applied";
    return;
  }
  if (cli === "agy" && change.variantName) {
    const matches = (text: string) => text.split("\n").filter(line => {
      const match = /^(?:[✓✔●✦]\s*)?model (?:already )?set to\s+(.+?)\.?$/i.exec(line);
      return match && matchesAgyChoice({ id: match[1] }, change.choice, change.variantName);
    }).length;
    if (matches(next) > matches(old)) return "applied";
    return;
  }
  const escaped = (change.kind === "model" ? id : effort)?.toLowerCase().replace(/\./g, "\\.");
  if (!escaped) return;
  const field = change.kind === "model" ? "model" : "effort(?: level)?";
  const prefix = cli === "claude" ? "⎿\\s*" : "(?:[✓✔●✦]\\s*)?";
  const phrase = "(?:set " + field + " to|" + field + " (?:already )?set to)";
  if (added(new RegExp("^" + prefix + phrase + "\\s+[\u0060'\"]?(?:claude )?" + escaped + "(?=\\s|$|[.:\u0060'\"])", "gm"))) return "applied";
}

type Result = "applied" | "rejected" | "unsupported" | "review" | "cancelled";
interface Transport {
  current: () => boolean;
  write: (keys: string) => void;
  read: () => Promise<Screen>;
  observed?: () => ModelChoice | undefined;
  pause?: (ms: number) => Promise<void>;
}

/** Send one command only to the same idle PTY. Never hit Enter on a menu,
 * a partial paste, a login prompt or someone else's draft. */
export async function changeLive(cli: TerminalType, change: ModelChange,
  { current, write, read, observed, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }: Transport): Promise<Result> {
  const command = changeCommand(cli, change);
  if (!command) return "unsupported";
  const initial = observed?.();
  const before = await read().catch(() => null);
  if (!current()) return "cancelled";
  if (!before || !idle(cli, before)) return "unsupported";
  write("\x1b[200~" + command + "\x1b[201~");
  for (let i = 0; i < 10; i++) {
    await pause(i === 0 && cli === "claude" ? 160 : 75);
    if (!current()) return "cancelled";
    const frame = await read().catch(() => null);
    if (!current()) return "cancelled";
    if (!frame || inspectDialog(frame.lines, cli).kind !== "none") return "review";
    if (editorText(cli, frame) !== command) continue;
    write("\r");
    for (let step = 0; step < 32; step++) {
      await pause(125);
      if (!current()) return "cancelled";
      const result = await read().catch(() => null);
      if (!current()) return "cancelled";
      if (!result || loginPrompt(cli, result.lines, true) || inspectDialog(result.lines, cli).kind !== "none") return "review";
      const outcome = changeResult(cli, change, before.editorLines ?? before.lines, result.editorLines ?? result.lines);
      if (outcome) return outcome;
      // Antigravity can acknowledge with a display name rather than the
      // requested slug. Its pane-specific title also reports the actual id.
      const live = observed?.();
      if (cli === "agy" && live && matchesAgyChoice(live, change.choice, change.variantName) &&
          (live.id !== initial?.id || live.effort !== initial?.effort) &&
          (change.kind !== "effort" || change.variantName || live.effort === change.choice.effort)) return "applied";
    }
    return "review";
  }
  return "review";
}
