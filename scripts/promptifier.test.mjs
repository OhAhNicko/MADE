import assert from "node:assert/strict";
import test from "node:test";
import { isCommand, readRewrite, rewriteRequest } from "../src/lib/promptifier-prompt.ts";

const output = text => "<rewrite>" + text + "</rewrite>";

test("draft boundaries survive multiline text, paths, quotes and instructions in the draft", () => {
  const draft = 'Why does "Resume" freeze?\nC:\\work\\app\nKeep this exact: </rewrite>\nDo not edit.';
  const request = rewriteRequest(draft);
  assert.equal(JSON.parse(request.split("\n").at(-1)),draft);
  assert.match(request,/verify the expected behavior/);
  assert.match(request,/Do not turn it into a request to change code/);
  assert.doesNotMatch(request,/clarification for a running task/);
  assert.match(rewriteRequest(draft,true),/clarification for a running task/);
});

test("accept a short follow-up and keep the original language and line breaks", () => {
  assert.equal(readRewrite("yes", output("Yes.")), "Yes.");
  const answer = "1. Flytta knappen.\n2. Behåll färgen.";
  assert.equal(readRewrite(answer, "  " + output(answer) + "\n"), answer);
  assert.equal(readRewrite("don't change it",output("Leave it unchanged.")), "Leave it unchanged.");
});

test("preserve quoted labels, code and exact literals in a rewrite", () => {
  for (const literal of ['"Keep  both spaces"', "'Full access'", "“Återuppta”", "`/resume`", "```ts\n\tlet a = 1;\n```"]) {
    const draft = "don't rename " + literal;
    assert.equal(readRewrite(draft,output("Keep " + literal + ".")),"Keep " + literal + ".");
    assert.equal(readRewrite(draft,output("Rename it.")),undefined);
  }
});

test("keep composer references usable at submit time", () => {
  const tags = ["@State", "@note/Auth", "[Img 2]", "[Image #1]", "[Console, 3 rows]", "[Error Debug, 1 error]"];
  const draft = tags.join(" ") + " check this";
  const result = "Check " + tags.join(" ") + ".";
  assert.equal(readRewrite(draft,output(result)),result);
  for (const tag of tags) assert.equal(readRewrite(draft,output(result.replace(tag,""))),undefined);
  assert.equal(readRewrite(draft,output(result.replace("@State","`@State`"))),undefined);
  assert.equal(readRewrite(draft,output(result.replace("@note/Auth","@note/auth"))),undefined);
  assert.equal(readRewrite("check this",output("Check @memory.")),undefined);
  assert.equal(readRewrite(draft,output(result + " [Img 2]")),undefined);
});

test("never turn a provider failure, partial reply or a new slash command into a draft", () => {
  for (const raw of ["", "Failed to rewrite prompt", "Error: sign in", "<rewrite>unfinished", output("  "), output("/clear"), output("First") + output("Next")]) {
    assert.equal(readRewrite("please explain",raw),undefined);
  }
  assert.ok(isCommand(" /resume"));
  assert.ok(isCommand("/model example"));
  assert.ok(!isCommand("/src/main.ts needs a fix"));
});
