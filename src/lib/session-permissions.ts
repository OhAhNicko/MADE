import type { TerminalType } from "../types";
import type { PermissionMode } from "./composer-permissions";
import { inspectDialog } from "./composer-dialog.ts";
import { loginPrompt } from "./cli-login.ts";
import { codexFooterRow, idleQueueEditor, type Frame, type QueueWriter } from "./queue-transport.ts";

type Mode = PermissionMode | "edits" | "plan";
const rule = /^[─━═]{3,}(?:\s+ctx\s+[\d.,kmg%/]+\s+[─━═]+)?$/iu;
const trim = (line: string) => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, "").trim();
function rows(frame: Frame) {
  const lines = frame.lines.map(trim);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

function safe(cli: TerminalType, frame: Frame) {
  return frame.bottom && inspectDialog(frame.lines, cli).kind === "none"
    && !loginPrompt(cli, frame.lines, true)
    && !frame.lines.slice(-18).some(s => /esc to (?:interrupt|cancel)|ctrl\+b to run in background/i.test(s));
}

// A previous /permissions can remain in the transcript. Only Enter on
// our exact echo followed by known editor chrome, never another draft.
function codexPermissionEcho(frame: Frame) {
  const tail = rows(frame).slice(-8).filter(Boolean);
  for (let i = tail.length - 1; i >= 0; i--) {
    if (!/^[›»]/u.test(tail[i])) continue;
    if (!/^[›»]\s+\/permissions$/u.test(tail[i])) return false;
    const below = tail.slice(i + 1);
    if (rule.test(below[0] ?? "")) below.shift();
    if (codexFooterRow.test(below[below.length - 1] ?? "")) below.pop();
    return !below.length || /^\/permissions\s+choose what Codex is allowed to do$/i.test(below.join(" "));
  }
  return false;
}

function codexChoice(label: string): PermissionMode | undefined {
  switch (label.toLowerCase()) {
    case "ask for approval": return "ask";
    case "approve for me": return "auto";
    case "full access": return "full";
  }
}

/** Read the current setting, never the highlighted choice. Only recognize
 * the complete permission picker, not an ordinary command approval. */
export function codexPermissionMenu(frame: Frame) {
  if (!frame.bottom) return;
  const lines = rows(frame);
  const title = lines.lastIndexOf("Update Model Permissions");
  if (title < 0 || !/^Press enter to confirm or esc to go back$/i.test(lines[lines.length - 1])) return;
  const items = lines.slice(title + 1).filter(s => /^(?:[›»]\s*)?\d+\./u.test(s));
  if (items.length !== 3) return;
  const options = ["ask", "auto", "full"] as const;
  const selected: PermissionMode[] = [];
  const active: PermissionMode[] = [];
  for (const [i, line] of items.entries()) {
    const m = /^([›»])?\s*(\d)\. (Ask for approval|Approve for me|Full Access)( \(current\))?(?:\s{2,}|$)/iu.exec(line);
    if (!m || +m[2] !== i + 1 || codexChoice(m[3]) !== options[i]) return;
    if (m[1]) selected.push(options[i]);
    if (m[4]) active.push(options[i]);
  }
  if (selected.length === 1 && active.length === 1)
    return { selected: selected[0], active: active[0], options };
}

// Look for mode indicators attached to the live input, never a hint in the
// agent's answer, a startup tip or a permission dialog in scrollback.
function editorMode(cli: TerminalType, frame: Frame): Mode | undefined {
  if (!safe(cli, frame)) return;
  const lines = rows(frame);
  const prompt = cli === "agy" ? /^>(?:\s|$)/ : cli === "claude" ? /^❯(?:\s|$)/u : /^[›»](?:\s|$)/u;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    if (!prompt.test(lines[i])) continue;
    if (cli === "codex") {
      const previous = lines.slice(Math.max(0, i - 4), i).filter(Boolean).pop();
      const updated = /^• Permissions updated to (Ask for approval|Approve for me|Full access)\.?$/i.exec(previous ?? "");
      if (updated && idleQueueEditor(cli, frame)) return codexChoice(updated[1]);
      return;
    }
    if (!rule.test(lines[i - 1] ?? "") || !rule.test(lines[i + 1] ?? "")) return;
    const hint = lines[i].slice(1).trim();
    const footer = lines.slice(i + 2).join(" ");
    if (cli === "agy") {
      const mode = /^(?:\? for shortcuts\s+)?(auto|plan|accept-edits|default)\s*·\s*\S/i.exec(footer);
      if (mode) {
        const name = mode[1].toLowerCase();
        if (name === "auto" || name === "plan") return name;
        return name === "accept-edits" ? "edits" : "ask";
      }
      if (/^\? for shortcuts(?:\s|$)/i.test(footer)) {
        if (idleQueueEditor(cli, frame) && /^Auto mode: /i.test(hint)) return "auto";
        if (idleQueueEditor(cli, frame) && /^Accept-edits mode: /i.test(hint)) return "edits";
        if (/^Plan mode: research & plan/i.test(hint)) return "plan";
        if (!hint && / · /.test(footer)) return "ask";
      }
    }
    if (cli === "claude") {
      const match = /^(?:⏵⏵\s*)?(auto mode|bypass permissions|manual mode|accept edits|plan mode) on\b/i.exec(footer);
      if (!match) return;
      const map: Record<string, Mode> = { "auto mode": "auto", "bypass permissions": "full",
        "manual mode": "ask", "accept edits": "edits", "plan mode": "plan" };
      return map[match[1].toLowerCase()];
    }
    return;
  }
}

export function sessionPermission(cli: TerminalType, frame: Frame, launched?: PermissionMode): PermissionMode | undefined {
  const mode = editorMode(cli, frame);
  if (!mode) return;
  // Antigravity's skip-permissions launch flag is independent of its
  // editing mode. The normal "auto" footer still appears in Full access.
  if (mode === "plan" || mode === "edits") return "ask";
  return cli === "agy" && launched === "full" ? "full" : mode;
}

interface Transport {
  current: () => boolean;
  write: QueueWriter;
  read: () => Promise<Frame>;
  delay?: (ms: number) => Promise<void>;
}
export type PermissionChange = PermissionMode | "unavailable" | "review" | "cancelled" | "busy";

/** Never change a mode as a side effect of opening the composer. Only
 * user-requested actions reach this function. */
export async function changeSessionPermission(cli: TerminalType, wanted: PermissionMode | "check",
  { current, write, read, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }: Transport): Promise<PermissionChange> {
  const before = await read().catch(() => null);
  if (!current()) return "cancelled";
  if (!before || !safe(cli, before)) return "busy";
  let mode = editorMode(cli, before);
  if (mode && mode === wanted) return mode;
  if (cli === "codex") {
    if (!idleQueueEditor(cli, before)) return "busy";
    if (!await write("\x1b[200~/permissions\x1b[201~")) return "review";
    let confirmed = false;
    for (let i = 0; i < 15; i++) {
      await delay(100);
      if (!current()) return "cancelled";
      const live = await read().catch(() => null);
      if (!current()) return "cancelled";
      if (!live || !safe(cli, live)) return "review";
      if (!codexPermissionEcho(live)) continue;
      if (!await write("\r")) return "review";
      confirmed = true;
      break;
    }
    if (!confirmed) return "review";
    let initial: PermissionMode | undefined;
    let moved = false;
    for (let i = 0; i < 20; i++) {
      await delay(100);
      if (!current()) return "cancelled";
      const live = await read().catch(() => null);
      if (!current()) return "cancelled";
      const menu = live && codexPermissionMenu(live);
      if (!menu) continue;
      initial ??= menu.active;
      if (initial !== menu.active) return "review";
      if (wanted === "check" || menu.active === wanted) {
        return await write("\x1b") ? menu.active : "review";
      }
      if (menu.selected !== wanted) {
        if (moved) continue;
        const by = menu.options.indexOf(wanted) - menu.options.indexOf(menu.selected);
        if (!await write((by > 0 ? "\x1b[B" : "\x1b[A").repeat(Math.abs(by)))) return "review";
        moved = true;
        continue;
      }
      if (!await write("\r")) return "review";
      // Any additional CLI confirmation belongs to the user in Terminal.
      for (let j = 0; j < 12; j++) {
        await delay(100);
        if (!current()) return "cancelled";
        const after = await read().catch(() => null);
        if (!current()) return "cancelled";
        if (after && sessionPermission(cli, after) === wanted) return wanted;
      }
      return "review";
    }
    return "review";
  }

  if (wanted === "check" || wanted === "full") return "unavailable";
  if (cli !== "agy" && cli !== "claude") return "unavailable";
  const seen = new Set<Mode>();
  let frame = before;
  for (let step = 0; step < 4; step++) {
    if (!current()) return "cancelled";
    if (!mode || seen.has(mode)) return "unavailable";
    if (!idleQueueEditor(cli, frame) && !(mode === "plan" &&
        rows(frame).some(l => /^> Plan mode: research & plan only \(shift\+tab to cycle\)$/i.test(l)))) return "busy";
    seen.add(mode);
    if (!await write("\x1b[Z")) return "review";
    for (let i = 0; i < 15; i++) {
      await delay(120);
      if (!current()) return "cancelled";
      const next = await read().catch(() => null);
      if (!current()) return "cancelled";
      if (!next || !safe(cli, next)) return "review";
      const observed = editorMode(cli, next);
      if (!observed || observed === mode) continue;
      if (observed === wanted) return observed;
      if (observed === "full") return "review";
      mode = observed;
      frame = next;
      break;
    }
    if (seen.has(mode)) return "unavailable";
  }
  return "unavailable";
}
