// The nonbreaking padding keeps the textarea's caret, line breaks and
// selection aligned with the pill. Ordinary typed "[Image #1]" is just text.
const marker = /\[\u00a0\u00a0Image\u00a0#\d+\u00a0\u00a0\]/g;
export const imageMarker = (slot: number) => '[\u00a0\u00a0Image\u00a0#' + slot + '\u00a0\u00a0]';

export interface DraftFile { winPath: string; marker?: string }

export function visibleFiles<T extends DraftFile>(files: T[], text: string) {
  return files.filter(file => !file.marker || text.includes(file.marker));
}

// Resolve every marker against the original draft once. Numbering on screen
// can change when a thumbnail is removed, but a marker never changes files.
export function replaceMarkers(text: string, files: DraftFile[], replacement: (index: number) => string) {
  return text.replace(marker, token => {
    const index = files.findIndex(file => file.marker === token);
    return index < 0 ? "" : replacement(index);
  });
}

export function labeledDraft(text: string, files: DraftFile[]) {
  return replaceMarkers(text, files, index => "[Image #" + (index + 1) + "]");
}

export function restoreMarkers(text: string, files: DraftFile[]) {
  return text.replace(/\[Image #(\d+)\]/g, (label, n) => files[Number(n) - 1]?.marker ?? label);
}

export function markerRanges(text: string) {
  return Array.from(text.matchAll(marker), match => ({
    from: match.index!, to: match.index! + match[0].length, token: match[0],
  }));
}

// Mouse selections, arrow keys and range replacements cannot split a pill.
export function snapSelection(text: string, start: number, end: number, direction = 0,
  references: readonly { from: number; to: number }[] = []) {
  for (const { from, to } of [...markerRanges(text), ...references]) {
    if (start === end && start > from && start < to) {
      const pos = direction ? (direction < 0 ? from : to) : (start - from < to - start ? from : to);
      return { start: pos, end: pos };
    }
    if (start > from && start < to) start = from;
    if (end > from && end < to) end = to;
  }
  return { start, end };
}

function insertAtCaret(text: string, start: number, end: number, items: string[]) {
  const left = text.slice(0, start);
  const right = text.slice(end);
  const before = left + (/\S$/.test(left) ? " " : "") + items.join(" ");
  const suffix = /^\s/.test(right) ? right : " " + right;
  return { text: before + suffix, caret: suffix.startsWith(" ") ? before.length + 1 : before.length };
}

export function removeMarker(text: string, token: string, caret: number, at = text.indexOf(token)) {
  if (at === -1) return { text, caret };
  const end = at + token.length;
  const to = text[end] === " " ? end + 1 : end;
  const from = to === end && text[at - 1] === " " ? at - 1 : at;
  return { text: text.slice(0, from) + text.slice(to), caret: Math.min(from, caret) + Math.max(0, caret - to) };
}

export function attachAtCaret<T extends DraftFile & { id: string }>(
  text: string, start: number, end: number, existing: T[], items: (T | string)[], nextSlot: number,
) {
  const range = snapSelection(text, start, end);
  const files = visibleFiles(existing, text.slice(0, range.start) + text.slice(range.end));
  const tokens: string[] = [];
  for (const item of items) {
    if (typeof item === "string") { tokens.push(item); continue; }
    if (files.some(file => file.id === item.id || file.winPath === item.winPath)) continue;
    const token = imageMarker(nextSlot++);
    files.push({ ...item, marker: token });
    tokens.push(token);
  }
  if (!tokens.length) return;
  return { ...insertAtCaret(text, range.start, range.end, tokens), files, nextSlot, first: tokens[0] };
}
