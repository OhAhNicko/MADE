import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { addClaudeSessionMarker } from "../src/lib/claude-session-marker.ts";
import { windowsClaudeStatusArgs } from "../src/lib/composer-models.ts";
import { sessionTitleReader } from "../src/lib/session-ownership.ts";

const marker = "made-a1b2c3d4-";
const sid = "12345678-1000-4010-9abc-123456789abc";
const event = { hook_event_name: "SessionStart", session_id: sid, source: "resume" };
const fixture = [
  event,
  { ...event, source: "clear", session_title: "private" },
  ...["startup", "fork", "compact"].map(source => ({ ...event, source })),
  { ...event, hook_event_name: "UserPromptSubmit" },
  { ...event, session_id: sid + "\x07" },
  { ...event, session_id: sid.slice(0, 29) },
  { ...event, session_id: "not-an-id" },
];

function command(backend) {
  const args = [];
  addClaudeSessionMarker(backend, args, marker);
  assert.equal(args[0], "--settings");
  return JSON.parse(args[1]).hooks.SessionStart[0].hooks[0].command;
}

test("Claude marker preserves statusLine, other hooks, flags and a positional prompt", () => {
  const settings = JSON.parse(windowsClaudeStatusArgs()[1]);
  const existing = { matcher: "startup", hooks: [{ type: "command", command: "example" }] };
  settings.hooks = { SessionStart: [existing], Stop: [existing] };
  const args = ["--model", "sonnet", "--settings", JSON.stringify(settings), "--", "my request"];
  addClaudeSessionMarker("windows", args, marker);
  const merged = JSON.parse(args[3]);
  assert.deepEqual(merged.statusLine, settings.statusLine);
  assert.deepEqual(merged.hooks.Stop, [existing]);
  assert.deepEqual(merged.hooks.SessionStart[0], existing);
  assert.equal(merged.hooks.SessionStart.length, 2);
  assert.equal(merged.hooks.SessionStart[1].matcher, "^(resume|clear)$");
  assert.deepEqual(args.slice(4), ["--", "my request"]);
  assert.equal(args.filter(it => it === "--settings").length, 1);
  const prompt = ["--", "--settings", "prompt"];
  addClaudeSessionMarker("wsl", prompt, marker);
  assert.deepEqual(prompt.slice(2), ["--", "--settings", "prompt"]);
});

test("unknown Claude settings and invalid marker tokens stay out of commands", () => {
  for (const raw of ["config.json", "[]", "null", '{"hooks":{"SessionStart":"other"}}']) {
    const args = ["--settings", raw];
    addClaudeSessionMarker("wsl", args, marker);
    assert.deepEqual(args, ["--settings", raw]);
  }
  for (const bad of ["made-';bad-", "made-1234567-", "made-abcdefg1-", ""]) {
    assert.throws(() => addClaudeSessionMarker("native", [], bad), /Invalid pane marker/);
  }
  assert.equal(command("native"), command("ssh"));
  assert.equal(command("wsl"), command("ssh"));
});

test("Claude hook emits only matching validated events to the PTY and nothing to Claude", t => {
  const windows = process.platform === "win32";
  const program = windows ? "wsl.exe" : "python3";
  const args = windows ? ["--exec", "python3"] : [];
  const options = { encoding: "utf8", windowsHide: true, timeout: 15000 };
  if (spawnSync(program, [...args, "--version"], options).status !== 0) return t.skip("POSIX Python unavailable");
  // The fake CLI owns the PTY. Its child receives piped stdio as a real
  // command hook would, so /dev/tty is the only route to the reader.
  const runner = [
    "import errno,json,os,pty,subprocess,sys",
    "cmd,events=json.load(sys.stdin)",
    "for event in events:",
    "    pid,fd=pty.fork()",
    "    if pid==0:",
    "        p=subprocess.run(cmd,shell=True,input=json.dumps(event).encode(),capture_output=True,timeout=4)",
    "        os._exit(int(bool(p.returncode or p.stdout or p.stderr)))",
    "    raw=b''",
    "    try:",
    "        while chunk:=os.read(fd,4096): raw+=chunk",
    "    except OSError as err:",
    "        if err.errno!=errno.EIO: raise",
    "    os.close(fd)",
    "    if os.waitpid(pid,0)[1]: raise RuntimeError('hook output leaked')",
    "    print(json.dumps(raw.decode()))",
  ].join("\n");
  const result = spawnSync(program, [...args, "-I", "-S", "-c", runner], {
    ...options, input: JSON.stringify([command("wsl"), fixture]),
  });
  assert.equal(result.status, 0, result.stderr);
  const titles = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const read = sessionTitleReader("claude", marker);
  assert.equal(titles.length, fixture.length);
  for (const [i, title] of titles.entries()) {
    if (i < 2) {
      assert.equal(read(new TextEncoder().encode(title)), sid);
      assert.ok(!title.includes("private"));
    } else assert.equal(title, "");
  }
});

test("Windows command validates the same events and restores the previous console title", t => {
  const raw = command("windows");
  assert.match(raw, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [a-zA-Z0-9+/=]+$/);
  const script = Buffer.from(raw.split(" ").at(-1), "base64").toString("utf16le");
  assert.match(script, /\[Console\]::Title=\$title/);
  if (process.platform !== "win32") return;
  // Simulate the title property without changing the test runner's console.
  const testScript = [
    "$cases=[Console]::In.ReadToEnd()|ConvertFrom-Json",
    "foreach($case in $cases){",
    "$mockTitle='old';$captured='none'",
    script.replace("[Console]::In.ReadToEnd()|ConvertFrom-Json", "$case")
      .replaceAll("[Console]::Title", "$mockTitle")
      .replace("Start-Sleep -Milliseconds 60", "$captured=$mockTitle"),
    "if($mockTitle -cne 'old'){throw 'Title not restored'}",
    "Write-Output $captured",
    "}",
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(testScript, "utf16le").toString("base64")],
    { input: JSON.stringify(fixture), encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), fixture.map((_, i) => i < 2 ? marker + sid : "none"));
});
