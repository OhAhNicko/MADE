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

const expected = [
  "Gemini 4 Neon", "Orchestrator (Neon)", "Orchestrator (Carbon)",
  "Gemini 4 Hydrogen", "Orchestrator (Argon)", "Gemini 4 Carbon",
  "Claude Sonnet 5.5", "Claude Opus 5.5",
];

test("available families follow launch order independent of catalog order, without Flash or duplicates", () => {
  const models = agyModels([...entries, {id:"older",name:"Older"}, entries[0],
    ...family("gemini-3-8-flash","Gemini 3.8 Flash","Medium High")]);
  assert.deepEqual(models.map(m => m.name),expected);
  assert.deepEqual(agyModels([...entries].reverse()).map(m => m.name), expected);
  const neon = models[0], carbon = models[5];
  assert.deepEqual(neon.efforts, ["low","medium","high","xhigh"]);
  assert.deepEqual(carbon.efforts, ["low","medium","high"]);
  assert.equal(agySelection(carbon, "xhigh"), undefined);
  assert.equal(agySelection(carbon).id, "gemini-4-carbon-medium");
  assert.equal(agyVariant(neon, "gemini-4-neon-low").effort, "low");
  assert.equal(activeAgyModel(models, "Gemini 4 Neon (XHigh)"), neon);
  assert.equal(activeAgyModel(models, "claude-sonnet-5-5-high"), models[6]);
  assert.equal(activeAgyModel(models, "Claude Sonnet 5.5"), models[6]);
  assert.equal(agyLabel("Gemini 4 Neon (XHigh)").effort, "xhigh");
  assert.equal(agyModels([{id:"bad;id",name:"Gemini 4 Neon"}]).length,0);
});

test("standalone Argon appears only when the host advertises it, separate from Orchestrator", () => {
  assert.equal(activeAgyModel(agyModels(entries), "Gemini 4 Argon"),undefined);
  const withArgon = agyModels([...family("gemini-4-argon","Gemini 4 Argon","Medium High"), ...entries]);
  assert.deepEqual(withArgon.map(m => m.name), [...expected.slice(0,6), "Gemini 4 Argon", ...expected.slice(6)]);
  assert.equal(agySelection(withArgon[6],"high").id,"gemini-4-argon-high");
  assert.equal(activeAgyModel(withArgon,"Orchestrator (Argon)"),withArgon[4]);
  assert.deepEqual(agyModels(entries.slice(11,12)).map(m => m.name),["Orchestrator (Carbon)"]);
});

test("Orchestrator switches and restores by the actual CLI id without inheriting effort", () => {
  const models = agyModels(entries);
  for (const {id,name} of entries.filter(e=>e.id.includes("orchestrator"))) {
    const model = activeAgyModel(models,id);
    assert.equal(activeAgyModel(models,name),model);
    assert.deepEqual(model.efforts,[]);
    const variant = agySelection(model);
    assert.equal(variant.id,id);
    assert.equal(variant.effort,undefined);
    assert.equal(agySelection(model,"high"),undefined);
    const args = modelArgs("agy",model,"xhigh",false);
    assert.deepEqual(args,["--model",id]);
    const choice = choiceFromArgs(args);
    assert.deepEqual(launchModel("agy",choice,[],false).args,args);
    const change = {kind:"model",choice,variantName:variant.name};
    assert.equal(changeCommand("agy",change),"/model " + id);
    assert.equal(changeResult("agy",change,[],["Model set to " + name]),"applied");
    assert.equal(changeResult("agy",change,[],["Model set to Gemini 4 Neon (High)"]),undefined);
  }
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

test("a verified xterm wrap preserves the model id and the context rule without accepting a dialog", () => {
  const cmd = "/model gemini-pro-orchestrator-argon";
  const lines = ["─────────","> /model gemini-pro-orches","trator-argon","──── ctx 25.4k","/1M ───"];
  const editorLines = ["─────────","> " + cmd,"──── ctx 25.4k/1M ───"];
  assert.equal(editorText("agy",{bottom:true,lines}),undefined);
  assert.equal(editorText("agy",{bottom:true,lines,editorLines}),cmd);
  assert.equal(editorText("agy",{bottom:true,lines:[...lines,"Trust this workspace? [y/n]"],editorLines}),undefined);
  assert.equal(editorText("agy",{bottom:true,lines,editorLines:[...editorLines,"Trust this workspace? [y/n]"]}),undefined);
  assert.equal(editorText("agy",{bottom:false,lines,editorLines}),undefined);
});
