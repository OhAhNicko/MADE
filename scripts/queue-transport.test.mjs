import test from "node:test";
import assert from "node:assert/strict";
import { deliver, failureBanner, idleQueueEditor, liveQueueReply, recoverFailure, resetTime, workingReceipt } from "../src/lib/queue-transport.ts";
import { newQueue, queueRequest, receipt } from "../src/lib/prompt-queue.ts";
import { liveExchange } from "../src/lib/composer-live.ts";

const rule="─".repeat(66);
const frame=(...lines)=>({bottom:true,lines});
const cliFrame=(cli, text="")=>frame(rule,({codex:"› ",claude:"❯ ",agy:"> "})[cli]+text,rule,"? for shortcuts");
const q = newQueue(["Check file A"],{team:false,awake:true});
const msg = queueRequest(q);
test("narrow Neon suggestions count as empty, similar drafts do not",()=>{
  for(const hint of ["Auto mode: edits & safe commands auto...", "Auto mode: edits & safe commands auto-approved (...",
    "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"]) {
    assert.ok(idleQueueEditor("agy",cliFrame("agy",hint)));
  }
  assert.ok(!idleQueueEditor("agy",cliFrame("agy","Auto mode: my task...")));
  assert.ok(idleQueueEditor("codex",frame("› Explain this codebase","gpt-6 · Context 92% left")));
});
const driver=(...frames)=>{
  const writes=[];
  return {writes,delay:async()=>{},current:()=>true,write:async data=>{writes.push(data);return true},
    read:async()=>frames.length>1?frames.shift():frames[0]};
};
test("wait for a matching editor redraw before Enter on every CLI", async()=>{
  for (const cli of ["codex","claude","agy"]) {
    const io=driver(cliFrame(cli),cliFrame(cli),cliFrame(cli,"[Pasted text #1 +18 lines]"));
    assert.equal(await deliver(cli,msg,io),"sent");
    assert.deepEqual(io.writes,["\x1b[200~"+msg+"\x1b[201~","\r"]);
  }
});
test("a live receipt needs this prompt's identifier and a working signal",()=>{
  assert.equal(workingReceipt(q,frame(msg)),false);
  assert.equal(workingReceipt(q,frame("some old turn","esc to cancel")),false);
  assert.equal(workingReceipt(q,frame(receipt(q)+" · Task 1 of 1","esc to cancel")),true);
});
test("Neon XHigh mode notices, truncated multiline draft and plain final response",async()=>{
  const tip=[" ┃ Auto is now the default agent mode"," ┃ Press Shift+Tab to switch agent modes, or change Agent Mode",
    " ┃ in /config."," ┃ esc to dismiss"];
  const idle=frame(...tip,rule,"> Auto mode: edits & safe commands auto-approved (shift+tab to...",rule,"? for shortcuts    auto · Gemini 4 Neon · xhigh");
  assert.ok(idleQueueEditor("agy",idle));
  const tail=msg.split("\n").slice(-5).map(s=>"  "+s);
  const io=driver(idle,frame(rule,"> ↑ 8 more lines",...tail,rule,"auto · Gemini 4 Neon · xhigh"));
  assert.equal(await deliver("agy",msg,io),"sent");
  const reply=liveQueueReply(q,"agy",frame("● Ran (grep...)","  "+receipt(q)+" DONE","  Result: changed","  Checks: verified",
    "  Test: 1. Check","  Decision: none",...tip,rule,">",rule,"? for shortcuts"));
  assert.ok(reply?.text.includes("Checks: verified"));
  assert.ok(!reply.text.includes("Auto is now"));
  assert.equal(liveQueueReply(q,"agy",frame(...tail,rule,">",rule)),undefined);
  assert.equal(liveQueueReply(q,"agy",frame("● Old unrelated tests passed",rule,">",rule)),undefined);
  const old=liveExchange("agy",["> ordinary","● Answer",...tip,rule,">",rule]);
  assert.equal(old?.reply.text,"Answer");
});
test("drafts, working screens, logins, shell prompts and approvals never receive input",async()=>{
  for(const screen of [frame("user@host $"),cliFrame("agy","my draft"),frame("Run this command?","> 1. Yes, run command","2. No","esc to cancel"),
    frame(rule,">",rule,"esc to cancel"),frame("Sign in with Google"),{...cliFrame("agy"),bottom:false}]) {
    const io=driver(screen);
    assert.equal(await deliver("agy",msg,io),"busy");
    assert.deepEqual(io.writes,[]);
  }
});
test("no Enter after an approval, missing paste, changed PTY or failed write",async()=>{
  for (const frameAfter of [cliFrame("codex"),cliFrame("codex","unrelated"),frame("Allow this command? [y/N]")]) {
    const io=driver(cliFrame("codex"),frameAfter);
    assert.equal(await deliver("codex",msg,io),"review");
    assert.equal(io.writes.length,1);
  }
  const io=driver(cliFrame("codex"));
  assert.equal(await deliver("codex",msg,{...io,write:async()=>false}),"failed");
  assert.equal(await deliver("codex",msg,{...io,current:()=>io.writes.length===0}),"cancelled");
  assert.equal(io.writes.length,1);
});
test("only explicit failures trigger bounded recovery with a reset time or backoff",()=>{
  const now=new Date(2026,1,1,12,30,0).getTime();
  assert.equal(failureBanner(["ordinary output about a usage limit reached"]),undefined);
  const banner=failureBanner(["■ You've hit your usage limit. Try again in 1h 2m."]);
  assert.ok(banner);
  assert.equal(resetTime(banner,now),now+3720000);
  assert.equal(resetTime("resets 1:15pm",now),now+45*60000);
  assert.equal(resetTime("resets at 12:15",now),now+1425*60000);
  assert.equal(resetTime(failureBanner(["Quota exceeded","Retry in 13 minutes",rule]),now),now+780000);
  const iso = new Date(now+7200000).toISOString().replace(".000Z","Z");
  assert.equal(resetTime("resets at "+iso,now),now+7200000);
  const retry=recoverFailure(q,banner,now);
  assert.equal(retry.retryAt,now+3725000);
  const second=recoverFailure(retry,"Network error",now);
  assert.equal(second.retryAt,now+30000);
  assert.ok(recoverFailure(second,banner,now).paused);
});

test("Codex checks the entire unbordered editor before paste and Enter", async()=>{
  const footer="gpt-6.3-astra max · Context 100% left";
  for (const lines of [["› ","unsent draft",footer],["› ",rule,"draft",footer],
    ["› Explain this codebase","draft","? for shortcuts"]]) {
    const io=driver(frame(...lines));
    assert.equal(await deliver("codex",msg,io),"busy");
    assert.deepEqual(io.writes,[]);
  }
  const io=driver(frame("›",footer),frame("› [Pasted text #1 +18 lines]","unsent draft",footer));
  assert.equal(await deliver("codex",msg,io),"review");
  assert.deepEqual(io.writes,["\x1b[200~"+msg+"\x1b[201~"]);
  const ok=driver(frame("›",footer),frame("› [Pasted text #1 +18 lines]",footer));
  assert.equal(await deliver("codex",msg,ok),"sent");
  assert.equal(ok.writes[1],"\r");
});
