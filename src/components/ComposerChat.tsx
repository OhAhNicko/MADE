import { Fragment, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import ComposerReply, { CopyMessage } from "./ComposerReply";
import { mergeChatBatch } from "../lib/composer-reveal";
import { compactionCounts } from "../lib/composer-usage";
import ComposerActivity from "./ComposerActivity";
import { useWorkPause } from "../hooks/useWorkPause";
import { visibleWorkRow } from "../lib/work-pause";
import { workCounts } from "../lib/work-handoff";
import { showWork } from "../lib/work-registry";
import ComposerTools from "./ComposerTools";
import ComposerAgentManager, { type ManagerRequest } from "./ComposerAgentManager";
import { isAiCli } from "../lib/cli-catalog";
import { LiveStatus, TurnTime } from "./ComposerProgress";
import { commandSummary, messageTime, progressLabel, screenAction, sentTime, turnProgress } from "../lib/composer-progress";
import ComposerApproval from "./ComposerApproval";
import ComposerSteps from "./ComposerSteps";
import { checklist, screenChecklist } from "../lib/agy-steps";
import { agyDisplayRows, agyEditorState, agyTail } from "../lib/agy-completion";
import { hasOpenWork, responseRows } from "../lib/codex-completion";
import { conversationBrief } from "../lib/prompt-run-transfer";
import type { QueueWriter } from "../lib/queue-transport";
import CodexQuestions from "./CodexQuestions";
import CodexBlockingQuestion from "./CodexBlockingQuestion";
import { emptyActivity, showActivity, updateActivity, type ActivityUpdate } from "../lib/composer-activity";
import type { ComposerLinkTarget } from "../lib/composer-links";
import { liveExchange, observeReply, queueTurn, reconcileTurns, visibleLiveRows, type LiveTurn, type Sent } from "../lib/composer-live";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import { LuBookmarkPlus, LuBot, LuChevronDown, LuMessageCircleQuestion, LuMinimize2, LuPencil, LuSquareTerminal, LuX } from "react-icons/lu";
import { chatPromptText, promptAction, useChatSaveStatus } from "../lib/menu/prompt-actions";
import { refreshPaneSession } from "../lib/session-probe";
import { getCachedDistro } from "../lib/wsl-cache";
import { toWslPath } from "../lib/terminal-config";
import { hasWorkingMarker, isTerminalActive } from "../lib/terminal-activity";
import { inspectDialog, chooseKeys } from "../lib/composer-dialog";
import type { Screen } from "../hooks/useComposerScreen";
import type { ComposerTarget } from "./ComposerPicker";
import type { QueueController } from "../hooks/usePromptQueue";
import QueueDashboard from "./QueueDashboard";
import type { PrepareChange } from "./QueueFinalAnswer";
import { visibleQueueChat } from "../lib/prompt-queue";
import { beforeClear, conversationTurns, withChatNotices, type ChatNotice, type ChatImage, type ChatMessage as Message } from "../lib/composer-turns";
import ComposerTurnRail from "./ComposerTurnRail";
import { displayMessage, groupActivity, mergeMessages } from "../lib/composer-images";
import { indexGallery, mediaScope, seedGallery, type Gallery, type IndexPage } from "../lib/composer-image-index";
import { ChatImageProvider, ChatThumbnails } from "./ComposerChatImages";

interface Batch { gallery?: Gallery; status?: "missing" | "empty" | "available"; cursor: string | null; reset: boolean; truncated?: boolean; backgroundRunning?: boolean; messages: Message[]; activity?: ActivityUpdate[] }
export type { Sent };

interface SaveTarget { terminalId: string; disabledReason: string }

function SentMessage({ row, save }: { row: Message; save?: SaveTarget }) {
  const format = useAppStore(s => s.composerTimeFormat);
  const [full, setFull] = useState(false);
  const [today, setToday] = useState(() => new Date());
  const ms = messageTime(row);
  const date = ms ? new Date(ms) : undefined;
  const long = row.text.length > 420 || row.text.split("\n").length > 8;
  const prompt = chatPromptText(row.text);
  // Refresh relative dates when revealed, even if a pane stayed open overnight.
  function refreshDate() {
    const now = new Date();
    if (now.toDateString() !== today.toDateString()) setToday(now);
  }
  return <article className="mc-sent" data-ctx-surface="composer-chat" data-ctx-label={row.text}
    data-ctx-terminal-id={prompt ? save?.terminalId : undefined}
    onPointerEnter={refreshDate} onFocus={refreshDate}>
    <div className="mc-user">
      {row.question && <div className="mc-quoted-question">{row.question}</div>}
      {row.images?.length ? <ChatThumbnails images={row.images}/> : null}
      {row.text && <div className={long && !full ? "mc-truncated" : ""}>{row.text}</div>}
      {long && <button aria-expanded={full} onClick={() => setFull(!full)}>{full ? "Show less" : "Show full message"}</button>}
    </div>
    {(date || row.text) && <div className="mc-sent-meta">
      {save && prompt && <button type="button" aria-label="Save prompt" disabled={!!save.disabledReason}
        data-tooltip={save.disabledReason || (row.images?.length ? "Save prompt text only" : "Save prompt")}
        onClick={() => promptAction(save.terminalId, "library", "saveChat")?.(prompt)}>
        <LuBookmarkPlus size={14}/>
      </button>}
      {row.text && <CopyMessage text={row.text} label="Copy message"/>}
      {date && <time dateTime={date.toISOString()} data-tooltip={date.toLocaleString(format === "12h" ? "en-US" : "en-GB")}>{sentTime(date, format, today)}</time>}
    </div>}
  </article>;
}

const Turn = memo(function Turn({ row, links, save }: { row: Message; links: ComposerLinkTarget; save?: SaveTarget }) {
  if (row.role === "user") return <SentMessage row={row} save={save}/>;
  if (row.role === "event") {
    const compacted = row.text === "Context compacted";
    const counts = compacted && compactionCounts(row.tokensBefore, row.tokensAfter);
    const label = counts ? row.text + " · " + counts : row.text;
    return <div className={"mc-event" + (compacted ? " mc-compacted" : "")} role="separator" aria-label={label}>
      {compacted && <LuMinimize2 size={12} aria-hidden="true"/>}
      <span data-tooltip={counts ? row.tokensBefore?.toLocaleString() + " → " + row.tokensAfter?.toLocaleString() + " tokens" : undefined}>
        {label}
      </span>
    </div>;
  }
  return <article data-work-id={row.id} data-ctx-surface="composer-chat" data-ctx-label={row.text} className={"mc-" + row.role + (row.phase === "final" ? " mc-final" : "")}>
    {row.images?.length ? <ChatThumbnails images={row.images} caption={row.role === "image" ? row.text : undefined}/> : null}
    {row.role === "image" ? null : row.role === "assistant" ?
      <ComposerReply row={row} target={links}/> :
      <details>
        <summary>{row.role === "agent" ? <LuBot/> : <LuSquareTerminal/>}<span>{row.text}</span><LuChevronDown/></summary>
        <pre>{row.text}{row.output && "\n\n" + row.output}</pre>
      </details>}
  </article>;
});

type ChatProps = ComposerTarget & {
  workingDir: string;
  serverId?: string;
  expectTranscript?: boolean;
  hasHistory?: boolean;
  commandOpen?: boolean;
  workBlocked: boolean;
  draftPending: boolean;
  manager?: ManagerRequest;
  toolsCommand?: string;
  manage: (selected?: string) => void;
  closeManager: () => void;
  controlsEnabled: boolean;
  onControls: (name: string, terminal?: boolean) => void;
  openHistory?: () => void;
  visible: boolean;
  screen: Screen;
  read: () => Promise<Screen>;
  write: QueueWriter;
  sent: Sent | null;
  sentImages: ChatImage[];
  showImages: boolean;
  onImageCount: (count: number) => void;
  setShowImages: (show: boolean) => void;
  setSent: (sent: null) => void;
  openTerminal: () => void;
  resumeLiveQuestion: () => void;
  queue: QueueController;
  modelPending: boolean;
  observeModelWork: (working: boolean) => void;
  prepareChange: PrepareChange;
  notifyChat: React.RefObject<((text: string) => void) | null>;
  captureBrief: React.RefObject<(() => string | undefined) | null>;
};

export default function ComposerChat({ sessionId, terminalType, backend, workingDir, terminalId, serverId,
  screen, read, write, sent, sentImages, showImages, setShowImages, onImageCount,
  setSent, visible, openTerminal, resumeLiveQuestion, state, queue, prepareChange, modelPending, observeModelWork, expectTranscript = false,
  hasHistory = false, openHistory, notifyChat, captureBrief, commandOpen, workBlocked, draftPending, manager, manage, closeManager, onControls, controlsEnabled, toolsCommand }: ChatProps) {
  const expectHistory = expectTranscript || hasHistory;
  const saveStatus = useChatSaveStatus(terminalId);
  const save = useMemo(() => saveStatus === undefined ? undefined : { terminalId, disabledReason: saveStatus },
    [terminalId, saveStatus]);
  const { active: queueActive, observe: observeQueue, replayTurn } = queue;
  const [rows, setRows] = useState<Message[]>([]);
  const [archive, setArchive] = useState<Message[]>([]);
  const [notices, setNotices] = useState<ChatNotice[]>([]);
  const displayed = useRef<Message[]>([]);
  useImperativeHandle(captureBrief, () => () => conversationBrief(displayed.current), []);
  const lastClear = useRef(state.clearVersion);
  useImperativeHandle(notifyChat, () => text => {
    setNotices(previous => [...previous.slice(-39), { at: rows.length, text }]);
  }, [rows.length]);
  const [olderImages, setOlderImages] = useState<Message[]>([]);
  const [indexedImages, setIndexedImages] = useState<Message[]>([]);
  const target = useMemo(() => ({
    cli: terminalType, backend, sessionId, distro: getCachedDistro(),
    projectPath: backend === "wsl" ? toWslPath(workingDir) : workingDir,
  }), [terminalType, backend, sessionId, workingDir]);
  const [indexRequest, setIndexRequest] = useState<{ target: typeof target }>();
  useEffect(() => {
    if (!visible || !state.ready || indexRequest?.target !== target || !sessionId || backend === "ssh") return;
    let cancelled = false;
    void indexGallery(mediaScope(target), cursor => invoke<IndexPage>("composer_chat_read", {
      ...target, allImages: true, cursor,
    }), () => cancelled, (history, complete) => {
      if (cancelled) return;
      setIndexedImages(history);
      if (complete) setIndexRequest(undefined);
    }).catch(() => { if (!cancelled) setIndexRequest(undefined); });
    return () => { cancelled = true; };
  }, [indexRequest, target, visible, state.ready, sessionId, backend]);
  const links = useMemo(() => ({
    workingDir: target.projectPath, backend, serverId, distro: target.distro,
  }), [target, backend, serverId]);
  const [busy, setBusy] = useState(false);
  const [trackWork, setTrackWork] = useState(false);
  const [activity, setActivity] = useState(emptyActivity);
  const [backgroundRunning, setBackgroundRunning] = useState(false);
  const [settledAnswer, setSettledAnswer] = useState<Message>();
  type ReadStatus = "loading" | "missing" | "empty" | "error" | "ready";
  const [status, setStatus] = useState<ReadStatus>("loading");
  const [attempt, setAttempt] = useState(0);
  const [liveTurns, setLiveTurns] = useState<LiveTurn[]>([]);
  const lastSent = useRef<Sent | null>(null);
  const livePreview = useRef<Message | undefined>(undefined);
  const terminalUsed = useRef(false);
  const generation = useRef(0);
  const previous = useRef({ target, terminalId, serverId });
  const lastFrame = useRef(screen);
  const [answered, setAnswered] = useState("");
  const answering = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const presentedReport = useRef<string | undefined>(undefined);
  const cursor = useRef<string | null>(null);
  const mounted = useRef(false);
  const dialog = inspectDialog(screen.lines, terminalType);
  const codexCard = dialog.kind === "codex-queued" || dialog.kind === "codex-question" || dialog.kind === "codex-review"
    ? dialog : undefined;
  const signature = JSON.stringify(dialog);
  const form = dialog.kind === "codex-form" || dialog.kind === "codex-confirm" ? dialog : undefined;

  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { target, terminalId, serverId };
    const cleared = lastClear.current !== state.clearVersion;
    lastClear.current = state.clearVersion;
    if (!cleared && old.target === target && old.terminalId === terminalId && old.serverId === serverId) return;
    generation.current++;
    cursor.current = null;
    setStatus("loading");
    setRows([]);
    setBackgroundRunning(false);
    setSettledAnswer(undefined);
    setActivity(emptyActivity());
    setOlderImages([]);
    setIndexedImages([]);
    setIndexRequest(undefined);
    // A first verified id belongs to this very turn. Any other switch
    // invalidates optimistic state, even in a reused React component.
    if (!cleared && !old.target.sessionId && target.sessionId && old.terminalId === terminalId &&
        old.serverId === serverId && old.target.cli === target.cli && old.target.backend === target.backend &&
        old.target.projectPath === target.projectPath && old.target.distro === target.distro) return;
    setArchive(cleared ? beforeClear(displayed.current, old.target.sessionId) : []);
    setNotices([]);
    terminalUsed.current = false;
    lastFrame.current = screen;
    lastSent.current = null;
    setLiveTurns([]);
    setAnswered("");
    follow.current = true;
  }, [target, terminalId, serverId, screen, state.clearVersion]);

  useLayoutEffect(() => {
    if (!sent || lastSent.current === sent || (sent.sessionId && sent.sessionId !== sessionId)) return;
    lastSent.current = sent;
    setActivity(old => old.ended && !old.agents.length ? { ...emptyActivity(), recent: old.recent } : old);
    lastFrame.current = screen;
    terminalUsed.current = false;
    const before = liveExchange(terminalType, screen.lines, sent.text) ?? liveExchange(terminalType, screen.lines);
    setLiveTurns(turns => queueTurn(turns, sent, rows, before?.reply.text));
  }, [sent, sessionId, screen, rows, terminalType]);

  useEffect(() => {
    if (rows.length) setLiveTurns(turns => reconcileTurns(turns, rows));
  }, [rows]);
  useEffect(() => {
    if (!sent || lastSent.current !== sent || !rows.length) return;
    if (liveTurns.some(turn => turn.request === sent && !turn.acknowledged)) return;
    if (rows.some(row => row.role === "user" && row.text.trim() === sent.text.trim())) setSent(null);
  }, [rows, liveTurns, sent, setSent]);

  // Never synthesize Codex conversation rows from a scrolled TUI while
  // a verified transcript is available. The grid also contains patch hunks.
  const structured = terminalType === "codex" && !!sessionId && backend !== "ssh" &&
    (status === "loading" || status === "ready" || rows.length > 0);
  useEffect(() => {
    if (!state.isCurrent()) return;
    if (structured) {
      terminalUsed.current = false;
      lastFrame.current = screen;
      return;
    }
    if (!state.chat) terminalUsed.current = true;
    if (screen === lastFrame.current || !screen.bottom || !screen.lines.length) return;
    lastFrame.current = screen;
    if (dialog.kind !== "none") return;
    // The terminal keeps rendering while Chat is hidden. Observe only this
    // process's TUI, never prompt history or another pane's most recent log.
    const direct = terminalUsed.current || (expectTranscript && !!sessionId && !rows.length);
    const at = Date.now();
    const reveal = visible && state.chat && !document.hidden && follow.current;
    setLiveTurns(turns => observeReply(turns, rows, terminalType, screen.lines, direct, at, reveal));
  }, [visible, structured, state.chat, state.isCurrent, screen, terminalType, dialog.kind, rows, expectTranscript, sessionId]);

  useEffect(() => {
    mounted.current = visible;
    return () => { mounted.current = false; };
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const tick = () => setBusy(isTerminalActive(terminalId) ||
      (!!lastSent.current && Date.now() - lastSent.current.at < 3000));
    tick();
    const timer = setInterval(tick, 750);
    return () => clearInterval(timer);
  }, [terminalId, visible, sent]);
  // Opening Chat can be the first event after a terminal-only /resume.
  // Don't wait for the user to send another message to identify this PTY.
  useEffect(() => {
    if (visible && state.ready) refreshPaneSession(terminalId);
  }, [terminalId, visible, state.ready, hasHistory, attempt]);

  useEffect(() => {
    // On a replacement process the latest report may have been read before
    // the user selected this checkpoint. Replay it once before recovery.
    if (replayTurn) cursor.current = null;
  }, [replayTurn]);
  useEffect(() => {
    if (!state.ready) {
      // A model or permission restart can reuse the same verified id.
      // Keep the transcript but discard the previous process's activity.
      cursor.current = null;
      setBackgroundRunning(false);
      setActivity(emptyActivity());
      return;
    }
    if (!visible && !queueActive && !trackWork && !modelPending) return;
    if (!sessionId || backend === "ssh") {
      if (!expectHistory) return;
      const timer = window.setTimeout(() => setStatus("missing"), backend === "ssh" ? 0 : 2500);
      return () => clearTimeout(timer);
    }
    const token = generation.current;
    let cancelled = false;
    let catchingUp = true;
    let timer: number;
    const stale = () => cancelled || generation.current !== token;
    const poll = async () => {
      try {
        const batch = await invoke<Batch>("composer_chat_read", {
          ...target,
          cursor: cursor.current,
        });
        if (stale()) return;
        if (batch.status === "missing" || !batch.cursor) {
          cursor.current = null;
          setStatus("missing");
          setBackgroundRunning(false);
          setActivity(emptyActivity());
        } else {
          const initial = !cursor.current;
          const live = !initial && !batch.reset && !catchingUp && visible && state.chat && !document.hidden && follow.current;
          catchingUp = document.hidden;
          cursor.current = batch.cursor;
          if (batch.reset) {
            setIndexedImages(batch.gallery ? seedGallery(mediaScope(target), batch.gallery) : []);
            setIndexRequest(batch.truncated && !batch.gallery ? { target } : undefined);
          }
          // A background job can start without producing a visible chat row.
          if (batch.backgroundRunning != null || initial || batch.reset) setBackgroundRunning(!!batch.backgroundRunning);
          // Completion can be the only update in this batch.
          if (initial || batch.reset || batch.activity?.length) {
            const now = Date.now();
            setActivity(old => updateActivity(old, batch.activity ?? [], initial || batch.reset, now));
          }
          observeQueue(batch.messages, sessionId, initial || batch.reset, batch.activity, batch.backgroundRunning);
          if (batch.status === "empty" || (!batch.messages.length && (initial || batch.reset))) {
            setStatus("empty");
          } else if (batch.messages.length) {
            setStatus("ready");
            const tail = displayed.current[displayed.current.length - 1];
            const preview = tail?.role === "assistant" && tail === livePreview.current ? tail.text : undefined;
            setRows(old => mergeChatBatch(batch.reset ? [] : old, batch.messages, live, preview).slice(-400));
            // Use the same image-only shape as gallery replay. Outer Codex
            // exec calls aren't present in this index, only their image events.
            const images = batch.messages.filter(row => row.images?.length).map(row => ({ ...row, text: "" }));
            if (batch.reset || images.length) {
              setOlderImages(old => mergeMessages(batch.reset ? [] : old, images));
            }
          }
        }
      } catch {
        if (stale()) return;
        // A temporary WSL disconnect must not erase already rendered rows.
        // On recovery request a complete snapshot before resuming append reads.
        cursor.current = null;
        setStatus("error");
        setActivity(emptyActivity());
      }
      if (!stale()) timer = window.setTimeout(poll, document.hidden ? 4000 : 800);
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [visible, state.chat, sessionId, backend, target, attempt, expectHistory, observeQueue, queueActive, replayTurn, state.ready, trackWork, modelPending]);

  function retry() {
    generation.current++;
    cursor.current = null;
    setStatus("loading");
    setAttempt(n => n + 1);
  }

  // Keep the finished card and answer at their turn when the user sends
  // a follow-up. Before the CLI echoes the first request, show them last.
  const queueAnchor = useMemo<Message>(() => ({ role: "event", text: "" }), [queue.run?.id]);
  const agy = terminalType === "agy";
  const currentTurns = useMemo(() => {
    const turns = agy || terminalType === "codex" ? reconcileTurns(liveTurns, rows) : liveTurns;
    return structured ? turns.filter(turn => !turn.fromScreen) : turns;
  }, [agy, structured, terminalType, liveTurns, rows]);
  const timeline = useMemo(() => [
    ...archive, ...withChatNotices(rows, notices), ...visibleLiveRows(currentTurns, structured),
  ], [archive, rows, notices, currentTurns, structured]);
  const editor = agy ? agyEditorState(screen, backgroundRunning) : undefined;
  const candidate = agy ? agyTail(timeline) : undefined;
  const idle = visible && state.ready && editor === "idle" && dialog.kind === "none";
  useEffect(() => {
    if (!candidate || editor === "working") {
      setSettledAnswer(undefined);
      return;
    }
    if (!idle || settledAnswer === candidate) return;
    // Allow a redraw and a transcript poll to catch up. Waiting alone is
    // never enough: the editor must be idle and all known jobs finished.
    const timer = window.setTimeout(() => setSettledAnswer(candidate), 1000);
    return () => window.clearTimeout(timer);
  }, [candidate, editor, idle, settledAnswer]);

  const confirmed = editor !== "working" && candidate === settledAnswer ? candidate : undefined;
  const working = agy ? editor === "working" : screen.bottom && hasWorkingMarker(terminalType, screen.lines);
  const fallbackBusy = terminalType === "codex" && !structured && busy && !activity.ended;
  const openWork = !agy && (fallbackBusy || hasOpenWork(activity, working, dialog.kind !== "none"));
  // The screen can look idle while a tool is running. Forward only live
  // transcript state here. The switch itself always re-reads the editor.
  useLayoutEffect(() => {
    observeModelWork(backgroundRunning || (activity.live && (activity.jobs.length > 0 ||
      (agy ? activity.agents.length > 0 : hasOpenWork(activity, false, false)))));
    return () => observeModelWork(false);
  }, [observeModelWork, agy, backgroundRunning, activity]);
  const rendered = useMemo(() => visibleQueueChat(
    agy ? agyDisplayRows(timeline, confirmed) : responseRows(timeline, openWork), queue.run?.id, queueAnchor,
  ).map(row => displayMessage(visibleWorkRow(row), sentImages)),
    [agy, timeline, confirmed, openWork, sentImages, queue.run?.id, queueAnchor]);
  useLayoutEffect(() => {
    displayed.current = rendered.filter(row => row !== queueAnchor);
    const preview = liveTurns[liveTurns.length - 1]?.reply;
    const tail = rendered[rendered.length - 1];
    livePreview.current = preview && preview === timeline[timeline.length - 1] && tail?.text === preview.text
      ? tail : undefined;
  }, [rendered, liveTurns, queueAnchor, timeline]);
  const groups = useMemo(() => groupActivity(rendered), [rendered]);
  const turns = useMemo(() => conversationTurns(rendered), [rendered]);
  const mediaRows = useMemo(() => [
    ...indexedImages, ...olderImages, ...rendered, { role: "user" as const, text: "", images: sentImages },
  ], [indexedImages, olderImages, rendered, sentImages]);
  const started = rows.length > 0 || currentTurns.length > 0 || activity.agents.length > 0 || !!activity.steps?.length;
  const waiting = currentTurns.some(turn => !turn.reply);
  const recovering = (expectHistory || (!!sessionId && status === "error")) && !rendered.some(row => row.role === "user" || row.role === "assistant");
  const currentTurn = currentTurns[currentTurns.length - 1];
  const showingWork = visible && state.ready && (dialog.kind === "none" || !!codexCard);
  const liveSteps = terminalType === "agy" && showingWork && working ? screenChecklist(screen.lines) : undefined;
  const signal = showingWork && working
    ? screenAction(screen.lines, liveSteps?.action) ?? (backgroundRunning ? "command" : undefined)
    : undefined;
  const progress = useMemo(() => turnProgress(rendered, terminalType, signal), [rendered, terminalType, signal]);
  const final = progress.latest?.phase === "final" || progress.prompt?.durationMs != null;
  const running = showingWork && started && (agy
    ? !final && (working || busy || (activity.live && (!idle || !!candidate)))
    : openWork || showActivity(activity, busy, working, waiting, final));
  const steps = terminalType === "agy" && showingWork && (liveSteps || running)
    ? checklist(activity.steps, liveSteps) : undefined;
  const work = useWorkPause({
    terminalId, terminalType, state, backend, serverId, sessionId, workingDir, visible, read, write, rows,
    // A report opened from the source project does not own the worktree session.
    queue: queue.away || queue.run?.workspace?.dropped ? { ...queue, run: null } : queue,
    ready: status === "ready", blocked: workBlocked, draftPending,
    checkTranscript: async () => {
      const before = cursor.current;
      if (!before || !sessionId || !state.isCurrent()) return false;
      const batch = await invoke<Batch>("composer_chat_read", {...target, cursor:before}).catch(() => null);
      return !!batch?.cursor && !batch.reset && !batch.messages.length && !batch.activity?.length &&
        !batch.backgroundRunning && state.isCurrent() && cursor.current === before;
    },
    running: running || (visible && (working || dialog.kind !== "none")),
    inventory: workCounts(activity.agents.length,activity.jobs.length,backgroundRunning),
    workers: backgroundRunning || !!activity.agents.length || !!activity.jobs.length || queue.turnWorking,
  });
  useEffect(() => { setTrackWork(work.tracking); }, [work.tracking]);
  const action = running && codexCard && !working ? "Waiting for your answer"
    : running ? progressLabel(progress, activity.agents.length, currentTurn?.reply?.phase === "progress") : "";
  useLayoutEffect(() => {
    const el = list.current;
    if (!visible || !el || !follow.current) return;
    const finished = queue.run?.ended ? queue.run.id : undefined;
    const answer = finished && presentedReport.current !== finished
      ? el.querySelector<HTMLElement>(".mq-final:last-child") : null;
    // On a long report show the start of the answer instead of dropping
    // the reader at the last test step. Short reports still fit in full.
    presentedReport.current = finished;
    el.scrollTop = answer ? Math.max(0, answer.offsetTop - 12) : el.scrollHeight;
  }, [rendered, status, running, visible, dialog.kind, steps?.total, action, queue.run?.id, queue.run?.results.length, queue.run?.ended]);

  async function answer(index: number) {
    if (answering.current || dialog.kind !== "question") return;
    answering.current = true;
    try {
      const live = await read();
      if (!mounted.current || !state.isCurrent()) return;
      if (!live.bottom || JSON.stringify(inspectDialog(live.lines, terminalType)) !== signature) {
        return;
      }
      const keys = index < 0 && dialog.allowsSkip ? "\x1b" : chooseKeys(dialog, index);
      if (!keys) return;
      if (await write(keys)) setAnswered(signature);
    } catch { /* Leave the card in Chat for review. */ }
    finally { answering.current = false; }
  }
  useEffect(() => { setAnswered(""); }, [signature]);

  // A dialog that needs the user's attention must never sit behind the manager.
  useEffect(() => {
    if ((manager || toolsCommand) && (dialog.kind !== "none" || !visible || !state.ready)) closeManager();
  }, [manager, toolsCommand, dialog.kind, visible, state.ready, closeManager]);

  function jumpToWork(anchor: string) {
    const log = list.current;
    if (!log) return;
    const node = anchor === "session" ? Array.from(log.querySelectorAll<HTMLElement>(".mc-user")).pop()
      : Array.from(log.querySelectorAll<HTMLElement>("[data-work-id]")).find(el => el.dataset.workId === anchor);
    closeManager();
    if (!node) return;
    const group = node.closest("details");
    if (group) group.open = true;
    const detail = node.querySelector("details");
    if (detail) detail.open = true;
    follow.current = false;
    log.scrollTop += node.getBoundingClientRect().top - log.getBoundingClientRect().top - 12;
  }

  const dashboard = queue.run && <QueueDashboard key={queue.run.id} queue={queue} state={state} openTerminal={openTerminal}
    links={links} prepare={prepareChange} steps={steps} action={action} agents={activity.agents.length} manage={manage}/>;
  return <ChatImageProvider {...{ target, terminalId, showImages, setShowImages, onImageCount, visible }} rows={mediaRows}>
  <section className="mc-chat" data-ctx-surface="composer-chat" hidden={!state.chat}>
    <div className="mc-history">
      <div ref={list} className="mc-scroll" role="log" aria-label="Conversation">
        <div className="mc-thread">
          {groups.map((group, i) => {
            const row = group[0];
            if (row === queueAnchor) return dashboard;
            if (row.role === "command" && (group.length > 1 || row.action === "command")) {
              const summary = commandSummary(group, progress.pending, running);
              return <details key={row.id ?? i} className="mc-commands" data-work-id={group.length === 1 ? row.id : undefined}>
                <summary><LuSquareTerminal/><span>{summary.label}</span>
                  {summary.preview && <span className="mc-command-preview">{summary.preview}</span>}
                  <LuChevronDown/></summary>
                {group.length === 1 ? <pre>{row.text}{row.output && "\n\n" + row.output}</pre>
                  : group.map((item, j) => <Turn links={links} key={item.id ?? j} row={item}/>)}
              </details>;
            }
            const latest = row === progress.prompt;
            return <Fragment key={row.id ?? i}>
              <Turn links={links} row={row} save={row.role === "user" ? save : undefined}/>
              {row.role === "user" && !row.question && <TurnTime
                start={latest ? activity.startedAt ?? messageTime(row) : messageTime(row)}
                duration={progress.durations.get(row)} running={latest && running && !queueActive}
                finished={!latest || final || (activity.ended && !openWork)}/>}
            </Fragment>;
          })}
          {action && !queueActive && <LiveStatus label={action}/>}
          {!rendered.includes(queueAnchor) && dashboard}
          {!queue.run && recovering && <div role="status" className="mc-transcript-state">
            <span>{backend === "ssh" ? "Session history is available in Terminal over SSH."
              : status === "loading" ? "Loading conversation…"
              : !sessionId ? "MADE couldn’t verify the active conversation."
              : status === "empty" ? "No messages found in this session."
              : "Conversation history is unavailable."}</span>
            {backend !== "ssh" && status !== "loading" && <>
              <button onClick={retry}>Retry</button>
              {openHistory && <button onClick={openHistory}>Session history</button>}
            </>}
            <button onClick={openTerminal}>Open Terminal</button>
          </div>}
        </div>
      </div>
      <ComposerTurnRail log={list} follow={follow} turns={turns} visible={visible}/>
    </div>
    {steps && !queueActive && <ComposerSteps list={steps}/>}
    {visible && !queueActive && !work.view.queue && work.view.phase !== "idle" && work.view.phase !== "running" &&
      <div className="mc-work-state" role="status">
        <strong>{work.view.phase === "paused" ? "Paused" : work.view.phase === "review" ? "Check work" :
          work.view.phase === "resuming" ? "Resuming…" : "Pausing…"}</strong>
        <span>{work.view.phase === "paused" ? "Handoff saved" : work.view.detail}</span>
        {work.view.phase === "paused" && <button type="button" disabled={!work.view.canResume} onClick={work.resume}>Resume</button>}
        {work.view.phase === "review" && <button type="button" onClick={work.dismiss}>{work.recheck ? "Check again" : "Dismiss"}</button>}
        <button type="button" onClick={showWork}>All panes</button>
      </div>}
    {running && !queueActive && work.view.phase === "running" && <ComposerActivity cli={terminalType} activity={activity} links={links}
      pause={work.pause} canPause={work.view.canPause} pauseHint={work.view.detail}
      sentAt={currentTurn?.request.at} preview={currentTurn?.reply?.text} onManage={manage}/>}
    {visible && state.ready && form && screen.bottom && <CodexBlockingQuestion key={sessionId ?? terminalId}
      card={form} current={() => mounted.current && state.isCurrent() && !state.isPasting() && !state.permissionBusy}
      {...{read,write,openTerminal,terminalId,backend,serverId}}/>}
    {visible && state.ready && !commandOpen && !state.permissionBusy && terminalType !== "agy" &&
      (dialog.kind === "terminal" || (!screen.bottom && (form || codexCard || dialog.kind === "question"))) &&
      <section className="mc-ask mc-ask-pending" data-mc-popup aria-label="Review CLI prompt">
        <LuMessageCircleQuestion size={15}/>
        <span role="status">{!screen.bottom ? "The terminal is scrolled away from the live prompt."
          : "The CLI is waiting for input. This dialog needs manual review."}</span>
        {!screen.bottom && <button type="button" onClick={resumeLiveQuestion}>Return to live prompt</button>}
        <button type="button" onClick={openTerminal}>Review in Terminal</button>
      </section>}
    {visible && state.ready && codexCard && screen.bottom && <CodexQuestions key={sessionId ?? terminalId}
      card={codexCard} hints={activity.questions}
      current={() => mounted.current && state.isCurrent() && !state.isPasting() && !state.permissionBusy}
      {...{read,write,openTerminal,terminalId,backend,serverId}}/>}
    {visible && terminalType === "agy" && dialog.kind !== "none" && (!screen.bottom || dialog.kind !== "question") &&
      <ComposerApproval key={dialog.kind === "approval" ? JSON.stringify([dialog.command, dialog.reason, dialog.options, screen.bottom]) : "review"}
        prompt={screen.bottom && dialog.kind === "approval" ? dialog : undefined}
        current={() => mounted.current && state.isCurrent() && !state.isPasting()}
        {...{ read, write, openTerminal }}/>}
    {dialog.kind === "question" && screen.bottom && answered !== signature && <div className="mc-question">
      <header><LuMessageCircleQuestion size={15}/><strong>{dialog.question}</strong>
        <span>{dialog.progress}</span><button aria-label="Answer in Terminal" onClick={openTerminal}><LuX/></button></header>
      {dialog.options.map((o, i) => <button key={i} onClick={() => void answer(i)}>
        <span>{i + 1}</span><strong>{o.replace(/\s*\(recommended\)/i, "")}{" "}
          {/\(recommended\)/i.test(o) && <small>Recommended</small>}</strong>
      </button>)}
      <button className="mc-other" onClick={openTerminal}><LuPencil size={14}/>Answer in Terminal</button>
      {dialog.allowsSkip && <footer><button onClick={() => void answer(-1)}>Skip</button></footer>}
    </div>}
  </section>
  {manager && visible && state.ready && dialog.kind === "none" && isAiCli(terminalType) &&
    <ComposerAgentManager request={manager} cli={terminalType} rows={rendered} onClose={closeManager}
      onJump={jumpToWork} sentAt={currentTurn?.request.at}
      {...{ activity, running, action, steps, onControls, controlsEnabled }}/>}
  {toolsCommand && visible && state.ready && dialog.kind === "none" && isAiCli(terminalType) &&
    <ComposerTools key={JSON.stringify([terminalId, sessionId, backend, serverId, workingDir, target.distro])}
      command={toolsCommand} cli={terminalType} backend={serverId ? "ssh" : backend} serverId={serverId}
      terminalId={terminalId} projectPath={target.projectPath} mode={state.permission}
      rows={rendered} enabled={controlsEnabled} onClose={closeManager}
      onProvider={command => onControls(command, true)}/>}
  </ChatImageProvider>;
}
