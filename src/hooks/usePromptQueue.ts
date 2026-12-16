import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComposerTarget } from "../components/ComposerPicker";
import type { ChatMessage } from "../lib/composer-turns";
import type { ActivityUpdate } from "../lib/composer-activity";
import { queueWatch } from "../lib/queue-watch";
import { isTerminalActive } from "../lib/terminal-activity";
import { inspectDialog } from "../lib/composer-dialog";
import { sessionBinding, validSessionId } from "../lib/session-ownership";
import { paneSessionScope } from "../lib/session-dedup";
import { recoveredQueues } from "../lib/work-recovery";
import { liveBinding } from "../lib/session-probe";
import { loginPrompt } from "../lib/cli-login";
import { allowsPromptList } from "../lib/composer-permissions";
import { sessionPermission } from "../lib/session-permissions";
import { readDefaults } from "../lib/composer-launch";
import type { ModelChoice, ModelDefaults } from "../lib/composer-models";
import { checkpoints, folderInUse, forgetQueue, publishQueue, runningPane, saveQueue, watchQueues } from "../lib/queue-checkpoints";
import { acknowledgeQueue, activeQueue, attachNotes, blockMissingImages, dispatchTurn, missingQueueReply, nextNoteIndex, observeQueue, pauseQueue, queueItem,
  pauseInstruction, queueRequest, queueReplay, receipt, recoverInterruptedTurn, requestPause, requiresConversationChoice,
  resumeQueue, retryQueue, savedPause, steeringRequest, turnImages, withQueueNote,
  type PromptQueue } from "../lib/prompt-queue";
import { canSteer, deliver, failureBanner, idleQueueEditor, liveQueueReply, queueWorking, recoverFailure, steer, workingReceipt,
  type Frame, type QueueWriter } from "../lib/queue-transport";
import { useQueueAwake } from "./useQueueAwake";
import { addPaneNotification } from "../lib/pane-notifications";
import { blockerAlert, chooseRoutine, queueAlert, type QueueAlert } from "../lib/queue-events";
import { library } from "../lib/prompt-library";
import { trackPromptRun } from "../lib/prompt-activity";
import { runImages } from "../lib/prompt-library-db";
import { imagePaths } from "../lib/prompt-image-delivery";
import type { ModelSwitch } from "./usePendingModel";
import { checkpointTransition, finishCheckpoint, promptGit, sameProjectFolder } from "../lib/prompt-git";
import { incomingRun, takeRun, watchTransfers } from "../lib/prompt-run-transfer";
import { useRunWorkspace } from "./useRunWorkspace";

export interface QueueTarget extends Pick<ComposerTarget, "terminalType" | "terminalId" | "state" | "sessionId" | "backend"> {
  scope: string;
  workingDir: string;
  serverId?: string;
  read: () => Promise<Frame>;
  write: QueueWriter;
  busy: () => boolean;
  changes: ModelSwitch;
  model?: ModelChoice;
  brief: () => string | undefined;
  onSubmit: (text: string) => void;
}

function pauseBinding(pane: QueueTarget, run: PromptQueue) {
  if (!validSessionId(run.sessionId) || run.sessionId !== pane.sessionId || pane.serverId || pane.backend === "ssh") return;
  return sessionBinding(paneSessionScope(pane.terminalType, pane.workingDir, pane.backend, pane.serverId),run.sessionId);
}

function previous(target: QueueTarget) {
  try {
    const entries = checkpoints(target.scope).filter(({run,runningIn}) => !runningIn &&
      (!run.workspace?.isolated || (!run.workspace.dropped && sameProjectFolder(target.workingDir,run.workspace.path))));
    const paused = entries.find(({run}) => run.pausedSession && run.pausedSession === pauseBinding(target,run) &&
      recoveredQueues.get(run.pausedSession) === run.id);
    return paused?.run ?? entries.find(({pane,run}) =>
      run.workspace?.isolated || (run.sessionId && target.sessionId ? run.sessionId === target.sessionId : pane === target.terminalId))?.run ?? null;
  } catch { return null; }
}

const deliveryDelay = 90_000;
const unconfirmed = "Delivery unconfirmed. Check the terminal before retrying. No other prompts were sent.";

function notify(target: QueueTarget, event?: QueueAlert) {
  if (!event) return;
  const { terminalId, terminalType, workingDir, backend } = target;
  void addPaneNotification({
    terminalId, terminalType, workingDir, backend, title: "Prompt list",
    body: event.body, queueEvent: event.kind,
  }).catch(() => { /* Notification availability never gates the run. */ });
}

export function usePromptQueue(target: QueueTarget) {
  const { terminalId, scope, sessionId, state } = target;
  const [run, setRun] = useState<PromptQueue | null>(() => previous(target));
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [workingTurn, setWorkingTurn] = useState<string>();
  const current = useRef(run);
  const watch = useRef(queueWatch());
  const latest = useRef(target);
  const binding = useRef(state.isCurrent);
  const startingCheckpoint = useRef<string | undefined>(undefined);
  // Only a dispatch in this process can prove that a saved receipt belongs
  // to the current PTY. Session ids survive an application restart.
  const localTurn = useRef<string | undefined>(undefined);
  const reconnect = useRef<string | undefined>(undefined);
  const banner = useRef<string | undefined>(undefined);
  const alive = useRef(false);
  const active = activeQueue(run);
  const automatic = useRef(true);
  const power = useQueueAwake(active && run.awake ? run.id : undefined);

  // The driver only reads committed React props. Every asynchronous boundary
  // rechecks both the queue identity and the underlying PTY generation.
  useLayoutEffect(() => { latest.current = target; });
  useLayoutEffect(() => {
    alive.current = true;
    watch.current = queueWatch();
    localTurn.current = reconnect.current = undefined;
    setWorkingTurn(undefined);
    automatic.current = true;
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
    const intended = value && checkpointTransition(current.current, value);
    let next = intended;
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
    trackPromptRun(library, next?.workspace?.isolated
      ? { ...latest.current, workingDir: next.workspace.root } : latest.current, current.current, next);
    if (!manual) notify(latest.current, queueAlert(current.current, next));
    publishQueue(terminalId, next ?? undefined);
    current.current = next;
    setRun(next);
    setNotice("");
    return next === intended;
  }, [scope, terminalId]);

  useLayoutEffect(() => {
    const value = current.current;
    if (sessionId && automatic.current && !activeQueue(value)) {
      const matched = previous(latest.current);
      if (matched?.pausedSession && matched.pausedSession === pauseBinding(latest.current,matched) &&
          matched.id !== value?.id) { current.current = matched; setRun(matched); }
    }
    if (!value) return;
    if (activeQueue(value) && (!binding.current() || !allowsPromptList(state.permission)
        || (value.sessionId && sessionId !== value.sessionId)
        || (value.sourceSessionId && value.sourceSessionId === sessionId))) {
      commit(pauseQueue(value, "Agent session changed. Check the pane before resuming."));
    } else if (sessionId && !value.sessionId && activeQueue(value)) {
      commit({ ...value, sessionId });
    }
  }, [commit, state.isCurrent, state.permission, sessionId]);

  const observe = useCallback((rows: readonly ChatMessage[], source: string, reset: boolean,
    activity: readonly ActivityUpdate[] = [], backgroundRunning?: boolean) => {
    const value = current.current;
    if (!value || (!value.sent && !value.pauseRequested && !value.checkpoint) || value.ended || source !== latest.current.sessionId ||
        (value.sessionId && source !== value.sessionId)) return;
    // A replay starts with older user turns. Match the exact current receipt
    // before inspecting any of them, including after a reconnect.
    if (reset) rows = queueReplay(value, rows, latest.current.terminalType);
    const sameProcess = (localTurn.current === receipt(value) || !!value.checkpoint ||
      (!!value.pauseRequested && !value.sent)) && binding.current();
    watch.current.observe(value, latest.current.terminalType, rows, reset, activity, backgroundRunning, Date.now(), sameProcess);
    // The model picker also needs to know about a live turn without a
    // spinner, including after an unexpected loss of queue ownership.
    setWorkingTurn(watch.current.working(value) ? receipt(value) : undefined);
    if (!value.sent || !rows.length) return;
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
    watch.current.resetIdle();
    let prepared: { ticket: string; paths: string[] } | undefined;
    let failedImages: string | undefined;
    let pauseStatus = "";
    let verifiedCheckpoint: string | undefined;
    const waitingAlert = blockerAlert();
    let preference: { note: string; mode: ModelDefaults["queuedMessages"] } | undefined;
    const valid = () => !stopped && alive.current && activeQueue(current.current)
      && current.current.id === activeId && binding.current()
      && (!current.current.sourceSessionId || current.current.sourceSessionId !== latest.current.sessionId)
      && allowsPromptList(latest.current.state.permission)
      && (!current.current.sessionId || current.current.sessionId === latest.current.sessionId);

    async function tick() {
      const value = current.current;
      if (!valid() || !value) return;
      const io = latest.current;
      const cli = io.terminalType;
      const now = Date.now();
      if (!value.checkpoint && !value.pauseRequested && value.retryAt && value.retryAt > now) { idleSince = now; return; }
      const frame = await io.read().catch(() => null);
      if (!valid() || current.current !== value) return;
      if (!frame) {
        idleSince = now;
        watch.current.resetIdle();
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
        watch.current.resetIdle();
        const same = () => valid() && current.current === value && !io.busy() && !io.state.isPasting();
        if (!value.pauseRequested && dialog.kind === "question" && value.sent && value.received &&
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
        setNotice(io.state.chat && dialog.kind.startsWith("codex-")
          ? "Waiting for your response in Chat" : "Waiting for your response in the terminal");
        return;
      }
      waitingAlert(false, now);
      const working = queueWorking(cli, frame) || watch.current.working(value);
      if (value.checkpoint && value.workspace) {
        if (working || !frame.bottom) { setNotice("Waiting for the agent to finish…"); return; }
        idleSince = now;
        try {
          setNotice("Saving changes…");
          const workspace = await promptGit(value.workspace.root,value,"finish",value.checkpoint.item);
          if (valid() && current.current?.checkpoint === value.checkpoint)
            commit(finishCheckpoint(current.current,workspace));
        } catch (e) {
          if (valid() && current.current) commit(pauseQueue(current.current,"Could not save changes. " + String(e)));
        }
        return;
      }
      if (value.pauseRequested && !value.sent) {
        // A public result or handoff was saved. Don't release ownership
        // while a tool is still running or the editor has not returned.
        const settled = !working && !io.busy() && !io.state.isPasting() && idleQueueEditor(cli,frame);
        if (watch.current.idleFor(value,settled,now) >= 3000) commit(savedPause(value,pauseBinding(io,value)), true);
        else setNotice(working ? "Waiting for the agent to stop…" : "Waiting for an empty terminal input. Check Terminal.");
        return;
      }
      if (value.sent) {
        idleSince = now;
        const idle = !working && idleQueueEditor(cli, frame);
        const quiet = watch.current.idleFor(value, idle && !isTerminalActive(io.terminalId), now);
        if (!value.received && workingReceipt(value, frame, cli)) {
          commit(acknowledgeQueue(value));
          return;
        }
        if (problem && problem !== banner.current && idle) {
          banner.current = problem;
          commit(recoverFailure(value, problem, now));
          return;
        }
        const stopping = value.pauseRequested && value.received && !pauseStatus && value.mode !== "report";
        const note = stopping ? pauseInstruction(value) : steeringRequest(value);
        if (note && cli === "agy" && io.sessionId && io.backend !== "ssh" && preference?.note !== note) {
          const defaults = await readDefaults(cli, io.backend);
          if (!valid() || current.current !== value) return;
          preference = { note, mode: defaults?.queuedMessages };
        }
        if (note && io.sessionId && io.backend !== "ssh" && !io.busy() && !io.state.isPasting() && canSteer(cli, frame, preference?.mode, !!stopping)) {
          if (stopping) {
            const binding = pauseBinding(io,value);
            if (!binding || liveBinding(io.terminalId) !== binding) {
              setNotice("Waiting for the CLI to verify the original conversation.");
              return;
            }
            const same = () => valid() && liveBinding(io.terminalId) === binding && !!current.current?.pauseRequested && !!current.current.sent &&
              receipt(current.current) === receipt(value);
            const result = await steer(cli, note, { current: same, read: io.read, write: io.write }, preference?.mode, true);
            if (!same()) return;
            pauseStatus = result === "sent" ? "Asked the agent to stop at a safe point. Waiting for confirmation…"
              : result === "review" ? "Check Terminal for an unsent pause request. Waiting for this turn to finish…"
              : "Waiting for the current turn to finish…";
            setNotice(pauseStatus);
            return;
          }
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
        if (idle && (io.backend === "ssh" || !io.sessionId || quiet >= 3500)) {
          const reply = liveQueueReply(value, cli, frame);
          if (reply) {
            const next = observeQueue(value, [reply], now, cli);
            if (next !== value) { commit(next); return; }
          }
        }
        if (value.pauseRequested) {
          if (quiet >= deliveryDelay) {
            // No verified reply. Keep the item unfinished so Resume can
            // inspect it, and never inject a report retry while pausing.
            if (value.received) commit(pauseQueue(recoverInterruptedTurn(value),
              "Progress saved. No final report was received. Resume will check unfinished work."), true);
            else commit(pauseQueue(value, unconfirmed));
          } else setNotice(pauseStatus || "Progress saved. Waiting for the current turn to finish…");
          return;
        }
        if (reconnect.current === receipt(value)) {
          // A fresh PTY can replay the previous user echo and an unfinished
          // turn. Give the transcript and live editor time to reconcile.
          if (quiet >= 6000) commit(recoverInterruptedTurn(value));
          else setNotice("Checking the previous turn before continuing…");
          return;
        }
        if (!value.received && quiet >= deliveryDelay) {
          commit(pauseQueue(value, unconfirmed));
          return;
        }
        // A missing log entry never counts as success. Ask for the report
        // only after delivery was acknowledged and the editor stayed idle.
        if (value.received && quiet >= deliveryDelay) {
          commit(missingQueueReply(value, now));
          return;
        }
        setNotice("");
        return;
      }
      if (working || !frame.bottom) {
        idleSince = now;
        setNotice(working ? "Waiting for the current agent turn to finish…" : "Waiting for the live terminal view…");
        return;
      }
      if (io.busy() || io.state.isPasting() || !idleQueueEditor(cli, frame)) {
        if (now - idleSince > 90_000) commit(pauseQueue(value, "Could not verify an empty agent input. Check the terminal."));
        else setNotice("Waiting for an empty agent input…");
        return;
      }
      // The queue is the only writer between turns. Apply the latest
      // choice before the next task and read a new frame on the next tick.
      if (io.changes.hasPending()) {
        await io.changes.apply(value.id);
        idleSince = Date.now();
        return;
      }
      if (value.workspace && (value.workspace.activeItem == null || verifiedCheckpoint !== value.workspace.revision)) {
        const item = queueItem(value);
        try {
          startingCheckpoint.current = value.id;
          setNotice("Preparing checkpoint…");
          const workspace = await promptGit(value.workspace.root,value,"begin",item);
          if (workspace.activeItem !== item) throw new Error("The new checkpoint did not match this task.");
          if (valid() && current.current) {
            verifiedCheckpoint = workspace.revision;
            commit({ ...current.current, workspace });
          }
        } catch (e) {
          if (valid() && current.current) commit(pauseQueue(current.current,"Could not start checkpoint. " + String(e)));
        } finally {
          if (startingCheckpoint.current === value.id) startingCheckpoint.current = undefined;
        }
        idleSince = Date.now();
        return;
      }
      banner.current = problem;
      watch.current.resetIdle();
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
          if (current.current !== value || io.busy() || io.state.isPasting() || io.changes.hasPending()) return;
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
      localTurn.current = ticket;
      const same = () => valid() && !!current.current?.sent && receipt(current.current) === ticket;
      // Suppress a first paste if Pause won the race with read(). Finish
      // verifying a paste already in flight so it cannot strand a draft.
      let deferred = false;
      const result = await deliver(cli, text, { read: io.read, current: same,
        write: keys => {
          if (keys !== "\r" && (current.current?.pauseRequested || io.changes.hasPending())) {
            deferred = true;
            return false;
          }
          return io.write(keys);
        } });
      if (!same()) return;
      // The user can add a note while the PTY is redrawing. Keep it on
      // every exit, including a failed transport or a late approval.
      const updated = current.current!;
      if (result === "sent" || updated.received) {
        io.onSubmit(value.prompts[queueItem(value)] ?? "Prompt list · Final verification");
      } else if (updated.pauseRequested && (result === "busy" || result === "failed")) {
        commit(requestPause(attachNotes(value, updated.notes),pauseBinding(io,value)), true);
      } else if (result === "busy" || deferred) {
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
    if (next.workspace && (next.workspace.dropped || next.workspace.merged ||
        !sameProjectFolder(next.workspace.path,latest.current.workingDir))) return false;
    if (next.sourceSessionId && sessionId === next.sourceSessionId) return false;
    if (next.workspace && folderInUse(next.workspace.path)) {
      setError("Another list is using this folder. Use an isolated worktree or wait for it to finish.");
      return false;
    }
    if (runningPane(next.id)) {
      setError("This list is already running in another pane.");
      return false;
    }
    automatic.current = false;
    binding.current = state.isCurrent;
    return commit(next);
  }

  const savedRuns = useCallback(() => checkpoints(scope), [scope]);
  const workspace = useRunWorkspace(target,run,current,latest,commit,arm);
  const incoming = useSyncExternalStore(watchTransfers, () => incomingRun(terminalId));
  useEffect(() => {
    if (!incoming || (incoming.start && !state.ready)) return;
    const candidate = takeRun(terminalId, target.workingDir, incoming);
    if (!candidate || activeQueue(current.current) || runningPane(candidate.id)) return;
    if (incoming.start) {
      if (candidate.sourceSessionId && candidate.sourceSessionId === sessionId) {
        setError("The new pane still belongs to the original conversation. No prompt was sent.");
        return;
      }
      if (candidate.sent) reconnect.current = receipt(candidate);
      if (!arm({ ...candidate, sessionId })) setError("Check the new pane and its Auto or Full access setting before resuming.");
    } else {
      automatic.current = false;
      current.current = candidate;
      setRun(candidate);
      setError("");
      setNotice("");
    }
  }, [incoming, state.ready, terminalId, sessionId, target.workingDir]);
  return {
    run, active, power, notice, error, observe,
    probe: workspace.probe, start: workspace.start, review: workspace.review,
    preview: workspace.preview, requestChanges: workspace.requestChanges, away: workspace.away,
    projectDirectory: run?.workspace?.isolated ? run.workspace.root : target.workingDir,
    replayTurn: active && run.sent && reconnect.current === receipt(run) ? reconnect.current : undefined,
    turnWorking: !!run?.sent && run.sessionId === sessionId && workingTurn === receipt(run) && binding.current(),
    addNote: (text: string, item?: number) => {
      const saved = current.current;
      if (!activeQueue(saved) || saved.id !== run?.id || !binding.current()
          || (saved.sessionId && saved.sessionId !== latest.current.sessionId)) {
        throw new Error("The run changed. Your note is still in the text field.");
      }
      return commit(withQueueNote(saved, text, item));
    },
    pause: () => {
      const saved = current.current;
      if (activeQueue(saved) && !saved.pauseRequested)
        commit(startingCheckpoint.current === saved.id ? { ...saved, pauseRequested:true } :
          requestPause(saved,pauseBinding(latest.current,saved),watch.current.inventory(saved)), true);
    },
    differentConversation: !!run && !workspace.away && (requiresConversationChoice(run, sessionId) ||
      (!!run.pausedSession && run.pausedSession !== pauseBinding(target,run))),
    resume: (confirmed = false) => {
      const saved = current.current;
      if (!saved || saved.ended || saved !== run || latest.current.sessionId !== sessionId || !state.isCurrent()) return false;
      if (workspace.away) {
        void workspace.open().catch(e => setError(String(e)));
        return false;
      }
      if ((requiresConversationChoice(saved, sessionId) ||
          (saved.pausedSession && saved.pausedSession !== pauseBinding(latest.current,saved))) && !confirmed) return false;
      if (saved.pausedSession && !confirmed) {
        if (liveBinding(terminalId) !== saved.pausedSession) {
          setNotice("Waiting for this CLI to confirm its conversation.");
          return false;
        }
        try {
          const stored = savedRuns().find(item => item.run.id === saved.id);
          if (!stored || stored.runningIn || JSON.stringify(stored.run) !== JSON.stringify(saved)) {
            setError("The saved prompt list changed. Reopen it before resuming.");
            return false;
          }
        } catch { setError("Could not verify the saved prompt list."); return false; }
      }
      const next = resumeQueue(saved, sessionId, Date.now(), confirmed);
      reconnect.current = next.sent && (localTurn.current !== receipt(next) || !binding.current())
        ? receipt(next) : undefined;
      return arm(next);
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
      automatic.current = false;
      current.current = saved;
      setRun(saved);
      setError("");
      setNotice("");
    },
    forget: async (id: string) => {
      if (runningPane(id)) return;
      const saved = savedRuns().find(row => row.run.id === id)?.run;
      if (saved?.workspace?.isolated && !saved.workspace.dropped)
        throw new Error("Discard the isolated worktree before deleting its review history.");
      forgetQueue(scope, id);
      if (current.current?.id === id) { current.current = null; setRun(null); }
      if (saved?.imageIds) await runImages.remove(id);
    },
  };
}

export type QueueController = ReturnType<typeof usePromptQueue>;
