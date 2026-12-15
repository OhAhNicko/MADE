import test from "node:test";
import assert from "node:assert/strict";
import { catalogKey, createCatalog, modelCatalog } from "../src/lib/composer-catalog.ts";
import { agySelection } from "../src/lib/agy-models.ts";

const wsl = {backend:"wsl",distro:"Ubuntu"};
const codex = (...ids) => ({
  models: ids.map(id => ({id, name:id, efforts:["medium","ultra"], defaultEffort:"medium", fast:true})),
  cached:false,
});

function storage(t) {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:key=>values.get(key) ?? null,
    setItem:(key,value)=>values.set(key,value),
    removeItem:key=>values.delete(key),
  }});
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,"localStorage",original);
    else delete globalThis.localStorage;
  });
  return values;
}

test("fresh app immediately shows the saved Antigravity list and rechecks the CLI",async t=>{
  const saved=storage(t);
  const old=createCatalog("agy",wsl);
  await old.refresh(async()=>[
    {id:"gemini-4-neon-high",name:"Gemini 4 Neon (High)",private:"sensitive"},
    {id:"gemini-4-neon-xhigh",name:"Gemini 4 Neon (XHigh)"},
    {id:"gemini-pro-orchestrator",name:"Orchestrator (Carbon)"},
  ]);
  assert.doesNotMatch([...saved.values()][0],/sensitive/);
  const fresh=createCatalog("agy",wsl);
  const initial=fresh.snapshot();
  assert.equal(initial.cached,true);
  assert.deepEqual(initial.models.map(m=>m.name),["Gemini 4 Neon","Orchestrator (Carbon)"]);
  assert.equal(agySelection(initial.models[0],"xhigh").id,"gemini-4-neon-xhigh");
  let finish;
  const reading=fresh.refresh(()=>new Promise(resolve=>{finish=resolve}));
  assert.equal(fresh.snapshot().loading,true);
  assert.equal(fresh.snapshot().models,initial.models);
  finish([{id:"gemini-4-carbon-medium",name:"Gemini 4 Carbon (Medium)"}]);
  await reading;
  assert.equal(fresh.snapshot().cached,false);
  assert.deepEqual(fresh.snapshot().models.map(m=>m.name),["Gemini 4 Carbon"]);
});

test("split panes share a single warm-up and an explicit refresh bypasses the warm interval",async t=>{
  storage(t);
  const a=modelCatalog("codex",wsl), b=modelCatalog("codex",{...wsl});
  assert.equal(a,b);
  let calls=0;
  const load=async()=>{calls++;return codex("astra")};
  const seen=[];
  const unsubscribe=b.subscribe(()=>seen.push(b.snapshot().loading));
  await Promise.all([a.refresh(load),b.refresh(load,true)]);
  await b.refresh(load);
  unsubscribe();
  assert.deepEqual(seen,[true,false]);
  assert.equal(calls,1);
  await b.refresh(load,true);
  assert.equal(calls,2);
  assert.equal(a.snapshot().models[0].fast,true);
});

test("an offline or partial Codex fallback cannot replace a live list on disk",async t=>{
  const values=storage(t);
  const fresh=createCatalog("codex",wsl);
  await fresh.refresh(async()=>codex("astra","luna","terra"));
  const key=catalogKey("codex",wsl);
  const saved=values.get(key);
  const restored=createCatalog("codex",wsl);
  await restored.refresh(async()=>({...codex("luna"),cached:true}));
  assert.equal(restored.snapshot().models.length,3);
  assert.equal(restored.snapshot().cached,true);
  await restored.refresh(async()=>{throw Error("offline")});
  assert.equal(restored.snapshot().models.length,3);
  assert.equal(values.get(key),saved);
  await restored.refresh(async()=>codex("luna"));
  assert.equal(restored.snapshot().models.length,1);
  await restored.refresh(async()=>codex(),true);
  assert.equal(restored.snapshot().models.length,0);
  assert.equal(values.has(key),false);
});

test("catalogs stay scoped to the provider and backend and SSH metadata stays in memory",async t=>{
  const values=storage(t);
  await createCatalog("codex",wsl).refresh(async()=>codex("astra"));
  assert.equal(createCatalog("agy",wsl).snapshot().models.length,0);
  for (const target of [{backend:"windows"},{backend:"native"},{backend:"wsl",distro:"Debian"}])
    assert.equal(createCatalog("codex",target).snapshot().models.length,0);
  const remote={backend:"ssh",host:"host",username:"user",identityFile:"private-key"};
  for (const target of [remote,{backend:"wsl",distro:null}]) {
    const scoped=modelCatalog("codex",target);
    await scoped.refresh(async()=>codex("local-only"));
    assert.equal(catalogKey("codex",target),undefined);
    assert.equal(createCatalog("codex",target).snapshot().models.length,0);
  }
  assert.equal(modelCatalog("codex",{...remote,host:"different"}).snapshot().models.length,0);
  assert.equal(values.size,1);
});

test("a sign-in during a request discards any late result for the old account",async t=>{
  storage(t);
  const entry=createCatalog("codex",wsl);
  let finish;
  const old=entry.refresh(()=>new Promise(resolve=>{finish=resolve}));
  entry.invalidate();
  await entry.refresh(async()=>codex("new"));
  finish(codex("old"));
  await old;
  assert.equal(entry.snapshot().models[0].id,"new");
  assert.equal(createCatalog("codex",wsl).snapshot().models[0].id,"new");
});

test("invalid or expired snapshots cannot supply launch arguments",async t=>{
  const saved=storage(t);
  const key=catalogKey("codex",wsl);
  for(const raw of ["{",JSON.stringify({at:0,entries:codex("old").models}),
      JSON.stringify({at:Date.now(),entries:[{id:"bad;id",name:"Bad"}]})]) {
    saved.set(key,raw);
    assert.deepEqual(createCatalog("codex",wsl).snapshot().models,[]);
  }
  saved.set(key,JSON.stringify({at:Date.now(),entries:[{id:"safe",name:"Safe",efforts:["high","--bad"],
    defaultEffort:"--bad",args:["--something"],fast:"true"}]}));
  assert.deepEqual(createCatalog("codex",wsl).snapshot().models,
    [{id:"safe",name:"Safe",efforts:["high"],defaultEffort:undefined,fast:false}]);
});
