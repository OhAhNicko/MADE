import { showWork } from "../lib/work-registry";
import { memo, useEffect, useMemo, useState } from "react";
import { LuCheck, LuChevronDown, LuCircle, LuCircleAlert, LuCircleCheck, LuDownload, LuCopy, LuImage, LuLoaderCircle, LuMessageSquare, LuPause, LuPlay, LuTrash2, LuUndo2, LuX } from "react-icons/lu";
import type { Checklist } from "../lib/agy-steps";
import type { QueueController } from "../hooks/usePromptQueue";
import type { ComposerState } from "../hooks/useMadeComposer";
import { elapsedLabel } from "../lib/composer-activity";
import { allowsPromptList } from "../lib/composer-permissions";
import { heading, inReview, pendingNotes, queueItem, queueProgress, queueReport, type ItemResult } from "../lib/prompt-queue";
import { describeSuite, describeTask } from "../lib/queue-report";
import type { ComposerLinkTarget } from "../lib/composer-links";
import ComposerReply, { CopyMessage } from "./ComposerReply";
import QueueFinalAnswer, { type PrepareChange } from "./QueueFinalAnswer";
import { groupNotes, PromptClarification, QueueNotes } from "./QueueNotes";
import { RunImages } from "./PromptImages";
import { PromptSummary } from "./PromptListTitle";
import { ItemReview, reviewLabel, RunReview, useQueueReview } from "./QueueReview";
import { saveMarkdown } from "../lib/queue-markdown";
import { confirmAction } from "../lib/prompt-modal";
import "./queue.css";

interface Props {
  queue: QueueController;
  state: ComposerState;
  openTerminal: () => void;
  steps?: Checklist;
  action: string;
  agents: number;
  manage: () => void;
  links: ComposerLinkTarget;
  prepare: PrepareChange;
}

export default function QueueDashboard({ queue, state, openTerminal, steps, action, agents, links, prepare, manage }: Props) {
  const { run, active, notice, error, power } = queue;
  const [now, setNow] = useState(Date.now);
  const [message, setMessage] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const report = useMemo(() => run ? queueReport(run) : "", [run]);
  const { rows, general } = useMemo(() => groupNotes(run), [run]);
  const suite = useMemo(() => run?.suite && describeSuite(run.suite), [run?.suite]);
  const changes = useQueueReview(queue);
  useEffect(() => {
    setMessage("");
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run?.id, active]);
  if (!run) return null;
  const review = inReview(run);
  const pausing = active && !!run.pauseRequested;
  const waiting = active && !pausing && !!run.retryAt && run.retryAt > now;
  const { updates, done, blocked } = queueProgress(run);
  const permitted = state.ready && allowsPromptList(state.permission);
  const stage = pausing ? "Pausing" : waiting ? "Waiting" : !run.sent ? "Queued" : !run.received ? "Sending…"
    : run.mode === "report" ? "Reporting" : run.results[queueItem(run)]?.recovery === "pending" ? "Resuming"
    : run.followUp || run.revisit !== undefined ? "Applying notes" : steps ? `${steps.done}/${steps.total} steps`
    : run.estimate != null ? `~${run.estimate}%` : "Working";
  const status = error || (!changes.space?.dropped && run.paused) || notice || (pausing && "Progress saved. Wait for the agent to stop before closing MADE.");
  const activity = active && run.received && !status && !waiting && (steps?.action || (action !== "Working…" && action));
  const runName = "prompt-report-" + run.id.slice(0, 8) + ".md";
  const stale = !!run.suite && (changes.space?.verificationChanged || changes.partial);
  const resumable = run.paused && !run.ended && !changes.space?.dropped;
  const title = changes.space?.dropped && !changes.space.merged ? "Discarded"
    : run.ended ? (blocked || stale || run.suite?.status !== "pass" ? "Needs review" : "Complete")
    : pausing ? "Pausing" : run.paused ? "Paused" : review ? "Final tests" : "Prompt list";
  async function exportReport(copy: boolean) {
    setMessage("");
    try {
      if (copy) {
        await navigator.clipboard.writeText(report);
        setMessage("Report copied");
      } else {
        await saveMarkdown(runName, "Save prompt list report", report);
      }
    } catch (e) { setMessage("Could not export the report. " + String(e)); }
  }
  async function resume() {
    if (queue.away) {
      queue.resume();
      return;
    }
    if (queue.differentConversation) {
      const verified = run?.sessionId;
      if (!await confirmAction({
        title: "Resume in this conversation?",
        detail: (verified
          ? "This pane is not verified as the original conversation."
          : "The original conversation could not be verified.") +
          " Continuing here sends the remaining prompts, earlier results and notes to this conversation. Completed items stay checked." +
          (run?.sent ? " Check that the earlier turn has stopped." : ""),
        confirmLabel: "Resume here",
      })) return;
    } else if (run?.sent && !run.received && !await confirmAction({
      title: "Resume the unfinished turn?",
      detail: run.mode === "report" && !pendingNotes(run)
        ? "Check that the agent has finished and the input is empty. MADE will ask only for the missing report."
        : "Check that the agent has stopped. MADE will ask it to inspect existing work and continue only the unfinished item.",
      confirmLabel: "Resume",
    })) return;
    queue.resume(queue.differentConversation);
  }
  return <>
  <section className="mq" aria-label="Prompt list progress" data-ctx-surface="composer-chat" data-ctx-label={report}>
    <header>
      <strong>{title}</strong>
      <span>{done}/{run.prompts.length} done{blocked ? ` · ${blocked} blocked` : ""}</span>
      <time>{elapsedLabel(run.started, run.ended ?? now)}</time>
      {active ? <button aria-label="Pause queue" disabled={pausing}
        data-tooltip={pausing ? "Waiting for the agent to stop" : "Pause at the next safe point"} onClick={queue.pause}><LuPause/></button>
        : <button aria-label="Dismiss checklist" data-tooltip="Keep in saved runs" disabled={changes.busy} onClick={() => queue.select(null)}><LuX/></button>}
    </header>
    <div className="mq-items">
      {run.prompts.map((text, i) => {
        const updating = updates.has(i);
        const result = updating ? undefined : run.results[i];
        const current = i === queueItem(run);
        const notes = rows.get(i);
        const imageIds = run.imageIds?.[i];
        const working = current && active && !waiting && !!run.sent;
        const label = reviewLabel(changes, i);
        return <details key={i} className={current ? "mq-current" : ""} data-ctx-surface="composer-chat" data-ctx-label={text}
          onToggle={imageIds?.length ? e => {
            const open = e.currentTarget.open;
            setExpanded(old => {
              const next = new Set(old);
              if (open) next.add(i); else next.delete(i);
              return next;
            });
          } : undefined}>
          <PromptSummary text={text} number={i + 1}>
            {label === "Discarded" ? <LuTrash2 aria-hidden/> : label === "Reverted" ? <LuUndo2 aria-hidden/> :
              label === "Excluded" ? <LuCircle aria-hidden/> :
              result?.status === "done" ? <LuCircleCheck className="mq-done" aria-label="Done"/> :
              result ? <LuCircleAlert className="mq-problem" aria-label="Blocked"/> :
              working ? <LuLoaderCircle className="mq-spin" aria-hidden/> : <LuCircle aria-label="Pending"/>}
            <span>{heading(text)}</span>
            {!!imageIds?.length && <small className="mq-note-count" aria-label={imageIds.length + (imageIds.length === 1 ? " image" : " images")}>
              <LuImage aria-hidden/>{imageIds.length}
            </small>}
            {notes && <small className="mq-note-count" aria-label={notes.length + (notes.length === 1 ? " note" : " notes")}>
              <LuMessageSquare aria-hidden/>{notes.length}
            </small>}
            <small>{label ?? (result ? (result.status === "blocked" ? "Blocked" : result.duration < 1000 ? "<1s" : elapsedLabel(0, result.duration))
              : current ? (active ? stage : "Paused") : run.results[i]?.recovery === "pending" ? "Retry queued"
              : updating ? "Update queued" : "")}</small>
            <LuChevronDown className="mq-chevron"/>
          </PromptSummary>
          <PromptDetail text={text} result={run.results[i]} links={links} runId={run.id} item={i}
            imageIds={expanded.has(i) ? imageIds : undefined}/>
          <PromptClarification item={i} run={run} notes={notes} addNote={queue.addNote}/>
          {changes.items.has(i) && <ItemReview review={changes} item={i}/>}
        </details>;
      })}
    </div>
    {review && <details className="mq-review">
      <summary>
        {run.suite ? (run.suite.status === "pass" && !stale ? <LuCheck className="mq-done"/> : <LuCircleAlert className="mq-problem"/>)
          : active && !waiting ? <LuLoaderCircle className="mq-spin"/> : <LuCircle/>}
        <span>Focused test suite</span><small>{stale ? "Retest needed" : run.suite?.issue ? "Needs review" : run.suite ? { pass: "Passed", fail: "Failed", blocked: "Blocked" }[run.suite.status] : (active ? stage : "Paused")}</small><LuChevronDown className="mq-chevron"/>
      </summary>
      <div className="mq-detail">{suite && run.suite ? <>
        <div>{stale && "Original run · "}{suite.summary}</div>
        {suite.review && <div>{suite.review}</div>}
        {suite.caveat && <div className="mq-caveat">{suite.caveat}</div>}
        <details className="mq-evidence">
          <summary>Technical details<LuChevronDown className="mq-chevron"/></summary>
          <ComposerReply row={{ role: "assistant", text: run.suite.issue && run.unverified ? run.unverified : run.suite.body }} target={links}/>
        </details>
      </> : "Checking the combined changes across affected files and features."}</div>
      {changes.items.has(run.prompts.length) && <ItemReview review={changes} item={run.prompts.length}/>}
    </details>}
    <QueueNotes notes={general}/>
    <RunReview review={changes}/>
    <div role="status" aria-live="polite">
      {activity && <p>{activity}</p>}
      {status && <p>{status}</p>}
      {waiting && <p>{run.retryReason} · Retry {run.retries}/{run.correction ? 1 : 2} at {new Date(run.retryAt!).toLocaleString()}</p>}
      {resumable && queue.away && <p>Open the isolated worktree to resume this list.</p>}
      {resumable && !queue.away && queue.differentConversation && <p>Original conversation not verified. Resuming here requires confirmation.</p>}
      {resumable && !queue.away && !permitted && <p>{!state.ready ? "Waiting for the agent to start." : "Choose Auto or Full access in Permissions before resuming."}</p>}
      {message && <p>{message}</p>}
    </div>
    {run.paused && run.handoff && <div className="mq-notes">
      <div data-ctx-surface="composer-chat" data-ctx-label={run.handoff}>
        <small>Where the agent stopped</small>
        <div>{run.handoff}</div>
      </div>
    </div>}
    {run.paused && run.unverified && <details>
      <summary>Unverified reply <LuChevronDown className="mq-chevron"/></summary>
      <div className="mq-detail">{run.unverified}</div>
    </details>}
    <footer>
      {resumable && <button className="mq-resume" disabled={(!queue.away && !permitted) || changes.busy}
        onClick={resume}><LuPlay/>{queue.away ? "Open worktree" : "Resume"}</button>}
      {active && <button type="button" onClick={() => manage()}>Agent Manager</button>}
      {active && <small>{[agents ? `${agents} active helpers` : run.team && "Team requested", power].filter(Boolean).join(" · ")}</small>}
      {!run.ended && !changes.space?.dropped && <button type="button" onClick={showWork}>All panes</button>}
      {!run.ended && !changes.space?.dropped && <button onClick={openTerminal}>Terminal</button>}
      {(!active || run.results.length > 0) && <>
        <button aria-label="Copy report" data-tooltip="Copy report" onClick={() => exportReport(true)}><LuCopy/></button>
        <button onClick={() => exportReport(false)}><LuDownload/>Report .md</button>
      </>}
    </footer>
  </section>
  {run.ended && run.suite && <QueueFinalAnswer run={run} prepare={prepare}/>}
  </>;
}

const PromptDetail = memo(function PromptDetail({ text, result, links, runId, item, imageIds }: {
  text: string; result?: ItemResult; links: ComposerLinkTarget;
  runId: string; item: number; imageIds?: string[];
}) {
  const task = result && describeTask(result);
  return <div className="mq-detail">
    <div className="mq-original">
      <div className="mq-label">Original prompt<CopyMessage text={text} label="Copy original prompt"/></div>
      <ComposerReply row={{ role: "user", text }} target={links}/>
      {!!imageIds?.length && <RunImages runId={runId} item={item} imageIds={imageIds}/>}
    </div>
    {task && <div className="mq-implementation">
      <div className="mq-label">{result?.status === "blocked" ? "Blocker" : "Implementation"}</div>
      <div>{task.result}</div>
      {task.implementation && task.implementation !== task.result && <div>{task.implementation}</div>}
      {task.checks && <div className="mq-checks">{task.checks}</div>}
    </div>}
  </div>;
});
