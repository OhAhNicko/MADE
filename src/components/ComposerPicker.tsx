import { useAppStore } from "../store";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LuCheck, LuChevronDown, LuSearch, LuZap } from "react-icons/lu";
import { SiClaude, SiOpenai } from "react-icons/si";
import { AntigravityIcon } from "./AntigravityIcon";
import { getCachedDistro } from "../lib/wsl-cache";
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

export default function ComposerPicker({ terminalId, terminalType: cli, backend, sessionId, context, state, liveModel }: ComposerTarget) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [models, setModels] = useState<ComposerModel[]>(builtinModels[cli] ?? []);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<ComposerModel>();
  const [effort, setEffort] = useState("");
  const [fast, setFast] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const Logo = cli === "codex" ? SiOpenai : cli === "claude" ? SiClaude : AntigravityIcon;
  const active = liveModel?.id || context?.model || state.launchedModel?.id || "";
  const current = models.find(m => m.id === active || m.name === active) ??
    models.find(m => cli !== "codex" && active.toLowerCase().includes(m.id));
  const modelName = current?.name || active.replace(/^gpt-/, "GPT-").replace(/-[a-z]/g, s => s.toUpperCase()) || (cli === "codex" ? "Codex" : cli === "claude" ? "Claude" : "Antigravity CLI");
  const model = draft ?? current ?? models[0];
  const options = model?.efforts ?? [];
  const activeEffort = liveModel?.effort || context?.effort ||
    (state.launchedModel?.id === active ? state.launchedModel.effort : "");
  const level = [effort, cli === "agy" && draft ? "default" : activeEffort, model?.defaultEffort, "high"].find(e => e && options.includes(e)) ?? options[0] ?? "";
  const shown = models.filter(m => (m.name + " " + m.id).toLowerCase().includes(filter.trim().toLowerCase()));
  const custom = !shown.length && validSlug(filter);
  const customModel = { id: filter, name: filter, efforts: cli === "agy"
    ? ["default", "none", "low", "medium", "high", "xhigh", "max"] : [] };
  const dirty = !!draft || !!effort || fast !== !!state.args?.includes("service_tier=fast");

  useEffect(() => {
    if (cli !== "codex" || backend === "ssh" || !open) return;
    let live = true;
    setLoading(true);
    invoke<ComposerModel[]>("composer_codex_models", { backend, distro: getCachedDistro() })
      .then(rows => {
        if (live) setModels(rows.filter(m => validSlug(m.id) && typeof m.name === "string")
          .map(m => ({ ...m, efforts: m.efforts.filter(validSlug) })));
      }).catch(() => { if (live) setModels([]); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, backend, cli]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  function select(m: ComposerModel) {
    setDraft(m);
    setEffort("");
    if (!m.fast) setFast(false);
    setFilter("");
  }

  async function apply() {
    if (!model || !state.ready) return;
    const args = modelArgs(cli, model, cli === "agy" && !effort ? "" : level, fast);
    if (!args.length) return;
    setOpen(false);
    const target = getTerminalActions(terminalId);
    if (!target || !await confirmAction({
      title: "Restart this pane with " + model.name + "?",
      detail: (sessionId ? "MADE will try to resume this conversation." : "No session ID yet. A new conversation will start.") +
        " Running work will stop." + (fast && model.fast ? " Fast mode may cost more." : ""),
      confirmLabel: "Restart pane",
    })) return;
    if (!box.current?.isConnected || !state.isCurrent() || getTerminalActions(terminalId) !== target) return;
    const choice = choiceFromArgs(args);
    if (choice) useAppStore.getState().rememberComposerModel(cli, choice);
    state.setModel({ type: cli, args });
    target.restart();
  }

  return <div ref={box} className="mc-picker">
    <button className="mc-model" aria-label="Choose model" aria-expanded={open}
      data-tooltip={[modelName, effortName(activeEffort || "")].filter(Boolean).join(" · ")}
      onClick={() => {
      setOpen(!open); setFilter(""); setDraft(undefined); setHighlight(0); setEffort("");
      setFast(!!state.args?.includes("service_tier=fast"));
    }}>
      <Logo size={12}/><strong>{modelName}</strong>
      {activeEffort && <span>{effortName(activeEffort)}</span>}<LuChevronDown size={12}/>
    </button>
    {open && <div role="dialog" aria-label="Model and effort" data-mc-popup className="mc-model-dialog"
      onKeyDown={e => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); }
      }}>
      <label><LuSearch size={14}/><input autoFocus value={filter} placeholder={cli === "agy" ? "Enter a model ID" : "Search all models and agents..."}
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
      <div className="mc-catalog">
        <aside><Logo size={18}/></aside>
        <div className="mc-models">
          {shown.map((m, i) => <button key={m.id} onPointerMove={() => setHighlight(i)}
            className={highlight === i ? "highlight" : ""} onClick={() => select(m)}>
            {m.name}{(draft ?? current)?.id === m.id && <LuCheck size={14}/>}
          </button>)}
          {!shown.length && (custom ? <button onClick={() => select(customModel)}>Use {filter}</button>
            : cli === "agy" ? <p>Run agy models for available IDs or use /model in the terminal.</p>
            : <p>{loading ? "Reading CLI models…" : "Enter an exact model ID to use it."}</p>)}
        </div>
      </div>
      {(options.length > 0 || model?.fast) && <div className="mc-effort">
        {options.length > 0 && <><strong>{effortName(level)}</strong>
          <div className="mc-rail" style={{ "--level": (100 * options.indexOf(level) / Math.max(1, options.length - 1)) + "%" } as React.CSSProperties}>
            {options.map(o => <i key={o}/>)}
            <input aria-label="Reasoning effort" type="range" min={0} max={options.length - 1}
              value={options.indexOf(level)} aria-valuetext={level} onChange={e => setEffort(options[Number(e.target.value)])}/>
          </div></>}
        {model?.fast && <button aria-pressed={fast} onClick={() => setFast(!fast)}><LuZap size={12}/> Fast</button>}
      </div>}
      {dirty && model && <button className="mc-apply" disabled={!state.ready} onClick={apply}>Apply {model.name}…</button>}
    </div>}
  </div>;
}
