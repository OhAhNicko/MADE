import test from "node:test";
import assert from "node:assert/strict";
import { changeCommand, changeLive, changeResult, editorText, modelChangeBlock } from "../src/lib/composer-control.ts";
import { beforeClear, conversationTurns, withChatNotices } from "../src/lib/composer-turns.ts";
import { mergeMessages, imageKey } from "../src/lib/composer-images.ts";
import { codexFooter } from "../src/lib/cli-statusline.ts";
import { editorInput, idleQueueEditor } from "../src/lib/queue-transport.ts";

const codex = { kind: "model", choice: { id: "gpt-6.3-astra", effort: "medium" } };
const rule = "─".repeat(58);
const frame = (...lines) => ({ bottom: true, lines });
const prompt = (input = "Ask Codex to do anything", prefix = []) => frame(
  ...prefix, rule, "› " + input, rule, "GPT-6.1-Sol high · Context 92% left", "← for agents · ? for shortcuts"
);
const command = "/model gpt-6.3-astra --reasoning=medium";
const success = "• Model changed to gpt-6.3-astra medium for this session only";
const driver = (frames, current = () => true) => {
  const writes = [];
  return { writes, current, write: keys => writes.push(keys), pause: async () => {},
    read: async () => frames.length > 1 ? frames.shift() : frames[0] };
};

test("live commands are specific to the provider, validated and respect explicit speed choices", () => {
  assert.equal(changeCommand("codex", codex), command);
  assert.equal(changeCommand("codex", { ...codex, speed: "standard" }), command + " --speed=standard");
  assert.equal(changeCommand("codex", { ...codex, speed: "fast" }), command + " --speed=fast");
  for (const cli of ["claude", "agy"]) {
    assert.equal(changeCommand(cli, codex), "/model gpt-6.3-astra");
    assert.equal(changeCommand(cli, { ...codex, kind: "effort" }), "/effort medium");
    assert.equal(changeCommand(cli, { kind: "effort", choice: { id: "sonnet" } }), undefined);
  }
  assert.equal(changeCommand("codex", { kind: "model", choice: { id: "a\r/clear" } }), undefined);
  assert.equal(changeCommand("shell", codex), undefined);
  const fast = codexFooter([rule, "» Ask Codex to do anything", rule, "GPT-6.1-Sol xhigh fast · Context 55% left"]);
  assert.equal(fast.fast, true);
  assert.equal(fast.model.effort, "xhigh");
});

test("Codex only submits the exact echo and accepts a new, wrapped confirmation", async () => {
  const narrow = frame(rule, "» /model gpt-6.3-astra", "  --reasoning=medium", rule, "GPT-6.1-Sol high");
  assert.equal(editorText("codex", narrow), command);
  const io = driver([prompt(), prompt(), narrow, prompt(undefined, ["• Model changed to gpt-6.3-astra medium", "for this session only"])]);
  assert.equal(await changeLive("codex", codex, io), "applied");
  assert.deepEqual(io.writes, ["\x1b[200~" + command + "\x1b[201~", "\r"]);
  assert.equal(changeResult("codex", codex, [success], [success, "› anything"]), undefined);
  assert.equal(changeResult("codex", codex, [success], [success, "■ Model 'other' is unavailable."]), "rejected");
  assert.equal(changeResult("codex", codex, [], ["• Model changed to gpt-other medium for this session only"]), undefined);
});

test("Claude and Antigravity require a matching acknowledgement", async () => {
  const claude = value => frame(rule, "❯\u00a0" + value, rule, "⏵⏵ auto mode on");
  const sonnet = { kind: "model", choice: { id: "sonnet" } };
  const confirmation = "  ⎿ \u00a0Set model to Sonnet 5.5 and saved as your default for new sessions";
  const io = driver([claude(""), claude("/model sonnet"), frame(confirmation, ...claude("").lines)]);
  assert.equal(await changeLive("claude", sonnet, io), "applied");
  assert.equal(changeResult("claude", { ...codex, kind: "effort" }, [], ["  ⎿ Set effort level to medium (saved as your default"]), "applied");
  assert.equal(changeResult("claude", sonnet, [confirmation], [confirmation, "New output"]), undefined);
  assert.equal(changeResult("agy", { ...codex, kind: "effort" }, [], ["Effort set to medium"]), "applied");
  assert.equal(changeResult("agy", sonnet, [], ["Invalid model \"sonnet\""]), "rejected");
});

test("the paused list's double-chevron Codex footer keeps the current model across drafts and wrapped hints", async () => {
  const screen = (value, model, ...hints) => frame(rule, "» " + value, rule,
    model + " · Context 73% left · demo · main · Context 27%", "used · weekly 30% left · Standard", ...hints);
  const initial = "GPT-6.3-Astra ultra";
  assert.equal(modelChangeBlock("codex",frame(rule, "»", rule, initial, "? for shortcuts")), undefined);
  const pasted = screen("[Pasted Content 1562 chars]", initial, "tab to queue message");
  const footer = codexFooter(pasted.lines);
  assert.deepEqual(footer.model, {id:"GPT-6.3-Astra",effort:"ultra"});
  assert.equal(footer.percentLeft,73);
  assert.equal(footer.rateLimitWeekly,70);
  assert.match(modelChangeBlock("codex",pasted), /finishes this turn/);
  assert.match(modelChangeBlock("codex",screen("[Pasted Content 1562 chars]",initial)), /draft/);
  const ready = screen("Ask Codex to do anything",initial,"? for shortcuts");
  assert.equal(modelChangeBlock("codex",ready),undefined);
  const io = driver([ready,screen(command,initial),screen("", "GPT-6.3-Astra medium", "? for shortcuts")]);
  assert.equal(await changeLive("codex",codex,io),"applied");
  assert.deepEqual(io.writes, ["\x1b[200~"+command+"\x1b[201~", "\r"]);
});

test("queue and model controls recognize the same unbordered Codex editor after a list finishes", async () => {
  for (const chevron of ["›", "»"]) {
    const screen = (value, model = "GPT-6.3-Astra persistent") => frame(
      "• Verification finished", "", chevron + " " + value, "", model + " ·", "Context 73% left · demo · main",
      "Context 27% used · weekly 30% left · Standard", "← for agents · ? for shortcuts", "");
    const ready = screen("Explain this codebase");
    const after = screen("Ask Codex to do anything", "GPT-6.3-Astra medium");
    assert.ok(idleQueueEditor("codex", ready));
    assert.equal(modelChangeBlock("codex", ready), undefined);
    assert.equal(editorInput("codex", ready), editorText("codex", ready));
    const io = driver([ready, screen(command), after]);
    assert.equal(await changeLive("codex", { ...codex, kind:"effort" }, io), "applied");
    assert.deepEqual(io.writes, ["\x1b[200~" + command + "\x1b[201~", "\r"]);
  }
});

test("redraws, unreadable frames and drafts defer a model change without touching the terminal", async () => {
  const footer = "GPT-6.3-Astra persistent · Context 80% left";
  for (const input of [
    frame(), frame("»"), frame("» Ask Codex to do anything", "Unrecognized footer"), frame("shell $"),
    frame("»", "my draft", footer), frame("»", rule, "another line", footer), prompt("│"),
    frame(rule, "»", rule, "user@machine $"), frame("»", footer, ...Array(12).fill("unrelated output")),
    frame("› [Pasted Content 1562 chars]", footer), frame("›", footer, "tab to queue message"),
    frame("• Working (esc to interrupt)", ...Array(24).fill(""), "›", footer),
  ]) {
    assert.ok(modelChangeBlock("codex", input));
    const io = driver([input]);
    assert.ok((await changeLive("codex", codex, io)).blocked);
    assert.deepEqual(io.writes, []);
  }
  for (const cli of ["codex", "claude", "agy"]) {
    const io = driver([]);
    io.read = async () => { throw new Error("terminal reconnecting"); };
    assert.ok((await changeLive(cli, codex, io)).blocked);
    assert.deepEqual(io.writes, []);
  }
});

test("a draft, scrollback or login arriving after paste suppresses Enter even if a matching echo arrives later", async () => {
  for (const interrupted of [prompt("another draft"), { ...prompt(command), bottom:false },
    frame("Select a login method", "› 1. Sign in with ChatGPT", "2. Use your own API key"),
    frame("» " + command, "another line", "? for shortcuts")]) {
    const io = driver([prompt(), interrupted, prompt(command), prompt("",[success])]);
    assert.equal(await changeLive("codex", codex, io), "review");
    assert.deepEqual(io.writes, ["\x1b[200~" + command + "\x1b[201~"]);
  }
});

test("failed asynchronous writes and ambiguous acknowledgements never authorize an automatic resend", async () => {
  for (const failAt of [1,2]) {
    for (const reject of [false,true]) {
      const io = driver([prompt(), prompt(command), prompt("", [success])]);
      io.write = async keys => {
        io.writes.push(keys);
        if (io.writes.length !== failAt) return true;
        if (reject) throw new Error("IPC failed");
        return false;
      };
      assert.equal(await changeLive("codex", codex, io), "review");
      assert.equal(io.writes.length, failAt);
    }
  }
  for (const unverified of [frame("GPT-6.3-Astra medium · Context 72% left"),
    { ...prompt("", [success]), bottom:false }, prompt()]) {
    const io = driver([prompt(), prompt(command), unverified]);
    assert.equal(await changeLive("codex", codex, io), "review");
    assert.equal(io.writes.length, 2);
  }
});

test("busy dialogs, another draft and stale processes never receive automatic Enter", async () => {
  for (const before of [prompt(undefined, ["Working (2s · esc to interrupt)"]), prompt("Unsent draft"), { ...prompt(), bottom: false }, frame("› 1. Yes", "2. No", "Enter to confirm")]) {
    const io = driver([before]);
    const result = await changeLive("codex", codex, io);
    assert.ok(result.blocked);
    assert.deepEqual(io.writes, []);
  }
  for (const interrupted of [prompt(command + "x"), frame("Allow this command? [y/N]"), frame("› Yes", "No"),
    frame(rule, "» " + command, rule, "tab to queue message")]) {
    const io = driver([prompt(), interrupted]);
    assert.equal(await changeLive("codex", codex, io), "review");
    assert.equal(io.writes.length, 1);
  }
  let alive = true;
  const io = driver([prompt(), prompt(command)], () => alive);
  io.pause = async () => { alive = false; };
  assert.equal(await changeLive("codex", codex, io), "cancelled");
  assert.equal(io.writes.length, 1);
});

test("clear retains public turns for display, isolates old image offsets and keeps notices out of the rail", () => {
  const question = { role:"user", text:"Test", images:[{source:[17,88,0]}] };
  const reply = { role:"assistant", text:"Passed", phase:"final" };
  const notice = { at: 1, text: "Model changed to Sonnet" };
  const messages = withChatNotices([question, reply], [notice]);
  assert.deepEqual(messages.map(x => x.text), ["Test", notice.text, "Passed"]);
  const prior = beforeClear(messages, "previous");
  assert.deepEqual(conversationTurns(prior), [{ prompt:"Test", reply:"Passed" }]);
  assert.equal(prior.at(-1).text, "Context cleared");
  assert.equal(prior[2].phase, "final");
  assert.notEqual(imageKey(prior[0].images[0]), imageKey(question.images[0]));
  const compact = { role:"event", text:"Context compacted" };
  assert.deepEqual(mergeMessages([reply,compact], [{ role:"complete", text:"" },compact]), [reply,compact]);
  assert.deepEqual(withChatNotices([reply,compact], [{ at:1, text:compact.text }]), [reply,compact]);
});

test("Antigravity can acknowledge a model with a fresh pane-specific reading", async () => {
  const agy = { kind: "model", choice: { id: "demo-model" } };
  const initial = { id:"other" };
  const io = driver([frame("│ >  │"), frame("│ > /model demo-model │"), frame("│ >  │")]);
  io.observed = () => io.writes.length === 2 ? agy.choice : initial;
  assert.equal(await changeLive("agy", agy, io), "applied");
  assert.deepEqual(io.writes, ["\x1b[200~/model demo-model\x1b[201~", "\r"]);
});
