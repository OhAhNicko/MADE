import { useId, useLayoutEffect, useRef, useState } from "react";
import { LuCheck, LuChevronDown, LuCircle, LuCircleDot, LuListChecks, LuMinus, LuX } from "react-icons/lu";
import type { Checklist } from "../lib/agy-steps";

const icons = { done: LuCheck, pending: LuCircle, in_progress: LuCircleDot, failed: LuX, skipped: LuMinus };
const labels = { done: "Completed", pending: "Pending", in_progress: "In progress", failed: "Failed", skipped: "Skipped" };

export default function ComposerSteps({ list }: { list: Checklist }) {
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  const body = useRef<HTMLOListElement>(null);
  const active = list.steps.findIndex(step => step.status === "in_progress");
  useLayoutEffect(() => {
    const el = body.current;
    const row = el?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!el || !row) return;
    if (row.offsetTop < el.scrollTop || row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, row.offsetTop - (el.clientHeight - row.offsetHeight) / 2);
    }
  }, [expanded, active, list.total]);

  return <section className="mc-steps" aria-label="Antigravity tasks" data-ctx-surface="composer-chat">
    <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      <LuListChecks size={16} aria-hidden="true"/>
      <strong>{list.done}/{list.total} steps</strong>
      <span>{expanded ? list.action : list.steps[active]?.title ?? list.action}</span>
      <LuChevronDown size={14} aria-hidden="true"/>
    </button>
    <div className="mc-step-track" aria-hidden="true"><div style={{ width: (100 * list.done / list.total) + "%" }}/></div>
    <ol id={id} hidden={!expanded} ref={body}>
      {!!list.earlier && <li>{list.earlier} earlier</li>}
      {list.steps.map((step, index) => {
        const Icon = icons[step.status];
        return <li key={index} data-step={step.status} aria-current={active === index ? "step" : undefined}>
          <Icon size={13} aria-label={labels[step.status]}/><span>{step.title}</span>
        </li>;
      })}
      {!!list.more && <li>{list.more} more</li>}
    </ol>
  </section>;
}
