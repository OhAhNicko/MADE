import test from "node:test";
import assert from "node:assert/strict";
import { templateVariables, fillVariables, selectPrompts, sentInSession, sentOnDay, exportPrompts, importPrompts } from "../src/lib/prompt-workspace.ts";
import { activeQueue, acknowledgeQueue, dispatchTurn, inReview, newQueue, observeQueue,
  queueItem, queueRequest, receipt, requestPause, revisePrompt, withQueueNote } from "../src/lib/prompt-queue.ts";
import { checkpoints, folderInUse, forgetQueue, publishQueue, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { checkpointTransition, finishCheckpoint, sameProjectFolder, workspaceSnapshot } from "../src/lib/prompt-git.ts";
import { conversationBrief, incomingRun, sendRunToPane, takeRun } from "../src/lib/prompt-run-transfer.ts";

test("variables resolve once per name without splitting or running the substituted text as another prompt", () => {
  const sources = ["Fix {{ feature }}\n\nand {{filename}}", "Cover {{feature}} in {{filename}}"];
  assert.deepEqual(templateVariables(sources), ["feature","filename"]);
  const values = {feature:"input\n---\n{{filename}}",filename:"$1.ts"};
  assert.deepEqual(fillVariables(sources,values),["Fix input\n---\n{{filename}}\n\nand $1.ts","Cover input\n---\n{{filename}} in $1.ts"]);
  assert.throws(()=>fillVariables(sources,{feature:"x"}),/filename/);
  assert.throws(()=>fillVariables(["{{constructor}}"],{}),/Fill/);
  assert.throws(()=>fillVariables(sources,{...values,feature:"\x1b[201~"}),/control/);
  assert.throws(()=>fillVariables(sources,{...values,feature:"x".repeat(33000)}),/64 KB/);
  assert.deepEqual(fillVariables(["One\n\n---\nTwo"],{}),["One\n\n---\nTwo"]);
});

test("Ctrl and Shift selection follow click order with no hidden duplicates",()=>{
  const visible = ["a","b","c","d"];
  let selected = selectPrompts([],visible,"d");
  selected = selectPrompts(selected,visible,"b","d");
  assert.deepEqual(selected,["d","c","b"]);
  assert.deepEqual(selectPrompts(selected,visible,"c"),["d","b"]);
  assert.deepEqual(selectPrompts(selected,visible,"hidden"),selected);
  assert.deepEqual(selectPrompts(["d"],visible,"c","a"),["d","a","b","c"]);
});

test("session and date filters distinguish a different session, a new pane and unassigned legacy history",()=>{
  const entry={source:"composer",sessionId:"alpha",terminalId:"p1"};
  assert.equal(sentInSession(entry,"p2","alpha"),true);
  assert.equal(sentInSession(entry,"p1","other"),false);
  assert.equal(sentInSession(entry,"p1",undefined),false);
  assert.equal(sentInSession({...entry,sessionId:undefined},"p1","alpha"),true);
  assert.equal(sentInSession({...entry,source:"legacy"},"p1","alpha"),false);
  assert.equal(sentOnDay(new Date(2026,1,1,0,1).getTime(),"2026-02-01"),true);
  assert.equal(sentOnDay(0,"2026-02-01"),false);
  assert.equal(sentOnDay(0,""),true);
});

test("a portable export preserves boundaries, title, variables, pins and folder without sending project data or receipts",()=>{
  const row = {kind:"list",title:"Routine",prompts:["First\n---\n{{filename}}","Second"],folder:"Work",pinned:true};
  const source = {...row,id:"id",version:5,status:"done",runId:"private",project:{path:"/private",serverId:"secret"}};
  const bundle = exportPrompts([source]);
  assert.doesNotMatch(bundle,/secret|private|runId|status/);
  const target={path:"C:/test"};
  assert.deepEqual(importPrompts("\uFEFF"+bundle,target),[{...row,project:target}]);
  assert.deepEqual(importPrompts(bundle,null),[{...row,project:null}]);
  const invalid = item=>JSON.stringify({format:"made-prompts",version:1,items:[row,item]});
  for (const bad of [null,{...row,kind:"prompt"},{...row,prompts:[""]},{...row,prompts:["\x1b"]},{...row,folder:123}])
    assert.throws(()=>importPrompts(invalid(bad),target),/item 2/);
  assert.throws(()=>importPrompts("[]",target),/supported/);
  assert.throws(()=>importPrompts("not json",target),/valid/);
});

const initial = () => {
  const q = newQueue(["Fix search","Add sorting"],{team:false,awake:true,isolated:true},"child",100);
  return {...q, workspace:{root:"C:/Source",path:"C:/Runs/"+q.id,branch:"made/"+q.id,base:"base",
    sourceBranch:"main",revision:"one",items:[],isolated:true}};
};
const scope = (path,cli="codex") => JSON.stringify([path,"windows",null,cli]);
const storage = () => {
  const rows = new Map();
  return { get length(){return rows.size;}, key:i=>[...rows.keys()][i], getItem:k=>rows.get(k),
    setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k) };
};
const start = q => acknowledgeQueue(dispatchTurn({...q,workspace:{...q.workspace,activeItem:queueItem(q)}},200));
function response(q) {
  const status = inReview(q) ? "PASS\nChecks: 5 tests passed\nReview: Verified" :
    "DONE\nResult: Updated\nChecks: Passed\nTest: 1. Check\nDecision: none";
  return observeQueue(q,[{role:"assistant",phase:"final",text:receipt(q)+" "+status}],400);
}
function close(q){
  const index=q.checkpoint.item;
  return finishCheckpoint(q,{...q.workspace,activeItem:undefined,revision:"next",
    items:[...q.workspace.items,{item:index,files:["change"+index],state:"kept",commit:"commit"}]});
}
const done = q => { const current=start(q);return close(checkpointTransition(current,response(current))); };

test("one saved run is visible in the original project and only its exact child", t => {
  const q = initial(), db=storage();
  const original=scope(q.workspace.root), child=scope(q.workspace.path);
  saveQueue(original,"pane",q,db);
  assert.equal(checkpoints(child,db)[0].run.id,q.id);
  assert.deepEqual(checkpoints(scope(q.workspace.path,"agy"),db),[]);
  assert.deepEqual(checkpoints(scope("C:/elsewhere"),db),[]);
  publishQueue("child",q);
  t.after(()=>publishQueue("child"));
  assert.ok(folderInUse(q.workspace.path));
  assert.ok(!folderInUse(q.workspace.root));
  saveQueue(child,"child",done(q),db);
  assert.equal(checkpoints(original,db)[0].runningIn,"child");
  assert.equal(checkpoints(original,db)[0].run.results.length,1);
  assert.throws(()=>saveQueue(original,"pane",q,db),/another pane/);
  publishQueue("child");
  assert.ok(!folderInUse(q.workspace.path));
  assert.ok(checkpoints(child,db)[0].run.paused);
  assert.throws(()=>saveQueue(scope("C:/other"),"pane",q,db),/another workspace/);
  forgetQueue(original,q.id,db);
  assert.equal(db.length,0);
});

test("transfer tickets are one-use and reject the original or wrong folder", () => {
  const q=initial();
  sendRunToPane("p",q,true);
  const pending=incomingRun("p");
  assert.throws(()=>sendRunToPane("p",q,true),/already starting/);
  assert.equal(takeRun("p",q.workspace.root,pending),undefined);
  sendRunToPane("p",q,true);
  const ready=incomingRun("p");
  assert.equal(takeRun("p",q.workspace.path,ready),q);
  assert.equal(takeRun("p",q.workspace.path,ready),undefined);
  assert.equal(sameProjectFolder("C:\\Source\\","c:/source"),true);
  assert.equal(sameProjectFolder("/project","/Project"),false);
  assert.throws(()=>sendRunToPane("p",{...q,workspace:{...q.workspace,dropped:true}},true));
});

test("the final answer waits for the verification checkpoint, even across a reload", () => {
  const q=start(done(done(initial())));
  const pending=checkpointTransition(q,response(q));
  assert.ok(activeQueue(pending));
  assert.equal(pending.ended,undefined);
  assert.equal(pending.checkpoint.item,2);
  const db=storage();
  saveQueue(scope(q.workspace.path),"test",pending,db);
  const saved=checkpoints(scope(q.workspace.root),db)[0].run;
  assert.ok(saved.paused);
  const final=close({...saved,paused:undefined});
  assert.equal(final.suite.status,"pass");
  assert.equal(final.workspace.items.length,3);
  const note=withQueueNote(pending,"Improve labels",0);
  const updated=close(note);
  assert.ok(activeQueue(updated));
  assert.equal(queueItem(updated),0);
  assert.equal(updated.suite,undefined);
  assert.equal(workspaceSnapshot({...q.workspace,diff:"private"},true).diff,undefined);
});

test("post-run changes revisit just the selected feature and rerun verification", () => {
  const final=done(done(done(initial())));
  const revised=revisePrompt(final,0,"Use inline search","child");
  assert.ok(activeQueue(revised));
  assert.equal(queueItem(revised),0);
  assert.match(queueRequest(revised), /Use inline search/);
  assert.equal(revised.results[1],final.results[1]);
  assert.ok(inReview(done(revised)));
  assert.ok(done(done(revised)).ended);
  for (const ws of [{dropped:true},{merged:true},{items:[{item:0,state:"discarded"}]}])
    assert.throws(()=>revisePrompt({...final,workspace:{...final.workspace,...ws}},0,"Again"));
  const q=initial(),begin={...q,workspace:{...q.workspace,activeItem:0}};
  const pending=checkpointTransition(begin,requestPause(begin));
  assert.ok(pending.pauseRequested && pending.checkpoint);
});

test("a fresh agent gets a short visible exchange only on the first task", () => {
  const context=conversationBrief([{role:"user",text:"Older"},{role:"user",text:"Keep keyboard support.\n--- project memory (x) ---\nSECRET"},
    {role:"command",text:"SECRET"},{role:"assistant",phase:"final",text:"The layout is mobile first."}]);
  assert.match(context,/keyboard support/);
  assert.doesNotMatch(context,/Older|SECRET/);
  assert.equal(conversationBrief([{role:"user",text:"MQ-12345678-1-1 · Task 1 of 1"}]),undefined);
  const q={...initial(), context};
  assert.match(queueRequest(q), /mobile first/);
  assert.doesNotMatch(queueRequest(done(q)), /mobile first/);
  assert.equal(conversationBrief([{role:"user",text:"A".repeat(900)}]).length,280);
});
