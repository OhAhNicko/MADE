import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { changeLive, modelChangeBlock } from "../lib/composer-control";
import { modelSteps, type ModelSelection } from "../lib/model-selection";
import type { ModelChoice } from "../lib/composer-models";
import { queueOwners } from "../lib/queue-checkpoints";
import { isTerminalActive } from "../lib/terminal-activity";
import type { QueueWriter } from "../lib/queue-transport";
import type { TerminalType } from "../types";
import type { Screen } from "./useComposerScreen";
import type { ComposerState } from "./useMadeComposer";
import { useAppStore } from "../store";

interface Target {
  terminalId: string;
  cli: TerminalType;
  scope: string;
  sessionId?: string;
  state: ComposerState;
  liveModel?: ModelChoice;
  read: () => Promise<Screen>;
  write: QueueWriter;
  busy: () => boolean;
  onChange: (text: string) => void;
  onError: (message: string) => void;
}

interface Request {
  steps: ModelSelection[];
  current: () => boolean;
  sessionId?: string;
}

/** One outstanding choice per pane. The queue owns dispatch between its
 * turns. Outside a list, poll the same live PTY until a change is safe. */
export function usePendingModel(target: Target) {
  const latest = useRef(target);
  const request = useRef<Request | null>(null);
  const agentWorking = useRef(false);
  const writing = useRef(false);
  const checking = useRef(false);
  const [pending, setPending] = useState<ModelSelection>();
  const [applying, setApplying] = useState(false);
  const [confirmed, setConfirmed] = useState<ModelSelection>();
  const { terminalId, scope, sessionId, state } = target;

  const clear = useCallback(() => {
    request.current = null;
    setPending(undefined);
  }, []);
  useLayoutEffect(() => { latest.current = target; });
  useLayoutEffect(() => {
    clear();
    setConfirmed(undefined);
    agentWorking.current = false;
    return () => { request.current = null; };
  }, [terminalId, scope, state.isCurrent, state.docked, clear]);
  useLayoutEffect(() => {
    const pick = request.current;
    if (pick?.sessionId && pick.sessionId !== sessionId) clear();
    else if (pick) pick.sessionId = sessionId;
  }, [sessionId, clear]);

  const apply = useCallback(async (owner?: string) => {
    const entry = request.current;
    if (!entry || checking.current) return;
    const io = latest.current;
    const samePane = () => request.current === entry && entry.current() &&
      latest.current.sessionId === entry.sessionId;
    const available = () => samePane() && queueOwners.get(io.terminalId) === owner &&
      !agentWorking.current && !latest.current.busy() &&
      !latest.current.state.isPasting() && !latest.current.state.permissionBusy;
    if (!available() || (!owner && isTerminalActive(io.terminalId))) return;
    let attempted = false;
    checking.current = true;
    try {
      // Preflight without locking the composer while an editor is busy.
      // changeLive takes its own fresh sample before any keystroke.
      const screen = await io.read().catch(() => null);
      if (!screen || !available() || modelChangeBlock(io.cli, screen)) return;
      writing.current = true;
      setApplying(true);
      const step = entry.steps[0];
      const result = await changeLive(io.cli, step, { read: io.read,
        write: keys => { attempted = true; return io.write(keys); },
        current: available, observed: () => latest.current.liveModel });
      if (!samePane()) return;
      // A late owner change can cancel a read before or after a write.
      // Only a request known to have sent no bytes can be retried.
      if (typeof result === "object" || (result === "cancelled" && !attempted)) return;
      if (result !== "applied") {
        clear();
        io.onError(result === "rejected" ? "The CLI rejected this setting. Check Terminal for details."
          : result === "unsupported" ? "This CLI doesn’t support that live change. The pane is still running."
          : "The CLI hasn’t confirmed this change. Check Terminal before trying again.");
        return;
      }
      setConfirmed(step);
      useAppStore.getState().rememberComposerModel(io.cli, step.choice);
      io.state.setModel({ type: io.cli, args: step.args });
      if (step.kind === "model") io.onChange("Model changed to " + step.model.name);
      entry.steps.shift();
      if (!entry.steps.length) clear();
    } catch {
      if (samePane()) {
        clear();
        io.onError("Could not verify the model change. Check Terminal before trying again.");
      }
    } finally {
      checking.current = false;
      writing.current = false;
      setApplying(false);
    }
  }, [clear]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void apply(), 750);
    void apply();
    return () => window.clearInterval(timer);
  }, [pending, apply]);

  return {
    pending, applying, confirmed, apply,
    isApplying: () => writing.current,
    hasPending: () => !!request.current,
    observeWork: useCallback((working: boolean) => { agentWorking.current = working; }, []),
    followLive: useCallback(() => setConfirmed(undefined), []),
    cancel: () => { if (!writing.current) clear(); },
    select: (pick: ModelSelection) => {
      if (!state.isCurrent() || writing.current) return;
      request.current = { steps: modelSteps(target.cli, pick), current: state.isCurrent, sessionId };
      setPending(pick);
      target.onError("");
    },
  };
}

export type ModelSwitch = ReturnType<typeof usePendingModel>;
