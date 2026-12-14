import test from "node:test";
import assert from "node:assert/strict";
import { activeAgyModel, agyLabel, agyModels, agySelection, agyVariant, matchesAgyChoice } from "../src/lib/agy-models.ts";
import { changeCommand, changeLive, changeResult, editorText } from "../src/lib/composer-control.ts";
import { choiceFromArgs, launchModel, modelArgs } from "../src/lib/composer-models.ts";

function family(slug, name, levels) {
  return levels.split(" ").map(tier => ({ id: slug + "-" + tier.toLowerCase(), name: name + " (" + tier + ")" }));
}

const entries = [
  ...family("gemini-4-neon", "Gemini 4 Neon", "High XHigh Medium Low"),
  ...family("gemini-4-carbon", "Gemini 4 Carbon", "Medium High Low"),
  ...family("gemini-4-hydrogen", "Gemini 4 Hydrogen", "High XHigh Medium Low"),
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  ...family("claude-opus-5-5", "Claude Opus 5.5", "Low Medium High"),
  ...family("claude-sonnet-5-5", "Claude Sonnet 5.5", "Low Medium High"),
];

test("all real variants are grouped before the five-model limit and only supported levels appear", () => {
  const models = agyModels([...entries, {id:"older",name:"Older"}, entries[0]]);
  assert.deepEqual(models.map(m => m.name), [
    "Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Claude Opus 5.5", "Claude Sonnet 5.5",
  ]);
  assert.deepEqual(models[0].efforts, ["low","medium","high","xhigh"]);
  assert.deepEqual(models[1].efforts, ["low","medium","high"]);
  assert.equal(agySelection(models[1], "xhigh"), undefined);
  assert.equal(agySelection(models[1]).id, "gemini-4-carbon-medium");
  assert.equal(agyVariant(models[0], "gemini-4-neon-low").effort, "low");
  assert.equal(activeAgyModel(models, "Gemini 4 Neon (XHigh)"), models[0]);
  assert.equal(activeAgyModel(models, "claude-sonnet-5-5-high"), models[4]);
  assert.equal(activeAgyModel(models, "Claude Sonnet 5.5"), models[4]);
  assert.equal(agyLabel("Gemini 4 Neon (XHigh)").effort, "xhigh");
  assert.equal(agyModels([{id:"bad;id",name:"Bad"}]).length,0);
  assert.deepEqual(agyModels([{id:"fixed",name:"Fixed"}])[0].efforts, []);
});

test("model picker, effort slider and next launch all use the same exact variant", () => {
  for (const model of agyModels(entries)) {
    for (const effort of model.efforts) {
      const picked = agySelection(model, effort);
      assert.ok(entries.some(row => row.id === picked.id && row.name === picked.name));
      const args = modelArgs("agy", { ...model, id:picked.id }, effort, false);
      const choice = choiceFromArgs(args);
      assert.deepEqual(choice, { id:picked.id, effort });
      assert.deepEqual(launchModel("agy", choice, [], false).args, args);
      assert.deepEqual(launchModel("agy", choice, [], true).args, []);
      assert.equal(changeCommand("agy", {kind:"effort",choice,variantName:picked.name}), "/model " + picked.id);
    }
  }
});

const change = {kind:"model", choice:{id:"gemini-4-carbon-medium",effort:"medium"}, variantName:"Gemini 4 Carbon (Medium)"};
const editor = (text="", footer="───── ctx 25.4k/1M ──") => ({
  bottom:true, lines:["─────────────────","> " + text,footer,"? for shortcuts   auto · Gemini 4 Neon · xhigh"],
});

test("a plain Antigravity editor supports context dividers and refuses non-editor prompts", () => {
  assert.equal(editorText("agy",editor()),"");
  assert.equal(editorText("agy",editor("draft","──── ctx 42% ──")),"draft");
  assert.equal(editorText("agy",editor("draft","──────")),"draft");
  assert.equal(editorText("agy",{bottom:true,lines:["> "] }),undefined);
  assert.equal(editorText("agy",{bottom:true,lines:["> 1. Yes","2. No","Enter to confirm"]}),undefined);
  assert.equal(editorText("agy",{...editor(),bottom:false}),undefined);
});

test("live switching submits only the variant slug and accepts the matching fresh display name", async () => {
  const cmd = "/model gemini-4-carbon-medium";
  let reading = {id:"Gemini 4 Neon (XHigh)",effort:"xhigh"};
  const writes = [];
  const result = await changeLive("agy",change,{
    current:()=>true, pause:async()=>{}, observed:()=>reading,
    read:async()=>editor(writes.length === 1 ? cmd : ""),
    write:keys=>{
      writes.push(keys);
      if (keys === "\r") reading = {id:"Gemini 4 Carbon (Medium)",effort:"medium"};
    },
  });
  assert.equal(result,"applied");
  assert.deepEqual(writes,["\x1b[200~"+cmd+"\x1b[201~","\r"]);
  const ack = ["Model set to Gemini 4 Carbon (Medium)"];
  assert.equal(changeResult("agy", change, [], ack),"applied");
  assert.equal(changeResult("agy", change, ack, [...ack,"> "]),undefined);
  assert.equal(changeResult("agy", change, [], ["Model set to Gemini 4 Carbon (High)"]),undefined);
  assert.equal(matchesAgyChoice({id:"Gemini 4 Carbon",effort:"medium"},change.choice,change.variantName),true);
  assert.equal(matchesAgyChoice({id:"Gemini 4 Carbon",effort:"high"},change.choice,change.variantName),false);
  assert.equal(changeResult("agy", change, [], ["Invalid model 'other'"]),"rejected");
});
