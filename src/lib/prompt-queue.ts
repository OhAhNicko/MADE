import type { ChatMessage } from "./composer-turns";
import type { TerminalType } from "../types";
import { listError } from "./prompt-list.ts";
import { restartInstructions, stopInstructions, stopReport, type WorkCounts } from "./work-handoff.ts";
import { describeSuite, describeTask, finalAnswerText, reportFields } from "./queue-report.ts";
import { passIssue, verifiedSuite } from "./queue-evidence.ts";
import { routineQuestion, type RoutineChoice } from "./queue-events.ts";
import type { PromptRef } from "./prompt-library.ts";
import type { PromptWorkspace } from "./prompt-git";

export type ItemResult = {
  status: "done" | "blocked"; body: string; duration: number; unverified?: string;
  // Independent of transport/report retries, which reset between turns.
  recovery?: "pending" | "attempted";
  // Length of the note log when this version of the result was recorded.
  notesThrough?: number;
};
export type Suite = { status: "pass" | "fail" | "blocked"; body: string; issue?: string };
export type QueueOptions = {
  team: boolean; awake: boolean;
  isolated?: boolean;
  promptRefs?: (PromptRef | null)[];
  listRef?: PromptRef;
};
export interface QueueNote {
  text: string;
  item: number;
  // Older checkpoints only have composer notes, which carry forward.
  scope?: "prompt";
}
export interface PromptQueue extends QueueOptions {
  id: string;
  sessionId?: string;
  workspace?: PromptWorkspace;
  conversation?: "fork" | "handoff" | "fresh";
  sourceSessionId?: string;
  context?: string;
  checkpoint?: { item: number; notes: number; ended?: number; suite?: Suite };
  prompts: string[];
  // Only opaque identifiers go in the JSON checkpoint. The PNGs are kept
  // separately in IndexedDB and local paths are resolved at dispatch time.
  imageIds?: string[][];
  results: ItemResult[];
  // First accepted delivery per original prompt. Retries must not recreate
  // a history entry the user has since cleared, even after a reload.
  deliveries?: (number | null)[];
  // A clarification can update a reported item without rewinding the list.
  revisit?: number;
  suite?: Suite;
  suiteRetried?: boolean;
  started: number;
  itemStarted: number;
  ended?: number;
  // Only an explicit Run/Resume action arms a queue after a process restart.
  paused?: string;
  pauseRequested?: boolean;
  // Only an intentional pause at a saved boundary qualifies for Resume all.
  pausedSession?: string;
  pauseReceipt?: string;
  pauseCounts?: WorkCounts;
  handoff?: string;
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
  // Index into the append-only note log. Only later notes that apply to
  // this turn need an echo or follow-up before it can be checked off.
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

export const queueItem = (run: PromptQueue) => run.revisit ?? run.results.length;
export const inReview = (run: PromptQueue) => queueItem(run) === run.prompts.length;
export const activeQueue = (run: PromptQueue | null): run is PromptQueue & { paused?: undefined; ended?: undefined } => !!run && !run.ended && !run.paused;
export const heading = (text: string) => text.split("\n", 1)[0].replace(/^#{1,6}\s+/, "").slice(0, 160);
export const receipt = (run: PromptQueue) =>
  `MQ-${run.id.slice(0, 8)}-${run.results.length + 1}-${run.attempt}`;

function clarificationText(input: string) {
  const text = input.replace(/\r\n?/g, "\n").trim().replace(/^\/?btw(?:\s*[:,]\s*|\s+|$)/i, "").trim();
  if (!text) throw new Error("Write a clarification before sending.");
  const problem = listError(text);
  if (problem) throw new Error(problem);
  return text;
}

function appliesTo(note: QueueNote, item: number) {
  return note.scope === "prompt" ? item === note.item : item >= note.item;
}

// Insertion order batches notes on the same row without losing the order
// in which the user requested changes to different prompts.
function pendingUpdates(run: PromptQueue, includeInterrupted = run.results.length === run.prompts.length) {
  const updates = new Set<number>();
  run.notes?.forEach((note, i) => {
    const result = run.results[note.item];
    if (note.scope === "prompt" && result && i >= (result.notesThrough ?? 0)) updates.add(note.item);
  });
  // Prioritize explicit notes. Automatically revisit interrupted items in
  // list order only after all independent prompts have had their first turn.
  if (includeInterrupted) run.results.forEach((result, item) => {
    if (result.recovery === "pending") updates.add(item);
  });
  return updates;
}

export function queueProgress(run: PromptQueue) {
  const updates = pendingUpdates(run, true);
  const done = run.results.filter((r, i) => r.status === "done" && !updates.has(i)).length;
  return { updates, done, blocked: run.results.length - updates.size - done };
}

export function withQueueNote(run: PromptQueue, input: string, target?: number): PromptQueue {
  if (run.pauseRequested) throw new Error("Wait for the list to resume before adding a note.");
  if (!activeQueue(run)) throw new Error("This list is no longer running.");
  if (target !== undefined && (!Number.isInteger(target) || target < 0 || target >= run.prompts.length))
    throw new Error("This prompt is no longer in the list.");
  const text = clarificationText(input);
  const note: QueueNote = target === undefined ? { text, item: queueItem(run) } : { text, item: target, scope: "prompt" };
  const notes = [...(run.notes ?? []), note];
  const problem = listError(notes.map(note => note.text).join("\n"));
  if (problem) throw new Error(problem);
  return attachNotes(run, notes);
}

export function revisePrompt(run: PromptQueue, item: number, input: string, sessionId?: string, now = Date.now()) {
  const space = run.workspace;
  if (!run.ended || !space || space.merged || space.dropped || !run.results[item] ||
    space.items.some(row => row.item === item && row.state !== "kept"))
    throw new Error("This task is no longer available for updates.");
  // An explicit revision opens the same list, preserving every other
  // result and attachment. The previous suite no longer covers the work.
  const open = { ...run, ended: undefined, suite: undefined, suiteRetried: undefined,
    sessionId, paused: undefined, pauseRequested: undefined, checkpoint: undefined };
  const revised = withQueueNote(open, input, item);
  return { ...revised, itemStarted: now };
}

// Also used if the editor became busy while a dispatch was being prepared.
// In that case the notes arrived while the queue was temporarily marked sent.
export function attachNotes(run: PromptQueue, notes: QueueNote[] | undefined): PromptQueue {
  if (!activeQueue(run) || !notes || notes === run.notes) return run;
  const next = { ...run, notes };
  if (run.sent) return next;
  if (inReview(next) && pendingUpdates(next).size) {
    const update = nextTurn(next, Date.now());
    // Keep an existing provider backoff when changing what runs next.
    return run.retryAt && run.mode !== "report"
      ? { ...update, retryAt: run.retryAt, retryReason: run.retryReason, retries: run.retries }
      : update;
  }
  // A note arriving between a malformed reply and its report-only retry
  // needs a real adjustment turn, not just another copy of the report.
  return run.mode === "report" && notes.slice(run.notes?.length ?? 0).some(note => appliesTo(note, queueItem(run)))
    ? { ...next, mode: "implement", followUp: true, correction: undefined }
    : next;
}

export function nextNoteIndex(run: PromptQueue) {
  const item = queueItem(run);
  return run.notes?.findIndex((note, i) => i >= (run.sentNotes ?? 0) && appliesTo(note, item)) ?? -1;
}

export function pendingNotes(run: PromptQueue) {
  return nextNoteIndex(run) !== -1;
}

export function dispatchTurn(run: PromptQueue, now: number): PromptQueue {
  return { ...run, sent: now, sentNotes: run.notes?.length ?? 0, steering: undefined,
    retryAt: undefined, retryReason: undefined };
}

/** A separate, identifiable user echo can steer the current turn. Keep the
 * original receipt and never treat the steering message as a new task. */
export function steeringRequest(run: PromptQueue) {
  if (run.pauseRequested) return;
  const index = nextNoteIndex(run);
  const note = run.notes?.[index];
  if (!note || !run.received || !run.sent || run.mode === "report" || run.steering !== undefined) return;
  const scope = note.scope === "prompt" ? `Prompt ${note.item + 1} only` : "Current and remaining tasks";
  return `${receipt(run)} · Note ${index + 1} · ${scope}\n${note.text}`;
}

function taskOutcome(result: ItemResult) {
  return reportFields(result.body)("result").replace(/\s+/g, " ").trim().slice(0, 160);
}

function summary(run: PromptQueue) {
  return run.results.map((r, i) =>
    `${i + 1}. [${r.status}] ${heading(run.prompts[i])} — ${taskOutcome(r)}`
  ).join("\n").slice(0, 18000);
}

function clarifications(run: PromptQueue, item: number) {
  const review = item === run.prompts.length;
  return run.notes?.flatMap((note, i) => {
    if (!review && !appliesTo(note, item)) return [];
    const scope = note.scope === "prompt" ? "Prompt " + (note.item + 1) + " only"
      : note.item === run.prompts.length ? "Final verification" : "From prompt " + (note.item + 1) + " onward";
    return [`${i + 1}. [${scope}] ${note.text}`];
  }).join("\n");
}

export function turnImages(run: PromptQueue) {
  return inReview(run) || run.mode === "report" ? [] : run.imageIds?.[queueItem(run)] ?? [];
}

/** The agent only sees this item. MADE owns the cursor and schedules the suite. */
export function queueRequest(run: PromptQueue, paths: string[] = []): string {
  const marker = receipt(run);
  const review = inReview(run);
  const item = queueItem(run);
  const interrupted = run.results[item]?.recovery === "pending";
  if (paths.length !== turnImages(run).length || paths.some(path => !path.trim() || /[\r\n"]/.test(path) || listError(path)))
    throw new Error("Could not verify the images for this prompt.");
  const task = review ? "Final verification" : `Task ${item + 1} of ${run.prompts.length}` +
    (interrupted ? " · Resume interrupted task" : run.revisit === undefined ? "" : " · Follow-up");
  const header = marker + " · " + task;
  const report = run.mode === "report";
  // Keep the receipt in the visible tail of a scrolled Neon draft. The
  // first line routes the reply, then the user's words come before ours.
  const status = review ? "PASS, FAIL or BLOCKED" : "DONE or BLOCKED";
  const reply = `First line: ${marker} followed by ${status}.`;
  if (report) {
    const guidance = review && run.correction
      ? "Correct the verification report once. Do not edit files. " + run.correction
      : "Only return the missing report. Do not repeat work. If interrupted, say so in Checks.";
    const labels = review ? "Checks: counts\nReview: issues" : "Result: change or blocker\nChecks: outcome\nTest: steps\nDecision: choice or none";
    return [header, guidance, labels, reply].join("\n");
  }

  const notes = clarifications(run, item);
  const scope = run.team
    ? "Delegate independent parts if supported. Wait for helpers and verify their work."
    : "Work as a single agent.";
  const taskScope = interrupted ? "Resume this interrupted task only. Verify existing changes and finish what’s missing."
    : run.mode === "recover" ? "Inspect existing work first. Finish only what remains."
    : run.followUp || run.revisit !== undefined ? "Make only the adjustments requested in the notes."
    : "Finish this task only.";
  return [
    header + "\n" + (review
      ? "Run the complete test suite for all affected files and features only. Fix issues and retest. Use FAIL for failures or BLOCKED if untested."
      : run.prompts[item]),
    notes && "Notes (latest wins):\n" + notes,
    run.isolated && !run.results.length && run.context && "Prior conversation (context only): " + run.context,
    run.workspace && (run.isolated ? "Work only in this checkout. Ignore earlier project paths. " : "") +
      "MADE checkpoints edits. Leave Git history and staging to MADE.",
    paths.length > 0 && "Inspect these images for this task:\n" +
      paths.map((path, i) => `Image ${i+1}: "${path}"`).join("\n"),
    run.handoff && run.mode === "recover" && "Resume this same task from the saved stopping point. " + restartInstructions + "\n" + run.handoff,
    review ? summary(run) : run.revisit !== undefined && "Previously: " + taskOutcome(run.results[item]),
    [!review && taskScope, scope, "Do not pause to ask about routine defaults. Respect permissions.",
      !review && "Test and refine. Check UI in the running app at desktop and mobile widths. Match nearby elements or explain any gaps."].filter(Boolean).join(" "),
    review ? "Report briefly:\nChecks: test counts\nReview: fixes and risks\nEvidence: commands"
      : "Brief lines:\nResult: change or why blocked\nChecks: outcome\nTest: steps + expected results\nDecision: none or question with Selected: Reason: Alternative: Change:\nOptional: Implementation: Evidence:",
    reply,
  ].filter(Boolean).join("\n\n");
}

export function queueReport(run: PromptQueue): string {
  const { done, blocked, updates } = queueProgress(run);
  return [
    "# Prompt list report",
    `${new Date(run.started).toISOString()} · ${run.team ? "Team requested" : "Solo"} · ${done}/${run.prompts.length} done · ${blocked} blocked`,
    run.paused && "Paused — " + run.paused,
    run.workspace?.verificationChanged && "Changes were edited after verification. The results below describe the previous version.",
    run.paused && run.handoff && "## Where the agent stopped\n\n" + run.handoff,
    run.notes?.length && "## User clarifications\n\n" + run.notes.map(note =>
      `- ${note.item < run.prompts.length ? "Prompt " + (note.item + 1) : "Final review"}${note.scope === "prompt" ? " only" : ""} — ${note.text}`).join("\n"),
    run.ended && run.suite && "## Response\n\n" + finalAnswerText(run) + "\n\n## Verification details",
    ...run.prompts.map((text, i) => {
      const result = run.results[i];
      const body = result?.body.replace(/^(Result|Implementation|Checks|Test|Decision|Selected|Reason|Alternative|Change|Evidence):[ \t]*/gim, "\n**$1**  \n").trim();
      const disposition = run.workspace?.items.find(entry => entry.item === i)?.state;
      const state = disposition && disposition !== "kept" ? disposition.toUpperCase()
        : result?.recovery === "pending" ? "RETRY PENDING · Interrupted"
        : updates.has(i) ? "UPDATE PENDING · Previous result" : result?.status.toUpperCase();
      return `## ${i + 1}. ${heading(text)}\n\n${result ? "**" + state + "**\n\n" + body : "Unverified"}`;
    }),
    "## Final focused suite\n\n" + (run.suite ? "**" + run.suite.status.toUpperCase() + "**\n\n" + run.suite.body : "Awaiting verification"),
    run.suite?.issue && run.unverified && "### Unverified agent response\n\n" + run.unverified,
  ].filter(Boolean).join("\n\n") + "\n";
}

export function pauseQueue(run: PromptQueue, reason: string): PromptQueue {
  return { ...run, pausedSession: undefined, pauseRequested: undefined, paused: reason };
}

// Keep ownership and transcript polling until the in-flight task has
// stopped. Between turns the saved cursor is already a safe boundary.
export function requestPause(run: PromptQueue, session?: string, counts?: WorkCounts): PromptQueue {
  if (!activeQueue(run) || run.pauseRequested) return run;
  return run.sent || run.checkpoint || run.workspace?.activeItem != null
    ? { ...run, pauseRequested: true, pauseReceipt: receipt(run), pauseCounts: counts } : savedPause(run,session);
}

export function savedPause(run: PromptQueue, session?: string): PromptQueue {
  return { ...pauseQueue(run, "Progress saved. You can close MADE and resume this list later."), pausedSession: session };
}

export function pauseInstruction(run: PromptQueue) {
  const marker = receipt(run);
  return marker + " · Pause\nIf this entire task and its helpers have already finished, send the original final report. Otherwise, " +
    stopInstructions(marker,run.pauseCounts);
}

// Recovery follows an explicit Resume on a new PTY, only after an idle
// interval allowed the previous conversation's final report to arrive.
export function recoverInterruptedTurn(run: PromptQueue): PromptQueue {
  return { ...run, sent: undefined, received: false, steering: undefined, candidate: undefined, pauseReceipt: undefined, pauseCounts: undefined,
    attempt: run.attempt + 1, mode: run.mode === "report" && !pendingNotes(run) ? "report" : "recover" };
}

export function requiresConversationChoice(run: PromptQueue, sessionId?: string) {
  return !run.sessionId || run.sessionId !== sessionId;
}

export function resumeQueue(run: PromptQueue, sessionId?: string, now = Date.now(), confirmed = false): PromptQueue {
  if (run.ended) return run;
  const different = requiresConversationChoice(run, sessionId);
  if (!confirmed && different) throw new Error("Confirm the destination conversation first.");
  const savedRetries = run.pausedSession && !different ? run.retries : 0;
  if (run.pausedSession) run = { ...run, pausedSession: undefined };
  const retryAt = run.retryAt && run.retryAt > now ? run.retryAt : undefined;
  // The interrupted suite predates a requested update. Run that update
  // first, then verify the combined work once with a fresh receipt.
  if (inReview(run) && pendingUpdates(run).size) {
    return { ...nextTurn(run, now), sessionId, paused: undefined, retryAt,
      retryReason: retryAt ? run.retryReason : undefined, retries: retryAt ? run.retries : 0 };
  }
  // Pausing stops the queue driver, not the CLI. Keep listening for the
  // acknowledged turn's original receipt in the same conversation. A fresh
  // attempt here would both discard its answer and repeat the assignment.
  if (run.sent && run.received && !different)
    return { ...run, paused: undefined };
  // An older checkpoint may have paused while pasting a missing-report
  // request. Retrying that request must not restart implementation.
  const recover = different || (run.sent && (run.mode !== "report" || pendingNotes(run)));
  return { ...run, sessionId, paused: undefined, retries: savedRetries, sent: undefined, candidate: undefined, steering: undefined,
    received: false, attempt: run.attempt + 1, mode: recover ? "recover" : run.mode, retryAt };
}

function needsReview(run: PromptQueue, issue: string, now: number, reply?: string): PromptQueue {
  const reports = [run.unverified, reply?.slice(0, 4000)].filter(Boolean);
  return {
    ...run, ended: now, paused: undefined, pauseRequested: undefined, handoff: undefined,
    correction: undefined, sent: undefined, received: false,
    retryAt: undefined, retryReason: undefined, candidate: undefined, estimate: undefined, steering: undefined,
    unverified: [...new Set(reports)].join("\n\n") || undefined,
    suite: { status: "blocked", issue, body: recordChoices(run, "Checks: Unverified\nReview: " + issue) },
  };
}

export function retryQueue(run: PromptQueue, reason: string, when: number, reportOnly = false): PromptQueue {
  if (inReview(run) && pendingUpdates(run).size)
    return { ...nextTurn(run, Date.now()), retryAt: when, retryReason: reason, retries: 1 };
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
    if (choice.item !== queueItem(run)) continue;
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

// The receipt's middle number identifies the next slot in the original
// sequence. Revisions share that slot and must always get a new attempt.
function nextTurn(run: PromptQueue, now: number): PromptQueue {
  const revisit = pendingUpdates(run).values().next().value;
  const interrupted = revisit !== undefined && run.results[revisit].recovery === "pending";
  return { ...run, handoff: undefined, pauseReceipt: undefined, pauseCounts: undefined, itemStarted: now, revisit, suiteRetried: undefined,
    sent: undefined, received: false, steering: undefined, sentNotes: undefined,
    candidate: undefined, followUp: false, correction: undefined, unverified: undefined,
    estimate: undefined, retries: 0, mode: interrupted ? "recover" : "implement", attempt: run.attempt + 1,
    retryAt: undefined, retryReason: undefined };
}

const stopReasons = [
  /\b(?:permission\w*|approv\w*|authori[sz]\w*|authenticat\w*|access|denied|forbidden|credentials?|password|sign[- ]?in|api key|secrets?)\b/i,
  /\b(?:quota|rate limit|network|offline|external|unavailable|dependenc(?:y|ies)|missing (?:file|key|token|data|tool)|failed|failures?|timeout|timed out)\b/i,
  /\b(?:cancell?ed|by (?:the )?user|user[- ](?:requested|interrupted|stopped)|requires? (?:the )?user|do not (?:retry|resume|continue))\b/i,
];

// Only an explicit interruption in a verified BLOCKED report can schedule
// work. Silence, malformed replies, quoted evidence and test failures cannot.
export function interruptedWork(body: string, review = false) {
  const field = reportFields(body);
  const result = field(review ? "review" : "result");
  const checks = field("checks");
  if (!result || !checks || stopReasons.some(reason => reason.test(body))) return false;
  const outcome = result + "\n" + checks;
  return /\breport(?:-only)? (?:request|prompt) (?:interrupted|cut short)\b/i.test(outcome) ||
    /(?:^|\b(?:work|implementation|task|turn|testing|verification|review|execution|run)\s+(?:(?:was|is|got|had been|has been)\s+)?)(?:interrupted|cut short)(?=$|[.,:]|\s+(?:during|while|before|by (?:(?:the|a) )?report)\b)/im.test(outcome);
}

function finish(run: PromptQueue, response: string, now: number): PromptQueue {
  if (run.pauseReceipt === receipt(run)) {
    if (normalize(response).split("\n",1)[0] === receipt(run) + " PAUSED") {
      const handoff = stopReport(response,receipt(run),run.pauseCounts);
      if (!handoff)
        return pauseQueue(run, "The handoff is missing stop or restart details. Review the current prompt before resuming.");
      return { ...recoverInterruptedTurn(run), handoff };
    }
  }
  // A note on a reported item invalidates even a successful suite in flight.
  // Finish that turn, then adjust the item and verify the combined work again.
  if (inReview(run) && pendingUpdates(run).size) return nextTurn(run, now);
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
    if (run.pauseRequested)
      return pauseQueue({ ...run, unverified }, "Pause needs review. No completed report or usable handoff was received.");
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
  if (review) {
    if (outcome === "blocked" && run.mode === "report" && !run.correction && !run.suiteRetried && interruptedWork(body, true))
      return { ...nextTurn(run, now), mode: "recover", suiteRetried: true };
    return { ...nextTurn(run, now), ended: now, paused: undefined, pauseRequested: undefined,
      suite: { status: outcome as Suite["status"], body } };
  }
  return recordItem(run, now, outcome as ItemResult["status"], body, unverified);
}

function recordItem(run: PromptQueue, now: number, status: ItemResult["status"], body: string, unverified?: string) {
  const results = [...run.results];
  const item = queueItem(run);
  const recovery = results[item]?.recovery ? "attempted"
    : !results[item] && status === "blocked" && !unverified && interruptedWork(body) ? "pending" : undefined;
  results[item] = { status, body, unverified, recovery, notesThrough: run.notes?.length,
    duration: (results[item]?.duration ?? 0) + Math.max(0, now - run.itemStarted) };
  return nextTurn({ ...run, results }, now);
}

export function blockMissingImages(run: PromptQueue, now: number) {
  if (!activeQueue(run) || run.sent || !turnImages(run).length) return run;
  return recordItem(run, now, "blocked",
    "Result: Could not prepare the attached images. This prompt was not sent.\nChecks: Not run.\n" +
    "Test: 1. Check the images and connection. 2. Reattach the images and retry this prompt.");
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

export function acknowledgeQueue(run: PromptQueue): PromptQueue {
  if (!run.sent || run.received) return run;
  const index = queueItem(run);
  if (inReview(run) || run.revisit !== undefined || run.mode === "report" || run.deliveries?.[index])
    return { ...run, received: true };
  const deliveries = [...(run.deliveries ?? [])];
  while (deliveries.length < index) deliveries.push(null);
  deliveries[index] = run.sent;
  return { ...run, received: true, deliveries };
}

/** Consume public records from the bound session. Silence, command output and
 * the assignment itself are never proof of either execution or completion. */
export function observeQueue(run: PromptQueue, messages: readonly ChatMessage[], now = Date.now(), cli?: TerminalType): PromptQueue {
  if (run.ended || !run.sent) return run;
  let next = run;
  const id = receipt(run);
  for (let i=0; i<messages.length; i++) {
    let row = messages[i];
    // Claude may split a single final response into adjacent text blocks.
    // Never join across visible activity, other turns or another receipt.
    if (cli === "claude" && next.pauseReceipt === id && row.role === "assistant" && row.phase === "final" &&
        normalize(row.text).split("\n",1)[0] === id + " PAUSED") {
      while (i+1 < messages.length && !row.text.trimEnd().endsWith(id + " STOPPED")) {
        const part = messages[i+1];
        if (part.role !== "assistant" || part.phase !== "final" ||
            (part.id && part.id !== row.id) || (/^MQ-/.test(part.text.trimStart()) &&
              normalize(part.text) !== id + " STOPPED")) break;
        row = {...row,text:row.text + "\n" + part.text};
        i++;
      }
    }
    if (row.role === "user") {
      if (row.question) continue;
      if (row.text.trim().replace(/\r/g, "") === pauseInstruction(run)) continue;
      if (row.text.trimStart().startsWith(id + " · Note ")) {
        if (next.steering !== undefined && next.steering === nextNoteIndex(next) &&
            row.text.trim().replace(/\r/g, "") === steeringRequest({ ...next, steering: undefined })) {
          next = { ...next, sentNotes: next.steering + 1, steering: undefined };
        }
      } else if (row.text.trimStart().startsWith(id + " ")) {
        next = acknowledgeQueue(next);
      } else if (next.received) {
        return pauseQueue(next, "Another prompt entered this session. Check the terminal before resuming.");
      }
    } else if (row.role === "assistant") {
      const text = normalize(row.text);
      const tagged = text.startsWith(id + " ");
      if (!next.received && !tagged) continue;
      if (tagged && row.phase !== "progress") next = acknowledgeQueue(next);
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
      const match = /^MQ-([a-f0-9]{8})-\d+-\d+ · (Task \d+ of \d+|Final verification|Note \d+|Pause)/.exec(row.text);
      own = !!match && match[1] === id?.slice(0, 8);
      earlier = !!match && !own;
      if (own && anchor && !placed) {
        visible.push(anchor);
        placed = true;
      }
      if (match && !own) {
        if (match[2] === "Pause") continue;
        visible.push({ ...row, text: "Prompt list · " + match[2] });
        continue;
      }
    }
    if (own) continue;
    if (row.role === "assistant" && /^MQ-[a-f0-9]{8}-\d+-\d+ PAUSED\b/.test(row.text)) continue;
    if (earlier && row.role === "assistant" && /^Progress:\s*\d+%\s*$/i.test(row.text)) continue;
    const reply = row.role === "assistant" && /^MQ-[a-f0-9]{8}-\d+-\d+ (DONE|BLOCKED|PASS|FAIL)\b/.exec(row.text);
    if (reply) {
      if (!id || !row.text.startsWith("MQ-" + id.slice(0, 8) + "-"))
        visible.push({ ...row, text: earlierReply(reply[1], row.text.slice(reply[0].length).trim()) });
    } else visible.push(row);
  }
  return visible;
}
