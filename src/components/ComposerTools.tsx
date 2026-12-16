import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LuArrowUpRight, LuChevronRight, LuRefreshCw, LuSearch, LuServer, LuShieldCheck, LuSlidersHorizontal } from "react-icons/lu";
import { useAppStore } from "../store";
import { backendLabel, cliTarget, AI_CLI_LABEL, type AiCli } from "../lib/cli-availability";
import { readKnowledgeMcpConnections } from "../lib/knowledge/mcp";
import { canAuthenticate, emptyAccess, scopeDetail, serverActivity, uniqueRegistration, type AccessScope, type AccessSummary } from "../lib/composer-tools";
import type { ChatMessage } from "../lib/composer-turns";
import type { TerminalBackend } from "../types";
import type { PermissionMode } from "../lib/composer-permissions";
import { CommandDialog } from "./ComposerCommandPanel";
import "./composer-tools.css";

interface Props {
  cli: AiCli;
  backend: TerminalBackend;
  serverId?: string;
  terminalId: string;
  projectPath: string;
  mode?: PermissionMode;
  command: string;
  rows: ChatMessage[];
  enabled: boolean;
  onClose: () => void;
  onProvider: (command: string) => void;
}

type Preview = { title: string; detail: string; scope: AccessScope; command?: string; server?: string };
type Check = { key: string; status: string };
const tabs = ["Servers", "Tools", "Hooks", "Rules"] as const;
type Tab = typeof tabs[number];
const modes = { ask: "Ask for approval", auto: "Approve for me", full: "Full access" };

export default function ComposerTools({ cli, backend, serverId, terminalId, projectPath,
  mode, command, rows, enabled, onClose, onProvider }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const remote = useAppStore(state => serverId ? state.servers.find(s => s.id === serverId) : undefined);
  const host = backendLabel(backend, remote);
  const provider = AI_CLI_LABEL[cli];
  const [tab, setTab] = useState<Tab>(command === "hooks" ? "Hooks" :
    command === "permissions" || command === "sandbox" ? "Rules" : command === "apps" ? "Tools" : "Servers");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState("");
  const [summary, setSummary] = useState<AccessSummary>(emptyAccess);
  const [connected, setConnected] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<Check>();
  const [preview, setPreview] = useState<Preview>();
  const generation = useRef(0);

  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    setConnected(false);
    setChecking(false);
    setCheck(undefined);
    setPreview(undefined);
    setSummary(emptyAccess());
    if (backend !== "ssh") void readKnowledgeMcpConnections().then(list => {
      if (current === generation.current) setConnected(list.some(item =>
        item.paneId === terminalId && item.agentKind === cli));
    });
    const target = cliTarget(backend, remote);
    void invoke<AccessSummary>("composer_tools", { cli, projectPath, target })
      .then(data => { if (current === generation.current) setSummary(data); })
      .catch(() => {
        if (current === generation.current) setSummary({ ...emptyAccess(),
          issues: ["Settings unavailable. Check this host’s connection and Python 3 installation."] });
      })
      .finally(() => { if (current === generation.current) setLoading(false); });
    return () => { generation.current++; };
  }, [cli, backend, terminalId, projectPath, remote, attempt]);

  const servers = useMemo(() => serverActivity(summary, rows), [summary, rows]);
  const matches = (label: string) => label.toLowerCase().includes(filter.trim().toLowerCase());
  const shown = servers.filter(server => matches(server.name + " " + server.scope));
  const active = shown.find(s => s.key === selected) ?? shown[0];
  const tools = servers.flatMap(server => server.entries.map(tool => ({ server, tool })))
    .filter(({ server, tool }) => matches(server.name + " " + tool.name));
  const hooks = summary.hooks.filter(row => matches(row.event + " " + row.scope));
  const rules = summary.rules.filter(row => matches(row.action + " " + row.decision + " " + row.scope));
  function status(server: typeof active) {
    if (server.disabled) return "Disabled";
    if (check?.key === server.key && ["Connected", "Sign-in required"].includes(check.status)) return check.status;
    if (connected && server.name === "made-knowledge" && servers.filter(s => s.name === server.name).length === 1)
      return "Connected";
    return server.used ? "Seen in chat" : "Configured";
  }
  async function authenticate(name: string, key: string, login: boolean) {
    if (checking || !enabled) return;
    const token = generation.current;
    setChecking(true);
    setPreview(undefined);
    setCheck({ key, status: login ? "Complete sign-in in your browser…" : "Checking…" });
    try {
      const result = await invoke<boolean | null>("composer_mcp_auth", {
        cli, backend, projectPath, distro: cliTarget(backend).distro, name, login,
      });
      if (token !== generation.current) return;
      setCheck({ key, status: result === true ? "Connected" : result === false ? "Sign-in required"
        : login ? "Sign-in command completed. Connection unverified." : "The CLI did not confirm the connection." });
    } catch {
      if (token === generation.current) setCheck({ key, status: "Could not verify this server. Refresh or use provider controls." });
    } finally { if (token === generation.current) setChecking(false); }
  }
  function review(command: string, scope: AccessScope, title: string) {
    const detail = command.startsWith("mcp ")
      ? "This sends /" + command + " to " + provider + " immediately. Check the result in Terminal."
      : "Open /" + command + " in this pane’s terminal. Review the final target and confirm any changes in " + provider + ".";
    setPreview({ command, scope, title, detail });
  }
  const namedControl = cli === "claude" && active && uniqueRegistration(active, summary);
  const action = tab === "Rules" ? "permissions" : tab === "Hooks" ? "hooks" : "mcp";
  const scope = tab === "Servers" && active ? active.scope : "Session";

  return <CommandDialog panel={panel} title="Tools & access" icon={<LuSlidersHorizontal/>} kind="access" onClose={onClose}>
    <div className="mc-access-host">
      <span>{provider} · {host}</span>
      <button title="Refresh settings" aria-label="Refresh settings" disabled={loading || checking}
        onClick={() => setAttempt(n => n + 1)}><LuRefreshCw/>Refresh</button>
    </div>
    <div role="group" aria-label="Tools and permissions" className="mc-access-tabs">
      {tabs.map(name => <button key={name} aria-pressed={tab === name} onClick={() => {
        setFilter(""); setTab(name); setPreview(undefined);
      }}>{name}</button>)}
    </div>
    <div className="mc-command-search"><LuSearch/>
      <input aria-label={"Filter " + tab.toLowerCase()} placeholder={"Search " + tab.toLowerCase() + "…"}
        value={filter} onChange={event => { setFilter(event.target.value); setPreview(undefined); }}/>
    </div>
    {summary.issues.length > 0 && <div className="mc-access-warning" role="status">{summary.issues.join(" ")}</div>}
    {preview ? <div className="mc-access-preview">
      <LuShieldCheck/><h3>{preview.title}</h3>
      <div>{provider} · {host} · {preview.scope}</div>
      {preview.scope !== "User" && <div className="mc-access-path">{projectPath}</div>}
      <p>{preview.scope === "Session" ? "Select the scope inside the CLI. User settings can affect other projects." : scopeDetail[preview.scope]}</p>
      <p>{preview.detail}</p>
      <footer>
        <button onClick={() => setPreview(undefined)}>Cancel</button>
        <button className="primary" disabled={!enabled || checking} onClick={() => {
          if (preview.command) onProvider(preview.command);
          else if (active && preview.server === active.name) void authenticate(active.name, active.key, true);
        }}>{preview.server ? "Continue in browser" : preview.command?.startsWith("mcp ") ? "Run in Terminal" : "Open in Terminal"}<LuArrowUpRight/></button>
      </footer>
    </div> : <>
      {tab === "Servers" && (active ? <div className="mc-access-grid">
        <nav aria-label="MCP servers">{shown.map(server => <button key={server.key} aria-current={active === server}
          onClick={() => setSelected(server.key)}><LuServer/><span><strong>{server.name}</strong>
          <small>{server.scope} · {status(server)}</small></span><LuChevronRight/></button>)}</nav>
        <section key={active.key}>
          <div className="mc-access-meta">{active.scope} · {active.transport} · {status(active)}</div>
          <h3>{active.name}</h3><div>{scopeDetail[active.scope]}</div>
          {canAuthenticate(cli, backend, active, summary) && <div className="mc-access-actions">
            <button disabled={checking || !enabled} onClick={() => void authenticate(active.name, active.key, false)}>Check connection</button>
            <button disabled={checking || !enabled} onClick={() => setPreview({ title: "Sign in to " + active.name + "?",
              scope: active.scope, server: active.name, detail: "Your CLI will open the provider’s authorization page in your system browser." })}>Sign in</button>
          </div>}
          {check?.key === active.key && <div role="status">{check.status}</div>}
          {namedControl && <div className="mc-access-actions">
            {!active.disabled && <button disabled={!enabled || checking}
              onClick={() => review("mcp reconnect " + active.name, active.scope, "Reconnect " + active.name + "?")}>Reconnect</button>}
            <button disabled={!enabled || checking}
              onClick={() => review("mcp " + (active.disabled ? "enable " : "disable ") + active.name, "Local",
                (active.disabled ? "Enable " : "Disable ") + active.name + " for this project?")}>
              {active.disabled ? "Enable" : "Disable"}
            </button>
          </div>}
          <h4>Tools</h4>
          {active.entries.map(tool => <div key={tool.name} className="mc-access-row"><span>{tool.name}</span><small>{tool.state}</small></div>)}
          {!active.entries.length && <div>The CLI hasn’t reported tool names for this server.</div>}
        </section>
      </div> : <p className="mc-access-empty">{loading ? "Reading server settings…" : filter ? "No matching servers." : "No servers reported for this pane."}</p>)}
      {tab !== "Servers" && <div className="mc-access-list">
        {tab === "Tools" && <>{tools.map(({ server, tool }) =>
          <div className="mc-access-row" key={server.key + "/" + tool.name}>
            <span>{tool.name}<small>{server.name} · {server.scope}</small></span><small>{tool.state}</small>
          </div>)}
          {!tools.length && <p>{loading ? "Loading…" : "No matching configured or observed tools."}</p>}
        </>}
        {tab === "Hooks" && <>{hooks.map((rule, i) =>
          <div key={i} className="mc-access-row"><span>{rule.event}<small>{rule.scope}</small></span>
            <small>{rule.count} {rule.count === 1 ? "hook" : "hooks"}</small></div>)}
          {!hooks.length && <p>{loading ? "Loading…" : "No matching hooks."}</p>}
        </>}
        {tab === "Rules" && <>
          <div className="mc-access-row"><span>Permission mode<small>This pane</small></span>
            <strong>{mode ? modes[mode] : "CLI default"}</strong></div>
          {rules.map((rule, i) => <div key={i} className="mc-access-row">
            <span>{rule.action}<small>{rule.scope}</small></span>
            <button disabled={!enabled} onClick={() => review("permissions", rule.scope, "Review " + rule.action + " rules")}>
              {rule.decision}{rule.count > 1 ? " × " + rule.count : ""}<LuChevronRight/></button>
          </div>)}
          {!rules.length && <p>{loading ? "Loading…" : "No matching rules in the inspected settings."}</p>}
        </>}
      </div>}
      <footer>
        {cli === "codex" && tab === "Tools" && <button disabled={!enabled} onClick={() => review("apps", "Session", "Browse Codex apps")}>Apps</button>}
        {cli === "claude" && tab === "Rules" && <button disabled={!enabled} onClick={() => review("sandbox", "Session", "Review sandbox settings")}>Sandbox</button>}
        <button className="primary" disabled={!enabled || checking}
          onClick={() => review(action, scope, "Manage " + (action === "mcp" ? "MCP servers" : tab.toLowerCase()))}>
          {provider} controls<LuArrowUpRight/>
        </button>
      </footer>
    </>}
  </CommandDialog>;
}
