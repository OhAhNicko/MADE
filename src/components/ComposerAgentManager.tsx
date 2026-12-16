import { useEffect, useMemo, useRef, useState } from "react";
import { LuArrowUpRight, LuBot, LuCheck, LuCircleAlert, LuClock3, LuListChecks,
  LuSearch, LuSquareTerminal, LuUsersRound } from "react-icons/lu";
import { AI_CLI_LABEL, type AiCli } from "../lib/cli-catalog";
import { paneWork, providerControl, workTime, type WorkItem, type WorkStatus } from "../lib/composer-agents";
import { sentTime } from "../lib/composer-progress";
import type { PaneActivity } from "../lib/composer-activity";
import type { ChatMessage } from "../lib/composer-turns";
import type { Checklist } from "../lib/agy-steps";
import { useAppStore } from "../store";
import { CommandDialog } from "./ComposerCommandPanel";
import { CopyMessage } from "./ComposerReply";
import "./composer-agents.css";

export interface ManagerRequest { name: string; selected?: string }

interface Props {
  cli: AiCli;
  request: ManagerRequest;
  activity: PaneActivity;
  rows: ChatMessage[];
  running: boolean;
  sentAt?: number;
  action: string;
  steps?: Checklist;
  controlsEnabled: boolean;
  onControls: (name: string) => void;
  onClose: () => void;
  onJump: (anchor: string) => void;
}

const statuses: Record<WorkStatus, string> = {
  running: "Running", completed: "Completed", finished: "Finished", failed: "Failed",
  cancelled: "Cancelled", closed: "Closed", interrupted: "Interrupted", stopped: "Stopped",
  unknown: "Last seen", recorded: "Recorded", idle: "Idle",
};
const kinds = { session: "Main session", agent: "Agent", job: "Background job", command: "Command" };
const icons = { session: LuUsersRound, agent: LuBot, job: LuListChecks, command: LuSquareTerminal };

function Status({ item }: { item: WorkItem }) {
  const Icon = item.status === "completed" || item.status === "finished" ? LuCheck
    : item.status === "failed" ? LuCircleAlert : LuClock3;
  return <span className="mc-agent-status" data-status={item.status}>
    {item.status === "running" ? <span className="mc-work-indicator"/> : <Icon/>}
    {statuses[item.status]}
  </span>;
}

export default function ComposerAgentManager({ cli, request, activity, rows, running, sentAt, action,
  steps, controlsEnabled, onControls, onClose, onJump }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const format = useAppStore(s => s.composerTimeFormat);
  const items = useMemo(() => paneWork(cli, activity, rows, running, action, sentAt),
    [cli, activity, rows, running, action, sentAt]);
  const [selected, setSelected] = useState(request.selected);
  const [filter, setFilter] = useState((request.name === "ps" || (request.name === "tasks" && cli === "agy")) ? "tasks"
    : ["subagents", "list-agents"].includes(request.name) ? "agents" : "all");
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(Date.now);
  const live = items.some(item => item.status === "running");
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const stepList = steps?.steps ?? activity.steps;
  const matches = items.filter(item => {
    if (filter === "agents" && item.type !== "agent") return false;
    if (filter === "tasks" && item.type !== "job" && item.type !== "command" &&
        !(item.type === "session" && stepList?.length)) return false;
    return (item.title + " " + (item.detail ?? "") + " " + statuses[item.status])
      .toLowerCase().includes(search.trim().toLowerCase());
  });
  const active = matches.filter(item => item.status === "running");
  const recent = matches.filter(item => item.status !== "running");
  const shown = [...active, ...recent];
  const current = shown.find(item => item.key === selected) ?? shown[0];
  const owner = AI_CLI_LABEL[cli];
  const control = cli === "agy" && request.name === "swarm" ? "swarm board"
    : cli === "claude" && request.name === "workflows" ? "workflows"
    : providerControl(cli, current?.type ?? (filter === "tasks" ? "job" : "session"));
  const elapsed = current && workTime(current, now);
  const prompt = current?.request;

  useEffect(() => {
    const nav = panel.current?.querySelector("nav");
    if (!nav) return;
    const reveal = () => nav.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
    const resize = new ResizeObserver(reveal);
    resize.observe(nav);
    reveal();
    return () => resize.disconnect();
  }, [current?.key, current?.status]);
  function group(label: string, entries: WorkItem[]) {
    if (!entries.length) return null;
    return <>
      <div className="mc-agent-section">{label}<span>{entries.length}</span></div>
      {entries.map(item => {
        const Icon = icons[item.type];
        return <button type="button" key={item.key} aria-current={current === item}
          onClick={() => setSelected(item.key)}>
          <Icon/>
          <span><strong title={item.title}>{item.title}</strong><Status item={item}/></span>
          <time>{workTime(item, now)}</time>
        </button>;
      })}
    </>;
  }
  return <CommandDialog panel={panel} kind="agents" icon={<LuUsersRound/>} title="Agent Manager" onClose={onClose}>
    <div className="mc-agent-filter" onKeyDown={event => {
      if (event.target instanceof HTMLSelectElement || !current) return;
      const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (!delta) return;
      event.preventDefault();
      setSelected(shown[(shown.indexOf(current) + delta + shown.length) % shown.length].key);
    }}>
      <label><LuSearch/><input aria-label="Search pane activity" placeholder="Search activity…" value={search}
        onChange={event => setSearch(event.target.value)}/></label>
      <select aria-label="Activity type" value={filter} onChange={event => setFilter(event.target.value)}>
        <option value="all">All activity</option><option value="agents">Agents</option><option value="tasks">Jobs &amp; commands</option>
      </select>
    </div>
    <div className="mc-agent-grid">
      <nav aria-label="Activity in this pane">
        {group("Active work", active)}{group("Recent", recent)}
        {!shown.length && <p>{search ? "No matching activity." : "No recorded activity in this category."}</p>}
      </nav>
      <section key={current?.key} className="mc-agent-detail" aria-label="Activity details">
        {current ? <>
          <div className="mc-agent-meta"><span>{kinds[current.type]}</span><Status item={current}/></div>
          <h3>{current.title}</h3>
          <dl>
            <div><dt>Owner</dt><dd>{owner}</dd></div>
            {current.startedAt != null && <div><dt>Started</dt><dd>{sentTime(new Date(current.startedAt), format)}</dd></div>}
            {elapsed && <div><dt>Elapsed</dt><dd>{elapsed}</dd></div>}
          </dl>
          {current.detail && <div className="mc-agent-action">{current.detail}</div>}
          {prompt && prompt !== current.output && <details className="mc-agent-request" open={current.type === "session"}>
            <summary>{current.type === "session" ? "Request" : "Parent request"}</summary>
            <div>{prompt}</div>
          </details>}
          {current.type === "session" && !!stepList?.length && <ol>{stepList.map((step, index) =>
            <li key={index}><small>{step.status === "in_progress" && running ? "Current" : step.status.replace("_", " ")}</small>{step.title}</li>)}</ol>}
          <div className="mc-agent-output-label">
            {current.type === "session" ? "Latest reply" : "Output"}
            {current.output && <CopyMessage text={current.output} label="Copy output"/>}
          </div>
          {current.output ? <pre tabIndex={0}>{current.output}</pre>
            : <div className="mc-agent-empty">{current.status === "running" ? "Waiting for public output…" : "No output was reported."}</div>}
        </> : <p>Choose another filter to see this pane’s work.</p>}
      </section>
    </div>
    <footer>
      {current?.anchor && <button type="button" onClick={() => onJump(current.anchor!)}>Show in chat<LuArrowUpRight/></button>}
      {control && <button type="button" disabled={!controlsEnabled}
        data-tooltip={controlsEnabled ? "Open /" + control + " in " + owner : "Finish the current operation first"}
        aria-label={owner + " controls"} onClick={() => onControls(control)}><LuSquareTerminal/><span>{owner}</span>Controls</button>}
    </footer>
  </CommandDialog>;
}
