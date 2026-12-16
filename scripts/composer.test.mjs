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
  assert.deepEqual(permissionArgs("agy", "auto"), ["--mode", "auto"]);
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

test("Codex nested view and its outer output form one view through replay and every poll split", () => {
  const shot = "/tmp/made/clipboard-1234567890123.png";
  const user = { role:"user", text:"Review", images:[{path:shot}] };
  const exec = { role:"command", text:"exec", id:"outer" };
  const view = { role:"image", text:"Viewed image", id:"inner", codexView:"nested", images:[{path:shot}] };
  const result = { role:"image", text:"Viewed image", id:"outer", codexView:"output", images:[{source:[256,200,0]}] };
  const all = [user, exec, view, result];
  for (let split = 0; split <= all.length; split++) {
    const rows = mergeMessages(mergeMessages([], all.slice(0, split)), all.slice(split));
    assert.deepEqual(rows.map(row => row.text), ["Review", "Viewed image"]);
    assert.deepEqual(rows[1].images, [{path:shot, source:[256,200,0]}]);
    assert.deepEqual(sessionImages(rows, new Set()), []);
  }
  const gallery = mergeMessages([], [view, result].map(row => ({...row, text:""})));
  assert.equal(gallery.length, 1);
  assert.deepEqual(sessionImages(gallery, new Set()), []);
});

test("Codex preserves distinct views, mismatched outputs, generated images and new turns", () => {
  const exec = {role:"command", text:"exec", id:"outer"};
  const a = {role:"image", text:"Viewed image", id:"a", codexView:"nested", images:[{path:"a.png"}]};
  const b = {...a, id:"b", images:[{path:"b.png"}]};
  const result = {role:"image", text:"Viewed image", id:"outer", codexView:"output", images:[{source:[10,90,0]}]};
  const both = {...result, images:[...result.images, {source:[10,90,1]}]};
  assert.deepEqual(mergeMessages([exec,a,b], [both])[0].images, [
    {path:"a.png",source:[10,90,0]}, {path:"b.png",source:[10,90,1]}]);
  assert.equal(mergeMessages([exec,a,b], [result]).length, 3);
  assert.equal(mergeMessages([exec,a], [{...result, images:[{path:"different.png"}]}]).length, 2);
  assert.equal(mergeMessages([exec,a], [{...result, text:"Generated image", codexView:undefined}]).length, 2);
  assert.equal(mergeMessages([exec,a], [{role:"user",text:"Again"},result]).length, 3);
  assert.equal(mergeMessages([a], [{...a, id:"another"}]).length, 2);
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
  assert.deepEqual(usageLines("agy", { rateLimitFiveHour: 56, rateLimitWeekly: null }),
    [{ label: "5h window", percent: 44, value: "44% left" }]);
  assert.deepEqual(usageLines("shell", { rateLimitFiveHour: 56, rateLimitWeekly: null }), []);
  assert.deepEqual(usageLines("codex", null), []);
});

test("missing and malformed account percentages do not become full allowances", () => {
  for (const raw of ["", " ", "unknown", "NaN", "Infinity", undefined]) assert.equal(parseUsedPercentage(raw), null);
  assert.equal(parseUsedPercentage("0"), 0);
  assert.equal(parseUsedPercentage("26.25"), 26.25);
  assert.equal(parseUsedPercentage("102.1"), 100);
});

import { choiceFromArgs, codexMeterArgs, launchModel } from "../src/lib/composer-models.ts";
import { codexFooter } from "../src/lib/cli-statusline.ts";
import { contextPercentage, quotaFields } from "../src/lib/composer-usage.ts";

test("confirmed model + effort apply only to fresh panes and Fast is never inherited", () => {
  const explicit = ["-m", "gpt-demo", "-c", "model_reasoning_effort=ultra", "-c", "service_tier=fast"];
  const choice = choiceFromArgs(explicit);
  assert.deepEqual(choice, { id: "gpt-demo", effort: "ultra" });
  assert.deepEqual(launchModel("codex", choice, [], false).args, explicit.slice(0, 4));
  assert.deepEqual(launchModel("codex", choice, [], true).args, []);
  assert.deepEqual(launchModel("codex", choice, explicit, true).args, explicit);
  assert.deepEqual(launchModel("codex", choice, [], false, "ticket").args, []);
  assert.deepEqual(launchModel("codex", { id: "--resume" }, [], false).args, []);
  assert.deepEqual(launchModel("claude", { id: "opus", effort: "high" }, [], false).args, ["--model","opus","--effort","high"]);
  assert.deepEqual(launchModel("agy", { id: "agent1" }, [], false).args, ["--model","agent1"]);
  assert.deepEqual(launchModel("codex", undefined, [], false, null, {model:"gpt-test",effort:"high"}),
    { args: [], display: {id:"gpt-test",effort:"high"} });
});

test("Codex reads a measured context percentage before any transcript exists", () => {
  const status = codexFooter(["› ", "gpt-demo max · Context 100% left · 5h 38% left · weekly 71% left", "", ""]);
  assert.deepEqual(status.model, { id: "gpt-demo", effort:"max" });
  assert.equal(status.percentLeft, 100);
  assert.equal(status.rateLimitFiveHour, 62);
  assert.equal(status.rateLimitWeekly, 29);
  assert.equal(contextPercentage(status.percentLeft, "used").value, "0% used");
  assert.equal(contextPercentage(undefined, "remaining"), null);
  assert.equal(codexFooter(["› Context 88% left"]).percentLeft, undefined);
  assert.deepEqual(codexMeterArgs(["context-used","five-hour-limit","weekly-limit","git-branch"]), []);
  assert.ok(codexMeterArgs(["custom"])[1].includes("'custom'"));
  assert.deepEqual(codexMeterArgs(["--bad"]), []);
});

test("a scrolled Codex reply still exposes its wrapped status and paging hint", () => {
  const footer = codexFooter([
    "  A long reply", "  ↓ Back to bottom · esc", "──────────────────", "› Ask Codex to do anything",
    "──────────────────", "  GPT-6.3-Astra persistent · Context 41% left · /mnt/c/users/",
    "  alice/documents/projects/sample-app · Context 59% used ·",
    "  weekly 18% left · Standard", "  Earlier messages available. enter/esc latest   2 warnings", "",
  ]);
  assert.equal(footer.hasHistory, true);
  assert.equal(footer.percentLeft, 41);
  assert.equal(footer.rateLimitWeekly, 82);
  assert.deepEqual(footer.model, { id: "GPT-6.3-Astra", effort: "persistent" });
  assert.equal(codexFooter(["OpenAI Codex", "› Ask Codex to do anything", "gpt-demo · Context 100% left"]).hasHistory, false);
  assert.equal(codexFooter(["› Earlier messages available. enter/esc latest"]).hasHistory, false);
  assert.equal(codexFooter(["Earlier messages available. enter/esc latest", "› Ask Codex"]).hasHistory, false);
});

test("account usage is independent of a conversation window and preserves zero", () => {
  assert.deepEqual(quotaFields("codex", "0|0||0|27|||".split("|")), {rateLimitFiveHour:0,rateLimitWeekly:27});
  assert.deepEqual(quotaFields("claude", "0|0||::87".split("|")), {rateLimitFiveHour:null,rateLimitWeekly:87});
});

test("Antigravity work stays in chat while actual dialogs still hand off", () => {
  for (const hint of ["Working… (esc to cancel)", "Esc to cancel"]) {
    assert.equal(inspectDialog([hint], "agy").kind, "none");
    assert.equal(inspectDialog([hint], "codex").kind, "terminal");
    for (const menu of [["Run tool?", "> Allow", "Deny"], ["Press Enter to continue"], ["> 1. Run"]]) {
      assert.equal(inspectDialog([...menu, hint], "agy").kind, "terminal");
    }
  }
});

import { browserChoice, loginArgs, loginPrompt, providerUrl } from "../src/lib/cli-login.ts";

test("each CLI offers browser login only from a recognizable sign-in screen", () => {
  const agy = ["Welcome to the Antigravity CLI. You are currently not signed in.",
    "Select login method:", "> 1. Continue with Google", "2. Use enterprise SSO", "↑/↓ Navigate · enter Select"];
  const codex = ["Welcome to Codex", "> 1. Sign in with ChatGPT", "2. Sign in with Device Code", "Press enter to continue"];
  const claude = ["Select login method:", "❯ 1. Claude account with subscription", "2. Anthropic Console account"];
  for (const [cli, lines, choice] of [["agy",agy,"Google"], ["codex",codex,"ChatGPT"], ["claude",claude,"Claude"]]) {
    assert.ok(loginPrompt(cli, lines));
    assert.equal(browserChoice(cli, lines), choice);
    assert.equal(loginPrompt(cli, ["› How do I sign in with Google?", "Usage limits"]), false);
    assert.equal(loginPrompt(cli, [...lines, "›"]), false);
  }
  assert.equal(browserChoice("agy", ["> 2. Use enterprise SSO"]), undefined);
  assert.equal(loginPrompt("claude", ["Not logged in · Please run /login"]), true);
  assert.deepEqual(loginArgs("codex", true), ["login", "--device-auth"]);
  assert.deepEqual(loginArgs("claude", false), ["auth", "login"]);
  assert.deepEqual(loginArgs("agy", true), ["login", "--no-browser"]);
});

test("only provider-owned HTTPS sign-in links are actionable", () => {
  for (const link of ["http://accounts.google.com/test","https://accounts.google.com.bad.example/",
    "https://someone@accounts.google.com/","https://accounts.google.com:1234/", "https://auth.openai.com/"]) {
    assert.equal(providerUrl("agy",[link]),undefined);
  }
  assert.equal(providerUrl("agy",["Open https://accounts.google.com/authorize"]), "https://accounts.google.com/authorize");
});

test("Antigravity effort is explicit and usage buckets retain their identity", () => {
  assert.deepEqual(launchModel("agy", {id:"agent1",effort:"max"}, [], false).args, ["--model","agent1","--effort","max"]);
  assert.deepEqual(launchModel("agy", {id:"agent1",effort:"ultra"}, [], false).args, ["--model","agent1"]);
  assert.deepEqual(usageLines("agy", {rateLimitWeekly:17,rateLimitFiveHour:0}).map(l=>l.percent),[83,100]);
  assert.equal(usageLines("agy", {rateLimitWeekly:null,rateLimitFiveHour:null,rateLimitPool:30})[0].label,"Model quota");
});

test("a trust dialog or a new chat prompt ends an attached login challenge", () => {
  const menu = ["Select login method:", "> 1. Continue with Google", "2. Use enterprise SSO"];
  assert.equal(loginPrompt("agy", [...menu, "Do you trust this folder?", "Press enter to continue"], true), false);
  assert.equal(loginPrompt("agy", ["Press Enter to confirm"], true), false);
  assert.equal(loginPrompt("agy", [...menu, "› Ask anything", "Context 0% used"], true), false);
  assert.equal(loginPrompt("codex", menu), false);
  assert.equal(loginPrompt("claude", ["Paste code here if prompted >"], true), true);
  assert.equal(loginPrompt("agy", ["Continue with Google", "Use enterprise SSO"]), false);
});

test("completion arriving in a later batch marks just the public answer", () => {
  const initial = [{role:"user", text:"Hello"}, {role:"assistant", text:"Working", phase:"progress"},
    {role:"command", text:"npm test"}, {role:"assistant", text:"Result"}];
  const rows = mergeMessages(initial, [{role:"complete", text:""}]);
  assert.equal(rows.length, 4);
  assert.equal(rows[1].phase, "progress");
  assert.equal(rows[3].phase, "final");
  assert.equal(initial[3].phase, undefined);
  assert.deepEqual(mergeMessages(rows, [{role:"complete",text:""}]), rows);
});

test("incomplete tool runs and progress stay unmarked at a turn boundary", () => {
  const progress = {role:"assistant", text:"Checking", phase:"progress"};
  const user = {role:"user",text:"Next task"};
  const reply = {role:"assistant",text:"Result"};
  for (const tail of [[progress], [reply,{role:"command",text:"echo"}], [reply,{role:"agent",text:"worker"}]]) {
    assert.ok(!mergeMessages(tail, [user]).some(m => m.phase === "final"));
  }
  assert.equal(mergeMessages([reply], [user])[0].phase,"final");
  assert.deepEqual(mergeMessages([], [{role:"complete",text:""}]), []);
});

test("multipart answers share one heading and copy target", () => {
  const answer = {role:"assistant", phase:"final", text:"First"};
  const second = {...answer, text:"Second"};
  assert.deepEqual(mergeMessages([answer], [second]), [{...answer, text:"First\n\nSecond"}]);
  assert.equal(mergeMessages([answer], [{role:"user", text:"Another task"}, second]).length,3);
});
