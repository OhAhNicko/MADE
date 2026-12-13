import test from "node:test";
import assert from "node:assert/strict";
import { AI_CLIS, AI_CLI_LABEL, installCommands, isAiCli } from "../src/lib/cli-catalog.ts";

test("the CLI directory uses executable names for every probe", () => {
  assert.deepEqual(AI_CLIS, ["claude", "codex", "agy"]);
  assert.equal(AI_CLI_LABEL.agy, "Antigravity CLI");
  assert.equal(isAiCli("agy"), true);
  assert.equal(isAiCli("shell"), false);
  assert.equal(isAiCli(undefined), false);
});

test("Antigravity previews the native installer for the destination machine", () => {
  for (const backend of ["wsl", "native", "ssh"]) {
    assert.deepEqual(installCommands("agy", backend), ["curl -fsSL https://antigravity.google/cli/install.sh | bash"]);
  }
  assert.deepEqual(installCommands("agy", "windows"), ["irm https://antigravity.google/cli/install.ps1 | iex"]);
});

test("only Claude has a fallback installer", () => {
  for (const backend of ["wsl", "native", "ssh", "windows"]) {
    assert.deepEqual(installCommands("codex", backend), ["npm install -g @openai/codex"]);
    assert.equal(installCommands("claude", backend)[1], "npm install -g @anthropic-ai/claude-code");
  }
});
