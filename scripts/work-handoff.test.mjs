import test from "node:test";
import assert from "node:assert/strict";
import { stopReport, workCounts } from "../src/lib/work-handoff.ts";
import { pausePrompt, pauseHandoff, resumePrompt, resumeReceived, visibleWorkRow } from "../src/lib/work-pause.ts";
import { acknowledgeQueue, dispatchTurn, newQueue, observeQueue, pauseInstruction,
  queueRequest, receipt, requestPause, resumeQueue, savedPause } from "../src/lib/prompt-queue.ts";
import { queueWatch } from "../src/lib/queue-watch.ts";
import { deliver } from "../src/lib/queue-transport.ts";

const token="MP-0123456789abcdef";
const summary="Search is indexed. Finish keyboard checks and the remaining image export.";
const agent="Agent: Keyboard review | cases 1–3 passed | run the remaining focus cases";
const process="Process: Export in /app/art | frame #8 is on disk | resume at frame 9 with the saved *.json";
const entries=agent+"\n"+process;
const report=(id,lines=entries)=>id+" PAUSED\nHandoff: "+summary+"\n"+lines+"\n"+id+" STOPPED";
const expected=workCounts(1,1,true);
const final=text=>({role:"assistant",phase:"final",text});
const pending=()=>acknowledgeQueue(dispatchTurn(newQueue(["Fix search"],{team:true,awake:false},"session",100),200));

test("both stop prompts ask the session to account for its own agents and processes",()=>{
  const run=requestPause(pending(),"s",expected);
  for(const [request,id] of [[pausePrompt(token,expected),token],[pauseInstruction(run),receipt(run)]]){
    assert.match(request,/each delegated agent/);
    assert.match(request,/gracefully stop/);
    assert.match(request,/shared and unrelated services alone/);
    assert.match(request,/without a pause marker/);
    assert.ok(request.includes(id+" STOPPED"));
  }
  const watch=queueWatch(), task=pending();
  watch.observe(task,"codex",[],false,[{kind:"start",id:"a",name:"One"},
    {kind:"job",id:"j",name:"Build",state:"running"}],true,201);
  assert.deepEqual(watch.inventory(task),expected);
  assert.equal(workCounts(0,0,true).processes,1);
});

test("incomplete or contradictory handoffs cannot authorize quitting",()=>{
  assert.equal(stopReport(report(token,"Restart: none"),token),summary+"\nRestart: none");
  const bad=[report(token,"Restart: none"),report(token,agent),report(token,process),
    report(token,agent+"\n"+agent),report(token,entries+"\nRestart: none"),
    report(token,entries.replace("cases 1–3 passed"," ")),report(token,entries.split("resume at")[0]),
    report(token,agent+"\nProcess: Build | still running | check later"),
    report(token).replace(" STOPPED",""),report(token).replace(" STOPPED"," STOPPED\nmore work"),
    report(token).replace(" STOPPED"," STOPPED\x1b[201~"),report(token,entries+"x".repeat(4001))];
  for(const text of bad) assert.equal(stopReport(text,token,expected),undefined,text.slice(-64));
  assert.equal(stopReport(report(token),token,workCounts(2,1,false)),undefined);
  assert.equal(stopReport(report(token),token,workCounts(1,2,true)),undefined);
});

test("resume checks live work first, keeps the exact restart plan as data and verifies its receipt",async()=>{
  for(const cli of ["claude","codex","agy"]){
    const row=final(report(token));
    const handoff=pauseHandoff([row],cli,token,expected);
    assert.equal(handoff,summary+"\n"+entries);
    const request=resumePrompt(token,handoff);
    assert.ok(request.includes(JSON.stringify(handoff)));
    assert.match(request,/Reconnect to existing work/);
    assert.match(request,/Restart only missing/);
    assert.match(request,/remaining steps/);
    assert.ok(resumeReceived([row,{role:"user",text:request}],cli,token));
    assert.ok(!resumeReceived([row,{role:"user",text:request.replace("frame 9","frame 2")}],cli,token));
    assert.ok(!resumeReceived([row,{role:"user",text:"Other task"},{role:"user",text:request}],cli,token));
    assert.ok(!visibleWorkRow(row).text.includes(token));
    assert.match(visibleWorkRow(row).text,/frame #8/);
    const keys=[];
    const frame=()=>({bottom:true,lines:["─────",({codex:"»",claude:"❯",agy:">"})[cli]+" "+(keys.length?request:""),"─────"]});
    const result=await deliver(cli,request,{read:async()=>frame(),current:()=>true,delay:async()=>{},write:k=>{keys.push(k);return true;}});
    assert.equal(result,"sent");
    assert.deepEqual(keys,["\x1b[200~"+request+"\x1b[201~","\r"]);
  }
});

test("the queue carries each saved checkpoint into the same item and refuses a partial stop",()=>{
  const pausing=requestPause(pending(),undefined,expected);
  const marker=receipt(pausing);
  const blocked=observeQueue(pausing,[final(report(marker,agent))],300,"claude");
  assert.match(blocked.paused,/restart/);
  assert.equal(blocked.handoff,undefined);
  assert.equal(blocked.pausedSession,undefined);
  const saved=savedPause(observeQueue(pausing,[final(report(marker))],350,"claude"));
  const restored=resumeQueue(JSON.parse(JSON.stringify(saved)),"session",400);
  assert.equal(restored.handoff,summary+"\n"+entries);
  const request=queueRequest(restored);
  assert.ok(request.includes(entries));
  assert.ok(request.includes("Fix search"));
  assert.match(request,/Reconnect to existing work/);
  assert.match(request,/Restart only missing/);
});

test("Claude can split its stop report into blocks but intervening work prevents confirmation",()=>{
  const run=requestPause(pending(),undefined,expected);
  const marker=receipt(run);
  const blocks=report(marker).split("\n").map(final);
  assert.equal(observeQueue(run,blocks,300,"claude").handoff,summary+"\n"+entries);
  blocks.splice(2,0,{role:"command",text:"more work"});
  assert.equal(observeQueue(run,blocks,300,"claude").handoff,undefined);
  assert.equal(stopReport(report(marker,entries.replace("cases 1–3 passed","failed to stop build")),marker),undefined);
});
