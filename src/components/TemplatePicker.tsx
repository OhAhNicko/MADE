import { useState, useEffect, useRef, useMemo } from "react";
import { WORKSPACE_TEMPLATES, type WorkspaceTemplate } from "../lib/workspace-templates";
import { useAppStore } from "../store";
import { useKnowledgeStore } from "../store/knowledgeStore";
import { useModal } from "../store/modalCoordinationSlice";
import { getServerCommandSuggestions, BUILTIN_SERVER_COMMANDS } from "../lib/server-commands";
import * as knowledgeApi from "../lib/knowledge/api";
import { addAgentInstructions } from "../lib/knowledge/agent-instructions";
import { MEMORY_DIR_NAME, projectLeafName } from "../lib/knowledge/keys";
import { usableKnowledgePath } from "../lib/knowledge/remote-mirror";
import { addKanbanPane, addPaneAsGrid, buildLayoutFromTemplate } from "../lib/layout-utils";
import type { PaneLayout, TerminalType } from "../types";
import {
  LuRocket, LuBrainCircuit, LuCheck, LuChevronDown, LuChevronLeft, LuChevronRight,
  LuFolderOpen, LuMinus, LuPlus, LuTerminal, LuX,
} from "react-icons/lu";
import { AGENT_ICON, EXTRAS, FLEET_AGENTS, LaunchDialog, renderLaunchGrid } from "./LaunchDialog";

export type ExtraPaneType = "codereview" | "fileviewer" | "browser" | "kanban";

interface TemplatePickerProps {
  onSelect: (template: WorkspaceTemplate, slotTypes: TerminalType[], serverCommand?: string, extraPanes?: ExtraPaneType[], noDevServer?: boolean) => void;
  onClose: () => void;
  initialServerCommand?: string;
  initialNoDevServer?: boolean;
  /** The folder this workspace opens on — the NexusMind offer needs it. */
  projectPath: string;
  /** Set when that folder lives on a remote server. */
  serverId?: string;
}

/** Distribute `count` panes across `cols` columns (taller columns first). */
function distributePreviewColumns(count: number, cols: number): number[] {
  if (cols <= 0) return [count];
  const base = Math.floor(count / cols);
  const remainder = count % cols;
  return Array.from({ length: cols }, (_, i) => base + (i < remainder ? 1 : 0));
}

type OptionalPane = (typeof EXTRAS)[number]["type"];

function SessionGrid({ template }: { template: WorkspaceTemplate }) {
  const heights = distributePreviewColumns(template.paneCount, template.cols);
  return (
    <div className="launch-mini" aria-hidden="true">
      {heights.map((height, col) => (
        <div className="launch-column" key={col}>
          {Array.from({ length: height }, (_, row) => <i key={row} />)}
        </div>
      ))}
    </div>
  );
}

function WorkspacePreview({ template, slots, extras, fullColumn, onAssign }: {
  template: WorkspaceTemplate;
  slots: Slot[];
  onAssign: (index: number, type: Slot) => void;
  extras: Set<OptionalPane>;
  fullColumn: boolean;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const spawnLeft = useAppStore((s) => s.browserSpawnLeft);
  const wideGrid = useAppStore((s) => s.wideGridLayout);

  // Use the same split geometry and insertion order as handleTemplateSelected.
  // This builds only a layout tree. No terminals are registered or started.
  const { layout, terminalIds } = useMemo(() => {
    const base = buildLayoutFromTemplate(template.id, template.cols, template.rows, template.paneCount);
    let layout = base.layout;
    for (const type of extras) {
      if (type === "kanban") {
        layout = addKanbanPane(layout) ?? layout;
        continue;
      }
      const pane: PaneLayout = type === "browser" ? { type, id: type, url: "about:blank" } : { type, id: type };
      layout = fullColumn ? {
        type: "split",
        id: `preview-${type}`,
        direction: "horizontal",
        children: spawnLeft ? [pane, layout] : [layout, pane],
        sizes: spawnLeft ? [30, 70] : [70, 30],
      } : addPaneAsGrid(layout, pane, wideGrid);
    }
    return { layout, terminalIds: base.terminalIds };
  }, [template, extras, fullColumn, spawnLeft, wideGrid]);

  const grid = renderLaunchGrid(layout, (pane, size) => {
    if (pane.type !== "terminal") {
      const extra = EXTRAS.find((item) => item.type === pane.type);
      if (!extra) return null;
      return (
        <div className="launch-cell launch-extra" style={{ flex: size }} title={extra.label} aria-label={extra.description} role="img">
          <extra.Icon />
          <strong>{extra.label}</strong>
        </div>
      );
    }
    // A grid insert can change the traversal order. Use the original terminal
    // IDs so that the preview and the launched workspace agree on every slot.
    const index = terminalIds.indexOf(pane.terminalId);
    const type = slots[index];
    const Icon = type ? AGENT_ICON[type] : LuPlus;
    const label = FLEET_AGENTS.find((a) => a.type === type)?.label;
    return (
      <button className="launch-cell" style={{ flex: size }} data-filled={!!type}
        title={label ?? "Assign agent"} aria-label={`Session ${index + 1}, ${label ?? "assign agent"}`}
        aria-expanded={editing === index}
        onClick={(event) => {
          trigger.current = event.currentTarget;
          setEditing(index);
        }}>
        <span><LuTerminal />{String(index + 1).padStart(2, "0")}</span>
        <Icon />
        <strong>{label ?? "Assign agent"}</strong>
      </button>
    );
  });

  function dismiss() {
    setEditing(null);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div className="launch-preview" role="group" aria-label="Workspace preview">
      <div className="launch-live">{grid}</div>
      {editing !== null && (
        <div className="launch-assign" role="group" aria-label={`Choose an agent for session ${editing + 1}`}
          onMouseDown={(e) => e.preventDefault()}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setEditing(null); }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              dismiss();
            }
          }}>
          <div className="launch-line">
            <h2>Session {editing + 1}</h2>
            {slots[editing] && (
              <button className="launch-unassign" aria-label="Clear session"
                onClick={() => { onAssign(editing, null); dismiss(); }}>Clear</button>
            )}
            <button aria-label="Close agent selector" onClick={dismiss}><LuX /></button>
          </div>
          <div className="launch-choices">
            {FLEET_AGENTS.map(({ type, label }, i) => {
              const Logo = AGENT_ICON[type];
              return (
                <button key={type} autoFocus={slots[editing] ? slots[editing] === type : i === 0}
                  aria-pressed={slots[editing] === type}
                  onClick={() => { onAssign(editing, type); dismiss(); }}>
                  <Logo className={`launch-logo is-${type}`} />{label}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// A full column sits outside the terminal grid. Inline panes share the grid's
// four-row limit, reduced to three rows when Tasks is present (layout-utils).
function layoutConflict(count: number, extras: Set<OptionalPane>, fullColumn: boolean) {
  const tasks = extras.has("kanban");
  const inline = fullColumn ? 0 : extras.size - Number(tasks);
  if (tasks && count + inline > 12) return "Tasks needs a layout with at most three rows";
  if (count + inline > 16) return "Choose fewer sessions to make room for additional panes";
  return undefined;
}

function ServerCommand({
  value, onChange, disabled, onDisable,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  onDisable: (disabled: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const remove = useAppStore((s) => s.removeCustomServerCommand);
  // Subscribe so deleting a saved suggestion refreshes the open list.
  useAppStore((s) => s.customServerCommands);
  const suggestions = getServerCommandSuggestions(value.trim() || undefined);
  const pages = Math.ceil(suggestions.length / 5);
  const current = Math.min(page, Math.max(0, pages - 1));
  const pageTo = (n: number) => {
    setPage(n);
    window.scrollTo(0, 0);
  };

  return (
    <section className="launch-server">
      <div className="launch-line">
        <label htmlFor="launch-command">Server command</label>
        <label className="launch-choice">
          <input type="checkbox" checked={disabled} onChange={(e) => onDisable(e.target.checked)} />
          No dev server
        </label>
      </div>
      <div className="launch-command"
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            input.current?.focus();
            setOpen(false);
          }
        }}
      >
        <LuTerminal aria-hidden />
        <input ref={input} id="launch-command" value={value} disabled={disabled}
          placeholder="e.g. npm run dev" autoComplete="off" spellCheck={false}
          onChange={(e) => { onChange(e.target.value); setPage(0); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => { if (e.key === "Enter") setOpen(false); }}
        />
        <button aria-label="Server command suggestions" disabled={disabled}
          aria-expanded={open && pages > 0}
          onClick={() => { input.current?.focus(); setOpen(!open); }}>
          <LuChevronDown />
        </button>
        {open && !disabled && pages > 0 && (
          <div className="launch-suggestions" onMouseDown={(e) => e.preventDefault()}>
            {suggestions.slice(current * 5, current * 5 + 5).map(({ command, isCustom }) => (
              <div key={command}>
                <button title={command} onClick={() => {
                  onChange(command);
                  input.current?.focus();
                  setOpen(false);
                  setPage(0);
                }}><span>{command}</span></button>
                {isCustom && (
                  <button aria-label={`Remove ${command}`} onClick={() => remove(command)}><LuX /></button>
                )}
              </div>
            ))}
            {pages > 1 && (
              <div className="launch-pages">
                <button aria-label="Previous commands" disabled={!current} onClick={() => pageTo(current - 1)}><LuChevronLeft /></button>
                {current + 1} / {pages}
                <button aria-label="Next commands" disabled={current + 1 === pages} onClick={() => pageTo(current + 1)}><LuChevronRight /></button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

type Slot = TerminalType | null;

// Keep every in-range assignment when changing layouts. Move displaced
// agents into empty sessions before dropping any that no longer fit.
function resizeSlots(slots: Slot[], count: number): Slot[] {
  const overflow = slots.slice(count).filter((type) => type !== null);
  return Array.from({ length: count }, (_, i) => slots[i] ?? overflow.shift() ?? null);
}

function presetSlots(count: number, preset: "claude" | "each" | "even"): TerminalType[] {
  if (preset === "claude") return Array(count).fill("claude");
  const agents = FLEET_AGENTS.length;
  return FLEET_AGENTS.flatMap(({ type }, i) => {
    const n = preset === "even"
      ? Math.floor(count / agents) + Number(i < count % agents)
      : Number(i < count) + (i === 0 ? Math.max(0, count - agents) : 0);
    return Array<TerminalType>(n).fill(type);
  });
}

export default function TemplatePicker({
  onSelect,
  onClose,
  initialServerCommand,
  initialNoDevServer,
  projectPath,
  serverId,
}: TemplatePickerProps) {
  // MANDATORY for a fullscreen modal, and its absence is why "the overlay
  // after the project-name one never opens" (user-reported 2026-07-27): it DID
  // open, buried. Native panes are Win32 child HWNDs composited above WebView2,
  // so no z-index can lift DOM over them — the panes have to be HIDDEN, which
  // is what registering here does.
  //
  // The symptom was sequenced exactly by the flow: CreateProjectModal registers,
  // so the panes hide and you see it; it closes, the panes come back; this
  // mounts with nothing registered and 23 panes paint straight over it.
  //
  // `useModal`, not `useModalWhen`: App.tsx renders this only while `pendingDir`
  // is set, so it unmounts on close and the registration dies with it.
  useModal("template-picker");

  const cliYolo = useAppStore((s) => s.cliYolo);
  const addCustomServerCommand = useAppStore((s) => s.addCustomServerCommand);
  const [selectedTemplate, setSelectedTemplate] = useState(WORKSPACE_TEMPLATES[1]);
  const [slots, setSlots] = useState<Slot[]>(() => Array(selectedTemplate.paneCount).fill(null));
  const fullColumn = useAppStore((s) => s.browserFullColumn);
  const [extraPanes, setExtraPanes] = useState<Set<OptionalPane>>(new Set());
  const [noDevServer, setNoDevServer] = useState(initialNoDevServer ?? false);
  const [serverCommand, setServerCommand] = useState(initialServerCommand ?? "");
  // ── NexusMind ────────────────────────────────────────────────────────────
  //
  // The one place both project flows pass through: this dialog opens after
  // Create New Project AND after opening an existing folder, so a single offer
  // covers both. Before it existed the feature could only be found in the
  // sidebar's first-run panel or in Settings.
  //
  // `usableKnowledgePath` — never a bare `if (serverId)` — is the documented
  // choke point that decides whether a folder has knowledge and at which path.
  // A remote folder proven to be a local one over a share resolves to its local
  // twin and works exactly like a local project; an unproven one resolves to
  // null and gets no offer here, because linking it is the sidebar's job.
  const knowledgePath = useMemo(
    () => usableKnowledgePath(projectPath, serverId),
    [projectPath, serverId],
  );
  const [nexusEnabled, setNexusEnabled] = useState(false);
  const [keepOutOfGit, setKeepOutOfGit] = useState(true);
  // Default ON: memory nobody is told to write stays empty (2026-09-08).
  const [tellAgents, setTellAgents] = useState(true);
  const [nexusAlreadyOn, setNexusAlreadyOn] = useState(false);

  // A pure stat that attaches nothing (`knowledge_status` on an unattached
  // project just looks for the folder). Whether the card is shown at all is
  // decided synchronously above, so this only settles the card's interior —
  // it can never make the card pop in after paint.
  useEffect(() => {
    if (!knowledgePath) return;
    let cancelled = false;
    void knowledgeApi
      .probeInitialized(knowledgePath)
      .then((on) => {
        if (!cancelled) setNexusAlreadyOn(on);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [knowledgePath]);

  const slotCount = selectedTemplate.paneCount;
  const assigned = slots.filter((type) => type !== null);
  const totalAssigned = assigned.length;
  const canLaunch = totalAssigned === slotCount;
  const remaining = slotCount - totalAssigned;

  function handleTemplateSelect(template: WorkspaceTemplate) {
    setSelectedTemplate(template);
    setSlots((current) => resizeSlots(current, template.paneCount));
  }

  function assign(index: number, type: Slot) {
    setSlots((current) => current.map((slot, i) => i === index ? type : slot));
  }

  function handleToggle(type: TerminalType) {
    if (slots.includes(type)) setSlots(slots.map((slot) => slot === type ? null : slot));
    else assign(slots.indexOf(null), type);
  }

  function handleCreate() {
    if (canLaunch) {
      const cmd = noDevServer ? undefined : (serverCommand.trim() || undefined);
      if (cmd && !BUILTIN_SERVER_COMMANDS.includes(cmd)) {
        addCustomServerCommand(cmd);
      }
      // `initialize` is the ONLY sanctioned path that may create the memory
      // folder, and it is a module store, so `getState()` outside a component
      // is the established call (KnowledgeSidebar does the same).
      //
      // Fire-and-forget on purpose: it records status and `lastError` on the
      // store and the sidebar renders both, so a failure has a home already —
      // this dialog is closing and must not grow an error surface of its own.
      // The .gitignore line waits for a successful init, mirroring the
      // sidebar's ordering: the offer comes after the folder exists.
      if (knowledgePath && nexusEnabled && !nexusAlreadyOn) {
        void (async () => {
          const ok = await useKnowledgeStore.getState().initialize(knowledgePath);
          if (ok && keepOutOfGit) await knowledgeApi.appendGitignore(knowledgePath).catch(() => {});
          if (ok && tellAgents) await addAgentInstructions(knowledgePath).catch(() => {});
        })();
      }
      const extras = extraPanes.size > 0 ? Array.from(extraPanes) : undefined;
      onSelect(selectedTemplate, assigned, cmd, extras, noDevServer);
    }
  }

  const project = projectLeafName(projectPath) || projectPath;
  const host = useAppStore((s) => s.servers.find((server) => server.id === serverId)?.name);

  const toggleExtra = (type: OptionalPane) => {
    const next = new Set(extraPanes);
    if (next.has(type)) next.delete(type);
    else next.add(type);
    setExtraPanes(next);
  };

  return (
    <LaunchDialog onClose={onClose}>
      <section className="launch-layouts">
        <header className="launch-header">
          <h1 id="launch-title">Launch workspace</h1>
          <p title={projectPath}><LuFolderOpen /> <span>{host && `${host} / `}{project}</span></p>
        </header>
        <WorkspacePreview template={selectedTemplate} slots={slots} extras={extraPanes}
          fullColumn={fullColumn} onAssign={assign} />
        <div className="launch-picker">
          <div className="launch-line">
            <h2>Session layout</h2>
            <span>{slotCount} {slotCount === 1 ? "terminal" : "terminals"}</span>
          </div>
          <div className="launch-templates" role="group" aria-label="Session layout">
            {WORKSPACE_TEMPLATES.map((template) => {
              const blocked = layoutConflict(template.paneCount, extraPanes, fullColumn);
              return (
                <button key={template.id} disabled={!!blocked} aria-label={template.name}
                  aria-pressed={selectedTemplate.id === template.id}
                  title={blocked ?? template.description}
                  onClick={() => handleTemplateSelect(template)}>
                  <SessionGrid template={template} />
                  {template.paneCount}
                </button>
              );
            })}
          </div>
        </div>
        <div className="launch-allocation">
          <div className="launch-line" role="status">
            <strong>{totalAssigned} / {slotCount} assigned</strong>
            <span>{remaining ? `${remaining} slot${remaining === 1 ? "" : "s"} remaining` : <><LuCheck /> Ready to launch</>}</span>
          </div>
          <div className="launch-meter" aria-hidden="true">
            {slots.map((slot, i) => <i key={i} data-filled={!!slot} />)}
          </div>
        </div>
      </section>

      <div className="launch-settings">
        <section className="launch-agents">
          <h2>Assign agents</h2>
          <div className="launch-roster">
            {FLEET_AGENTS.map(({ type, label, description }) => {
              const count = slots.filter((slot) => slot === type).length;
              const Logo = AGENT_ICON[type];
              return (
                <div className="launch-agent" key={type}>
                  <label title={description}>
                    <input type="checkbox" checked={count > 0} disabled={!count && canLaunch}
                      onChange={() => handleToggle(type)} aria-label={label} />
                    <Logo className={`launch-logo is-${type}`} aria-hidden />
                    <strong>{label}{cliYolo[type] && <b>YOLO</b>}</strong>
                  </label>
                  <div className="launch-stepper">
                    <button disabled={!count} aria-label={`Remove one ${label}`}
                      onClick={() => assign(slots.lastIndexOf(type), null)}><LuMinus /></button>
                    <output aria-label={`${label} sessions`}>{count}</output>
                    <button disabled={canLaunch} aria-label={`Add one ${label}`}
                      onClick={() => assign(slots.indexOf(null), type)}><LuPlus /></button>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="launch-presets">
            <button onClick={() => setSlots(presetSlots(slotCount, "claude"))}>All Claude</button>
            <button title="One of each, then fill remaining slots with Claude"
              onClick={() => setSlots(presetSlots(slotCount, "each"))}>1 each</button>
            <button onClick={() => setSlots(presetSlots(slotCount, "even"))}>Fill evenly</button>
            <button disabled={!totalAssigned} onClick={() => setSlots(Array(slotCount).fill(null))}>Clear</button>
          </div>
        </section>

        <section className="launch-extras">
          <h2>Additional panes</h2>
          <div>
            {EXTRAS.map(({ type, label, description, Icon }) => {
              const blocked = layoutConflict(slotCount, new Set([...extraPanes, type]), fullColumn);
              return (
                <label key={type} title={blocked ?? description}>
                  <input type="checkbox" disabled={!!blocked} checked={extraPanes.has(type)} onChange={() => toggleExtra(type)} />
                  <Icon aria-hidden />{label}
                </label>
              );
            })}
          </div>
        </section>

        <ServerCommand value={serverCommand} onChange={setServerCommand} disabled={noDevServer} onDisable={setNoDevServer} />

        {knowledgePath && (
          <section className="launch-memory">
            <div className="launch-line">
              <h2><LuBrainCircuit /><label htmlFor="launch-memory-switch">NexusMind project memory</label></h2>
              {nexusAlreadyOn
                ? <span className="launch-on"><LuCheck /> Enabled</span>
                : <input id="launch-memory-switch" className="launch-switch" type="checkbox" role="switch"
                    checked={nexusEnabled} onChange={(e) => setNexusEnabled(e.target.checked)} />}
            </div>
            {nexusAlreadyOn ? <p>Manage project memory in the NexusMind sidebar.</p> : (
              <>
                <p>Share agent notes in <strong>{MEMORY_DIR_NAME}/</strong>.</p>
                <div className="launch-memory-options">
                  <label className="launch-choice" title={`Add ${MEMORY_DIR_NAME}/ to .gitignore`}>
                    <input type="checkbox" checked={nexusEnabled && keepOutOfGit} disabled={!nexusEnabled} onChange={(e) => setKeepOutOfGit(e.target.checked)} />
                    Keep out of Git
                  </label>
                  <label className="launch-choice" title="Add a NexusMind section to CLAUDE.md or AGENTS.md">
                    <input type="checkbox" checked={nexusEnabled && tellAgents} disabled={!nexusEnabled} onChange={(e) => setTellAgents(e.target.checked)} />
                    Update agent instructions
                  </label>
                </div>
              </>
            )}
          </section>
        )}
      </div>

      <footer className="launch-footer">
        <button className="launch-cancel" onClick={onClose}>Cancel</button>
        <button className="launch-go" onClick={handleCreate} disabled={!canLaunch}>
          <LuRocket /> Launch workspace
        </button>
      </footer>
    </LaunchDialog>
  );
}
