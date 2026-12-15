import { LuArrowUpRight, LuCheck } from "react-icons/lu";
import { AnswerHeading } from "./ComposerReply";
import { changeDraft, describeSuite, describeTask, finalAnswerText, type ReportDecision } from "../lib/queue-report";
import type { PromptQueue } from "../lib/prompt-queue";

export type PrepareChange = (key: string, draft: string) => void;

function Decisions({ decisions, task, prepare }: {
  decisions: ReportDecision[];
  task: string;
  prepare: PrepareChange;
}) {
  return decisions.map((decision, i) => <div key={i} className="mq-decision">
    {decision.question && <strong>{decision.question}</strong>}
    <div className="mq-chosen"><LuCheck size={14} aria-hidden/><span>Selected · {decision.selected}</span></div>
    {decision.reason && <p>{decision.reason}</p>}
    {decision.change && <p>{decision.change}</p>}
    <div className="mq-alternatives">
      {decision.alternatives.map(option => <button key={option} type="button"
        data-tooltip="Draft this change in the composer"
        onClick={() => prepare(task + i, changeDraft(task, decision, option))}>
        {option}<LuArrowUpRight size={13} aria-hidden/>
      </button>)}
      <button type="button" className="mq-custom" onClick={() => prepare(task + i, changeDraft(task, decision))}
        data-tooltip="Describe your preferred change in the composer">
        {decision.alternatives.length ? "Other change" : "Change this choice"}<LuArrowUpRight size={13} aria-hidden/>
      </button>
    </div>
  </div>);
}

export default function QueueFinalAnswer({ run, prepare }: { run: PromptQueue; prepare: PrepareChange }) {
  if (!run.ended || !run.suite) return null;
  const text = finalAnswerText(run);
  const suite = describeSuite(run.suite);
  const items = run.results.map(describeTask);
  const hasDecisions = items.some(item => item.decisions.length) || suite.decisions.length > 0;
  return <article className="mc-assistant mc-final mq-final" aria-label="Prompt list final answer"
    data-ctx-surface="composer-chat" data-ctx-label={text}>
    <AnswerHeading text={text}/>
    {hasDecisions && <p className="mq-hint">Choose an alternative to draft a follow-up. Review it before sending.</p>}
    {items.map((item, i) => {
      const blocked = run.results[i].status === "blocked";
      return <section className="mq-outcome" key={i}>
        <span className="mq-index">{String(i + 1).padStart(2, "0")}</span>
        <div>
          <strong>{blocked && <span className="mq-blocked">Blocked · </span>}{item.result}</strong>
          {item.steps.length > 0 && <>
            <div className="mq-test-label">{blocked ? "How to unblock" : "How to test"}</div>
            <ol>{item.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
          </>}
          <Decisions decisions={item.decisions} task={`prompt ${i + 1} — ${item.result}`} prepare={prepare}/>
        </div>
      </section>;
    })}
    <section className="mq-verdict">
      <strong>Verification</strong>
      <p>{suite.summary}</p>
      {suite.review && suite.review !== suite.summary && <p>{suite.review}</p>}
      {suite.caveat && <p className="mq-caveat">{suite.caveat}</p>}
      <Decisions decisions={suite.decisions} task="the final verification" prepare={prepare}/>
    </section>
  </article>;
}
