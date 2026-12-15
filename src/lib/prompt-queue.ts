import type { ChatMessage } from "./composer-turns";
import type { TerminalType } from "../types";
import { listError } from "./prompt-list.ts";
import { describeSuite, describeTask, finalAnswerText, reportFields } from "./queue-report.ts";
import { passIssue, verifiedSuite } from "./queue-evidence.ts";
import { routineQuestion, type RoutineChoice } from "./queue-events.ts";

export type ItemResult = { status: "done" | "blocked"; body: string; duration: number; unverified?: string };
export type Suite = { status: "pass" | "fail" | "blocked"; body: string; issue?: string };
export type QueueOptions = { team: boolean; awake: boolean };
export interface QueueNote {
  text: string;
  item: number;
}
export interface PromptQueue extends QueueOptions {
  id: string;
  sessionId?: string;
  prompts: string[];
  results: ItemResult[];
  suite?: Suite;
  started: number;
  itemStarted: number;
  ended?: number;
  // Only an explicit Run/Resume action arms a queue after a process restart.
  paused?: string;
  retryAt?: number;
  retryReason?: string;
  retries: number;
  attempt: number;
  mode: "implement" | "recover" | "report";
  sent?: number;
  received?: boolean;
  estimate?: number;
  candidate?: string;
  unverified?: string;
  correction?: string;
  choices?: RoutineChoice[];
  notes?: QueueNote[];
  // Number of notes included in the outstanding request. Notes added
  // later require acknowledgment before this item can be checked off.
  sentNotes?: number;
  followUp?: boolean;
  steering?: number;
}

export function newQueue(prompts: string[], options: QueueOptions, sessionId?: string,
  now = Date.now()): PromptQueue {
  if (!prompts.length || prompts.some(p => !p.trim()) || listError(prompts.join("\n\n")))
    throw new Error("Check the prompt list before starting.");
  return { ...options, id: crypto.randomUUID(), prompts, sessionId, results: [], started: now,
    itemStarted: now, retries: 0, attempt: 1, mode: "implement" };
}

export const inReview = (run: PromptQueue) => run.results.length === run.prompts.length;
export const activeQueue = (run: PromptQueue | null): run is PromptQueue & { paused?: undefined; ended?: undefined } => !!run && !run.ended && !run.paused;
export const heading = (text: string) => text.split("\n", 1)[0].replace(/^#{1,6}\s+/, "").slice(0, 160);
export const receipt = (run: PromptQueue) =>
  `MQ-${run.id.slice(0, 8)}-${run.results.length + 1}-${run.attempt}`;

export function withQueueNote(run: PromptQueue, input: string): PromptQueue {
  if (!activeQueue(run)) throw new Error("This list is no longer running.");
  const text = input.trim().replace(/^\/?btw(?:\s*[:,]\s*|\s+|$)/i, "").trim();
  if (!text) throw new Error("Write a clarification before sending.");
  const notes = [...(run.notes ?? []), { text, item: run.results.length }];
  const problem = listError(notes.map(note => note.text).join("\n"));
  if (problem) throw new Error(problem);
  // A note arriving between a malformed reply and its report-only retry
  // needs a real adjustment turn, not just another copy of the report.
  return !run.sent && run.mode === "report"
    ? { ...run, notes, mode: "implement", followUp: true, correction: undefined }
    : { ...run, notes };
}

export function pendingNotes(run: PromptQueue) {
  return (run.notes?.length ?? 0) > (run.sentNotes ?? 0);
}

export function dispatchTurn(run: PromptQueue, now: number): PromptQueue {
  return { ...run, sent: now, sentNotes: run.notes?.length ?? 0, steering: undefined,
    retryAt: undefined, retryReason: undefined };
}

/** A separate, identifiable user echo can steer the current turn. Keep the
 * original receipt and never treat the steering message as a new task. */
export function steeringRequest(run: PromptQueue) {
  const index = run.sentNotes ?? 0;
  const note = run.notes?.[index];
  if (!note || !run.received || !run.sent || run.mode === "report" || run.steering !== undefined) return;
  return `${receipt(run)} · Note ${index + 1}\nApply this clarification to your current work and keep the original final reply format.\n${note.text}`;
}

function summary(run: PromptQueue) {
  return run.results.map((r, i) => `${i + 1}. ${heading(run.prompts[i])} [${r.status}] ${r.body.slice(0, 450)}`).join("\n").slice(-18000);
}

/** The agent only sees this item. MADE owns the cursor and schedules the suite. */
export function queueRequest(run: PromptQueue): string {
  const marker = receipt(run);
  const review = inReview(run);
  const task = review ? "Final verification" : `Task ${run.results.length + 1} of ${run.prompts.length}`;
  const notes = run.notes?.map((note, i) => `${i + 1}. ${note.text}`).join("\n");
  const team = run.team
    ? "Lead a team when your CLI supports delegation. Delegate independent, non-overlapping work to available agents. Integrate their results, wait for every worker and verify the combined change yourself. Otherwise work solo. Mention which you used."
    : "Work as a single agent.";
  const prior = review || run.mode === "recover" ? summary(run) :
    run.results.map((r, i) => r.status === "blocked" ? `#${i + 1} ${heading(run.prompts[i])}: ${r.body.slice(0, 280)}` : "").filter(Boolean).join("\n");
  const work = review
    ? "Run the complete test suite for all affected files and features only. Inspect the changes, fix relevant failures and rerun. Report real commands and outcomes. Use BLOCKED if tests could not run, FAIL for remaining failures. Do not claim unverified success. Highlight any decisions and alternatives from this review, and any corrections to the per-item test steps."
    : "Implement this one prompt fully. Run focused checks where useful, fix regressions and retest. If it depends on blocked work or remains blocked after reasonable attempts, explain the blocker and how to unblock it. Do not start another item.";
  const format = review
    ? `${marker} PASS (or FAIL or BLOCKED)
Checks: final run only, N/N tests passed or the actual failed/blocked counts and affected scope, no commands or paths
Review: one short sentence on remaining risks, fixes or corrections to test steps
Caveat: skipped checks, pre-existing errors or limitations, or none`
    : `${marker} DONE (or BLOCKED)
Result: one precise sentence (max 24 words) describing the user-visible change or blocker, no paths
Implementation: one useful detail about how it works, no file lists
Checks: one short outcome with counts or why skipped
Test: 1–3 short numbered manual steps with expected results, one per line`;
  const decisions = `Decision: none
For each real decision replace "Decision: none" with this group of separate lines. Repeat Alternative for each viable option. Do not invent choices.
Decision: short question the user can revisit
Selected: recommended option you implemented
Reason: why you chose it, one sentence
Alternative: one specific alternative
Change: how to switch later`;
  return [
    `${marker} · ${task}`,
    "This is an unattended run. Resolve routine decisions yourself using your recommended reversible choice. Do not pause to ask the user or present a choice menu. Record the choice, reasoning and alternatives for review afterward. Stay within authorized permissions. If a necessary action is not authorized, use a safe alternative or report the item BLOCKED so independent work can continue.",
    review && run.correction
      ? `Correct the verification report once using the existing evidence. ${run.correction} Do not edit files or repeat work. Provide the actual final test counts or the exact check and outcome. Report FAIL for unresolved failures and BLOCKED if tests were not run or cannot be verified.`
      : run.mode === "report"
      ? "Your previous reply lacked the required result. Only return the missing report for that same task from the available evidence. Do not repeat work. If uncertain use BLOCKED."
      : [team, work, run.mode === "recover" && "This is a retry. Inspect existing work first and resume only what is unfinished. Never repeat irreversible actions.",
        "Preserve unrelated work and limit changes to the requested scope. During substantial work, post occasional public estimates on a line like Progress: 40% when supported."].filter(Boolean).join(" "),
    prior && run.mode !== "report" && "Recorded earlier outcomes for context only:\n" + prior,
    !review && run.mode !== "report" && "Requested work:\n" + run.prompts[run.results.length],
    notes && "User clarifications for this and remaining tasks, in order. Later clarifications take precedence where relevant:\n" + notes,
    run.followUp && run.mode !== "report" &&
      "This is a clarification of the previous turn. Inspect the work already done and apply only the adjustments needed for the notes. Do not redo completed work. Verify the adjusted result and return the updated report for this same item.",
    // Keep the receipt in the visible tail so a scrolled Neon editor can
    // verify the paste before submitting it.
    "End this turn with a concise final reply using these labels. Replace the hints. Keep commands and file paths in Evidence only.\n" +
      format + "\n" + decisions + "\nEvidence: exact commands, outcomes and relevant files for the technical log\n\n" +
      `Start the reply with ${marker} and ONE status only. Omit parentheses.`,
  ].filter(Boolean).join("\n\n");
}

export function queueReport(run: PromptQueue): string {
  const done = run.results.filter(r => r.status === "done").length;
  return [
    "# Prompt list report",
    `${new Date(run.started).toISOString()} · ${run.team ? "Team requested" : "Solo"} · ${done}/${run.prompts.length} done · ${run.results.length - done} blocked`,
    run.paused && "Paused — " + run.paused,
    run.notes?.length && "## User clarifications\n\n" + run.notes.map(note =>
      `- ${note.item < run.prompts.length ? "Prompt " + (note.item + 1) : "Final review"} — ${note.text}`).join("\n"),
    run.ended && run.suite && "## Response\n\n" + finalAnswerText(run) + "\n\n## Verification details",
    ...run.prompts.map((text, i) => {
      const result = run.results[i];
      const body = result?.body.replace(/^(Result|Implementation|Checks|Test|Decision|Selected|Reason|Alternative|Change|Evidence):[ \t]*/gim, "\n**$1**  \n").trim();
      return `## ${i + 1}. ${heading(text)}\n\n${result ? "**" + result.status.toUpperCase() + "**\n\n" + body : "Unverified"}`;
    }),
    "## Final focused suite\n\n" + (run.suite ? "**" + run.suite.status.toUpperCase() + "**\n\n" + run.suite.body : "Awaiting verification"),
    run.suite?.issue && run.unverified && "### Unverified agent response\n\n" + run.unverified,
  ].filter(Boolean).join("\n\n") + "\n";
}

export function pauseQueue(run: PromptQueue, reason: string): PromptQueue {
  return { ...run, paused: reason };
}

export function requiresConversationChoice(run: PromptQueue, sessionId?: string) {
  return !run.sessionId || run.sessionId !== sessionId;
}

export function resumeQueue(run: PromptQueue, sessionId?: string, now = Date.now(), confirmed = false): PromptQueue {
  if (run.ended) return run;
  if (!confirmed && requiresConversationChoice(run, sessionId)) throw new Error("Confirm the destination conversation first.");
  const resume = run.sent || requiresConversationChoice(run, sessionId);
  return { ...run, sessionId, paused: undefined, retries: 0, sent: undefined, candidate: undefined, steering: undefined,
    received: false, attempt: run.attempt + 1, mode: resume ? "recover" : run.mode,
    retryAt: run.retryAt && run.retryAt > now ? run.retryAt : undefined };
}

function needsReview(run: PromptQueue, issue: string, now: number, reply?: string): PromptQueue {
  const reports = [run.unverified, reply?.slice(0, 4000)].filter(Boolean);
  return {
    ...run, ended: now, paused: undefined, correction: undefined, sent: undefined, received: false,
    retryAt: undefined, retryReason: undefined, candidate: undefined, estimate: undefined, steering: undefined,
    unverified: [...new Set(reports)].join("\n\n") || undefined,
    suite: { status: "blocked", issue, body: recordChoices(run, "Checks: Unverified\nReview: " + issue) },
  };
}

export function retryQueue(run: PromptQueue, reason: string, when: number, reportOnly = false): PromptQueue {
  if (inReview(run) && run.correction && !pendingNotes(run) && run.sent && run.received)
    return needsReview(run, run.correction, Date.now(), run.candidate);
  if (inReview(run) && run.retries >= 2 && reportOnly)
    return needsReview(run, "The agent did not return a verifiable final report.", Date.now(), run.candidate);
  if (run.retries >= 2) return pauseQueue(run, reason + " Automatic retries exhausted.");
  return { ...run, sent: undefined, received: false, candidate: undefined, estimate: undefined, steering: undefined,
    retryAt: when, retries: run.retries + 1, retryReason: reason, attempt: run.attempt + 1,
    mode: reportOnly && !pendingNotes(run) ? "report" : "recover" };
}

function normalize(text: string) {
  return text.replace(/\r/g, "").trim().split("\n").map(line =>
    line.trim().replace(/^[#*\x60 ]+|[*\x60]+$/g, "").replace(/^([\w ]+):\*\*\s*/, "$1: ")).join("\n");
}

// A confirmed delivery followed by a persistently idle editor has the same
// bounded report recovery as a completed turn with no usable final reply.
// Never treat a progress fragment as proof of completion.
export function missingQueueReply(run: PromptQueue, now: number): PromptQueue {
  if (!activeQueue(run) || !run.sent || !run.received) return run;
  return finish(run, "", now);
}

function recordChoices(run: PromptQueue, body: string) {
  for (const choice of run.choices ?? []) {
    if (choice.item !== run.results.length) continue;
    const blocks = body.split(/(?=^Decision:)/im);
    const existing = blocks.findIndex(block => reportFields(block)("decision") === choice.question);
    const block = existing === -1 ? "Decision: " + choice.question : blocks[existing];
    const field = reportFields(block);
    const lines = [block.trimEnd()];
    if (!field("selected")) lines.push("Selected: " + choice.selected);
    if (!field("reason")) lines.push("Reason: The agent recommended this option during the run.");
    const options = [field("alternative"), field("alternatives")].join("\n").split(/\n|\s+\|\s+/);
    for (const option of choice.alternatives) {
      if (!options.includes(option)) lines.push("Alternative: " + option);
    }
    blocks[existing === -1 ? blocks.length : existing] = lines.join("\n");
    body = blocks.map(block => block.trimEnd()).join("\n");
  }
  return body;
}

function finish(run: PromptQueue, response: string, now: number): PromptQueue {
  if (pendingNotes(run)) {
    // This result predates a new note. Keep the same task and roll over
    // the receipt so a delayed result cannot advance the clarification.
    return { ...run, sent: undefined, received: false, followUp: true, mode: "implement", steering: undefined, correction: undefined,
      attempt: run.attempt + 1, retries: 0, estimate: undefined, candidate: undefined, unverified: undefined };
  }
  const [first, ...lines] = normalize(response).split("\n");
  const status = first.split(/\s+/);
  let body = lines.join("\n").trim();
  const field = reportFields(body);
  const receiptOk = status[0] === receipt(run) && status.length === 2;
  const review = inReview(run);
  let outcome = status[1]?.toLowerCase();
  let unverified: string | undefined;
  const checks = field("checks");
  const issue = review && receiptOk && outcome === "pass" ? passIssue(body) : undefined;
  if (!receiptOk || !checks || issue || body.length > 24000 || listError(body) ||
      (review ? !["pass", "fail", "blocked"].includes(outcome) || !field("review")
        : !["done", "blocked"].includes(outcome) || !field("result") ||
          (outcome === "done" && (!(field("test") || field("tests")) || !field("decision"))))) {
    unverified = response.slice(0, 4000) || run.candidate?.slice(0, 4000) || run.unverified;
    if (review && run.correction) {
      return needsReview(run, issue || run.correction, now, unverified);
    }
    if (review && receiptOk && outcome === "pass") {
      const correction = issue || "The PASS report is incomplete.";
      const retry = retryQueue({ ...run, retries: 0, unverified }, "Checking test evidence", now + 1500, true);
      return { ...retry, correction };
    }
    if (review && run.retries >= 2)
      return needsReview(run, "The agent did not return a verifiable final report.", now, response);
    if (run.retries < 2) {
      if (!review && !receiptOk && run.received && run.mode !== "report" && routineQuestion(response || run.candidate || ""))
        return retryQueue({ ...run, unverified }, "Continuing with the agent’s recommendation", now + 1500);
      return retryQueue({ ...run, unverified }, "Requesting the missing report", now + 1500, true);
    }
    // The turn explicitly ended but even the report-only follow-ups were
    // incomplete. Continue independent tasks without inventing success.
    outcome = "blocked";
    body = "Result: Could not verify the agent’s reply. Inspect the changes before retrying.\nChecks: unverified";
  }
  body = recordChoices(run, body);
  const clean: PromptQueue = { ...run, received: false, sent: undefined, candidate: undefined, followUp: false, correction: undefined,
    unverified: undefined, estimate: undefined, retries: 0, mode: "implement", attempt: 1, retryAt: undefined, retryReason: undefined };
  if (review) {
    return { ...clean, ended: now, paused: undefined, suite: { status: outcome as Suite["status"], body } };
  }
  return { ...clean, itemStarted: now, results: [...run.results,
    { status: outcome as ItemResult["status"], body, unverified, duration: Math.max(0, now - run.itemStarted) }] };
}

export function queueReplay(run: PromptQueue, rows: readonly ChatMessage[], cli: TerminalType) {
  const marker = receipt(run) + " ";
  const first = rows.findIndex(row => row.role === "user" && !row.question && row.text.trimStart().startsWith(marker));
  if (first >= 0) return rows.slice(first);
  if (cli !== "codex") return rows.filter(row => row.role === "assistant" && row.text.includes(marker));
  // A bounded replay can start after our prompt. Codex stores the answer
  // and its completion separately. Never pair it with another turn's end.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.role !== "assistant" || row.phase === "progress" || !row.text.includes(marker) ||
        !normalize(row.text).startsWith(marker)) continue;
    if (rows[i + 1]?.role === "complete") return rows.slice(i, i + 2);
    if (i === rows.length - 1 || row.phase === "final") return [row];
    return [];
  }
  return [];
}

/** Consume public records from the bound session. Silence, command output and
 * the assignment itself are never proof of either execution or completion. */
export function observeQueue(run: PromptQueue, messages: readonly ChatMessage[], now = Date.now(), cli?: TerminalType): PromptQueue {
  if (run.ended || !run.sent) return run;
  let next = run;
  const id = receipt(run);
  for (const row of messages) {
    if (row.role === "user") {
      if (row.question) continue;
      if (row.text.trimStart().startsWith(id + " · Note ")) {
        if (next.steering !== undefined &&
            row.text.trim().replace(/\r/g, "") === steeringRequest({ ...next, steering: undefined })) {
          next = { ...next, sentNotes: next.steering + 1, steering: undefined };
        }
      } else if (row.text.trimStart().startsWith(id + " ")) {
        if (!next.received) next = { ...next, received: true };
      } else if (next.received) {
        return pauseQueue(next, "Another prompt entered this session. Check the terminal before resuming.");
      }
    } else if (row.role === "assistant") {
      const text = normalize(row.text);
      const tagged = text.startsWith(id + " ");
      if (!next.received && !tagged) continue;
      if (/^MQ-[a-f0-9]+-\d+-\d+\b/i.test(text) && !tagged) continue;
      // Neon emits a completed, tool-free planner step when it acknowledges
      // a live note. That step looks final even while the task is running.
      // Keep listening for the same receipt, including in this very batch.
      const finished = row.phase === "final" || (cli === "agy" && row.phase === "candidate");
      if (row.phase === "progress" || (cli === "agy" && finished && !tagged)) {
        const estimate = /^Progress:\s*(\d{1,2})%/im.exec(text);
        if (estimate) next = { ...next, estimate: +estimate[1] };
        if (finished) next = { ...next, candidate: row.text.slice(0, 24001) };
      } else if (finished) {
        return finish(next, row.text, now);
      } else {
        next = { ...next, candidate: row.text.slice(0, 24001) };
      }
    } else if (row.role === "complete" && (next.candidate || next.received)) {
      return finish(next, next.candidate ?? "", now);
    }
  }
  return next;
}

// After a handoff the old conversation no longer owns the checklist.
// Keep its useful outcome without reviving progress or an unchecked PASS.
function earlierReply(status: string, body: string) {
  const field = reportFields(body);
  if (status === "DONE" || (status === "BLOCKED" && field("result"))) {
    if (!field("result")) return "Task report needs review.";
    const task = describeTask({ body, status: status === "DONE" ? "done" : "blocked", duration: 0 });
    return (status === "BLOCKED" ? "Blocked · " : "") + task.result;
  }
  const suite = verifiedSuite({ body, status: status === "PASS" ? "pass" : status === "FAIL" ? "fail" : "blocked" });
  const report = describeSuite(suite);
  return [report.summary, report.review, report.caveat].filter(Boolean).join("\n\n");
}

/** Keep the queue protocol out of Chat and its turn rail. The raw rows
 * still go to the observer, with all command output visible in Terminal. */
export function visibleQueueChat(rows: ChatMessage[], id?: string, anchor?: ChatMessage): ChatMessage[] {
  let own = false;
  let earlier = false;
  let placed = false;
  const visible: ChatMessage[] = [];
  for (const row of rows) {
    if (row.role === "user" && !row.question) {
      const match = /^MQ-([a-f0-9]{8})-\d+-\d+ · (Task \d+ of \d+|Final verification|Note \d+)/.exec(row.text);
      own = !!match && match[1] === id?.slice(0, 8);
      earlier = !!match && !own;
      if (own && anchor && !placed) {
        visible.push(anchor);
        placed = true;
      }
      if (match && !own) {
        visible.push({ ...row, text: "Prompt list · " + match[2] });
        continue;
      }
    }
    if (own) continue;
    if (earlier && row.role === "assistant" && /^Progress:\s*\d+%\s*$/i.test(row.text)) continue;
    const reply = row.role === "assistant" && /^MQ-[a-f0-9]{8}-\d+-\d+ (DONE|BLOCKED|PASS|FAIL)\b/.exec(row.text);
    if (reply) {
      if (!id || !row.text.startsWith("MQ-" + id.slice(0, 8) + "-"))
        visible.push({ ...row, text: earlierReply(reply[1], row.text.slice(reply[0].length).trim()) });
    } else visible.push(row);
  }
  return visible;
}
