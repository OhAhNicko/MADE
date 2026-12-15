import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SiClaude, SiOpenai } from "react-icons/si";
import {
  LuArrowDown, LuArrowUp, LuArrowUpRight, LuCheck, LuChevronDown, LuCornerDownLeft,
  LuLaptop, LuLoaderCircle, LuLockKeyhole, LuRefreshCw, LuServer, LuX,
} from "react-icons/lu";
import { AI_CLI_LABEL, backendLabel, cliTarget, serverById } from "../lib/cli-availability";
import { modelCatalog } from "../lib/composer-catalog";
import { browserChoice, codeChallenge, loginPrompt, providerUrl } from "../lib/cli-login";
import { authStatus, startLogin } from "../lib/cli-login-pty";
import type { CliInstallRequest } from "../lib/cli-install-modal";
import { useAppStore } from "../store";
import { AppIconPreview } from "./AppIconPreview";
import { AntigravityIcon } from "./AntigravityIcon";
import "./cli-sign-in.css";

type Phase = "ready" | "running" | "done" | "failed";
type Props = { req: CliInstallRequest; installed: boolean; finish: () => void; close: () => void };
const provider = { claude: "Anthropic", codex: "OpenAI", agy: "Google" };
const inputHint = /enter (?:the |your )?(?:code|one.time|verification|authorization)|paste (?:the |your )?(?:code|authorization)|select (?:a )?login method|choose how to sign in|press enter|sign in with chatgpt/i;

export default function CliSignIn({ req, installed, finish, close }: Props) {
  const { cli, backend, attached } = req;
  const variant = useAppStore(s => s.appIconVariant);
  const label = AI_CLI_LABEL[cli];
  const where = backendLabel(backend, serverById(req.serverId));
  const Mark = cli === "codex" ? SiOpenai : cli === "agy" ? AntigravityIcon : SiClaude;
  const [phase, setPhase] = useState<Phase>(attached ? "running" : "ready");
  const [lines, setLines] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<boolean>();
  const [manualLink, setManualLink] = useState(false);
  const [notice, setNotice] = useState("");
  const [checking, setChecking] = useState(false);
  const login = useRef<ReturnType<typeof startLogin> | undefined>(undefined);
  const run = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const output = useRef<HTMLPreElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const done = phase === "done";
  const running = phase === "running";
  useEffect(() => {
    if (!done || cli === "claude") return;
    const server = serverById(req.serverId);
    if (req.serverId && !server) return;
    modelCatalog(cli, cliTarget(server ? "ssh" : backend, server)).invalidate();
  }, [done, cli, backend, req.serverId]);
  const url = providerUrl(cli, lines);
  const text = lines.join("\n");
  const choice = browserChoice(cli, lines);
  const deviceCode = url && /one.time code|device code/i.test(text)
    ? text.match(/(?:^|\n)\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*(?:$|\n)/)?.[1] : undefined;
  const needsLoginCommand = cli === "claude" && /not logged in[^\n]*\/login/i.test(text);
  const showSteps = running && (expanded ?? (!choice && !needsLoginCommand &&
    (inputHint.test(text) || (!!attached && !url))));
  const steps = lines.filter(line => !/^[\s▀▄█░▓.*]+$/u.test(line))
    .map(line => line.replace(/https?:\/\/\S+/g, url ? "Use the sign-in page above" : "[link]")).join("\n");

  const check = useCallback(async (manual = false) => {
    const generation = run.current;
    setChecking(true);
    const status = await authStatus(req);
    if (generation !== run.current) return;
    setChecking(false);
    if (status === "signed-in") {
      login.current?.close();
      setPhase("done");
      setLines([]);
      setNotice("");
    } else if (manual) {
      setNotice(status === "signed-out" ? "Sign-in is still pending." : "The CLI could not confirm sign-in. Try again.");
    }
  }, [req]);

  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus();
    if (!attached) void check();
    return () => {
      run.current++;
      login.current?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [attached, check]);

  // A login already in progress stays in its own pane PTY. Never send
  // a reply after the prompt disappears or the pane changes process.
  useEffect(() => {
    if (!attached) return;
    if (attached.signal.aborted) { close(); return; }
    attached.signal.addEventListener("abort", close);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let seen = false;
    let confirmed = false;
    const poll = async () => {
      if (!attached.current()) { close(); return; }
      const screen = await attached.read().catch(() => null);
      if (stopped) return;
      if (screen && !done) {
        const rows = screen.lines.filter(l => l.trim());
        const prompt = loginPrompt(cli, rows, seen);
        seen ||= prompt;
        if (prompt) {
          confirmed = false;
          setLines(rows.slice(-18));
        }
        else if (seen && !confirmed) {
          setLines([]);
          confirmed = true;
          void check();
        }
      }
      timer = setTimeout(poll, 350);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      attached.signal.removeEventListener("abort", close);
    };
  }, [attached, check, cli, done, close]);

  useEffect(() => {
    if (showSteps && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [showSteps, text]);

  const start = () => {
    const generation = ++run.current;
    login.current?.close();
    setLines([]);
    setChecking(false);
    setManualLink(false);
    setExpanded(undefined);
    setNotice("");
    setPhase("running");
    login.current = startLogin(req, next => {
      if (generation === run.current) setLines(next);
    }, success => {
      if (generation !== run.current) return;
      run.current++;
      login.current?.close();
      setLines([]);
      setChecking(false);
      setPhase(success ? "done" : "failed");
    });
  };

  const send = async (keys: string) => {
    if (!running) return;
    if (!attached) { login.current?.write(keys); return; }
    if (!text) return;
    const generation = run.current;
    const screen = await attached.read().catch(() => null);
    if (generation !== run.current || !attached.current() || attached.signal.aborted || !screen?.bottom ||
        screen.lines.filter(l => l.trim()).slice(-18).join("\n") !== text ||
        !loginPrompt(cli, screen.lines, true)) {
      setNotice("The CLI prompt changed. Check the latest sign-in step.");
      return;
    }
    attached.write(keys);
  };
  const submit = () => {
    const value = field.current?.value.trim() || "";
    if (field.current) field.current.value = "";
    if (attached && value && !codeChallenge(text) && !/^\d{1,2}$/.test(value)) {
      setNotice("Use the arrow keys to select a sign-in method.");
      return;
    }
    if (!/[\x00-\x1f\x7f]/.test(value)) void send(value + "\r");
  };
  const title = done ? label + " is connected" : phase === "failed" ? "Sign-in didn’t finish" : "Sign in to " + label;
  const detail = done ? "You’re signed in on " + where + "."
    : phase === "failed" ? "Check your browser and connection, then try again."
    : choice ? "Use your " + choice + " account to connect " + label + " on " + where + "."
    : running ? (showSteps && !url ? "Follow the steps from " + label + " below." : "Finish signing in with " + provider[cli] + " in your browser, then return here.")
    : "Connect your " + provider[cli] + " account in your browser to use " + label + " in MADE.";

  return <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="cli-login-title"
    className="cli-login" onClick={e => e.stopPropagation()}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "Tab") {
        const controls = panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input") ?? [];
        const first = controls[0], last = controls[controls.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
          e.preventDefault(); last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first?.focus();
        }
      }
    }}>
    <div className="cli-login-top">
      <span>{backend === "ssh" ? <LuServer/> : <LuLaptop/>}{where}</span>
      <button aria-label="Close sign-in" onClick={close}><LuX size={17}/></button>
    </div>
    <div className="cli-login-art" aria-hidden="true">
      <div><AppIconPreview size={37} variant={variant}/></div>
      <span>{done ? <LuCheck size={16}/> : <LuLockKeyhole size={14}/>}</span>
      <div><Mark size={32}/></div>
    </div>
    <h2 id="cli-login-title">{title}</h2>
    <p>{detail}</p>
    {notice && !done && <div className="cli-login-note" role="status">{notice}</div>}
    <div className="cli-login-actions">
      {done ? <button className="cli-login-primary" onClick={finish}>
        <LuCheck/>{req.onLaunch ? req.launchLabel || "Launch " + label : "Done"}
      </button> : running ? <>
        {choice && !url && <button className="cli-login-primary" onClick={() => void send("\r")}>
          Continue with {choice}<LuArrowUpRight/>
        </button>}
        {deviceCode && <div>Enter this code in your browser
          <strong className="cli-login-code">{deviceCode}</strong>
        </div>}
        {url && <button className="cli-login-primary" onClick={() => void openUrl(url).catch(() => {
          setManualLink(true); setNotice("Copy the link below into your browser.");
        })}>Open sign-in page<LuArrowUpRight/></button>}
        {url && manualLink && <input readOnly aria-label="Browser sign-in link"
          onFocus={e => e.currentTarget.select()} value={url}/>}
        {needsLoginCommand && <button className="cli-login-primary" onClick={() => void send("/login\r")}>Start sign-in<LuArrowUpRight/></button>}
        {!choice && <button className="cli-login-secondary" disabled={checking} onClick={() => void check(true)}>
          {checking ? <LuLoaderCircle className="animate-spin"/> : <LuRefreshCw/>}Check sign-in
        </button>}
        <button className="cli-login-more" aria-expanded={showSteps} onClick={() => setExpanded(!showSteps)}>
          {choice ? "Other sign-in options" : "Sign-in steps"}<LuChevronDown/>
        </button>
        {showSteps && <div className="cli-login-steps">
          <pre ref={output}>{steps || "Waiting for " + label + "…"}</pre>
          <div>
            <button aria-label="Previous option" onClick={() => void send("\x1b[A")}><LuArrowUp/></button>
            <button aria-label="Next option" onClick={() => void send("\x1b[B")}><LuArrowDown/></button>
            <input ref={field} placeholder="Code or choice" aria-label="Code or choice" type="password"
              autoComplete="off" maxLength={4096} onPaste={e => e.stopPropagation()} onKeyDown={e => {
                if (e.key === "Enter") { e.preventDefault(); submit(); }
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault(); void send(e.key === "ArrowDown" ? "\x1b[B" : "\x1b[A");
                }
              }}/>
            <button aria-label="Submit sign-in step" onClick={submit}>Enter<LuCornerDownLeft/></button>
          </div>
        </div>}
      </> : <button className="cli-login-primary" onClick={start} disabled={checking}>
        {checking ? <><LuLoaderCircle className="animate-spin"/>Checking sign-in…</> :
          <>{phase === "failed" ? "Try again" : "Continue with " + provider[cli]}<LuArrowUpRight/></>}
      </button>}
      {!done && <button className="cli-login-more" onClick={installed ? finish : close}>
        {installed ? "Skip for now" : "Cancel"}
      </button>}
    </div>
    <div className="cli-login-footer">
      {installed && <span><LuCheck/>{label} installed</span>}
      <span><LuLockKeyhole/>Credentials stay with {label}</span>
    </div>
  </div>;
}
