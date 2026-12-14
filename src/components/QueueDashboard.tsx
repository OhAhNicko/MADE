import { useEffect, useState } from "react";
import { LuCheck, LuChevronDown, LuCircle, LuCircleAlert, LuCircleCheck, LuDownload, LuCopy, LuLoaderCircle, LuPause, LuPlay, LuX } from "react-icons/lu";
import type { Checklist } from "../lib/agy-steps";
import type { QueueController } from "../hooks/usePromptQueue";
import type { ComposerState } from "../hooks/useMadeComposer";
import { elapsedLabel } from "../lib/composer-activity";
import { allowsPromptList } from "../lib/composer-permissions";
import { heading, inReview, queueReport } from "../lib/prompt-queue";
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
}

export default function QueueDashboard({ queue, state, openTerminal, steps, action, agents }: Props) {
  const { run, active, notice, error, power } = queue;
  const [now, setNow] = useState(Date.now);
  const [message, setMessage] = useState("");
  useEffect(() => {
    setMessage("");
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run?.id, active]);
  if (!run) return null;
  const review = inReview(run);
  const waiting = !!run.retryAt && run.retryAt > now;
  const done = run.results.filter(result => result.status === "done").length;
  const blocked = run.results.length - done;
  const permitted = state.ready && allowsPromptList(state.launchedPermission);
  const stage = waiting ? "Waiting" : !run.sent ? "Queued" : !run.received ? "Sending…"
    : run.mode === "report" ? "Reporting" : steps ? `${steps.done}/${steps.total} steps`
    : run.estimate != null ? `~${run.estimate}%` : "Working";
  const activity = active && run.received && !notice && !waiting && (steps?.action || (action !== "Working…" && action));
  const runName = "prompt-report-" + run.id.slice(0, 8) + ".md";
  const report = queueReport(run);
  const title = run.ended ? (blocked || run.suite?.status !== "pass" ? "Needs review" : "Complete")
    : run.paused ? "Paused" : review ? "Final tests" : "Prompt list";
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
    if (run?.sent && !await confirmAction({
      title: "Resume the unfinished turn?",
      detail: "Check that the agent has stopped. MADE will ask it to inspect existing work and continue only the unfinished item.",
      confirmLabel: "Resume",
    })) return;
    queue.resume();
  }
  return <section className="mq" aria-label="Prompt list progress" data-ctx-surface="composer-chat" data-ctx-label={report}>
    <header>
      <strong>{title}</strong>
      <span>{done}/{run.prompts.length} done{blocked ? ` · ${blocked} blocked` : ""}</span>
      <time>{elapsedLabel(run.started, run.ended ?? now)}</time>
      {active ? <button aria-label="Pause queue" data-tooltip="Pause after this turn" onClick={queue.pause}><LuPause/></button>
        : <button aria-label="Dismiss checklist" data-tooltip="Keep in saved runs" onClick={() => queue.select(null)}><LuX/></button>}
    </header>
    <div className="mq-items">
      {run.prompts.map((text, i) => {
        const result = run.results[i];
        const current = i === run.results.length;
        const working = current && active && !waiting && !!run.sent;
        return <details key={i} className={current ? "mq-current" : ""} data-ctx-surface="composer-chat" data-ctx-label={text}>
          <summary>
            {result?.status === "done" ? <LuCircleCheck className="mq-done" aria-label="Done"/> :
              result ? <LuCircleAlert className="mq-problem" aria-label="Blocked"/> :
              working ? <LuLoaderCircle className="mq-spin" aria-hidden/> : <LuCircle aria-label="Pending"/>}
            <span title={text}>{heading(text)}</span>
            <small>{result ? (result.status === "blocked" ? "Blocked" : elapsedLabel(0, result.duration))
              : current ? (active ? stage : "Paused") : ""}</small>
            {result && <LuChevronDown className="mq-chevron"/>}
          </summary>
          <div className="mq-detail">{result ? <Outcome body={result.body}/> : text}
            {result?.unverified && <div><strong>Unverified reply</strong>{"\n"}{result.unverified}</div>}
          </div>
        </details>;
      })}
    </div>
    {review && <details className="mq-review" open={!!run.suite}>
      <summary>
        {run.suite ? (run.suite.status === "pass" ? <LuCheck className="mq-done"/> : <LuCircleAlert className="mq-problem"/>)
          : active && !waiting ? <LuLoaderCircle className="mq-spin"/> : <LuCircle/>}
        <span>Focused test suite</span><small>{run.suite?.status ?? (active ? stage : "Paused")}</small><LuChevronDown className="mq-chevron"/>
      </summary>
      <div className="mq-detail">{run.suite ? <Outcome body={run.suite.body}/> : "Checking the combined changes across affected files and features."}</div>
    </details>}
    <div role="status" aria-live="polite">
      {activity && <p>{activity}</p>}
      {(run.paused || notice || error) && <p>{error || run.paused || notice}</p>}
      {waiting && <p>{run.retryReason} · Retry {run.retries}/2 at {new Date(run.retryAt!).toLocaleString()}</p>}
      {run.paused && !permitted && <p>Choose Auto or Full access in Permissions before resuming.</p>}
      {message && <p>{message}</p>}
    </div>
    {run.paused && run.unverified && <details>
      <summary>Unverified reply <LuChevronDown className="mq-chevron"/></summary>
      <div className="mq-detail">{run.unverified}</div>
    </details>}
    <footer>
      {run.paused && !run.ended && <button className="mq-resume" disabled={!permitted} onClick={resume}><LuPlay/>Resume</button>}
      {active && <small>{[agents ? `${agents} active helpers` : run.team && "Team requested", power].filter(Boolean).join(" · ")}</small>}
      {!run.ended && <button onClick={openTerminal}>Terminal</button>}
      {(!active || run.results.length > 0) && <>
        <button aria-label="Copy report" data-tooltip="Copy report" onClick={() => exportReport(true)}><LuCopy/></button>
        <button onClick={() => exportReport(false)}><LuDownload/>Report .md</button>
      </>}
    </footer>
  </section>;
}

function Outcome({ body }: { body: string }) {
  return body.split(/\n(?=(?:Result|Checks|Review|Test|Decision):)/i).map((part, i) => {
    const label = /^(Result|Checks|Review|Test|Decision):\s*/i.exec(part);
    return <div key={i}>{label && <strong>{label[1]} </strong>}{part.slice(label?.[0].length ?? 0)}</div>;
  });
}
