import { useEffect, useMemo, useRef, useState } from "react";
import {
  LuCheck, LuChevronDown, LuFileCode, LuFiles, LuFolderOpen, LuGamepad2,
  LuLayoutGrid, LuPlus, LuTerminal, LuX,
} from "react-icons/lu";
import { useAppStore } from "../store";
import { useModal } from "../store/modalCoordinationSlice";
import { countLeafPanes } from "../lib/layout-utils";
import { paneBatchCapacity, planPaneBatch } from "../lib/pane-batch";
import { registerSurfaceActions, unregisterSurfaceActions } from "../lib/surface-actions";
import { isWindows } from "../lib/platform";
import type { PaneLayout, Tab, TerminalType } from "../types";
import { AGENT_ICON, EXTRAS, FLEET_AGENTS, LaunchDialog, renderLaunchGrid } from "./LaunchDialog";
import "./AddPanesDialog.css";

interface Props {
  tab: Tab;
  layout: PaneLayout | null;
  onClose: () => void;
  onAdd: (types: TerminalType[], plan: NonNullable<ReturnType<typeof planPaneBatch>>, wideGrid: boolean) => boolean;
}

const OTHER_PANES = [
  ...EXTRAS,
  { type: "fileviewer", label: "Files", Icon: LuFiles },
  { type: "editor", label: "Editor", Icon: LuFileCode },
  { type: "game", label: "Game", Icon: LuGamepad2 },
];

export default function AddPanesDialog({ tab, layout, onClose, onAdd }: Props) {
  useModal("add-panes");
  const wideGrid = useAppStore((s) => s.wideGridLayout);
  const cliYolo = useAppStore((s) => s.cliYolo);
  const host = useAppStore((s) => s.servers.find((server) => server.id === tab.serverId)?.name);
  const terminals = useAppStore((s) => s.terminals);
  const [types, setTypes] = useState<TerminalType[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  const [picker, setPicker] = useState<TerminalType | "fill" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [stale, setStale] = useState(false);

  const capacity = useMemo(() => paneBatchCapacity(layout, wideGrid), [layout, wideGrid]);
  const plan = useMemo(() => planPaneBatch(layout, types, wideGrid), [layout, types, wideGrid]);
  const remaining = capacity - types.length;
  const existing = layout ? countLeafPanes(layout) : 0;
  const preview = plan?.layout ?? layout;
  const agents = FLEET_AGENTS.map((agent) => agent.type === "shell" && isWindows() &&
    !tab.serverId && tab.backend !== "wsl" ? { ...agent, label: "PowerShell" } : agent);
  const countOf = (type: TerminalType) => types.filter((t) => t === type).length;

  function closePicker() {
    setPicker(null);
    trigger.current?.focus({ preventScroll: true });
  }

  function update(next: TerminalType[]) {
    setStale(false);
    setEditing(null);
    setTypes(next);
    if (picker) closePicker();
  }

  function choose(type: TerminalType) {
    if (editing !== null) update(types.map((t, i) => i === editing ? type : t));
    else if (remaining > 0) update([...types, type]);
  }

  // Keep the order of other agents and remove the last matching panes first.
  function setCount(type: TerminalType, count: number) {
    const delta = count - countOf(type);
    if (delta >= 0) {
      update([...types, ...Array<TerminalType>(delta).fill(type)]);
    } else {
      let seen = 0;
      update(types.filter((t) => t !== type || ++seen <= count));
    }
  }

  useEffect(() => {
    registerSurfaceActions("pane-batch", {
      clear: () => update([]),
      remove: (id) => update(types.filter((_, i) => i !== Number(id))),
      cancel: onClose,
    });
    return () => unregisterSurfaceActions("pane-batch");
  });

  const grid = preview && renderLaunchGrid(preview, (pane, size) => {
    const index = pane.type === "terminal" ? (plan?.terminalIds.indexOf(pane.terminalId) ?? -1) : -1;
    const type = pane.type === "terminal" ? pane.terminalType ?? terminals[pane.terminalId]?.type : undefined;
    const special = OTHER_PANES.find((entry) => entry.type === pane.type);
    const Icon = type ? AGENT_ICON[type] : special?.Icon ?? LuTerminal;
    const label = agents.find((a) => a.type === type)?.label ?? special?.label ?? (type === "devserver" ? "Server" : "Terminal");
    if (index < 0) {
      return (
        <div className="launch-cell batch-existing" style={{ flex: size }} title={`Current · ${label}`}
          role="img" aria-label={`Current ${label}`}>
          <Icon /><strong>{label}</strong>
        </div>
      );
    }
    return (
      <button className="launch-cell batch-new" data-filled="true" style={{ flex: size }}
        data-ctx-surface="pane-batch" data-ctx-id={index} data-ctx-label={label}
        aria-label={`Change new pane ${index + 1}, ${label}`} aria-pressed={editing === index}
        title={`Change new pane · ${label}`} onClick={() => setEditing(editing === index ? null : index)}>
        <span><LuPlus />New</span>
        <Icon /><strong>{label}</strong>
      </button>
    );
  });

  return (
    <LaunchDialog batchCount={types.length} onClose={onClose}>
      <section className="launch-layouts">
        <header className="launch-header">
          <h1 id="launch-title">Add multiple panes</h1>
          <p title={tab.workingDir}><LuFolderOpen /><span>{host && `${host} / `}{tab.customName || tab.name}</span></p>
        </header>
        <div className="launch-preview" role="group" aria-label="Workspace after adding panes">
          {grid ? <div className="launch-live">{grid}</div> : (
            <div className="batch-empty"><LuLayoutGrid />Select an agent to preview its pane</div>
          )}
        </div>
        <div className="batch-legend">
          <span>{existing} current</span>
          <span>{types.length} new</span>
        </div>
      </section>
      <div className="launch-settings">
        <section className="launch-agents">
          <h2>Choose agents</h2>
          <div className="batch-hint" role="status">
            {remaining < 0 ? "The layout changed. Reduce the count or clear your choices."
              : stale ? "The workspace changed. Review the preview and try again."
              : editing !== null ? <>
                Replace {agents.find((a) => a.type === types[editing])?.label}
                <button onClick={() => update(types.filter((_, i) => i !== editing))}>Remove</button>
                <button onClick={() => setEditing(null)}>Done</button>
              </> : remaining === 0 ? "Grid full. Select a new pane to change it."
              : "Click an agent to add one, or choose a count."}
          </div>
          <div className="batch-tiles">
            {agents.map(({ type, label }) => {
              const Logo = AGENT_ICON[type];
              const count = countOf(type);
              return (
                <div className="batch-tile" key={type}>
                  <button className="batch-agent" disabled={editing === null && remaining <= 0}
                    aria-label={editing === null ? `Add ${label}` : `Replace with ${label}`} onClick={() => choose(type)}>
                    <Logo className={`launch-logo is-${type}`} />
                    <strong>{label}{cliYolo[type] && <b>YOLO</b>}</strong>
                  </button>
                  <button className="batch-count" aria-label={`Set ${label} count`} aria-expanded={picker === type}
                    disabled={!count && remaining <= 0}
                    onClick={(event) => { trigger.current = event.currentTarget; setPicker(type); }}>
                    {count}<LuChevronDown />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="launch-presets">
            <button disabled={capacity < agents.length} title={capacity < agents.length ? "Needs four free panes" : "Select one pane per agent"}
              onClick={() => update(agents.map((a) => a.type))}>One of each</button>
            <button disabled={remaining <= 0} aria-expanded={picker === "fill"}
              onClick={(event) => { trigger.current = event.currentTarget; setPicker("fill"); }}>
              Fill remaining <LuChevronDown />
            </button>
            <button disabled={!types.length} onClick={() => update([])}>Clear</button>
          </div>
          {picker && (
            <div className="batch-choice" role="group" aria-label="Choose pane quantity"
              onMouseDown={(e) => e.preventDefault()}
              onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setPicker(null); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.stopPropagation(); closePicker(); }
              }}>
              <div className="launch-line">
                <strong>{picker === "fill" ? `Fill ${remaining} remaining` : `${agents.find((a) => a.type === picker)?.label} panes`}</strong>
                <button aria-label="Close choices" onClick={closePicker}><LuX /></button>
              </div>
              {picker === "fill" ? (
                <div className="launch-choices">
                  {agents.map(({ type, label }, i) => {
                    const Logo = AGENT_ICON[type];
                    return (
                      <button key={type} autoFocus={i === 0} onClick={() => setCount(type, countOf(type) + remaining)}>
                        <Logo className={`launch-logo is-${type}`} />{label}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="batch-numbers">
                  {Array.from({ length: Math.max(0, countOf(picker) + remaining) + 1 }, (_, n) => (
                    <button key={n} aria-pressed={countOf(picker) === n}
                      autoFocus={n === (remaining < 0 ? 0 : countOf(picker))}
                      onClick={() => setCount(picker, n)}>{n}</button>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
        <div className="launch-allocation">
          <div className="launch-line" role="status">
            <strong>{types.length} selected</strong>
            <span>{remaining > 0 ? `Room for ${remaining} more` : remaining === 0 ? <><LuCheck /> At capacity</> : "Over capacity"}</span>
          </div>
          <div className="launch-meter" aria-hidden="true">
            {Array.from({ length: capacity }, (_, i) => <i key={i} data-filled={i < types.length} />)}
          </div>
        </div>
      </div>
      <footer className="launch-footer">
        <button className="launch-cancel" onClick={onClose}>Cancel</button>
        <button className="launch-go" disabled={!plan}
          onClick={() => { if (plan && !onAdd(types, plan, wideGrid)) setStale(true); }}>
          <LuPlus />{types.length ? `Add ${types.length} pane${types.length === 1 ? "" : "s"}` : "Add panes"}
        </button>
      </footer>
    </LaunchDialog>
  );
}
