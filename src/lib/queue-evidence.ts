import type { Suite } from "./prompt-queue.ts";
import { reportFields } from "./queue-report.ts";

const failed = "The reported checks include an unresolved failure.";
const missing = "The agent did not report running the affected tests.";
const unsupported = "The agent did not provide a test count or a check with a verifiable outcome.";

// Read only outcomes. A manual test instruction or an alternative may
// legitimately describe a failure that the user should try to reproduce.
function outcome(text: string) {
  return text.replace(/[\x60*]/g, "").replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/\s+/g, " ").trim()
    // Neutral counts must not read as either "no tests" or "tests failed".
    .replace(/\b(?:0|zero|no)(?:\s*(?:\/|of)\s*\d+)? (?:tests? |checks? |suites? )?(?:failures?|failed|failing|errors?|skipped)\b/gi, "")
    .replace(/\b(?:0|zero|no) (?:failed|failing|skipped) (?:tests?|checks?|suites?)\b/gi, "")
    .replace(/\b(?:failed|failures?|errors?|skipped)\s*[:=]\s*0\b/gi, "")
    .replace(/\b(?:\d+ )?(?:tests? )?failed (?:initially|at first|on the first attempt|before the fix)\b/gi, "");
}

const noTests = [
  /\b(?:no|zero|0) (?:(?:automated|relevant|affected|matching) )?(?:tests?|checks?|suites?|passed)\b/i,
  /\b(?:tests?|checks?|suites?) (?:(?:were|was|have been|are|did|could) )?(?:not (?:run|executed|performed)|never ran|skipped|unavailable)\b/i,
  /\b(?:did not|didn't|could not|couldn't|unable to) (?:run|execute) (?:(?:the|any|affected|automated|focused) ){0,2}(?:tests?|checks?|suite)\b/i,
  /\b(?:passed|tests? run)\s*[:=]\s*0\b/i,
];

const failures = [
  /\b(?:[1-9]\d*|one|a|an|new) (?:tests? |checks? |suites? )?(?:fail(?:ed|ing|ures?)?|errors?|errored)\b/i,
  /\b(?:failures?|failed|errors?)\s*[:=]\s*[1-9]\d*\b/i,
  /\b(?:tests?|checks?|suites?|build|lint|type ?check|review) (?:(?:is|are|has|have|still) ){0,2}fail(?:s|ed|ing)?\b/i,
  /\b(?:exit(?:ed)?(?: with)?(?: code)?|status code|returned)\s*[:=]?\s*-?[1-9]\d*\b/i,
  /\b(?:did not|didn't|could not|couldn't|does not|doesn't) (?:pass|succeed)\b|\bnot all (?:tests?|checks?) passed\b/i,
  /\b(?:pytest|vitest|jest|tsc|eslint) failed\b/i,
  /(?:^|\s)FAIL(?:ED)?(?:$|[\s:])/,
];

// A build or lint command alone cannot substantiate the affected test suite.
// Allow explicit assertions for projects with no dedicated test runner.
const testCommand = /(?:^|\s)(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet|make|gradle|mvn) (?:run )?(?:test|check)|pytest|vitest|jest|node --test|unittest|playwright test|grep|diff|test -\w+)\b/i;
const success = /\b(?:pass(?:ed)?|succeeded|successful|exit(?:ed)?(?: with)?(?: code)?\s*[:=]?\s*0|ok)\b/i;
const passedCount = /\b[1-9]\d* (?:tests? |checks? |suites? |specs? )?(?:passed|succeeded)\b|\b(?:passed|successful)\s*[:=]\s*[1-9]\d*\b/i;

export function passIssue(body: string): string | undefined {
  const field = reportFields(body);
  const checks = outcome(field("checks"));
  if (!checks || /^(?:none|n\/a|unavailable|not run|skipped|actual commands)\b/i.test(checks)) return missing;
  const evidence = outcome(field("evidence"));
  for (const text of [checks, evidence, outcome(field("review")), outcome(field("caveat"))]) {
    if (noTests.some(pattern => pattern.test(text))) return missing;
    if (failures.some(pattern => pattern.test(text))) return failed;
    for (const match of text.matchAll(/\b(\d+)\s*(?:\/|of)\s*(\d+)\s*(?:tests?|checks?|suites?|passed)\b/gi)) {
      if (+match[2] === 0) return missing;
      if (+match[1] !== +match[2]) return "The passing count does not match the total checked.";
    }
  }
  for (const proof of [checks, evidence]) {
    if (passedCount.test(proof) || /\b[1-9]\d* (?:tests?|checks?)[., ]+all passed\b/i.test(proof)) return;
    if (testCommand.test(proof) && success.test(proof)) return;
  }
  return unsupported;
}

/** Re-evaluate old checkpoints without rerunning anything or rewriting them. */
export function verifiedSuite(suite: Suite): Suite {
  if (suite.status !== "pass") return suite;
  const issue = passIssue(suite.body);
  return issue ? { ...suite, status: "blocked", issue } : suite;
}
