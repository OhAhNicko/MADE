import type { AgyStep } from "./agy-steps";

/** Public lifecycle updates travel beside the transcript, never as chat
 * rows. A spawn tool finishing does not mean its worker has finished. */
export type ActivityUpdate =
  | { kind: "turn" | "end"; at?: number | string | null }
  | { kind: "codexComplete" }
  | { kind: "questions"; id: string; questions: QuestionHint[] }
  | { kind: "followup"; call: string }
  | { kind: "steps"; steps: AgyStep[] }
  | { kind: "start" | "interacted"; id: string; name: string; at?: number | string | null; call?: string; path?: string }
  | { kind: "finish"; id: string; byPath?: boolean; outcome?: Outcome; at?: number | string | null }
  | { kind: "job"; id: string; name: string; state: "running" | "finished" | "cancelled"; at?: number | string | null };

export interface QuestionHint { title: string; options: string[] }

type Outcome = "completed" | "finished" | "failed" | "cancelled" | "closed" | "interrupted" | "stopped" | "unknown";

export interface RunningAgent {
  id: string;
  name: string;
  startedAt: number;
  call?: string;
  path?: string;
  job?: boolean;
  estimated?: boolean;
}

export type RecentWorker = RunningAgent & { outcome: Outcome; endedAt?: number };

export interface PaneActivity {
  agents: RunningAgent[];
  jobs: RunningAgent[];
  recent: RecentWorker[];
  followups: Set<string>;
  startedAt?: number;
  live: boolean;
  ended: boolean;
  steps?: AgyStep[];
  questions?: QuestionHint[];
}

export function emptyActivity(): PaneActivity {
  return { agents: [], jobs: [], recent: [], followups: new Set(), live: false, ended: false };
}

function timestamp(at: number | string | null | undefined, now: number) {
  const ms = typeof at === "string" ? Date.parse(at) : at;
  return ms && Number.isFinite(ms) && ms > 0 && ms <= now ? ms : now;
}

export function updateActivity(previous: PaneActivity, updates: readonly ActivityUpdate[],
  reset: boolean, now: number): PaneActivity {
  if (!reset && !updates.length) return previous;
  let next = reset ? emptyActivity() :
    { ...previous, agents: [...previous.agents], jobs: [...previous.jobs],
      recent: [...previous.recent], followups: new Set(previous.followups) };
  function archive(worker: RunningAgent, outcome: Outcome, at?: number | string | null) {
    const endedAt = (at || !reset) ? timestamp(at, now) : undefined;
    next.recent.unshift({ ...worker, outcome, endedAt });
    if (next.recent.length > 32) next.recent.pop();
  }
  for (const event of updates) {
    switch (event.kind) {
      case "turn":
        for (const worker of next.agents) archive(worker, "unknown");
        next = { ...emptyActivity(), recent: next.recent, jobs: next.jobs,
          startedAt: timestamp(event.at, now), live: !reset };
        break;
      case "questions":
        next.questions = [...(next.questions ?? []), ...event.questions].slice(-32);
        break;
      case "codexComplete":
        next = { ...emptyActivity(), agents: next.agents, recent: next.recent,
          live: next.live && next.agents.length > 0, ended: true };
        break;
      case "end":
        for (const worker of next.agents) archive(worker, "unknown", event.at);
        next = { ...emptyActivity(), recent: next.recent, ended: true };
        break;
      case "steps":
        next.steps = event.steps;
        next.ended = false;
        if (!reset && event.steps.length) {
          next.startedAt ??= now;
          next.live = true;
        }
        break;
      case "followup":
        next.followups.add(event.call);
        break;
      case "interacted":
      case "start": {
        // Sending an ordinary message to a finished agent doesn't restart it.
        if (event.kind === "interacted" && (!event.call || !next.followups.delete(event.call))) break;
        if (!event.id || next.agents.some(agent => agent.id === event.id)) break;
        next.agents.push({ id: event.id, name: event.name || "Agent", path: event.path, call: event.call,
          startedAt: timestamp(event.at, now), estimated: !event.at && reset });
        next.ended = false;
        if (!reset) next.live = true;
        break;
      }
      case "finish": {
        // A tagged background notification uses the full worker path.
        // Never resolve a basename or guess between duplicate paths.
        const matches = next.agents.filter(agent => event.byPath ? agent.path === event.id : agent.id === event.id);
        if (matches.length !== 1) break;
        archive(matches[0], event.outcome ?? "finished", event.at);
        next.agents = next.agents.filter(agent => agent !== matches[0]);
        break;
      }
      case "job": {
        const job = next.jobs.find(item => item.id === event.id);
        if (event.state === "running") {
          if (!job) next.jobs.push({ id: event.id, name: event.name, job: true,
            startedAt: timestamp(event.at, now), estimated: !event.at && reset });
        } else if (job) {
          archive(job, event.state, event.at);
          next.jobs = next.jobs.filter(item => item.id !== event.id);
        }
        break;
      }
    }
  }
  return next;
}

/** Never light up an old, unfinished transcript on restore. Require a live
 * signal for its first display. Completed turns override a sticky busy badge. */
export function showActivity(activity: PaneActivity, busy: boolean, working: boolean, waiting: boolean,
  final: boolean) {
  if (activity.ended || (!waiting && final)) return false;
  return working || busy || (activity.live && (activity.startedAt != null || activity.agents.length > 0));
}

export function elapsedLabel(startedAt: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (!seconds) return "now";
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m " + seconds % 60 + "s";
  return Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}
