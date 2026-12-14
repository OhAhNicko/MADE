import test from "node:test";
import assert from "node:assert/strict";
import { agyApproval, answerAgyApproval, needsTerminal } from "../src/lib/agy-approval.ts";
import { inspectDialog } from "../src/lib/composer-dialog.ts";
import { editorText } from "../src/lib/composer-control.ts";

const prompt = [
  "Edited 3 files", "Ran 2 commands", "Command", "────────────────────",
  "Reason: the auto-run safety check did not", "complete", "Requesting permission for:",
  "   node", "/home/demo/.gemini/antigravity-cli/brain", "/session/scratch/capture-walk.mjs", "after3", "",
  "Run this command?", "> 1. Yes, run command", "  2. Yes, and always allow in this conversation",
  "for commands that start with 'node", "/home/demo/.gemini/antigravity-cli/...", "  3. Yes, and always allow for commands that",
  "start with 'node /home/demo/...", "(Persist to settings.json)", "  4. No, cancel", "",
  "↑/↓ Navigate   tab Amend   ctrl+g edit/expand", "esc to cancel    auto · Gemini 4 Neon · xhigh",
];

function transport(lines = prompt) {
  const keys = [];
  return { keys, current: () => true, write: key => keys.push(key),
    read: async () => ({bottom:true,lines}) };
}

test("a narrow Antigravity command prompt exposes all four choices without authorizing truncated rules", () => {
  const card = inspectDialog(prompt, "agy");
  assert.equal(card.kind, "approval");
  assert.equal(card.reason, "the auto-run safety check did not complete");
  assert.match(card.command, /^node\n.*\n.*capture-walk\.mjs\nafter3$/);
  assert.equal(card.options.length,4);
  assert.deepEqual(card.options.map((_, i) => needsTerminal(card,i)), [false,true,true,false]);
  assert.equal(editorText("agy",{bottom:true,lines:prompt}),undefined);
  assert.notEqual(inspectDialog(prompt,"codex").kind,"approval");
  assert.notEqual(inspectDialog(prompt,"claude").kind,"approval");
});

test("incomplete, redrawing, ambiguous and truncated commands allow manual review only", () => {
  for (const lines of [
    prompt.slice(0,7), prompt.slice(1,14), prompt.slice(5), prompt.slice(-14), prompt.slice(0,-1),
    ["  4. No, cancel", "esc to cancel   auto"], ["tab Amend    ctrl+g edit/expand"],
    prompt.map(row=>row.replace("capture-walk","capture-…")),
    prompt.map(row=>row.replace("node","\u202enode")),
    prompt.map(row=>row.replace("Yes, run command","Always allow this command")),
    prompt.map(row=>row.replace("  2. Yes","> 2. Yes")),
    prompt.map(row=>row.replace("4. No","5. No")),
  ]) assert.equal(inspectDialog(lines,"agy").kind,"terminal");
  assert.equal(inspectDialog(["Running command... 4s","esc to cancel   auto · Gemini"],"agy").kind,"none");
  assert.equal(inspectDialog([...prompt, "──────", "> ", "──────", "? for shortcuts"],"agy").kind,"none");
});

test("a fresh editor drops old approvals but preserves subsequent permission prompts", async () => {
  for (const echo of ["> ", "> /model neon"]) {
    const editor = [...prompt, "──────", echo, "──────"];
    assert.equal(inspectDialog(editor, "agy").kind, "none");
    const lines = [...editor, "Trust this workspace? [y/n]"];
    assert.equal(inspectDialog(lines, "agy").kind, "terminal");
    assert.equal(editorText("agy", {bottom:true, lines}), undefined);
    const io = transport(lines);
    assert.equal(await answerAgyApproval(agyApproval(prompt), 0, false, io), false);
    assert.deepEqual(io.keys, []);
  }
});

test("a user decision sends only Enter on the verified Run once row or Escape for cancellation", async () => {
  const card = agyApproval(prompt);
  for (const [index,key] of [[0,"\r"],[3,"\x1b"]]) {
    const io = transport();
    assert.equal(await answerAgyApproval(card,index,false,io),true);
    assert.deepEqual(io.keys,[key]);
  }
  for (const index of [1,2,-1,4,0.5,NaN]) {
    const io = transport();
    assert.equal(await answerAgyApproval(card,index,true,io),false);
    assert.deepEqual(io.keys,[]);
  }
});

test("stale approvals, scrollback and process switches cannot submit", async () => {
  for (const frame of [
    {bottom:false,lines:prompt},
    {bottom:true,lines:prompt.map(row=>row.replace("after3","another"))},
    {bottom:true,lines:prompt.map(row=>row.replace("safety","different"))},
    {bottom:true,lines:["> "]},
  ]) {
    const io = transport();
    io.read=async()=>frame;
    assert.equal(await answerAgyApproval(agyApproval(prompt),0,false,io),false);
    assert.deepEqual(io.keys,[]);
  }
  const io=transport();
  let current = true;
  io.current = () => current;
  io.read = async () => { current = false; return { bottom:true, lines:prompt }; };
  assert.equal(await answerAgyApproval(agyApproval(prompt),0,false,io),false);
  assert.deepEqual(io.keys,[]);
});

test("broader grants need explicit confirmation and a verified destination after navigation",async()=>{
  const full=prompt.map(row=>row.replaceAll("...", "file'"));
  const card=agyApproval(full);
  const io=transport(full);
  assert.equal(await answerAgyApproval(card,2,false,io),false);
  assert.deepEqual(io.keys,[]);
  assert.equal(await answerAgyApproval(card,2,true,io),false);
  assert.deepEqual(io.keys,["\x1b[B\x1b[B"]);
  const moved=transport(full);
  const third=full.map(row=>row.replace("> 1.","  1.").replace("  3.","> 3."));
  moved.read=async()=>({bottom:true,lines:moved.keys.length?third:full});
  assert.equal(await answerAgyApproval(card,2,true,moved),true);
  assert.deepEqual(moved.keys,["\x1b[B\x1b[B","\r"]);
});
