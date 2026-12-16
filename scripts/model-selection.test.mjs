import assert from "node:assert/strict";
import test from "node:test";
import { modelSelection, modelSteps } from "../src/lib/model-selection.ts";
import { changeCommand } from "../src/lib/composer-control.ts";
import { agyModels } from "../src/lib/agy-models.ts";
import { builtinModels } from "../src/lib/composer-models.ts";

const active = {id:"gpt-original", effort:"ultra", fast:false};
const demo = {id:"gpt-next",name:"GPT Next",efforts:["low","high","persistent"],defaultEffort:"high",fast:true};

test("editing a waiting selection sends only the latest model, effort and explicit Fast setting", () => {
  const first = modelSelection("codex",demo,"model",active);
  assert.equal(first.choice.effort,"high");
  const effort = modelSelection("codex",demo,"effort",active,first,"persistent");
  const speed = modelSelection("codex",demo,"speed",active,effort);
  const reduced = modelSelection("codex",demo,"effort",active,speed,"low");
  assert.equal(modelSteps("codex",reduced).length,1);
  assert.equal(changeCommand("codex",reduced),"/model gpt-next --reasoning=low --speed=fast");
  assert.equal(changeCommand("codex",modelSelection("codex",demo,"speed",active,reduced)),
    "/model gpt-next --reasoning=low");
  assert.equal(active.fast,false);
  assert.equal(modelSelection("codex",demo,"effort",active,effort,"unknown"),undefined);
  const other = modelSelection("codex",{...demo,id:"gpt-third"},"model",active,reduced);
  assert.equal(other.fast,false);
  assert.equal(other.choice.effort,"high");
});

test("returning to the current model or effort cancels the outstanding selection", () => {
  const original = {...demo,id:active.id,efforts:["low","ultra"]};
  const change = modelSelection("codex",original,"effort",active,undefined,"low");
  assert.equal(modelSelection("codex",original,"effort",active,change,"ultra"),null);
  assert.equal(modelSelection("codex",original,"model",active,modelSelection("codex",demo,"model",active)),null);
});

test("Claude confirms model and effort separately and Neon switches to the exact variant", () => {
  const opus = builtinModels.claude.find(model => model.id === "opus");
  const start = {id:"sonnet",effort:"medium",fast:false};
  const pending = modelSelection("claude",opus,"model",start);
  const steps = modelSteps("claude",modelSelection("claude",opus,"effort",start,pending,"max"));
  assert.deepEqual(steps.map(step=>changeCommand("claude",step)),["/model opus","/effort max"]);
  assert.equal(steps[0].choice.effort,undefined);
  assert.deepEqual(steps[1].choice,{id:"opus",effort:"max"});
  const [neon] = agyModels([{id:"neon-high",name:"Gemini 4 Neon (High)"},{id:"neon-low",name:"Gemini 4 Neon (Low)"}]);
  const pick = modelSelection("agy",neon,"effort",start,undefined,"low");
  assert.equal(changeCommand("agy",pick),"/model neon-low");
  assert.equal(pick.variantName,"Gemini 4 Neon (Low)");
});
