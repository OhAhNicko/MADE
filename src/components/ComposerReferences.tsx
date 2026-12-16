import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LuArrowUpRight, LuBookOpen, LuFile, LuPuzzle, LuRefreshCw, LuTerminal } from "react-icons/lu";
import { useAppStore } from "../store";
import { cliTarget } from "../lib/cli-availability";
import { toWslPath } from "../lib/terminal-config";
import { extractRefs } from "../lib/knowledge/refs";
import { referenceAt, referenceChoices, type ReferenceToken, type SkillEntry, type RefChoice, type RefTab } from "../lib/composer-references";
import type { TerminalType, TerminalBackend } from "../types";
import type { SlashCommand } from "../lib/slash-commands";
import "./composer-references.css";

type Catalog = { entries: unknown[]; truncated: boolean };
const catalogs = new Map<string, { at: number; work: Promise<Catalog> }>();
function discover(scope: string, category: string, args: object, refresh: boolean) {
  const id = scope + category;
  const found = catalogs.get(id);
  if (!refresh && found && Date.now() - found.at < 60000) return found.work;
  const work = invoke<Catalog>("composer_tools", { ...args, inventory: category });
  catalogs.set(id, { at: Date.now(), work });
  if (catalogs.size > 24) catalogs.delete(catalogs.keys().next().value!);
  work.catch(() => { if (catalogs.get(id)?.work === work) catalogs.delete(id); });
  return work;
}

const tabs: RefTab[] = ["Commands", "Skills", "Files"];
const icons = { command: LuTerminal, skill: LuPuzzle, file: LuFile, knowledge: LuBookOpen };

type Props = {
  enabled: boolean; visible: boolean; cli: TerminalType; backend: TerminalBackend; serverId?: string;
  workingDir: string; value: string; commands: SlashCommand[];
  notes: {ref:string;description:string}[];
  apply: (choice: RefChoice, range: ReferenceToken, open: boolean) => void;
  controls: (name: string) => void;
};

export function useReferences({ enabled, visible, cli, backend, serverId, workingDir, value, commands, notes, apply, controls }: Props) {
  const server = useAppStore(s => serverId ? s.servers.find(item => item.id === serverId) : undefined);
  const target = cliTarget(serverId ? "ssh" : backend, server);
  const projectPath = target.backend === "wsl" ? toWslPath(workingDir) : workingDir;
  const scope = JSON.stringify([cli, target.backend, target.distro, serverId, target.host, target.username, projectPath]);
  const [range, setRange] = useState<ReferenceToken>();
  const [cursor, setCursor] = useState(0);
  const [skills, setSkills] = useState<{ scope: string; entries: SkillEntry[] }>();
  const [files, setFiles] = useState<{ scope: string; entries: string[] }>();
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [version, setVersion] = useState(0);
  const [confirm, setConfirm] = useState("");
  const lastRefresh = useRef(0);
  const popup = useRef<HTMLDivElement>(null);
  const token = enabled && visible && range && value.slice(range.start,range.end) === range.trigger + range.query ? range : undefined;
  const category = token?.tab === "Files" ? "files" : "skills";
  const skillRows = skills?.scope === scope ? skills.entries : [];
  const fileRows = files?.scope === scope ? files.entries : [];
  const choices = useMemo(() => token ? referenceChoices(token, commands, skillRows, fileRows, notes) : [],
    [token, commands, skillRows, fileRows, notes]);
  const selected = Math.min(cursor, Math.max(0, choices.length - 1));
  const open = !!token;
  function close() { setRange(undefined); setCursor(0); setConfirm(""); }
  useEffect(() => { close(); }, [scope, enabled, visible]);
  useEffect(() => {
    if (!enabled || !visible || !projectPath) return;
    let stale = false;
    const refresh = version !== lastRefresh.current;
    lastRefresh.current = version;
    setLoading(true);
    setNotice("");
    void discover(scope, category, { cli, projectPath, target }, refresh).then(result => {
      if (stale) return;
      if (category === "skills") setSkills({ scope, entries: result.entries as SkillEntry[] });
      else setFiles({ scope, entries: result.entries as string[] });
      if (result.truncated) setNotice("Showing a partial catalog.");
    }).catch(() => {
      if (!stale) setNotice("Couldn’t load " + category + " from this host. Try Refresh.");
    }).finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [scope, category, enabled, visible, version, open]);
  useEffect(() => {
    popup.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"});
  }, [selected, token, choices.length]);
  function update(text: string, pos: number, tab?: RefTab) {
    const next = enabled ? referenceAt(text, pos, cli) : undefined;
    if (next) {
      if (tab) next.tab = tab;
      else if (range && next.start === range.start && next.trigger === range.trigger) next.tab = range.tab;
    }
    setRange(next); setCursor(0); setConfirm("");
  }
  function change(tab: RefTab) {
    if (token) setRange({ ...token, tab });
    setCursor(0); setConfirm("");
    if (popup.current) popup.current.scrollTop = 0;
  }
  function choose(choice: RefChoice, open: boolean) {
    if (!token) return;
    close();
    apply(choice, token, open);
  }
  function keyDown(event: React.KeyboardEvent) {
    if (!token || event.nativeEvent.isComposing) return false;
    const field = event.currentTarget as HTMLTextAreaElement;
    if (field.selectionStart !== token.end || field.selectionEnd !== token.end) { close(); return false; }
    const key = event.key;
    if (key === "Escape" && confirm) setConfirm("");
    else if (key === "Escape") close();
    else if (confirm && (key === "Enter" || key === "Tab")) {
      event.preventDefault();
      return true;
    }
    else if (event.altKey && (key === "ArrowRight" || key === "ArrowLeft"))
      change(tabs[(tabs.indexOf(token.tab) + (key === "ArrowRight" ? 1 : 2)) % 3]);
    else if (event.ctrlKey || event.shiftKey || event.metaKey || event.altKey) return false;
    else if (key === "ArrowDown" || key === "ArrowUp") {
      if (choices.length) setCursor((selected + (key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
    } else if (key === "Enter" || key === "Tab") {
      // A fully typed memory reference sends as written, even if a file
      // happens to start with the same word.
      if (key === "Enter" && token.trigger === "@" && extractRefs("@" + token.query).length) {
        close();
        return false;
      }
      const row = choices[selected];
      if (!row) {
        if (!loading || token.tab === "Commands") { close(); return false; }
      } else {
        const literal = token.trigger + token.query;
        if (key === "Enter" && value.trim() === literal && (row.kind === "command" || row.kind === "knowledge") &&
            row.insert.toLowerCase() === literal.toLowerCase()) {
          close();
          return false;
        }
        choose(row, key === "Enter");
      }
    } else {
      if (["Home","End","ArrowLeft","ArrowRight"].includes(key)) close();
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  const action = token?.tab === "Skills" ? (cli === "codex" ? "plugins" : "plugin")
    : token?.tab === "Files" && cli !== "codex" ? "add-dir" : "";
  const ui = token && <div className="mc-references" data-mc-popup data-ctx-surface="composer-chat" data-ctx-label={value}
    onMouseDown={e => e.preventDefault()}>
    <header>
      {tabs.map(tab => <button key={tab} type="button" aria-pressed={tab === token.tab} onClick={() => change(tab)}>{tab}</button>)}
      <button type="button" disabled={loading} aria-label="Refresh reference list" onClick={() => setVersion(n => n+1)}><LuRefreshCw/></button>
    </header>
    {confirm ? <section>
      <strong>{confirm === "add-dir" ? "Review folder access" : confirm === "presets" ? "Manage Codex presets" : "Manage extensions"}</strong>
      <p>{confirm === "add-dir" ? "Choose a directory and review its access scope in the current CLI." :
        confirm === "presets" ? "Choose or save a preset in this Codex session." :
        "Review the source and scope in the CLI before installing, updating or removing an extension."}</p>
      <button type="button" onClick={() => setConfirm("")}>Cancel</button>
      <button type="button" onClick={() => { close(); controls(confirm); }}>Open in Terminal<LuArrowUpRight/></button>
    </section> : <>
      <div role="listbox" aria-label={token.tab} ref={popup}>
        {choices.map((row, i) => {
          const Icon = icons[row.kind];
          return <button type="button" key={row.kind + row.insert} role="option" aria-selected={i === selected}
            data-tooltip={row.detail} onMouseMove={() => setCursor(i)} onClick={() => choose(row,true)}>
            <Icon/><span><strong>{row.label}</strong><small>{row.detail}</small></span>{row.scope && <small>{row.scope}</small>}
          </button>;
        })}
        {!choices.length && <p>{loading ? "Loading " + category + "…" : "No matching entries."}</p>}
      </div>
      <footer>{notice || "Type to filter · Tab to insert"}
        {action && <button type="button" onClick={() => setConfirm(action)}>{action === "add-dir" ? "Folder access" : "Extensions"}<LuArrowUpRight/></button>}
      </footer>
    </>}
  </div>;
  return { update, close, keyDown, ui, open, skillRows, review: setConfirm };
}
