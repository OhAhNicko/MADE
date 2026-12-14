import test from "node:test";
import assert from "node:assert/strict";
import { allowsPromptList, launchPermission } from "../src/lib/composer-permissions.ts";
import { assignment, listError, observeList, splitPrompts } from "../src/lib/prompt-list.ts";

test("lists require an explicit Auto or Full launch, including on SSH", () => {
  for (const mode of [undefined, "ask", "unknown", null]) assert.equal(allowsPromptList(mode), false);
  for (const cli of ["codex", "claude", "agy"]) {
    const options = { globalYolo: true, remote: true, ticket: false };
    assert.equal(allowsPromptList(launchPermission(cli, options)), false);
    for (const override of ["ask", "auto", "full"]) {
      assert.equal(allowsPromptList(launchPermission(cli, { ...options, override })), override !== "ask");
    }
  }
});

test("standalone separators handle BOM, Windows, blank items and repeated prompts", () => {
  assert.deepEqual(splitPrompts("\ufeff---\r\n First --- inline\r\nnext\r\n  --- \t\r\n---\r\nagain\r---\ragain\r---"),
    ["First --- inline\nnext", "again", "again"]);
  assert.deepEqual(splitPrompts(" \n---\n\n---"), []);
  assert.deepEqual(splitPrompts("a\n----\nb"), ["a\n----\nb"]);
});

test("Markdown samples can contain literal separators and shorter nested fences", () => {
  for (const fence of ["````", "~~~~"]) {
    const sample = ["Example", fence + "md", fence.slice(1), "---", fence].join("\n");
    assert.deepEqual(splitPrompts(sample + "\n---\nNext"), [sample, "Next"]);
  }
});

test("refuses control sequences and oversized imports, accepts ordinary Unicode", () => {
  for (const value of ["\x1b[201~", "\u009b201~", "a\0b", "abc\x03", "å".repeat(32769)])
    assert.ok(listError(value));
  assert.equal(listError("Ändra\tfilen\r\n---\n第二"), "");
});

const run = { id: "0123abcd", prompts: ["Fix A", "Fix B"], outcomes: {}, report: "" };
const reply = text => ({ role: "assistant", text });

test("the handoff orders every prompt, scopes tests and requests a decision and test protocol", () => {
  const text = assignment(run);
  assert.ok(text.endsWith("## Prompt 1\nFix A\n\n---\n\n## Prompt 2\nFix B"));
  for (const rule of ["continue all independent work", "affected files and features only",
    "step-by-step manual test", "expected results", "other viable options", "Never bypass approvals",
    "MADE-0123abcd REPORT"]) assert.ok(text.includes(rule), rule);
});

test("echoes, tool output, stale runs and out-of-range markers never advance progress", () => {
  const text = "MADE-0123abcd 1 DONE";
  assert.equal(observeList(run, [
    { role: "user", text }, { role: "agent", text }, { role: "command", text },
    reply("MADE-ffffffff 1 DONE"), reply("MADE-0123abcd 0 DONE"),
    reply("MADE-0123abcd 3 DONE"), reply("example " + text),
  ]), run);
});

test("a partial run can record blockers, continue and reconcile a final retest", () => {
  const partial = observeList(run, [reply("MADE-0123abcd 1 BLOCKED")]);
  assert.deepEqual(partial.outcomes, { 1: "BLOCKED" });
  assert.equal(partial.report, "");
  const next = observeList(partial, [reply("**MADE-0123abcd 2 DONE**")]);
  assert.deepEqual(next.outcomes, { 1: "BLOCKED", 2: "DONE" });
  const body = "MADE-0123abcd 1 DONE\n1. Check A\nMADE-0123abcd 2 DONE\n1. Check B";
  const batch = [reply("### MADE-0123abcd REPORT\r\n" + body)];
  const final = observeList(next, batch);
  assert.deepEqual(final.outcomes, { 1: "DONE", 2: "DONE" });
  assert.equal(final.report, "Prompt 1 DONE\n1. Check A\nPrompt 2 DONE\n1. Check B");
  assert.equal(observeList(final, batch), final);
  assert.deepEqual(run.outcomes, {});
});
