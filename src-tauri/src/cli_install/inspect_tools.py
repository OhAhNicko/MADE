"""Read bounded provider metadata on the pane host. Never run a configured server."""
import json
import os
from pathlib import Path
import re
import sys

cli, folder = sys.argv[1:3]
home = Path.home()
project = Path(folder)
if not project.is_absolute() or ".." in project.parts:
    sys.exit(2)
result = {"servers": [], "hooks": [], "rules": [], "issues": []}


def obj(value):
    return value if isinstance(value, dict) else {}


def names(values):
    if not isinstance(values, (dict, list)):
        return []
    return [v for v in values if isinstance(v, str) and re.fullmatch(r"[\w.:@-]{1,120}", v)][:128]


def read(path, label):
    try:
        # Project configuration is untrusted. Never follow a project link
        # to a different directory or open a device, pipe or oversized file.
        if not path.exists():
            return {}
        if label != "User" and project.resolve() not in path.resolve().parents:
            raise ValueError()
        if not path.is_file() or path.stat().st_size > 4194304:
            raise ValueError()
        with path.open("rb") as stream:
            raw = stream.read(4194305)
        if len(raw) > 4194304:
            raise ValueError()
        if path.suffix == ".toml":
            import tomllib
            data = tomllib.loads(raw.decode("utf-8-sig"))
        else:
            data = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError()
        return data
    except ImportError:
        result["issues"].append("Codex configuration needs Python 3.11 or newer.")
    except (OSError, ValueError, RecursionError, RuntimeError):
        result["issues"].append(label + " " + path.name + " could not be read.")
    return {}


def servers(data, scope):
    entries = obj(data.get("mcp_servers" if cli == "codex" else "mcpServers"))
    for name in names(entries):
        server = obj(entries[name])
        if not server:
            continue
        remote = bool(server.get("url") or server.get("serverUrl") or server.get("httpUrl"))
        transport = "HTTP" if remote else "stdio" if server.get("command") else "Unknown"
        if server.get("type") == "sse":
            transport = "SSE"
        disabled = server.get("enabled") is False or server.get("disabled") is True
        allowed = names(server.get("enabled_tools", server.get("enabledTools")))
        excluded = names(server.get("disabled_tools", server.get("disabledTools")))
        tools = obj(server.get("tools"))
        configured = names(tools)
        for tool in configured:
            approval = obj(tools[tool]).get("approval_mode")
            if approval in ("auto", "prompt", "approve", "default"):
                result["rules"].append(dict(scope=scope, action=name + "." + tool, decision=approval, count=1))
        result["servers"].append(dict(name=name, scope=scope, transport=transport,
                                      disabled=disabled, allowed=allowed, excluded=excluded, tools=configured))


def settings(data, scope):
    # Report only event and action names. Command arguments, file patterns,
    # environment values, OAuth data and URLs never leave the host.
    hooks = obj(data.get("hooks"))
    for event in names(hooks):
        groups = hooks[event]
        if isinstance(groups, list):
            count = 0
            for group in groups:
                actions = obj(group).get("hooks")
                count += len(actions) if isinstance(actions, list) else 1
            if count:
                result["hooks"].append(dict(scope=scope, event=event, count=count))
    perms = obj(data.get("permissions"))
    for decision in ("allow", "ask", "deny"):
        rules = perms.get(decision)
        if not isinstance(rules, list):
            continue
        counts = {}
        for rule in rules:
            if not isinstance(rule, str):
                continue
            match = re.match(r"^([a-zA-Z][\w.-]{0,80})(?:\(|$)", rule.strip())
            action = match[1] if match else "Other"
            counts[action] = counts.get(action, 0) + 1
        for action, count in list(counts.items())[:128]:
            result["rules"].append(dict(scope=scope, action=action, decision=decision, count=count))
    for key in ("approval_policy", "sandbox_mode"):
        choice = data.get(key)
        if choice in ("never", "untrusted", "on-failure", "on-request", "read-only", "workspace-write", "danger-full-access"):
            result["rules"].append(dict(scope=scope, action=key, decision=choice, count=1))


if cli == "claude":
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude")
    user = read(config / ".claude.json" if os.environ.get("CLAUDE_CONFIG_DIR") else home / ".claude.json", "User")
    servers(user, "User")
    disabled_here = set()
    for cwd, local in obj(user.get("projects")).items():
        if os.path.normcase(os.path.normpath(cwd)) == os.path.normcase(os.path.normpath(folder)):
            servers(obj(local), "Local")
            disabled_here.update(names(obj(local).get("disabledMcpServers")))
    servers(read(project / ".mcp.json", "Project"), "Project")
    for server in result["servers"]:
        if server["name"] in disabled_here:
            server["disabled"] = True
    for path, scope in [(config / "settings.json", "User"), (project / ".claude/settings.json", "Project"),
                        (project / ".claude/settings.local.json", "Local")]:
        settings(read(path, scope), scope)
elif cli == "codex":
    for root, scope in [(Path(os.environ.get("CODEX_HOME") or home / ".codex"), "User"),
                        (project / ".codex", "Project")]:
        config = read(root / "config.toml", scope)
        servers(config, scope)
        settings(config, scope)
        settings(read(root / "hooks.json", scope), scope)
elif cli == "agy":
    for root, scope in [(home / ".gemini/config", "User"), (project / ".agents", "Project")]:
        servers(read(root / "mcp_config.json", scope), scope)
        settings(read(root / "hooks.json", scope), scope)
    settings(read(home / ".gemini/antigravity-cli/settings.json", "User"), "User")
else:
    sys.exit(2)
print("__MADE_TOOLS__" + json.dumps(result, ensure_ascii=True))
