import test from "node:test";
import assert from "node:assert/strict";
import { mergedRecovery, pausedTabs, recoveredQueues } from "../src/lib/work-recovery.ts";
import { sessionBinding, sessionScope, watchSessionTitle } from "../src/lib/session-ownership.ts";
import { liveBinding, sessionWitness } from "../src/lib/session-probe.ts";
import { readyToQuit, pauseHandoff } from "../src/lib/work-pause.ts";
import { acknowledgeQueue, dispatchTurn, newQueue, observeQueue, queueItem, receipt, requestPause,
  resumeQueue, savedPause, turnImages, withQueueNote } from "../src/lib/prompt-queue.ts";
import { queueWatch } from "../src/lib/queue-watch.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";

const env = {terminalBackend:"wsl",wslDistro:"Ubuntu",servers:[],toWslPath:p=>p};
const cwd = "/home/user/code";
const scope = sessionScope("codex","wsl",cwd,"Ubuntu");
const queueScope = JSON.stringify([cwd,"wsl",null,"codex"]);
const uid = n => "11111111-2222-3333-4444-55555555555"+n;
const leaf = n => ({type:"terminal",id:"leaf-"+n,terminalId:"pane-"+n,sessionResumeId:uid(n),sessionBinding:sessionBinding(scope,uid(n))});
const tab = n => ({id:"tab-"+n,name:"Project",backend:"wsl",workingDir:cwd,layout:leaf(n)});
const split = (a,b) => ({type:"split",id:"split",direction:"vertical",children:[a,b],sizes:[45,55]});
const live = {"pane-1":{type:"codex"},"pane-2":{type:"codex"}};
const owner = n => ({id:leaf(n).terminalId,session:leaf(n).sessionBinding,token:"MP-123456789012345"+n});
const storage = () => {
  const values = new Map();
  return {get length(){return values.size},key:i=>[...values.keys()][i],getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
};

test("safe quit captures all and only paused leaves, even in two unpinned tabs with the same cwd",()=>{
  const owners=[owner(1),owner(2)];
  const all=[{...tab(1),serverCommand:"never launch",layout:split(leaf(1),{type:"terminal",terminalId:"shell"})},tab(2)];
  const tabs=pausedTabs(all,owners,env,live);
  assert.equal(tabs[0].layout.terminalType,"codex");
  assert.equal(tabs[0].serverCommand,undefined);
  assert.equal(tabs[0].layout.terminalId,"pane-1");
  const saved={tabs,owners,active:"tab-2"};
  const restored=mergedRecovery(saved,[{id:"system",layout:null,isSettingsTab:true}],env,storage());
  assert.deepEqual(restored.tabs.map(t=>t.id),["system","tab-1","tab-2"]);
  assert.equal(restored.activeTabId,"tab-2");
  const normal=mergedRecovery(saved,all,env,storage());
  assert.equal(normal.tabs.length,2);
  assert.equal(normal.tabs[0].layout.children[1].terminalId,"shell");
  assert.equal(normal.tabs[0].layout.children[0].sessionBinding,owner(1).session);
});

test("reject changed providers, hosts, unverified ids, replaced panes and duplicate claims",()=>{
  const saved={tabs:pausedTabs([tab(1)],[owner(1)],env,live),owners:[owner(1)],active:"tab-1"};
  for(const changed of [{sessionBinding:"wrong"},{sessionPending:{prefix:uid(1)}},{sessionResumeId:uid(2)}]){
    assert.throws(()=>pausedTabs([{...tab(1),layout:{...leaf(1),...changed}}],[owner(1)],env,live));
  }
  assert.throws(()=>mergedRecovery(saved,[],{...env,wslDistro:"Other"},storage()));
  assert.throws(()=>pausedTabs([tab(1)],[owner(1)],env,{"pane-1":{type:"claude"}}));
  assert.throws(()=>mergedRecovery(saved,[{...tab(1),layout:leaf(2)}],env,storage()));
  assert.throws(()=>mergedRecovery(saved,[{...tab(1),id:"another"}],env,storage()));
  const ticket={...owner(1),phase:"paused"};
  assert.ok(!readyToQuit([ticket],[ticket,{...owner(2),phase:"idle",draft:true}]));
  assert.ok(!readyToQuit([ticket],[ticket,{...owner(2),phase:"paused"}]));
  assert.ok(!readyToQuit([ticket,ticket],[ticket,ticket]));
});

test("a fresh process needs its own session evidence, including when restoring the same UUID",()=>{
  const first=sessionWitness("t");
  first.seen(owner(1).session);
  const next=sessionWitness("t");
  assert.equal(liveBinding("t"),undefined);
  const title=watchSessionTitle("claude","test-",async()=>[],()=>{},1500,undefined,uid(1),
    ()=>next.seen(),id=>next.seen(sessionBinding(scope,id)));
  title.feed(new TextEncoder().encode("\x1b]2;test-"+uid(1)+"\x07"));
  first.seen(owner(2).session);
  first.stop();
  assert.equal(liveBinding("t"),owner(1).session);
  title.feed(new TextEncoder().encode("\x1b]2;test-"+uid(2)+"\x07"));
  assert.equal(liveBinding("t"),undefined);
  next.stop();
  title.stop();
});

test("restart restores the precise unfinished prompt, prior results, notes, images and retry state",()=>{
  const image="a".repeat(64);
  const base=newQueue(["First","Second"],{team:true,awake:false},uid(1),100);
  const running=acknowledgeQueue(dispatchTurn({...base,imageIds:[[],[image]],
    results:[{body:"Result: First done",duration:450,status:"done"}]},200));
  const pending=requestPause(withQueueNote(running,"Keep the draft",1));
  const response={role:"assistant",phase:"candidate",text:receipt(pending)+" PAUSED\nHandoff: Finish the second check.\nRestart: none\n"+receipt(pending)+" STOPPED"};
  const halted=observeQueue(pending,[response,{role:"complete",text:""}],400,"codex");
  const run=savedPause({...halted,retryAt:1000,retries:1},owner(1).session);
  const owners=[{id:owner(1).id,session:owner(1).session,queue:{scope:queueScope,run}}];
  const saved={tabs:pausedTabs([tab(1)],owners,env,live),owners,active:"tab-1"};
  const db=storage();
  mergedRecovery(saved,[],env,db);
  const restored=checkpoints(queueScope,db)[0].run;
  assert.ok(restored.paused && !restored.sent);
  assert.equal(recoveredQueues.get(owner(1).session),run.id);
  const next=resumeQueue(restored,uid(1),500);
  assert.equal(queueItem(next),1);
  assert.equal(next.results[0].body,"Result: First done");
  assert.equal(next.handoff,"Finish the second check.\nRestart: none");
  assert.equal(next.notes[0].text,"Keep the draft");
  assert.equal(next.retries,1);
  assert.equal(next.retryAt,1000);
  assert.deepEqual(turnImages(next),[image]);
  saveQueue(queueScope,"pane-1",next,db);
  assert.throws(()=>mergedRecovery(saved,[],env,db),/newer/);
  assert.equal(checkpoints(queueScope,db)[0].run.attempt,next.attempt);
});

test("a missing handoff or a running background job never qualifies as a saved pause",()=>{
  const run=requestPause(acknowledgeQueue(dispatchTurn(newQueue(["Do work"],{team:false,awake:true},uid(1),100),200)));
  const bad={role:"assistant",phase:"final",text:receipt(run)+" PAUSED\nHandoff: "};
  const observed=observeQueue(run,[bad],300,"claude");
  assert.equal(observed.pausedSession,undefined);
  assert.match(observed.paused,/handoff/);
  const w=queueWatch();
  w.observe(run,"agy",[],false,[{kind:"job",id:"a",state:"running",name:"build"}],false,401);
  assert.ok(w.working(run));
  const token=owner(1).token;
  assert.equal(pauseHandoff([{role:"assistant",phase:"final",text:token+" PAUSED\nSaved."},
    {role:"event",text:"Context cleared"}],"codex",token),undefined);
});
