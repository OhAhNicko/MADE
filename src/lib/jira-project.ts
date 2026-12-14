import { paneSessionScope, sessionInUse } from "./session-dedup";
import { sessionBinding, ownsSession } from "./session-ownership";
/**
 * Jira project orchestration — creating the project, and opening a ticket in it.
 *
 * Everything here is composition of machinery that already exists: the tab is an
 * ordinary project tab (flagged), the pane is created by the same
 * `made:split-terminal` path the Add-pane menu uses, the ticket's conversation is
 * an ordinary Claude/Codex/Antigravity session in the existing per-project session
 * registry, and the browser is the existing one-per-tab browser pane. The only
 * genuinely new idea is that a ticket key names the session.
 */

import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store";
import type { PaneLayout, ProjectSession, Tab } from "../types";
import { setPendingPrompt, clearPendingPrompt } from "../store/terminalSlice";
import { rememberTicketForTerminal, clearTicketForTerminal, parkedTicketName } from "./jira-session";
import { defaultJiraSiteIn, siteForTab } from "./jira-sites";
import { generateTerminalId } from "./layout-utils";
import {
  addJiraTermToPair,
  appendJiraPair,
  buildJiraPair,
  buildJiraTermLeaf,
  findJiraPair,
  findJiraTermLeaf,
  jiraBaseTicket,
  jiraInstanceKey,
  listJiraInstanceKeys,
  removeJiraInstanceTerm,
} from "./jira-layout";
import {
  requestJiraTicket,
  type JiraTicketContext,
  type JiraTicketResult,
} from "../components/NewJiraTicketModal";
import { buildJiraPrompt, buildTicketUrl, DEFAULT_JIRA_PROMPT } from "./jira";
import { jiraCliOfSession, type JiraCli } from "./jira-mcp";
import { makeJiraVirtualDir, cachedHomeDir, jiraFsCwd } from "./jira-virtual-dir";
import { useJiraNotifyStore } from "../store/jiraNotifyStore";

/** The remembered new-ticket model for a CLI. Claude's is a tier alias; the
 *  other two are literal slugs, because neither CLI has aliases. */
export function rememberedModel(
  store: { jiraClaudeModel: string | null; jiraCodexModel: string | null; jiraAgyModel: string | null },
  cli: JiraCli,
): string | null {
  if (cli === "codex") return store.jiraCodexModel;
  if (cli === "agy") return store.jiraAgyModel;
  return store.jiraClaudeModel;
}

/**
 * Ask for a ticket key. Also asks for the Jira base URL the first time, because
 * without it there is nowhere to point the browser and a dialog that silently
 * does half the job is worse than one extra field once.
 *
 * Pass the TAB so the dialog can offer the CLI-group (folder) picker on keyed
 * projects and preselect the project's last-used group.
 */
export async function askForTicket(
  tab?: Pick<Tab, "workingDir" | "jiraProjectKey">,
): Promise<JiraTicketResult | null> {
  // The dialog itself (NewJiraTicketModal) owns the acronym/number split,
  // remembered acronyms, the Swedish toggle and the first-run Jira address —
  // including persisting all of them.
  const ctx: JiraTicketContext | undefined = tab
    ? { projectDir: tab.workingDir, showGroups: !!tab.jiraProjectKey }
    : undefined;
  return requestJiraTicket(ctx);
}

/** Does `filename` already exist in `dir` (case-insensitive), locally or on a
 *  server? Best-effort: an unreadable dir reports false rather than blocking. */
export async function jiraFileExists(
  dir: string,
  filename: string,
  server?: { host: string; username: string; authMethod: string; sshKeyPath?: string } | null,
): Promise<boolean> {
  const lower = filename.toLowerCase();
  try {
    if (server) {
      const entries = await invoke<string[]>("ssh_ls", {
        host: server.host,
        username: server.username,
        path: dir,
        identityFile: server.authMethod === "ssh-key" && server.sshKeyPath ? server.sshKeyPath : null,
      });
      return entries.some((e) => e.replace(/\/$/, "").toLowerCase() === lower);
    }
    const entries = await invoke<{ name: string }[]>("list_dir", { path: dir });
    return entries.some((e) => e.name.toLowerCase() === lower);
  } catch {
    return false;
  }
}

export interface CreateJiraProjectOptions {
  /** Source folder the Jira work runs against (local path or remote absolute path). */
  path: string;
  /** Set when the folder lives on a remote server. */
  serverId?: string;
  /** Local template file copied in as CLAUDE.md. Skipped (never overwritten)
   *  when the folder already has a CLAUDE.md — Jira projects point at existing
   *  repos, so an existing file always wins. */
  claudeTemplatePath?: string;
  /** Which Jira site this project's tickets live on. Defaults to the default
   *  site (one site per project by design). */
  siteId?: string;
}

export type JiraTemplateOutcome = "written" | "skipped-exists" | "none";

/**
 * Create a Jira project bound to a source folder (local or remote).
 *
 * The tab starts with a null layout — no panes at all — so the first ticket's
 * pane becomes the layout root and the browser can then be added as a proper
 * full-height right column. Seeding a browser-only layout instead would make the
 * first ticket a 50/50 grid split, which is not the arrangement we want.
 */
export async function createJiraProjectAt(
  opts: CreateJiraProjectOptions,
): Promise<{ tabId: string; template: JiraTemplateOutcome }> {
  const store = useAppStore.getState();
  const server = opts.serverId ? store.servers.find((s) => s.id === opts.serverId) : null;

  let template: JiraTemplateOutcome = "none";
  if (opts.claudeTemplatePath) {
    if (await jiraFileExists(opts.path, "CLAUDE.md", server)) {
      template = "skipped-exists";
    } else {
      const content = await invoke<string>("read_file", { path: opts.claudeTemplatePath });
      if (server) {
        await invoke("ssh_write_file", {
          host: server.host,
          username: server.username,
          path: `${opts.path.replace(/\/+$/, "")}/CLAUDE.md`,
          content,
          identityFile: server.authMethod === "ssh-key" && server.sshKeyPath ? server.sshKeyPath : null,
        });
      } else {
        const sep = opts.path.includes("\\") ? "\\" : "/";
        await invoke("write_file", { path: `${opts.path}${sep}CLAUDE.md`, content });
      }
      template = "written";
    }
  }

  const folder = opts.path.split(/[\\/]/).filter(Boolean).pop() || "Jira";
  const siteId = opts.siteId || defaultJiraSiteIn(store);
  const tabId = store.addTabWithLayout(`Jira · ${folder}`, opts.path, null, opts.serverId, {
    isJiraProject: true,
    jiraSiteId: siteId || undefined,
  });

  store.addRecentProject({
    path: opts.path,
    name: folder,
    serverId: opts.serverId,
    isJira: true,
    jiraSiteId: siteId || undefined,
  });
  return { tabId, template };
}

/**
 * Create (or focus) a KEYED Jira project: a tab bound to a site + project key
 * (SUPPORT, DEV, …) instead of a folder. Its identity — Tab.workingDir and
 * RecentProject.path — is the virtual `jira://<host>/<KEY>` string, so all the
 * path-keyed machinery (session registry, recents, site resolution) works
 * unchanged; panes spawn in a real fallback dir via terminalSlice's translation.
 * Folder handling proper is the follow-up step.
 *
 * Same site+key twice focuses the existing tab: the virtual dir IS the
 * dedupe key, and two tabs with one registry would show each other's rows.
 */
export function createKeyedJiraProject(opts: {
  siteId: string;
  projectKey: string;
}): { tabId: string } {
  const store = useAppStore.getState();
  const dir = makeJiraVirtualDir(opts.siteId, opts.projectKey);
  // The tab opens on its Assigned list — fetch NOW instead of waiting out the
  // 60s poll cadence, so the first paint has rows for the top-ticket preview.
  // Dynamic import: jira-notify statically imports this module (openJiraTicket).
  void import("./jira-notify")
    .then((m) => m.refreshJiraNow(opts.siteId))
    .catch(() => {});
  const existing = store.tabs.find((t) => t.isJiraProject && t.workingDir === dir);
  const recent = {
    path: dir,
    name: opts.projectKey,
    isJira: true,
    jiraSiteId: opts.siteId,
    jiraProjectKey: opts.projectKey,
  };
  if (existing) {
    store.setActiveTab(existing.id);
    store.addRecentProject(recent);
    return { tabId: existing.id };
  }
  // Null layout for the same reason as createJiraProjectAt: the first ticket's
  // pane must become the layout root.
  const tabId = store.addTabWithLayout(`Jira · ${opts.projectKey}`, dir, null, undefined, {
    isJiraProject: true,
    jiraSiteId: opts.siteId,
    jiraProjectKey: opts.projectKey,
  });
  store.addRecentProject(recent);
  return { tabId };
}

interface OpenTicketOptions {
  ticket: string;
  /** Which CLI runs the ticket pane. Defaults to Claude — every ticket opened
   *  before the picker existed is a Claude conversation. */
  cli?: JiraCli;
  /** Omitted when reopening — the resumed conversation already has its prompt.
   *  Mutually exclusive with `english` (the dialog enforces it). */
  swedish?: boolean;
  english?: boolean;
  /** Model for the fresh pane: a Claude `--model` alias ("fable" | "opus" |
   *  "sonnet" | "haiku"), or a model ID for Codex or Antigravity.
   *  Omitted/null = the CLI's own default. Fresh conversations
   *  only — a resumed session keeps whatever it ran on. */
  model?: string | null;
  /** Duplicate number (2+): names the session "TICKET #n" and nests the pane
   *  into the base ticket's pair, sharing its browser. Absent = the original. */
  instance?: number;
  /** Fresh conversation WITHOUT the investigation prompt (duplicate "empty"). */
  noPrompt?: boolean;
  /** Duplicate-as-fork: the fresh pane starts as an exact copy of this source
   *  conversation (`--resume <id> --fork-session`). No prompt is sent. */
  forkFromSessionId?: string;
  /** Resume this session instead of starting a fresh conversation. */
  resumeId?: string;
  /** Real folder the CLI pane spawns in — a CLI "group" folder chosen in the
   *  new-ticket dialog (keyed projects only). Absent: fresh panes use the
   *  tab's workingDir (virtual dirs translate to the fallback), and RESUMES
   *  use the row's remembered `cwd` — the transcript lives under it. */
  cwd?: string | null;
  /** Whether the canvas switches to the ticket being opened. Default true —
   *  every human-initiated open (rail click, new-ticket dialog, duplicate)
   *  means "show me this". Only the pasted-ticket detector in manual mode
   *  passes false, and it must be a flag rather than a select-then-restore:
   *  restoring afterwards would flash the canvas through the new pair. */
  select?: boolean;
}

/**
 * Open (or reopen) a ticket in a Jira project: an AI pane in the project's
 * folder, plus the browser pointed at the ticket.
 */
export function openJiraTicket(tabId: string, opts: OpenTicketOptions): void {
  const store = useAppStore.getState();
  const tab = store.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  const cli: JiraCli = opts.cli ?? "claude";
  const instance = opts.instance && opts.instance > 1 ? opts.instance : undefined;
  const instKey = jiraInstanceKey(opts.ticket, instance);
  const terminalId = generateTerminalId();
  const sourceId = opts.resumeId ?? opts.forkFromSessionId;
  const row = sourceId
    ? store.projectSessions[tab.workingDir.replace(/\\/g, "/")]?.find(s => s.id === sourceId && s.ticket === opts.ticket)
    : undefined;
  const spawnCwd = opts.cwd ?? row?.cwd ?? undefined;
  const cwd = jiraFsCwd(spawnCwd ?? tab.workingDir, store.projectsDir?.trim() || cachedHomeDir());
  const scope = paneSessionScope(cli, cwd, tab.backend, tab.serverId);
  // Notification and pasted-ticket paths can supply ids without a manual
  // picker choice. Never turn a legacy Jira row into new evidence.
  const verified = row?.type === cli && ownsSession(row, scope);
  const resume = verified && opts.resumeId && !sessionInUse(opts.resumeId, terminalId)
    ? opts.resumeId : undefined;
  const fork = verified && cli === "claude" && opts.forkFromSessionId
    ? { sourceSessionId: opts.forkFromSessionId, newSessionId: crypto.randomUUID() }
    : undefined;

  // Everything the spawn needs must be parked BEFORE the pane is asked for:
  // the spawn reads it, and it can begin as soon as the pane mounts.
  //
  // A resumed conversation must NOT be re-prompted — it already contains the
  // investigation, and a second copy would just make Claude start over. It also
  // needs no ticket parking, because its session id is already known here.
  // A fork carries the source conversation, so it gets no prompt either.
  if (!resume) {
    if (!opts.noPrompt && !sourceId) {
      setPendingPrompt(
        terminalId,
        buildJiraPrompt(
          store.jiraPromptTemplate || DEFAULT_JIRA_PROMPT,
          opts.ticket,
          opts.swedish ? "sv" : opts.english ? "en" : undefined,
        ),
      );
    }
    rememberTicketForTerminal(terminalId, {
      ticket: opts.ticket,
      instance,
      cli,
      model: opts.model ?? undefined,
      fork,
      projectDir: tab.workingDir,
    });
  } else {
    // Resumes park too, but only the name-bearing fields: the spawn re-asserts
    // the row's (possibly user-edited) name via `--name`, which is how a MADE-
    // side rename reaches the CLI title. Fork/mint stay off because the pane's
    // leaf carries the resume id.
    rememberTicketForTerminal(terminalId, {
      ticket: opts.ticket,
      instance,
      cli,
      name: row?.name,
      projectDir: tab.workingDir,
    });
  }

  // Per-ticket canvas: the ticket gets its own fixed pair (Claude pane + own
  // browser on the ticket URL) appended to the tab layout; the canvas then
  // switches to it. No made:split-terminal round-trip — the pair is built
  // directly, so this works even when the tab wasn't active yet.
  const select = opts.select !== false;
  if (select && store.activeTabId !== tabId) store.setActiveTab(tabId);

  // Selecting a ticket means SHOWING it: the canvas only renders pane pairs
  // while the rail is on its CLI list (Assigned/Unassigned fill it with the
  // list preview instead — and Assigned is the default). Without this, a
  // ticket opened from the new-ticket dialog or a notification spawns its
  // pane invisibly behind the preview.
  const showPairCanvas = () => {
    const notify = useJiraNotifyStore.getState();
    notify.setRailTab(tabId, "tickets");
    notify.setAssignedPreview(tabId, undefined);
  };

  if (findJiraTermLeaf(tab.layout, instKey)) {
    // This instance is already open (e.g. rail double-fire) — just switch.
    clearPendingPrompt(terminalId);
    clearTicketForTerminal(terminalId);
    if (select) {
      showPairCanvas();
      store.setSelectedJiraTicket(tabId, instKey);
    }
    return;
  }

  store.addTerminal(terminalId, cli, spawnCwd ?? tab.workingDir, tab.serverId);
  const term = buildJiraTermLeaf(instKey, terminalId, resume, cli, spawnCwd);
  if (resume) term.sessionBinding = sessionBinding(scope, resume);
  const basePair = findJiraPair(tab.layout, opts.ticket);
  if (basePair && tab.layout) {
    // The ticket is already on the canvas — nest this instance's pane next to
    // its existing terminal(s). The ticket's single browser stays where it is,
    // shared by every instance.
    store.updateTabLayout(tabId, addJiraTermToPair(tab.layout, opts.ticket, term));
  } else {
    // The tab's site is baked into the pair's browser URL here — and the URL
    // persists with the layout, which is what lets open pairs keep their site
    // when the project is later re-pointed.
    const url = buildTicketUrl(siteForTab(tab), opts.ticket) ?? "about:blank";
    const pair = buildJiraPair(opts.ticket, term, url, store.jiraClaudeSide ?? "left");
    store.updateTabLayout(tabId, appendJiraPair(tab.layout, pair));
  }
  // `select: false` still selects when the tab has nothing selected: a canvas
  // with panes and no selection renders empty, which is worse than switching.
  // The rail flip stays behind `select` alone though — the pasted-ticket
  // detector's background opens must not yank the user off the list they're
  // reading.
  if (select) showPairCanvas();
  if (select || !tab.selectedJiraTicket) store.setSelectedJiraTicket(tabId, instKey);

  // A reopened ticket's session id is already known, so name it now. A fresh
  // one is named by the spawn, which mints the id (see jira-session.ts).
  if (resume) {
    store.registerProjectSession(tab.workingDir, {
      id: resume,
      name: parkedTicketName({ ticket: opts.ticket, instance }),
      type: cli,
      createdAt: Date.now(),
      // Load-bearing: the upsert in sessionSlice returns early for renamed
      // sessions, which is what stops Claude's auto-detected summary from
      // overwriting the ticket key later.
      isRenamed: true,
      ticket: opts.ticket,
      ticketInstance: instance,
      cwd: spawnCwd,
    });
  }
}

export type JiraDuplicateMode = "fork" | "prompt" | "empty";

/**
 * Duplicate a ticket row into a new instance ("SUPPORT-24920 #2"): a second,
 * independent conversation on the same ticket, nested into the ticket's pair so
 * both instances share its browser pane. Three flavors:
 * - `fork`   — exact copy of the source conversation (`--fork-session`)
 * - `prompt` — fresh conversation, investigation prompt re-sent
 * - `empty`  — fresh conversation, nothing sent
 *
 * The copy runs the SOURCE row's CLI, not the dialog's current pick: a
 * duplicate of a Codex conversation that came back as Claude would be a
 * different conversation wearing the same ticket number. `fork` is Claude-only
 * (no other CLI can fork a session) and the rail hides it elsewhere.
 */
export function duplicateJiraTicket(
  tabId: string,
  source: ProjectSession,
  mode: JiraDuplicateMode,
): void {
  const store = useAppStore.getState();
  const tab = store.tabs.find((t) => t.id === tabId);
  if (!tab || !source.ticket) return;
  const ticket = source.ticket;
  // Next free instance number across ALL rows of this ticket (open, closed,
  // archived) — numbers are never reused, or two rows could share a name.
  const siblings = (store.projectSessions[tab.workingDir.replace(/\\/g, "/")] ?? []).filter(
    (s) => s.ticket === ticket,
  );
  const instance = Math.max(1, ...siblings.map((s) => s.ticketInstance ?? 1)) + 1;
  // Once a group forms, every sibling carries the numbered convention: rows
  // still named with the bare ticket key are renumbered ("SUPPORT-1" →
  // "SUPPORT-1 #1"), in the rail at once and in the Claude title via --name
  // the next time that pane launches (a RUNNING pane can't be renamed from
  // outside). Custom names are left alone; the collapse effect in the rail
  // reverses this when the group shrinks back to one row.
  for (const s of siblings) {
    if (s.name === ticket) {
      store.renameProjectSession(tab.workingDir, s.id, `${ticket} #${s.ticketInstance ?? 1}`);
    }
  }
  const cli = jiraCliOfSession(source.type);
  openJiraTicket(tabId, {
    ticket,
    instance,
    cli,
    // Fresh duplicates reuse the remembered dialog defaults for that CLI; a
    // fork keeps whatever model the source conversation was already running on.
    model: mode === "fork" ? undefined : rememberedModel(store, cli),
    swedish: store.jiraReplyInSwedish,
    english: store.jiraReplyInEnglish,
    noPrompt: mode === "empty",
    forkFromSessionId: mode === "fork" ? source.id : undefined,
    // A duplicate works the same ticket — same CLI group folder as its source.
    cwd: source.cwd,
  });
}

/**
 * Close ONE instance's pane in EVERY tab of this project — the archive/delete
 * safety net. The rail's own close only searches the clicked tab, but a second
 * tab on the same project can hold the same ticket's pane, and whatever stays
 * in a persisted layout is respawned (`claude --resume`) on the next launch —
 * an archived ticket left open elsewhere would resume forever.
 */
export function closeJiraInstanceInAllTabs(projectDir: string, instKey: string): void {
  const store = useAppStore.getState();
  const projectKey = projectDir.replace(/\\/g, "/");
  const ticket = jiraBaseTicket(instKey);
  for (const t of store.tabs) {
    if (!t.layout) continue;
    if ((t.workingDir ?? "").replace(/\\/g, "/") !== projectKey) continue;
    const leaf = findJiraTermLeaf(t.layout, instKey);
    if (!leaf) continue;
    const next = removeJiraInstanceTerm(t.layout, instKey);
    store.removeTerminals([leaf.terminalId]);
    // Resume spawns park a name record the mint path never consumes.
    clearTicketForTerminal(leaf.terminalId);
    store.updateTabLayout(t.id, next);
    if (t.selectedJiraTicket === instKey) {
      const remaining = listJiraInstanceKeys(next);
      const sibling = remaining.find((k) => jiraBaseTicket(k) === ticket);
      store.setSelectedJiraTicket(t.id, sibling ?? remaining[0]);
    }
  }
}

/**
 * Startup safety net: prune every ARCHIVED session's pane from every tab
 * layout. Called from main.tsx BEFORE the first render — i.e. before any pane
 * mounts and respawns `claude --resume` — so stale persisted state (an
 * archive-time close that missed, or layouts written by older builds) can
 * never resume an archived conversation. Self-healing: whatever the gap that
 * let the pair survive, it is gone by the time anything can spawn from it.
 */
export function pruneArchivedJiraPanes(): void {
  const store = useAppStore.getState();
  for (const t of store.tabs) {
    if (!t.isJiraProject || !t.layout) continue;
    const sessions = store.projectSessions[(t.workingDir ?? "").replace(/\\/g, "/")] ?? [];
    const archivedIds = new Set(sessions.filter((s) => s.archived).map((s) => s.id));
    if (archivedIds.size === 0) continue;
    let layout: PaneLayout | null = t.layout;
    const doomed: string[] = [];
    for (const instKey of listJiraInstanceKeys(layout)) {
      const leaf = findJiraTermLeaf(layout, instKey);
      // A leaf without a resume id is a pane mid-mint — it cannot belong to
      // an archived row, whose session id is known by definition.
      if (!leaf?.sessionResumeId || !archivedIds.has(leaf.sessionResumeId)) continue;
      doomed.push(leaf.terminalId);
      clearTicketForTerminal(leaf.terminalId);
      layout = removeJiraInstanceTerm(layout, instKey);
    }
    if (doomed.length === 0) continue;
    store.removeTerminals(doomed);
    store.updateTabLayout(t.id, layout);
    if (t.selectedJiraTicket && !listJiraInstanceKeys(layout).includes(t.selectedJiraTicket)) {
      store.setSelectedJiraTicket(t.id, listJiraInstanceKeys(layout)[0]);
    }
  }
}

/** Show a ticket's Jira page. In the per-ticket canvas each ticket owns its
 *  browser pane, so this just selects the ticket's pair when it exists —
 *  NEVER openOrUpdateBrowserPane into a pair layout (a stray browser pane
 *  would make the migration effect read it as a legacy grid and rebuild). */
export function navigateToTicket(tabId: string, ticket: string): void {
  const store = useAppStore.getState();
  const tab = store.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  if (findJiraPair(tab.layout, ticket)) {
    store.setSelectedJiraTicket(tabId, ticket);
    return;
  }
  // No pair open for this ticket (closed session row) — open it externally
  // rather than mutating the pair layout.
  const url = buildTicketUrl(siteForTab(tab), ticket);
  if (url) window.open(url, "_blank", "noopener,noreferrer");
}
