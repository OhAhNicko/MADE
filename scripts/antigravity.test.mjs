import test from "node:test";
import assert from "node:assert/strict";
import { migrateAntigravity } from "../src/lib/migrate-antigravity.ts";
import { extractSessionResumeId, getResumeFlag, supportsSessionResume } from "../src/lib/session-resume.ts";

const oldPane = () => ({
  type: "terminal", terminalId: "third", terminalType: "gemini", sessionResumeId: "retired",
  cwd: "/home/gemini/my project", renderer: "native",
});

test("saved workspaces, hibernated panes, quick-open and named layouts start fresh", () => {
  const other = { type: "terminal", terminalType: "codex", sessionResumeId: "keep" };
  const state = {
    tabs: [{ isHibernated: true, layout: { type: "split", children: [oldPane(), other] } }],
    recentProjects: [{ lastLayout: oldPane(), lastTemplate: { slotTypes: ["gemini", "shell", "claude"] } }],
    launchConfigs: [{ terminalTypes: { third: "gemini" }, layout: { ...oldPane(), terminalType: undefined } }],
    aiTimeBursts: [{ cli: "gemini", durationMs: 2000 }],
    tasks: [{ agentType: "gemini", command: "echo gemini" }],
    jiraCli: "gemini", jiraGeminiModel: "pro", cliYolo: { gemini: true, claude: true },
    cliFontFamilies: { gemini: "Test" }, cliFontSizes: { gemini: 13, agy: 14 },
    servers: [{ detectedCliShells: { cli: { claude: "bash" } } }],
    projectSessions: { "/home": [{ type: "gemini", id: "retired", name: "Original" }, { type: "codex", id: "keep" }] },
  };
  migrateAntigravity(state);
  for (const pane of [state.tabs[0].layout.children[0], state.recentProjects[0].lastLayout, state.launchConfigs[0].layout]) {
    assert.equal(pane.terminalType, "agy");
    assert.equal(pane.sessionResumeId, undefined);
    assert.equal(pane.cwd, "/home/gemini/my project");
    assert.equal(pane.renderer, "native");
  }
  assert.equal(other.sessionResumeId, "keep");
  assert.deepEqual(state.recentProjects[0].lastTemplate.slotTypes, ["agy", "shell", "claude"]);
  assert.equal(state.launchConfigs[0].terminalTypes.third, "agy");
  assert.deepEqual(state.tasks[0], { agentType: "agy", command: "echo gemini" });
  assert.equal(state.jiraCli, "agy");
  assert.deepEqual(state.aiTimeBursts, [{ cli: "retired", durationMs: 2000 }]);
  assert.equal(state.jiraGeminiModel, undefined);
  assert.deepEqual(state.cliYolo, { claude: true });
  assert.deepEqual(state.cliFontFamilies, { agy: "Test" });
  assert.deepEqual(state.cliFontSizes, { agy: 14 });
  assert.equal(state.servers[0].detectedCliShells, undefined);
  assert.equal(state.retiredSessions["/home"][0].name, "Original");
  assert.deepEqual(state.projectSessions["/home"], [{ type: "codex", id: "keep" }]);

  state.servers[0].detectedCliShells = { cli: { agy: "bash" } };
  state.tabs[0].layout.children[0].sessionResumeId = "current";
  const updated = structuredClone(state);
  migrateAntigravity(state);
  assert.deepEqual(state, updated);
});

test("only Antigravity conversation hints are resumable in an Antigravity pane", () => {
  const id = "e07ee464-f154-4cff-bdd4-ec006a8007dc";
  assert.equal(supportsSessionResume("gemini"), false);
  assert.equal(extractSessionResumeId("gemini --resume " + id, "agy"), undefined);
  for (const flag of ["-r", "--resume", "--conversation"]) {
    assert.equal(extractSessionResumeId("agy " + flag + " " + id, "agy"), id);
  }
  assert.equal(getResumeFlag("agy", id), "--conversation " + id);
});
