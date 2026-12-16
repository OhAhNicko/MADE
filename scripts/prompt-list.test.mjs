import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { allowsPromptList, launchPermission } from "../src/lib/composer-permissions.ts";
import { appendPrompts, editablePrompts, listError, parsePromptList, splitPrompts } from "../src/lib/prompt-list.ts";

test("the downloadable Markdown template imports as three formatted prompts", () => {
  const source = readFileSync(new URL("../src/lib/prompt-list-template.md", import.meta.url), "utf8");
  assert.equal(listError(source), "");
  assert.match(source, /^—$/m);
  assert.match(source, /^---$/m);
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

test("a lone hyphen separates prompts without splitting bullets, inline hyphens or double hyphens", () => {
  const source = "\ufeff-\r\n# First\r\n- Keep this\r\n- [ ] And this\r\n \t- \r\n-\r\nA - B\r\n--\r\nC\r\n—\r\nD\r\n---\r\nE\r\n-";
  assert.deepEqual(splitPrompts(source), ["# First\n- Keep this\n- [ ] And this", "A - B\n--\nC", "D", "E"]);
  assert.deepEqual(splitPrompts("One\n-\nTwo"), ["One", "Two"]);
});

test("blank rows split simple lists, while one newline continues the same prompt", () => {
  const source = "\n\nOne — inline\r\n- detail\r\n \t\r\n\r\nTwo\r\rThree\n\n";
  assert.deepEqual(parsePromptList(source), { explicit: false, prompts: ["One — inline\n- detail", "Two", "Three"] });
  assert.deepEqual(splitPrompts("\n \n\t\n"), []);
});

test("any explicit divider preserves paragraphs on both sides, including before the first divider", () => {
  const one = "# One\n\n- Detail\n- More";
  const two = "Two\n\nMore context";
  for (const separator of ["-", "---", "—"]) {
    assert.deepEqual(parsePromptList([one, separator, two].join("\n\n")), { explicit: true, prompts: [one, two] });
    assert.deepEqual(splitPrompts(one + "\n" + separator), [one]);
  }
});

test("fenced code cannot split the list or switch it to explicit mode", () => {
  const code = "Example\n```md\n---\n\n—\n```";
  assert.deepEqual(splitPrompts(code + "\n\nNext"), [code, "Next"]);
});

test("Add prompt, Markdown append and reusing a single item retain existing boundaries", () => {
  const draft = "One\n\nTwo";
  const file = "# Three\n\n- Details\n—\nFour";
  assert.deepEqual(splitPrompts(appendPrompts(draft) + "Three"), ["One", "Two", "Three"]);
  assert.deepEqual(splitPrompts(appendPrompts(draft, file)), ["One", "Two", "# Three\n\n- Details", "Four"]);
  assert.deepEqual(splitPrompts(appendPrompts(file, draft)), ["# Three\n\n- Details", "Four", "One", "Two"]);
  assert.equal(appendPrompts("", file), file);
  assert.deepEqual(splitPrompts(editablePrompts([draft])), [draft]);
});

test("Markdown samples can contain literal separators and shorter nested fences", () => {
  for (const fence of ["````", "~~~~"]) {
    const sample = ["Example", fence + "md", fence.slice(1), "-", "---", "—", fence].join("\n");
    assert.deepEqual(splitPrompts(sample + "\n---\nNext"), [sample, "Next"]);
  }
});

test("Google Docs em dashes work alone or alongside Markdown dividers", () => {
  const source = "\ufeff—\r\nFirst — keep this\r\n\r\n \u00a0—\t\r\n\r\nSecond\r\n---\r\nThird\r\n—";
  assert.deepEqual(splitPrompts(source), ["First — keep this", "Second", "Third"]);
  assert.deepEqual(splitPrompts("One\n—\nTwo"), ["One", "Two"]);
  assert.deepEqual(splitPrompts("—\n---\n—"), []);
  assert.deepEqual(splitPrompts("One\n–\n——\nTwo"), ["One\n–\n——\nTwo"]);
});

test("refuses control sequences and oversized imports, accepts ordinary Unicode", () => {
  for (const value of ["\x1b[201~", "\u009b201~", "a\0b", "abc\x03", "å".repeat(32769)])
    assert.ok(listError(value));
  assert.equal(listError("Ändra\tfilen\r\n---\n第二"), "");
});
