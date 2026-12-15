import type { TerminalType } from "../types";
import { chooseKeys, inspectDialog } from "./composer-dialog.ts";
import { loginPrompt } from "./cli-login.ts";
import type { PromptQueue } from "./prompt-queue.ts";
import type { Frame, QueueWriter } from "./queue-transport.ts";

export interface RoutineChoice {
  item: number;
  question: string;
  selected: string;
  alternatives: string[];
}

// Only reversible preferences in a complete CLI question card.
// In particular an approval, trust prompt, shell or ambiguous recommendation
// must never get an automatic keystroke.
const routine = /\b(?:layout|spacing|typography|font|align(?:ment)?|orientation|icon|colou?r|theme|visual style|label|placement|sort order|density|animation|button style|tab position|naming convention|capitalization|indentation|formatting style)\b/i;
const consequential = /\b(?:data|account|billing|payment|purchase|charge|cost|price|subscription|key|token|secret|sensitive|private|policy|review|role|share|external|upload|send|post|publish|push|deploy|merge|commit|production|release|network|download|connect|login|sign.?in|use tool|write|replace|move|remove|discard|reset|erase|destructive|irreversible|backup|revert|migrate|disable|enable|bypass|execute|script|shell|terminal|admin|root|access|folder|directory|config|settings)\b|:\/\/|[<>\x60$|\\]/i;
const recommended = /\s*(?:\(recommended\)|\[recommended\])\s*$/i;

// Some agents end a turn with a preference question instead of using a
// picker. Ask the agent to finish the original task under the same limits.
// Never echo question text or type an affirmative answer into a terminal.
export function routineQuestion(text: string) {
  return text.length <= 1200 && routine.test(text) && !consequential.test(text)
    && !/\b(?:approve|allow|permission|trust|authorize|command|confirm|install|delete|overwrite|proceed)\b/i.test(text)
    && /\b(?:which|what|how|where|should I|would you prefer|do you prefer)\b[^?\n]*\?/i.test(text);
}

export function recommendedChoice(cli: TerminalType, frame: Frame, item: number) {
  if (!frame.bottom || loginPrompt(cli, frame.lines, true)) return;
  const dialog = inspectDialog(frame.lines, cli);
  if (dialog.kind !== "question" || !routine.test(dialog.question) ||
      (!dialog.progress && !dialog.allowsSkip) ||
      [dialog.question, ...dialog.options].some(text => consequential.test(text) || text.length > 200)) return;
  const marked = dialog.options.filter(option => recommended.test(option));
  if (marked.length !== 1) return;
  const index = dialog.options.indexOf(marked[0]);
  const selected = marked[0].replace(recommended, "").trim();
  if (!selected || dialog.options.some(option => /…|\.\.\.|[\u200b-\u200f]/u.test(option))) return;
  const choice: RoutineChoice = {
    item, question: dialog.question, selected, alternatives: dialog.options.filter((_, n) => n !== index),
  };
  return { choice, index, dialog };
}

export async function chooseRoutine(cli: TerminalType, frame: Frame, item: number, io: {
  current: () => boolean;
  write: QueueWriter;
  read: () => Promise<Frame>;
  delay?: (ms: number) => Promise<void>;
}): Promise<RoutineChoice | undefined> {
  const match = recommendedChoice(cli, frame, item);
  if (!match || !io.current()) return;
  const wait = io.delay ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const verify = async (selected: number) => {
    await wait(180);
    if (!io.current()) return false;
    const fresh = await io.read().catch(() => null);
    if (!io.current() || !fresh) return false;
    const actual = recommendedChoice(cli, fresh, item);
    return !!actual && JSON.stringify(actual.dialog) === JSON.stringify({ ...match.dialog, selected });
  };
  if (!await verify(match.dialog.selected) || !io.current()) return;
  const keys = chooseKeys(match.dialog, match.index);
  if (!keys) return;
  if (keys.length > 1) {
    // Verify the actual highlight after movement, before confirming.
    if (!await io.write(keys.slice(0, -1)) || !await verify(match.index)) return;
  }
  if (io.current() && await io.write("\r")) return match.choice;
}

export type QueueAlert = { kind: "finished" | "permission"; body: string };

export function queueAlert(previous: PromptQueue | null, next: PromptQueue | null): QueueAlert | undefined {
  if (!previous || !next || previous.id !== next.id || previous.ended || previous.paused) return;
  if (next.ended) {
    const done = next.results.filter(result => result.status === "done").length;
    const success = next.suite?.status === "pass" && done === next.prompts.length;
    return { kind: "finished", body: success
      ? "Prompt list complete · " + done + "/" + done + " done · Checks passed"
      : "Prompt list needs review · " + done + "/" + next.prompts.length + " done · " +
        (next.suite?.issue ? "Unverified checks" : next.suite?.status === "fail" ? "Checks failed"
          : next.suite?.status === "pass" ? "Blocked tasks" : "Checks blocked") };
  }
  if (next.paused) return { kind: "permission", body: "Prompt list paused · Review the saved checkpoint in MADE." };
}

// A redraw can briefly look like a menu. Wait for a sustained blocker and
// send only once until work actually resumes.
export function blockerAlert() {
  let since: number | undefined;
  let notified = false;
  return (waiting: boolean, now: number): QueueAlert | undefined => {
    if (!waiting) {
      since = undefined;
      notified = false;
      return;
    }
    since ??= now;
    if (notified || now - since < 15000) return;
    notified = true;
    return { kind: "permission", body: "Prompt list waiting · The CLI needs a response in MADE." };
  };
}
