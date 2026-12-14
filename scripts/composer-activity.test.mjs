import test from "node:test";
import assert from "node:assert/strict";
import { elapsedLabel, emptyActivity, showActivity, updateActivity } from "../src/lib/composer-activity.ts";

const now = Date.parse("2026-12-14T12:34:56Z");
const turn = { kind:"turn", at:"2026-12-14T12:33:00Z" };
const start = (id, seconds = 0) => ({ kind:"start", name:"worker_" + id, id, at:now - seconds * 1000 });
const finish = id => ({ kind:"finish", id });
const update = (state, ...events) => updateActivity(state, events, false, now);
const show = (state, busy = false) => showActivity(state, busy, false, false, false);

test("only active agents in the current pane count across polls, ignoring duplicate starts", () => {
  const first = update(emptyActivity(), turn, start("a", 16), start("b", 7), start("c"));
  const sibling = update(emptyActivity(), turn, start("a"));
  const next = update(first, start("a"), finish("b"), finish("b"), finish("unknown"));
  assert.deepEqual(next.agents.map(a => [a.name, a.startedAt]), [["worker_a", now - 16000], ["worker_c", now]]);
  assert.equal(first.agents.length, 3);
  assert.equal(sibling.agents.length, 1);
  assert.equal(next.startedAt, now - 116000);
  const parent = update(next, finish("c"), finish("a"));
  assert.equal(parent.agents.length, 0);
  assert.equal(show(parent), true);
  assert.equal(show(update(parent, {kind:"end"}), true), false);
});

test("messages do not restart agents, an explicit follow-up does, and turn boundaries clear state", () => {
  const interaction = { kind:"interacted", id:"a", name:"review", call:"again", at:now };
  const old = update(emptyActivity(), turn, start("a", 90), finish("a"));
  assert.equal(update(old, interaction).agents.length, 0);
  const requested = update(old, {kind:"followup", call:"again"});
  const woke = update(requested, interaction);
  assert.equal(woke.agents[0].startedAt, now);
  assert.equal(woke.followups.size, 0);
  assert.equal(update(woke, finish("a"), interaction).agents.length, 0);
  assert.equal(update(woke, turn).agents.length, 0);
  assert.equal(updateActivity(woke, [], true, now).agents.length, 0);
});

test("no running badge for old transcripts or a final answer during output cooldown", () => {
  const idle = emptyActivity();
  const old = updateActivity(idle, [turn, start("a")], true, now);
  assert.equal(show(old), false);
  assert.equal(show(idle), false);
  assert.equal(show(idle, true), true);
  assert.equal(showActivity(idle, false, true, false, false), true);
  assert.equal(showActivity(old, true, false, false, true), false);
  assert.equal(showActivity(update(old, {kind:"end"}), true, false, true, false), false);
});

test("elapsed times use the original start and tolerate absent and skewed clocks", () => {
  for (const [seconds, label] of [[0,"now"],[3,"3s"],[78,"1m 18s"],[4210,"1h 10m"]]) {
    assert.equal(elapsedLabel(now - seconds * 1000, now), label);
  }
  for (const at of ["bad", now + 5000, undefined]) {
    const row = update(emptyActivity(), { ...start("a"), at }).agents[0];
    assert.equal(row.startedAt, now);
  }
});
