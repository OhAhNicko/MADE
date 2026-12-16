"""Discover names and short skill headers on this CLI's own host."""
import json
import os
from pathlib import Path
import re
import sys

cli, folder, kind = sys.argv[1:4]
root = Path(folder)
if not root.is_absolute() or ".." in root.parts or not root.is_dir():
    sys.exit(2)
home = Path.home()
entries = {}
truncated = False
budget = 720000
seen = 0


def add(key, entry):
    global budget, truncated
    if key in entries:
        return
    size = len(json.dumps(entry)) + 2
    if size > budget or len(entries) >= 12000:
        truncated = True
        return
    entries[key] = entry
    budget -= size


def children(path):
    if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
        return []
    try:
        with os.scandir(path) as iterator:
            items = []
            for item in iterator:
                if len(items) >= 20000:
                    global truncated
                    truncated = True
                    break
                if not item.is_symlink() and not getattr(item, "is_junction", lambda: False)():
                    items.append(item)
        return sorted(items, key=lambda row: row.name.lower())
    except OSError:
        return []


def header(path):
    with path.open("rb") as stream:
        text = stream.read(12288).decode("utf-8-sig", "replace")
    if not text.startswith("---"):
        return {}
    fields = {}
    for line in text.splitlines()[1:]:
        if line.strip() in ("---", "..."):
            return fields
        if not line or line[0].isspace():
            continue
        key, sep, value = line.partition(":")
        if sep and key in ("name", "description", "user-invocable", "disable-slash-command"):
            fields[key] = value.strip().strip("\"'")
    return None


def collect(directory, scope, legacy=False, prefix="", base=None):
    if base and base.resolve() not in directory.resolve().parents:
        return
    for item in children(directory):
        if truncated:
            break
        path = Path(item.path)
        if legacy:
            if path.suffix.lower() != ".md":
                continue
        else:
            path = path / "SKILL.md"
        try:
            if path.is_symlink() or not path.is_file():
                continue
            fields = header(path)
        except OSError:
            continue
        if fields is None or fields.get("user-invocable", "").lower() == "false" or fields.get("disable-slash-command", "").lower() == "true":
            continue
        name = path.stem if legacy else fields.get("name") or item.name
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}", name):
            continue
        label = " ".join(fields.get("description", "").split())[:180]
        if label in ("|", ">", "|-", ">-"):
            label = ""
        token = ("$" if cli == "codex" and not legacy else "/") + prefix + name
        add(token.lower(), dict(name=name, token=token, scope=scope, description=label))


if kind == "skills":
    if cli == "claude":
        for path, scope in [(root / ".claude", "Project"), (Path(os.environ.get("CLAUDE_CONFIG_DIR") or home / ".claude"), "User")]:
            base = root if scope == "Project" else None
            collect(path / "skills", scope, base=base)
            collect(path / "commands", scope, True, base=base)
    elif cli in ("codex", "agy"):
        parents = [root, *root.parents]
        repo = next((i for i, folder in enumerate(parents) if (folder / ".git").exists()), 0)
        for folder in parents[:repo+1]:
            collect(folder / ".agents/skills", "Project", base=folder)
            if cli == "agy":
                collect(folder / ".agent/skills", "Project", base=folder)
        if cli == "agy":
            collect(home / ".gemini/config/skills", "User")
            for plugin in children(home / ".gemini/config/plugins"):
                collect(Path(plugin.path) / "skills", "Plugin")
        collect(home / ".agents/skills", "User")
        if cli == "codex":
            config = Path(os.environ.get("CODEX_HOME") or home / ".codex")
            collect(config / "prompts", "User", True, "prompts:")
            collect(config / "skills", "User")
            collect(config / "skills/.system", "System")
            if os.name != "nt":
                collect(Path("/etc/codex/skills"), "System")
    else:
        sys.exit(2)
elif kind == "files":
    from collections import deque
    ignored = {"node_modules", "dist", "build", "target", "out", "coverage", "__pycache__", "venv", "vendor"}
    queue = deque([(root, 0)])
    while queue and not truncated:
        directory, depth = queue.popleft()
        for item in children(directory):
            seen += 1
            if seen > 40000:
                truncated = True
                break
            if item.name.startswith(".") or re.search(r'[\x00-\x1f\x7f"\\\u202a-\u202e\u2066-\u2069]', item.name):
                continue
            try:
                if item.is_dir(follow_symlinks=False):
                    if item.name not in ignored and depth < 20:
                        queue.append((Path(item.path), depth+1))
                elif item.is_file(follow_symlinks=False) and not item.name.lower().endswith((".key", ".pem", ".pfx", ".p12")):
                    name = Path(item.path).relative_to(root).as_posix()
                    add(name, name)
            except OSError:
                continue
else:
    sys.exit(2)
print("__MADE_REFS__" + json.dumps(dict(entries=list(entries.values()), truncated=truncated)))
