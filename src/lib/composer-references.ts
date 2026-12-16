import type { SlashCommand } from "./slash-commands";
import type { TerminalType } from "../types";

export type RefTab = "Commands" | "Skills" | "Files";
export type ReferenceToken = {
  start: number; end: number; trigger: string; query: string; tab: RefTab;
};
export type SkillEntry = { name: string; token: string; scope: string; description: string };
export type RefChoice = {
  kind: "command" | "skill" | "file" | "knowledge";
  label: string;
  detail: string;
  insert: string;
  scope?: string;
  command?: SlashCommand;
};
export interface RefMark { from: number; to: number; token: string; kind: "file" | "skill" }

export function referenceAt(value: string, cursor: number, cli: TerminalType): ReferenceToken | undefined {
  const match = /(?:^|\s)([/@$])([^\s]*)$/.exec(value.slice(0, cursor));
  if (!match) return;
  const [, trigger, query] = match;
  if (trigger === "$" && cli !== "codex") return;
  if (trigger !== "@" && !/^[\w.:-]*$/.test(query)) return;
  if (trigger === "@" && /[@<>"|]/.test(query)) return;
  return { start: cursor - query.length - 1, end: cursor, trigger, query,
    tab: trigger === "@" ? "Files" : trigger === "$" ? "Skills" : "Commands" };
}

// Real plain-text references are passed to the CLI. A leading ./ keeps a
// file named memory.md from expanding the user's @memory document.
export function fileToken(path: string) {
  return /\s/.test(path) ? '@"./' + path + '"' : "@./" + path;
}

export function referenceChoices(token: ReferenceToken, commands: SlashCommand[], skills: SkillEntry[],
  files: string[], knowledge: { ref: string; description: string }[]) {
  const query = token.query.toLowerCase().replace(/^\.\//, "");
  const rows: RefChoice[] = [];
  if (token.tab === "Files") {
    const memory: RefChoice[] = token.trigger === "@" ? knowledge.map(note => ({
      kind:"knowledge", label:note.ref, detail:note.description, insert:note.ref, scope:"Memory",
    })) : [];
    const match = (file: string) => file.toLowerCase().includes(query);
    const basename = (file: string) => file.slice(file.lastIndexOf("/") + 1);
    const best: string[] = [], rest: string[] = [];
    for (const file of files) {
      if (!match(file)) continue;
      const bucket = basename(file).toLowerCase().startsWith(query) ? best : rest;
      if (bucket.length < 60) bucket.push(file);
      if (best.length >= 60) break;
    }
    for (const file of [...best, ...rest].slice(0,60))
      rows.push({kind:"file", label:basename(file), detail:file, insert:fileToken(file)});
    rows.splice(query ? 0 : 6, 0, ...memory);
    return rows;
  }
  if (token.tab === "Commands") {
    for (const cmd of commands) {
      if (skills.some(skill => skill.token === "/" + cmd.name)) continue;
      const name = cmd.label || cmd.name;
      if (!name.toLowerCase().startsWith(query)) continue;
      rows.push({kind:"command", label:"/" + name, detail:cmd.description, insert:"/" + cmd.name, command:cmd});
    }
  }
  for (const skill of skills) {
    if (!skill.name.toLowerCase().includes(query) && !skill.token.slice(1).toLowerCase().includes(query) &&
        !(token.tab === "Skills" && skill.description.toLowerCase().includes(query))) continue;
    rows.push({kind:"skill", label:skill.token, detail:skill.description || "Skill", scope:skill.scope, insert:skill.token});
  }
  // An exact token must win over longer matches regardless of catalog order.
  const exact = rows.findIndex(item => item.label.slice(1).toLowerCase() === query);
  if (exact > 0) rows.unshift(...rows.splice(exact, 1));
  return rows.slice(0,80);
}

export function insertReference(value: string, range: ReferenceToken, choice: RefChoice) {
  const right = value.slice(range.end);
  const text = value.slice(0, range.start) + choice.insert + (/^\s/.test(right) ? "" : " ") + right;
  const end = range.start + choice.insert.length;
  return { text, caret: end + Number(text[end] === " "),
    mark: choice.kind === "skill" || choice.kind === "file"
      ? { from: range.start, to: end, token: choice.insert, kind: choice.kind } : undefined };
}

// Track explicit picks through an edit. Typed lookalikes stay ordinary text.
// Editing through a reference removes its decoration without rewriting text.
export function moveMarks(before: string, after: string, marks: RefMark[]): RefMark[] {
  if (before === after || !marks.length) return marks;
  let left = 0, right = 0;
  while (left < Math.min(before.length, after.length) && before[left] === after[left]) left++;
  while (right < Math.min(before.length,after.length)-left &&
    before[before.length-1-right] === after[after.length-1-right]) right++;
  const delta = after.length - before.length;
  return marks.flatMap(mark => {
    if (mark.to <= left) return [mark];
    if (mark.from >= before.length - right) return [{ ...mark, from:mark.from+delta, to:mark.to+delta }];
    return [];
  });
}
