import type { TerminalType } from "../types";
import type { ChatImage, ChatMessage } from "./composer-turns";
import { revealText } from "./composer-reveal.ts";
import { inspectDialog } from "./composer-dialog.ts";
import { loginPrompt, codeChallenge } from "./cli-login.ts";

export type Sent = { text: string; sessionId?: string; at: number; images?: ChatImage[] };
export type LiveTurn = {
  request: Sent;
  previousCopies: number;
  fromScreen?: boolean;
  acknowledged?: boolean;
  reply?: ChatMessage;
  previousReply?: string;
};

const markers: Partial<Record<TerminalType, RegExp>> = {
  codex: /^(?:•|Assistant:|Codex:)\s+(.+)/iu,
  claude: /^(?:●|⏺|Assistant:|Claude:)\s+(.+)/iu,
  agy: /^(?:✦|◆|●|•|Assistant:|Antigravity:)\s+(.+)/iu,
};
const prompt = /^[›❯»>]\s*(.*)$/u;
const busy = /esc to (?:interrupt|cancel)|ctrl\+b to run in background|[↓↑]\s*[\d.,]+k?\s*tokens/i;
const chrome = /^(?:[╭╮╰╯─━┌┐└┘│┃═\s]+|[⠁-⣿⏵✻✶✳⏺◦].*|[?\/] for shortcuts|(?:model|permissions|directory):.*|.*\bcontext\s+[\d.]+%\s+(?:used|left).*|.*\b(?:bypass permissions|accept edits) on\b.*|.*\b(?:esc|tab|ctrl\+[a-z]) to (?:interrupt|cancel|steer|queue|expand).*|(?:working|thinking)(?:…|\.{3})?.*)$/iu;
const tool = /^(?:[▸▹▶]\s*\d+ tool calls?\b|Ran |Running |Explored\b|Edited |Searched |Called |Read |Updated Plan\b|(?:Bash|Read|Edit|Write|Grep|Glob|Task|Agent|WebFetch)\(|⎿|└)/i;
const unsafe = /(?:\b(?:authorization|device|verification|one.time|login) code\b|(?:api key|password|access token|refresh token)\s*[:=]|https?:\/\/(?:auth\.openai\.com|accounts\.google\.com|claude\.ai\/oauth)|\b(?:allow this|approve this|grant permission|trust this (?:project|folder|directory))\b|--- project memory \(|<system-reminder>|<environment_context>)/i;
const normalized = (text: string) => text.trim().replace(/\s+/g, " ");

// Codex also uses bullets for diff headers, agent events and follow-up
// questions. They can precede indented snippets that look like wrapped prose.
function codexActivity(row: string) {
  return tool.test(row) || /^[▸▹▶]/u.test(row) ||
    /^(?:[+-]\s*)?(?:show|hide) details\b/i.test(row) ||
    /^\d+(?:\s+[+−-](?:$|\s*[^\s\d])|\s{2,}\S)/u.test(row) ||
    /^(?:Added|Updated|Deleted|Moved|Renamed)\s+(?:\d+ files?\b|.+\s+\(\+\d+\s+[-−]\d+\)|\S+\/\S+$)/iu.test(row) ||
    /^(?:Spawned|Interacted with|Completed|Closed|Waiting for|Resumed)\s+\/root(?:\/|\s|$)/i.test(row) ||
    /^(?:Queued follow-up inputs\b|\?\s|shift\+(?:←|left)\s+to answer\b)/iu.test(row);
}

function matchesEcho(echo: string, text: string) {
  const part = normalized(echo);
  const sent = normalized(text);
  return !!part && (part === sent || (part.length >= 8 && sent.startsWith(part)));
}

/** Read the current TUI's last exchange only. Never copy a banner, an input
 * suggestion or the whole screen into Chat. A direct Terminal turn needs
 * both a user chevron and a provider reply marker. */
export function liveExchange(cli: TerminalType, lines: string[], expected?: string) {
  const marker = markers[cli];
  if (!marker || inspectDialog(lines, cli).kind !== "none" || loginPrompt(cli, lines, true)) return;
  // Antigravity's multi-line mode tip is drawn directly below the previous
  // answer and above the editor. It is not part of the assistant reply.
  const rows = lines.map(line => line.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, ""));
  if (cli === "agy") {
    const tip = rows.findIndex(line => /^Auto is now the default agent mode/i.test(line));
    const dismiss = rows.findIndex((line, i) => i > tip && /^esc to dismiss$/i.test(line));
    if (tip >= 0 && dismiss > tip && dismiss - tip < 10) rows.splice(tip, dismiss - tip + 1);
  }
  const text = rows.join("\n");
  if (codeChallenge(text) || unsafe.test(text)) return;

  let echo = "";
  let latestInput = "";
  let answer: string[] = [];
  let collecting = false;
  let plain = false;
  let needsIdlePrompt = false;
  let finished = false;
  let laterWork = false;
  const chevron = cli === "codex" ? /^[›»]\s*(.*)$/u : prompt;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const input = row.match(chevron);
    if (input) {
      // The final editable line can contain a suggestion. Don't treat it as
      // submitted until a new reply has actually followed it.
      latestInput = input[1];
      // In a narrow Codex terminal the prompt continues under the chevron.
      // Keep those contiguous lines so the saved turn matches the live one.
      if (cli === "codex" && latestInput) {
        const known = expected && normalized(expected);
        while (/^ {2}\S/.test(lines[index + 1] ?? "")) {
          const part = rows[index + 1];
          if (!part || prompt.test(part) || marker.test(part)) break;
          const joined = latestInput + " " + part;
          if (known ? !known.startsWith(normalized(joined)) : chrome.test(part) || codexActivity(part) || busy.test(part)) break;
          latestInput = joined;
          index++;
        }
      }
      if (answer.length) finished = true;
      // Some redraws omit the leading bullet. A full echoed submission
      // from this composer can anchor a plain reply, never a suggestion.
      plain = !!expected && normalized(latestInput) === normalized(expected);
      collecting = false;
      continue;
    }
    const match = row.match(marker);
    if (cli === "codex" && codexActivity(match?.[1] ?? row)) {
      // Ignore the following diff/command body until another reply marker.
      collecting = plain = false;
      laterWork = true;
      continue;
    }
    if (match) {
      plain = false;
      collecting = !tool.test(match[1]) && !chrome.test(match[1]);
      if (collecting) {
        laterWork = false;
        if (finished || needsIdlePrompt) answer = [];
        needsIdlePrompt = false;
        finished = false;
        echo = latestInput;
        if (answer.length) answer.push("");
        answer.push(match[1]);
      }
      continue;
    }
    if (!row) {
      if (collecting && answer[answer.length - 1]) answer.push("");
      continue;
    }
    if (chrome.test(row) || tool.test(row) || busy.test(row)) { plain = collecting = false; continue; }
    if (plain && /^[\p{L}\p{N}]/u.test(row) && !/^(?:welcome|tip:|openai codex|claude code|antigravity|you are|error:)/i.test(row)) {
      if (finished) answer = [];
      finished = plain = laterWork = false;
      needsIdlePrompt = true;
      collecting = true;
      echo = latestInput;
    }
    if (collecting) answer.push(row);
  }
  if (!answer.length || (needsIdlePrompt && !finished)) return;
  if (expected && echo && !matchesEcho(echo, expected)) return;
  if (!expected && (!echo || /^\d+[.)]\s|^\/(?:login|auth|permissions)\b/i.test(echo))) return;
  const reply: ChatMessage = {
    role: "assistant", text: answer.join("\n").trim().slice(-32768),
    phase: finished && !laterWork && !busy.test(text) ? "final" : "progress",
  };
  return { prompt: echo, reply };
}

function copies(rows: ChatMessage[], text: string) {
  const key = normalized(text);
  return rows.filter(row => row.role === "user" && normalized(row.text) === key).length;
}

/** Composer's transport expires its sent signal. Keep the actual turn in
 * this component only, until the matching public log acknowledges it. */
export function queueTurn(turns: LiveTurn[], request: Sent, rows: ChatMessage[], previousReply?: string): LiveTurn[] {
  const queued = turns.filter(turn => !turn.acknowledged && normalized(turn.request.text) === normalized(request.text));
  return [...turns.slice(-39), { request, previousReply, previousCopies: copies(rows, request.text) + queued.length }];
}

export function reconcileTurns(turns: LiveTurn[], rows: ChatMessage[]) {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const key = normalized(turn.request.text);
    let at = -1;
    let seen = 0;
    for (let n = 0; n < rows.length; n++) {
      if (rows[n].role === "user" && normalized(rows[n].text) === key) { seen++; at = n; }
    }
    if (seen <= turn.previousCopies) continue;
    const answered = rows.slice(at + 1).some(row => row.role === "assistant" || row.role === "user");
    if (answered) return turns.slice(i + 1);
    if (i === 0 && turn.acknowledged) return turns;
    return [{ ...turn, acknowledged: true }, ...turns.slice(i + 1)];
  }
  return turns;
}

export function observeReply(turns: LiveTurn[], rows: ChatMessage[], cli: TerminalType,
  lines: string[], allowTerminal: boolean, at: number, revealLive = false): LiveTurn[] {
  const turn = turns[turns.length - 1];
  const direct = allowTerminal && liveExchange(cli, lines);
  if (direct && (!turn || (turn.reply?.phase === "final" && !matchesEcho(direct.prompt, turn.request.text)))) {
    const last = rows[rows.length - 1];
    const accepted = last?.role === "user" && normalized(last.text) === normalized(direct.prompt);
    if (!accepted && copies(rows, direct.prompt)) return turns;
    const result = queueTurn(turns, { text: direct.prompt, at }, rows);
    const added = result[result.length - 1];
    added.fromScreen = true;
    added.reply = { ...direct.reply, at };
    if (accepted) {
      added.acknowledged = true;
      added.previousCopies--;
    }
    return result;
  }
  if (!turn) return turns;
  const frame = liveExchange(cli, lines, turn.request.text);
  if (!frame || (!frame.prompt && frame.reply.text === turn.previousReply)) return turns;
  const { reply } = frame;
  if (turn.reply?.text === reply.text && turn.reply.phase === reply.phase) return turns;
  const reveal = revealLive && !turn.fromScreen ? revealText(reply.text, turn.reply?.text) : undefined;
  return [...turns.slice(0, -1), { ...turn, reply: { ...reply, at, reveal } }];
}

export function visibleLiveRows(turns: LiveTurn[], structured = false): ChatMessage[] {
  const rows: ChatMessage[] = [];
  for (const turn of turns) {
    const { request } = turn;
    // A terminal replay tells us when we noticed a prompt, not when it was sent.
    if (!turn.acknowledged) rows.push({ role: "user", text: request.text, images: request.images,
      at: turn.fromScreen ? undefined : request.at });
    if (turn.reply && !structured) rows.push(turn.reply);
  }
  return rows;
}
