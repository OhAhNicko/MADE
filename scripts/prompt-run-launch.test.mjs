import assert from "node:assert/strict";
import test from "node:test";
import {
  finishPromptSpawn, parkPromptSpawn, planPromptSpawn, promptSpawn,
} from "../src/lib/prompt-run-spawn.ts";
import { validSessionId } from "../src/lib/session-ownership.ts";
import { generateTabId } from "../src/lib/layout-utils.ts";

const source = crypto.randomUUID();
const cwd = "/home/test/worktree";
const request = {
  runId: crypto.randomUUID(), terminalId: "source", cli: "codex", backend: "wsl",
  path: "\\\\wsl.localhost\\Ubuntu\\home\\test\\worktree",
  sourcePath: "\\\\wsl.localhost\\Ubuntu\\home\\test\\project",
  permission: "auto", sessionId: source, model: { id: "gpt-demo", effort: "high" },
};

test("rapid source and worktree launches keep restored and sibling tab ids distinct", () => {
  const tabs = [{id: "tab-1000"}, {id: "tab-1002"}];
  for (let n = 0; n < 8; n++) tabs.push({id: generateTabId(tabs,1000)});
  assert.equal(new Set(tabs.map(tab => tab.id)).size, tabs.length);
  assert.equal(tabs[2].id,"tab-1001");
  assert.equal(tabs[3].id,"tab-1003");
});

test("a new worktree forks only an exact source and never resumes the parent", () => {
  const codex = planPromptSpawn(request, cwd, source);
  assert.deepEqual(codex.forkArgs, ["fork", "--cd", cwd, source]);
  assert.equal(codex.assignedId, undefined);
  assert.deepEqual(codex.modelArgs, ["-m", "gpt-demo", "-c", "model_reasoning_effort=high"]);
  const claude = planPromptSpawn({...request, cli:"claude", permission:"full",
    model:{id:"sonnet",effort:"medium"}},cwd,source);
  assert.ok(validSessionId(claude.assignedId));
  assert.notEqual(claude.assignedId,source);
  assert.deepEqual(claude.forkArgs,["--resume",source,"--fork-session","--session-id",claude.assignedId]);
  assert.equal(claude.permission,"full");
  assert.deepEqual(claude.modelArgs,["--model","sonnet","--effort","medium"]);
  const agy = planPromptSpawn({...request, cli:"agy", model:{id:"neon-xhigh",effort:"xhigh"}}, cwd, source);
  assert.deepEqual(agy.forkArgs,[]);
  assert.deepEqual(agy.modelArgs,["--model","neon-xhigh","--effort","xhigh"]);
  for (const id of [undefined, crypto.randomUUID(), "--last"]) {
    assert.deepEqual(planPromptSpawn(request,cwd,id).forkArgs,[]);
  }
  assert.deepEqual(planPromptSpawn({...request,sessionId:"--last"},cwd,"--last").forkArgs,[]);
  for (const path of ["C:/project/worktree", "C:/user & team/worktree"]) {
    const plan = planPromptSpawn({...request, backend:"windows",sourcePath:"C:/project",path},path,source);
    assert.deepEqual(plan.forkArgs, ["fork","--cd",path.includes("&") ? "." : path,source]);
  }
});

test("launch intents never apply to a different pane, folder, backend or CLI", () => {
  const plan = planPromptSpawn(request,cwd,source);
  const {path,cli,backend} = request;
  parkPromptSpawn("child", plan);
  assert.equal(promptSpawn("source",path,cli,backend),undefined);
  assert.equal(promptSpawn("child",path,cli,backend),plan);
  finishPromptSpawn("child");
  assert.equal(promptSpawn("child",path,cli,backend),undefined);
  for (const args of [[request.sourcePath,cli,backend],[path,"claude",backend],[path,cli,"windows"]]) {
    parkPromptSpawn("child",plan);
    assert.equal(promptSpawn("child",...args),undefined);
    assert.equal(promptSpawn("child",path,cli,backend),undefined);
  }
});

test("an isolated launch needs a different absolute directory, eligible CLI, and explicit launch mode", () => {
  for (const change of [{path:""}, {path:"."}, {path:"/tmp/../project"}, {path:request.sourcePath},
    {backend:"windows",sourcePath:"C:/Demo",path:"c:\\demo\\"}, {backend:"windows",path:"//share/folder/tree"}, {backend:"ssh"},
    {runId:"anything"}, {cli:"shell"}, {permission:"ask"}, {permission:undefined}]) {
    assert.throws(()=>planPromptSpawn({...request,...change},cwd,source));
  }
  assert.deepEqual(planPromptSpawn({...request, model:{id:"--command"}},cwd).modelArgs,[]);
});
