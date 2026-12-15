import test from "node:test";
import assert from "node:assert/strict";
import { agyDisplayRows, agyEditorState, agyTail } from "../src/lib/agy-completion.ts";
import { mergeChatBatch } from "../src/lib/composer-reveal.ts";
import { turnProgress } from "../src/lib/composer-progress.ts";
import { newQueue, observeQueue, queueRequest, receipt } from "../src/lib/prompt-queue.ts";

const user = (at = 1000) => ({role:"user", text:"Verify the animation", at});
const answer = (text, at = 3000) => ({role:"assistant",phase:"candidate",text,at});
const image = {role:"image",text:"Viewed image"};
const command = {role:"command",text:"npm test",action:"command"};
const continued = {role:"continuation",text:""};
const finals = rows => rows.filter(row => row.phase === "final").map(row => row.text);
const frame = (...lines) => ({bottom:true,lines});
const idle = frame("────────","> ","────────","? for shortcuts   auto · Gemini 4 Neon · xhigh");

test("background work, a live command, partial frames and permission dialogs cannot confirm an answer", () => {
  assert.equal(agyEditorState(idle,true),"working");
  assert.equal(agyEditorState(frame(...idle.lines,"● [22:51:40] npm test running"),false),"working");
  assert.equal(agyEditorState(frame(...idle.lines,"esc to cancel   auto · Gemini 4 Neon"),false),"working");
  assert.equal(agyEditorState({...idle,bottom:false},false),"unknown");
  assert.equal(agyEditorState(frame(">"),false),"unknown");
  assert.notEqual(agyEditorState(frame(...idle.lines,"Trust this workspace? [y/n]"),false),"idle");
  assert.equal(agyEditorState(idle,false),"idle");
  assert.equal(agyEditorState(frame("──────","> draft","──────","auto · Gemini 4 Neon"),false),"idle");
});

test("capture, image inspection and test retries stay in a single working turn until the actual reply", () => {
  const request=user();
  let rows = [request];
  for (const batch of [
    [command,answer("Renderer changed.")],
    [continued,image,image,image,image,command,answer("Frames checked.",8500)],
    [command,answer("11 of 12 suites passed.",11000)],
    [continued,command],
  ]) {
    rows=mergeChatBatch(rows,batch,true);
    const display=agyDisplayRows(rows);
    assert.deepEqual(finals(display),[]);
    assert.equal(turnProgress(display,"agy").durations.size,0);
    assert.equal(display.some(row=>row.role==="continuation"),false);
  }
  const done=answer("All tests and the build passed.",31000);
  rows=mergeChatBatch(rows,[done],true);
  assert.deepEqual(finals(agyDisplayRows(rows)),[]);
  const finished=agyDisplayRows(rows,agyTail(rows));
  assert.deepEqual(finals(finished),[done.text]);
  assert.equal(turnProgress(finished,"agy").durations.get(request),30000);
  assert.equal(finished.filter(row=>row.role==="image").length,4);
  assert.equal(finished.filter(row=>row.role==="assistant").length,4);
});

test("a continuation revokes a previously settled reply even across polls and notices", () => {
  const guess=answer("Checked the layout.");
  const rows=[user(),guess,{role:"event",text:"Context compacted"}];
  assert.deepEqual(finals(agyDisplayRows(rows,guess)),[guess.text]);
  const next=mergeChatBatch(rows,[continued],true);
  assert.equal(agyTail(next),undefined);
  assert.deepEqual(finals(agyDisplayRows(next,guess)),[]);
  assert.deepEqual(finals(agyDisplayRows(next.concat(user(4000)),guess)),[]);
  assert.equal(guess.phase,"candidate");
});

test("restored turns keep only their last answer, including after a clear and repeated prompts", () => {
  const live={...answer("Last reply",9000),phase:"final"};
  const rows=mergeChatBatch([],[
    user(),answer("Looking."),answer("First result."),
    user(4000),answer("Second result.",6000),{role:"event",text:"Context cleared"},
    user(7000),answer("Almost done.",8000),live,
  ],false);
  assert.deepEqual(finals(agyDisplayRows(rows)),["First result.","Second result."]);
  assert.deepEqual(finals(agyDisplayRows(rows,agyTail(rows))),["First result.","Second result.","Last reply"]);
  assert.equal(agyTail([...rows,image]),undefined);
  assert.equal(agyTail([...rows,command]),undefined);
  assert.deepEqual(finals(agyDisplayRows([...rows,command],live)),["First result.","Second result."]);
  assert.equal(live.phase,"final");
});

test("a provisional report needs the queue's matching receipt before it can finish an item",()=>{
  const run={...newQueue(["Test"],{team:false,awake:false}),sent:100};
  const started=observeQueue(run,[{role:"user",text:queueRequest(run)},answer("Acknowledged.")],200,"agy");
  assert.equal(started.results.length,0);
  const done=answer(receipt(run)+" DONE\nResult: fixed\nChecks: passed\nTest: 1. Verify the replay.\nDecision: none");
  const finished=observeQueue(started,[continued,done],300,"agy");
  assert.equal(finished.results[0].status,"done");
});
