import type { TerminalType } from "../types";
import type { Screen } from "../hooks/useComposerScreen";
import { SLASH_COMMANDS, type SlashCommand } from "./slash-commands.ts";
import { editorInput, emptyInput, type QueueWriter } from "./queue-transport.ts";
import { inspectDialog } from "./composer-dialog.ts";
import { loginPrompt } from "./cli-login.ts";

export type CommandPanel = "rename" | "diff" | "help" | "status" | "live" | "agents" | "tools" | "references";
export type ChatCommand = {
  name: string;
  argument: string;
  action: CommandPanel | "model" | "permissions" | "send";
};

// Only known, standalone controls bypass normal turn tracking. Leave
// paths, skill prompts and commands that ask the agent to work alone.
export function chatCommand(cli: TerminalType, text: string, skills: SlashCommand[] = []): ChatCommand | undefined {
  const match = /^\/([a-z][\w-]*)(?: +([^\x00-\x1f\x7f]+))?$/i.exec(text.trim());
  if (!match) return;
  const name = match[1].toLowerCase();
  const argument = match[2]?.trim() ?? "";
  if (skills.some(skill => skill.name === name) || !SLASH_COMMANDS[cli]?.some(item => item.name === name)) return;
  if ((!argument && ["agents", "tasks", "list-agents", "subagents", "ps", "workflows"].includes(name)) ||
      (cli === "agy" && name === "swarm" && argument === "board")) return { name, argument, action: "agents" };
  if (cli === "agy" && name === "swarm") return;
  if (["btw", "init", "insights", "pr-comments", "security-review", "antigravity-guide"].includes(name) ||
      (cli === "claude" && ["review", "doctor"].includes(name)) ||
      (cli === "agy" && name === "model" && /\S+\s+\S/.test(argument)) ||
      (argument && ["plan", "review"].includes(name))) return;
  if (!argument) {
    if (["skills", "mention", "plugin", "plugins", "add-dir", "presets"].includes(name))
      return { name, argument, action: "references" };
    if (["mcp", "hooks", "apps", "sandbox"].includes(name)) return { name, argument, action: "tools" };
    if (name === "model" || name === "permissions" || name === "diff" || name === "rename" || name === "help")
      return { name, argument, action: name };
    if (["status", "usage", "context", "cost", "stats", "quota", "pwd"].includes(name)) return { name, argument, action: "status" };
  }
  const quiet = ["rename", "clear", "reset", "new", "compact", "exit", "quit", "login", "logout"];
  return { name, argument, action: quiet.includes(name) ? "send" : "live" };
}

export function commandError(before: string[], after: string[]) {
  const old = new Set(before.map(line => line.trim()));
  return after.slice(-20).map(line => line.trim()).find(line => !old.has(line) &&
    /^(?:[■!⚠⎿✗•]\s*)?(?:error:|unknown (?:slash )?command|unrecogni[sz]ed command|invalid (?:command|name)|usage: \/|failed to rename|could not rename|(?:the )?\/\S+ (?:is disabled|is unavailable|cannot be used))/i.test(line));
}

export function renameConfirmed(cli: TerminalType, requested: string, before: string[], after: string[]) {
  const old = new Set(before.map(line => line.trim()));
  return after.some(row => {
    const line = row.trim();
    if (old.has(line)) return false;
    const prefix = cli === "agy" ? /^(?:[✓✔●✦]\s*)?Conversation renamed to:\s*/i
      : cli === "claude" ? /^(?:⎿\s*)?Session (?:renamed to|is named):\s*/i
      : /^•\s+(?:(?:Thread|Chat|Session) renamed to|Renamed (?:thread|chat|session) to):?\s*/i;
    return prefix.test(line) && line.replace(prefix, "") === requested;
  });
}

function available(cli: TerminalType, frame: Screen, running: boolean) {
  return frame.bottom && [frame.lines, ...(frame.editorLines ? [frame.editorLines] : [])].every(rows =>
    inspectDialog(rows, cli).kind === "none" && !loginPrompt(cli, rows, true) &&
    (running || !/esc to (?:interrupt|cancel)|ctrl\+b to run in background/i.test(rows.slice(-12).join(" "))));
}

type CommandResult = { status: "sent"; before: string[] } | { status: "busy" | "failed" | "review" | "cancelled" };
interface Transport {
  current: () => boolean;
  write: QueueWriter;
  read: () => Promise<Screen>;
  pause?: (ms: number) => Promise<void>;
}

// A menu, approval or new process may have replaced the editor since the
// user pressed Enter. Require the exact command, never a generic paste chip.
export async function sendCommand(cli: TerminalType, text: string,
  { current, write, read, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }: Transport,
): Promise<CommandResult> {
  const running = (cli === "codex" && (text.startsWith("/rename ") || ["/agents", "/subagents", "/ps"].includes(text))) ||
    ((cli === "claude" || cli === "agy") && text === "/tasks") || (cli === "agy" && (text === "/agents" || text === "/swarm board"));
  const before = await read().catch(() => null);
  if (!current()) return { status: "cancelled" };
  if (!before || !available(cli, before, running) || !emptyInput(cli, editorInput(cli, before, running, running)))
    return { status: "busy" };
  if (!await write("\x1b[200~" + text + "\x1b[201~")) return { status: "failed" };
  for (let i = 0; i < 16; i++) {
    await pause(!i && cli === "claude" ? 160 : 90);
    if (!current()) return { status: "cancelled" };
    const frame = await read().catch(() => null);
    if (!current()) return { status: "cancelled" };
    if (!frame || !available(cli, frame, running)) return { status: "review" };
    const echo = editorInput(cli, frame, running, running);
    if (echo !== text) continue;
    if (!await write("\r")) return { status: "review" };
    return { status: "sent", before: before.lines };
  }
  return { status: "review" };
}

export function commandChoices(cli: TerminalType, skills: SlashCommand[]) {
  const builtins = SLASH_COMMANDS[cli] ?? [];
  return [...builtins.filter(item => !skills.some(skill => skill.name === item.name)), ...skills];
}

export function commandOutput(before: string[], after: string[]) {
  // Drop unchanged transcript rows above a newly opened menu. Preserve
  // duplicate items and whitespace in the actual command output.
  let start = 0;
  while (start < after.length && after[start] === before[start]) start++;
  return after.slice(start).join("\n").trimEnd();
}

export function menuKeys(cli: TerminalType, frame: Screen) {
  const tail = frame.lines.slice(-8).join(" ");
  if (!frame.bottom || loginPrompt(cli, frame.lines, true) || /esc to interrupt/i.test(tail) ||
    inspectDialog(frame.lines, cli).kind !== "terminal" ||
    !/(?:↑.*↓|↓.*↑|arrow keys|navigate|move selection)/i.test(tail) ||
    !/enter (?:to )?(?:choose|select|confirm)/i.test(tail) ||
    /approval|requesting permission|trust (?:this|the)|allow once|run this command/i.test(frame.lines.slice(-16).join(" "))) return;
  return { ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", Enter: "\r", Escape: "\x1b" };
}

export function cleanName(value: string) {
  return value.trim().replace(/\s+/g, " ");
}
