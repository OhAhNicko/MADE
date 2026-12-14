import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseAgyReading, agyTitleCommand } from "../src/lib/agy-meter.ts";
import { addSessionTitleArgs, sessionTitleReader, watchSessionTitle } from "../src/lib/session-ownership.ts";

const marker = "made-fixture-";
const sid = "12345678-1000-4010-9abc-123456789abc";
const other = "12345678-1000-4010-9abc-123456789abd";
const bytes = data => new TextEncoder().encode(data);
const payload = (id, percent = 12) => marker + id + JSON.stringify([
  "Gemini", "medium", 1000000, percent, null, [["gemini-weekly", 0.9]],
]);
const title = (id, percent) => "\x1b]0;" + payload(id, percent) + "\x07";

test("the actual per-launch title command forwards only meter and identity fields", t => {
  const windows = process.platform === "win32";
  const py = windows ? "python" : "python3";
  if (spawnSync(py, ["--version"]).status !== 0) return t.skip("Python unavailable");
  const args = ["--settings", '{"toolPermission":"request-review"}'];
  addSessionTitleArgs("agy", windows ? "windows" : "wsl", args, marker);
  assert.equal(args.length, 2);
  const settings = JSON.parse(args[1]);
  assert.equal(settings.toolPermission, "request-review");
  const state = {
    conversation_id: "", email: "private@example.test", cwd: "/private",
    conversation_title: "private", transcript_path: "/private/log",
    model: { id: "Gemini 4 Argon (Medium)", effort: "medium" },
    context_window: { context_window_size: 1048576, used_percentage: 0, current_usage: null },
    quota: {
      "gemini-weekly": { remaining_fraction: 0.9378 },
      "gemini-5h": { remaining_fraction: 0.25, reset_in_seconds: 321 },
      "3p-weekly": { remaining_fraction: 0.5 },
      "3p-5h": { remaining_fraction: 0.5, disabled: true },
    },
  };
  const samples = [];
  const read = sessionTitleReader("agy", marker, value => samples.push(value));
  for (const id of ["", sid]) {
    const result = spawnSync(settings.title.command, {
      shell: true, input: JSON.stringify({ ...state, conversation_id: id }), encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private|3p-5h/);
    assert.equal(read(bytes("\x1b]2;" + result.stdout.trim() + "\x1b\\")), id || undefined);
  }
  assert.equal(samples.length, 2);
  assert.deepEqual(samples[0], {
    model: state.model, window: 1048576, remaining: 1048576, percentLeft: 100,
    rateLimitWeekly: 6.22, rateLimitFiveHour: 75,
  });
  assert.throws(() => agyTitleCommand("wsl", "made-';bad-"));
});

test("quotas honor active model groups, expiration, counts and unlabelled pools", () => {
  const read = (model, buckets) => parseAgyReading(JSON.stringify([model, null, 0, null, null, buckets]));
  assert.deepEqual(read(null, [["gemini", 0.81]]), { rateLimitPool: 19 });
  assert.deepEqual(read("Claude", [["3p-weekly", 0], ["gemini-weekly", 1]]),
    { model: { id: "Claude" }, rateLimitWeekly: 100 });
  assert.deepEqual(read("Gemini", [["3p-weekly", 0.34]]), { model: { id: "Gemini" } });
  assert.deepEqual(read(null, [["gemini-weekly", 1], ["3p-5h", 0.5]]), {});
  assert.deepEqual(read(null, [["gemini-5h", 1.1], ["gemini-weekly", null]]), {});
  assert.deepEqual(read(null, [["gemini-weekly", 0.5, "2000-01-01T00:00:00Z"], ["gemini-5h", 0, null, 0]]), {});
  assert.deepEqual(read(null, [["gemini-weekly", 1]]), { rateLimitWeekly: 0 });
});

test("fresh readings survive fragmented titles, binding and subsequent turns", async () => {
  const samples = [], assigned = [];
  let lookups = 0;
  const tracker = watchSessionTitle("agy", marker, async () => {
    lookups++;
    return [{ sessionId: sid }];
  }, id => assigned.push(id), 0, value => samples.push(value));
  tracker.feed(bytes(payload(sid) + "\x1b]0;made-stale-" + sid + "\x07"));
  tracker.feed(bytes(title("", 0)));
  assert.equal(samples.length, 1);
  assert.equal(samples[0].remaining, 1000000);
  assert.equal(lookups, 0);
  for (const byte of bytes(title(sid))) tracker.feed(Uint8Array.of(byte));
  await sleep(10);
  tracker.feed(bytes(title(sid, 19) + title(sid, 22) + title(other, 50)));
  tracker.stop();
  tracker.feed(bytes(title(sid, 44)));
  assert.deepEqual(assigned, [sid]);
  assert.equal(lookups, 1);
  assert.deepEqual(samples.map(s => s.percentLeft), [100, 88, 81, 78]);
});

test("a resumed pane reports only the chosen conversation and never rebinds", async () => {
  const samples = [];
  let calls = 0;
  const tracker = watchSessionTitle("agy", marker, async () => { calls++; return []; },
    () => calls++, 0, value => samples.push(value), sid);
  tracker.feed(bytes(title("") + title(other) + title(sid, 40)));
  await sleep(10);
  tracker.stop();
  assert.equal(calls, 0);
  assert.deepEqual(samples.map(s => s.remaining), [600000]);
});
