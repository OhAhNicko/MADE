import assert from "node:assert/strict";
import test from "node:test";
import { planProjectColors } from "../src/lib/tab-colors.ts";

const PALETTE = ["red", "orange", "green", "cyan", "purple", "pink", "white", "emerald", "coral", "sky", "lime"];
const tab = (workingDir, extra = {}) => ({ id: "tab-" + workingDir, name: workingDir, workingDir, layout: null, ...extra });

/** Commit a plan the way the store does, then plan again. */
function settle(tabs, stored) {
  const first = planProjectColors(tabs, stored, PALETTE);
  const committed = { ...stored };
  for (const [dir, id] of first.assigns) committed[dir] = id;
  return { first, committed, second: planProjectColors(tabs, committed, PALETTE) };
}

const worn = (tabs, colors) => tabs.map((t) => colors[t.workingDir.replace(/\\/g, "/")]);

// The state that froze the app: 16 remembered projects use every palette
// colour, nine are open, the ninth shares cyan with an open tab, and each
// "least used" colour is already worn by another open tab.
const remembered = {
  "/p/tv": "orange", "/p/wc": "emerald", "/p/evp": "green", "/p/made": "purple",
  "/p/podd": "cyan", "/p/invest": "sky", "/p/cs": "coral", "/p/ttm": "lime",
  "/remote/cs": "cyan",
  "/old/a": "lime", "/old/b": "red", "/old/c": "red", "/old/d": "pink",
  "/old/e": "pink", "/old/f": "white", "/old/g": "white",
};
const open = ["/p/tv", "/p/wc", "/p/evp", "/p/made", "/p/podd", "/p/invest", "/p/cs", "/p/ttm", "/remote/cs"].map((d) => tab(d));

test("a ninth open project settles after one commit when every colour is remembered", () => {
  const { first, committed, second } = settle(open, remembered);
  assert.deepEqual(first.assigns.map(([dir]) => dir), ["/remote/cs"]);
  assert.deepEqual(second.assigns, [], "a second pass must have nothing left to assign");
  const colours = worn(open, committed);
  assert.equal(new Set(colours).size, open.length, "open projects wear distinct colours");
  assert.equal(committed["/p/podd"], "cyan", "the first holder keeps its colour");
  assert.ok(["red", "pink", "white"].includes(committed["/remote/cs"]), "the newcomer takes a colour no open tab wears");
});

test("planning is pure, repeatable and paints in the same pass", () => {
  const before = structuredClone(remembered);
  const a = planProjectColors(open, remembered, PALETTE);
  const b = planProjectColors(open, remembered, PALETTE);
  assert.deepEqual(remembered, before);
  assert.deepEqual(a, b);
  assert.equal(a.colors["/remote/cs"], a.assigns[0][1]);
});

test("more open projects than colours ends with shared colours, never a loop", () => {
  const many = Array.from({ length: PALETTE.length + 3 }, (_, i) => tab("/many/" + i));
  const { committed, second } = settle(many, {});
  assert.deepEqual(second.assigns, []);
  const colours = worn(many, committed);
  assert.ok(colours.every((id) => PALETTE.includes(id)), "every project has a colour");
  assert.equal(new Set(colours).size, PALETTE.length, "the whole palette is used before any colour repeats");
});

test("duplicates among open tabs stay put once no colour is free", () => {
  const stored = Object.fromEntries(PALETTE.map((id, i) => ["/full/" + i, id]));
  stored["/full/extra"] = PALETTE[0];
  const tabs = Object.keys(stored).map((d) => tab(d));
  assert.deepEqual(planProjectColors(tabs, stored, PALETTE).assigns, []);
});

test("a project with no colour avoids open tabs even when hidden projects use the rest", () => {
  const stored = { "/a": "red", "/b": "orange", ...Object.fromEntries(PALETTE.slice(2).map((id) => ["/hidden/" + id, id])) };
  const { committed, second } = settle([tab("/a"), tab("/b"), tab("/new")], stored);
  assert.ok(!["red", "orange"].includes(committed["/new"]));
  assert.ok(PALETTE.includes(committed["/new"]));
  assert.deepEqual(second.assigns, []);
});

test("an explicit no-colour choice, unknown ids, system tabs and path spelling are respected", () => {
  const stored = { "/off": null, "/legacy": "teal", "C:/win/app": "red" };
  const tabs = [
    tab("/off"), tab("/legacy"), tab("C:\\win\\app"), tab("C:/win/app"),
    tab("", { isSettingsTab: true }), tab("/ignored", { isKanbanTab: true }),
  ];
  const plan = planProjectColors(tabs, stored, PALETTE);
  assert.deepEqual(plan.assigns, []);
  assert.equal(plan.colors["/off"], null);
  assert.equal(plan.colors["/legacy"], "teal");
  assert.equal(plan.colors["/ignored"], undefined);
});
