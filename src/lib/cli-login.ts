import type { AiCli } from "./cli-catalog";
import type { TerminalType } from "../types";

// An accompanying menu or a provider-specific challenge is required.
// A generic "press Enter" can be an unrelated project approval.
export function loginPrompt(cli: TerminalType, lines: string[], inProgress = false): boolean {
  const rows = lines.map(l => l.trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, "")).filter(Boolean).slice(-20);
  if (!rows.length) return false;
  const text = rows.join("\n");
  if (/(?:trust this (?:folder|project|workspace|directory)|allow (?:this|once|always)|approve (?:this|changes)|requires? (?:your )?(?:approval|permission)|do you (?:trust|allow)|run this command|\[y\/n\])/i.test(text)) return false;
  const needsLogin = cli === "claude" && /^(?:[●·!⚠⎿]\s*)?not logged in[^\n]*\/login\b/im.test(text);
  const choice = cli === "codex" ? /^(?:sign in with (?:ChatGPT|(?:a )?device code)|(?:use|provide) your own API key)\b/i
    : cli === "claude" ? /^(?:Claude account with subscription|Anthropic Console account|3rd.party platform)\b/i
    : cli === "agy" ? /^(?:(?:continue|sign in|log in) with Google|use enterprise SSO)\b/i : null;
  if (!choice) return false;
  const selected = /^[❯›>▶]\s*(?:\d+[.)]\s*)?/u;
  // Do not mistake login instructions in an answer for a new prompt.
  if (rows.slice(-5).some(row => selected.test(row) && !choice.test(row.replace(selected, "")) &&
      !/^[❯›>▶]\s*\d+[.)]\s/.test(row) && !(needsLogin && /^[❯›>▶]\s*$/.test(row)))) return false;
  if (needsLogin) return true;
  if (rows.some(row => selected.test(row) && choice.test(row.replace(selected, ""))) &&
      (/select (?:a )?login method|welcome to (?:the |OpenAI )?(?:Codex|Antigravity|Claude Code)|choose how to sign in/i.test(text)
        || rows.filter(row => choice.test(row.replace(selected, "").replace(/^\d+[.)]\s*/, ""))).length >= 2)) return true;
  if (cli === "claude" && /welcome to claude code/i.test(text) &&
      /choose (?:the )?(?:text style|theme)|select (?:a )?login method/i.test(text)) return true;
  if (cli === "agy" && /^press enter to (?:sign|log) in\b/im.test(text)) return true;
  if (inProgress && codeChallenge(text)) return true;
  return !!providerUrl(cli, rows) &&
    /waiting for (?:authentication|authorization|login|sign.?in)|browser (?:didn.t|doesn.t|did not) open|paste (?:the |your )?(?:authorization |authentication )?code|open (?:this|the following) (?:link|url)|enter (?:the |your )?(?:one.time|device|authorization) code/i.test(text);
}

export function codeChallenge(text: string) {
  return /^\s*(?:[>❯›]\s*)?(?:paste|enter) (?:the |your )?(?:(?:authorization|authentication|verification|one.time|login) code|code here if prompted)\b/im.test(text);
}

const domains: Partial<Record<TerminalType, readonly string[]>> = {
  codex: ["auth.openai.com", "chatgpt.com", "platform.openai.com"],
  claude: ["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com", "accounts.anthropic.com"],
  agy: ["accounts.google.com", "antigravity.google", "antigravity.google.com"],
};

/** Only make an explicit button for HTTPS pages on the CLI's own hosts.
 * Never open a link automatically or put it in the persisted store. */
export function providerUrl(cli: TerminalType, lines: string[]): string | undefined {
  // A rendered pane may split an OAuth query mid-parameter. Keep
  // continuation rows only when they have URL syntax.
  const text = lines.join("\n").replace(/(https:\/\/[^\s]+\?[^\s]*(?:\n[ \t]*(?![A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b)[a-zA-Z\d._~%&=+/?-]+(?=\n|$))+)/g,
    item => item.replace(/\n[ \t]*/g, ""));
  for (const match of text.matchAll(/https:\/\/[^\s"'<>│]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[.,)]$/, ""));
      if (url.protocol !== "https:" || url.username || url.password || url.port) continue;
      if (domains[cli]?.includes(url.hostname)) return url.href;
    } catch { /* A partial redraw may contain an incomplete URL. */ }
  }
}

export function loginArgs(cli: AiCli, remote: boolean) {
  switch (cli) {
    case "claude": return ["auth", "login"];
    case "codex": return remote ? ["login", "--device-auth"] : ["login"];
    case "agy": return remote ? ["login", "--no-browser"] : ["login"];
  }
}

/** A shortcut is safe only when the TUI visibly selects the browser
 * method. A different highlighted entry must use the manual controls. */
export function browserChoice(cli: AiCli, lines: string[]): string | undefined {
  const selected = lines.map(l => l.trim()).find(l => /^[>›❯▶]\s*(?:\d+[.)]\s*)?/.test(l));
  if (cli === "agy" && lines.some(l => /^press enter to (?:sign|log) in\b/i.test(l.trim()))) return "Google";
  if (!selected) return;
  const option = selected.replace(/^[>›❯▶]\s*(?:\d+[.)]\s*)?/, "");
  if (cli === "agy" && /^(?:continue|sign in|log in) with Google\b/i.test(option)) return "Google";
  if (cli === "codex" && /^sign in with ChatGPT\b/i.test(option)) return "ChatGPT";
  if (cli === "claude" && /^Claude account with subscription\b/i.test(option)) return "Claude";
}
