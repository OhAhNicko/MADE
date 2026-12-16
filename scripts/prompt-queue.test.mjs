import test from "node:test";
import assert from "node:assert/strict";
import { activeQueue, inReview, newQueue, observeQueue, pauseQueue, queueReport, queueRequest,
  receipt, resumeQueue, retryQueue, visibleQueueChat } from "../src/lib/prompt-queue.ts";
import { checkpoints, forgetQueue, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { MAX_LIST_BYTES, splitPrompts } from "../src/lib/prompt-list.ts";

const run = (team = false) => newQueue(["# One\nFix search", "Two independent edits"], {team, awake: true}, "session-a", 100);
const dispatched = q => ({ ...q, sent: 200 });
const user = q => ({role:"user", text:queueRequest(q)});
const answer = (q, status = "DONE", body = "Result: fixed A\nChecks: npm test A passed\nTest: 1. Open A and expect B\nDecision: X over Y") =>
  ({role:"assistant",phase:"final",text:receipt(q)+" "+status+"\n"+body});
const advance = (q, status) => observeQueue(dispatched(q),[user(q),answer(q,status)],500);
const review = () => advance(advance(run()));

test("the user's prompt is the first content and unrelated reports never crowd out the next request", () => {
  const q = run();
  const wire = queueRequest(q);
  assert.ok(wire.startsWith(receipt(q) + " · Task 1 of 2\n" + q.prompts[0] + "\n"));
  assert.ok(wire.length - q.prompts[0].length <= 520);
  assert.equal(wire.split(q.prompts[0]).length, 2);
  assert.match(wire, /running app at desktop and mobile widths/);
  assert.ok(wire.split("\n").at(-1).includes(receipt(q)));
  const blocked = advance(q,"BLOCKED");
  assert.doesNotMatch(queueRequest(blocked),/fixed A|Fix search|expect B/);
  const missing = retryQueue(dispatched(q), "Missing report", 300, true);
  const followup = queueRequest(missing);
  assert.ok(followup.length < 280);
  assert.doesNotMatch(followup,/Fix search|running app|Delegate independent/);
  assert.ok(followup.split("\n").at(-1).includes(receipt(missing)));
});

test("one task at a time, optional delegation, a separate review and scoped tests", () => {
  const q = run();
  assert.ok(queueRequest(q).includes(q.prompts[0]));
  assert.ok(!queueRequest(q).includes(q.prompts[1]));
  assert.match(queueRequest(q),/single agent/);
  assert.match(queueRequest(run(true)),/Delegate independent/);
  const next = advance(q,"BLOCKED");
  assert.match(queueRequest(next),/blocked/);
  assert.ok(queueRequest(next).includes(q.prompts[1]));
  const ready = advance(next);
  assert.ok(inReview(ready));
  assert.equal(ready.ended,undefined);
  assert.match(queueRequest(ready),/complete test suite for all affected files and features only/);
  const final = observeQueue(dispatched(ready), [answer(ready,"PASS","Checks: npm test A B passed\nReview: fixed")],800);
  assert.equal(final.suite.status,"pass");
  assert.equal(final.ended,800);
  assert.ok(!activeQueue(final));
  assert.equal(observeQueue(final,[answer(final)]),final);
  const md = queueReport(final);
  for (const word of ["1 blocked","**BLOCKED**","**DONE**","expect B","**Decision**","X over Y","npm test A B passed"]) assert.ok(md.includes(word),word);
});

test("old sessions, tool output, progress and an echoed assignment cannot finish a prompt", () => {
  const q = dispatched(run());
  const old = run();
  assert.equal(observeQueue(q,[answer(old),{role:"command",text:answer(q).text},
    {role:"agent",text:answer(q).text},{role:"assistant",phase:"final",text:"old tests passed"}]),q);
  const working = observeQueue(q,[user(q),{role:"assistant",phase:"progress",text:"Progress: 42%"}]);
  assert.equal(working.received,true);
  assert.equal(working.estimate,42);
  assert.equal(working.results.length,0);
  assert.equal(observeQueue(working,[{role:"complete",text:""}]).results.length,0);
  const noPhase = observeQueue(working,[{...answer(q),phase:undefined}]);
  assert.equal(noPhase.results.length,0);
  const first = observeQueue(noPhase,[{role:"complete",text:""}]);
  assert.equal(first.results.length,1);
  assert.equal(observeQueue(first,[answer(q)]),first);
  assert.equal(observeQueue(dispatched(first),[answer(q)]).results.length,1);
});

test("a missing or malformed result requests a report only, then blocks that item and continues", () => {
  let q=run();
  for(let n=0;n<2;n++) {
    q=observeQueue(dispatched(q),[user(q),{role:"assistant",phase:"final",text:"Ran 2 tests. Auto is now the default agent mode."}]);
    assert.equal(q.results.length,0);
    assert.equal(q.mode,"report");
    assert.ok(!queueRequest(q).includes(q.prompts[0]));
    assert.match(queueRequest(q),/Do not repeat work/);
  }
  assert.equal(q.retries,2);
  q=observeQueue(dispatched(q),[user(q),{role:"complete",text:""}]);
  assert.equal(q.results[0].status,"blocked");
  assert.match(q.results[0].unverified,/Ran 2 tests/);
  assert.ok(queueRequest(q).includes(q.prompts[1]));
  const pending = run();
  assert.equal(observeQueue(dispatched(pending),[answer(pending,"DONE","Result: changed\nChecks: ok")]).mode,"report");
  assert.equal(observeQueue(dispatched(pending),[user(pending),user(run())]).paused?.startsWith("Another prompt"),true);
});

test("the final review needs its own receipt, explicit suite status, checks and review", () => {
  const q=review();
  for (const reply of [answer(q),answer(q,"PASS","Review: everything fine"),answer(q,"PASS","Checks: npm test passed"),
    answer(q,"PASS","Checks: not run, no time\nReview: fine")]) {
    const next=observeQueue(dispatched(q),[reply]);
    assert.equal(next.ended,undefined);
    assert.equal(next.mode,"report");
  }
  const failure=observeQueue(dispatched(q),[answer(q,"FAIL","Checks: npm test failed\nReview: flaky integration")]);
  assert.equal(failure.suite.status,"fail");
  const missing = observeQueue(dispatched({...q, retries:2}),[user(q),{role:"complete",text:""}]);
  assert.ok(!missing.paused);
  assert.ok(missing.ended);
  assert.equal(missing.suite.status,"blocked");
  assert.match(queueReport(missing),/Needs review/);
  assert.match(queueReport(failure),/\*\*FAIL\*\*/);
});

test("a completed item stays complete on retry and recovery never replays automatically", () => {
  const a=advance(run());
  const sent=dispatched(a);
  const paused=pauseQueue(sent,"Paused");
  assert.ok(!activeQueue(paused));
  assert.throws(()=>resumeQueue(paused,"new"),/destination conversation/);
  const resumed=resumeQueue(paused,"new",Date.now(),true);
  assert.equal(resumed.results.length,1);
  assert.match(queueRequest(resumed),/existing work first/);
  assert.notEqual(receipt(resumed),receipt(sent));
  assert.equal(observeQueue(dispatched(resumed),[answer(sent)]).results.length,1);
  const next=retryQueue(resumed,"Network",500);
  assert.equal(next.retryAt,500);
  assert.equal(next.results.length,1);
  assert.equal(advance(next).retries,0);
});

test("persistent checkpoints are scoped, validated, recoverable and deletable", () => {
  const store = new Map();
  const storage = { get length(){return store.size}, key:n=>[...store.keys()][n],
    getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k) };
  const q = advance(run(true));
  saveQueue("a","pane-1",q,storage);
  const [key]=store.keys();
  store.set(key+"bad","bad");
  assert.deepEqual(checkpoints("b",storage),[]);
  const [{run:saved}] = checkpoints("a",storage);
  assert.equal(saved.results.length,1);
  assert.ok(saved.paused);
  assert.ok(saved.team && saved.awake);
  saveQueue("a","pane-1",{...q,prompts:["bad\x1b[201~"]},storage);
  assert.deepEqual(checkpoints("a",storage),[]);
  forgetQueue("a",q.id,storage);
  assert.equal(store.has(key),false);
  assert.throws(()=>saveQueue("a","pane",q,{setItem(){throw Error("quota")}}),/quota/);

  // Blank-line dividers only take two bytes, including in full-size lists.
  const input = "a".repeat(MAX_LIST_BYTES - 3) + "\n\nb";
  const large = newQueue(splitPrompts(input), { team: false, awake: false });
  saveQueue("large", "pane-1", large, storage);
  assert.deepEqual(checkpoints("large", storage)[0].run.prompts, large.prompts);
  assert.throws(() => newQueue(splitPrompts(input + "x"), { team: false, awake: false }));
});

test("Chat replaces queue protocol and chatter with the checklist, preserving adjacent messages", () => {
  const q=run();
  const before={role:"user",text:"Ordinary prompt"};
  const after={role:"user",text:"Follow up"};
  const rows=[before,user(q),{role:"command",text:"npm test"},answer(q),after];
  assert.deepEqual(visibleQueueChat(rows,q.id),[before,after]);
  assert.ok(!JSON.stringify(visibleQueueChat(rows)).includes("MQ-"));
});
