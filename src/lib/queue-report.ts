import type { ItemResult, PromptQueue, Suite } from "./prompt-queue";

export interface ReportDecision {
  question: string;
  selected: string;
  reason: string;
  alternatives: string[];
  change: string;
}

interface Field { key: string; value: string }
const label = /^(?:[-*]\s+)?(?:\*\*)?(Result|Implementation|Checks|Tests?|Decision|Selected|Reason|Alternatives?|Change|Review|Caveat|Evidence)(?:\*\*)?:\s*(?:\*\*)?\s*(.*)$/i;

// Old checkpoints contain wrapped Markdown and free-form decisions. Keep
// the raw response intact for the evidence view and derive display data.
function fields(body: string) {
  const values: Field[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = label.exec(line.trim());
    if (match) values.push({ key: match[1].toLowerCase(), value: match[2] });
    else if (values.length) values[values.length - 1].value += "\n" + line;
  }
  return values;
}

function read(values: Field[], key: string) {
  return values.filter(f => f.key === key).map(f => f.value.trim()).join("\n");
}

/** Use the same field boundaries for validation and rendering. In
 * particular a numbered list can start below a standalone Test label. */
export function reportFields(body: string) {
  const values = fields(body);
  return (key: string) => read(values, key);
}

// Hide machine-specific link destinations and flatten terminal soft wraps.
function plain(text: string, keepPaths = false) {
  const clean = text.replace(/(\w-)\n(?=\w)/g, "$1")
    .replace(/\[([^\]\n]+)\]\((?:file:|https?:|\/|[A-Za-z]:|\.{1,2}\/)[^)]*\)/gi, "$1")
    .replace(/\x60+|\*\*/g, "").replace(/\s+/g, " ").trim();
  return keepPaths ? clean : clean.replace(/(?:file:\/\/\/|(?:[A-Za-z]:[\\/]|\/)(?:[\w.-]+[\\/])+)([^\s)]+)/g,
    (_, path: string) => path.split(/[\\/]/).pop() || "");
}

function brief(text: string, limit = 220) {
  const value = plain(text);
  if (value.length <= limit) return value;
  const first = /^(.{15,}?[.!?])\s/.exec(value)?.[1];
  if (first && first.length <= limit) return first;
  return value.slice(0, limit - 1).replace(/\s+\S*$/, "").trimEnd() + "…";
}

function decisions(values: Field[]) {
  const result: ReportDecision[] = [];
  let decision: ReportDecision | undefined;
  for (const { key, value } of values) {
    const text = plain(value);
    if (key === "decision") {
      decision = undefined;
      if (!text || /^(?:none|n\/a|no (?:new |material |discretionary )?decisions?)(?:[.\s]|$)/i.test(text)) continue;
      decision = { question: text, selected: "", reason: "", alternatives: [], change: "" };
      result.push(decision);
    } else if (decision && text) {
      if (key === "selected") decision.selected = text;
      if (key === "reason") decision.reason = text;
      if (key === "change") decision.change = text;
      if (key === "alternative" || key === "alternatives")
        decision.alternatives.push(...text.split(/\s+\|\s+/));
    }
  }
  for (const d of result) {
    if (!d.selected) {
      // Only offer a clickable legacy choice when the comparison is
      // explicit. Never infer a decision from arbitrary implementation text.
      const pair = /^(?:chose |picked |selected |used |kept )?(.{1,120}?) (instead of|rather than|over) (.{1,120}?)(?:[.;]\s+(.+)|[.]?$)/i.exec(d.question);
      if (pair && !(pair[2].toLowerCase() === "over" && /^\d/.test(pair[3]))) {
        d.selected = pair[1];
        d.alternatives.unshift(pair[3]);
        d.reason ||= pair[4] ?? "";
      } else {
        d.selected = d.question;
      }
      d.question = "";
    }
    d.alternatives = [...new Set(d.alternatives.map(t => t.trim()))].filter(t =>
      t && !/^(?:none|n\/a)\.?$/i.test(t) && t.toLowerCase() !== d.selected.toLowerCase());
  }
  return result;
}

function steps(text: string) {
  // Only consecutive numbers are step boundaries. A score such as "10."
  // or a version number in the middle of a sentence is part of the test.
  let number = 1;
  const numbered = text.replace(/(^|\s)(\d{1,2})[.)]\s+/g, (all, _space, n) => {
    if (+n !== number) return all;
    number++;
    return "\n- ";
  });
  return numbered.split(/(?:^|\n)\s*[-*]\s+/).map(step => plain(step, true)).filter(Boolean);
}

function checks(text: string) {
  const value = plain(text);
  const passed = /\b(\d[\d,]*\s*\/\s*\d[\d,]*|\d[\d,]*) tests? (passed|failed|skipped)\b/i.exec(value);
  const suites = /\b(\d[\d,]*\s*\/\s*\d[\d,]*|\d[\d,]*) suites?\b/i.exec(value);
  if (passed) {
    const other = value.match(/\b\d[\d,]* tests? (?:failed|skipped)\b/gi) ?? [];
    return [...new Set([passed[0], ...other])].join(", ") + (suites ? " · " + suites[0] : "");
  }
  if (/^(?:npm|pnpm|yarn|npx|cargo|bun|python|node|git|ls|cat|grep|tsc|eslint|vitest|pytest)\s| && /i.test(value)) {
    const results = value.match(/\b(?:build|lint|typecheck|type check|tests?)\s+(?:passed|failed|skipped)\b/gi);
    if (results) return [...new Set(results)].join(" · ");
    return /\bfailed\b/i.test(value) ? "Checks failed" : /\bpassed\b/i.test(value) ? "Checks passed" : "";
  }
  return brief(value, 135);
}

export function describeTask(result: ItemResult) {
  const values = fields(result.body);
  return {
    result: brief(read(values, "result") || result.body),
    implementation: brief(read(values, "implementation"), 180),
    checks: checks(read(values, "checks")),
    steps: steps(read(values, "test") || read(values, "tests")),
    decisions: decisions(values),
  };
}

export function describeSuite(suite: Suite) {
  const values = fields(suite.body);
  if (suite.issue) return { summary: "Needs review", review: suite.issue, caveat: "", decisions: decisions(values) };
  const rawChecks = read(values, "checks");
  const review = read(values, "review");
  const explicit = read(values, "caveat");
  const existing = /\b\d+\s+pre-existing (?:unrelated )?(?:type(?:script)? )?(?:errors?|warnings?)(?: in [\w.-]+)?/i.exec(plain(rawChecks + " " + review));
  const caveat = explicit && !/^none\.?$/i.test(explicit) ? brief(explicit)
    : existing?.[0] ?? "";
  const short = checks(rawChecks);
  const summary = suite.status === "pass" ? short || "Focused checks passed"
    : [suite.status === "fail" ? "Verification failed" : "Verification blocked", short].filter(Boolean).join(" · ");
  return { summary, review: brief(review), caveat, decisions: decisions(values) };
}

export function changeDraft(task: string, decision: ReportDecision, alternative?: string) {
  return [
    "Follow up on " + task.replace(/[.!?]+$/, "") + ".",
    decision.question,
    "The current choice is “" + decision.selected + "”.",
    alternative ? "Switch to “" + alternative + "”. Keep unrelated behavior unchanged and rerun the affected tests."
      : "Keep unrelated behavior unchanged and rerun the affected tests. My preferred change is ",
  ].filter(Boolean).join(" ");
}

export interface ReviewDraft {
  base: string;
  draft: string;
  changes: Map<string, string>;
}

export function prepareReview(previous: ReviewDraft | null, current: string, key: string, text: string): ReviewDraft {
  const untouched = previous?.draft === current ? previous : null;
  const base = untouched?.base ?? current;
  const changes = new Map(untouched?.changes);
  changes.set(key, text);
  return { base, changes, draft: [base, ...changes.values()].filter(Boolean).join("\n\n") };
}

export function finalAnswerText(run: PromptQueue) {
  if (!run.suite || !run.ended) return "";
  const suite = describeSuite(run.suite);
  const tasks = run.results.map((entry, i) => {
    const task = describeTask(entry);
    return [
      (i + 1) + ". " + (entry.status === "blocked" ? "Blocked — " : "") + task.result,
      ...task.steps.map((step, index) => "   " + (index + 1) + ". " + step),
      ...task.decisions.map(decisionText),
    ].join("\n");
  });
  return [...tasks, [suite.summary, suite.review, suite.caveat, ...suite.decisions.map(decisionText)].filter(Boolean).join("\n")].join("\n\n");
}

function decisionText(d: ReportDecision) {
  return [d.question, "Selected — " + d.selected, d.reason,
    ...d.alternatives.map(option => "Alternative — " + option), d.change].filter(Boolean).join("\n");
}
