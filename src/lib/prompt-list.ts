import type { ChatMessage } from "./composer-turns";

/** A horizontal rule inside a Markdown code sample belongs to the prompt. */
export function splitPrompts(source: string): string[] {
  const prompts: string[] = [];
  let lines: string[] = [];
  let fence = "";
  function flush() {
    const text = lines.join("\n").trim();
    if (text) prompts.push(text);
    lines = [];
  }
  for (const line of source.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    const trimmed = line.trim();
    if (!fence && trimmed === "---") {
      flush();
      continue;
    }
    if (fence) {
      if (trimmed.startsWith(fence) && /^(`+|~+)$/.test(trimmed)) fence = "";
    } else {
      fence = trimmed.match(/^(`{3,}|~{3,})/)?.[0] ?? "";
    }
    lines.push(line);
  }
  flush();
  return prompts;
}

export const MAX_LIST_BYTES = 64 * 1024;

export function listError(source: string) {
  // Never let imported file bytes end a bracketed paste or inject terminal keys.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(source))
    return "Remove terminal control characters or use a UTF-8 Markdown file.";
  if (new TextEncoder().encode(source).length > MAX_LIST_BYTES)
    return "Split this list into smaller runs of up to 64 KB.";
  return "";
}

type Outcome = "DONE" | "BLOCKED";
export type ListRun = {
  id: string;
  prompts: string[];
  outcomes: Record<number, Outcome>;
  report: string;
};

export function assignment({ id, prompts }: ListRun): string {
  return `MADE prompt list ${id} · ${prompts.length} items
Work autonomously through the numbered prompts below in order in this workspace. Keep going in this turn until every item is accounted for and the final review is complete. Do not stop at a plan or wait for routine decisions.

For each item, inspect the relevant code, implement it fully, and run focused checks between items when useful. Fix regressions you introduce and retest. Limit edits and tests to affected files, features and their relevant dependencies. Preserve unrelated work.
For routine decisions choose and implement your recommended option. Respect existing permissions and project rules. Never bypass approvals. If an item remains blocked after reasonable attempts, record why and what would unblock it, mark dependent items blocked, and continue all independent work.
After each item emit one public progress line exactly as "MADE-${id} N DONE" or "MADE-${id} N BLOCKED" (replace N with the item number). Continue immediately.

At the end run the complete test suite for all affected files and features only. Fix relevant failures and rerun. Report actual commands and outcomes, including failures and tests you could not run. Never claim unverified success.
Start your final answer with "MADE-${id} REPORT" on its own line. For each prompt in order, repeat its exact progress line on its own with the final status. Follow with the feature name, result or blocker, and a short step-by-step manual test with expected results. Highlight each decision, the recommended choice you made and why, other viable options, and how to change it later. End with the scoped suite results.

${prompts.map((text, i) => `## Prompt ${i + 1}\n${text}`).join("\n\n---\n\n")}`;
}

/** Only assistant acknowledgements count. Neither the echoed assignment, a
 * command output, nor elapsed idle time can advance a list or submit keys. */
export function observeList(run: ListRun, messages: readonly ChatMessage[]): ListRun {
  const prefix = "MADE-" + run.id + " ";
  const outcomes = { ...run.outcomes };
  let report = run.report;
  for (const message of messages) {
    if (message.role !== "assistant" || !message.text.includes(prefix)) continue;
    const lines = message.text.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      const clean = line.trim().replace(/^[#*\x60 ]+|[*\x60]+$/g, "");
      if (!clean.startsWith(prefix)) continue;
      const value = clean.slice(prefix.length);
      if (value === "REPORT") {
        const body = lines.slice(i + 1).join("\n").trim();
        if (body) report = body.split(prefix).join("Prompt ");
      }
      const match = /^(\d+) (DONE|BLOCKED)$/.exec(value);
      if (match && +match[1] > 0 && +match[1] <= run.prompts.length)
        outcomes[+match[1]] = match[2] as Outcome;
    }
  }
  return report === run.report && Object.entries(outcomes).every(([i, status]) => run.outcomes[+i] === status)
    ? run : { ...run, outcomes, report };
}
