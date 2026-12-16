import test from "node:test";
import assert from "node:assert/strict";
import { emptyActivity, updateActivity } from "../src/lib/composer-activity.ts";
import { paneWork, providerControl, workTime, workerKey } from "../src/lib/composer-agents.ts";
import { chatCommand } from "../src/lib/composer-commands.ts";
import { hasOpenWork } from "../src/lib/codex-completion.ts";

const turn = {kind: "turn", at: 1000};
const worker = {kind: "start", id: "worker", at: 2000, path: "/root/check", call: "spawn", name: "check"};
const update = (old, ...events) => updateActivity(old, events, false, 5000);
const started = () => update(emptyActivity(), turn, worker);

test("a tagged notification ends only the worker with that exact, unique path", () => {
  const pane = started();
  const sibling = started();
  const finish = {kind: "finish", id: "/root/check", byPath: true, outcome: "completed", at: 4500};
  const untouched = update(pane, {...finish, id: "check"});
  assert.equal(untouched.agents.length, 1);
  const completed = update(untouched, finish, finish);
  assert.equal(completed.agents.length, 0);
  assert.equal(completed.recent.length, 1);
  assert.equal(completed.recent[0].outcome, "completed");
  assert.equal(sibling.agents.length, 1);
  assert.equal(pane.recent.length, 0);
  const ambiguous = update(pane, {...worker, id: "other"}, finish);
  assert.equal(ambiguous.agents.length, 2);
});

test("replay alone cannot revive completed work, active children outlive the parent", () => {
  const replay = updateActivity(emptyActivity(), [turn, worker], true, 5000);
  assert.equal(hasOpenWork(replay, false, false), false);
  assert.equal(paneWork("codex", replay, [], false, "")[1].status, "unknown");
  const parentDone = update(started(), {kind:"codexComplete"});
  assert.equal(hasOpenWork(parentDone, false, false), true);
  const ended = update(parentDone, {kind:"finish", id:"worker", outcome:"failed", at:4500});
  assert.equal(hasOpenWork(ended, false, false), false);
  const item = paneWork("codex", ended, [], false, "")[1];
  assert.equal(item.status, "failed");
  assert.equal(item.key, workerKey(parentDone.agents[0]));
  assert.equal(workTime(item, 100000), "2s");
  assert.equal(update(ended, turn).recent.length, 1);
  assert.equal(updateActivity(ended, [], true, 6000).recent.length, 0);
});

test("correlate public results by tool ID, without presenting a spawn receipt as worker output", () => {
  const rows = [
    {role:"user", text:"Review the changes", at:1000},
    {role:"agent", id:"spawn", text:"reviewer", output:"spawn receipt"},
    {role:"agent", id:"worker", text:"reviewer", output:"review result"},
    {role:"assistant", text:"Checking", phase:"progress"},
  ];
  const codex = paneWork("codex", started(), rows, true, "Coordinating");
  assert.equal(codex[0].output, "Checking");
  assert.equal(codex[1].anchor, "spawn");
  assert.equal(codex[1].request, "Review the changes");
  const later = paneWork("codex", started(), [...rows, {role:"user", text:"Something else"}], false, "");
  assert.equal(later[0].request, "Something else");
  assert.equal(later[1].request, "Review the changes");
  assert.equal(codex[1].output, undefined);
  const claude = update(emptyActivity(), turn, {...worker, call:undefined},
    {kind:"finish", id:"worker", at:5000, outcome:"completed"}, {kind:"end"});
  assert.equal(paneWork("claude", claude, rows, false, "")[1].output, "review result");
});

test("background jobs survive new prompts without affecting worker count or sharing identities", () => {
  const job = {kind:"job", name:"render", id:"j", state:"running", at:1000};
  const current = update(emptyActivity(), turn, job, job, {...job,id:"k"}, turn);
  assert.equal(current.jobs.length, 2);
  assert.equal(current.agents.length, 0);
  const after = update(current, {...job, state:"cancelled", at:4500});
  assert.equal(after.jobs.length, 1);
  const items = paneWork("agy", after, [], true, "Running a command");
  assert.deepEqual(items.map(i => i.type), ["session","job","job"]);
  assert.deepEqual(items.map(i => i.status), ["running","running","cancelled"]);
});

test("command output stays in the current context and the recent lists are bounded", () => {
  const rows = [{role:"command", action:"command", text:"old", output:"not visible"},
    {role:"event", text:"Context cleared"}, {role:"user", text:"Test"},
    {role:"command", action:"command", id:"c", text:"npm test", output:"All passed"},
    {role:"command", action:"command", id:"t", text:"npm run build"}];
  const items = paneWork("codex", started(), rows, true, "Running a command");
  assert.equal(items.length, 4);
  assert.equal(items[2].status, "running");
  assert.equal(items[3].output, "All passed");
  const events = Array.from({length: 50}, (_, i) => [{...worker, id:String(i)}, {kind:"finish", id:String(i)}]).flat();
  assert.equal(update(emptyActivity(), ...events).recent.length, 32);
});

test("manager commands only open a pane view, explicit provider controls have specific destinations", () => {
  for (const [cli, commands] of [["codex", ["agents","subagents","ps"]], ["claude", ["agents","tasks","workflows","list-agents"]],
    ["agy",["agents","tasks","swarm board"]]]) {
    for (const command of commands) assert.equal(chatCommand(cli, "/"+command)?.action, "agents");
  }
  assert.equal(chatCommand("claude","/tasks", [{name:"tasks"}]), undefined);
  assert.equal(chatCommand("agy","/swarm test the build"), undefined);
  assert.equal(providerControl("codex","agent"),"subagents");
  assert.equal(providerControl("codex","command"),"ps");
  assert.equal(providerControl("agy","job"),"tasks");
  assert.equal(providerControl("claude","agent"),"tasks");
});
