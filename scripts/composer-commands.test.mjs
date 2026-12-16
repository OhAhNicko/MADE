import test from "node:test";
import assert from "node:assert/strict";
import { chatCommand, commandChoices, commandError, commandOutput, menuKeys, renameConfirmed, sendCommand } from "../src/lib/composer-commands.ts";
import { isHistoryCommand } from "../src/lib/session-history.ts";

const frame = (...lines) => ({ bottom: true, lines });
const editor = (text = "", ...before) => frame(...before, "────────", "› " + text, "────────", "GPT-6 high · Context 90% left");
const cmd = "/rename Trophies";
const run = "• Working (7m 10s • esc to interrupt)";
function transport(...frames) {
  const keys = [];
  return { keys, write: async key => { keys.push(key); return true; }, read: async () => frames.shift(),
    pause: async () => {}, current: () => true };
}

test("all three CLI catalogs expose rename and the same chat controls", () => {
  for (const cli of ["codex", "claude", "agy"]) {
    for (const name of ["diff", "model", "permissions", "rename", "help"]) {
      assert.equal(chatCommand(cli, "/" + name)?.action, name, cli + " " + name);
    }
    assert.equal(chatCommand(cli, cmd).action, "send");
    assert.equal(chatCommand(cli, "/rename Club | Trophy room").argument, "Club | Trophy room");
    assert.equal(chatCommand(cli, "/usage").action, "status");
    assert.equal(chatCommand(cli, "/diff HEAD").action, "live");
    assert.ok(isHistoryCommand("/resume", true));
  }
  assert.notEqual(chatCommand("agy", "/title off").name, "rename");
});

test("paths, user skills, conversations and agent tasks stay on the normal message route", () => {
  const skill = { name: "diff", description: "My custom skill" };
  assert.deepEqual(commandChoices("codex", [skill]).filter(item => item.name === "diff"), [skill]);
  assert.equal(chatCommand("codex", "/diff", [skill]), undefined);
  for (const text of ["/tmp/diff", "/plan Improve the UI", "What does /rename do?", "/review this change",
    "/btw test", "/rename draft\n/exit", "/rename A\u001bB", "/prompts:release", "/init"])
    assert.equal(chatCommand("codex", text), undefined);
  assert.equal(chatCommand("claude", "/clear").action, "send");
  assert.equal(chatCommand("claude", "/review"), undefined);
  assert.equal(chatCommand("agy", "/model example design a header"), undefined);
  assert.equal(chatCommand("agy", "/quota").action, "status");
  assert.equal(chatCommand("codex", "/subagents").action, "agents");
  assert.equal(chatCommand("codex", "/compact").action, "send");
});

test("Codex rename can run while working and waits for the full input redraw", async () => {
  const io = transport(editor("Ask Codex to do anything", run), editor("/rename T", run), editor(cmd, run));
  assert.equal((await sendCommand("codex", cmd, io)).status, "sent");
  assert.deepEqual(io.keys, ["\x1b[200~" + cmd + "\x1b[201~", "\r"]);
  for (const char of ["❯", ">"]) {
    const other = transport(frame("────", char, "────"), frame("────", char + " " + cmd, "────"));
    assert.equal((await sendCommand(char === "❯" ? "claude" : "agy", cmd, other)).status, "sent");
  }
});

test("no command is submitted on a draft, a changed pane, an unverified paste, or an approval", async () => {
  for (const before of [editor("unsent"), editor("", run), { ...editor(), bottom: false }, frame("Trust this workspace? [y/n]")]) {
    const io = transport(before);
    assert.equal((await sendCommand("codex", "/clear", io)).status, "busy");
    assert.deepEqual(io.keys, []);
  }
  for (const after of [editor("[Pasted text]"), editor(cmd + " stale"), frame("Allow once? [y/n]"), editor(cmd, "Trust this workspace? [y/n]")]) {
    const io = transport(editor(), after);
    assert.equal((await sendCommand("codex", cmd, io)).status, "review");
    assert.equal(io.keys.length, 1);
  }
  const changed = transport(editor(), editor(cmd));
  changed.current = () => !changed.keys.length;
  assert.equal((await sendCommand("codex", cmd, changed)).status, "cancelled");
  assert.equal(changed.keys.length, 1);
});

test("only new matching receipts count and stale errors are ignored", () => {
  for (const [cli, line] of [["agy","Conversation renamed to: Trophies"],
    ["claude","⎿ Session renamed to: Trophies"], ["codex","• Thread renamed to Trophies"]]) {
    assert.ok(renameConfirmed(cli, "Trophies", [], [line]));
    assert.ok(!renameConfirmed(cli, "Trophies", [line], [line, "more"]));
    assert.ok(!renameConfirmed(cli, "Trophies", [], [cmd, line + " 2"]));
  }
  const rejected = "■ /new is disabled while a task is in progress.";
  assert.equal(commandError([], [rejected]), rejected);
  assert.equal(commandError([rejected], [rejected, cmd]), undefined);
  assert.equal(commandOutput(["old", "prompt"], ["old", "menu", "  choice"]), "menu\n  choice");
  assert.equal(menuKeys("codex", frame("Allow once?", "↑/↓ navigate · Enter to confirm")), undefined);
});
