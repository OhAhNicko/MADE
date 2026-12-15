import test from "node:test";
import assert from "node:assert/strict";
import { templateVariables, fillVariables, selectPrompts, sentInSession, sentOnDay, exportPrompts, importPrompts } from "../src/lib/prompt-workspace.ts";

test("variables resolve once per name without splitting or running the substituted text as another prompt", () => {
  const sources = ["Fix {{ feature }}\n\nand {{filename}}", "Cover {{feature}} in {{filename}}"];
  assert.deepEqual(templateVariables(sources), ["feature","filename"]);
  const values = {feature:"input\n---\n{{filename}}",filename:"$1.ts"};
  assert.deepEqual(fillVariables(sources,values),["Fix input\n---\n{{filename}}\n\nand $1.ts","Cover input\n---\n{{filename}} in $1.ts"]);
  assert.throws(()=>fillVariables(sources,{feature:"x"}),/filename/);
  assert.throws(()=>fillVariables(["{{constructor}}"],{}),/Fill/);
  assert.throws(()=>fillVariables(sources,{...values,feature:"\x1b[201~"}),/control/);
  assert.throws(()=>fillVariables(sources,{...values,feature:"x".repeat(33000)}),/64 KB/);
  assert.deepEqual(fillVariables(["One\n\n---\nTwo"],{}),["One\n\n---\nTwo"]);
});

test("Ctrl and Shift selection follow click order with no hidden duplicates",()=>{
  const visible = ["a","b","c","d"];
  let selected = selectPrompts([],visible,"d");
  selected = selectPrompts(selected,visible,"b","d");
  assert.deepEqual(selected,["d","c","b"]);
  assert.deepEqual(selectPrompts(selected,visible,"c"),["d","b"]);
  assert.deepEqual(selectPrompts(selected,visible,"hidden"),selected);
  assert.deepEqual(selectPrompts(["d"],visible,"c","a"),["d","a","b","c"]);
});

test("session and date filters distinguish a different session, a new pane and unassigned legacy history",()=>{
  const entry={source:"composer",sessionId:"alpha",terminalId:"p1"};
  assert.equal(sentInSession(entry,"p2","alpha"),true);
  assert.equal(sentInSession(entry,"p1","other"),false);
  assert.equal(sentInSession(entry,"p1",undefined),false);
  assert.equal(sentInSession({...entry,sessionId:undefined},"p1","alpha"),true);
  assert.equal(sentInSession({...entry,source:"legacy"},"p1","alpha"),false);
  assert.equal(sentOnDay(new Date(2026,1,1,0,1).getTime(),"2026-02-01"),true);
  assert.equal(sentOnDay(0,"2026-02-01"),false);
  assert.equal(sentOnDay(0,""),true);
});

test("a portable export preserves boundaries, title, variables, pins and folder without sending project data or receipts",()=>{
  const row = {kind:"list",title:"Routine",prompts:["First\n---\n{{filename}}","Second"],folder:"Work",pinned:true};
  const source = {...row,id:"id",version:5,status:"done",runId:"private",project:{path:"/private",serverId:"secret"}};
  const bundle = exportPrompts([source]);
  assert.doesNotMatch(bundle,/secret|private|runId|status/);
  const target={path:"C:/test"};
  assert.deepEqual(importPrompts("\uFEFF"+bundle,target),[{...row,project:target}]);
  assert.deepEqual(importPrompts(bundle,null),[{...row,project:null}]);
  const invalid = item=>JSON.stringify({format:"made-prompts",version:1,items:[row,item]});
  for (const bad of [null,{...row,kind:"prompt"},{...row,prompts:[""]},{...row,prompts:["\x1b"]},{...row,folder:123}])
    assert.throws(()=>importPrompts(invalid(bad),target),/item 2/);
  assert.throws(()=>importPrompts("[]",target),/supported/);
  assert.throws(()=>importPrompts("not json",target),/valid/);
});
