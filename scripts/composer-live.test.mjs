import test from "node:test";
import assert from "node:assert/strict";
import {
  liveExchange, observeReply, queueTurn, reconcileTurns, visibleLiveRows,
} from "../src/lib/composer-live.ts";

const user = text => ({ role: "user", text });
const reply = text => ({ role: "assistant", text });
const sent = { text: "Check the build", at: 1000 };
const exchange = ["› Check the build", "• It passed.", "  No warnings.", "› Explain this codebase", "gpt-6 · Context 92% left"];

test("fresh panes ignore banners, activity, suggestions and old terminal text", () => {
  for (const lines of [
    ["OpenAI Codex (v0.177)", "directory: /demo", "permissions: YOLO mode", "•••••••", "› Explain this codebase"],
    ["Welcome to Claude Code", "❯ Try adding tests", "? for shortcuts"],
    ["◦ Working… (esc to interrupt)", "› "],
    ["• Unattributed previous answer", "› "],
  ]) assert.equal(liveExchange("codex", lines), undefined);
  assert.deepEqual(observeReply([], [], "codex", exchange, false, 1), []);
  const pending = queueTurn([], sent, []);
  assert.equal(observeReply(pending, [], "codex", ["› Other request", "• Stale text", "›"], false, 1), pending);
});

test("an optimistic prompt and streamed text stay visible beyond 30 seconds until verified", () => {
  let turns = queueTurn([], sent, []);
  assert.deepEqual(visibleLiveRows(turns).map(r => r.text), [sent.text]);
  turns = observeReply(turns, [], "codex", exchange, false, 50000);
  assert.deepEqual(visibleLiveRows(turns).map(r => r.text), [sent.text, "It passed.\nNo warnings."]);
  assert.equal(visibleLiveRows(turns)[1].phase, "final");
  assert.equal(observeReply(turns, [], "codex", [], false, 60000), turns);
  turns = reconcileTurns(turns, [user(sent.text)]);
  assert.deepEqual(visibleLiveRows(turns).map(r => r.role), ["assistant"]);
  assert.deepEqual(reconcileTurns(turns, [user(sent.text), reply("It passed.")]), []);
});

test("direct Terminal turns require both a submitted prompt and a matching agent reply", () => {
  const turns = observeReply([], [], "codex", exchange, true, 1);
  assert.deepEqual(visibleLiveRows(turns).map(r => r.text), [sent.text, "It passed.\nNo warnings."]);
  const partial = observeReply([], [user(sent.text)], "codex", exchange, true, 1);
  assert.deepEqual(visibleLiveRows(partial).map(r => r.role), ["assistant"]);
  assert.deepEqual(observeReply([], [user(sent.text), reply("It passed.")], "codex", exchange, true, 1), []);
  assert.equal(liveExchange("claude", ["❯ Check the build", "● Running tests", "  ⎿ hidden", "❯ "]), undefined);
  const claude = liveExchange("claude", ["❯ First", "● Old", "❯ Second", "● Complete.", "❯ "]);
  assert.equal(claude.prompt, "Second");
  assert.equal(claude.reply.text, "Complete.");
  const agy = liveExchange("agy", ["│ > Fix it │", "✦ Investigating.", "Esc to cancel"]);
  assert.equal(agy.reply.phase, "progress");
});

test("never replay approvals, secrets, tools or authentication prompts into chat", () => {
  for (const tail of [
    ["Allow this command? [y/N]"],
    ["Enter your authorization code:"],
    ["API key: secret"],
    ["Open https://auth.openai.com/device"],
    ["Do you trust this folder?", "› 1. Yes", "2. No", "Enter to confirm"],
    ["--- project memory (docs) ---", "private"],
  ]) assert.equal(liveExchange("codex", ["› Check the build", "• Answer", ...tail]), undefined);
  assert.equal(liveExchange("codex", ["› Review", "• Ran npm test", "  └ output", "› "]), undefined);
});

test("repeating an earlier prompt cannot be acknowledged by its old transcript entry", () => {
  const past = [user(sent.text), reply("Old answer")];
  const pending = queueTurn([], sent, past);
  assert.equal(reconcileTurns(pending, past), pending);
  const updated = [...past, user(sent.text), reply("New answer")];
  assert.deepEqual(reconcileTurns(pending, updated), []);
});

test("plain replies require a complete local echo and a previous viewport never becomes this answer", () => {
  const lines = ["› Check the build", "All tests passed.", "›"];
  assert.equal(liveExchange("codex", lines), undefined);
  assert.equal(liveExchange("codex", ["› Check the build", "gpt-6.3-astra · ~/demo"], sent.text), undefined);
  assert.equal(liveExchange("codex", lines, sent.text).reply.text, "All tests passed.");
  const pending = queueTurn([], sent, [], "Previous output");
  assert.equal(observeReply(pending, [], "codex", ["• Previous output", "›"], false, 1), pending);
  assert.equal(observeReply(pending, [], "codex", ["• Current output", "›"], false, 1)[0].reply.text, "Current output");
});

test("a narrow pane keeps the reply on screen during an unbound long-running turn", () => {
  const request = { text:"Investigate the project and check the tests.", at: 0 };
  const lines = ["› Investigate the project", "  and check the tests.",
    "• I checked the guidance.", "▸ 9 tool calls · Ran tests", "• I found a clean project.",
    "◦ Working (1m 59s • esc to interrupt)", "› Ask Codex to do anything", "weekly 38% left"];
  const turns = observeReply(queueTurn([], request, []), [], "codex", lines, false, 119000);
  const rows = visibleLiveRows(turns);
  assert.equal(rows[0].text,request.text);
  assert.match(rows[1].text,/I found a clean project/);
  assert.doesNotMatch(rows[1].text,/tool calls|interrupt|Ask Codex/);
  assert.equal(rows[1].phase,"progress");
});

test("a wrapped terminal prompt does not replay the same final answer after transcript sync", () => {
  const lines = ["› Verify the button", "  on desktop and mobile.", "• All tests passed.", "› "];
  const prompt = "Verify the button on desktop and mobile.";
  const saved = [user(prompt), reply("All tests passed.")];
  const turns = observeReply([], [], "codex", lines, true, 1);
  assert.equal(visibleLiveRows(turns)[0].text, prompt);
  assert.deepEqual(reconcileTurns(turns, saved), []);
  assert.deepEqual(observeReply([], saved, "codex", lines, true, 2), []);
  const other = [user("Verify the button on a tablet."), reply("All tests passed.")];
  assert.equal(reconcileTurns(turns, other), turns);
  assert.equal(liveExchange("codex", ["› Test", "  ▸ 6 tool calls", "• Done.", "› "]).prompt, "Test");
});

test("Codex keeps wrapped prompts separate from adjacent diff, agent and tool rows", () => {
  for (const chevron of ["›","»"]) {
    const lines = [
      chevron + " Build them", "  one by one.", '       3 +   "latest": "Newest",',
      '       4 +   "hall": "Archive",', "     + Show details", "   ▸ Explored files · ran 2 commands",
      "• Added src/panel.ts (+12 -0)", "    1 + import thing", "• Interacted with /root/checker",
      "• Ran if test -f src/panel.ts", "• Edited src/panel.ts (+1 -2)", "  46 + import example",
      "• Completed /root/checker", "• Added a clearer title.", "  Preserved the theme.",
      "◦ Checking (2s • esc to interrupt)", "» Ask Codex to do anything",
    ];
    const expected = "Build them one by one.";
    for (const draft of [undefined, expected]) {
      const result = liveExchange("codex", lines, draft);
      assert.equal(result.prompt, expected);
      assert.equal(result.reply.text, "Added a clearer title.\nPreserved the theme.");
      assert.equal(result.reply.phase, "progress");
    }
    const turns = observeReply([], [], "codex", lines, true, 500);
    assert.deepEqual(reconcileTurns(turns, [user(expected), reply("Added a clearer title.")]), []);
  }
});

test("Codex rejects terminal summaries after either side of an exchange", () => {
  for (const noise of [
    "  3 + import x", "  4 - .example {", "  48   .score {", "  + Show details", "  ▸ Explored 2 files",
    "  ▸ Ran 2 commands", "  • Added src/file.ts (+2 -0)", "  • Spawned /root/checker",
    "  • Interacted with /root/checker", "  • Completed /root/checker", "  • Added src/file.ts",
  ]) {
    const lines = ["› Check", noise, "• Inspecting.", noise, "  tool output", "› "];
    const result = liveExchange("codex", lines);
    assert.equal(result.prompt, "Check", noise);
    assert.equal(result.reply.text, "Inspecting.", noise);
    assert.equal(result.reply.phase, "progress", noise);
    assert.equal(liveExchange("codex", ["› Check", noise, "  tool output", "› "]),undefined,noise);
  }
  assert.equal(liveExchange("codex", ["› Check", "• ? Which label?", "    One", "    Two",
    "• Queued follow-up inputs", "  ? 1 question", "    shift+← to answer", "» "]), undefined);
});

test("Codex preserves actual prose even when it mentions diffs and questions", () => {
  const result = liveExchange("codex", ["› Check", "  2 + 2 = 4", "• Completed the tests.",
    "  Added a section about queued follow-up inputs.", "  2 + 2 = 4", "» "]);
  assert.equal(result.prompt, "Check 2 + 2 = 4");
  assert.equal(result.reply.text, "Completed the tests.\nAdded a section about queued follow-up inputs.\n2 + 2 = 4");
  assert.equal(result.reply.phase, "final");
  const known = liveExchange("codex", ["› Check", "  read access", "• Looks good.", "› "], "Check read access");
  assert.equal(known?.prompt, "Check read access");
  assert.equal(liveExchange("codex", ["> a quote", "• Looks good.", "› "]), undefined);
});
