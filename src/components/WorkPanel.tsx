import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LuChevronRight, LuCirclePause, LuLayers, LuPause, LuPlay, LuX } from "react-icons/lu";
import { useModalWhen } from "../store/modalCoordinationSlice";
import { useAppStore } from "../store";
import { findAllTerminalLeaves } from "../lib/layout-utils";
import { saveWorkspace, forgetWorkspace } from "../lib/work-checkpoint";
import { pausedTabs } from "../lib/work-recovery";
import { recoveryWarning } from "../lib/work-startup";
import { toWslPath } from "../lib/terminal-config";
import { quietWindow, readyToQuit, type WorkView } from "../lib/work-pause";
import { showWork, workOwner, workViews, watchWork } from "../lib/work-registry";
import "./work-panel.css";

const labels = {running:"Running", paused:"Paused", pausing:"Pausing…", resuming:"Resuming…", review:"Needs review", idle:"Idle"};
type Mode = "closed" | "work" | "quit";
type Request = { view: WorkView; current: () => boolean };

export function WorkButton({ vertical = false }: { vertical?: boolean }) {
  const views = useSyncExternalStore(watchWork,workViews);
  if (!views.length) return null;
  const paused = views.filter(view => view.phase === "paused").length;
  const label = "Work across tabs · Pause all / Resume all" + (paused ? " · " + paused + " paused" : "");
  return <button type="button" className="mw-tab-button" data-vertical={vertical || undefined}
    data-tooltip={label} aria-label={label} onClick={showWork}>
    {paused ? <LuCirclePause size={16}/> : <LuLayers size={15}/>}
  </button>;
}

export default function WorkPanel() {
  const [mode, setMode] = useState<Mode>(recoveryWarning ? "work" : "closed");
  const [pending, setPending] = useState<Request[]>();
  const [error,setError] = useState(recoveryWarning);
  const card = useRef<HTMLDivElement>(null);
  const views = useSyncExternalStore(watchWork,workViews);
  const drafts = views.some(p => p.draft);
  const shown = views.filter(item => item.phase !== "idle" || item.draft)
    .sort((a,b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  const open = mode !== "closed";
  const quit = mode === "quit";
  useModalWhen("work-panel",open);
  const request = useRef<Request[] | undefined>(undefined);

  function close() {
    request.current = undefined;
    setPending(undefined);
    setError("");
    setMode("closed");
  }
  useEffect(() => {
    const work = () => setMode("work");
    const closing = () => setMode("quit");
    window.addEventListener("made:work-panel",work);
    window.addEventListener("made:pause-quit",closing);
    return () => {
      request.current = undefined;
      window.removeEventListener("made:work-panel",work);
      window.removeEventListener("made:pause-quit",closing);
    };
  },[]);
  useEffect(() => {
    if (!open) return;
    const origin = document.activeElement;
    card.current?.focus();
    return () => { if (origin instanceof HTMLElement && origin.isConnected) origin.focus({preventScroll:true}); };
  },[open]);

  // A row rendered before a session switch must not act on its replacement.
  function ownerFor(row: WorkView) {
    const owner = workOwner(row.id);
    return owner?.view === row ? owner : undefined;
  }

  function pauseAll(andQuit: boolean) {
    if (request.current) return;
    const owners = shown.map(ownerFor);
    if (owners.some(owner => !owner)) return;
    if (andQuit) {
      const tasks = owners.map(owner => ({view:owner!.view, current:owner!.current}));
      request.current = tasks;
      setPending(tasks);
      setError("");
    }
    for (const owner of owners) if (owner?.view.canPause) owner.pause();
  }

  useEffect(() => {
    if (!pending) return;
    const tickets = pending.map(p => p.view);
    const stillHere = () => request.current === pending && pending.every(p => p.current());
    const saved = () => stillHere() && readyToQuit(tickets,workViews());
    const settled = quietWindow();
    let checkingSince = 0;
    const checkIdle = async () => {
      const views = workViews();
      const checks = await Promise.all(views.map(row => workOwner(row.id)?.idle().catch(() => false)));
      return views === workViews() && checks.every(Boolean);
    };
    let timer: number;
    let cancelled = false;
    async function check() {
      if (cancelled || request.current !== pending) return;
      if (!stillHere() || tickets.some(t => {
        const live = workOwner(t.id)?.view;
        return !live || live.queue !== t.queue || live.session !== t.session || live.phase === "idle";
      })) {
        setError("A pane changed. Review the work before closing.");
      } else if (workViews().some(p => p.draft || p.phase === "review" || p.phase === "running")) {
        setError("Some work still needs attention. Open the pane to check it, then try again.");
      } else {
        const idle = saved() && await checkIdle();
        if (cancelled || request.current !== pending) return;
        if (saved() && !idle) {
          checkingSince ||= Date.now();
          if (Date.now() - checkingSince > 10000) {
            setError("Couldn’t verify an idle editor in every pane. Check for open dialogs, commands or terminal drafts.");
            request.current = undefined;
            setPending(undefined);
            return;
          }
        } else checkingSince = 0;
        if (!settled(!!idle && saved(),Date.now())) {
          timer = window.setTimeout(check,700);
          return;
        }
        const key = crypto.randomUUID();
        try {
          const owners = await Promise.all(tickets.map(t => workOwner(t.id)!.snapshot()));
          if (cancelled || !saved()) throw new Error();
          const s = useAppStore.getState();
          const tabs = pausedTabs(s.tabs,owners,{
            terminalBackend:s.terminalBackend, wslDistro:s.wslDistro, projectsDir:s.projectsDir,
            servers:s.servers,toWslPath,
          },s.terminals);
          s.flushTabLayoutsToRecent(s.tabs);
          await saveWorkspace({key,tabs,active:s.activeTabId,owners});
          if (cancelled || !saved()) throw new Error();
          const clear = await checkIdle();
          if (!clear || cancelled || !saved()) throw new Error();
          await getCurrentWindow().destroy();
          return;
        } catch {
          await forgetWorkspace(key).catch(() => {});
          if (cancelled || request.current !== pending) return;
          setError("Couldn’t verify all saved sessions, lists and attachments. MADE stayed open.");
        }
      }
      request.current = undefined;
      setPending(undefined);
    }
    timer = window.setTimeout(check,500);
    return () => { cancelled = true; clearTimeout(timer); };
  },[pending]);

  if (!open) return null;
  const jump = (terminalId: string) => {
    const state = useAppStore.getState();
    const tab = state.tabs.find(t => t.layout && findAllTerminalLeaves(t.layout).some(p => p.terminalId === terminalId));
    if (!tab) return;
    close();
    state.setActiveTab(tab.id);
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent("made:focus-terminal",
      {detail:{terminalId,takeFocus:true}})));
  };
  return <div className="mw-shade" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div role="dialog" aria-modal="true" tabIndex={-1} aria-labelledby="mw-title" className="mw-panel"
      ref={card} onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); close(); }
        if (e.key === "Tab") {
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (i < 0 || (e.shiftKey ? i === 0 : i === buttons.length-1)) {
            e.preventDefault();
            buttons[e.shiftKey ? buttons.length-1 : 0]?.focus();
          }
        }
      }}>
      <header>{quit ? <LuCirclePause/> : <LuLayers/>}
        <h2 id="mw-title">{quit ? "Pause before quitting?" : "Work across tabs"}</h2>
        <button type="button" onClick={close} aria-label="Close"><LuX/></button>
      </header>
      <p>{pending ? "Waiting for saved handoffs and idle agents. Closing this dialog cancels quitting."
        : quit ? "MADE can ask agents to stop safely and save their progress. You choose when to resume after reopening."
        : "Pause at the next safe point. Resume all continues saved work in its original conversation."}</p>
      <div className="mw-rows">
        {shown.map(p => <div key={p.id} className="mw-row" data-ctx-surface="composer-chat" data-ctx-label={p.label}>
          <button type="button" className="mw-jump" onClick={() => jump(p.id)} data-tooltip="Go to pane">
            <span><strong>{p.label}{shown.filter(row => row.label === p.label).length > 1 &&
              " · " + (shown.filter(row => row.label === p.label).indexOf(p) + 1)}</strong><LuChevronRight/></span>
            <small title={p.detail}>{labels[p.phase]}{p.draft && " · Unsent draft"}{p.detail && " · " + p.detail}</small>
          </button>
          {!pending && p.canPause && <button type="button" onClick={() => ownerFor(p)?.pause()}><LuPause/>Pause</button>}
          {!pending && !quit && p.canResume && <button type="button" onClick={() => ownerFor(p)?.resume()}><LuPlay/>Resume</button>}
        </div>)}
        {!shown.length && <p>No active or paused work in open panes.</p>}
      </div>
      {(error || quit) && <p role="status">{error || (drafts ? "Save or clear unsent drafts before using Pause and quit." : "Paused panes will reopen. Other terminals close when MADE quits.")}</p>}
      <footer>
        {quit && !pending && <button type="button" className="mw-force" onClick={() => {
          close();
          window.dispatchEvent(new Event("made:quit-requested"));
        }}>Quit without pausing…</button>}
        {quit && <button type="button" onClick={close}>{pending ? "Keep MADE open" : "Cancel"}</button>}
        {!quit && <button type="button" disabled={!shown.some(p => p.canResume)}
          onClick={() => shown.forEach(p => { if (p.canResume) ownerFor(p)?.resume(); })}><LuPlay/>Resume all</button>}
        {!pending && <button type="button" className="mw-primary"
          disabled={quit ? drafts || !shown.length || shown.some(p => !p.session || (!p.canPause && !["paused","pausing"].includes(p.phase)) || !workOwner(p.id)?.current()) : !shown.some(p => p.canPause)}
          onClick={() => pauseAll(quit)}><LuPause/>{quit ? "Pause and quit" : "Pause all"}</button>}
      </footer>
    </div>
  </div>;
}
