/**
 * Read a CLI's context percentage from the statusline it already renders.
 *
 * MADE's other route reconstructs this from the session transcript: locate the
 * rollout, find the last token-usage event, divide. That is three chances to
 * disagree with the CLI, and it did — a pane whose session could not be
 * resolved fell back to a `__latest__` read that reports zero tokens used and
 * therefore a confident, wrong "100%".
 *
 * Codex prints the answer at the bottom of its own pane:
 *
 *     gpt-5.6-sol max · Context 32% left · /mnt/c/… · main · Context 68% used · weekly 37% left
 *
 * That line is in the terminal buffer. Reading it cannot drift from what the
 * CLI believes, because it IS what the CLI believes.
 *
 * Deliberately narrow: it answers only "percent of context left". Everything
 * else in the header — model, cost, rate limits, session name — still comes
 * from the transcript, which is the only place those exist.
 */

/** A percentage parsed off a statusline, 0–100. */
export interface StatuslineContext {
  /** Percent of the context window still available. */
  percentLeft: number;
  /** The line it came from, for debugging a bad parse. */
  source: string;
}

/**
 * Both spellings Codex uses, in priority order. "left" is taken directly;
 * "used" is inverted. Anchored to the word so a percentage elsewhere on the
 * line — `weekly 37% left`, a rate limit — cannot be mistaken for context.
 */
const PATTERNS: { re: RegExp; invert: boolean }[] = [
  { re: /context\s+(\d{1,3}(?:\.\d+)?)\s*%\s*left/i, invert: false },
  { re: /context\s+(\d{1,3}(?:\.\d+)?)\s*%\s*used/i, invert: true },
  // Codex also renders the reversed word order in some builds.
  { re: /(\d{1,3}(?:\.\d+)?)\s*%\s*context\s+left/i, invert: false },
];

/** Parse one line. Null when it carries no context reading. */
export function parseStatuslineContext(line: string): StatuslineContext | null {
  for (const { re, invert } of PATTERNS) {
    const m = line.match(re);
    if (!m) continue;
    const n = parseFloat(m[1]);
    if (!isFinite(n) || n < 0 || n > 100) continue;
    return { percentLeft: invert ? 100 - n : n, source: line.trim() };
  }
  return null;
}

/**
 * Scan the last `depth` rendered rows for a context reading, bottom-up.
 *
 * Bottom-up because the statusline is the last thing drawn, and because a
 * TRANSCRIPT can contain the same words — a user asking "why is context 50%
 * used?" would match higher up the screen. A few rows of depth covers a
 * statusline that wrapped or sits above a composer, without reaching into the
 * conversation.
 */
export const STATUSLINE_SCAN_ROWS = 4;

export function findStatuslineContext(
  screenLines: string[],
  depth = STATUSLINE_SCAN_ROWS,
): StatuslineContext | null {
  const start = Math.max(0, screenLines.length - depth);
  for (let i = screenLines.length - 1; i >= start; i--) {
    const hit = parseStatuslineContext(screenLines[i] ?? "");
    if (hit) return hit;
  }
  return null;
}


/** Read the footer from this pane's live screen. The CLI can publish
 * percentages here before a single token event exists on disk. */
export function codexFooter(lines: string[]) {
  let end = lines.length;
  while (end && !lines[end - 1].trim()) end--;
  // In a narrow pane the divider, wrapped status and paging hint can
  // occupy six or more rows after the editable prompt.
  const footer = lines.slice(Math.max(0, end - 10), end).map(line => line.trim());
  let prompt = footer.length - 1;
  while (prompt >= 0 && !/^[›»❯>]/.test(footer[prompt])) prompt--;
  // Ignore prompt text and transcript prose containing percentage examples.
  const status = footer.slice(prompt < 0 ? -1 : prompt + 1)
    .filter(line => line && !/^[─━═-]+$/.test(line) && !/^Earlier messages available\b/i.test(line))
    .join(" ");
  const parts = status.split(/\s+[·•│]\s+/).map(item => item.trim());
  const reading = (name: RegExp) => {
    for (const part of parts) {
      const match = name.exec(part);
      if (!match) continue;
      const n = Number(match[1]);
      if (n >= 0 && n <= 100) return match[2].toLowerCase() === "left" ? 100 - n : n;
    }
    return null;
  };
  const ctx = parts.find(part => /^(?:context\s+\d|[\d.]+%\s+context)/i.test(part));
  const percentLeft = ctx ? parseStatuslineContext(ctx)?.percentLeft : undefined;
  const rateLimitWeekly = reading(/^weekly\s+([\d.]+)%\s+(left|used)\b/i);
  const rateLimitFiveHour = reading(/^5h\s+([\d.]+)%\s+(left|used)\b/i);
  const model = parts.map(part => /^(gpt-[a-z\d.-]+|o\d[a-z\d.-]*)\s*(minimal|low|medium|high|xhigh|max|ultra|persistent)?(?:\s+(fast|standard))?$/i.exec(part)).find(Boolean);
  // A paging hint can justify offering recovery, never a session binding.
  const hasHistory = prompt >= 0 && (
    footer.slice(prompt + 1).some(line => /^Earlier messages available\b.*enter\/esc latest/i.test(line)) ||
    footer.slice(0, prompt).some(line => /^(?:↓\s*)?Back to bottom\s*·\s*esc$/i.test(line))
  );
  return {
    hasHistory, percentLeft, rateLimitWeekly, rateLimitFiveHour,
    fast: model ? model[3]?.toLowerCase() === "fast" : undefined,
    model: model ? { id: model[1], effort: model[2] } : undefined,
  };
}
