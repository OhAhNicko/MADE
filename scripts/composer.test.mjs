// Run with Node 22.18+ using node --test scripts/composer.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { displayMessage, localImagePath, mergeMessages, sessionImages, rememberImages, recalledImages } from "../src/lib/composer-images.ts";
import { contextLine, usageLines, parseUsedPercentage } from "../src/lib/composer-usage.ts";
import { conversationTurns, visibleTurn } from "../src/lib/composer-turns.ts";
import { launchPermission, permissionArgs } from "../src/lib/composer-permissions.ts";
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
  assert.deepEqual(modelArgs("agy", { id: "model-medium", efforts: [] }, "high", true), ["--model", "model-medium"]);
  assert.deepEqual(modelArgs("shell", model, "", false), []);
});

test("custom model IDs cannot inject flags or shell syntax", () => {
  for (const id of ["--help", "x & echo", "a\nb", "'x'", "x%y", "", undefined]) {
    assert.equal(validSlug(id), false);
    assert.deepEqual(modelArgs("codex", { id, efforts: [] }, "", false), []);
    assert.deepEqual(modelArgs("agy", { id, efforts: [] }, "", false), []);
  }
});

test("permission choices use one supported CLI mode", () => {
  assert.deepEqual(permissionArgs("codex", "ask"), [
    "--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", "approvals_reviewer=user",
  ]);
  assert.deepEqual(permissionArgs("codex", "auto"), ["--approve-for-me"]);
  assert.deepEqual(permissionArgs("codex", "full"), ["--dangerously-bypass-approvals-and-sandbox"]);
  for (const [mode, claude] of [["ask", "default"], ["auto", "auto"], ["full", "bypassPermissions"]]) {
    assert.deepEqual(permissionArgs("claude", mode), ["--permission-mode", claude]);
  }
  const [settings, review] = permissionArgs("agy", "ask");
  assert.equal(settings, "--settings");
  assert.deepEqual(JSON.parse(review), { agentMode: "", toolPermission: "request-review" });
  assert.deepEqual(permissionArgs("agy", "auto"), ["--mode", "accept-edits"]);
  assert.deepEqual(permissionArgs("agy", "full"), ["--dangerously-skip-permissions"]);
});

test("pane permissions override local YOLO and Jira without changing other panes", () => {
  const local = { globalYolo: true, remote: false, ticket: false };
  for (const cli of ["claude", "codex", "agy"]) {
    assert.equal(launchPermission(cli, { ...local, override: "ask" }), "ask");
    assert.equal(launchPermission(cli, { ...local, override: "auto" }), "auto");
    assert.equal(launchPermission(cli, local), "full");
    assert.equal(launchPermission(cli, { ...local, remote: true }), undefined);
    assert.equal(launchPermission(cli, { ...local, remote: true, override: "full" }), "full");
    assert.deepEqual(permissionArgs(cli, launchPermission(cli, { ...local, globalYolo: false })), []);
  }
  assert.equal(launchPermission("claude", { ...local, ticket: true }), "auto");
  assert.equal(launchPermission("claude", { ...local, ticket: true, override: "ask" }), "ask");
  for (const cli of ["shell", "devserver"]) {
    assert.equal(launchPermission(cli, { ...local, override: "full" }), undefined);
    assert.deepEqual(permissionArgs(cli, "full"), []);
  }
});

test("the turn rail pairs repeated prompts with their own final replies", () => {
  const rows = [
    { role: "assistant", text: "Earlier prompt is outside the loaded history" },
    { role: "user", text: "Repeat" },
    { role: "assistant", text: "Working" },
    { role: "command", text: "build", output: "command output" },
    { role: "agent", text: "agent" },
    { role: "assistant", text: "Finished" },
    { role: "user", text: "Repeat" },
    { role: "user", text: "Next" },
    { role: "assistant", text: "Another answer" },
  ];
  assert.deepEqual(conversationTurns(rows, "Waiting"), [
    { prompt: "Repeat", reply: "Finished" },
    { prompt: "Repeat", reply: "" },
    { prompt: "Next", reply: "Another answer" },
    { prompt: "Waiting", reply: "" },
  ]);
});

test("current turn follows measured message offsets and the bottom of the pane", () => {
  assert.equal(visibleTurn([], 0, 300, 900), -1);
  const offsets = [28, 380, 750, 810];
  assert.equal(visibleTurn(offsets, 0, 300, 900), 0);
  assert.equal(visibleTurn(offsets, 320, 300, 900), 1);
  assert.equal(visibleTurn(offsets, 599.75, 300, 900), 3);
  assert.equal(visibleTurn(offsets, 0, 900, 900), 3);
});

test("user images stay with their turn without rewriting the outgoing message", () => {
  const attachment = { path: "/mnt/c/work/a photo.png", localPath: "C:\\work\\a photo.png" };
  const sent = { role: "user", text: "Look at this /mnt/c/work/a photo.png" };
  const row = displayMessage(sent, [attachment]);
  assert.equal(row.text, "Look at this");
  assert.deepEqual(row.images, [attachment]);
  assert.equal(sent.text, "Look at this /mnt/c/work/a photo.png");
  const only = displayMessage({ role: "user", text: "/mnt/c/Users/A/AppData/Local/Temp/made/clipboard-1234567890123.png" }, []);
  assert.equal(only.text, "");
  assert.equal(only.images.length, 1);
  assert.equal(conversationTurns([only])[0].prompt, "Image attachment");
  assert.equal(displayMessage({ role: "user", text: "explain /tmp/sample.png" }, []).images, undefined);
});

test("gallery merges tool records across polls and excludes my captures", () => {
  const file = { path: "/tmp/one.png" };
  const start = [{ role: "image", id: "call", text: "Viewed image", images: [file] }];
  const output = [{ role: "image", id: "call", text: "Viewed image", images: [{ source: [256, 200, 0] }] }];
  const merged = mergeMessages(start, output);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].images, [{ ...file, source: [256, 200, 0] }]);
  assert.deepEqual(sessionImages([...merged, ...start,
    { role: "image", text: "Viewed image", images: [{ path: "/tmp/made/clipboard-12345678.png" }, { path: "/folder/shot.png" }] },
    { role: "user", text: "test", images: [{ path: "capture.png", capture: true }] },
  ], new Set(["/folder/shot.png"])), merged[0].images);
});

test("structured image paths stay local to the selected backend", () => {
  assert.equal(localImagePath("file:///C:/demo/a%20b.png", "windows", ""), "C:\\demo\\a b.png");
  assert.equal(localImagePath("/mnt/c/img.png", "wsl", ""), "C:\\img.png");
  assert.equal(localImagePath("img.png", "wsl", "/home/demo", "Ubuntu"), "\\\\wsl.localhost\\Ubuntu\\home\\demo\\img.png");
  for (const path of ["https://example.com/a.png", "file://evil/a.png", "\\\\server\\a.png", "../a.png", "file.txt"]) {
    assert.equal(localImagePath(path, "windows", "C:\\repo"), undefined);
  }
  assert.equal(localImagePath("/tmp/a.png", "ssh", ""), undefined);
});

test("temporary capture paths preserve preceding commands and paths with spaces", () => {
  const shot = "/mnt/c/Users/A B/AppData/Local/Temp/made/clipboard-1234567890123.png";
  const displayed = displayMessage({ role: "user", text: "/review please check " + shot }, []);
  assert.equal(displayed.text, "/review please check");
  assert.equal(displayed.images[0].path, shot);
});

test("reopening a session recalls only its own file mappings, without image bytes", () => {
  rememberImages("A", [{ path: "/tmp/first.png", dataUri: "data:image/png;base64,QUJD", capture: false }]);
  assert.equal(recalledImages("A")[0].path, "/tmp/first.png");
  assert.equal(recalledImages("A")[0].dataUri, undefined);
  assert.deepEqual(recalledImages("B"), []);
  assert.deepEqual(recalledImages(undefined), []);
});

test("context uses actual token counts and the selected direction", () => {
  const tokens = { window: 258400, remaining: 32600 };
  assert.equal(contextLine(tokens).value, "225.8k/258.4k (87%)");
  assert.equal(contextLine(tokens, "remaining").value, "32.6k/258.4k (13%)");
  assert.equal(contextLine({ window: 1000000, remaining: 1000000 }).value, "0/1M (0%)");
  assert.equal(contextLine({ window: 0, remaining: 0 }), null);
  assert.equal(contextLine(null), null);
});

test("weekly and five-hour rings independently follow the account preference", () => {
  const both = { rateLimitFiveHour: 31, rateLimitWeekly: 84.5 };
  assert.deepEqual(usageLines("codex", both).map(line => [line.label, line.ring, line.value]), [
    ["Weekly", "Outer ring", "15.5% left"], ["5h window", "Inner ring", "69% left"],
  ]);
  assert.deepEqual(usageLines("claude", both, "used").map(line => line.value), ["84.5% used", "31% used"]);
  assert.deepEqual(usageLines("codex", { rateLimitFiveHour: null, rateLimitWeekly: 0 }),
    [{ label: "Weekly", percent: 100, value: "100% left" }]);
  assert.deepEqual(usageLines("claude", { rateLimitWeekly: null, rateLimitFiveHour: 100 }),
    [{ label: "5h window", percent: 0, value: "0% left" }]);
  assert.deepEqual(usageLines("agy", { rateLimitFiveHour: 56, rateLimitWeekly: null }), []);
  assert.deepEqual(usageLines("codex", null), []);
});

test("missing and malformed account percentages do not become full allowances", () => {
  for (const raw of ["", " ", "unknown", "NaN", "Infinity", undefined]) assert.equal(parseUsedPercentage(raw), null);
  assert.equal(parseUsedPercentage("0"), 0);
  assert.equal(parseUsedPercentage("26.25"), 26.25);
  assert.equal(parseUsedPercentage("102.1"), 100);
});
