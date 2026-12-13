// Run with Node 22.18+ using node --test scripts/composer.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { inspectDialog, chooseKeys } from "../src/lib/composer-dialog.ts";
import { builtinModels, modelArgs, validSlug } from "../src/lib/composer-models.ts";

const navigation = "↑↓ to navigate · Enter to select · Esc to skip";
const menu = ["Question 1 of 3: Which layout works best?", "1. Inline", "› 2. Docked (Recommended)", navigation];

test("a complete menu yields only relative movement and Enter", () => {
  const d = inspectDialog(menu);
  assert.equal(d.kind, "question");
  assert.equal(d.question, "Which layout works best?");
  assert.equal(d.progress, "1 of 3");
  assert.equal(d.selected, 1);
  assert.equal(d.allowsSkip, true);
  assert.equal(chooseKeys(d, 0), "\x1b[A\r");
  assert.equal(chooseKeys(d, 1), "\r");
  for (const index of [-1, 0.5, 2, NaN]) assert.equal(chooseKeys(d, index), "");
});

test("permissions, malformed menus, multi-select and unknown dialogs stay in Terminal", () => {
  for (const lines of [
    ["Allow this command? [y/N]"],
    ["› Yes", "  No"],
    ["Press Enter to continue"],
    ["Do you trust the contents of this directory?"],
    ["Which permissions?", "› 1. Read", "2. Write", navigation],
    ["Which layout works best?", "› 1. Yes", "2. No", navigation],
    ["Which theme?", "1. A", "2. B", navigation],
    ["Which theme?", "› 1. A", "3. B", navigation],
    ["Which theme?", "› 1. A", "2. B", "Space to toggle · " + navigation],
    ["Which theme?", "› 1. A", "2. B", "Esc to cancel"],
    ["Resume session", "Type to Search · Enter to select · Esc to clear"],
  ]) assert.equal(inspectDialog(lines).kind, "terminal", lines.join("\n"));
});

test("an idle prompt supersedes old menus and approvals", () => {
  assert.equal(inspectDialog([...menu, "› ", "? for shortcuts"]).kind, "none");
  assert.equal(inspectDialog(["Do you want to proceed?", "❯"]).kind, "none");
  assert.equal(inspectDialog(["Working… (esc to interrupt)"]).kind, "none");
  assert.equal(inspectDialog(["› Yes"]).kind, "none");
  assert.equal(inspectDialog(["› Do you want to inspect arrow keys?", "? for shortcuts"]).kind, "none");
});

test("only supported model controls reach each CLI", () => {
  const model = { id: "gpt-demo", efforts: ["medium", "high"], fast: true };
  assert.deepEqual(modelArgs("codex", model, "high", true),
    ["-m", "gpt-demo", "-c", "model_reasoning_effort=high", "-c", "service_tier=fast"]);
  assert.deepEqual(modelArgs("codex", model, "unknown", false), ["-m", "gpt-demo"]);
  assert.deepEqual(modelArgs("claude", builtinModels.claude[0], "high", true), ["--model", "opus", "--effort", "high"]);
  assert.deepEqual(modelArgs("gemini", builtinModels.gemini[1], "high", true), ["-m", "pro"]);
  assert.deepEqual(modelArgs("shell", model, "", false), []);
});

test("custom model IDs cannot inject flags or shell syntax", () => {
  for (const id of ["--help", "x & echo", "a\nb", "'x'", "x%y", "", undefined]) {
    assert.equal(validSlug(id), false);
    assert.deepEqual(modelArgs("codex", { id, efforts: [] }, "", false), []);
  }
});
