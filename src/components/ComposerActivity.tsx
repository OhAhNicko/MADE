import { useEffect, useId, useRef, useState } from "react";
import { LuChevronDown } from "react-icons/lu";
import { elapsedLabel, type PaneActivity } from "../lib/composer-activity";
import { AI_CLI_LABEL, isAiCli } from "../lib/cli-catalog";
import type { TerminalType } from "../types";
import type { ComposerLinkTarget } from "../lib/composer-links";
import { LinkedText } from "./ComposerReply";

interface Props {
  cli: TerminalType;
  activity: PaneActivity;
  sentAt?: number;
  preview?: string;
  links: ComposerLinkTarget;
}

export default function ComposerActivity({ cli, activity, sentAt, preview, links }: Props) {
  const [open, setOpen] = useState(false);
  const [firstSeen] = useState(Date.now);
  const [now, setNow] = useState(firstSeen);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const workers = activity.agents.length ? activity.agents : [{
    id: "cli", name: isAiCli(cli) ? AI_CLI_LABEL[cli] : "Terminal",
    startedAt: activity.startedAt ?? sentAt ?? firstSeen,
  }];

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  return <div ref={root} className="mc-activity"
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
    <button ref={trigger} type="button" className="mc-running"
      aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => { setNow(Date.now()); setOpen(!open); }}>
      <span className="mc-activity-grid" aria-hidden="true"/>
      <span aria-live="polite" aria-atomic="true">{workers.length} running</span>
      <LuChevronDown aria-hidden="true" size={12}/>
    </button>
    {open && <div id={id} role="region" aria-label="Running in this pane"
      className="mc-work-list" tabIndex={0} data-mc-popup>
      <ul>{workers.map(worker => <li key={worker.id}>
        <span className="mc-work-indicator" aria-hidden="true"/>
        <strong dir="auto" title={worker.name}>{worker.name}</strong>
        <span className="mc-work-time">{elapsedLabel(worker.startedAt, now)}</span>
      </li>)}</ul>
      {!activity.agents.length && preview && <div className="mc-work-preview">
        <LinkedText text={preview} target={links}/>
      </div>}
    </div>}
  </div>;
}
