import assert from "node:assert/strict";
import test from "node:test";
import {registerSurfaceActions, unregisterSurfaceActions} from "../src/lib/surface-actions.ts";
import {chatPromptText, promptSurface} from "../src/lib/menu/prompt-actions.ts";
import {promptMenu} from "../src/lib/menu/providers/prompts.ts";

function row(kind, terminalId, id, pinned) {
  const attrs = promptSurface(terminalId, kind, id, pinned);
  const data = Object.fromEntries(Object.entries(attrs).map(([k,v]) =>
    [k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v]));
  return {role: data.ctxSurface, id: data.ctxId, data};
}
const items = ctx => promptMenu(ctx).flatMap(group => group.items);
const get = (ctx, name) => items(ctx).find(entry => entry.id === "prompts." + name);

test("right-click uses the exact prompt and pane, including when a second panel is mounted", t => {
  const received = [];
  for (const pane of ["left", "right"]) {
    registerSurfaceActions("prompts:library:" + pane, {edit:id => received.push([pane,id])});
    t.after(() => unregisterSurfaceActions("prompts:library:" + pane));
  }
  const ctx = row("saved", "left", "saved-item", true);
  assert.equal(get(ctx, "pin").label, "Unpin");
  assert.ok(get(ctx, "delete").danger);
  assert.ok(get(ctx, "copy").unavailable.reason);
  const edit = get(ctx, "edit");
  assert.ok(!edit.unavailable);
  edit.run();
  assert.deepEqual(received, [["left", "saved-item"]]);
  unregisterSurfaceActions("prompts:library:left");
  edit.run();
  assert.equal(received.length, 1);
});

test("builder previews do not start an edit and moves respect boundaries", t => {
  const received = [];
  registerSurfaceActions("prompts:library:one", {edit: () => assert.fail()});
  registerSurfaceActions("prompts:builder:one", {
    togglePreview: id => received.push(id), up: () => assert.fail(), down: id => received.push(id)
  });
  t.after(() => { unregisterSurfaceActions("prompts:builder:one"); unregisterSurfaceActions("prompts:library:one"); });
  const ctx = row("builder", "one", "stable-row");
  ctx.data.ctxFirst = "1";
  assert.ok(get(ctx,"up").unavailable.reason);
  get(ctx,"up").run();
  assert.equal(get(ctx,"edit"), undefined);
  assert.equal(get(ctx,"togglePreview").label, "Expand prompt");
  get(ctx,"togglePreview").run();
  ctx.data.ctxPreview = "expanded";
  assert.equal(get(ctx,"togglePreview").label, "Collapse prompt");
  ctx.data.ctxPreview = "editing";
  assert.equal(get(ctx,"togglePreview").label, "Done editing");
  get(ctx,"down").run();
  assert.deepEqual(received, ["stable-row","stable-row"]);
  ctx.data.ctxLast = "1";
  assert.ok(get(ctx,"down").unavailable.reason);
});

test("background, lists and history expose only their own actions", () => {
  const actions = kind => items(row(kind, "pane", "abc")).map(item => item.id.slice("prompts.".length));
  assert.deepEqual(actions("panel"), ["new","saveDraft"]);
  assert.deepEqual(actions("sent"), ["insertSent","saveSent","copySent","deleteSent"]);
  assert.deepEqual(actions("list"), ["useList","edit","pin","copy","duplicate","move","delete"]);
  assert.ok(actions("saved").includes("insert"));
  assert.deepEqual(actions("unknown"), []);
});

test("chat save keeps full multiline user text, excludes generated memory and does not send raw text to the overlay", t => {
  const input = "@state Please check\n" + "Long message\n".repeat(90) + "last line";
  const trailer = "\n\n--- project memory (project, knowledge revision 12) ---\n\n### STATE.md — rev 2\n\nSensitive\n\n--- end project memory ---\n";
  const ctx = {role:"composer-chat", data:{ctxTerminalId:"pane"}, label:input + trailer};
  assert.deepEqual(items(ctx), []);
  let saved;
  registerSurfaceActions("prompts:library:pane", {saveChat: text => { saved = text; }});
  t.after(() => unregisterSurfaceActions("prompts:library:pane"));
  const save = get(ctx, "saveChat");
  assert.doesNotMatch(JSON.stringify(save), /Long message|Sensitive/);
  save.run();
  assert.equal(saved, input);
  assert.equal(chatPromptText(input), input);
  assert.equal(chatPromptText("Prompt list · Task 2 of 3 failed"), "Prompt list · Task 2 of 3 failed");
  assert.equal(chatPromptText(input + trailer.replaceAll("\n","\r\n")), input);
  assert.equal(chatPromptText("An example" + trailer), "An example" + trailer);
  for (const label of ["", "  ", "Prompt list · Task 2 of 3", "MQ-01234567-1-2 · Note 1\ninternal"]) {
    assert.deepEqual(items({...ctx, label}), []);
  }
});
