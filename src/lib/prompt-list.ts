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
