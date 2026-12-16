import type { TerminalType } from "../types";
import { inspectDialog } from "./composer-dialog.ts";
import { editorText } from "./composer-control.ts";
import { loginPrompt } from "./cli-login.ts";
import { liveExchange } from "./composer-live.ts";
import type { ModelDefaults } from "./composer-models";
import { receipt, retryQueue, pauseQueue, type PromptQueue } from "./prompt-queue.ts";

export type Frame = { lines: string[]; bottom: boolean };
export type QueueWriter = (keys: string) => boolean | Promise<boolean>;
interface Transport {
  current: () => boolean;
  write: QueueWriter;
  read: () => Promise<Frame>;
  delay?: (ms: number) => Promise<void>;
}

function safeFrame(cli: TerminalType, frame: Frame) {
  return frame.bottom && inspectDialog(frame.lines, cli).kind === "none"
    && !loginPrompt(cli, frame.lines, true)
    && !/esc to (?:interrupt|cancel)|ctrl\+b to run in background|[↓↑]\s*[\d.,]+k?\s*tokens/i.test(frame.lines.slice(-8).join(" "));
}

// Neon truncates its suggestion to fit narrow panes. Only accept prefixes
// of known placeholders, and only if a truncation indicator is present.
const hints = [
  "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
  "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
  "Ask anything", "Ask Antigravity",
];

export const codexFooterRow = /^(?:gpt-[\w.-]+\b.*(?:\bcontext\b|\d+% left)|\? for shortcuts\b)/i;

export function editorInput(cli: TerminalType, frame: Frame, steering = false, allowRunning = false) {
  const ordinary = editorText(cli, frame, allowRunning);
  if (ordinary !== undefined) return ordinary;
  const lines = frame.lines.map(s => s.trim());
  // A multiline Neon paste can use substantially more than the standard
  // 16-line editor scan. Require both borders of that editor.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (cli === "codex" && /^[›»](?:\s|$)/u.test(lines[i])) {
      // Only the last editor can receive input. A blank first line may
      // still have a multiline draft or text after a pasted chip.
      const footer = lines.findIndex((line, n) => n > i && (codexFooterRow.test(line) ||
        (steering && /^(?:esc to interrupt\s+·\s+)?(?:tab to queue|enter to steer)\b/i.test(line))));
      if (footer < 0) return;
      const body = lines.slice(i + 1, footer).filter(Boolean);
      if (/^[─━═]{3,}$/u.test(body[body.length - 1] ?? "")) body.pop();
      return [lines[i].slice(1), ...body].join(" ").trim();
    }
    if (cli !== "agy" || i === 0 || !/^>(?:\s|$)/.test(lines[i]) || !/^[─━═]{3,}$/u.test(lines[i - 1])) continue;
    const end = lines.findIndex((line, n) => n > i && /^[─━═]{3,}(?:\s+ctx\s+[\d.,kmg%/]+\s+[─━═]+)?$/iu.test(line));
    if (end > i) return [lines[i].slice(1), ...lines.slice(i + 1, end)].join(" ").trim();
  }
}

export function idleQueueEditor(cli: TerminalType, frame: Frame) {
  if (!safeFrame(cli, frame)) return false;
  return emptyInput(cli, editorInput(cli, frame));
}

export function emptyInput(cli: TerminalType, text?: string) {
  if (text === undefined) return false;
  if (!text) return true;
  if (cli === "codex") return ["Ask Codex to do anything", "Explain this codebase",
    "Find and fix a bug in @filename", "Implement {feature}", "Summarize recent commits",
    "Write tests for @filename", "Improve documentation in @filename"].includes(text);
  if (cli === "claude") return /^Try "[^"]+"$/.test(text);
  if (cli !== "agy") return false;
  const prefix = text.replace(/(?:\.{3}|…)$/, "");
  return hints.includes(text) || (prefix !== text && prefix.length >= 9 && hints.some(hint => hint.startsWith(prefix)));
}

const compact = (value: string) => value.replace(/\s+/g, "");
function pasted(cli: TerminalType, frame: Frame, text: string, steering = false) {
  const value = editorInput(cli, frame, steering);
  if (value === undefined) return false;
  if (compact(value) === compact(text)) return true;
  // Long bracketed pastes are represented by a single chip in the TUI.
  if (/^\[(?:Pasted text|Pasted content|Paste|Pasted)(?: #?\d+)?(?:[: ]+[\d,+ ]+(?:lines?|chars?|characters?|bytes?))?\]$/i.test(value)) return true;
  // Neon scrolls the top of a long draft out of the editor. Its last lines
  // include our unique receipt. Verify the entire visible suffix before Enter.
  const tail = value.replace(/^↑\s*\d+ more lines?\s*/u, "");
  return cli === "agy" && tail.includes(text.split(" ", 1)[0]) && compact(text).endsWith(compact(tail));
}

export type Delivery = "sent" | "busy" | "review" | "failed" | "cancelled";

// Claude queues a new turn on Enter. For unsupported or ambiguous controls,
// let MADE apply the note as a verified follow-up before the next task.
function steeringKey(cli: TerminalType, frame: Frame, preference?: ModelDefaults["queuedMessages"]) {
  if (!frame.bottom || inspectDialog(frame.lines, cli).kind !== "none" || loginPrompt(cli, frame.lines, true)) return;
  const tail = frame.lines.map(line => line.trim()).filter(Boolean).slice(-18);
  if (cli === "codex" && tail.some(line => /esc to interrupt/i.test(line)) &&
      tail.slice(-4).some(line => /tab to queue|enter to steer|gpt-[\w.-]+.*context/i.test(line))) return "\r";
  if (cli === "agy" && tail.slice(-4).some(line => /esc to cancel/i.test(line))) {
    // Alt+M reverses the configured behavior. Use the actual shortcut hint
    // so the user's queuedMessages preference cannot invert our choice.
    const footer = tail.slice(-3).join(" ");
    if (/alt\+m (?:to )?send (?:now|immediately)/i.test(footer)) return "\x1bm";
    if (/alt\+m (?:to )?queue/i.test(footer)) return "\r";
    if (preference === "queue") return "\x1bm";
    if (preference === "send-immediately") return "\r";
  }
}

export function canSteer(cli: TerminalType, frame: Frame, preference?: ModelDefaults["queuedMessages"]) {
  return !!steeringKey(cli, frame, preference) && emptyInput(cli, editorInput(cli, frame, true));
}

export async function steer(cli: TerminalType, text: string,
  { current, write, read, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }: Transport,
  preference?: ModelDefaults["queuedMessages"]): Promise<Delivery> {
  const before = await read().catch(() => null);
  if (!current()) return "cancelled";
  if (!before || !canSteer(cli, before, preference)) return "busy";
  const key = steeringKey(cli, before, preference);
  if (!key || !await write("\x1b[200~" + text + "\x1b[201~")) return "failed";
  for (let i = 0; i < 15; i++) {
    await delay(120);
    if (!current()) return "cancelled";
    const live = await read().catch(() => null);
    if (!current()) return "cancelled";
    if (!live || steeringKey(cli, live, preference) !== key) return "review";
    if (pasted(cli, live, text, true)) return await write(key) ? "sent" : "review";
  }
  return "review";
}

/** Some remote panes only expose the live editor. A matching echo alone
 * could still be a draft. Require an active generation in the same frame. */
export function workingReceipt(run: PromptQueue, frame: Frame) {
  const marker = receipt(run) + " ";
  return frame.bottom && frame.lines.some(line => line.includes(marker))
    && frame.lines.slice(-8).some(line => /esc to (?:interrupt|cancel)|ctrl\+b to run in background/i.test(line));
}

/** An IPC write finishing only means bytes were written. Require a live
 * editor before pasting, a matching redraw before Enter and, separately,
 * a receipt from the agent before reporting that work has begun. */
export async function deliver(cli: TerminalType, text: string,
  { current, write, read, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }: Transport): Promise<Delivery> {
  const frame = await read().catch(() => null);
  if (!current()) return "cancelled";
  if (!frame || !idleQueueEditor(cli, frame)) return "busy";
  if (!await write("\x1b[200~" + text + "\x1b[201~")) return "failed";
  for (let i = 0; i < 24; i++) {
    await delay(i === 0 ? (cli === "claude" ? 350 : 160) : 150);
    if (!current()) return "cancelled";
    const live = await read().catch(() => null);
    if (!current()) return "cancelled";
    if (!live || !safeFrame(cli, live)) return "review";
    if (!pasted(cli, live, text)) continue;
    return await write("\r") ? "sent" : "review";
  }
  return "review";
}

/** Remote and newly spawned panes may not have a transcript yet. Match the
 * current item's unique receipt, never an old reply or the format example. */
export function liveQueueReply(run: PromptQueue, cli: TerminalType, frame: Frame) {
  if (!idleQueueEditor(cli, frame)) return;
  const exchange = liveExchange(cli, frame.lines);
  const marker = receipt(run) + " ";
  if (exchange?.reply.phase === "final" && exchange.reply.text.trimStart().startsWith(marker)) return exchange.reply;
  // Neon omits the assistant chevron on some turns. Its editor can also
  // scroll the original request away, leaving only the tail of the reply.
  if (cli !== "agy") return;
  const lines = frame.lines.map(line => line.trim());
  let end = lines.length - 2;
  while (end >= 0 && !(/^[─━═]{3,}$/u.test(lines[end]) && /^>(?:\s|$)/.test(lines[end + 1]))) end--;
  if (end < 0) return;
  for (let i = end - 1; i >= 0; i--) {
    if (!lines[i].startsWith(marker) || !/^(?:DONE|BLOCKED|PASS|FAIL)$/.test(lines[i].slice(marker.length))) continue;
    const body = lines.slice(i, end).join("\n").split("\n┃ Auto is now the default agent mode")[0];
    if (!/^Checks:/m.test(body) || !/^(?:Review|Result):/m.test(body)) return;
    return { role: "assistant" as const, phase: "final" as const, text: body.trim() };
  }
}

/** Only an explicit provider error in a newly appeared, idle terminal
 * banner can schedule recovery. Never infer an error from wall time. */
export function failureBanner(lines: string[]) {
  const rows = lines.slice(-18).map(s => s.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, ""));
  const failure = /^(?:[■✗⚠!]|error:|API error:|⎿)?\s*(?:you(?:'|’)ve (?:hit|reached) (?:your |the )?(?:usage |session |weekly |rate )?limit|usage limit (?:reached|exceeded)|rate limit (?:reached|exceeded)|quota exceeded|model quota (?:reached|exceeded)|429\b|5(?:02|03|04)\b|connection (?:reset|failed|timed out)|network error|stream disconnected|server temporarily unavailable)/i;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!failure.test(rows[i])) continue;
    // Reset hints frequently wrap to the next line in split panes.
    let text = rows[i];
    for (const tail of rows.slice(i + 1, i + 5)) {
      if (!tail || /^[─━═>›❯»]/u.test(tail)) break;
      text += " " + tail;
    }
    return text;
  }
}

export function resetTime(banner: string, now: number): number | undefined {
  const iso = /(?:try again|retry|resets?)\s+(?:at\s+)?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d)?(?:Z|[-+]\d\d:\d\d)?)/i.exec(banner);
  if (iso) {
    const at = Date.parse(iso[1]);
    return at > now && at - now < 8 * 86400_000 ? at : undefined;
  }
  const relative = /(?:try again|retry|resets?) in\s+((?:\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i.exec(banner);
  if (relative) {
    let seconds = 0;
    for (const part of relative[1].matchAll(/(\d+)\s*([hms])/gi))
      seconds += +part[1] * ({ h: 3600, m: 60, s: 1 }[part[2].toLowerCase()] ?? 0);
    if (seconds > 0 && seconds <= 7 * 86400) return now + seconds * 1000;
  }
  const clock = /(?:try again|retry|resets?)\s+(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i.exec(banner);
  if (!clock || (!clock[2] && !clock[3])) return;
  const [, h, m = "0", period, zone] = clock;
  if (+h > (period ? 12 : 23) || +m > 59) return;
  const hour = period ? +h % 12 + (period.toLowerCase() === "pm" ? 12 : 0) : +h;
  const date = new Date(now);
  if (zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone && zone !== "UTC") return;
  if (zone === "UTC") date.setUTCHours(hour, +m, 0, 0);
  else date.setHours(hour, +m, 0, 0);
  if (+date <= now) {
    if (zone === "UTC") date.setUTCDate(date.getUTCDate() + 1);
    else date.setDate(date.getDate() + 1);
  }
  return +date;
}

export function recoverFailure(run: PromptQueue, banner: string, now: number) {
  const limited = /limit|quota|429/i.test(banner);
  const at = resetTime(banner, now);
  if (limited && !at && run.retries >= 2) return pauseQueue(run, "Quota unavailable. Check your account and resume after reset.");
  const retryAt = at ? at + 5000 : now + (limited ? 15 * 60_000 : 15_000) * (run.retries + 1);
  return retryQueue(run, limited ? "Waiting for quota" : "Connection interrupted", retryAt, run.mode === "report");
}
