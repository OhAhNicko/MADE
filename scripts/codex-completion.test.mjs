import test from "node:test";
import assert from "node:assert/strict";
import { hasOpenWork, responseRows } from "../src/lib/codex-completion.ts";
import { emptyActivity, updateActivity } from "../src/lib/composer-activity.ts";
import { mergeMessages } from "../src/lib/composer-images.ts";
import { turnProgress } from "../src/lib/composer-progress.ts";
import { dispatchTurn, newQueue, observeQueue, queueReplay, receipt } from "../src/lib/prompt-queue.ts";
import { visibleLiveRows } from "../src/lib/composer-live.ts";

const prompt={role:"user",text:"Implement",at:1000};
const reply={role:"assistant",phase:"candidate",text:"Shipped",at:6000};
const done={role:"complete",text:"",durationMs:5000};
const final={...reply,phase:"final"};
const tool={role:"command",text:"tests"};
const responses=rows=>rows.filter(r=>r.phase==="final").map(r=>r.text);

test("Codex only closes after the explicit completion, also across polls",()=>{
  const first=mergeMessages([prompt],[reply]);
  assert.deepEqual(responses(responseRows(first,false)),[]);
  assert.equal(turnProgress(first,"codex").durations.size,0);
  const completed=mergeMessages(first,[done]);
  assert.deepEqual(responses(responseRows(completed,false)),["Shipped"]);
  assert.equal(turnProgress(completed,"codex").durations.get(completed[0]),5000);
  assert.deepEqual(responses(responseRows(completed,true)),[]);
  assert.equal(turnProgress(responseRows(completed,true),"codex").durations.size,0);
  assert.equal(completed[0].durationMs,5000);
  assert.deepEqual(responses(responseRows(mergeMessages(first,[tool,done]),false)),[]);
});

test("questions, a live spinner and unfinished agents prevent early response styling",()=>{
  const live=updateActivity(emptyActivity(),[{kind:"turn",at:1000},{kind:"questions",id:"a",
    questions:[{title:"Which?",options:["One","Two"]}]}],false,2500);
  assert.equal(hasOpenWork(live,false,false),true);
  assert.equal(hasOpenWork(emptyActivity(),false,true),true);
  assert.equal(hasOpenWork(emptyActivity(),true,false),true);
  const ended=updateActivity(live,[{kind:"start",id:"a",name:"tester"},{kind:"codexComplete"}],false,3000);
  assert.equal(hasOpenWork(ended,false,false),true);
  assert.equal(ended.questions,undefined);
  assert.equal(hasOpenWork(updateActivity(ended,[{kind:"finish",id:"a"}],false,4000),false,false),false);
  assert.equal(updateActivity(live,[{kind:"end"}],false,3000).questions,undefined);
});

test("a question answer continues the current prompt, and later work demotes early replies",()=>{
  const answer={role:"user",text:"Both",question:"Which?",at:4000};
  const rows=mergeMessages([prompt,final],[answer,tool,{...reply,text:"Everything passed"},done]);
  const view=responseRows(rows,false);
  assert.deepEqual(responses(view),["Everything passed"]);
  const progress=turnProgress(view,"codex");
  assert.equal(progress.prompt,view[0]);
  assert.equal(progress.durations.get(view[0]),5000);
  assert.equal(view[2].durationMs,undefined);
  assert.deepEqual(responses(responseRows([prompt,final,tool],false)),[]);
  assert.deepEqual(responses(responseRows([prompt,final,{role:"image",text:"Generated image"}],false)),["Shipped"]);
});

test("a new turn keeps earlier responses intact without trusting a terminal preview",()=>{
  const prior=[prompt,final];
  const next={role:"user",text:"Check again"};
  assert.deepEqual(responses(responseRows([...prior,next,final],true)),["Shipped"]);
  const turn={request:{text:"Check again",at:8000},previousCopies:0,reply:final};
  assert.deepEqual(visibleLiveRows([turn],true).map(row=>row.text),["Check again"]);
  assert.deepEqual(visibleLiveRows([{...turn,acknowledged:true}],true),[]);
});

test("a truncated Codex replay pairs a matching report only with its own turn completion",()=>{
  const run=dispatchTurn(newQueue(["Fix the picker"],{team:false,awake:false}),100);
  const report={...reply,text:receipt(run)+" DONE\nResult: Fixed\nChecks: npm test passed\nTest: Open picker\nDecision: none"};
  const replay=rows=>observeQueue(run,queueReplay(run,rows,"codex"),8000,"codex");
  assert.equal(replay([done,report,done]).results.length,1);
  assert.equal(replay([done,report]).results.length,0);
  assert.equal(replay([report,prompt,done]).results.length,0);
  assert.equal(replay([report,reply,done]).results.length,0);
  assert.equal(replay([report,tool,done]).results.length,0);
  assert.equal(replay([{...report,phase:"progress"},done]).results.length,0);
  assert.equal(replay([{...report,text:"Example "+report.text},done]).results.length,0);
  const pending=replay([report]);
  assert.equal(observeQueue(pending,[done],8100,"codex").results.length,1);
});
