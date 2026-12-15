import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComposerTarget } from "../components/ComposerPicker";
import type { ChatMessage } from "../lib/composer-turns";
import { inspectDialog } from "../lib/composer-dialog";
import { allowsPromptList } from "../lib/composer-permissions";
import { sessionPermission } from "../lib/session-permissions";
import { readDefaults } from "../lib/composer-launch";
import type { ModelDefaults } from "../lib/composer-models";
import { checkpoints, forgetQueue, queueOwners, saveQueue } from "../lib/queue-checkpoints";
import { activeQueue, dispatchTurn, newQueue, observeQueue, pauseQueue, queueRequest, receipt, resumeQueue, retryQueue, steeringRequest, withQueueNote,
  type PromptQueue, type QueueOptions } from "../lib/prompt-queue";
import { canSteer, deliver, failureBanner, idleQueueEditor, liveQueueReply, recoverFailure, steer, workingReceipt,
  type Frame, type QueueWriter } from "../lib/queue-transport";
import { useQueueAwake } from "./useQueueAwake";

interface Target extends Pick<ComposerTarget, "terminalType" | "terminalId" | "state" | "sessionId" | "backend"> {
  scope: string;
  read: () => Promise<Frame>;
  write: QueueWriter;
  busy: () => boolean;
  onSubmit: (text: string) => void;
}

function previous(target: Target) {
  try {
    return checkpoints(target.scope).find(({ pane, run }) =>
      run.sessionId && target.sessionId ? run.sessionId === target.sessionId : pane === target.terminalId)?.run ?? null;
  } catch { return null; }
}

const deliveryDelay = 90_000;
const unconfirmed = "Delivery unconfirmed. Check the terminal before retrying. No other prompts were sent.";

export function usePromptQueue(target: Target) {
  const { terminalId, scope, sessionId, state } = target;
  const [run, setRun] = useState<PromptQueue | null>(() => previous(target));
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const current = useRef(run);
  const latest = useRef(target);
  const binding = useRef(state.isCurrent);
  const banner = useRef<string | undefined>(undefined);
  const alive = useRef(false);
  const active = activeQueue(run);
  const power = useQueueAwake(active && run.awake ? run.id : undefined);

  // The driver only reads committed React props. Every asynchronous boundary
  // rechecks both the queue identity and the underlying PTY generation.
  useLayoutEffect(() => { latest.current = target; });
  useLayoutEffect(() => {
    alive.current = true;
    const saved = previous(latest.current);
    current.current = saved;
    setRun(saved);
    setError("");
    setNotice("");
    return () => {
      alive.current = false;
      queueOwners.delete(terminalId);
    };
  }, [scope, terminalId]);

  const commit = useCallback((value: PromptQueue | null) => {
    if (!alive.current) return false;
    let next = value;
    if (next) {
      try {
        saveQueue(scope, terminalId, next);
        setError("");
      } catch {
        const warning = "Could not save this checkpoint. Free local storage and resume.";
        setError(warning);
        next = pauseQueue(next, warning);
      }
    }
    if (activeQueue(next)) queueOwners.set(terminalId, next.id);
    else queueOwners.delete(terminalId);
    current.current = next;
    setRun(next);
    setNotice("");
    return next === value;
  }, [scope, terminalId]);

  useLayoutEffect(() => {
    const value = current.current;
    if (!value) return;
    if (activeQueue(value) && (!binding.current() || !allowsPromptList(state.permission)
        || (value.sessionId && sessionId !== value.sessionId))) {
      commit(pauseQueue(value, "Agent session changed. Check the pane before resuming."));
    } else if (sessionId && !value.sessionId && activeQueue(value)) {
      commit({ ...value, sessionId });
    }
  }, [commit, state.isCurrent, state.permission, sessionId]);

  const observe = useCallback((rows: readonly ChatMessage[], source: string, reset: boolean) => {
    const value = current.current;
    if (!value?.sent || value.ended || source !== latest.current.sessionId ||
        (value.sessionId && source !== value.sessionId)) return;
    // A replay starts with older user turns. Match the exact current receipt
    // before inspecting any of them, including after a reconnect.
    if (reset) {
      const first = rows.findIndex(row => row.role === "user" && row.text.trimStart().startsWith(receipt(value) + " "));
      rows = first >= 0 ? rows.slice(first) : rows.filter(row =>
        row.role === "assistant" && row.text.includes(receipt(value) + " "));
    }
    if (!rows.length) return;
    // Providers sometimes record an error as a public final answer instead
    // of drawing a separate terminal banner. Only accept it after our echo.
    const last = rows[rows.length - 1];
    if (last.role === "assistant" && last.phase === "final" && !last.text.includes(receipt(value))) {
      const users = rows.filter(row => row.role === "user");
      const ours = users.length ? users[users.length - 1].text.startsWith(receipt(value) + " ") : value.received;
      const failure = ours && failureBanner(last.text.split("\n").slice(0, 1));
      if (failure) {
        commit(recoverFailure(value, failure, Date.now()));
        return;
      }
    }
    const next = observeQueue(value, rows, Date.now(), latest.current.terminalType);
    if (next !== value) commit(next);
  }, [commit]);

  const activeId = active ? run.id : undefined;
  useEffect(() => {
    if (!activeId) return;
    let stopped = false;
    let timer: number;
    let idleSince = Date.now();
    let waitingForReply = 0;
    let preference: { note: string; mode: ModelDefaults["queuedMessages"] } | undefined;
    const valid = () => !stopped && alive.current && activeQueue(current.current)
      && current.current.id === activeId && binding.current()
      && allowsPromptList(latest.current.state.permission)
      && (!current.current.sessionId || current.current.sessionId === latest.current.sessionId);

    async function tick() {
      const value = current.current;
      if (!valid() || !value) return;
      const io = latest.current;
      const cli = io.terminalType;
      const now = Date.now();
      if (value.retryAt && value.retryAt > now) { idleSince = now; return; }
      const frame = await io.read().catch(() => null);
      if (!valid() || current.current !== value) return;
      if (!frame) {
        setNotice("Reconnecting to terminal…");
        return;
      }
      const problem = failureBanner(frame.lines);
      if (sessionPermission(cli, frame, io.state.launchedPermission) === "ask") {
        io.state.reportPermission("ask");
        commit(pauseQueue(value, "Permissions changed. Switch to Auto or Full access to resume."));
        return;
      }
      if (value.sent) {
        idleSince = now;
        const idle = idleQueueEditor(cli, frame);
        if (!idle) waitingForReply = 0;
        if (inspectDialog(frame.lines, cli).kind !== "none") {
          setNotice("Waiting for your response in the terminal");
          return;
        }
        if (!value.received && workingReceipt(value, frame)) {
          commit({ ...value, received: true });
          return;
        }
        if (problem && problem !== banner.current && idle) {
          banner.current = problem;
          commit(recoverFailure(value, problem, now));
          return;
        }
        const note = steeringRequest(value);
        if (note && cli === "agy" && io.sessionId && io.backend !== "ssh" && preference?.note !== note) {
          const defaults = await readDefaults(cli, io.backend);
          if (!valid() || current.current !== value) return;
          preference = { note, mode: defaults?.queuedMessages };
        }
        if (note && io.sessionId && io.backend !== "ssh" && !io.busy() && !io.state.isPasting() && canSteer(cli, frame, preference?.mode)) {
          const steering = value.sentNotes ?? 0;
          if (!commit({ ...value, steering })) return;
          const same = () => valid() && current.current?.steering === steering && receipt(current.current) === receipt(value);
          const delivered = await steer(cli, note, { current: same, read: io.read, write: io.write }, preference?.mode);
          if (!same()) return;
          if (delivered === "review") {
            commit(pauseQueue(current.current!, "Check the note in Terminal. The agent input changed before submission."));
          } else if (delivered !== "sent") {
            commit({ ...current.current!, steering: undefined });
          }
          return;
        }
        // Give the local transcript time to finish writing after the editor
        // returns. A terminal capture can contain hard-wrapped paths and
        // commands even when the complete answer is just one poll away.
        if (idle) waitingForReply ||= now;
        if (io.backend === "ssh" || !io.sessionId || (idle && now - waitingForReply >= 3500)) {
          const reply = liveQueueReply(value, cli, frame);
          if (reply) {
            const next = observeQueue(value, [reply], now, cli);
            if (next !== value) { commit(next); return; }
          }
        }
        if (!value.received && now - value.sent > deliveryDelay) {
          commit(pauseQueue(value, unconfirmed));
          return;
        }
        // A missing log entry never counts as success. Ask for the report
        // only after delivery was acknowledged and the editor stayed idle.
        if (idle && value.received && now - waitingForReply >= deliveryDelay) {
          commit(retryQueue(value, "Missing final reply", now + 1500, true));
          return;
        }
        setNotice("");
        return;
      }
      if (io.busy() || io.state.isPasting() || !idleQueueEditor(cli, frame)) {
        const blocked = inspectDialog(frame.lines, cli).kind !== "none";
        if (blocked) setNotice("Waiting for your response in the terminal");
        else if (now - idleSince > 90_000) commit(pauseQueue(value, "Could not verify an empty agent input. Check the terminal."));
        else setNotice("Waiting for an empty agent input…");
        return;
      }
      banner.current = problem;
      waitingForReply = 0;
      const text = queueRequest(value);
      const pending = dispatchTurn(value, now);
      if (!commit(pending)) return;
      const ticket = receipt(pending);
      const same = () => valid() && !!current.current?.sent && receipt(current.current) === ticket;
      const result = await deliver(cli, text, { read: io.read, write: io.write, current: same });
      if (!same()) return;
      // The user can add a note while the PTY is redrawing. Keep it on
      // every exit, including a failed transport or a late approval.
      const updated = current.current!;
      if (result === "sent") {
        io.onSubmit(value.prompts[value.results.length] ?? "Prompt list · Final verification");
      } else if (result === "busy") {
        commit({ ...value, notes: updated.notes });
      } else if (result === "failed") {
        commit(retryQueue(updated, "Terminal write failed", Date.now() + 5000));
      } else {
        commit(pauseQueue(updated, "Could not confirm the pasted input. Check the terminal before resuming."));
      }
    }
    const poll = async () => {
      try { await tick(); }
      catch {
        if (valid() && current.current) commit(pauseQueue(current.current, unconfirmed));
      }
      if (!stopped) timer = window.setTimeout(poll, current.current?.sent ? 1700 : 800);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [activeId, commit]);

  function arm(next: PromptQueue) {
    if (activeQueue(current.current) || !state.isCurrent() || state.permissionBusy || !allowsPromptList(state.permission)) return false;
    if ([...queueOwners.values()].includes(next.id)) {
      setError("This list is already running in another pane.");
      return false;
    }
    binding.current = state.isCurrent;
    return commit(next);
  }

  return {
    run, active, power, notice, error, observe,
    addNote: (text: string) => {
      const saved = current.current;
      if (!activeQueue(saved) || saved.id !== run?.id || !binding.current()
          || (saved.sessionId && saved.sessionId !== latest.current.sessionId)) {
        throw new Error("The run changed. Your message is still in the composer.");
      }
      return commit(withQueueNote(saved, text));
    },
    start: (prompts: string[], options: QueueOptions) => arm(newQueue(prompts, options, sessionId)),
    pause: () => {
      if (activeQueue(current.current))
        commit(pauseQueue(current.current, "Paused. The current agent turn can still finish."));
    },
    resume: () => {
      const saved = current.current;
      return !!saved && !saved.ended && arm(resumeQueue(saved, sessionId));
    },
    saved: () => checkpoints(scope).map(row => row.run),
    select: (saved: PromptQueue | null) => {
      if (activeQueue(current.current)) return;
      current.current = saved;
      setRun(saved);
      setError("");
      setNotice("");
    },
    forget: (id: string) => {
      if ([...queueOwners.values()].includes(id)) return;
      forgetQueue(scope, id);
      if (current.current?.id === id) { current.current = null; setRun(null); }
    },
  };
}

export type QueueController = ReturnType<typeof usePromptQueue>;
