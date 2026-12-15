import test from "node:test";
import assert from "node:assert/strict";
import { activeQueue, dispatchTurn, missingQueueReply, newQueue, observeQueue, pauseQueue, queueReport,
  queueRequest, receipt, requiresConversationChoice, resumeQueue, retryQueue, visibleQueueChat } from "../src/lib/prompt-queue.ts";
import { passIssue, verifiedSuite } from "../src/lib/queue-evidence.ts";
import { describeTask, describeSuite } from "../src/lib/queue-report.ts";
import { blockerAlert, chooseRoutine, queueAlert, recommendedChoice } from "../src/lib/queue-events.ts";
import { checkpoints, forgetQueue, publishQueue, runningPane, saveQueue, watchQueues } from "../src/lib/queue-checkpoints.ts";

const initial = () => newQueue(["Choose a layout"], { team: false, awake: true }, "session-a", 100);
const response = (run, status, body, cli="codex") => observeQueue(dispatchTurn(run, 200),
  [{role:"assistant",phase:"final",text:receipt(run)+" "+status+"\n"+body}],300,cli);
const taskBody = "Result: Added the layout.\nChecks: npm test passed\nTest: 1. Check the layout.\nDecision: none";
const review = () => response(initial(), "DONE", taskBody);
const suite = checks => "Checks: "+checks+"\nReview: Results recorded.";
const store = () => {
  const values = new Map();
  return { get length() { return values.size; }, key: i => [...values.keys()][i],
    setItem:(k,v)=>values.set(k,v),getItem:k=>values.get(k),removeItem:k=>values.delete(k) };
};

test("a conflicting PASS gets exactly one correction and an unresolved result finishes Needs review",()=>{
  for (const cli of ["codex","claude","agy"]) {
    for (const claim of ["2 tests failed","1/3 tests passed, 2 tests failed","No checks were executed",
      "0 tests passed","Tests were not run","Tests unavailable","0/0 tests passed","No tests were run",
      "3/4 tests passed","7 tests passed, 1 failed","All tests passed","npm test failed","Skipped due to missing files"]) {
      const q=review();
      const correcting=response(q,"PASS",suite(claim),cli);
      assert.equal(correcting.mode,"report",claim);
      assert.ok(correcting.correction,claim);
      assert.equal(correcting.ended,undefined);
      assert.match(queueRequest(correcting),/Correct the verification report once/);
      assert.match(queueRequest(correcting),/Do not edit files/);
      assert.notEqual(receipt(q),receipt(correcting));
      const final=response(correcting,"PASS",suite(claim),cli);
      assert.ok(final.ended,claim);
      assert.ok(!final.paused && !activeQueue(final));
      assert.equal(final.suite.status,"blocked");
      assert.match(queueReport(final),/Needs review/);
      assert.ok(final.unverified.includes(claim));
      assert.equal(final.results.length,1);
    }
  }
});

test("real checks can pass after correction without replaying the task",()=>{
  for(const checks of ["325/325 tests passed, 0 failures", "8 tests passed, 0 failed", "npm test A passed",
    "7 tests passed, 0 tests failed", "Earlier tests failed initially. 12/12 tests passed after the fix.",
    "grep -qx blue test.txt exited 0", "1,234 tests passed"]) assert.equal(passIssue(suite(checks)),undefined,checks);
  assert.equal(passIssue(suite("7 tests passed")+"\nCaveat: 15 pre-existing unrelated errors in another package."),undefined);
  assert.ok(passIssue(suite("12 tests passed")+"\nEvidence: npm test exited 1"));
  assert.ok(passIssue(suite("12 tests passed")+"\nReview: 1 failure remains."));
  const correcting=response(review(),"PASS",suite("No tests ran."));
  const fixed=response(correcting,"PASS",suite("3/3 tests passed"));
  assert.equal(fixed.suite.status,"pass");
  assert.ok(!fixed.correction && !fixed.unverified);
  assert.equal(response(correcting,"FAIL",suite("1 failed")).suite.status,"fail");
  assert.equal(response(correcting,"BLOCKED",suite("Unavailable")).suite.status,"blocked");
  assert.ok(response(correcting,"PASS","Checks: 5 tests passed").suite.issue);
  assert.equal(retryQueue({...dispatchTurn(correcting,500),received:true},"Missing reply",700,true).suite.status,"blocked");
  assert.equal(verifiedSuite({status:"fail",body:suite("10 tests passed")}).status,"fail");
});

test("zero failures, previously fixed failures and test instructions cannot be mistaken for an unresolved failure",()=>{
  for (const checks of ["12 tests passed, 0 tests skipped", "0/21 tests failed, 21 tests passed",
    "Tests failed at first but passed on rerun. npm test passed.", "7 tests passed, no tests failed",
    "Ran 10 tests. All passed.", "npm test -- project.spec.ts: PASS"]) {
    assert.equal(passIssue(suite(checks)),undefined,checks);
  }
  assert.equal(passIssue(suite("7 tests passed")+"\nTest: Trigger 2 failures\nDecision: What if 1 failed?"),undefined);
  for (const checks of ["7 passed, 1 error", "11 tests passed, but one failed","npm run build passed, tests skipped",
    "2 tests passed; exited with code 1","npm test passed; unable to run affected tests",
    "npm test passed; 1 FAIL","Tests were skipped, 4 other checks passed","npm test passed; typecheck failed",
    "npm run build passed","npm test, 0 passed","12/12 tests failed","7 tests passed\nEvidence: FAIL src/App.spec.ts",
    "npm test did not pass", "4 tests passed\nEvidence: pytest failed", "npm test returned 1, 7 checks passed",
    "npm test passed\nCaveat: One test is still failing."]) assert.ok(passIssue(suite(checks)),checks);
});

test("an acknowledged turn with no reply eventually blocks only its item; an unresolved correction is terminal",()=>{
  let q=newQueue(["A","B"],{team:false,awake:true},"session-a",100);
  const idle=run=>missingQueueReply({...dispatchTurn(run,300),received:true},500);
  const unconfirmed=dispatchTurn(q,200);
  assert.equal(missingQueueReply(unconfirmed,400),unconfirmed);
  for(let n=0;n<2;n++){
    q=idle(q);
    assert.equal(q.mode,"report");
    assert.equal(q.results.length,0);
  }
  q=idle(q);
  assert.ok(activeQueue(q));
  assert.equal(q.results[0].status,"blocked");
  assert.match(queueRequest(q),/Task 2 of 2/);
  const correcting=response(review(),"PASS",suite("No tests ran."));
  assert.ok(idle(correcting).suite.issue);
  const second=response(correcting,"PASS",suite("3 tests failed"));
  assert.match(second.unverified,/No tests ran/);
  assert.match(second.unverified,/3 tests failed/);
});

test("correction survives reload and old conflicting PASS reports are downgraded locally",()=>{
  const storage=store();
  const correcting=response(review(),"PASS",suite("No tests ran."));
  saveQueue("s","p",correcting,storage);
  const resumed=resumeQueue(checkpoints("s",storage)[0].run,"session-a");
  assert.ok(resumed.correction);
  assert.equal(response(resumed,"PASS",suite("2 tests failed")).suite.status,"blocked");
  const old={...review(),ended:900,suite:{status:"pass",body:suite("0 tests passed")}};
  saveQueue("legacy","p",old,storage);
  const saved=checkpoints("legacy",storage)[0].run;
  assert.equal(saved.suite.status,"blocked");
  assert.match(queueReport(saved),/Needs review/);
  assert.equal(old.suite.status,"pass");
});

test("a checkpoint is live only while owned and cannot be overwritten or deleted by another pane",()=>{
  const q=initial();
  const storage=store();
  const changes=[];
  const unsubscribe=watchQueues(id=>changes.push(id));
  try {
    saveQueue("workspace","left",q,storage);
    publishQueue("left",q);
    assert.equal(runningPane(q.id),"left");
    const [saved]=checkpoints("workspace",storage);
    assert.equal(saved.runningIn,"left");
    assert.ok(!saved.run.paused);
    assert.throws(()=>saveQueue("workspace","right",q,storage),/another pane/);
    forgetQueue("workspace",q.id,storage);
    assert.equal(storage.length,1);
    publishQueue("left");
    const [orphan]=checkpoints("workspace",storage);
    assert.ok(orphan.run.paused);
    assert.equal(orphan.runningIn,undefined);
    forgetQueue("workspace",q.id,storage);
    assert.equal(storage.length,0);
    assert.deepEqual(changes,[q.id,q.id,q.id]);
  } finally { unsubscribe(); publishQueue("left"); }
});

test("the old pane after a handoff shows concise outcomes without progress or contradictory PASS claims",()=>{
  const q=initial(), final=review();
  const after={role:"user",text:"A new question"};
  const rows=visibleQueueChat([
    {role:"user",text:queueRequest(q)},
    {role:"assistant",phase:"progress",text:"Progress: 37%"},
    {role:"assistant",phase:"final",text:receipt(q)+" DONE\n"+taskBody},
    {role:"user",text:queueRequest(final)},
    {role:"assistant",phase:"final",text:receipt(final)+" PASS\n"+suite("2 tests failed")},
    after
  ]);
  assert.equal(rows[1].text,"Added the layout.");
  assert.match(rows[3].text,/Needs review/);
  assert.doesNotMatch(JSON.stringify(rows),/MQ-|Progress:|npm test|PASS|DONE/);
  assert.equal(rows.at(-1),after);
});

test("cross-conversation resume needs consent even between turns, same conversation does not",()=>{
  const q=pauseQueue(review(),"Paused between turns");
  assert.equal(requiresConversationChoice(q,"session-a"),false);
  assert.ok(activeQueue(resumeQueue(q,"session-a")));
  for (const target of [undefined,"session-b"]) {
    assert.equal(requiresConversationChoice(q,target),true);
    assert.throws(()=>resumeQueue(q,target),/Confirm/);
    const accepted=resumeQueue(q,target,1000,true);
    assert.equal(accepted.sessionId,target);
    assert.equal(accepted.mode,"recover");
    assert.equal(accepted.results.length,1);
  }
  assert.throws(()=>resumeQueue({...q,sessionId:undefined},undefined),/Confirm/);
});

test("a plain-text routine question resumes the same task without approving anything or retrying indefinitely",()=>{
  const ask=(q,text)=>observeQueue(dispatchTurn(q,200),[
    {role:"user",text:queueRequest(q)},{role:"assistant",phase:"final",text}
  ],500,"codex");
  const suggestion="Which layout would you prefer? I recommend the compact option.";
  let q=initial();
  for(let n=0;n<2;n++){
    q=ask(q,suggestion);
    assert.equal(q.mode,"recover");
    assert.equal(q.results.length,0);
    assert.ok(queueRequest(q).includes(q.prompts[0]));
    assert.ok(!queueRequest(q).includes(suggestion));
  }
  assert.equal(ask(q,suggestion).results[0].status,"blocked");
  assert.equal(ask(initial(),"Should I delete the old layout?").mode,"report");
  assert.equal(ask(initial(),"Which layout should I deploy?").mode,"report");
});

const frame=(selected=1, question="Which layout works best?", names=["Inline","Docked (Recommended)"])=>({
  bottom:true, lines:["Question 1 of 3: "+question,...names.map((s,i)=>(i===selected?"› ":"")+(i+1)+". "+s),
    "↑↓ to navigate · Enter to select · Esc to skip"],
});

test("a stable ordinary choice records the agent pick and alternatives for later",async()=>{
  const writes=[];
  const screens=[frame(0),frame(1)];
  const choice=await chooseRoutine("codex",frame(0),0,{current:()=>true,read:async()=>screens.shift(),
    delay:async()=>{},write:async key=>{writes.push(key);return true}});
  assert.deepEqual(writes,["\x1b[B","\r"]);
  assert.deepEqual(choice,{item:0,question:"Which layout works best?",selected:"Docked",alternatives:["Inline"]});
  const run=response({...initial(),choices:[choice]},"DONE",taskBody);
  assert.match(queueReport(run),/Docked/);
  assert.match(queueReport(run),/Inline/);
  assert.match(queueRequest(initial()),/Do not pause to ask/);
  const partial=taskBody.replace("Decision: none","Decision: "+choice.question+"\nSelected: Docked\nReason: Less clutter.");
  const complete=response({...initial(),choices:[choice]},"DONE",partial);
  const decisions=describeTask(complete.results[0]).decisions;
  assert.equal(decisions.length,1);
  assert.equal(decisions[0].reason,"Less clutter.");
  assert.deepEqual(decisions[0].alternatives,["Inline"]);
  const correcting=response({...review(),choices:[{...choice,item:1}]},"PASS",suite("1 failed"));
  const unresolved=response(correcting,"PASS",suite("No tests ran."));
  assert.deepEqual(describeSuite(unresolved.suite).decisions[0].alternatives,["Inline"]);
});

test("never answer permissions, sensitive options, ambiguous questions, stale frames or another PTY",async()=>{
  const bad=[
    frame(0,"Which layout should we deploy?"),frame(0,"Which permissions are needed?"),
    frame(0,"Which layout?",["Upload files (Recommended)","Later"]),
    frame(0,"Which layout?",["A (Recommended)","B (Recommended)"]),
    frame(0,"Which layout?",["Truncated… (Recommended)","B"]),
    frame(0,"Which layout?",["A (Recommended]","B"]),
    frame(0,"Which layout?",["A","B"]),frame(0,"Which payment method?"),
    {...frame(),bottom:false},{bottom:true,lines:["Allow this command? [y/N]"]},
    {bottom:true,lines:["Run this command?","> 1. Yes, run command","2. No","esc to cancel"]},
  ];
  for (const f of bad) assert.equal(recommendedChoice("agy",f,0),undefined);
  const writes=[];
  const io={current:()=>true,read:async()=>bad[0],delay:async()=>{},write:async k=>{writes.push(k);return true}};
  await chooseRoutine("codex",frame(),0,io);
  await chooseRoutine("codex",frame(),0,{...io,current:()=>false});
  assert.deepEqual(writes,[]);
  const screens=[frame(0),bad[1]];
  await chooseRoutine("codex",frame(0),0,{...io,read:async()=>screens.shift()});
  assert.deepEqual(writes,["\x1b[B"]);
});

test("completion alerts are private, deduplicated and omit routine transitions",()=>{
  const q=review(), correction=response(q,"PASS",suite("2 tests failed"));
  assert.equal(queueAlert(q,correction),undefined);
  const done=response(correction,"PASS",suite("7 tests passed"));
  assert.match(queueAlert(correction,done).body,/complete · 1\/1 done/);
  assert.equal(queueAlert(done,done),undefined);
  const unresolved=response(correction,"PASS",suite("2 tests failed"));
  assert.match(queueAlert(correction,unresolved).body,/needs review/);
  const pause=pauseQueue(q,"Sensitive prompt text");
  const alert=queueAlert(q,pause);
  assert.equal(alert.kind,"permission");
  assert.doesNotMatch(alert.body,/Sensitive|layout/);
  assert.equal(queueAlert(pause,pause),undefined);
  const wait=blockerAlert();
  assert.equal(wait(true,0),undefined);
  assert.equal(wait(true,14000),undefined);
  assert.equal(wait(true,16000).kind,"permission");
  assert.equal(wait(true,90000),undefined);
  wait(false,100000);
  assert.equal(wait(true,120000),undefined);
  assert.ok(wait(true,136000));
});
