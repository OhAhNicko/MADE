import test from "node:test";
import assert from "node:assert/strict";
import {
  blockMissingImages, dispatchTurn, inReview, newQueue, observeQueue, pauseQueue, queueItem,
  queueReport, queueRequest, receipt, resumeQueue, retryQueue, turnImages, withQueueNote,
} from "../src/lib/prompt-queue.ts";
import { checkpoints, saveQueue } from "../src/lib/queue-checkpoints.ts";
import { trackPromptRun } from "../src/lib/prompt-activity.ts";

const a = "a".repeat(64), b = "b".repeat(64);
const original = () => ({
  ...newQueue(["Fix search", "Adjust spacing", "Keyboard navigation"], {team:false,awake:true}, "session", 100),
  imageIds: [[a], [b,a], []],
});
const first = ["C:\\Screen shots\\first.png"];
const second = ["/mnt/c/second.png", "/mnt/c/extra.png"];
const done = (q, now = 300) => observeQueue(dispatchTurn(q, 200), [{
  role:"assistant", phase:"final", text:receipt(q)+" DONE\nResult: Updated.\nTest: 1. Check it.\nChecks: 1 passed\nDecision: none",
}],now);

test("only the current prompt receives its paths, with no files on text tasks or verification", () => {
  const q = original();
  assert.deepEqual(turnImages(q), [a]);
  assert.ok(queueRequest(q,first).includes('Image 1: "C:\\Screen shots\\first.png"'));
  const two = done(q);
  assert.deepEqual(turnImages(two), [b,a]);
  const wire = queueRequest(two,second);
  assert.ok(wire.includes('Image 1: "/mnt/c/second.png"'));
  assert.ok(wire.includes('Image 2: "/mnt/c/extra.png"'));
  assert.doesNotMatch(wire, /first\.png/);
  const three = done(two);
  assert.deepEqual(turnImages(three), []);
  const review = done(three);
  assert.ok(inReview(review));
  for (const step of [three, review]) {
    assert.doesNotMatch(queueRequest(step), /\.png|Reference images/);
    assert.throws(() => queueRequest(step,first), /verify the images/);
  }
  assert.doesNotMatch(queueReport(review), /\.png|base64|[a-f0-9]{64}/);
});

test("paths are verified before building any assignment", () => {
  for (const paths of [[], second, [""], ["test\nnew command"], ["evil\x1b[201~"], ['oops".png']])
    assert.throws(() => queueRequest(original(),paths), /verify the images/);
});

test("a report-only retry omits the screenshot but a real adjustment gets the original attachments", () => {
  const q = original();
  const report = retryQueue(q, "Missing result", 500, true);
  assert.deepEqual(turnImages(report), []);
  assert.doesNotMatch(queueRequest(report), /Reference images/);
  const revised = withQueueNote(report, "Change focus", 0);
  assert.deepEqual(turnImages(revised), [a]);
  assert.match(queueRequest(revised,first), /first\.png/);
  const later = withQueueNote(done(q), "Only adjust the first item", 0);
  assert.deepEqual(turnImages(later), [b,a]);
  const revisit = done(later);
  assert.equal(queueItem(revisit), 0);
  assert.deepEqual(turnImages(revisit), [a]);
  assert.match(queueRequest(revisit,first), /Task 1 of 3 · Follow-up/);
  assert.equal(queueItem(done(revisit)),2);
});

test("an image failure blocks only that item and never claims it was sent", () => {
  const q = original();
  const blocked = blockMissingImages(q, 600);
  assert.equal(blocked.results[0].status, "blocked");
  assert.match(blocked.results[0].body, /not sent/);
  assert.equal(blocked.results[0].duration,500);
  assert.equal(blocked.paused,undefined);
  assert.equal(queueItem(blocked),1);
  assert.deepEqual(turnImages(blocked),[b,a]);
  const sink = {record(){assert.fail("unsent item in history");},mark(){assert.fail("unsent item marked");}};
  trackPromptRun(sink, {}, q, blocked);
  const noImages = done(blocked);
  assert.equal(blockMissingImages(noImages, 700), noImages);
  const sent = dispatchTurn(q, 200);
  assert.equal(blockMissingImages(sent, 300), sent);
  const paused = pauseQueue(q,"paused");
  assert.equal(blockMissingImages(paused, 300), paused);
});

test("checkpoint references survive conversation recovery and reject paths or misaligned rows", () => {
  const rows = new Map();
  const db = {get length(){return rows.size;},key:i=>[...rows.keys()][i],setItem:(k,v)=>rows.set(k,v),getItem:k=>rows.get(k)};
  const q = pauseQueue(done(original()),"paused");
  saveQueue("s","p",q,db);
  const saved = checkpoints("s", db)[0].run;
  const resumed = resumeQueue(saved,"session-b",500,true);
  assert.deepEqual(turnImages(resumed),[b,a]);
  assert.doesNotMatch(JSON.stringify(resumed), /base64|\.png|blob:/);
  for (const imageIds of [[[a]],[[a],null,[]],[["/somewhere.png"],[],[]],[[b],[2],[]]]) {
    saveQueue("s","p",{...q,imageIds},db);
    assert.equal(checkpoints("s",db).length,0);
  }
});
