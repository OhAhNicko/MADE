import type { TerminalBackend } from "../types";

const uuid = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";

// SessionStart stdout becomes context for Claude. Send only the validated
// identifier to the controlling terminal and keep the hook silent on error.
function markerCommand(backend: TerminalBackend, marker: string) {
  if (backend !== "windows") {
    const script = [
      "import json,re,sys",
      "event=json.load(sys.stdin)",
      "sid=event.get(\"session_id\")",
      "if event.get(\"hook_event_name\")==\"SessionStart\" and event.get(\"source\") in (\"resume\",\"clear\") and isinstance(sid,str) and re.fullmatch(\"" + uuid + "\",sid):",
      "    with open(\"/dev/tty\",\"wb\",buffering=0) as tty:",
      // Save and restore the window title on terminals with a title stack.
      "        tty.write(b\"\\x1b[22;2t\\x1b]2;" + marker + "\"+sid.encode(\"ascii\")+b\"\\x07\\x1b[23;2t\")",
    ].join("\n");
    return "python3 -I -S -c '" + script + "' >/dev/null 2>&1 || :";
  }

  // ConPTY translates console title changes to OSC even with piped stdio.
  // Leave enough time for a frame, then restore only if Claude has not
  // already written a newer title. Encode the fixed script as UTF-16LE.
  const script = [
    "try {",
    "$ErrorActionPreference='Stop'",
    "$payload=[Console]::In.ReadToEnd()|ConvertFrom-Json",
    "$sid=$payload.session_id",
    "if($payload.hook_event_name -ceq 'SessionStart' -and @('resume','clear') -ccontains $payload.source -and $sid -is [string] -and $sid -cmatch '\\A" + uuid + "\\z'){",
    "$title='" + marker + "'+$sid",
    "$old=$null;try{$old=[Console]::Title}catch{}",
    "[Console]::Title=$title",
    "Start-Sleep -Milliseconds 60",
    "if($null -ne $old -and [Console]::Title -ceq $title){[Console]::Title=$old}",
    "}",
    "}catch{}",
  ].join("\n");
  return "powershell.exe -NoProfile -NonInteractive -EncodedCommand " +
    btoa(Array.from(script, ch => ch + "\0").join(""));
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

/** Merge with MADE's inline statusLine. Leave file-based settings, malformed
 * documents, user hooks and any positional prompt untouched. */
export function addClaudeSessionMarker(backend: TerminalBackend, args: string[], marker: string): void {
  if (!/^made-[0-9a-f]{8}-$/.test(marker)) throw new Error("Invalid pane marker");
  const end = args.indexOf("--");
  const at = args.findIndex((arg, i) => (end < 0 || i < end) &&
    (arg === "--settings" || arg.startsWith("--settings=")));
  const inline = at >= 0 && args[at] !== "--settings";
  let settings: unknown = {};
  if (at >= 0) {
    const raw = inline ? args[at].slice("--settings=".length) : args[at + 1];
    try { settings = JSON.parse(raw); } catch { return; }
  }
  if (!object(settings)) return;
  const hooks = settings.hooks ?? {};
  if (!object(hooks)) return;
  const starts = hooks.SessionStart ?? [];
  if (!Array.isArray(starts)) return;

  const command = markerCommand(backend, marker);
  const added = { matcher: "^(resume|clear)$", hooks: [{ type: "command", command, timeout: 4 }] };
  const payload = JSON.stringify({ ...settings, hooks: { ...hooks, SessionStart: [...starts, added] } });
  if (at < 0) args.unshift("--settings", payload);
  else if (inline) args[at] = "--settings=" + payload;
  else args[at + 1] = payload;
}
