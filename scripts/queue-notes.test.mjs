import test from "node:test";
import assert from "node:assert/strict";
import { activeQueue, dispatchTurn, inReview, newQueue, observeQueue, pauseQueue, pendingNotes,
  queueReport, queueRequest, receipt, resumeQueue, retryQueue, steeringRequest, visibleQueueChat, withQueueNote } from "../src/lib/prompt-queue.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { canSteer, steer } from "../src/lib/queue-transport.ts";

const run = () => newQueue(["Reposition the umpire", "Update the scoreboard"],{team:false,awake:false},"table-replay");
const start = value => {
  const dispatched=dispatchTurn(value,100);
  return observeQueue(dispatched,[{role:"user",text:queueRequest(value)}]);
};
const answer = q => ({role:"assistant",phase:"final",text:receipt(q)+(inReview(q)
  ? " PASS\nChecks: npm test passed\nReview: OK"
  : " DONE\nResult: fixed\nChecks: passed\nTest: 1. Verify the replay.\nDecision: none")});
const finish = q => observeQueue(q,[answer(q)]);
const text = "These are for the table replay.";

test("Neon's tool-free note acknowledgement stays progress until the actual task receipt", () => {
  const noted = withQueueNote(start(run()), "Use mango-47 for both files.");
  const sending = { ...noted, steering: 0 };
  const echo = { role: "user", text: steeringRequest(noted) };
  const progress = { role: "assistant", phase: "final", text: "Note received.\n\nProgress: 40%" };
  const pending = observeQueue(sending, [echo, progress], 200, "agy");
  assert.equal(pending.sentNotes, 1);
  assert.equal(pending.estimate, 40);
  assert.equal(pending.results.length, 0);
  assert.equal(pending.retries, 0);
  assert.equal(receipt(pending), receipt(sending));
  const confirmed = observeQueue(pending, [answer(sending)], 300, "agy");
  assert.deepEqual(confirmed.results.map(r => r.status), ["done"]);
  assert.equal(confirmed.followUp, false);
  assert.match(queueRequest(confirmed), /mango-47/);
  assert.deepEqual(observeQueue(sending, [echo, progress, answer(sending)], 300, "agy"), confirmed);
});

test("an untagged Neon acknowledgement alone cannot finish a task or the final suite", () => {
  const task = start(run());
  const review = start(finish(start(finish(task))));
  for (const q of [task, review]) {
    const reply = { role: "assistant", phase: "final", text: "I will use the corrected value." };
    const waiting = observeQueue(q, [reply], 200, "agy");
    assert.equal(waiting.results.length, q.results.length);
    assert.equal(waiting.candidate, reply.text);
    assert.equal(waiting.ended, undefined);
    assert.equal(waiting.retryAt, undefined);
    assert.equal(observeQueue(waiting, [{role:"complete", text:""}], 300, "agy").mode, "report");
  }
});

test("a clarification updates the current task before advancing and carries into the remaining work",()=>{
  const first=start(run());
  const note=withQueueNote(first,"btw: "+text);
  assert.ok(pendingNotes(note));
  const pending=finish(note);
  assert.equal(pending.results.length,0);
  assert.equal(pending.followUp,true);
  assert.ok(activeQueue(pending));
  assert.equal(pending.sessionId,"table-replay");
  assert.notEqual(receipt(first),receipt(pending));
  assert.match(queueRequest(pending),/only the adjustments/);
  assert.ok(queueRequest(pending).includes(text));
  assert.ok(!queueRequest(pending).includes("Update the scoreboard"));
  const followup=start(pending);
  assert.equal(observeQueue(followup,[answer(first)]),followup);
  const second=finish(followup);
  assert.equal(second.results.length,1);
  assert.ok(queueRequest(second).includes("Update the scoreboard"));
  assert.ok(queueRequest(second).includes(text));
  const review=finish(start(second));
  assert.ok(queueRequest(review).includes(text));
  assert.ok(queueReport(finish(start(review))).includes("Prompt 1 — "+text));
});

test("notes before dispatch, on retries and in the final review stay in the same list",()=>{
  const initial=withQueueNote(run(),text);
  assert.equal(finish(start(initial)).results.length,1);
  const report=retryQueue(start(run()),"missing",200,true);
  const clarified=withQueueNote(report,"/btw "+text);
  assert.equal(clarified.mode,"implement");
  assert.ok(queueRequest(clarified).includes(text));
  const review=start(finish(start(finish(start(run())))));
  const late=finish(withQueueNote(review,"Also verify slow motion."));
  assert.ok(inReview(late));
  assert.ok(!late.ended);
  assert.match(queueRequest(late),/slow motion/);
  assert.equal(finish(start(late)).suite.status,"pass");
  assert.throws(()=>withQueueNote(finish(start(late)),text),/no longer/);
  assert.throws(()=>withQueueNote(run(),"/btw"),/clarification/);
  assert.throws(()=>withQueueNote(run(),"bad\x1b[201~"),/control/);
});

test("only an exact live note echo is accepted and unrelated user turns still pause",()=>{
  const noted=withQueueNote(start(run()),text);
  const wire=steeringRequest(noted);
  const sending={...noted,steering:0};
  assert.equal(steeringRequest(sending),undefined);
  assert.equal(observeQueue(sending,[{role:"user",text:wire+" extra"}]).sentNotes,0);
  const echo={role:"user",text:wire};
  const ack=observeQueue(sending,[echo]);
  assert.equal(ack.sentNotes,1);
  assert.equal(ack.steering,undefined);
  assert.equal(finish(ack).results.length,1);
  assert.deepEqual(visibleQueueChat([echo,answer(ack)],ack.id),[]);
  assert.equal(finish(sending).results.length,0);
  assert.ok(observeQueue(ack,[{role:"user",text:"different message"}]).paused);
  const second=withQueueNote(sending,"Also the slow motion replay.");
  assert.equal(observeQueue(second,[echo]).sentNotes,1);
  assert.ok(pendingNotes(observeQueue(second,[echo])));
});

test("checkpoints retain notes without splitting paragraphs into tasks",()=>{
  const store=new Map();
  const storage={get length(){return store.size},key:i=>[...store.keys()][i],getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)};
  const note=withQueueNote(start(run()),"A\n\n---\nB");
  saveQueue("s","p",pauseQueue(note,"paused"),storage);
  const restored=resumeQueue(checkpoints("s",storage)[0].run,"table-replay");
  assert.equal(restored.prompts.length,2);
  assert.ok(queueRequest(restored).includes("A\n\n---\nB"));
  saveQueue("s","p",{...note,notes:[{text:"\x1b",item:0}]},storage);
  assert.deepEqual(checkpoints("s",storage),[]);
});

test("live steering rechecks the busy editor and refuses approvals and unknown shortcuts",async()=>{
  const frame=(...lines)=>({bottom:true,lines});
  const codex=value=>frame("Working (esc to interrupt)","› "+value,"tab to queue message");
  const combined=(...lines)=>frame(...lines,"────────","esc to interrupt · tab to queue message");
  const agy=(value,shortcut)=>frame("────────","> "+value,"────────","esc to cancel · "+shortcut+" · auto · Gemini");
  const message=steeringRequest(withQueueNote(start(run()),text));
  const io=(...frames)=>{
    const writes=[];
    return { writes,current:()=>true,delay:async()=>{},read:async()=>frames.length>1?frames.shift():frames[0],
      write:async key=>{writes.push(key);return true} };
  };
  const draft="[Pasted text #1 +2 lines]";
  for (const [cli,before,after,key] of [
    ["codex",codex(""),codex(draft),"\r"],
    ["codex",combined("› "),combined("› "+draft),"\r"],
    ["agy",agy("","alt+m send now"),agy(draft,"alt+m send now"),"\x1bm"],
    ["agy",agy("","alt+m to queue"),agy(draft,"alt+m to queue"),"\r"],
  ]) {
    const driver=io(before,after);
    assert.equal(await steer(cli,message,driver),"sent");
    assert.deepEqual(driver.writes,["\x1b[200~"+message+"\x1b[201~",key]);
  }
  assert.ok(!canSteer("agy",agy("","")));
  for (const [mode,key] of [["queue","\x1bm"],["send-immediately","\r"]]) {
    const driver=io(agy("",""),agy(draft,""));
    assert.equal(await steer("agy",message,driver,mode),"sent");
    assert.equal(driver.writes[1],key);
  }
  const changed=io(agy("",""),agy(draft,"alt+m to queue"));
  assert.equal(await steer("agy",message,changed,"queue"),"review");
  assert.equal(changed.writes.length,1);
  assert.ok(!canSteer("codex",codex("unsent")));
  assert.ok(!canSteer("codex",combined("› ","my draft")));
  assert.ok(!canSteer("codex",combined("› my draft")));
  const edited=io(combined("› "),combined("› "+draft,"my draft"));
  assert.equal(await steer("codex",message,edited),"review");
  assert.equal(edited.writes.length,1);
  assert.ok(!canSteer("claude",frame("❯ ","esc to interrupt")));
  const approval=io(codex(""),frame("Allow this command? [y/N]"));
  assert.equal(await steer("codex",message,approval),"review");
  assert.equal(approval.writes.length,1);
});
