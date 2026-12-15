import { invoke, Channel } from "@tauri-apps/api/core";
import { getCachedWslPath, getCachedCliPath, getCachedDistro } from "./wsl-cache";
import { useAppStore } from "../store";
import { isCommand, readRewrite, rewriteRequest } from "./promptifier-prompt.ts";

function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str
    .replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, "") // CSI sequences (incl. DEC private ?/</> modes)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC sequences
    .replace(/\x1b[()][0-9A-B]/g, "") // charset selection
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ""); // control chars
}

/** Base64 encode a string (handles Unicode) */
function toBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function rewriteCommand(provider: string, cliPath: string, term: string, marker: string, request: string) {
  const cli = "'" + cliPath.replace(/'/g, "'\\''") + "'";
  const start = `cd /tmp || exit 1; unset CLAUDECODE; export TERM=${term}; echo '${marker}'`;
  const input = `echo '${toBase64(request)}' | base64 -d`;
  if (provider === "claude") {
    return `${start}; ${input} | ${cli} -p --tools '' --strict-mcp-config --no-session-persistence 2>/dev/null`;
  }

  // Some ChatGPT accounts reject the user's configured Codex model. Keep
  // stdout on the PTY and inspect stderr locally. Only retry that specific
  // refusal, without editing the CLI's settings or retrying failed work.
  return `${start}
run_rewrite() { ${input} | ${cli} exec --ephemeral --sandbox read-only --skip-git-repo-check --color never "$@" -; }
exec 3>&1
diagnostics=$(run_rewrite 2>&1 >&3) && exit 0
if grep -Eq '^ERROR: .*model is not supported when using Codex with a ChatGPT account.*model_not_found' <<< "$diagnostics"; then
  echo '${marker}'
  run_rewrite --ignore-user-config 2>/dev/null
else
  exit 1
fi`;
}

/** Both composers rewrite just the current draft. The user decides when to send. */
export async function promptify(draft: string, queueNote = false): Promise<string> {
  if (!draft.trim() || isCommand(draft)) return draft;
  const shadowCli = useAppStore.getState().shadowAiCli ?? "claude";
  const cliPath = getCachedCliPath(shadowCli);
  if (!getCachedWslPath() || !cliPath) {
    throw new Error(`${shadowCli} CLI path not cached. Open a ${shadowCli} pane first.`);
  }

  const distro = getCachedDistro();
  const distroArgs = distro ? ["-d", distro] : [];
  const marker = `__MADE_PROMPTIFIER_${Date.now()}__`;
  const term = shadowCli === "codex" ? "xterm-256color" : "dumb";
  const command = rewriteCommand(shadowCli, cliPath, term, marker, rewriteRequest(draft, queueNote));

  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let output = "";
    let ptyId: number | undefined;
    let settled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => finish(new Error("Promptifier timed out. Your draft is unchanged.")), 60_000);

    function finish(result: string | Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(idle);
      if (ptyId != null) void invoke("pty_kill", { ptyId }).catch(() => {});
      if (result instanceof Error) reject(result);
      else resolve(result);
    }

    function result() {
      const start = output.lastIndexOf(marker);
      return start < 0 ? undefined : readRewrite(draft, stripAnsi(output.slice(start + marker.length)));
    }

    const onData = new Channel<ArrayBuffer>();
    onData.onmessage = data => {
      if (settled) return;
      output += decoder.decode(data, { stream: true });
      // Some print-mode CLIs wait for a terminal reply after their answer.
      // A closing tag, rather than a character count, distinguishes a short
      // complete rewrite from a pause halfway through a long one.
      clearTimeout(idle);
      if (output.includes("</rewrite>")) {
        idle = setTimeout(() => {
          const text = result();
          if (text) finish(text);
        }, 1000);
      }
    };
    const onExit = new Channel<number>();
    onExit.onmessage = code => {
      ptyId = undefined;
      if (settled) return;
      output += decoder.decode();
      const text = code === 0 && result();
      finish(text || new Error(code === 0
        ? "Promptifier couldn’t verify the rewrite. Your draft is unchanged."
        : `Promptifier couldn’t run ${shadowCli}. Check your model and sign-in.`));
    };

    invoke<number>("pty_spawn", {
      command: "wsl.exe",
      // --exec passes the script intact so only the inner Bash expands it.
      args: [...distroArgs, "--exec", "bash", "-lic", command],
      cols: 200, rows: 50, cwd: null, env: { TERM: term }, onData, onExit,
    }).then(id => {
      if (settled) void invoke("pty_kill", { ptyId: id }).catch(() => {});
      else ptyId = id;
    }).catch(() => finish(new Error("Couldn’t start Promptifier. Your draft is unchanged.")));
  });
}
