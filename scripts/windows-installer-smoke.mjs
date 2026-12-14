// Run on Windows after building made-knowledge-mcp and the Tauri NSIS tools.
// This compiles a private, silent NSIS fixture. It never runs the MADE setup,
// touches the registry, or looks for processes outside this temporary folder.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw Error("Run this smoke test with Windows Node.");
const root = fileURLToPath(new URL("../", import.meta.url));
const helper = "made-knowledge-mcp.exe";
const source = ["debug", "release"].map(profile =>
  path.join(root, "src-tauri", "target", profile, helper)).find(file => fs.existsSync(file));
assert.ok(source, "Build made-knowledge-mcp first");
const compiler = path.join(process.env.LOCALAPPDATA, "tauri", "NSIS", "makensis.exe");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "made-update-test-"));
const installed = path.join(dir, helper);
const backup = installed + ".made-update-1.old";
const secondBackup = installed + ".made-update-2.old";
const next = "new helper bytes";
const run = (...args) => execFileSync(path.join(dir, "test.exe"), args, {
  cwd: dir, windowsHide: true, timeout: 15000,
});
let child;
try {
  fs.copyFileSync(path.join(root, "src-tauri/installer-assets/installer-hooks.nsh"), path.join(dir, "hooks.nsh"));
  fs.writeFileSync(path.join(dir, "next.txt"), next);
  fs.writeFileSync(path.join(dir, "test.nsi"), [
    'Unicode true',
    'Name "MADE installer smoke"',
    'OutFile "test.exe"',
    'RequestExecutionLevel user',
    'SilentInstall silent',
    '!include "FileFunc.nsh"',
    '!define MAINBINARYNAME "fixture"',
    '!define PRODUCTNAME "fixture"',
    '!macro CheckIfAppIsRunning executableName productName',
    '  ${GetOptions} $CMDLINE "/CANCEL" $1',
    '  IfErrors +2',
    '  Abort',
    '!macroend',
    '!include "hooks.nsh"',
    'Section',
    '  StrCpy $INSTDIR "$EXEDIR"',
    '  SetOutPath "$INSTDIR"',
    '  !insertmacro NSIS_HOOK_PREINSTALL',
    '  ${GetOptions} $CMDLINE "/FAIL" $1',
    '  IfErrors +2',
    '  Abort',
    '  File /oname=made-knowledge-mcp.exe "next.txt"',
    '  !insertmacro NSIS_HOOK_POSTINSTALL',
    'SectionEnd',
  ].join("\r\n"));
  execFileSync(compiler, ["/V2", "test.nsi"], { cwd: dir, windowsHide: true });
  run();
  assert.equal(fs.readFileSync(installed, "utf8"), next);
  fs.writeFileSync(installed, "unlocked");
  run("/UPDATE");
  assert.equal(fs.readFileSync(installed, "utf8"), next);
  assert.ok(!fs.existsSync(backup));
  console.log("Fresh and unlocked installs passed");

  fs.copyFileSync(source, installed);
  const old = fs.readFileSync(installed);
  child = spawn(installed, ["--agent", "codex", "--endpoint", path.join(dir, "offline.json")], {
    cwd: dir, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
  });
  await once(child, "spawn");
  assert.throws(() => fs.closeSync(fs.openSync(installed, "r+")), { code: "EBUSY" });
  for (const reason of ["/CANCEL", "/FAIL"]) {
    assert.throws(() => run(reason), error => error.status === 2);
    assert.deepEqual(fs.readFileSync(installed), old);
    assert.ok(!fs.existsSync(backup));
  }
  console.log("Cancellation and pre-extraction failure passed");

  fs.writeFileSync(backup, "prior installer backup", { flag: "wx" });
  run("/P", "/UPDATE");
  assert.equal(process.kill(child.pid, 0), true, "the running helper survived the update");
  assert.equal(fs.readFileSync(installed, "utf8"), next);
  assert.ok(!fs.existsSync(backup), "an unlocked older backup is collected");
  assert.deepEqual(fs.readFileSync(secondBackup), old);
  console.log("Locked upgrade passed, original helper still running");
  const exit = once(child, "exit");
  child.stdin.end();
  await exit;
  run("/UPDATE");
  assert.ok(!fs.existsSync(secondBackup));
  console.log("Cleanup after the old helper exited passed");
} finally {
  if (child && child.exitCode === null) child.stdin.end();
  // Only test-created filenames inside this run's unique directory.
  for (const file of [helper, path.basename(backup), path.basename(secondBackup), "test.exe", "test.nsi", "hooks.nsh", "next.txt"]) {
    const target = path.join(dir, file);
    try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch { /* still mapped */ }
  }
  try { fs.rmdirSync(dir); } catch { console.warn("Test files still in", dir); }
}
