import { changeLive, modelChangeBlock, type ChangeKind } from "../lib/composer-control";
import { queueOwners } from "../lib/queue-checkpoints";
import { activeAgyModel, agyLabel, agySelection, agyVariant, matchesAgyChoice, type AgyEntry } from "../lib/agy-models";
import { AI_CLI_LABEL, cliTarget, isAiCli } from "../lib/cli-availability";
import { modelCatalog, type ModelList } from "../lib/composer-catalog";
import { useWslProjectLocation } from "../lib/wsl-cache";
import { pickExecShell } from "../lib/remote-cli-shells";
import type { Screen } from "../hooks/useComposerScreen";
import { useAppStore } from "../store";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LuCheck, LuChevronDown, LuRefreshCw, LuSearch, LuZap } from "react-icons/lu";
import { SiClaude, SiOpenai } from "react-icons/si";
import { AntigravityIcon } from "./AntigravityIcon";
import { confirmAction } from "../lib/prompt-modal";
import { getTerminalActions } from "../lib/terminal-actions";
import { builtinModels, choiceFromArgs, modelArgs, validSlug, type ComposerModel, type ModelChoice } from "../lib/composer-models";
import type { ComposerState } from "../hooks/useMadeComposer";
import type { TerminalType, TerminalBackend } from "../types";
import type { ContextInfo } from "../lib/context-parser";

export interface ComposerTarget {
  terminalId: string;
  terminalType: TerminalType;
  backend: TerminalBackend;
  sessionId?: string;
  context: ContextInfo | null;
  liveModel?: ModelChoice;
  state: ComposerState;
}

const effortName = (s: string) => s === "xhigh" ? "Extra high" : s.charAt(0).toUpperCase() + s.slice(1);

interface PickerProps extends ComposerTarget {
  liveFast?: boolean;
  serverId?: string;
  isTabActive: boolean;
  read: () => Promise<Screen>;
  write: (keys: string) => void;
  screen: Screen;
  blocked?: string;
  onBusy: (busy: boolean) => void;
  onChange: (text: string) => void;
  onError: (message: string) => void;
}

const empty = { models: [], cached: false, loading: false, revision: 0 };
const noCatalog = () => empty;
const noSubscription = () => () => {};

function usePickerModels(cli: TerminalType, backend: TerminalBackend, serverId: string | undefined,
  open: boolean, visible: boolean, ready: boolean) {
  const server = useAppStore(s => serverId ? s.servers.find(item => item.id === serverId) : undefined);
  const selected = useAppStore(s => backend === "wsl" ? s.wslDistro : null);
  const resolved = useWslProjectLocation(s => backend === "wsl" ? s?.distro : null);
  const distro = selected || resolved;
  const source = useMemo(() => {
    if (cli !== "agy" && cli !== "codex") return;
    if ((backend === "ssh" || serverId) && (!server || server.authMethod !== "ssh-key" || !server.sshKeyPath)) return;
    const target = cliTarget(server ? "ssh" : backend, server);
    if (target.backend === "wsl" && distro) target.distro = distro;
    const catalog = modelCatalog(cli, target);
    const shell = server && pickExecShell(server.detectedCliShells ?? null, cli);
    const args = { ...target, shell: shell ?? target.shell };
    const load = () => cli === "agy"
      ? invoke<AgyEntry[]>("composer_agy_models", args)
      : invoke<ModelList>("composer_codex_models", args);
    return { catalog, load };
  }, [cli, backend, serverId, server, distro]);
  const getSnapshot = source?.catalog.snapshot ?? noCatalog;
  const snapshot = useSyncExternalStore(source?.catalog.subscribe ?? noSubscription, getSnapshot, noCatalog);
  // Warm visible panes without waiting for the CLI's first model reading.
  // Leave remote connections alone until their pane has actually launched.
  const warm = visible && (ready || (!serverId && backend !== "ssh" && (backend !== "wsl" || !!distro)));
  useEffect(() => {
    if (source && warm) void source.catalog.refresh(source.load);
  }, [source, warm, snapshot.revision]);
  useEffect(() => {
    // Keep checking Codex on open without blanking the displayed list.
    if (source && open) void source.catalog.refresh(source.load, cli === "codex");
  }, [source, open, cli, snapshot.revision]);
  return {
    models: builtinModels[cli] ?? snapshot.models,
    cached: snapshot.cached,
    loading: snapshot.loading,
    retry: () => void source?.catalog.refresh(source.load, true),
  };
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
type Selection = { model: ComposerModel; choice: ModelChoice; fast: boolean; args: string[]; announce: boolean; kind: ChangeKind };

// Keep one copy of the label. A second selection during fade-out replaces
// the pending text without starting over or flashing an intermediate value.
function PickerLabel({ name, effort }: { name: string; effort?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState({ name, effort });
  const changing = shown.name !== name || shown.effort !== effort;
  const previousWidth = useRef(0);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!changing) {
      const from = previousWidth.current;
      previousWidth.current = 0;
      if (!from || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const to = node.getBoundingClientRect().width;
      if (to && Math.abs(from - to) > 1) {
        node.animate([{ width: from + "px" }, { width: to + "px" }],
          { duration: 180, easing: "ease-out" });
      }
      return;
    }

    // Wait for the actual opacity transition. Hidden panes and reduced
    // motion have no transition, so the new value appears immediately.
    const fade = node.getAnimations().find(a =>
      "transitionProperty" in a && a.transitionProperty === "opacity");
    if (!fade) {
      setShown({ name, effort });
      return;
    }
    let stale = false;
    const swap = () => {
      if (stale) return;
      previousWidth.current = node.getBoundingClientRect().width;
      setShown({ name, effort });
    };
    void fade.finished.then(swap, swap);
    return () => { stale = true; };
  }, [name, effort, changing]);

  return <span ref={ref} className="mc-picker-label" data-changing={changing || undefined}>
    <strong>{shown.name}</strong>
    {shown.effort && <span className="mc-picker-effort">{shown.effort}</span>}
  </span>;
}

export default function ComposerPicker({ terminalId, terminalType: cli, backend, sessionId, context, state,
  liveModel, liveFast, serverId, isTabActive, read, write, screen, blocked, onBusy, onChange, onError }: PickerProps) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const { models, cached, loading, retry } = usePickerModels(cli, backend, serverId, open && state.ready,
    isTabActive && state.chat, state.ready);
  const label = useRef<HTMLButtonElement>(null);
  const observed = useRef(liveModel);
  observed.current = liveModel;
  const changing = useRef(false);
  const dragging = useRef(false);
  const keyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restart = useRef<Selection | null>(null);
  const [confirmed, setConfirmed] = useState<Selection>();
  const [effort, setEffort] = useState("");
  const fast = confirmed?.fast ?? liveFast ?? !!state.args?.includes("service_tier=fast");
  const [highlight, setHighlight] = useState(0);
  const Logo = cli === "codex" ? SiOpenai : cli === "claude" ? SiClaude : AntigravityIcon;
  const provider = isAiCli(cli) ? AI_CLI_LABEL[cli] : "CLI";
  const reported = liveModel?.id || context?.model || state.launchedModel?.id || "";
  const active = confirmed?.choice.id || reported;
  const current = (cli === "agy" ? activeAgyModel(models, active) :
    models.find(m => same(m.id, active) || same(m.name, active)) ??
    models.find(m => cli === "claude" && active.toLowerCase().includes(m.id))) ?? confirmed?.model;
  const agy = cli === "agy" ? agyLabel(active) : undefined;
  const modelName = current?.name || agy?.name || active.replace(/^gpt-/, "GPT-").replace(/-[a-z]/g, s => s.toUpperCase()) ||
    (cli === "codex" ? "Codex" : cli === "claude" ? "Claude" : "Antigravity CLI");
  const options = current?.efforts ?? [];
  // Fixed Orchestrator IDs have no effort selector. A stale status line
  // from the previous model must not add an effort to their label.
  const activeEffort = cli === "agy" && current && !options.length ? undefined :
    confirmed ? confirmed.choice.effort :
    agy?.effort || liveModel?.effort || (agy && current && agyVariant(current, active)?.effort) ||
    context?.effort || (same(state.launchedModel?.id, active) ? state.launchedModel?.effort : "");
  const level = [effort, activeEffort, current?.defaultEffort, "high"].find(e => e && options.includes(e)) ?? options[0] ?? "";
  const query = filter.trim().toLowerCase();
  const shown = models.filter(m => (m.name + " " + m.id).toLowerCase().includes(query) ||
    m.variants?.some(v => (v.name + " " + v.id).toLowerCase().includes(query)));
  const custom = !shown.length && !loading && validSlug(filter) && (cli !== "agy" || !models.length);
  const customModel = { id: filter, name: filter, efforts: [] };

  // A stale/offline catalog must not replace the live selection with its
  // first item or offer reasoning levels the CLI never advertised.
  const unlisted = cli === "codex" && !!active && !current;
  const footer = [unlisted ? modelName : "", effortName(level || activeEffort || "")].filter(Boolean).join(" · ") || provider;

  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  // Browsing never writes to the PTY. Keep the menu interactive while a
  // paused list's current turn finishes, and unlock it on the next idle frame.
  const reason = !state.ready ? "Waiting for the terminal to start…"
    : blocked ?? (open ? modelChangeBlock(cli, screen) : undefined);
  // A refresh or a new turn can invalidate a pending slider gesture.
  const effortScope = JSON.stringify([current?.id, options]);
  useLayoutEffect(() => {
    dragging.current = false;
    setEffort("");
    return () => clearTimeout(keyTimer.current);
  }, [open, effortScope, reason, isTabActive, state.chat, sessionId]);

  function finish(pick: Selection) {
    setConfirmed(pick);
    useAppStore.getState().rememberComposerModel(cli, pick.choice);
    state.setModel({ type: cli, args: pick.args });
    if (pick.announce) onChange("Model changed to " + pick.model.name);
    if (pick.kind === "speed" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      label.current?.animate([{ backgroundColor: "#474747" }, { backgroundColor: "transparent" }],
        { duration: 250, easing: "ease-out" });
    }
  }

  // A restart is a request until the replacement PTY actually spawns.
  useEffect(() => {
    const pick = restart.current;
    if (!state.ready) { setConfirmed(undefined); return; }
    if (!pick || !same(pick.choice.id, state.launchedModel?.id)) return;
    restart.current = null;
    finish(pick);
  }, [state.ready, state.launchedModel]);

  // Once the live status catches up, follow future terminal changes again.
  useEffect(() => {
    if (cli === "agy" && confirmed) {
      const variant = agySelection(confirmed.model, confirmed.choice.effort);
      if (matchesAgyChoice(liveModel, confirmed.choice, variant?.name)) setConfirmed(undefined);
      return;
    }
    if (confirmed && same(liveModel?.id, confirmed.choice.id) &&
        (liveFast == null || liveFast === confirmed.fast) &&
        (!confirmed.choice.effort || liveModel?.effort === confirmed.choice.effort)) setConfirmed(undefined);
  }, [cli, confirmed, liveModel?.id, liveModel?.effort, liveFast]);

  async function commit(model: ComposerModel, kind: ChangeKind, selected?: string) {
    if (changing.current || !state.isCurrent() || reason || state.isPasting() || queueOwners.has(terminalId)) return;
    clearTimeout(keyTimer.current);
    const nextFast = !!model.fast && (kind === "speed" ? !fast : fast);
    const variant = cli === "agy" ? agySelection(model, selected) : undefined;
    if (cli === "agy" && !variant) return;
    const nextEffort = variant ? variant.effort : selected ?? (model.efforts.includes(activeEffort || "") ? activeEffort :
      cli === "codex" ? model.defaultEffort : undefined);
    const args = modelArgs(cli, variant ? { ...model, id: variant.id } : model, nextEffort || "", nextFast);
    const choice = choiceFromArgs(args);
    if (!choice) return;
    const different = !same(model.id, current?.id ?? active);
    if (!different && ((kind === "model" && (!selected || selected === activeEffort)) ||
        (kind === "effort" && selected === activeEffort))) {
      setOpen(false);
      return;
    }
    const pick = { model, args, choice, fast: nextFast, announce: different, kind };
    setOpen(false);
    setEffort("");
    onError("");
    const target = getTerminalActions(terminalId);
    const valid = () => !!box.current?.isConnected && state.isCurrent() && getTerminalActions(terminalId) === target
      && !queueOwners.has(terminalId);
    changing.current = true;
    onBusy(true);
    try {
      const result = await changeLive(cli, {
        choice, kind, variantName: variant?.name, speed: fast === nextFast ? undefined : nextFast ? "fast" : "standard",
      }, { read, write, observed: () => observed.current,
        current: () => valid() && !!box.current?.getClientRects().length });
      if (!valid() || result === "cancelled") return;
      if (typeof result === "object") { onError(result.blocked); return; }
      if (result === "applied") { finish(pick); return; }
      if (result === "rejected") {
        onError("The CLI rejected this setting. Check Terminal for details.");
        return;
      }
      if (result === "review") {
        onError("The CLI hasn’t confirmed this change. Check Terminal before trying again.");
        return;
      }
      if (!target || !await confirmAction({
        title: "Restart this pane with " + model.name + "?",
        detail: "Live switching is unavailable right now. " +
          (sessionId ? "MADE will try to resume this conversation." : "A new conversation will start.") +
          " Running work will stop." + (nextFast ? " Fast mode may cost more." : ""),
        confirmLabel: "Restart pane",
      })) return;
      if (!valid()) return;
      restart.current = pick;
      state.setModel({ type: cli, args });
      target.restart();
    } finally {
      changing.current = false;
      onBusy(false);
    }
  }

  function select(m: ComposerModel) {
    void commit(m, "model", agyVariant(m, query)?.effort);
  }

  function commitEffort(index: number) {
    clearTimeout(keyTimer.current);
    if (current && options[index]) void commit(current, "effort", options[index]);
  }

  return <div ref={box} className="mc-picker">
    <button ref={label} data-mc-command="model" className="mc-model" aria-label="Choose model" aria-expanded={open}
      aria-haspopup="dialog" aria-busy={changing.current}
      data-tooltip={[modelName, effortName(activeEffort || "")].filter(Boolean).join(" · ")}
      onClick={() => {
        setOpen(!open); setFilter(""); setHighlight(0); setEffort(""); dragging.current = false;
      }}>
      <Logo size={12}/>
      <PickerLabel name={modelName} effort={effortName(activeEffort || "")}/>
      <LuChevronDown size={12}/>
    </button>
    {open && <div role="dialog" aria-label="Model and effort" data-mc-popup data-provider={cli} className="mc-model-dialog"
      style={{ "--mc-model-count": Math.min(9, models.length || 4) } as React.CSSProperties}
      onKeyDown={e => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); }
      }}>
      <label><LuSearch size={14}/><input autoFocus value={filter} aria-label="Search models"
        placeholder={`Search ${cli === "agy" ? "Antigravity" : cli === "claude" ? "Claude" : "Codex"} models…`}
        onChange={e => { setFilter(e.target.value); setHighlight(0); }}
        onKeyDown={e => {
          if (e.key === "Enter") {
            if (shown[highlight]) select(shown[highlight]);
            else if (custom) select(customModel);
          } else if (["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault();
            const next = Math.max(0, Math.min(shown.length - 1, highlight + (e.key === "ArrowDown" ? 1 : -1)));
            setHighlight(next);
            box.current?.querySelectorAll(".mc-models button")[next]?.scrollIntoView({ block: "nearest" });
          }
        }}/></label>
      {reason && <div className="mc-model-lock" role="status">{reason}</div>}
      <div className="mc-models" aria-busy={loading}>
        {shown.map((m, i) => <button key={m.id} disabled={!!reason} onPointerMove={() => setHighlight(i)}
          aria-current={current?.id === m.id} className={highlight === i ? "highlight" : ""} onClick={() => select(m)}>
          {m.name}{current?.id === m.id && <LuCheck size={14}/>}
        </button>)}
        {!shown.length && (loading ? <p role="status">Reading CLI models…</p>
          : custom ? <button disabled={!!reason} onClick={() => select(customModel)}>Use {filter}</button>
          : !models.length ? <>
            <p role="status">Couldn’t load {provider} models. Check sign-in or enter an exact model ID.</p>
            <button onClick={retry}>Retry</button>
          </> : <p>{cli === "agy" ? "No matching models." : "Enter an exact model ID to use it."}</p>)}
      </div>
      <div className="mc-effort">
        <span className="mc-provider" data-tooltip={provider}><Logo size={16}/></span>
        <PickerLabel name={footer}/>
        {options.length > 1 && (
          <div className="mc-rail" style={{ "--level": (100 * options.indexOf(level) / Math.max(1, options.length - 1)) + "%" } as React.CSSProperties}>
            {options.map(o => <i key={o}/>)}
            <input aria-label="Reasoning effort" type="range" min={0} max={options.length - 1} disabled={!!reason}
              value={options.indexOf(level)} aria-valuetext={level}
              onPointerDown={e => {
                dragging.current = true;
                clearTimeout(keyTimer.current);
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerUp={e => {
                if (!dragging.current) return;
                dragging.current = false;
                commitEffort(Number(e.currentTarget.value));
              }}
              onPointerCancel={() => { dragging.current = false; setEffort(""); }}
              onChange={e => {
                const index = Number(e.currentTarget.value);
                setEffort(options[index]);
                if (!dragging.current) {
                  clearTimeout(keyTimer.current);
                  keyTimer.current = setTimeout(() => commitEffort(index), 250);
                }
              }}/>
          </div>)}
        {!loading && (cached || (unlisted && models.length > 0)) && <button type="button" className="mc-refresh"
          aria-label="Refresh models" data-tooltip={cached ? "Showing saved models. Retry the CLI lookup."
            : "Current model missing from the list. Refresh Codex models."}
          onClick={retry}><LuRefreshCw size={13}/></button>}
        {current?.fast && <button disabled={!!reason} aria-pressed={fast} data-tooltip="Fast mode may cost more"
          onClick={() => void commit(current, "speed")}><LuZap size={12}/> Fast</button>}
      </div>
    </div>}
  </div>;
}
