import { useMemo, useState, type ComponentType, type ReactNode } from "react";
import { usePromptLibrary } from "../hooks/usePromptLibrary";
import { clearSentPrompts } from "../lib/clear-sent-prompts";
import { library, projectKey, SENT_LIMIT, SENT_LIMITS } from "../lib/prompt-library";
import { confirmAction } from "../lib/prompt-modal";
import { useAppStore } from "../store";
import { projectDisplayName } from "../store/recentProjectsSlice";

// Use SettingsPane's controls so these rows participate in settings search.
interface Props {
  Row: ComponentType<{ label: string; description?: string; vertical?: boolean; children: ReactNode }>;
  Dropdown: ComponentType<{
    ariaLabel: string;
    disabled: boolean;
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: string }[];
    width: number;
    placeholder?: string;
  }>;
}

const limits = SENT_LIMITS.map(n => ({
  value: String(n),
  label: n === 0 ? "Unlimited" : n.toLocaleString() + (n === SENT_LIMIT ? " (default)" : ""),
}));
const countLabel = (n: number) => n.toLocaleString() + (n === 1 ? " sent prompt" : " sent prompts");

export default function PromptHistorySettings({ Row, Dropdown }: Props) {
  const { limit, projects, historyVersion, ready, error } = usePromptLibrary();
  const recent = useAppStore(s => s.recentProjects);
  const servers = useAppStore(s => s.servers);
  const [scope, setScope] = useState(() => {
    const { tabs, activeTabId } = useAppStore.getState();
    const tab = tabs.find(t => t.id === activeTabId);
    return tab?.workingDir ? projectKey({ path: tab.workingDir, serverId: tab.serverId }) : "";
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");

  // Only project counts are needed, even when retention is unlimited.
  const total = projects.reduce((sum, p) => sum + p.count, 0);
  const choices = useMemo(() => projects.map(({ project, count }) => {
    const value = projectKey(project);
    if (!project) return { value, count, label: "Earlier history", location: "Earlier history" };
    const { path, serverId } = project;
    const server = serverId ? servers.find(s => s.id === serverId) : undefined;
    const host = serverId ? " · " + (server?.name || server?.host || serverId) : "";
    const name = projectDisplayName(recent, path, serverId) + host;
    return { value, count, label: name, location: path + host };
  }).sort((a, b) => a.label.localeCompare(b.label)), [projects, recent, servers]);
  const selected = choices.find(p => p.value === scope);
  const count = scope === "*" ? total : selected?.count ?? 0;
  const options = [
    { value: "*", label: "All projects · " + total.toLocaleString() },
    ...choices.map(({ value, label, count, location }, i) => ({
      value,
      label: label + " · " + count.toLocaleString() +
        (choices[i - 1]?.label === label || choices[i + 1]?.label === label ? " · " + location : ""),
    })),
  ];

  async function perform(action: () => Promise<void>) {
    if (busy || !ready) return;
    setBusy(true);
    setFailure("");
    setNotice("");
    try { await action(); }
    catch (e) { setFailure(e instanceof Error ? e.message : "Could not update prompt history."); }
    finally { setBusy(false); }
  }

  function changeLimit(value: string) {
    const next = Number(value);
    if (next === limit) return;
    void perform(async () => {
      const removals = next === 0 ? 0 : projects.reduce((sum, p) => sum + Math.max(0, p.count - next), 0);
      if (removals && !await confirmAction({
        title: "Delete " + countLabel(removals) + "?",
        detail: "Each project will keep its latest " + next.toLocaleString() +
          " prompts. Older entries will be removed from this device. This cannot be undone.",
        confirmLabel: "Delete and set limit",
        danger: true,
      })) return;
      await library.setLimit(next, removals, historyVersion);
      if (removals) setNotice("Removed " + countLabel(removals) + ".");
    });
  }

  function clearHistory() {
    if (!count) return;
    void perform(async () => {
      if (!await confirmAction({
        title: "Clear " + countLabel(count) + "?",
        detail: (selected ? "Remove sent history for " + selected.location + "." : "Remove all sent history on this device.") +
          " Saved prompts, lists and run reports stay intact. This cannot be undone.",
        confirmLabel: "Clear history",
        danger: true,
      })) return;
      await clearSentPrompts({ scope: selected?.value, count, version: historyVersion });
      setNotice("Cleared " + countLabel(count) + ".");
    });
  }

  return <>
    <Row label="Sent prompts per project" description="Retention limit for sent prompt history.">
      <Dropdown ariaLabel="Sent prompts per project" width={140} options={limits}
        value={ready ? String(limit) : ""} placeholder="Loading…" disabled={busy || !ready}
        onChange={changeLimit}/>
    </Row>
    <Row label="Clear sent prompt history" description="Remove prompts from one project or all." vertical>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Dropdown ariaLabel="History to clear" width={244} options={options} value={total ? scope : ""}
          placeholder={!ready ? "Loading…" : total ? "Choose a project" : "No sent prompts"}
          disabled={busy || !ready || !total} onChange={value => {
            setScope(value);
            setNotice("");
            setFailure("");
          }}/>
        <button type="button" disabled={busy || !ready || !count} onClick={clearHistory} style={{
          color: "var(--ezy-text-secondary)", backgroundColor: "var(--ezy-surface)",
          fontSize: "calc(var(--ezy-font-scale, 1) * 12px)", fontFamily: "inherit", padding: "5px 10px",
          border: "1px solid var(--ezy-border)", borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
          opacity: busy || !count ? 0.5 : 1, cursor: busy || !count ? "default" : "pointer",
        }}>Clear{count ? " " + count.toLocaleString() : ""}</button>
      </div>
    </Row>
    {(failure || error || notice) && <div role={failure || error ? "alert" : "status"} style={{
      fontSize: "calc(var(--ezy-font-scale, 1) * 12px)", paddingTop: 6, overflowWrap: "anywhere",
      color: failure || error ? "var(--ezy-red)" : "var(--ezy-text-muted)",
    }}>{failure || error || notice}</div>}
  </>;
}
