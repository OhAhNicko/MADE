import test from "node:test";
import assert from "node:assert/strict";
import { pauseHandoff, pausePrompt, resumePrompt, visibleWorkRow, readyToQuit, quietWindow } from "../src/lib/work-pause.ts";
import { steer, deliver, canSteer } from "../src/lib/queue-transport.ts";
import { registerWork, workOwner, hasWork, workPending, workViews } from "../src/lib/work-registry.ts";
import { newQueue, requestPause, resumeQueue } from "../src/lib/prompt-queue.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";

const token="MP-0123456789abcdef";
const pause=pausePrompt(token), resume=resumePrompt(token);
const rule="────────────────";
const editors={
  codex: text=>["• Working (esc to interrupt)",rule,"» "+text,rule,"tab to queue message"],
  claude: text=>["Working (esc to interrupt)",rule,"❯ "+text,rule,"shift+tab to cycle"],
  agy: text=>[rule,"> "+text,rule,"esc to cancel · alt+m send now"],
};
const frame=lines=>({lines,bottom:true});
function io(...frames) {
  const keys=[];
  return {keys,read:async()=>frames.length>1?frames.shift():frames[0],current:()=>true,
    delay:async()=>{},write:async k=>{keys.push(k);return true;}};
}
test("a deliberate pause is delivered only to the same live, empty editor",async()=>{
  for (const [cli,editor] of Object.entries(editors)) {
    const a=io(frame(editor("")),frame(editor(pause)));
    assert.equal(await steer(cli,pause,a,undefined,true),"sent",cli);
    assert.deepEqual(a.keys,["\x1b[200~"+pause+"\x1b[201~",cli==="agy"?"\x1bm":"\r"]);
    const changed=io(frame(editor("")),frame(editor("different text")));
    assert.equal(await steer(cli,pause,changed,undefined,true),"review");
    assert.equal(changed.keys.length,1);
    const stale=io(frame(editor("")),frame(editor(pause)));
    stale.current=()=>!stale.keys.length;
    assert.equal(await steer(cli,pause,stale,undefined,true),"cancelled");
    assert.equal(stale.keys.length,1);
    for(const input of [frame(editor("Unsent draft")),{bottom:false,lines:editor("")},
      frame(["Do you want to proceed?", "› 1. Yes","2. No","Enter to confirm"])]) {
      const b=io(input);
      assert.equal(await steer(cli,pause,b,undefined,true),"busy");
      assert.deepEqual(b.keys,[]);
    }
  }
  assert.equal(canSteer("claude",frame(editors.claude(""))),false);
  const question=io(frame(["Question 1/1 (1 unanswered)","Choose one","› 1. A","  2. B",
    "tab to add notes | enter to submit answer | esc to interrupt"]));
  assert.equal(await steer("codex",pause,question,undefined,true),"busy");
  assert.deepEqual(question.keys,[]);
});

test("resume requires idle, verifies paste, never sends previous result text or a duplicate Enter",async()=>{
  for (const [cli,prompt] of [["codex","»"],["agy",">"],["claude","❯"]]) {
    const editor=t=>frame([rule,prompt+" "+t,rule]);
    const a=io(editor(""),editor(resume));
    assert.equal(await deliver(cli,resume,a),"sent");
    assert.deepEqual(a.keys,["\x1b[200~"+resume+"\x1b[201~","\r"]);
    const b=io(frame(editors[cli]("")));
    assert.equal(await deliver(cli,resume,b),"busy");
    assert.deepEqual(b.keys,[]);
  }
});

test("a saved handoff requires a matching, finished agent message with no later work",()=>{
  const text=token+" PAUSED\nHandoff: Pending the remaining check.\nRestart: none\n"+token+" STOPPED";
  const final={role:"assistant",phase:"final",text};
  for (const cli of Object.keys(editors)) {
    assert.equal(pauseHandoff([final],cli,token),"Pending the remaining check.\nRestart: none");
    for(const rows of [[{...final,role:"user"}],[{...final,role:"command"}],[{...final,phase:"progress"}],
      [{...final,text:token+" PAUSED"}],[{...final,text:pause}],[final,{role:"user",text:"A new task"}],
      [final,{role:"command",text:"New work"}]]) assert.equal(pauseHandoff(rows,cli,token),undefined);
    assert.equal(pauseHandoff([final],cli,"MP-1234567890123456"),undefined);
  }
  assert.equal(pauseHandoff([{...final,phase:"candidate"}],"codex",token),undefined);
  assert.equal(visibleWorkRow(final).text,"Pending the remaining check.");
  assert.equal(visibleWorkRow({role:"user",text:pause}).text,"Pause work");
  assert.equal(visibleWorkRow({role:"user",text:resume}).text,"Resume work");
});

test("quit waits for every original conversation, its queue, and continuous idle",()=>{
  const a={id:"a",session:"project-a:session",phase:"paused"};
  const b={id:"b",session:"project-b:session",phase:"paused",queue:"queue-b"};
  assert.ok(readyToQuit([a,b],[a,b]));
  for(const current of [[a],[b],[a,{...b,queue:"new"}],[a,{...b,session:"wrong"}],
    [a,b,{id:"c",phase:"running"}],...[ "running","pausing","review","resuming","idle" ].map(phase=>[b,{...a,phase}])])
    assert.equal(readyToQuit([a,b],current),false);
  assert.ok(!readyToQuit([],[]));
  const idle=quietWindow();
  assert.ok(!idle(true,100));
  assert.ok(!idle(false,2900));
  assert.ok(!idle(true,3100));
  assert.ok(!idle(true,6000));
  assert.ok(idle(true,6100));
});

test("replaced or unmounted pane controllers cannot be mistaken for a saved stop",()=>{
  const first=registerWork({view:{id:"a",phase:"running"}});
  assert.ok(hasWork());
  const second=registerWork({view:{id:"a",phase:"pausing"}});
  first();
  assert.ok(workPending("a"));
  assert.equal(workOwner("a").view.phase,"pausing");
  second();
  assert.deepEqual(workViews(),[]);
});

test("restored queue checkpoints must match their saved conversation before bulk resume",()=>{
  const id="12345678-2222-1234-5678-abcdef123456";
  const run=requestPause(newQueue(["Do this"],{team:false,awake:false},id,100));
  let key,value;
  const store={length:1,setItem:(k,v)=>{key=k;value=v},getItem:()=>value,key:()=>key};
  saveQueue("s","p",{...run,pausedSession:"scope:"+id},store);
  const saved=checkpoints("s",store)[0].run;
  assert.ok(saved.paused);
  assert.throws(()=>resumeQueue(saved,"another"));
  saveQueue("s","p",{...run,pausedSession:"scope:another"},store);
  assert.equal(checkpoints("s",store).length,0);
});
