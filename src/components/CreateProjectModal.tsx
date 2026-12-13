import { useState, useLayoutEffect, useCallback, useEffect, useRef, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import LoadingDots from "./LoadingDots";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "../store";
import { useModal } from "../store/modalCoordinationSlice";
import { createRemoteProject, remoteJoin } from "../lib/remote-project";
import RemoteFileBrowser from "./RemoteFileBrowser";
import ModalCloseButton from "./ModalCloseButton";
import { fromWslFolderPicker, wslProjectParent } from "../lib/wsl-project";
import { useWslProjectLocation } from "../lib/wsl-cache";
import { isWindows } from "../lib/platform";
import { MODAL_BACKDROP } from "../lib/modal-layout";

interface CreateProjectModalProps {
  /** serverId is set when the project was created on a remote server. */
  onCreated: (name: string, dir: string, serverId?: string) => void;
  onClose: () => void;
}

const INVALID_CHARS = /[/\\:*?"<>|]/;

type AgentRole = "claude" | "agents";
type ScaffoldRole = AgentRole | "custom";

interface ScaffoldRow {
  /** Stable id for React keys + overrides. */
  key: string;
  filename: string;
  role: ScaffoldRole;
  /** Source path used for this project — defaults to the global default but can be overridden. */
  sourcePath: string;
  checked: boolean;
}

function validateName(name: string): string | null {
  if (!name) return null;
  if (INVALID_CHARS.test(name)) return "Name contains invalid characters";
  if (name === "." || name === "..") return "Invalid name";
  if (name.length > 255) return "Name is too long";
  return null;
}

function basename(path: string): string {
  if (!path) return "";
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export default function CreateProjectModal({ onCreated, onClose }: CreateProjectModalProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  useModal("create-project");
  const wsl = useWslProjectLocation();
  const projectsDir = useAppStore((s) => s.projectsDir);
  const defaultClaudeMdPath = useAppStore((s) => s.defaultClaudeMdPath);
  const defaultAgentsMdPath = useAppStore((s) => s.defaultAgentsMdPath);
  const defaultUseSingleSourcePointers = useAppStore((s) => s.defaultUseSingleSourcePointers);
  const customScaffolds = useAppStore((s) => s.customScaffolds);
  const servers = useAppStore((s) => s.servers);

  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [existsWarning, setExistsWarning] = useState(false);
  const [locationId, setLocationId] = useState(!projectsDir && wsl ? "wsl" : "local");
  const [parents, setParents] = useState<Record<string, string>>({});
  const [remoteBrowserPath, setRemoteBrowserPath] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const groupServers = servers.length > 2;
  const locations = [
    { id: "local", label: "This computer" },
    ...(wsl ? [{ id: "wsl", label: wsl.distro }] : []),
    ...(groupServers ? [] : servers.map((s) => ({ id: s.id, label: s.name }))),
  ];
  const isLocal = locationId === "local";
  const isWsl = locationId === "wsl";
  const remoteServer = servers.find((s) => s.id === locationId);
  const remoteServerHasKey = !!(remoteServer && remoteServer.authMethod === "ssh-key" && remoteServer.sshKeyPath);

  const canBrowse = isLocal || (isWsl && !!wsl) || remoteServerHasKey;
  const defaultParent = isLocal
    ? projectsDir
    : isWsl && wsl
      ? remoteJoin(wsl.home, "projects")
      : remoteServer?.projectsDir ?? "";
  const parentInput = parents[locationId] ?? defaultParent;
  const setParent = (path: string) => {
    setError("");
    setParents((prev) => ({ ...prev, [locationId]: path }));
  };

  const pickLocation = (id: string) => {
    setLocationId(id);
    setError("");
  };

  // Build initial scaffold rows from settings. Rebuilt only when defaults/customs change.
  const [selectedRows, setRows] = useState<ScaffoldRow[]>(() =>
    buildInitialRows(
      defaultClaudeMdPath,
      defaultAgentsMdPath,
      customScaffolds,
    ),
  );
  const [singleSource, setSingleSource] = useState(defaultUseSingleSourcePointers);
  // Show and submit the same canonical file, even when it has no template.
  const rows = useMemo(() => singleSource
    ? selectedRows.map((row) => row.role === "agents" ? { ...row, checked: true } : row)
    : selectedRows, [selectedRows, singleSource]);

  // If the user opens Settings and changes defaults while the modal is open, refresh rows.
  useEffect(() => {
    setRows(
      buildInitialRows(
        defaultClaudeMdPath,
        defaultAgentsMdPath,
        customScaffolds,
      ),
    );
  }, [defaultClaudeMdPath, defaultAgentsMdPath, customScaffolds]);

  const trimmed = name.trim();
  const validationError = validateName(trimmed);

  const parent = parentInput.trim();
  const localParent = isWsl ? wslProjectParent(wsl?.distro ?? "", parent) : parent;
  const windowsFolder = isLocal && isWindows();
  const parentOk = windowsFolder
    ? /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(parent)
    : isWsl ? !!localParent : parent.startsWith("/");
  const sep = localParent.includes("\\") ? "\\" : "/";
  const fullPath = !parentOk || !trimmed ? "" : remoteServer
    ? remoteJoin(parent, trimmed)
    : `${localParent.replace(/[\\/]+$/, "")}${sep}${trimmed}`;
  const preview = isWsl && fullPath ? remoteJoin(parent, trimmed) : fullPath;

  const browseParent = async () => {
    if (remoteServer) {
      // Start near this server's previous projects when no default was set.
      // A stale mount is only a browsing hint, never a creation destination.
      const recent = useAppStore.getState().recentProjects.find(
        (p) => p.serverId === remoteServer.id && p.path.startsWith("/") && !p.isJira,
      );
      const lastParent = recent?.path.replace(/\/+$/, "").replace(/\/[^/]*$/, "");
      setRemoteBrowserPath(parentOk ? parent : lastParent || "/");
      return;
    }
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: isWsl ? `Choose a folder in ${wsl?.distro}` : "Choose a projects folder",
        defaultPath: parentOk ? localParent : isWsl && wsl ? wslProjectParent(wsl.distro, wsl.home) : undefined,
      });
      if (!selected) return;
      if (isLocal) {
        setParent(selected);
        return;
      }
      if (!wsl) return;
      const path = fromWslFolderPicker(wsl.distro, selected);
      if (!path) {
        setError(`Choose a folder inside ${wsl.distro}.`);
        return;
      }
      setParent(path);
    } catch (err) {
      setError(String(err));
    }
  };

  const canCreate = !!fullPath && !validationError && !creating && canBrowse;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setExistsWarning(false);
    if (!fullPath || validationError || !canBrowse) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const names = remoteServer
          ? (await invoke<string[]>("ssh_ls", {
              host: remoteServer.host,
              username: remoteServer.username,
              path: parent,
              identityFile: remoteServer.sshKeyPath,
            })).map((entry) => entry.replace(/\/$/, ""))
          : (await invoke<{ name: string }[]>("list_dir", { path: localParent })).map((entry) => entry.name);
        if (!cancelled) {
          setExistsWarning(names.some((n) => isWsl ? n === trimmed : n.toLowerCase() === trimmed.toLowerCase()));
        }
      } catch {
        // The parent may not exist yet. Creation will make it.
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmed, fullPath, localParent, validationError, isWsl, remoteServer, parent, canBrowse]);

  const toggleRow = (key: string) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        // In pointer mode, AGENTS.md cannot be unchecked.
        if (singleSource && r.role === "agents") return r;
        return { ...r, checked: !r.checked };
      }),
    );
  };

  const browseRow = async (key: string) => {
    try {
      const selected = await openDialog({
        directory: false,
        multiple: false,
        title: "Select template file",
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (selected && typeof selected === "string") {
        setRows((prev) =>
          prev.map((r) => (r.key === key ? { ...r, sourcePath: selected, checked: true } : r)),
        );
      }
    } catch {
      /* cancelled */
    }
  };

  const handleCreate = useCallback(async () => {
    if (!canCreate) return;
    setCreating(true);
    setError("");
    try {
      const scaffolds = rows
        .filter((r) => r.checked && r.filename.length > 0)
        .map((r) => ({
          filename: r.filename,
          source: r.sourcePath || null,
          role: r.role,
        }));
      if (remoteServer) {
        await createRemoteProject(remoteServer, fullPath, scaffolds, singleSource);
        onCreated(trimmed, fullPath, remoteServer.id);
      } else {
        await invoke("create_project", {
          projectDir: fullPath,
          scaffolds,
          singleSourcePointers: singleSource,
        });
        onCreated(trimmed, fullPath);
      }
    } catch (err) {
      setError(String(err));
      setCreating(false);
    }
  }, [canCreate, fullPath, rows, singleSource, trimmed, onCreated, remoteServer]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && canCreate) {
        e.preventDefault();
        handleCreate();
      } else if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    },
    [canCreate, handleCreate, onClose],
  );

  // Give the form its natural height. Use the backdrop's spare space first,
  // then scale only if even a centered panel cannot fit the viewport.
  useLayoutEffect(() => {
    const panel = overlayRef.current!;
    const fit = () => {
      const available = Math.max(1, window.innerHeight - 24);
      const height = panel.offsetHeight;
      const lift = Math.min(window.innerHeight * 0.12, Math.max(0, (available - height) / 2));
      panel.style.transform = `translateY(-${lift}px) scale(${Math.min(1, available / height)})`;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(panel);
    window.addEventListener("resize", fit);
    fit();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, []);

  const [page, setPage] = useState(0);
  const pageSize = 3;
  const pageCount = Math.ceil(rows.length / pageSize);
  const currentPage = Math.min(page, pageCount - 1);

  return (
    <>
    <div
      style={{
        ...MODAL_BACKDROP,
        padding: 12,
        backgroundColor: "rgba(0,0,0,0.6)",
        zIndex: 200,
      }}
      onClick={onClose}
    >
      <div
        ref={overlayRef}
        role="dialog"
        aria-modal="true"
        aria-label="Create New Project"
        style={{
          maxWidth: 520,
          width: "100%",
          backgroundColor: "var(--ezy-surface-raised)",
          border: "1px solid var(--ezy-border)",
          borderRadius: "calc(var(--ezy-radius-scale, 1) * 10px)",
          overflow: "hidden",
          boxShadow: "0 24px 64px rgba(0,0,0,0.5)",
          display: "flex",
          flexDirection: "column",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            height: 32,
            padding: "0 16px",
            borderBottom: "1px solid var(--ezy-border)",
            backgroundColor: "var(--ezy-surface)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 13px)", fontWeight: 600, color: "var(--ezy-text)" }}>
            Create New Project
          </span>
          <ModalCloseButton onClose={onClose} />
        </div>

        <div style={{ padding: "12px 16px" }}>
          {(wsl || servers.length > 0) && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-text-muted)", marginBottom: 5, fontWeight: 500 }}>
                Location
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                {locations.map((loc) => (
                  <button
                    key={loc.id}
                    aria-pressed={locationId === loc.id}
                    onClick={() => pickLocation(loc.id)}
                    title={loc.label}
                    style={{
                      padding: "5px 12px",
                      fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
                      fontWeight: 600,
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
                      cursor: "pointer",
                      color: locationId === loc.id ? "#fff" : "var(--ezy-text-secondary)",
                      backgroundColor: locationId === loc.id ? "var(--ezy-accent-dim)" : "var(--ezy-surface)",
                      border: `1px solid ${locationId === loc.id ? "var(--ezy-accent-dim)" : "var(--ezy-border)"}`,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {loc.label}
                  </button>
                ))}
                {groupServers && (
                  <select
                    aria-label="Remote server"
                    value={remoteServer?.id ?? ""}
                    onChange={(e) => pickLocation(e.target.value)}
                    style={{
                      minWidth: 0, padding: "4px 8px", fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
                      backgroundColor: remoteServer ? "var(--ezy-accent-dim)" : "var(--ezy-surface)",
                      color: "var(--ezy-text)", borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
                    }}
                  >
                    <option value="" disabled>Server</option>
                    {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                )}
              </div>
              {remoteServer && !remoteServerHasKey && (
                <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-red)", marginTop: 6 }}>
                  Set up an SSH key for this server in the Servers panel.
                </div>
              )}
            </div>
          )}

          <div style={{ marginBottom: 10 }}>
            <label htmlFor="project-parent" style={{ display: "block", fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-text-muted)", marginBottom: 5, fontWeight: 500 }}>
              Parent directory
            </label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                id="project-parent"
                type="text"
                value={parentInput}
                onChange={(e) => setParent(e.target.value)}
                placeholder={windowsFolder ? "Choose a projects folder" : "/home/user/projects"}
                spellCheck={false}
                style={{
                  flex: 1,
                  padding: "8px 10px",
                  fontSize: "calc(var(--ezy-font-scale, 1) * 13px)",
                  color: "var(--ezy-text)",
                  backgroundColor: "var(--ezy-surface)",
                  border: "1px solid var(--ezy-border)",
                  borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
                  outlineColor: "var(--ezy-accent)",
                  fontFamily: "inherit",
                  boxSizing: "border-box",
                  minWidth: 0,
                }}
              />
              <button
                onClick={browseParent}
                disabled={!canBrowse}
                style={{
                  padding: "3px 12px",
                  fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
                  fontWeight: 500,
                  color: "var(--ezy-text-secondary)",
                  backgroundColor: "var(--ezy-surface-raised)",
                  border: "1px solid var(--ezy-border)",
                  borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
                  cursor: canBrowse ? "pointer" : "not-allowed",
                  opacity: canBrowse ? 1 : 0.5,
                  fontFamily: "inherit",
                  flexShrink: 0,
                }}
              >
                Browse
              </button>
            </div>
            {parent.length > 0 && !parentOk && (
              <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-red)", marginTop: 4 }}>
                {windowsFolder ? "Enter a full drive or network path." : "Enter an absolute path starting with /."}
              </div>
            )}
          </div>

          <label htmlFor="project-name" style={{ display: "block", fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-text-muted)", marginBottom: 6, fontWeight: 500 }}>
            Project Name
          </label>
          <input
            id="project-name"
            ref={inputRef}
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError("");
            }}
            onKeyDown={handleKeyDown}
            placeholder="my-project"
            style={{
              width: "100%",
              padding: "8px 10px",
              fontSize: "calc(var(--ezy-font-scale, 1) * 13px)",
              color: "var(--ezy-text)",
              backgroundColor: "var(--ezy-surface)",
              border: `1px solid ${validationError ? "var(--ezy-red)" : "var(--ezy-border)"}`,
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
              outlineColor: "var(--ezy-accent)",
              fontFamily: "inherit",
              boxSizing: "border-box",
            }}
          />

          {/* Keep the name field and scaffold controls still as validation resolves. */}
          <div style={{ minHeight: "calc(var(--ezy-font-scale, 1) * 34px)", paddingTop: 4, fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", lineHeight: 1.35, color: "var(--ezy-text-muted)" }}>
            {validationError ? (
              <div style={{ color: "var(--ezy-red)" }}>{validationError}</div>
            ) : (
              <>
                <div title={preview} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {preview}
                </div>
                {existsWarning && <div style={{ color: "var(--ezy-red)" }}>Folder exists. Matching files will be overwritten.</div>}
              </>
            )}
          </div>

          <div>
            <div
              style={{
                fontSize: "calc(var(--ezy-font-scale, 1) * 11px)",
                color: "var(--ezy-text-muted)",
                fontWeight: 500,
                marginBottom: 6,
              }}
            >
              Scaffold files
              {pageCount > 1 && (
                <span style={{ float: "right", display: "flex", gap: 8 }}>
                  <button disabled={!currentPage} onClick={() => { setPage(currentPage - 1); window.scrollTo(0, 0); }}>Previous</button>
                  {currentPage + 1} / {pageCount}
                  <button disabled={currentPage + 1 === pageCount} onClick={() => { setPage(currentPage + 1); window.scrollTo(0, 0); }}>Next</button>
                </span>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {rows.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((row) => (
                <ScaffoldRowView
                  key={row.key}
                  row={row}
                  pointerMode={singleSource}
                  onToggle={() => toggleRow(row.key)}
                  onBrowse={() => browseRow(row.key)}
                />
              ))}
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                marginTop: 12,
                padding: "8px 10px",
                border: "1px solid var(--ezy-border)",
                borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
                backgroundColor: "var(--ezy-surface)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={singleSource}
                onChange={(e) => setSingleSource(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 12px)", color: "var(--ezy-text)" }}>
                  Single source + pointers
                </div>
                <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-text-muted)", marginTop: 2, lineHeight: 1.3 }}>
                  Claude reads the pointer. Codex and Antigravity read AGENTS.md.
                </div>
              </div>
            </label>

          </div>

          {error && (
            <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-red)", marginTop: 8, overflowWrap: "anywhere" }}>{error}</div>
          )}
        </div>

        <div
          style={{
            padding: "12px 16px",
            borderTop: "1px solid var(--ezy-border)",
            backgroundColor: "var(--ezy-surface)",
            flexShrink: 0,
          }}
        >
          <button
            disabled={!canCreate}
            onClick={handleCreate}
            style={{
              width: "100%",
              padding: "8px 0",
              fontSize: "calc(var(--ezy-font-scale, 1) * 13px)",
              fontWeight: 600,
              color: canCreate ? "var(--ezy-on-accent)" : "var(--ezy-text-muted)",
              backgroundColor: canCreate ? "var(--ezy-accent)" : "var(--ezy-surface-raised)",
              border: canCreate ? "1px solid transparent" : "1px solid var(--ezy-border)",
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
              cursor: canCreate ? "pointer" : "not-allowed",
              fontFamily: "inherit",
              transition: "background-color 150ms ease",
            }}
          >
            {creating ? <LoadingDots>Creating</LoadingDots> : "Create Project"}
          </button>
        </div>
      </div>
    </div>
    {remoteBrowserPath && remoteServer && (
      <RemoteFileBrowser
        server={remoteServer}
        initialPath={remoteBrowserPath}
        onSelect={(p) => {
          setParent(p);
          setRemoteBrowserPath(null);
        }}
        onClose={() => setRemoteBrowserPath(null)}
      />
    )}
    </>
  );
}

function buildInitialRows(
  claudePath: string,
  agentsPath: string,
  customs: { id: string; filename: string; templatePath: string; enabledByDefault: boolean }[],
): ScaffoldRow[] {
  const builtIn: ScaffoldRow[] = [
    {
      key: "builtin-claude",
      filename: "CLAUDE.md",
      role: "claude",
      sourcePath: claudePath,
      checked: !!claudePath,
    },
    {
      key: "builtin-agents",
      filename: "AGENTS.md",
      role: "agents",
      sourcePath: agentsPath,
      checked: !!agentsPath,
    },
  ];

  const validCustoms = customs
    .filter((c) => c.filename.trim().length > 0 && !INVALID_CHARS.test(c.filename))
    .map<ScaffoldRow>((c) => ({
      key: `custom-${c.id}`,
      filename: c.filename.trim(),
      role: "custom",
      sourcePath: c.templatePath,
      checked: c.enabledByDefault,
    }))
    .sort((a, b) => a.filename.localeCompare(b.filename));

  return [...builtIn, ...validCustoms];
}

function ScaffoldRowView({
  row,
  pointerMode,
  onToggle,
  onBrowse,
}: {
  row: ScaffoldRow;
  pointerMode: boolean;
  onToggle: () => void;
  onBrowse: () => void;
}) {
  const isAgents = row.role === "agents";
  const isAgent = row.role === "claude" || row.role === "agents";
  const willBePointer = pointerMode && isAgent && !isAgents && row.checked;
  const disabled = pointerMode && isAgents;

  const hint = willBePointer
    ? "Points to AGENTS.md"
    : row.sourcePath ? basename(row.sourcePath) : "Starts empty";

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "4px 8px",
        borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
        backgroundColor: row.checked ? "var(--ezy-surface)" : "transparent",
        border: "1px solid",
        borderColor: row.checked ? "var(--ezy-border)" : "transparent",
      }}
    >
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flex: 1,
          minWidth: 0,
          cursor: disabled ? "default" : "pointer",
          userSelect: "none",
        }}
      >
        <input
          type="checkbox"
          checked={row.checked}
          onChange={onToggle}
          disabled={disabled}
        />
        <span style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 12px)", color: "var(--ezy-text)", flexShrink: 0, maxWidth: "55%", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={row.filename}>
          {row.filename}
        </span>
        {row.role === "custom" && (
          <span style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 10px)", color: "var(--ezy-text-muted)", flexShrink: 0 }}>
            (custom)
          </span>
        )}
        <span
          style={{
            fontSize: "calc(var(--ezy-font-scale, 1) * 11px)",
            color: willBePointer ? "var(--ezy-text-secondary)" : "var(--ezy-text-muted)",
            fontStyle: row.sourcePath || willBePointer ? "normal" : "italic",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            minWidth: 0,
          }}
          data-tooltip={willBePointer ? undefined : row.sourcePath || undefined}
        >
          {hint}
        </span>
      </label>
      <button
        onClick={onBrowse}
        style={{
          padding: "3px 10px",
          fontSize: "calc(var(--ezy-font-scale, 1) * 11px)",
          fontWeight: 500,
          color: "var(--ezy-text-secondary)",
          backgroundColor: "var(--ezy-surface-raised)",
          border: "1px solid var(--ezy-border)",
          borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
          cursor: "pointer",
          fontFamily: "inherit",
          flexShrink: 0,
        }}
      >
        Browse
      </button>
    </div>
  );
}
