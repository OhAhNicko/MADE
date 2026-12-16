import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComposerTarget } from "../components/ComposerPicker";
import type { ChatMessage } from "../lib/composer-turns";
import { inspectDialog } from "../lib/composer-dialog";
import { loginPrompt } from "../lib/cli-login";
import { allowsPromptList } from "../lib/composer-permissions";
import { sessionPermission } from "../lib/session-permissions";
import { readDefaults } from "../lib/composer-launch";
import type { ModelDefaults } from "../lib/composer-models";
import { checkpoints, forgetQueue, publishQueue, runningPane, saveQueue, watchQueues } from "../lib/queue-checkpoints";
import { acknowledgeQueue, activeQueue, attachNotes, blockMissingImages, dispatchTurn, missingQueueReply, newQueue, nextNoteIndex, observeQueue, pauseQueue, queueItem,
  queueRequest, queueReplay, receipt, requiresConversationChoice, resumeQueue, retryQueue, steeringRequest, turnImages, withQueueNote,
  type PromptQueue, type QueueOptions } from "../lib/prompt-queue";
import { canSteer, deliver, failureBanner, idleQueueEditor, liveQueueReply, recoverFailure, steer, workingReceipt,
  type Frame, type QueueWriter } from "../lib/queue-transport";
import { useQueueAwake } from "./useQueueAwake";
import { addPaneNotification } from "../lib/pane-notifications";
import { blockerAlert, chooseRoutine, queueAlert, type QueueAlert } from "../lib/queue-events";
import { library } from "../lib/prompt-library";
import { trackPromptRun } from "../lib/prompt-activity";
import { validImages, type PromptImage } from "../lib/prompt-images";
import { runImages } from "../lib/prompt-library-db";
import { imagePaths } from "../lib/prompt-image-delivery";

interface Target extends Pick<ComposerTarget, "terminalType" | "terminalId" | "state" | "sessionId" | "backend"> {
  scope: string;
  workingDir: string;
  serverId?: string;
  read: () => Promise<Frame>;
  write: QueueWriter;
  busy: () => boolean;
  onSubmit: (text: string) => void;
}

function previous(target: Target) {
  try {
    return checkpoints(target.scope).find(({ pane, run, runningIn }) => !runningIn &&
      (run.sessionId && target.sessionId ? run.sessionId === target.sessionId : pane === target.terminalId))?.run ?? null;
  } catch { return null; }
}

const deliveryDelay = 90_000;
const unconfirmed = "Delivery unconfirmed. Check the terminal before retrying. No other prompts were sent.";

function notify(target: Target, event?: QueueAlert) {
  if (!event) return;
  const { terminalId, terminalType, workingDir, backend } = target;
  void addPaneNotification({
    terminalId, terminalType, workingDir, backend, title: "Prompt list",
    body: event.body, queueEvent: event.kind,
  }).catch(() => { /* Notification availability never gates the run. */ });
}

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
    const unsubscribe = watchQueues((id, pane) => {
      // Another pane resumed or deleted a checkpoint currently on display.
      // A stale local copy must never overwrite that pane's newer results.
      if (pane === terminalId || id !== current.current?.id || activeQueue(current.current)) return;
      current.current = null;
      setRun(null);
    });
    return () => {
      alive.current = false;
      unsubscribe();
      publishQueue(terminalId);
    };
  }, [scope, terminalId]);

  const commit = useCallback((value: PromptQueue | null, manual = false) => {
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
    trackPromptRun(library, latest.current, current.current, next);
    if (!manual) notify(latest.current, queueAlert(current.current, next));
    publishQueue(terminalId, next ?? undefined);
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
    if (reset) rows = queueReplay(value, rows, latest.current.terminalType);
    if (!rows.length) return;
    // Providers sometimes record an error as a public final answer instead
    // of drawing a separate terminal banner. Only accept it after our echo.
    const last = rows[rows.length - 1];
    if (last.role === "assistant" && (last.phase === "final" || last.phase === "candidate") &&
        !last.text.includes(receipt(value))) {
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
    let prepared: { ticket: string; paths: string[] } | undefined;
    let failedImages: string | undefined;
    const waitingAlert = blockerAlert();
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
      const dialog = inspectDialog(frame.lines, cli);
      if (dialog.kind !== "none" || loginPrompt(cli, frame.lines, true)) {
        idleSince = now;
        waitingForReply = 0;
        const same = () => valid() && current.current === value && !io.busy() && !io.state.isPasting();
        if (dialog.kind === "question" && value.sent && value.received &&
            !value.choices?.some(c => c.item === queueItem(value) && c.question === dialog.question)) {
          const choice = await chooseRoutine(cli, frame, queueItem(value),
            { current: same, read: io.read, write: io.write });
          if (!same()) return;
          if (choice) {
            waitingAlert(false, now);
            commit({ ...value, choices: [...(value.choices ?? []), choice] });
            return;
          }
        }
        notify(io, waitingAlert(true, now));
        setNotice("Waiting for your response in the terminal");
        return;
      }
      waitingAlert(false, now);
      if (value.sent) {
        idleSince = now;
        const idle = idleQueueEditor(cli, frame);
        if (!idle) waitingForReply = 0;
        if (!value.received && workingReceipt(value, frame)) {
          commit(acknowledgeQueue(value));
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
          const steering = nextNoteIndex(value);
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
          commit(missingQueueReply(value, now));
          return;
        }
        setNotice("");
        return;
      }
      if (io.busy() || io.state.isPasting() || !idleQueueEditor(cli, frame)) {
        if (now - idleSince > 90_000) commit(pauseQueue(value, "Could not verify an empty agent input. Check the terminal."));
        else setNotice("Waiting for an empty agent input…");
        return;
      }
      banner.current = problem;
      waitingForReply = 0;
      const expected = turnImages(value);
      let text: string;
      if (expected.length) {
        const key = receipt(value);
        const stillHere = () => valid() && current.current !== null && receipt(current.current) === key &&
          latest.current.scope === io.scope && latest.current.terminalId === io.terminalId;
        try {
          if (prepared?.ticket !== key) {
            setNotice("Preparing images for prompt " + (queueItem(value) + 1) + "…");
            const paths = await imagePaths(value.id, queueItem(value), expected, io, stillHere);
            if (!paths || !stillHere()) return;
            prepared = { ticket: key, paths };
          }
          // A note may have arrived while preparing the files. Rebuild the
          // request on the next tick without uploading them a second time.
          if (current.current !== value || io.busy() || io.state.isPasting()) return;
          text = queueRequest(value, prepared.paths);
        } catch {
          if (!stillHere() || current.current !== value) return;
          if (failedImages === key) commit(blockMissingImages(value, Date.now()));
          else {
            failedImages = key;
            prepared = undefined;
            setNotice("Retrying image preparation…");
          }
          return;
        }
      } else text = queueRequest(value);
      const pending = dispatchTurn(value, Date.now());
      if (!commit(pending)) return;
      const ticket = receipt(pending);
      const same = () => valid() && !!current.current?.sent && receipt(current.current) === ticket;
      const result = await deliver(cli, text, { read: io.read, write: io.write, current: same });
      if (!same()) return;
      // The user can add a note while the PTY is redrawing. Keep it on
      // every exit, including a failed transport or a late approval.
      const updated = current.current!;
      if (result === "sent") {
        io.onSubmit(value.prompts[queueItem(value)] ?? "Prompt list · Final verification");
      } else if (result === "busy") {
        commit(attachNotes(value, updated.notes));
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
    if (activeQueue(current.current) || latest.current.busy() || !state.isCurrent() || state.isPasting()
      || state.permissionBusy || !allowsPromptList(state.permission)) return false;
    if (runningPane(next.id)) {
      setError("This list is already running in another pane.");
      return false;
    }
    binding.current = state.isCurrent;
    return commit(next);
  }

  const savedRuns = useCallback(() => checkpoints(scope), [scope]);
  return {
    run, active, power, notice, error, observe,
    addNote: (text: string, item?: number) => {
      const saved = current.current;
      if (!activeQueue(saved) || saved.id !== run?.id || !binding.current()
          || (saved.sessionId && saved.sessionId !== latest.current.sessionId)) {
        throw new Error("The run changed. Your note is still in the text field.");
      }
      return commit(withQueueNote(saved, text, item));
    },
    start: async (prompts: string[], options: QueueOptions, images?: PromptImage[][]) => {
      const next = newQueue(prompts, options, sessionId);
      if (!images) return arm(next);
      if (!validImages(images, prompts.length)) throw new Error("Check the prompt images before starting.");
      next.imageIds = images.map(row => row.map(image => image.id));
      await runImages.save(next.id, images);
      if (alive.current && latest.current.scope === scope && latest.current.sessionId === sessionId &&
          latest.current.terminalId === terminalId && allowsPromptList(latest.current.state.permission) && arm(next)) return true;
      // When checkpoint storage failed, the paused in-memory run still
      // owns the attachments and can resume after the user frees space.
      if (current.current?.id !== next.id) await runImages.remove(next.id);
      return false;
    },
    pause: () => {
      if (activeQueue(current.current))
        commit(pauseQueue(current.current, "Paused. The current agent turn can still finish."), true);
    },
    differentConversation: !!run && requiresConversationChoice(run, sessionId),
    resume: (confirmed = false) => {
      const saved = current.current;
      if (!saved || saved.ended || saved !== run || latest.current.sessionId !== sessionId || !state.isCurrent()) return false;
      if (requiresConversationChoice(saved, sessionId) && !confirmed) return false;
      return arm(resumeQueue(saved, sessionId, Date.now(), confirmed));
    },
    saved: savedRuns,
    select: (snapshot: PromptQueue | null) => {
      if (activeQueue(current.current)) return;
      // The pane may have finished, moved or closed since this row rendered.
      // Never arm the driver by mounting a stale active snapshot.
      let saved: PromptQueue | null = null;
      if (snapshot) {
        try {
          const entry = savedRuns().find(row => row.run.id === snapshot.id);
          if (!entry || entry.runningIn || activeQueue(entry.run)) return;
          saved = entry.run;
        } catch { setError("Could not read the saved run."); return; }
      }
      current.current = saved;
      setRun(saved);
      setError("");
      setNotice("");
    },
    forget: async (id: string) => {
      if (runningPane(id)) return;
      const hasImages = savedRuns().some(row => row.run.id === id && row.run.imageIds);
      forgetQueue(scope, id);
      if (current.current?.id === id) { current.current = null; setRun(null); }
      if (hasImages) await runImages.remove(id);
    },
  };
}

export type QueueController = ReturnType<typeof usePromptQueue>;
