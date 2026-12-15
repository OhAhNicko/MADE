import assert from "node:assert/strict";
import test from "node:test";
import {
  changeDraft, describeSuite, describeTask, finalAnswerText, prepareReview,
} from "../src/lib/queue-report.ts";
import {
  newQueue, observeQueue, queueReport, queueRequest, receipt, visibleQueueChat,
} from "../src/lib/prompt-queue.ts";

const prompt = "# Score display\n\nKeep these settings:\n- White before 10\n- Yellow from 10";
const sample = [
  "Result: The digits now turn yellow at 10 points.",
  "Implementation: Both players use the same threshold.",
  "Checks: 7 tests passed",
  "Test:",
  "1. Set the score to 9. Both digits should be white.",
  "2. Score again. Only the player at 10 should turn yellow.",
  "Decision: What shade of yellow should appear?",
  "Selected: Lemon",
  "Reason: It contrasts with the background.",
  "Alternative: Gold",
  "Alternative: Lemon",
  "Alternative: Saffron",
  "Alternative: Gold",
  "Change: Change the score color setting.",
  "Evidence: npm test -- src/test/score.test.ts",
].join("\n");
const report = [
  "Checks: 7/7 tests passed",
  "Review: The score and camera checks passed.",
  "Caveat: One older type error remains outside the changed files.",
  "Decision: none",
  "Evidence: npm test -- src/test/score.test.ts",
].join("\n");
const fresh = () => newQueue([prompt],{team:false,awake:false},"session",100);
const answer = (run,status,body) => observeQueue({...run,sent:200},
  [{role:"assistant",phase:"final",text:receipt(run)+" "+status+"\n"+body}],400);

test("a completed queue has a separate concise final answer, test protocol and technical export",()=>{
  const initial=fresh();
  const request=queueRequest(initial);
  for (const label of ["Implementation:", "Selected:", "Reason:", "Alternative:", "Change:", "Evidence:"])
    assert.ok(request.includes(label));
  const checked=answer(initial,"DONE",sample);
  assert.equal(checked.results.length,1);
  assert.equal(finalAnswerText(checked),"");
  const run=answer(checked,"PASS",report);
  const text=finalAnswerText(run);
  assert.match(text,/digits now turn yellow/);
  assert.match(text,/One older type error/);
  assert.match(text,/7\/7 tests passed/);
  assert.match(text,/Alternative — Gold/);
  assert.doesNotMatch(text,/src\/test|npm test|MQ-/);
  assert.match(queueReport(run),/## Final answer/);
  assert.match(queueReport(run),/npm test -- src\/test/);
  const item=describeTask(run.results[0]);
  assert.equal(item.steps.length,2);
  assert.equal(item.steps[0],"Set the score to 9. Both digits should be white.");
  assert.equal(item.implementation,"Both players use the same threshold.");
  assert.deepEqual(describeSuite(run.suite).decisions,[]);
  assert.equal(run.prompts[0],prompt);
});

test("old wrapped suite output highlights counts and caveats without dumping commands or file URLs",()=>{
  const checks="Checks: npm test -- "+"src/test/score.test.ts ".repeat(20)+
    "(49/49 suites, 325/325 tests passed in 34.93s); tsc (0 new errors; 15 pre-existing unrelated errors in [AuthContext.tsx](file:///home/demo/src/AuthContext.tsx)).";
  const review="Review: Inspected 16 files and found no regressions. "+"[scene.ts](file:///tmp/scene.ts) ".repeat(60);
  const result=describeSuite({status:"pass",body:checks+"\n"+review});
  assert.equal(result.summary,"325/325 tests passed · 49/49 suites");
  assert.equal(result.caveat,"15 pre-existing unrelated errors in AuthContext.tsx");
  assert.equal(result.review,"Inspected 16 files and found no regressions.");
  assert.doesNotMatch(JSON.stringify(result),/file:\/\/|npm test|--/);
});

test("legacy steps, multiple decision groups and alternatives retain their original meaning",()=>{
  const old=describeTask({body:"Result: Update.\nTest: 1) Open it. 2) Verify 10. Look for yellow.\nDecision: Used lemon instead of gold. More contrast."});
  assert.deepEqual(old.steps,["Open it.","Verify 10. Look for yellow."]);
  assert.equal(old.decisions[0].selected,"lemon");
  assert.deepEqual(old.decisions[0].alternatives,["gold"]);
  assert.equal(old.decisions[0].reason,"More contrast.");
  const item=describeTask({body:sample+"\nDecision: Should the score flash?\nSelected: No flash\nAlternative: Short flash"});
  assert.equal(item.decisions.length,2);
  assert.deepEqual(item.decisions[0].alternatives,["Gold","Saffron"]);
  assert.deepEqual(item.decisions[1].alternatives,["Short flash"]);
  assert.deepEqual(describeTask({body:"Decision: none"}).decisions,[]);
  assert.deepEqual(describeTask({body:"Decision: Kept the limit over 10."}).decisions[0].alternatives,[]);
});

test("wrapped terminal paths stay usable in manual tests while shell logs stay out of the summary",()=>{
  const task=describeTask({body:"Result: Saved the file.\nTest: 1. Run cat /tmp/color-\ncheck/value.txt and expect blue.\nDecision: None"});
  assert.deepEqual(task.steps,["Run cat /tmp/color-check/value.txt and expect blue."]);
  const suite=describeSuite({status:"pass",body:"Checks: ls -la && grep blue value.txt exited 0\nReview: Both files match."});
  assert.equal(suite.summary,"Focused checks passed");
  assert.equal(suite.review,"Both files match.");
});

test("drafting choices keeps prior text, replaces unedited picks and never overwrites manual edits",()=>{
  const d=describeTask({body:sample}).decisions[0];
  const draft=changeDraft("prompt 1 — The score changed.",d,"Gold");
  assert.ok(draft.includes("Gold") && draft.includes("Lemon"));
  assert.ok(!draft.includes(".."));
  const first=prepareReview(null,"Existing draft","score",draft);
  const second=prepareReview(first,first.draft,"camera","Raise the camera.");
  const updated=prepareReview(second,second.draft,"score",changeDraft("prompt 1",d,"Saffron"));
  assert.ok(updated.draft.startsWith("Existing draft"));
  assert.ok(updated.draft.includes("Saffron") && !updated.draft.includes("Gold"));
  assert.ok(updated.draft.includes("Raise the camera."));
  const manual=updated.draft+" Keep the lighting.";
  assert.ok(prepareReview(updated,manual,"score",draft).draft.startsWith(manual));
});

test("failures and blocked work remain visible with no unsupported success",()=>{
  const task=answer(fresh(),"BLOCKED","Result: Missing replay data.\nChecks: unavailable");
  const run=answer(task,"FAIL","Checks: 4 tests passed, 1 test failed\nReview: Camera mismatch.");
  const text=finalAnswerText(run);
  assert.match(text,/Blocked — Missing replay data/);
  assert.match(text,/Verification failed/);
  assert.match(text,/1 test failed/);
  assert.doesNotMatch(text,/undefined|Selected/);
});

test("the queue appears once at its original position, before later chat",()=>{
  const q=fresh(), anchor={role:"event",text:""};
  const request={role:"user",text:queueRequest(q)};
  const before={role:"user",text:"Previous question"};
  const after={role:"user",text:"Change the setting"};
  const rows=[before,request,{role:"command",text:"test"},request,after];
  assert.deepEqual(visibleQueueChat(rows,q.id,anchor),[before,anchor,after]);
});
