import type { AgyStep } from "./agy-steps";

/** Public lifecycle updates travel beside the transcript, never as chat
 * rows. A spawn tool finishing does not mean its worker has finished. */
export type ActivityUpdate =
  | { kind: "turn" | "end"; at?: number | string | null }
  | { kind: "codexComplete" }
  | { kind: "questions"; id: string; questions: QuestionHint[] }
  | { kind: "followup"; call: string }
  | { kind: "steps"; steps: AgyStep[] }
  | { kind: "start" | "interacted"; id: string; name: string; at?: number | string | null; call?: string }
  | { kind: "finish"; id: string };

export interface QuestionHint { title: string; options: string[] }

export interface RunningAgent {
  id: string;
  name: string;
  startedAt: number;
}

export interface PaneActivity {
  agents: RunningAgent[];
  followups: Set<string>;
  startedAt?: number;
  live: boolean;
  ended: boolean;
  steps?: AgyStep[];
  questions?: QuestionHint[];
}

export function emptyActivity(): PaneActivity {
  return { agents: [], followups: new Set(), live: false, ended: false };
}

function timestamp(at: number | string | null | undefined, now: number) {
  const ms = typeof at === "string" ? Date.parse(at) : at;
  return ms && Number.isFinite(ms) && ms > 0 && ms <= now ? ms : now;
}

export function updateActivity(previous: PaneActivity, updates: readonly ActivityUpdate[],
  reset: boolean, now: number): PaneActivity {
  if (!reset && !updates.length) return previous;
  let next = reset ? emptyActivity() :
    { ...previous, agents: [...previous.agents], followups: new Set(previous.followups) };
  for (const event of updates) {
    switch (event.kind) {
      case "turn":
        next = { ...emptyActivity(), startedAt: timestamp(event.at, now), live: !reset };
        break;
      case "questions":
        next.questions = [...(next.questions ?? []), ...event.questions].slice(-32);
        break;
      case "codexComplete":
        next = { ...emptyActivity(), agents: next.agents, ended: true };
        break;
      case "end":
        next = { ...emptyActivity(), ended: true };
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
        next.agents.push({ id: event.id, name: event.name || "Agent", startedAt: timestamp(event.at, now) });
        next.ended = false;
        if (!reset) next.live = true;
        break;
      }
      case "finish":
        next.agents = next.agents.filter(agent => agent.id !== event.id);
        break;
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
