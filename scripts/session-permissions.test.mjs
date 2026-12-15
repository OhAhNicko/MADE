import test from "node:test";
import assert from "node:assert/strict";
import { changeSessionPermission, codexPermissionMenu, sessionPermission } from "../src/lib/session-permissions.ts";

const frame = (...lines) => ({ bottom: true, lines });
const rule = "─".repeat(66);
const agy = (mode, draft = "") => frame(rule, "> " + draft, rule,
  "? for shortcuts    " + (mode ? mode + " · " : "") + "Gemini 4 Neon · xhigh");
const claude = (mode, draft = "") => frame(rule, "❯ " + draft, rule, "⏵⏵ " + mode + " on (shift+tab to cycle)");
const codex = (...above) => frame(...above, "", "", "› Ask Codex to do anything", "", "gpt-6.3-astra max · Context 100% left");
const pasted = frame("› /permissions","  /permissions  choose what Codex is allowed to do");
const picker = (selected=1, active=1) => frame(
  "Update Model Permissions",
  ...["Ask for approval", "Approve for me", "Full Access"].map((label,i)=>
    (selected === i+1 ? "› " : "  ")+(i+1)+". "+label+(active === i+1 ? " (current)" : "")+"  Description"),
  "using.", "Press enter to confirm or esc to go back");
const driver = (...frames) => {
  const keys=[];
  return {keys, write: async key => {keys.push(key);return true}, current:()=>true,
    delay:async()=>{}, read:async()=>frames.length>1 ? frames.shift() : frames[0]};
};
const check = "\x1b[200~/permissions\x1b[201~";

test("live modes attach to an editor, never a tip, an approval or scrollback",()=>{
  assert.equal(sessionPermission("agy",agy("auto")),"auto");
  assert.equal(sessionPermission("agy",agy("auto"),"full"),"full");
  assert.equal(sessionPermission("agy",agy("accept-edits")),"ask");
  assert.equal(sessionPermission("agy",agy("plan")),"ask");
  assert.equal(sessionPermission("agy",frame(rule,"> Auto mode: edits & safe commands auto...",rule,"? for shortcuts")),"auto");
  assert.equal(sessionPermission("agy",frame("┃ Auto is now the default agent mode","> Yes, I trust this folder","auto · Gemini 4")) ,undefined);
  assert.equal(sessionPermission("agy",{...agy("auto"),bottom:false}),undefined);
  assert.equal(sessionPermission("claude",claude("auto mode")),"auto");
  assert.equal(sessionPermission("claude",claude("bypass permissions")),"full");
  assert.equal(sessionPermission("claude",claude("accept edits")),"ask");
  assert.equal(sessionPermission("claude",frame("auto mode on",rule,"❯",rule)),undefined);
});

test("an existing permission sends no keys, a mode change uses observed Shift+Tab transitions",async()=>{
  for (const [cli, live] of [["agy",agy("auto")],["claude",claude("auto mode")],["codex",codex("• Permissions updated to Approve for me")]]) {
    const io=driver(live);
    assert.equal(await changeSessionPermission(cli,"auto",io),"auto");
    assert.deepEqual(io.keys,[]);
  }
  const io=driver(agy(""),agy("accept-edits"),agy("auto"));
  assert.equal(await changeSessionPermission("agy","auto",io),"auto");
  assert.deepEqual(io.keys,["\x1b[Z","\x1b[Z"]);
  const cc=driver(claude("manual mode"),claude("accept edits"),claude("plan mode"),claude("auto mode"));
  assert.equal(await changeSessionPermission("claude","auto",cc),"auto");
  assert.equal(cc.keys.length,3);
  assert.equal(await changeSessionPermission("claude","full",driver(claude("manual mode"))),"unavailable");
});

test("Codex reads the current option separately from cursor and confirms the requested row only",async()=>{
  assert.equal(codexPermissionMenu(picker(3,1)).active,"ask");
  const probe=driver(codex(),pasted,picker(1,3));
  assert.equal(await changeSessionPermission("codex","check",probe),"full");
  assert.deepEqual(probe.keys,[check,"\r","\x1b"]);
  const io=driver(codex(),pasted,picker(),picker(2),codex("• Permissions updated to Approve for me"));
  assert.equal(await changeSessionPermission("codex","auto",io),"auto");
  assert.deepEqual(io.keys,[check,"\r","\x1b[B","\r"]);
  const warning=driver(codex(),pasted,picker(),picker(3),frame("Are you sure?","› 1. Yes","2. No"));
  assert.equal(await changeSessionPermission("codex","full",warning),"review");
  assert.deepEqual(warning.keys,[check,"\r","\x1b[B\x1b[B","\r"]);
});

test("permission switches leave existing drafts, ordinary approvals and replaced processes alone",async()=>{
  for (const before of [agy("accept-edits","unsent"),frame("Run this command?","> 1. Yes, run command","4. No, cancel","esc to cancel"),
    frame(rule,">",rule,"esc to cancel   auto · Gemini 4 Neon")]) {
    const io=driver(before);
    assert.equal(await changeSessionPermission("agy","auto",io),"busy");
    assert.deepEqual(io.keys,[]);
  }
  const io=driver(codex(),pasted,picker(),frame("Run this command?","› 1. Yes","2. No"));
  assert.equal(await changeSessionPermission("codex","auto",io),"review");
  assert.deepEqual(io.keys,[check,"\r","\x1b[B"]);
  const stale=driver(codex(),pasted);
  stale.current=()=>!stale.keys.length;
  assert.equal(await changeSessionPermission("codex","auto",stale),"cancelled");
  assert.deepEqual(stale.keys,[check]);
});

test("Codex only submits a permission command in the current editor",async()=>{
  const footer = "gpt-6.3-astra max · Context 100% left";
  for (const screen of [
    frame("› /permissions","• Permissions updated to Ask for approval.","› new message",footer),
    frame("› /permissions","another line of a draft",footer),
    frame("› /permissions","›","? for shortcuts"),
    frame("› /permissions","/permissions  choose what Codex is allowed to do","my new draft"),
  ]) {
    const io=driver(codex(),screen);
    assert.equal(await changeSessionPermission("codex","auto",io),"review");
    assert.deepEqual(io.keys,[check]);
  }
  const io=driver(codex(),frame(rule,"› /permissions",rule,footer),picker());
  assert.equal(await changeSessionPermission("codex","check",io),"ask");
  assert.deepEqual(io.keys,[check,"\r","\x1b"]);
});
