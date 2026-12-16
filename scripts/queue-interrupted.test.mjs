import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgeQueue, activeQueue, dispatchTurn, inReview, missingQueueReply, newQueue,
  observeQueue, pauseQueue, queueItem, queueProgress, queueReport, queueRequest, receipt,
  requestPause, resumeQueue, savedPause, turnImages, withQueueNote } from "../src/lib/prompt-queue.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { trackPromptRun } from "../src/lib/prompt-activity.ts";

const initial = (...prompts) => newQueue(prompts, {team:false, awake:true}, "session", 1);
const start = run => acknowledgeQueue(dispatchTurn(run,run.itemStarted+10));
const reply = (run,status,body) => ({role:"assistant",phase:"final",text:receipt(run)+" "+status+"\n"+body});
const finish = (run,status,body) => observeQueue(start(run),[reply(run,status,body)],run.itemStarted+100,"codex");
const done = (run,label="Updated") => finish(run,"DONE","Result: "+label+"\nChecks: 1 passed\nTest: 1. Check\nDecision: none");
const interrupted = (run,body) => finish(missingQueueReply(start(run),run.itemStarted+90_000),"BLOCKED",body);
const third = "Result: The density toggle is missing because the implementation was interrupted during inspection.\nChecks: Inspected the menu. No changes or tests yet.";
const fifth = "Result: Page titles were updated but verification is unfinished.\nChecks: Implementation was interrupted before testing.";
const store = () => {
  const rows = new Map();
  return { get length() { return rows.size; }, key: i => [...rows.keys()][i], getItem: k => rows.get(k), setItem:(k,v) => rows.set(k,v) };
};

test("the seven-task run completes independent work before resuming just tasks 3 and 5", () => {
  let run = initial("Search","Avatars","Density toggle","Tabs","Page titles","Labels","Settings");
  const receipts = new Set();
  const order = [];
  for (let i=0;i<7;i++) {
    order.push(queueItem(run));
    receipts.add(receipt(run));
    run = i === 2 ? interrupted(run,third) : i === 4 ? interrupted(run,fifth) : done(run);
    if (i===2) {
      assert.deepEqual(queueProgress(run),{done:2,blocked:0,updates:new Set([2])});
      assert.match(queueReport(run),/RETRY PENDING/);
      assert.doesNotMatch(queueRequest(run),/density toggle/i);
    }
  }
  assert.deepEqual(queueProgress(run),{done:5,blocked:0,updates:new Set([2,4])});
  const deliveries = run.deliveries;
  for (const [item,feature] of [[2,"Density toggle"],[4,"Page titles"]]) {
    order.push(queueItem(run));
    receipts.add(receipt(run));
    assert.equal(run.revisit,item);
    assert.equal(run.mode,"recover");
    const request = queueRequest(run);
    assert.match(request,/Resume this interrupted task only/);
    assert.ok(request.includes(feature));
    assert.doesNotMatch(request,/This is a clarification|Avatar|Settings/);
    const next = done(run,feature+" fixed");
    assert.equal(next.results[item].duration,200);
    assert.equal(next.results[item].recovery,"attempted");
    assert.equal(next.results.length,7);
    assert.equal(next.deliveries,deliveries);
    trackPromptRun({record:()=>assert.fail("duplicate Sent entry")},{},run,next);
    run = next;
  }
  assert.deepEqual(order,[0,1,2,3,4,5,6,2,4]);
  assert.ok(inReview(run));
  assert.deepEqual(queueProgress(run),{done:7,blocked:0,updates:new Set()});
  assert.match(queueRequest(run),/Density toggle fixed/);
  assert.match(queueRequest(run),/Page titles fixed/);
  assert.doesNotMatch(queueRequest(run),/interrupted during inspection/);
  assert.equal(receipts.add(receipt(run)).size,10);
  const complete = finish(run,"PASS","Checks: 353 tests passed\nReview: Verified");
  assert.ok(complete.ended);
  assert.match(queueReport(complete), /7\/7 done · 0 blocked/);
});

test("one revisit survives report retries and checkpoint reload without a second automatic attempt", () => {
  const db = store();
  const retry = interrupted(initial("Page titles"), fifth);
  saveQueue("s","p",pauseQueue(retry,"Paused"),db);
  const restored = resumeQueue(checkpoints("s",db)[0].run,"session",100);
  assert.equal(restored.revisit,0);
  const again = interrupted(restored,fifth);
  assert.ok(inReview(again));
  assert.equal(again.results[0].recovery,"attempted");
  assert.equal(queueProgress(again).blocked,1);
  const late = observeQueue(dispatchTurn(again,500),[reply(retry,"BLOCKED",fifth)]);
  assert.equal(late.retries,0);
  assert.equal(late.received,false);
  const complete = finish(again,"PASS","Checks: 4 tests passed\nReview: Item remains blocked");
  assert.equal(complete.results[0].status,"blocked");
  assert.match(queueReport(complete),/0\/1 done · 1 blocked/);
  saveQueue("s","p",complete,db);
  assert.ok(checkpoints("s",db)[0].run.ended);
});

test("a real blocker, a completed task or a quoted interruption never requests additional work", () => {
  for (const body of [
    "Result: Requires approval.\nChecks: Work interrupted before a command.",
    "Result: Work interrupted.\nChecks: Missing credentials for the service.",
    "Result: Needs an API key.\nChecks: Interrupted by report request.",
    "Result: External service offline.\nChecks: Work interrupted.",
    "Result: Permission denied.\nChecks: Interrupted by report request.",
    "Result: Task interrupted by the user.\nChecks: Not run.",
    "Result: Missing image.\nChecks: Not run.",
    "Result: Needs additional data.\nChecks: None.\nEvidence: Implementation was interrupted.",
    "Result: Task was not interrupted.\nChecks: Two tests failed.",
  ]) {
    const run = interrupted(initial("One"),body);
    assert.ok(inReview(run),body);
    assert.equal(queueProgress(run).blocked,1);
  }
  const ready = done(initial("One"),"Fixed interrupted work");
  assert.ok(inReview(ready));
  assert.equal(queueProgress(ready).done,1);
});

test("recovery keeps scoped notes, attachments and pause handoffs, and a requested update takes priority", () => {
  const image = "a".repeat(64);
  const first = withQueueNote({...initial("Switch","Club","Admin"),imageIds:[[image],[],[]]},"Desktop first",0);
  const interruptedFirst = interrupted(first,third);
  const last = withQueueNote(done(interruptedFirst),"Change the club label",1);
  const update = done(last);
  assert.equal(queueItem(update),1);
  assert.match(queueRequest(update),/Change the club label/);
  const retry = done(update);
  assert.equal(queueItem(retry),0);
  assert.deepEqual(turnImages(retry),[image]);
  const stopping = requestPause(start(retry));
  const handoff = "Handoff: UI is ready to test.\nRestart: none\n" + receipt(stopping) + " STOPPED";
  const paused = savedPause(observeQueue(stopping,[reply(stopping,"PAUSED",handoff)],600));
  const next = resumeQueue(paused,"session",700);
  const request = queueRequest(next,["/tmp/a.png"]);
  assert.match(request,/Desktop first/);
  assert.match(request,/UI is ready to test/);
  assert.doesNotMatch(request,/Change the club label/);
  assert.ok(inReview(done(next)));
  const earlyUpdate = done(withQueueNote(interruptedFirst,"Keep the switch visible",0));
  assert.equal(queueItem(earlyUpdate),0);
  assert.match(queueRequest(earlyUpdate,["/tmp/a.png"]),/Keep the switch visible/);
  assert.equal(queueItem(done(earlyUpdate)),2);
  assert.ok(inReview(done(done(earlyUpdate))));
});

test("only an interrupted, report-only verification can retry the suite, once", () => {
  const review = done(initial("Switch"));
  const details = "Checks: Interrupted by report request.\nReview: Verification was interrupted during testing.";
  const rerun = interrupted(review,details);
  assert.ok(activeQueue(rerun) && inReview(rerun));
  assert.ok(rerun.suiteRetried);
  assert.match(queueRequest(rerun),/complete test suite for all affected files/);
  assert.equal(interrupted(rerun,details).suite.status,"blocked");
  assert.equal(finish(review,"BLOCKED",details).suite.status,"blocked");
  const report = missingQueueReply(start(review),9_000);
  const failures = "Checks: 351/353 tests passed. Two tests failed.\nReview: Verification was interrupted.";
  assert.equal(finish(report,"FAIL",failures).suite.status,"fail");
  assert.equal(finish(report,"BLOCKED",failures).suite.status,"blocked");
});

test("checkpoints reject invalid recovery state and leave old finished runs alone", () => {
  const run = interrupted(initial("Switch"),third);
  const db = store();
  for (const change of [{recovery:"invalid"},{status:"done"},{body:"Result: Permission denied.\nChecks: Not run."}]) {
    saveQueue("s","p",{...run,results:[{...run.results[0],...change}]},db);
    assert.deepEqual(checkpoints("s",db),[]);
  }
  saveQueue("s","p",{...run,suiteRetried:true},db);
  assert.deepEqual(checkpoints("s",db),[]);
  const legacy = {...run,results:[{...run.results[0],recovery:undefined}],revisit:undefined,ended:600,
    suite:{status:"fail",body:"Checks: Two tests failed.\nReview: Unresolved."}};
  saveQueue("s","p",legacy,db);
  assert.equal(checkpoints("s",db)[0].run.ended,600);
});
