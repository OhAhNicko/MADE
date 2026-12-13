import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteProject } from "../src/lib/remote-project.ts";

async function scaffold(t, singleSource, agentsTemplate = null) {
  const files = new Map();
  globalThis.window = {
    __TAURI_INTERNALS__: {
      async invoke(cmd, args) {
        if (cmd === "ssh_mkdir") return;
        if (cmd === "read_file") return "Template: " + args.path;
        assert.equal(cmd, "ssh_write_file");
        files.set(args.path, args);
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  await createRemoteProject({ host: "test.invalid", username: "test" }, "/work", [
    { role: "claude", filename: "CLAUDE.md", source: "claude.md" },
    { role: "agents", filename: "AGENTS.md", source: agentsTemplate },
    { role: "custom", filename: "README.md", source: "readme.md" },
  ], singleSource);
  return files;
}

test("SSH pointer mode creates missing AGENTS.md and preserves existing instructions", async (t) => {
  const files = await scaffold(t, true);
  assert.equal(files.get("/work/AGENTS.md").content, "");
  assert.equal(files.get("/work/AGENTS.md").preserveExisting, true);
  assert.ok(files.get("/work/CLAUDE.md").content.includes("[AGENTS.md](./AGENTS.md)"));
  assert.equal(files.get("/work/README.md").content, "Template: readme.md");
});

test("SSH pointer mode still copies an optional AGENTS.md template", async (t) => {
  const files = await scaffold(t, true, "agents.md");
  assert.equal(files.get("/work/AGENTS.md").content, "Template: agents.md");
  assert.equal(files.get("/work/AGENTS.md").preserveExisting, false);
});

test("independent files keep their templates outside pointer mode", async (t) => {
  const files = await scaffold(t, false);
  assert.equal(files.get("/work/CLAUDE.md").content, "Template: claude.md");
  assert.equal(files.size, 3);
});
