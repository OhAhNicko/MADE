/** Choose one convention for the whole list, even if the first explicit
 * divider comes after several paragraphs. Ignore both inside code fences. */
export function parsePromptList(source: string) {
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  const dividers: number[] = [];
  const blanks: number[] = [];
  let fence = "";
  for (const [i, line] of lines.entries()) {
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && /^(`+|~+)$/.test(trimmed)) fence = "";
    } else if (trimmed === "-" || trimmed === "---" || trimmed === "—") {
      dividers.push(i);
    } else if (!trimmed) {
      blanks.push(i);
    } else {
      fence = trimmed.match(/^(`{3,}|~{3,})/)?.[0] ?? "";
    }
  }
  const explicit = dividers.length > 0;
  const prompts: string[] = [];
  let start = 0;
  for (const end of [...(explicit ? dividers : blanks), lines.length]) {
    const text = lines.slice(start, end).join("\n").trim();
    if (text) prompts.push(text);
    start = end + 1;
  }
  return { prompts, explicit };
}

export function splitPrompts(source: string): string[] {
  return parsePromptList(source).prompts;
}

/** Appending a divider must not silently collapse existing blank-line prompts. */
export function appendPrompts(draft: string, addition = "") {
  if (!draft.trim()) return addition;
  function withDividers(source: string) {
    const { prompts, explicit } = parsePromptList(source);
    return explicit || prompts.length < 2 ? source : prompts.join("\n---\n");
  }
  return withDividers(draft).trimEnd() + "\n---\n" + withDividers(addition);
}

export function editablePrompts(prompts: string[]) {
  const source = prompts.join("\n---\n");
  // A single saved prompt may contain blank lines that need protecting.
  return prompts.length === 1 && splitPrompts(source).length > 1 ? "---\n" + source : source;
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
