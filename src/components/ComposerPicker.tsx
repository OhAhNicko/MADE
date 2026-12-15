import { changeLive, type ChangeKind } from "../lib/composer-control";
import { activeAgyModel, agyLabel, agyModels, agySelection, agyVariant, matchesAgyChoice, type AgyEntry } from "../lib/agy-models";
import { AI_CLI_LABEL, cliTarget, isAiCli, serverById } from "../lib/cli-availability";
import { pickExecShell } from "../lib/remote-cli-shells";
import type { Screen } from "../hooks/useComposerScreen";
import { useAppStore } from "../store";
import { useEffect, useRef, useState } from "react";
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
  blocked: boolean;
  onBusy: (busy: boolean) => void;
  onChange: (text: string) => void;
  onError: (message: string) => void;
}

// A visible pane can warm the list before the user opens the picker. Share
// concurrent requests only within the same CLI target, never across hosts.
type Catalog = { models: ComposerModel[]; cached: boolean };
const catalogs = new Map<string, { expires: number; request: Promise<Catalog> }>();

function readModels(cli: "agy" | "codex", backend: TerminalBackend, serverId?: string) {
  const server = serverById(serverId);
  if ((backend === "ssh" || serverId) && (!server || server.authMethod !== "ssh-key" || !server.sshKeyPath)) {
    return Promise.reject(new Error("No noninteractive SSH connection"));
  }
  const target = cliTarget(server ? "ssh" : backend, server);
  if (server) target.shell = pickExecShell(server.detectedCliShells ?? null, cli) ?? target.shell;
  const key = JSON.stringify([cli, target]);
  const now = Date.now();
  for (const [k, item] of catalogs) if (item.expires <= now) catalogs.delete(k);
  const cached = catalogs.get(key);
  if (cached) return cached.request;
  const source = cli === "agy"
    ? invoke<AgyEntry[]>("composer_agy_models", { ...target })
      .then(entries => ({ models: agyModels(entries), cached: false }))
    : invoke<Catalog>("composer_codex_models", { ...target });
  const request = source.then(result => {
    if (!result.models.length) throw new Error("Empty model catalog");
    // A Codex cache file is shared by installed versions. Deduplicate
    // concurrent reads, but refresh on every subsequent picker opening.
    if (cli === "codex" && catalogs.get(key)?.request === request) catalogs.delete(key);
    return result;
  }).catch(error => {
    if (catalogs.get(key)?.request === request) catalogs.delete(key);
    throw error;
  });
  catalogs.set(key, { request, expires: now + 60_000 });
  return request;
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
type Selection = { model: ComposerModel; choice: ModelChoice; fast: boolean; args: string[]; announce: boolean };

export default function ComposerPicker({ terminalId, terminalType: cli, backend, sessionId, context, state,
  liveModel, liveFast, serverId, isTabActive, read, write, blocked, onBusy, onChange, onError }: PickerProps) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [models, setModels] = useState<ComposerModel[]>(builtinModels[cli] ?? []);
  const [loading, setLoading] = useState(false);
  const [cached, setCached] = useState(false);
  const [retry, setRetry] = useState(0);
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
  const prefetch = cli === "agy" && isTabActive && state.chat && state.ready && !!liveModel?.id;

  useEffect(() => {
    if ((cli !== "agy" && cli !== "codex") || (!open && !prefetch)) return;
    let live = true;
    setLoading(true);
    readModels(cli, backend, serverId).then(result => {
      if (!live) return;
      setModels(result.models);
      setCached(result.cached);
    }).catch(() => {
      if (!live) return;
      setModels([]);
      setCached(false);
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, backend, cli, serverId, prefetch, retry]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  useEffect(() => () => clearTimeout(keyTimer.current), [open]);

  function finish(pick: Selection) {
    setConfirmed(pick);
    useAppStore.getState().rememberComposerModel(cli, pick.choice);
    state.setModel({ type: cli, args: pick.args });
    if (pick.announce) onChange("Model changed to " + pick.model.name);
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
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
    if (changing.current || !state.isCurrent() || blocked || state.isPasting()) return;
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
    const pick = { model, args, choice, fast: nextFast, announce: different };
    setOpen(false);
    setEffort("");
    onError("");
    const target = getTerminalActions(terminalId);
    const valid = () => !!box.current?.isConnected && state.isCurrent() && getTerminalActions(terminalId) === target;
    changing.current = true;
    onBusy(true);
    try {
      const result = await changeLive(cli, {
        choice, kind, variantName: variant?.name, speed: fast === nextFast ? undefined : nextFast ? "fast" : "standard",
      }, { read, write, observed: () => observed.current,
        current: () => valid() && !!box.current?.getClientRects().length });
      if (!valid() || result === "cancelled") return;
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
    <button ref={label} className="mc-model" aria-label="Choose model" aria-expanded={open}
      disabled={!state.ready || blocked} aria-busy={changing.current}
      data-tooltip={[modelName, effortName(activeEffort || "")].filter(Boolean).join(" · ")}
      onClick={() => {
        setOpen(!open); setFilter(""); setHighlight(0); setEffort(""); dragging.current = false;
      }}>
      <Logo size={12}/><strong>{modelName}</strong>
      {activeEffort && <span>{effortName(activeEffort)}</span>}<LuChevronDown size={12}/>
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
      <div className="mc-models" aria-busy={loading}>
        {shown.map((m, i) => <button key={m.id} onPointerMove={() => setHighlight(i)}
          aria-current={current?.id === m.id} className={highlight === i ? "highlight" : ""} onClick={() => select(m)}>
          {m.name}{current?.id === m.id && <LuCheck size={14}/>}
        </button>)}
        {!shown.length && (loading ? <p role="status">Reading CLI models…</p>
          : custom ? <button onClick={() => select(customModel)}>Use {filter}</button>
          : !models.length ? <>
            <p role="status">Couldn’t load {provider} models. Check sign-in or enter an exact model ID.</p>
            <button onClick={() => setRetry(n => n + 1)}>Retry</button>
          </> : <p>{cli === "agy" ? "No matching models." : "Enter an exact model ID to use it."}</p>)}
      </div>
      <div className="mc-effort">
        <span className="mc-provider" data-tooltip={provider}><Logo size={16}/></span>
        <strong>{footer}</strong>
        {options.length > 1 && (
          <div className="mc-rail" style={{ "--level": (100 * options.indexOf(level) / Math.max(1, options.length - 1)) + "%" } as React.CSSProperties}>
            {options.map(o => <i key={o}/>)}
            <input aria-label="Reasoning effort" type="range" min={0} max={options.length - 1}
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
        {(cached || (unlisted && models.length > 0)) && <button type="button" className="mc-refresh" disabled={loading}
          aria-label="Refresh models" data-tooltip={cached ? "Showing saved models. Retry the CLI lookup."
            : "Current model missing from the list. Refresh Codex models."}
          onClick={() => setRetry(n => n + 1)}><LuRefreshCw size={13}/></button>}
        {current?.fast && <button aria-pressed={fast} data-tooltip="Fast mode may cost more"
          onClick={() => void commit(current, "speed")}><LuZap size={12}/> Fast</button>}
      </div>
    </div>}
  </div>;
}
