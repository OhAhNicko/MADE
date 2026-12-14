import test from "node:test";
import assert from "node:assert/strict";
import { checklist, screenChecklist } from "../src/lib/agy-steps.ts";
import { updateActivity, emptyActivity } from "../src/lib/composer-activity.ts";
import { inspectDialog } from "../src/lib/composer-dialog.ts";

const lines = [
  "Running (npm test) (ctrl+o to expand)",
  "\u283f 4/5 steps · Running command... 5s",
  "   └  ✓ Diagnose the issue",
  "      ✓ Implement the fix",
  "      ✓ Refine the layout",
  "      ✓ Verify the changes",
  "      ● Add tests and run full verification",
  "─────────────────────────────",
  "> ",
  "─────────────────────────────",
  "● [22:51:40] npm test running",
  "esc to cancel       auto · Gemini 4 Neon · xhigh",
];

test("Antigravity's working checklist does not trigger a terminal handoff", () => {
  const snapshot = screenChecklist(lines);
  assert.equal(snapshot.done,4);
  assert.equal(snapshot.total,5);
  assert.equal(snapshot.action,"Running command... 5s");
  assert.equal(snapshot.steps[0].status,"done");
  assert.equal(snapshot.steps[4].status,"in_progress");
  assert.equal(snapshot.steps[4].title,"Add tests and run full verification");
  assert.equal(inspectDialog(lines,"agy").kind,"none");
  assert.equal(checklist(undefined,snapshot),snapshot);
});

test("ignore stale transcript lists and partial redraws, support wrapped and folded rows", () => {
  assert.equal(screenChecklist(lines.slice(0,7)),undefined);
  assert.equal(screenChecklist(lines.slice(0,-1)),undefined);
  assert.equal(screenChecklist(lines.filter(l=>!l.includes("Diagnose"))),undefined);
  const clipped = [lines[1].replace("4/5","8/11"),"⋮ 4 earlier", ...lines.slice(2,7),"   in two panes","⋮ 2 more",...lines.slice(7)];
  const snapshot = screenChecklist(clipped);
  assert.equal(snapshot.earlier,4);
  assert.equal(snapshot.more,2);
  assert.match(snapshot.steps.at(-1).title,/in two panes$/);
});

test("structured step snapshots replace earlier lists, keep full titles and expire at turn boundaries", () => {
  const live = screenChecklist(lines);
  const steps = live.steps.map(step=>({...step,title:step.title + " in full"}));
  const first = updateActivity(emptyActivity(), [{kind:"turn"},{kind:"steps",steps}],false,1000);
  assert.equal(checklist(first.steps,live).steps[0].title,"Diagnose the issue in full");
  assert.equal(checklist(first.steps,live).action,live.action);
  const next = updateActivity(first,[{kind:"steps",steps:[{title:"Another task",status:"pending"}]}],false,2000);
  assert.equal(next.steps.length,1);
  assert.equal(first.steps.length,5);
  assert.equal(checklist(steps.map(s=>({...s,status:"done"}))),undefined);
  for(const kind of ["turn","end"])assert.equal(updateActivity(next,[{kind}],false,3000).steps,undefined);
  assert.equal(updateActivity(first,[],true,4000).steps,undefined);
});
