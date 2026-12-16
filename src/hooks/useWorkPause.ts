import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComposerTarget } from "../components/ComposerPicker";
import type { QueueController } from "./usePromptQueue";
import type { ChatMessage } from "../lib/composer-turns";
import { readDefaults } from "../lib/composer-launch";
import { deliver, idleQueueEditor, queueWorking, steer, type Frame, type QueueWriter } from "../lib/queue-transport";
import { inspectDialog } from "../lib/composer-dialog";
import { loginPrompt } from "../lib/cli-login";
import { isTerminalActive } from "../lib/terminal-activity";
import { sessionBinding, validSessionId } from "../lib/session-ownership";
import { paneSessionScope } from "../lib/session-dedup";
import { allowsPromptList } from "../lib/composer-permissions";
import { queueOwners } from "../lib/queue-checkpoints";
import { registerWork } from "../lib/work-registry";
import type { WorkCounts } from "../lib/work-handoff";
import { pauseHandoff, pausePrompt, quietWindow, resumePrompt, resumeReceived, type WorkView } from "../lib/work-pause";
import { changeCheckpoint, checkpoint, readCheckpoint } from "../lib/work-checkpoint";
import { watchLiveSessions, liveBinding, refreshPaneSession } from "../lib/session-probe";
import { readPromptImages } from "../lib/prompt-image-delivery";
import type { SavedOwner } from "../lib/work-recovery";
import { AI_CLI_LABEL, isAiCli } from "../lib/cli-catalog";

type Target = Pick<ComposerTarget, "terminalId" | "terminalType" | "state" | "backend" | "sessionId"> & {
  workingDir: string;
  serverId?: string;
  visible: boolean;
  running: boolean;
  workers: boolean;
  inventory: WorkCounts;
  ready: boolean;
  blocked: boolean;
  draftPending: boolean;
  checkTranscript: () => Promise<boolean>;
  rows: ChatMessage[];
  queue: QueueController;
  read: () => Promise<Frame>;
  write: QueueWriter;
};

type Operation = { token: string; expected?: WorkCounts; phase: "pausing" | "resuming" | "paused" | "review"; detail?: string };

export function useWorkPause(target: Target) {
  const { terminalId: id, terminalType: cli, backend, serverId, workingDir, state, sessionId, queue, visible } = target;
  const session = useMemo(() => validSessionId(sessionId) && !serverId && backend !== "ssh"
    ? sessionBinding(paneSessionScope(cli, workingDir, backend, serverId), sessionId) : "",
    [cli, sessionId, workingDir, backend, serverId]);
  const binding = useSyncExternalStore(watchLiveSessions, () => liveBinding(id));
  const verified = !!session && binding === session;
  const [operation, setOperation] = useState<Operation>();
  const [hiddenWork, setHiddenWork] = useState(false);
  const latest = useRef(target);
  const generation = useRef(0);
  const locked = useRef(false);
  useLayoutEffect(() => { latest.current = target; });

  useLayoutEffect(() => {
    const tag = ++generation.current;
    locked.current = false;
    setOperation(undefined);
    setHiddenWork(false);
    if (session && state.ready) void readCheckpoint(session).then(saved => {
      if (!saved || generation.current !== tag) return;
      refreshPaneSession(id);
      setOperation(saved.pending ? {token:saved.token,phase:"review",detail:"Previous resume unconfirmed. Check the conversation before continuing."}
        : {token:saved.token,phase:"paused"});
    }).catch(() => { /* An unreadable record can never authorize a resume. */ });
    return () => { generation.current++; };
  }, [session,id,state.isCurrent,state.ready]);

  // Hidden tabs stop the ordinary screen poll. Check their live CLI without
  // focusing the pane or loading every dormant conversation on each tick.
  useEffect(() => {
    if (visible || !state.ready || !isAiCli(cli) || queue.active) {
      setHiddenWork(false);
      return;
    }
    let cancelled = false;
    let timer: number;
    async function check() {
      const frame = await latest.current.read().catch(() => null);
      if (cancelled) return;
      // A trailing activity badge can outlive a verified queue stop.
      // Let the live editor take precedence when a handoff has been saved.
      const saved = latest.current.queue.run?.pausedSession || operation?.phase === "paused";
      setHiddenWork((!saved && isTerminalActive(id)) || !!frame &&
        (queueWorking(cli,frame) || inspectDialog(frame.lines,cli).kind !== "none" || loginPrompt(cli,frame.lines,true)));
      timer = window.setTimeout(check, 2500);
    }
    void check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [visible, id, cli, state.ready, state.isCurrent, queue.active, operation?.phase]);

  const handoff = operation && pauseHandoff(target.rows,cli,operation.token,operation.expected);
  const run = queue.run;
  const queueSaved = !!session && !!run?.paused && run.pausedSession === session && !queue.differentConversation && !queue.error;
  const active = (visible ? target.running : hiddenWork) || target.workers;
  const available = verified && state.ready && !target.blocked && target.ready;
  const unsafeList = !!run?.paused && !run.ended && !queueSaved && !queue.differentConversation;
  const tracking = operation?.phase === "pausing" || operation?.phase === "resuming" || (!visible && (hiddenWork || target.workers || (!target.ready && (!!operation || queueSaved))));
  const isList = queue.active || ((queueSaved || unsafeList) && !operation && !active);
  const phase: WorkView["phase"] = isList
    ? queue.active ? run?.pauseRequested ? "pausing" : "running" : unsafeList ? "review" : "paused"
    : operation?.phase === "paused" ? handoff && target.ready && !active ? "paused" : active ? "running" : "idle"
    : operation?.phase ?? (active ? "running" : "idle");
  const label = (workingDir.split(/[\\/]/).filter(Boolean).pop() || workingDir) + " · " +
    (isAiCli(cli) ? AI_CLI_LABEL[cli] : cli) + (isList ? " · Prompt list" : "");
  const detail = !verified && phase !== "idle"
    ? serverId || backend === "ssh" ? "Remote work needs manual review." : "Waiting for the CLI to verify this conversation."
    : isList ? queue.error || queue.notice || run?.paused : operation?.detail || (phase === "paused" ? handoff : undefined);
  const view: WorkView = { id, label, session, phase, detail, draft:target.draftPending, queue: isList ? run?.id : undefined,
    canPause: phase === "running" && (queue.active || available),
    canResume: phase === "paused" && available && (!isList || allowsPromptList(state.permission)) };

  function current() {
    return state.isCurrent() && latest.current.sessionId === sessionId && latest.current.terminalId === id &&
      (!session || liveBinding(id) === session);
  }
  async function idle() {
    if (phase === "idle") {
      // Re-read even an apparently idle background pane before closing.
      // Its activity badge may not have observed a newly started turn yet.
      const t = latest.current;
      if (!t.state.ready || !t.state.isCurrent() || t.blocked || t.draftPending || t.workers || t.state.isPasting()) return false;
      const frame = await t.read().catch(() => null);
      return !!frame && t.state.isCurrent() && !queueOwners.has(id) && idleQueueEditor(cli,frame);
    }
    if (!current() || !session || !latest.current.ready || !await latest.current.checkTranscript()) return false;
    const frame = await latest.current.read().catch(() => null);
    const t = latest.current;
    if (!current() || t.workers || t.blocked || t.state.isPasting() || t.state.permissionBusy ||
        t.queue.active || queueOwners.has(id) || !frame || !idleQueueEditor(cli,frame)) return false;
    if (isList) {
      // Read back the saved run. An in-memory pause can outlive a failed
      // storage write, a deleted checkpoint, or another pane taking over.
      const saved = t.queue.saved().find(item => item.run.id === run?.id);
      return !!saved && !saved.runningIn && saved.run.pausedSession === session &&
        JSON.stringify(saved.run) === JSON.stringify(run) && !!saved.run.paused && !saved.run.sent;
    }
    return !!operation && !!pauseHandoff(t.rows,cli,operation.token,operation.expected) && await checkpoint(session) === operation.token && current();
  }

  async function snapshot(): Promise<SavedOwner> {
    if (phase !== "paused" || latest.current.draftPending || !await idle()) throw new Error("Pause is no longer verified.");
    if (isList && run) {
      // Images live separately in the prompt library. Verify their exact
      // references before declaring this queue recoverable after a restart.
      for (const [index,ids] of (run.imageIds ?? []).entries()) {
        if (ids.length) await readPromptImages(run.id,index,ids);
      }
      return {id,session,queue:{scope:JSON.stringify([workingDir,backend,serverId,cli]),run}};
    }
    if (!operation || !handoff) throw new Error("Missing conversation handoff.");
    return {id,session,token:operation.token};
  }

  async function send(resume: boolean) {
    if (locked.current || !current() || (resume ? !view.canResume : !view.canPause)) return;
    if (isList && !resume) { queue.pause(); return; }
    locked.current = true;
    const tag = ++generation.current;
    const token = resume && operation ? operation.token : "MP-" + crypto.randomUUID().replace(/-/g,"").slice(0,16);
    const expected = resume ? operation?.expected : target.inventory;
    const valid = () => tag === generation.current && current();
    const writable = () => valid() && !latest.current.blocked && !latest.current.state.permissionBusy &&
      !latest.current.state.isPasting() && !queueOwners.has(id);
    const fail = (detail: string) => {
      if (!valid()) return;
      locked.current = false;
      setOperation({token,expected,phase:"review",detail});
    };
    try {
      if (isList) {
        if (await idle() && valid() && latest.current.queue.run?.id === run?.id &&
            latest.current.queue.run?.pausedSession === session && latest.current.queue.resume()) return;
        return fail("Check the saved prompt list and CLI input before resuming.");
      }
      setOperation({token,expected, phase:resume ? "resuming" : "pausing",detail:resume ? "Checking the saved conversation…" : "Requesting a safe stop…"});
      const io = {current:writable, read:target.read, write:target.write};
      if (resume) {
        if (!handoff || !await idle() || !writable() || await checkpoint(session) !== token ||
            pauseHandoff(latest.current.rows,cli,token,expected) !== handoff) return fail("Check the conversation and empty the CLI input before resuming.");
        const claim = "resuming:" + token;
        if (!await changeCheckpoint(session,token,claim)) return fail("The saved pause has changed. Check this conversation.");
        let attempted = false;
        const request = resumePrompt(token,handoff);
        const result = await deliver(cli,request,{...io,write: keys => {
          if (!writable() || pauseHandoff(latest.current.rows,cli,token,expected) !== handoff) return false;
          attempted = true;
          return target.write(keys);
        }});
        if (!attempted) await changeCheckpoint(session,claim,token);
        if (!valid()) return;
        if (result !== "sent") return fail("Resume wasn’t confirmed. Check the CLI input before retrying.");
        // An IPC write only acknowledges bytes. Keep the saved handoff
        // until the verified session logs this particular resume request.
        for (let i=0; i<60 && valid(); i++) {
          if (latest.current.rows.some(row => row.role === "user" && !row.question && row.text.trim() === request)) {
            await changeCheckpoint(session,claim);
            if (valid()) setOperation(undefined);
            return;
          }
          await new Promise(resolve => setTimeout(resolve,300));
        }
        fail("No resume receipt yet. Check the conversation before sending again.");
        return;
      }
      const mode = cli === "agy" ? (await readDefaults(cli,backend))?.queuedMessages : undefined;
      if (!writable()) return fail("The pane is busy. Review any open question or dialog.");
      const result = await steer(cli,pausePrompt(token,expected),io,mode,true);
      if (!valid()) return;
      if (result !== "sent") return fail(result === "busy"
        ? "Finish the open dialog or check the live CLI input, then try Pause again."
        : "Pause delivery wasn’t confirmed. Check the CLI input before retrying.");
      setOperation({token,expected, phase:"pausing", detail:"Waiting for the agent’s handoff…"});
    } catch { fail("Couldn’t verify this request. Check the conversation before retrying."); }
    finally { if (valid()) locked.current = false; }
  }

  useEffect(() => {
    if (operation?.phase !== "pausing" || locked.current) return;
    const tag = generation.current;
    const token = operation.token;
    let cancelled = false;
    let timer: number;
    const quiet = quietWindow();
    const started = Date.now();
    const valid = () => !cancelled && tag === generation.current && current();
    const check = async () => {
      const t = latest.current;
      const frame = await t.read().catch(() => null);
      if (!valid()) return;
      const waiting = frame && (inspectDialog(frame.lines,cli).kind !== "none" || loginPrompt(cli,frame.lines,true));
      const receipt = pauseHandoff(t.rows,cli,token,operation.expected);
      const marked = t.rows.some(row => row.role === "assistant" && row.text.includes(token+" PAUSED"));
      const stopped = !!frame && t.ready && !t.workers && !waiting && !t.queue.active &&
        !t.state.isPasting() && !t.blocked && idleQueueEditor(cli,frame);
      if (quiet(stopped && (!!receipt || marked || Date.now() - started > 60_000),Date.now())) {
        if (!receipt) {
          setOperation({...operation,phase:"review",detail:marked ? "Missing stop or restart details. Review the last response before closing." : "No matching handoff yet. Check the latest response."});
          return;
        }
        try {
          if (await checkpoint(session,token) !== token) throw new Error();
          if (!valid()) return;
          if (!await idle() || pauseHandoff(latest.current.rows,cli,token,operation.expected) !== receipt) throw new Error();
          if (valid()) {
            setHiddenWork(false);
            setOperation({...operation,phase:"paused",detail:undefined});
          }
        } catch {
          if (valid()) setOperation({...operation,phase:"review",detail:"Couldn’t verify the saved pause. Keep MADE open."});
        }
        return;
      }
      const hint = waiting ? "Answer the open question before closing." : receipt ? "Waiting for commands and agents to stop…" : "Waiting for the agent’s handoff…";
      setOperation(old => old && old.detail !== hint ? {...old,detail:hint} : old);
      timer = window.setTimeout(check,700);
    };
    void check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [operation?.phase, operation?.token, operation?.detail, session,cli]);

  // A late receipt can arrive after a timeout or interrupted app session.
  useEffect(() => {
    if (operation?.phase !== "review" || !target.ready || !verified) return;
    if (!resumeReceived(target.rows,cli,operation.token)) return;
    const tag = generation.current;
    void changeCheckpoint(session,"resuming:"+operation.token).then(cleared => {
      if (cleared && tag === generation.current) setOperation(undefined);
    }).catch(() => {});
  }, [operation,target.ready,target.rows,verified,session,cli]);

  // A new turn in Terminal supersedes a saved handoff. Never offer to
  // continue that handoff in another turn, even in the same project.
  useEffect(() => {
    if (operation?.phase !== "paused" || !target.ready || handoff || !target.rows.length) return;
    const token = operation.token;
    const at = target.rows.findIndex(row => row.role === "assistant" && row.text.includes(token+" PAUSED"));
    if (at >= 0 && target.rows.slice(at+1).some(row=>row.role === "user" && !row.question)) {
      setOperation(undefined);
      void changeCheckpoint(session,token).catch(() => {});
    } else {
      setOperation({...operation,phase:"review",detail:"The saved handoff does not match the latest conversation."});
    }
  }, [operation, target.ready, handoff, target.rows, session]);

  const actions = useRef({send, idle, snapshot});
  useLayoutEffect(() => { actions.current = {send,idle,snapshot}; });
  useLayoutEffect(() => registerWork({
    view, current, idle:() => actions.current.idle(), snapshot:() => actions.current.snapshot(),
    pause:() => void actions.current.send(false), resume:() => void actions.current.send(true),
  }), [id, state.isCurrent, session, label, phase, detail, view.canPause, view.canResume, view.queue, view.draft]);

  return { view, tracking, recheck:!!handoff, pause: () => void send(false), resume: () => void send(true),
    dismiss: async () => {
      const tag = ++generation.current;
      locked.current = false;
      if (!handoff || !operation) { setOperation(undefined); return; }
      try {
        const saved = await readCheckpoint(session);
        if (tag !== generation.current || !current()) return;
        if (saved && (saved.token !== operation.token || saved.pending))
          throw new Error("Unconfirmed resume or different handoff.");
        // Repeat only the validation and storage steps. Never replay a
        // provider instruction just because a previous write failed.
        setOperation({ ...operation, phase:"pausing", detail:"Checking the handoff…" });
      } catch {
        if (tag === generation.current) setOperation({...operation,detail:"The saved handoff could not be verified. Keep MADE open and review the conversation."});
      }
    } };
}
