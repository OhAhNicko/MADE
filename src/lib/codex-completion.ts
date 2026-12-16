import type { ChatMessage } from "./composer-turns";
import type { PaneActivity } from "./composer-activity";

/** Actual work takes precedence over a provisional answer. The activity
 * badge alone stays lit for several seconds after the last output. */
export function hasOpenWork(activity: PaneActivity, working: boolean, waitingForInput: boolean) {
  return working || waitingForInput || (activity.live &&
    (activity.agents.length > 0 || (!activity.ended && activity.startedAt != null)));
}

/** Apply the same rule to the heading, Copy action and elapsed clock.
 * Older completed prompts keep their own responses while a new turn runs. */
export function responseRows(rows: ChatMessage[], blocked: boolean) {
  let open = blocked;
  let laterWork = false;
  let result = rows;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if ((row.role === "user" && !row.question) || (row.role === "event" && row.text === "Context cleared")) {
      if (open && row.durationMs != null) {
        if (result === rows) result = rows.slice();
        result[i] = { ...row, durationMs: undefined };
      }
      open = laterWork = false;
      continue;
    }
    if (row.role === "event" || (row.role === "image" && row.text === "Generated image")) continue;
    if (row.phase === "final" && (open || laterWork)) {
      if (result === rows) result = rows.slice();
      result[i] = { ...row, phase: "progress" };
    }
    laterWork = true;
  }
  return result;
}
