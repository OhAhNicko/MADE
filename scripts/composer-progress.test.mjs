import test from "node:test";
import assert from "node:assert/strict";
import { compactionCounts } from "../src/lib/composer-usage.ts";
import { commandSummary, messageTime, progressLabel, screenAction, sentTime, turnProgress } from "../src/lib/composer-progress.ts";
import { mergeMessages } from "../src/lib/composer-images.ts";
import { observeReply, queueTurn, visibleLiveRows } from "../src/lib/composer-live.ts";

const prompt = {role:"user", text:"Test", at:"2026-12-14T20:01:00Z"};
const call = (id, action="command") => ({role:"command", action, id, text:"test " + id});
const done = (id, failed=false) => ({role:"command", id, text:"", output:"", failed});
const final = {role:"assistant",phase:"final",text:"Ready",at:"2026-12-14T20:01:15Z"};

test("elapsed time belongs to each prompt and survives completion in a later poll", () => {
  const next = {...prompt,at:"2026-12-14T20:03:00Z"};
  const rows = mergeMessages([prompt, final, next, {...final,at:"2026-12-14T20:03:20Z"}],
    [{role:"complete",text:"",durationMs:19200}]);
  const { durations } = turnProgress(rows,"codex");
  assert.equal(durations.get(rows[0]),15000);
  assert.equal(durations.get(rows[2]),19200);
  assert.equal(turnProgress([{...prompt,at:"invalid"},final],"claude").durations.size,0);
  assert.equal(turnProgress([prompt,{role:"event",text:"Context cleared"},final],"agy").durations.size,0);
  assert.equal(turnProgress([prompt,{...final,phase:"progress"}],"codex").durations.size,0);
});

test("live-only times use the submitted prompt and observed final frame", () => {
  const pending = queueTurn([], {text:"Test",at:1000}, []);
  const rows = visibleLiveRows(observeReply(pending, [], "codex", ["› Test","• Success","›"], false, 7000));
  assert.equal(turnProgress(rows,"codex").durations.get(rows[0]),6000);
});

test("concurrent commands, empty outputs and failures update the summary without stale work", () => {
  let rows = [prompt,call("1"),call("2")];
  const summary = () => commandSummary(rows.slice(1),turnProgress(rows,"codex").pending,true);
  assert.deepEqual(summary(),{label:"Running 2 commands", preview:"test 2"});
  rows = mergeMessages(rows,[done("2",true)]);
  assert.deepEqual(summary(),{label:"Running 1 command · 1 failed", preview:"test 1"});
  rows = mergeMessages(rows,[done("1")]);
  assert.deepEqual(summary(),{label:"Ran 2 commands · 1 failed",preview:undefined});
  for (const boundary of [final,{...prompt},{role:"event",text:"Context cleared"}]) {
    assert.equal(turnProgress([prompt,call("previous"),boundary],"codex").pending.size,0);
  }
  assert.equal(turnProgress([prompt,call("planned")],"agy").pending.size,0);
  const agy = turnProgress([prompt,call("live")],"agy",screenAction([], "Running command... 5s"));
  assert.equal(agy.pending.size,1);
  assert.equal(commandSummary([agy.latest],agy.pending,true).label,"Running 1 command");
});

test("action labels follow tooling, agent handoffs, the public spinner and live drafting", () => {
  const progress = turnProgress([prompt],"codex");
  const live = (lines, step) => progressLabel(turnProgress([prompt],"codex",screenAction(lines,step)),0);
  assert.equal(live([]),"Working…");
  assert.equal(progressLabel(progress,1),"Coordinating with another agent");
  assert.equal(progressLabel(progress,0,true),"Drafting a response");
  assert.equal(live(["◦ Thinking (3s · esc to interrupt)"]),"Thinking through the request");
  assert.equal(live(["● [22:51:40] npm test running","esc to cancel"]),"Running a command");
  assert.equal(live([],"Running command... 5s"),"Running a command");
  assert.equal(live(["Thought for 1m","› Think about working","• Ran npm test"]),"Working…");
  for (const [action,label] of [["command","Running a command"],["read","Reading a file"],["edit","Editing a file"],
      ["search","Searching"],["coordinate","Coordinating with another agent"]]) {
    const current=turnProgress([prompt,call("one",action)],"claude");
    assert.equal(progressLabel(current,0),label);
  }
});

test("sent times follow the local calendar including yesterday across a year boundary", () => {
  const today = new Date(2026, 0, 1, 0, 7);
  const yesterday = new Date(2025, 11, 31, 23, 53);
  assert.equal(sentTime(today, undefined, today), "00:07");
  assert.equal(sentTime(today, "12h", today), "12:07 AM");
  assert.equal(sentTime(yesterday, "24h", today), "Yesterday 23:53");
  assert.equal(sentTime(yesterday, "12h", today), "Yesterday 11:53 PM");
  assert.match(sentTime(new Date(2025, 11, 30), "24h", today), /2025/);
  assert.equal(messageTime({at:yesterday.toISOString()}), yesterday.getTime());
  for (const at of [undefined, 0, Infinity, 1e17, "bad"]) assert.equal(messageTime({at}), undefined);
  const inferred = observeReply([], [], "codex", ["› Check", "• Done.", "› "], true, today.getTime());
  assert.equal(messageTime(visibleLiveRows(inferred)[0]), undefined);
});

test("a later measurement enriches the existing compaction exactly once without resetting the turn", () => {
  const marker = {role:"event", text:"Context compacted"};
  const counted = {...marker, tokensBefore:780630, tokensAfter:69682};
  const rows = mergeMessages([prompt, marker], [counted, marker, {...counted,tokensAfter:54165}, final]);
  assert.deepEqual(rows,[prompt, counted, final]);
  assert.equal(turnProgress(rows, "codex").durations.get(prompt), 15000);
  assert.equal(compactionCounts(rows[1].tokensBefore, rows[1].tokensAfter), "780.6k → 69.7k tokens");
  assert.equal(compactionCounts(2110000,901), "2.1M → 901 tokens");
  for (const pair of [[undefined,20],[10,null],[0,2],[9,9],[30,40],[50,0],[99,NaN]]) {
    assert.equal(compactionCounts(...pair),undefined);
  }
});
