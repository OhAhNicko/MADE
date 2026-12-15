import type { ChatMessage } from "./composer-turns";
import { editorText } from "./composer-control.ts";
import type { Screen } from "../hooks/useComposerScreen";

// A CLI status row can survive after "esc to cancel" disappears. Only
// consider the live terminal footer, never the wording of a model reply.
export function agyEditorState(screen: Screen, background: boolean) {
  if (background) return "working";
  if (!screen.bottom) return "unknown";
  const tail = screen.lines.map(line => line.trim()).filter(Boolean).slice(-14);
  if (tail.some(line => /\besc to cancel\b/i.test(line) ||
      /^[●◦○]\s+\[\d\d:\d\d:\d\d\].+\brunning$/i.test(line))) return "working";
  return editorText("agy", screen) === undefined ? "unknown" : "idle";
}

function possibleAnswer(row: ChatMessage) {
  // Structured AGY records are provisional. A terminal-only preview may
  // already say final because it has seen another prompt chevron.
  return row.role === "assistant" && (row.phase === "candidate" || row.phase === "final");
}

export function agyTail(rows: readonly ChatMessage[]) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "event" && row.text !== "Context cleared") continue;
    return possibleAnswer(row) ? row : undefined;
  }
}

/** Only the last reply before the next user prompt can close a historical
 * turn. Any later tool, image or progress step rules out an earlier report.
 * For the active turn the terminal must also have returned to its editor. */
export function agyDisplayRows(rows: ChatMessage[], settled?: ChatMessage) {
  const result = rows.slice();
  let historical = false;
  let last = true;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role === "user" || (row.role === "event" && row.text === "Context cleared")) {
      historical = true;
      last = true;
      continue;
    }
    if (row.role === "event") continue;
    if (possibleAnswer(row)) {
      const phase = last && (historical || row === settled) ? "final" : "progress";
      if (phase !== row.phase) result[i] = { ...row, phase };
    }
    last = false;
  }
  return result;
}
