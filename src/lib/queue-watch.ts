import type { TerminalType } from "../types";
import { emptyActivity, updateActivity, type ActivityUpdate } from "./composer-activity.ts";
import type { ChatMessage } from "./composer-turns";
import { receipt, type PromptQueue } from "./prompt-queue.ts";
import { workCounts } from "./work-handoff.ts";

// A visible editor isn't an idle signal on its own. Codex keeps showing
// one during long-running tools, even while the status line is off screen.
export function queueWatch() {
  let ticket = "";
  let runId = "";
  let activity = emptyActivity();
  let turn = false;
  let background = false;
  let lastUpdate = 0;
  let idleSince: number | undefined;

  // A handoff advances the receipt before the last background process or
  // delegated agent necessarily stops. Keep tracking them across that edge.
  function settling(run: PromptQueue) {
    return (run.pauseRequested || run.checkpoint) && !run.sent && run.id === runId;
  }

  function bind(run: PromptQueue) {
    const key = receipt(run);
    if (ticket === key) return;
    if (!settling(run)) {
      activity = emptyActivity();
      background = false;
    }
    runId = run.id;
    ticket = key;
    turn = false;
    lastUpdate = 0;
    idleSince = undefined;
  }

  return {
    observe(run: PromptQueue, cli: TerminalType, rows: readonly ChatMessage[], reset: boolean,
      updates: readonly ActivityUpdate[], backgroundRunning: boolean | undefined, now: number, sameProcess = true) {
      bind(run);
      if (reset) turn = background = false;
      activity = reset && !sameProcess ? emptyActivity() : updateActivity(activity, updates, reset, now);
      if (backgroundRunning != null) background = backgroundRunning && (sameProcess || !reset);
      // Replaying older history must never bind a previous turn to the
      // current assignment. The caller filters replays by exact receipt.
      if (reset && !rows.length && !run.received) return;
      for (const update of updates) {
        if (update.kind === "turn" && cli !== "agy" && (sameProcess || !reset)) turn = true;
        if (update.kind === "end" || update.kind === "codexComplete") turn = false;
      }
      if (rows.some(row => row.role === "complete")) turn = false;
      if (rows.length || updates.length || background) lastUpdate = now;
    },
    inventory(run: PromptQueue) {
      bind(run);
      return workCounts(activity.agents.length,activity.jobs.length,background);
    },
    working(run: PromptQueue) {
      return (ticket === receipt(run) && turn) || ((ticket === receipt(run) || !!settling(run)) &&
        (background || ((!!run.pauseRequested || !!run.checkpoint) &&
          (activity.agents.length > 0 || activity.jobs.length > 0))));
    },
    // Measure a continuous idle interval, never the age of the task. Also
    // break the interval if a transcript update arrived between screen reads.
    idleFor(run: PromptQueue, idle: boolean, now: number) {
      bind(run);
      if (!idle || turn || background) {
        idleSince = undefined;
        return 0;
      }
      idleSince = Math.max(idleSince ?? now, lastUpdate);
      return now - idleSince;
    },
    resetIdle() { idleSince = undefined; },
  };
}
