import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { LuArrowDown, LuArrowUp, LuCheck, LuChevronRight, LuFileDiff, LuPencil, LuRefreshCw, LuSearch, LuTerminal, LuX } from "react-icons/lu";
import { type ChatCommand, commandOutput, menuKeys } from "../lib/composer-commands";
import type { Screen } from "../hooks/useComposerScreen";
import type { SlashCommand } from "../lib/slash-commands";
import type { QueueWriter } from "../lib/queue-transport";
import type { GitFileStatus, TerminalType } from "../types";
import { gitDiff, gitIsRepo, gitStatus } from "../lib/git-invoke";
import { resolveComposerLink, type ComposerLinkTarget } from "../lib/composer-links";
import { openComposerLink } from "../lib/open-composer-link";
import "./composer-commands.css";

interface Props {
  command: ChatCommand & { before?: string[] };
  cli: TerminalType;
  directory: string;
  links: ComposerLinkTarget;
  commands: SlashCommand[];
  fields: [string, string][];
  currentTitle: string;
  screen: Screen;
  read: () => Promise<Screen>;
  write: QueueWriter;
  current: () => boolean;
  onClose: () => void;
  onSelect: (text: string, send: boolean) => void;
  onTerminal: () => void;
}

function DiffBrowser({ directory, links }: Pick<Props, "directory" | "links">) {
  const [files, setFiles] = useState<GitFileStatus[]>([]);
  const [message, setMessage] = useState("Reading changes…");
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  const [path, setPath] = useState("");
  const [patch, setPatch] = useState("");
  const [loading, setLoading] = useState(true);
  const server = links.serverId;
  useEffect(() => {
    let stale = false;
    setMessage("Reading changes…");
    void (async () => {
      if (links.backend === "ssh" && !server) throw new Error("The SSH server is unavailable.");
      if (!await gitIsRepo(directory, server)) throw new Error("This folder is outside a Git repository.");
      const list = await gitStatus(directory, server);
      if (stale) return;
      setFiles(list);
      setMessage(list.length ? "" : "No pending changes.");
    })().catch(error => { if (!stale) { setFiles([]); setMessage(String(error)); } });
    return () => { stale = true; };
  }, [directory, server, links.backend, refresh]);
  const shown = files.filter(file => file.path.toLowerCase().includes(filter.toLowerCase()));
  const selected = shown.find(file => file.path === path) ?? shown[0];
  const link = selected && resolveComposerLink(selected.path, links);
  useEffect(() => {
    if (!selected) return;
    let stale = false;
    setLoading(true);
    setPatch("");
    void gitDiff(directory, selected.path, null, server)
      .then(diff => { if (!stale) setPatch(diff); })
      .catch(error => { if (!stale) setPatch(String(error)); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [directory, selected, server]);

  return <>
    <div className="mc-command-search"><LuSearch size={14}/>
      <input aria-label="Filter changed files" placeholder="Filter changed files" value={filter}
        onChange={event => setFilter(event.target.value)}/>
      <button aria-label="Refresh changes" onClick={() => setRefresh(n => n + 1)}><LuRefreshCw/></button>
    </div>
    {message || !selected ? <p>{message || "No matching files."}</p> :
      <div className="mc-patch">
        <nav aria-label="Changed files">{shown.map(file =>
          <button key={file.path} aria-pressed={file === selected} title={file.path} onClick={() => setPath(file.path)}>
            <small>{file.status === "??" ? "New" : file.status}</small><span>{file.path}</span>
          </button>)}</nav>
        <section>
          <header><strong title={selected.path}>{selected.path}</strong>
            {link?.kind === "file" && !selected.status.includes("D") &&
              <button onClick={() => openComposerLink(link)}>Open file</button>}
          </header>
          {loading ? <p>Loading diff…</p> : !patch ? <p>{selected.status === "??"
            ? "Untracked file. Open it to review its contents." : "No text diff available."}</p> :
            <pre key={selected.path} tabIndex={0} aria-label="File changes">{patch.split("\n").map((line, i) =>
              <span key={i} className={line.startsWith("+") ? "add" : line.startsWith("-") ? "remove"
                : line.startsWith("@@") || line.startsWith("diff --git") ? "hunk" : ""}>{line}{"\n"}</span>)}</pre>}
        </section>
      </div>}
  </>;
}

function LiveCommand({ command, cli, screen, read, write, current, onTerminal }: Props) {
  const before = command.before ?? [];
  const output = commandOutput(before, screen.lines);
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setDelayed(true), 2500);
    return () => clearTimeout(timer);
  }, []);
  const keys = output && menuKeys(cli, screen);
  const sending = useRef(false);
  async function send(key: "ArrowUp" | "ArrowDown" | "Enter" | "Escape") {
    if (!keys || sending.current || !current()) return;
    sending.current = true;
    try {
      const fresh = await read();
      if (!current() || !menuKeys(cli, fresh) || fresh.lines.join("\n") !== screen.lines.join("\n")) return;
      await write(keys[key]);
    } catch { /* The process was replaced. Never retry a selection. */ }
    finally { sending.current = false; }
  }
  return <section className="mc-command-live" onKeyDown={event => {
    if (!keys || !Object.prototype.hasOwnProperty.call(keys, event.key) || event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    event.stopPropagation();
    void send(event.key as keyof typeof keys);
  }}>
    <pre tabIndex={0} aria-label="Command output">{output || (delayed ? "No new output from the CLI." : "Waiting for the CLI…")}</pre>
    <footer>
      {keys && <>
        <button aria-label="Previous option" onClick={() => void send("ArrowUp")}><LuArrowUp/></button>
        <button aria-label="Next option" onClick={() => void send("ArrowDown")}><LuArrowDown/></button>
        <button onClick={() => void send("Enter")}>Select</button>
        <button onClick={() => void send("Escape")}>Back</button>
      </>}
      <button onClick={onTerminal}><LuTerminal/>Terminal</button>
    </footer>
  </section>;
}

export function CommandDialog({ panel, title, icon, kind, onClose, children }: {
  panel: RefObject<HTMLDivElement | null>; title: string; icon: ReactNode; kind: string; onClose: () => void; children: ReactNode;
}) {
  useEffect(() => {
    const input = panel.current?.querySelector("input");
    const focus = input ?? panel.current?.querySelector("pre") ?? panel.current;
    focus?.focus({ preventScroll: true });
    input?.select();
  }, []);
  return <div className="mc-command-shade" data-ctx-surface="composer-chat" data-ctx-label={title}
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="mc-command-panel" data-kind={kind} data-mc-popup ref={panel} tabIndex={-1}
      role="dialog" aria-label={title} onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
        if (event.key === "Tab") {
          const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:enabled,input,select,[tabindex='0']"));
          const i = nodes.indexOf(document.activeElement as HTMLElement);
          if (i < 0 || (event.shiftKey ? i === 0 : i === nodes.length - 1)) {
            event.preventDefault();
            nodes[event.shiftKey ? nodes.length - 1 : 0]?.focus();
          }
        }
      }}>
      <header>{icon}<strong>{title}</strong><button aria-label="Close" onClick={onClose}><LuX/></button></header>
      {children}
    </div>
  </div>;
}

export default function ComposerCommandPanel(props: Props) {
  const { command, fields, commands, onClose, onSelect } = props;
  const panel = useRef<HTMLDivElement>(null);
  const rename = command.action === "rename";
  const [text, setText] = useState(rename ? props.currentTitle : "");
  const [cursor, setCursor] = useState(0);
  const filtered = commands.filter(item => ("/" + item.name + " " + item.description).toLowerCase().includes(text.trim().toLowerCase()));
  const title = rename ? "Rename session" : command.action === "diff" ? "Working tree changes"
    : command.action === "help" ? "Commands" : command.action === "status" ? "Session details" : "/" + command.name;
  const Icon = rename ? LuPencil : command.action === "diff" ? LuFileDiff : LuTerminal;
  useEffect(() => { panel.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: "nearest" }); }, [cursor]);
  return <CommandDialog panel={panel} title={title} icon={<Icon/>} kind={command.action} onClose={onClose}>
      {rename && <form onSubmit={event => { event.preventDefault(); if (text.trim()) onSelect("/rename " + text.trim(), true); }}>
        <input aria-label="Session name" value={text} placeholder="Session name" onChange={event => setText(event.target.value)}/>
        <footer><button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!text.trim()}><LuCheck/>Rename</button></footer>
      </form>}
      {command.action === "diff" && <DiffBrowser {...props}/>}
      {command.action === "status" && <dl>{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>}
      {command.action === "help" && <>
        <div className="mc-command-search"><LuSearch/>
          <input aria-label="Search commands" placeholder="Search commands…" value={text}
            onChange={event => { setText(event.target.value); setCursor(0); }}
            onKeyDown={event => {
              const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
              if (step && filtered.length) { event.preventDefault(); setCursor((cursor + step + filtered.length) % filtered.length); }
              if (event.key === "Enter" && filtered[cursor]) { event.preventDefault(); onSelect("/" + filtered[cursor].name + " ", false); }
            }}/>
        </div>
        <nav aria-label="Available commands">{filtered.map((item, i) => <button key={item.name} aria-current={cursor === i}
          onClick={() => onSelect("/" + item.name + " ", false)}>
          <span><strong>/{item.name}</strong><small>{item.description}</small></span><LuChevronRight/>
        </button>)}{!filtered.length && <p>No matching commands.</p>}</nav>
      </>}
      {command.action === "live" && <LiveCommand {...props}/>}
    </CommandDialog>;
}
