import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { allowsPromptList, launchPermission } from "../src/lib/composer-permissions.ts";
import { listError, splitPrompts } from "../src/lib/prompt-list.ts";

test("the downloadable Markdown template imports as three formatted prompts", () => {
  const source = readFileSync(new URL("../src/lib/prompt-list-template.md", import.meta.url), "utf8");
  assert.equal(listError(source), "");
  const prompts = splitPrompts(source);
  assert.deepEqual(prompts.map(text => text.split("\n")[0]), [
    "# Fix search field", "# Add keyboard shortcuts", "# Improve the empty project screen",
  ]);
  assert.match(prompts[0], /## Requirements\n- Preserve focus while typing\./);
  assert.ok(prompts[1].includes("- [ ] Works across all panes."));
  assert.ok(prompts[2].includes("3. Display recent projects."));
});

test("lists require an explicit Auto or Full launch, including on SSH", () => {
  for (const mode of [undefined, "ask", "unknown", null]) assert.equal(allowsPromptList(mode), false);
  for (const cli of ["codex", "claude", "agy"]) {
    const options = { globalYolo: true, remote: true, ticket: false };
    assert.equal(allowsPromptList(launchPermission(cli, options)), false);
    for (const override of ["ask", "auto", "full"]) {
      assert.equal(allowsPromptList(launchPermission(cli, { ...options, override })), override !== "ask");
    }
  }
});

test("standalone separators handle BOM, Windows, blank items and repeated prompts", () => {
  assert.deepEqual(splitPrompts("\ufeff---\r\n First --- inline\r\nnext\r\n  --- \t\r\n---\r\nagain\r---\ragain\r---"),
    ["First --- inline\nnext", "again", "again"]);
  assert.deepEqual(splitPrompts(" \n---\n\n---"), []);
  assert.deepEqual(splitPrompts("a\n----\nb"), ["a\n----\nb"]);
});

test("Markdown samples can contain literal separators and shorter nested fences", () => {
  for (const fence of ["````", "~~~~"]) {
    const sample = ["Example", fence + "md", fence.slice(1), "---", fence].join("\n");
    assert.deepEqual(splitPrompts(sample + "\n---\nNext"), [sample, "Next"]);
  }
});

test("refuses control sequences and oversized imports, accepts ordinary Unicode", () => {
  for (const value of ["\x1b[201~", "\u009b201~", "a\0b", "abc\x03", "å".repeat(32769)])
    assert.ok(listError(value));
  assert.equal(listError("Ändra\tfilen\r\n---\n第二"), "");
});
