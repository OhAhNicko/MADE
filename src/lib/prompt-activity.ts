import type { LibraryItem, Project, PromptRef, SentPrompt } from "./prompt-library.ts";
import { activeQueue, queueItem, type PromptQueue } from "./prompt-queue.ts";

type Destination = { terminalId: string; sessionId?: string; terminalType: string; workingDir: string; serverId?: string };
type Status = NonNullable<LibraryItem["status"]>;
type Sink = {
  record: (entry: SentPrompt) => Promise<void>;
  mark: (ref: PromptRef, status: Status, runId?: string, startedAt?: number) => Promise<void>;
};

function destination(target: Destination) {
  const project: Project = { path: target.workingDir, serverId: target.serverId };
  return { terminalId: target.terminalId, sessionId: target.sessionId, project, agent: target.terminalType };
}

export function recordPrompt(sink: Sink, target: Destination, text: string, ref?: PromptRef) {
  const at = Date.now();
  void sink.record({ ...destination(target), id: crypto.randomUUID(), text, at, source: "composer", ref }).catch(() => {});
  if (ref) void sink.mark(ref, "sent", undefined, at).catch(() => {});
}

// The adapter only sees committed transitions. Internal assignments, report
// retries and steering messages never become new entries in Sent.
export function trackPromptRun(sink: Sink, target: Destination, previous: PromptQueue | null, next: PromptQueue | null) {
  if (!previous || !next || previous.id !== next.id || previous.ended) return;
  const item = queueItem(previous);
  const mark = (ref: PromptRef | null | undefined, state: Status) => {
    if (ref) void sink.mark(ref, state, next.id, next.started).catch(() => {});
  };
  if (item < previous.prompts.length) {
    const ref = previous.promptRefs?.[item];
    const result = next.results[item];
    const reported = result && result !== previous.results[item];
    const first = !previous.deliveries?.[item] && next.deliveries?.[item];
    const received = first || (previous.sent && !previous.received && (next.received || reported));
    const rejoined = previous.paused && activeQueue(next) && next.received && next.sent === previous.sent;
    if (received || rejoined) {
      if (first) {
        void sink.record({ ...destination(target), id: next.id + ":" + item,
          at: first, text: previous.prompts[item], source: "list", ref: ref ?? undefined }).catch(() => {});
      }
      mark(ref, "working");
      mark(previous.listRef, "working");
    }
    if (reported) mark(ref, result.status);
    else if (next.paused && (received || previous.received || (next.revisit === undefined && next.deliveries?.[item])))
      mark(ref, "sent");
  }
  if (next.ended) {
    const passed = next.suite?.status === "pass";
    mark(next.listRef, passed && next.results.every(r => r.status === "done") ? "done" : "blocked");
    if (!passed) next.promptRefs?.forEach(ref => mark(ref, "blocked"));
  } else if (next.paused && (next.results.length || next.received || next.deliveries?.some(Boolean))) {
    mark(next.listRef, "sent");
  } else if (previous.paused && activeQueue(next) && next.results.length) {
    mark(next.listRef, "working");
  }
}
