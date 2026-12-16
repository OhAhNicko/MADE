import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { useAppStore } from "./store";
import { getTheme, SEMANTIC_DIFF_ADD, SEMANTIC_DIFF_REMOVE, accentTone, deriveAccentShades, ON_ACCENT_DARK, ON_ACCENT_LIGHT } from "./lib/themes";
import { uiFontStack, uiFontTracking, UI_FONT_SIZE_DEFAULT } from "./lib/ui-fonts";
import { fetchReleaseNotes } from "./lib/release-notes";
import TabBar from "./components/TabBar";
import VerticalTabBar from "./components/VerticalTabBar";
import VerticalTabBarV2 from "./components/VerticalTabBarV2";
import TemplatePicker, { type ExtraPaneType } from "./components/TemplatePicker";
import { useIsVerticalTabBar } from "./lib/use-vertical-tabbar";
import { spawnDevServer } from "./lib/spawn-dev-server";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { buildLayoutFromTemplate, stampTerminalTypes, addPaneAsGrid, generatePaneId, addKanbanPane } from "./lib/layout-utils";
import type { WorkspaceTemplate } from "./lib/workspace-templates";
import type { TerminalType } from "./types";
import Workspace from "./components/Workspace";
import DevServerTab from "./components/DevServerTab";
import ServersPanel from "./components/ServersPanel";
import KanbanBoard from "./components/KanbanBoard";
import CommandPalette, { type PaletteAction } from "./components/CommandPalette";
import SnippetPanel from "./components/SnippetPanel";
import CommandHistory from "./components/CommandHistory";
import Sidebar from "./components/Sidebar";
import GameSidebar from "./components/GameSidebar";
import WindowResizeHandles from "./components/WindowResizeHandles";
import { NativePaneVisibilityCoordinator } from "./native-term/NativePaneVisibilityCoordinator";
import { OverlayDismissOwner } from "./native-term/OverlayDismissOwner";
import { ensureFreshSession } from "./lib/native-term-bridge";
import { applyAppIcon } from "./lib/app-icon";
import { importDebugResetSeed } from "./lib/debug-reset-seed";
import { isWindows } from "./lib/platform";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { resolveWslCliPaths } from "./lib/wsl-cache";
import { resolveWindowsCliPaths } from "./lib/windows-cli-cache";
import { resolveNativeCliPaths } from "./lib/macos-cli-cache";
import { installStatuslineWrapper } from "./lib/statusline-setup";
import { useClipboardWatcher } from "./hooks/useClipboardWatcher";
import { useScreenshotFolderWatcher } from "./hooks/useScreenshotFolderWatcher";
import { useFileDrop } from "./hooks/useFileDrop";
import { useAiTimeTracker } from "./hooks/useAiTimeTracker";
import ImageInsertUndoToast from "./components/ImageInsertUndoToast";
import UploadErrorToast from "./components/UploadErrorToast";
import UndoCloseToast from "./components/UndoCloseToast";
import UndoClearToast from "./components/UndoClearToast";
import JiraDetectedTicketToast from "./components/JiraDetectedTicketToast";
import KeyboardShortcutsModal from "./components/KeyboardShortcutsModal";
import PromptHistorySearch from "./components/PromptHistorySearch";
import DevServerTerminalHost from "./components/DevServerTerminalHost";
import DevServerRestoreToast from "./components/DevServerRestoreToast";
import PaneNotificationStack from "./components/PaneNotificationStack";
import OsToastHost from "./components/OsToastHost";
import SoundPickerHost from "./components/SoundPickerHost";
import { installAudioUnlock } from "./lib/notification-sounds";
import SettingsPane from "./components/SettingsPane";
import JiraMcpStartupCheck from "./components/JiraMcpStartupCheck";
import KnowledgeMcpStartupCheck from "./components/KnowledgeMcpStartupCheck";
import GlobalContextMenu from "./components/GlobalContextMenu";
import QuitConfirmModal from "./components/QuitConfirmModal";
import WorkPanel from "./components/WorkPanel";
import { hasWork } from "./lib/work-registry";
import { recoveredTabs } from "./lib/work-recovery";
import { matchCommand, probeKeybinding, MIGRATED } from "./lib/keybindings";
import { runCommand } from "./lib/commands";
import PromptModal from "./components/PromptModal";
import UnlockKeychainModal from "./components/UnlockKeychainModal";
import CliInstallModal from "./components/CliInstallModal";
import NewJiraTicketModal from "./components/NewJiraTicketModal";
import TooltipHost from "./components/TooltipHost";
import WslHealthCheck from "./components/WslHealthCheck";
import HibernationEngine from "./components/HibernationEngine";
import KnowledgeEngine from "./components/KnowledgeEngine";
import KnowledgeToastHost from "./components/knowledge/KnowledgeToastHost";
import KnowledgeApprovalHost from "./components/knowledge/KnowledgeApprovalHost";
import KnowledgeConflictModal from "./components/knowledge/KnowledgeConflictModal";
import KnowledgeRevisionModal from "./components/knowledge/KnowledgeRevisionModal";
import KnowledgeContextPreviewModal from "./components/knowledge/KnowledgeContextPreviewModal";
import {
  useKnowledgeStore,
  knowledgeBlockedReason,
  knowledgeReadBlockedReason,
} from "./store/knowledgeStore";
import { canonicalProjectKey } from "./lib/knowledge/keys";
import {
  createNote as createKnowledgeNote,
  createHandoff as createKnowledgeHandoff,
  latestHandoff as latestKnowledgeHandoff,
} from "./lib/knowledge/api";
import { usableKnowledgePath } from "./lib/knowledge/remote-mirror";
import { promptForInput } from "./lib/prompt-modal";
import { resolveCaretTerminalId } from "./lib/clipboard-insert";
import { pasteTextToTerminal } from "./lib/terminal-paste";
import { setAiActivityDetectionMode } from "./lib/terminal-activity";
import JiraNotifyEngine from "./components/JiraNotifyEngine";
import UpdateBanner from "./components/UpdateBanner";
import ChangelogModal from "./components/ChangelogModal";
import VoiceHud from "./components/VoiceHud";
import VoiceController from "./components/VoiceController";
import { matchesHotkey, matchesHotkeyRelease } from "./lib/voice/hotkey";
import { VOICE_ENABLED } from "./lib/voice/feature-flag";
import { useUpdateChecker } from "./hooks/useUpdateChecker";
import { getVersion } from "@tauri-apps/api/app";
import { getActivePaneSearchOpener } from "./lib/pane-search-registry";
import { emitOverlayTheme, listenOverlayFocus, listenOverlayReady } from "./lib/overlay-bridge";
import { maybeOfferAgentFile } from "./lib/agent-file-backfill";
import { jiraVirtualDirLabel } from "./lib/jira-virtual-dir";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";

export default function App() {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const themeId = useAppStore((s) => s.themeId);
  const uiFont = useAppStore((s) => s.uiFont);
  const uiFontSize = useAppStore((s) => s.uiFontSize);
  const radiusScaleOverride = useAppStore((s) => s.radiusScaleOverride);
  // Settings > General > Behavior > "Hover tooltips". TooltipHost reads it from
  // the store directly; the overlay cannot, so it rides the theme-var channel
  // below — otherwise a menu row would keep popping chips after the user turned
  // every other tooltip in the app off.
  const hoverTooltips = useAppStore((s) => s.hoverTooltips);
  // Active user color preset — feeds the chrome vars below (diff badges +
  // DOM selection); pane canvases read it through getEffectiveTerminalTheme.
  const activeColorPreset = useAppStore(
    (s) => s.colorPresets.find((p) => p.id === s.activeColorPresetId) ?? null,
  );
  const colorOverrides = activeColorPreset?.overrides ?? null;
  const [showPalette, setShowPalette] = useState(false);
  const settingsOpen = useAppStore((s) => s.settingsPanelOpen);
  const launchConfigs = useAppStore((s) => s.launchConfigs);
  const loadLaunchConfig = useAppStore((s) => s.loadLaunchConfig);
  const snippets = useAppStore((s) => s.snippets);
  const [showHistory, setShowHistory] = useState(false);
  const [showSnippets, setShowSnippets] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showPromptSearch, setShowPromptSearch] = useState(false);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const gameSidebarOpen = useAppStore((s) => s.gameSidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const devServerPanelOpen = useAppStore((s) => s.devServerPanelOpen);
  const sidebarSide = useAppStore((s) => s.sidebarSide);
  const isVertical = useIsVerticalTabBar();
  // Which vertical strip: the redesigned "gutter rail" or the original.
  const verticalTabBarV2 = useAppStore((s) => s.verticalTabBarV2 ?? false);
  const VerticalBar = verticalTabBarV2 ? VerticalTabBarV2 : VerticalTabBar;
  const pendingDir = useAppStore((s) => s.pendingDir);
  const setPendingDir = useAppStore((s) => s.setPendingDir);
  const addTerminals = useAppStore((s) => s.addTerminals);
  const addTabWithLayout = useAppStore((s) => s.addTabWithLayout);
  const addRecentProject = useAppStore((s) => s.addRecentProject);
  const autoStartServerCommand = useAppStore((s) => s.autoStartServerCommand);
  const recentProjects = useAppStore((s) => s.recentProjects);
  const [changelogToShow, setChangelogToShow] = useState<{ version: string; notes: string } | null>(null);

  const projectTabs = useMemo(() => tabs.filter((t) => !t.isDevServerTab && !t.isServersTab && !t.isKanbanTab && !t.isSettingsTab), [tabs]);
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? projectTabs[0] ?? tabs[0];
  const theme = getTheme(themeId);

  // Determine if a real project tab is active (not a system tab, not empty)
  const isSystemTab = activeTabId === "dev-server-tab" || activeTabId === "kanban-tab" || activeTabId === "servers-tab";
  const hasActiveProjectTab = !isSystemTab && !!activeTabId && projectTabs.some((t) => t.id === activeTabId);

  // On startup: if activeTabId is a system tab (except settings), redirect to last-active project tab.
  // If no project tabs exist, force activeTabId to "" so the startup screen shows.
  const isRedirectableSystemTab = activeTabId === "dev-server-tab" || activeTabId === "kanban-tab" || activeTabId === "servers-tab";
  useEffect(() => {
    if (isRedirectableSystemTab || !activeTabId) {
      const lastPath = (useAppStore.getState().lastActiveProjectPath ?? "").replace(/\\/g, "/");
      const fallback =
        (lastPath && projectTabs.find((t) => (t.workingDir ?? "").replace(/\\/g, "/") === lastPath)) ||
        projectTabs[0];
      if (fallback) {
        useAppStore.getState().setActiveTab(fallback.id);
      } else if (activeTabId) {
        // Force empty so system tab doesn't render
        useAppStore.getState().setActiveTab("");
      }
      if (activeTabId === "dev-server-tab" && !devServerPanelOpen) useAppStore.getState().toggleDevServerPanel();
    }
  }, [activeTabId, projectTabs, isRedirectableSystemTab, devServerPanelOpen]);

  // Reap native panes orphaned by a PREVIOUS page load (reload / devtools
  // reload / Vite full reload) — their HWNDs outlive the webview and would
  // otherwise sit on top of this page, surfacing whenever the live panes move.
  //
  // `nativeTermCreate` already awaits the same memoised call, so this is only
  // here for the case where this page opens with NO native pane at all: then
  // nothing would ever trigger the reap and the corpses would stay on screen.
  // Whoever gets there first wins; the other awaits the same promise.
  useEffect(() => {
    void ensureFreshSession();
  }, []);

  // Re-apply the persisted app-icon variant on boot as a fallback sync. The
  // Rust side already boot-applied its sidecar copy before this webview even
  // loaded; this pass repairs drift when the two stores disagree (the picker's
  // source of truth is localStorage) and rewrites the sidecar via the command.
  useEffect(() => {
    void applyAppIcon(useAppStore.getState().appIconVariant);
  }, []);

  // Debug builds: one-shot import of a recovery seed file, if present.
  useEffect(() => {
    if (import.meta.env.DEV) void importDebugResetSeed();
  }, []);

  // First boot on Windows: pick the terminal backend by detection instead of
  // asking (the old WelcomeModal's job). The "wsl" default hands a machine
  // with no WSL distros broken terminals — flip those to "windows" silently.
  // One-shot: backendAutoDetected persists true afterwards, and the hydration
  // merge defaults it true for existing installs so a backend the user chose
  // (or has lived with) is never second-guessed. No flip on timeout: a slow
  // WSL is not a missing one.
  useEffect(() => {
    if (!isWindows() || useAppStore.getState().backendAutoDetected) return;
    useAppStore.setState({ backendAutoDetected: true });
    void (async () => {
      try {
        const distros = await Promise.race([
          invoke<string[]>("wsl_list_distros"),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
        if (Array.isArray(distros) && distros.length === 0) {
          useAppStore.getState().setTerminalBackend("windows");
        }
      } catch {
        // wsl.exe missing or errored — there is no WSL to talk to.
        useAppStore.getState().setTerminalBackend("windows");
      }
    })();
  }, []);

  // Settings panel and sidebars are mutually exclusive
  useEffect(() => {
    if (settingsOpen && (sidebarOpen || devServerPanelOpen)) {
      if (sidebarOpen) useAppStore.getState().toggleSidebar();
      if (devServerPanelOpen) useAppStore.getState().toggleDevServerPanel();
    }
  }, [settingsOpen]);
  useEffect(() => {
    if ((sidebarOpen || devServerPanelOpen) && settingsOpen) {
      useAppStore.getState().setSettingsPanelOpen(false);
    }
  }, [sidebarOpen, devServerPanelOpen]);

  // ─── New-tab pipeline (lifted from TabBar so VerticalTabBar can use it) ───
  const handleNewLocalTab = useCallback(async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Select Project Directory",
      });
      if (selected && typeof selected === "string") {
        const name = selected.split(/[\\/]/).pop() || "Project";
        setPendingDir({ name, dir: selected });
      }
    } catch {
      // User cancelled or dialog error
    }
  }, [setPendingDir]);

  useEffect(() => {
    const handler = () => handleNewLocalTab();
    window.addEventListener("made:new-tab", handler);
    return () => window.removeEventListener("made:new-tab", handler);
  }, [handleNewLocalTab]);

  const handleTemplateSelected = useCallback(
    (
      template: WorkspaceTemplate,
      slotTypes: TerminalType[],
      serverCommand?: string,
      extraPanes?: ExtraPaneType[],
      noDevServer?: boolean,
    ) => {
      if (!pendingDir) return;
      const { layout, terminalIds } = buildLayoutFromTemplate(
        template.id,
        template.cols,
        template.rows,
        template.paneCount,
      );
      const typedLayout = stampTerminalTypes(layout, terminalIds, slotTypes);
      let finalLayout: import("./types").PaneLayout = typedLayout;
      if (extraPanes && extraPanes.length > 0) {
        for (const extra of extraPanes) {
          if (extra === "kanban") {
            const kanbanLayout = addKanbanPane(finalLayout);
            if (kanbanLayout) finalLayout = kanbanLayout;
            continue;
          }
          let extraNode: import("./types").PaneLayout;
          switch (extra) {
            case "codereview":
              extraNode = { type: "codereview" as const, id: generatePaneId() };
              break;
            case "fileviewer":
              extraNode = { type: "fileviewer" as const, id: generatePaneId(), files: [], activeFile: "" };
              break;
            case "browser":
              extraNode = { type: "browser" as const, id: generatePaneId(), url: "about:blank" };
              break;
            default:
              continue;
          }
          const { browserFullColumn: fullCol, browserSpawnLeft: spawnLeft, wideGridLayout } = useAppStore.getState();
          if (fullCol) {
            finalLayout = {
              type: "split" as const,
              id: generatePaneId(),
              direction: "horizontal" as const,
              children: (spawnLeft
                ? [extraNode, finalLayout]
                : [finalLayout, extraNode]) as [import("./types").PaneLayout, import("./types").PaneLayout],
              sizes: (spawnLeft ? [30, 70] : [70, 30]) as [number, number],
            };
          } else {
            finalLayout = addPaneAsGrid(finalLayout, extraNode, wideGridLayout);
          }
        }
      }
      const batch = terminalIds.map((id, i) => ({
        id,
        type: slotTypes[i] ?? ("shell" as TerminalType),
        workingDir: pendingDir.dir,
        serverId: pendingDir.serverId,
      }));
      addTerminals(batch);
      // A CLI whose guideline file is missing (e.g. Codex pane, project has
      // only CLAUDE.md) gets a one-click pointer-file offer.
      for (const t of new Set(batch.map((b) => b.type))) {
        maybeOfferAgentFile(t, pendingDir.dir, pendingDir.serverId);
      }
      const tabId = addTabWithLayout(pendingDir.name, pendingDir.dir, finalLayout, pendingDir.serverId);
      addRecentProject({
        path: pendingDir.dir,
        name: pendingDir.name,
        template: { templateId: template.id, cols: template.cols, rows: template.rows, paneCount: template.paneCount, slotTypes },
        serverCommand,
        noDevServer,
        serverId: pendingDir.serverId,
      });
      if (serverCommand && autoStartServerCommand) {
        spawnDevServer(tabId, pendingDir.name, pendingDir.dir, serverCommand, pendingDir.serverId);
      }
      setPendingDir(null);
    },
    [pendingDir, addTerminals, addTabWithLayout, addRecentProject, autoStartServerCommand, setPendingDir],
  );

  const matchingRecentForPending = pendingDir
    ? recentProjects.find(
        (p) =>
          p.path.replace(/\\/g, "/") === pendingDir.dir.replace(/\\/g, "/") &&
          p.serverId === pendingDir.serverId,
      )
    : null;

  // On mount, detect a version bump and surface the new release's notes.
  //
  // The notes are FETCHED here rather than handed over by the install that just
  // ran. The old flow stashed them in the persisted store and then immediately
  // called relaunch(); WebView2 commits localStorage to disk on a delay, so the
  // write died with the process every single time — `pendingChangelog` never
  // once reached disk and the popup never appeared.
  //
  // First-ever launches (null lastSeenVersion) silently initialise.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let current: string;
      try {
        current = await getVersion();
      } catch {
        return;
      }
      if (cancelled) return;
      const store = useAppStore.getState();
      if (current === store.lastSeenVersion) return;

      const settle = () => {
        store.setLastSeenVersion(current);
        store.setPendingChangelog(null);
      };

      // Fresh install, or the popup is switched off — record and move on.
      if (store.lastSeenVersion === null || !store.showChangelogOnUpdate) {
        settle();
        return;
      }

      // Always fetched, never read from the store: a build before this fix
      // could have left a `pendingChangelog` holding latest.json's placeholder
      // ("See the assets below…"), and that must not win over the real body.
      const notes = await fetchReleaseNotes(current);
      if (cancelled) return;

      if (notes) {
        setChangelogToShow({ version: current, notes });
      } else {
        // Offline or the tag has no body — don't nag on every later launch.
        settle();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleCloseChangelog = useCallback(() => {
    if (changelogToShow) {
      const store = useAppStore.getState();
      store.setLastSeenVersion(changelogToShow.version);
      store.setPendingChangelog(null);
    }
    setChangelogToShow(null);
  }, [changelogToShow]);

  /**
   * The active tab's knowledge path, and whether anything is attached there.
   *
   * Two PRIMITIVE selectors, so App re-renders only when one of these strings
   * actually changes — returning the tab or the project entry would hand this
   * component a new reference on every store write.
   *
   * `knowledgeStatus` is read only to make the palette memo recompute:
   * `activeTabId` cannot see a project that becomes initialized while its own
   * tab stays in front, which is exactly what the sidebar's "Initialize
   * NexusMind" button does. Do not delete it as unused.
   */
  const knowledgePath = useAppStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (!tab?.workingDir) return "";
    if (tab.isDevServerTab || tab.isServersTab || tab.isKanbanTab || tab.isSettingsTab) return "";
    return usableKnowledgePath(tab.workingDir, tab.serverId) ?? "";
  });
  const knowledgeStatus = useKnowledgeStore(
    (s) => s.projects[canonicalProjectKey(knowledgePath)]?.status ?? "",
  );

  // Build extra palette actions from launch configs, snippets, and history
  const paletteExtraActions = useMemo<PaletteAction[]>(() => {
    const actions: PaletteAction[] = [];

    // Launch configs
    for (const config of launchConfigs) {
      actions.push({
        id: `launch-${config.id}`,
        label: `Launch: ${config.name}`,
        category: "launch",
        keywords: `launch workspace config ${config.name}`,
        execute: () => loadLaunchConfig(config.id),
      });
    }

    // Snippets (added in Phase 5)
    if (snippets) {
      for (const snippet of snippets) {
        actions.push({
          id: `snippet-${snippet.id}`,
          label: `Run: ${snippet.name}`,
          category: "snippet",
          keywords: `snippet workflow run ${snippet.name} ${snippet.description ?? ""}`,
          execute: () => {
            setShowSnippets(true);
          },
        });
      }
    }

    // History action
    actions.push({
      id: "action-history",
      label: "Open Command History",
      category: "history",
      keywords: "history commands search recent",
      execute: () => setShowHistory(true),
    });

    // Code Review action
    actions.push({
      id: "action-code-review",
      label: "Open Code Review",
      category: "action",
      keywords: "git diff code review changes uncommitted",
      execute: () => window.dispatchEvent(new Event("made:open-codereview")),
    });

    // NexusMind. Two different questions, and conflating them is what made the
    // three action entries dead: "is there a project here" gates the SIDEBAR
    // entry, but the other three ACT ON ATTACHED MEMORY and need it to exist.
    //
    // They used to be listed on any project tab and fail silently on a project
    // that was never attached — every one of them ends in `.catch(() => {})`,
    // so the palette closed and nothing happened. A Jira tab made that
    // permanent rather than transient: it is never offered initialization at
    // all, so its memory could only ever arrive from a different tab.
    //
    // Gated through the same two functions the sidebar and the context menu
    // use, so all three surfaces agree on what "unavailable" means.
    {
      const projectPath = knowledgePath;

      if (projectPath) {
        const writeBlocked = knowledgeBlockedReason(projectPath);
        const readBlocked = knowledgeReadBlockedReason(projectPath);
        const KEYWORDS = "nexusmind knowledge memory notes";
        const revealSidebar = () => {
          const s = useAppStore.getState();
          s.setSidebarTab("knowledge");
          if (!s.sidebarOpen) s.toggleSidebar();
        };

        // Always offered where there is a project: on an uninitialized one the
        // sidebar is exactly where you go to fix that.
        actions.push({
          id: "action-knowledge-sidebar",
          label: "Open knowledge sidebar",
          category: "navigation",
          keywords: `${KEYWORDS} sidebar open`,
          execute: () => runCommand("app.toggleKnowledge"),
        });
        if (!writeBlocked) actions.push({
          id: "action-knowledge-new-note",
          label: "Knowledge: new note…",
          category: "action",
          keywords: `${KEYWORDS} new note create`,
          execute: () => {
            revealSidebar();
            void (async () => {
              const title = await promptForInput({
                title: "New note",
                label: "Title",
                confirmLabel: "Create",
                detail: "Creates a markdown file under .project-memory/notes/.",
              });
              const trimmed = title?.trim();
              if (!trimmed) return;
              const meta = await createKnowledgeNote(projectPath, trimmed).catch(() => null);
              if (!meta) return;
              const k = useKnowledgeStore.getState();
              k.invalidateAfterOwnWrite(projectPath);
              k.select(projectPath, meta.id);
              // The same channel handleOpenFile uses. Dispatched directly
              // because that callback is declared further down the component
              // and reading it here would hit its temporal dead zone.
              if (meta.filePath) {
                window.dispatchEvent(
                  new CustomEvent("made:open-file", { detail: { filePath: meta.filePath } }),
                );
              }
            })();
          },
        });
        if (!writeBlocked) actions.push({
          id: "action-knowledge-create-handoff",
          label: "Knowledge: create handoff",
          category: "action",
          keywords: `${KEYWORDS} handoff create agent`,
          execute: () => {
            revealSidebar();
            void createKnowledgeHandoff(projectPath)
              .then((handoff) => {
                const k = useKnowledgeStore.getState();
                k.invalidateAfterOwnWrite(projectPath);
                if (handoff.entityId) k.select(projectPath, handoff.entityId);
              })
              .catch(() => {});
          },
        });
        // A read, so a read-only follower instance still gets it.
        if (!readBlocked) actions.push({
          id: "action-knowledge-continue-handoff",
          label: "Knowledge: continue from latest handoff",
          category: "action",
          keywords: `${KEYWORDS} handoff continue resume agent`,
          execute: () => {
            const terminalId = resolveCaretTerminalId();
            const term = terminalId ? useAppStore.getState().terminals[terminalId] : undefined;
            const isAgent =
              term?.type === "claude" || term?.type === "codex" || term?.type === "agy";
            if (!terminalId || !isAgent) return;
            void latestKnowledgeHandoff(projectPath)
              .then((handoff) => {
                if (!handoff) return;
                pasteTextToTerminal(
                  terminalId,
                  `Continue from the latest handoff:\n\n${handoff.renderedMarkdown}`,
                );
              })
              .catch(() => {});
          },
        });
      }
    }

    // Voice agent: speak a command (only when enabled)
    if (VOICE_ENABLED && useAppStore.getState().voiceEnabled) {
      actions.push({
        id: "action-voice-speak",
        label: "Voice: speak a command…",
        category: "action",
        keywords: "voice agent speak microphone whisper say",
        execute: () => window.dispatchEvent(new Event("made:voice-toggle")),
      });
    }

    // File Viewer action (placeholder — files opened from sidebar go to viewer automatically)
    actions.push({
      id: "action-file-viewer",
      label: "Open File Viewer",
      category: "action",
      keywords: "file viewer tabbed browse code",
      execute: () => {
        // Open a file dialog to pick a file, then open in viewer
        // For now, just a no-op — files are opened via sidebar
      },
    });

    return actions;
    // activeTabId is a dependency because the knowledge actions are built for
    // whichever project is in front — without it the palette would keep offering
    // the previous project's actions after a tab switch. knowledgeStatus is one
    // for the same reason within a single tab: initializing a project must add
    // its actions without a switch to notice it.
  }, [launchConfigs, loadLaunchConfig, snippets, activeTabId, knowledgePath, knowledgeStatus]);

  // Pre-warm CLI paths at startup (background). On Windows we MUST resolve both
  // WSL and Windows CLI paths because per-project auto-detect (detectBackendForPath)
  // can stamp individual tabs as "windows" even when the global backend is "wsl".
  // If either cache is missing when a tab tries to spawn, getCachedXxxCliPath
  // returns null, command falls back to a bare name, the PTY can't resolve it,
  // and the pane spawns blank with no output.
  useEffect(() => {
    const backend = useAppStore.getState().terminalBackend ?? "wsl";
    if (backend === "native") {
      resolveNativeCliPaths();
      installStatuslineWrapper();
    } else {
      // On Windows OS — resolve both caches regardless of global default,
      // since any tab can be either wsl- or windows-backed via auto-detect.
      resolveWindowsCliPaths();
      resolveWslCliPaths();
      installStatuslineWrapper();
    }
    // Clean up clipboard images older than 24h
    invoke("cleanup_clipboard_images", { maxAgeSecs: 86400 }).catch(() => {});
  }, []);

  // Restore dev servers from persisted tabs on app startup. Delegates to
  // spawnDevServer (the same helper used by quick-open) so the SSH path is
  // identical between "open project from recent" and "app restart with
  // restoreLastSession". Loud console.warn logs are intentional — set
  // `localStorage.setItem("made.silenceDevServerRestore","1")` to mute.
  useEffect(() => {
    const state = useAppStore.getState();
    const verbose = localStorage.getItem("made.silenceDevServerRestore") !== "1";
    const log = (msg: string, data?: unknown) =>
      verbose && (data === undefined ? console.warn(`[DEV-SERVER-RESTORE] ${msg}`) : console.warn(`[DEV-SERVER-RESTORE] ${msg}`, data));

    // Toast helper — surfaces the restore result in the UI so users without
    // DevTools can see why their dev server didn't start.
    const toast = (status: "ok" | "skipped" | "error" | "info", title: string, detail?: string) => {
      window.dispatchEvent(new CustomEvent("made:dev-server-restore", { detail: { status, title, detail } }));
    };

    log("effect fired", {
      autoStartServerCommand: state.autoStartServerCommand,
      restoreLastSession: state.restoreLastSession,
      tabsCount: state.tabs.length,
      devServersCount: state.devServers.length,
      recentProjectsCount: state.recentProjects.length,
    });

    if (!state.autoStartServerCommand) {
      log("aborting — autoStartServerCommand is OFF (toggle it in Settings)");
      toast(
        "skipped",
        "Dev-server auto-start is OFF",
        'Settings → "Auto-start server command" must be ON for SSH/remote dev servers to start on app boot.',
      );
      return;
    }
    if (state.devServers.length > 0) {
      log("aborting — devServers already populated", state.devServers.map((d) => ({ id: d.id, tabId: d.tabId, serverId: d.serverId })));
      return;
    }

    // Key by (path + serverId) so a project at the same path on local vs SSH
    // host doesn't collide (mirrors flushTabLayoutsToRecent's key shape).
    const projectKey = (path: string, serverId?: string) =>
      `${path.replace(/\\/g, "/")}|${serverId ?? ""}`;

    // Build a lookup from (workingDir+serverId) → EVERY command the project has.
    // A project can run several dev servers (web + Tauri, app + API), so this is
    // a list; `serverCommand` is only its first entry and is read here purely as
    // the pre-multi-server fallback.
    const recentByKey = new Map<string, string[]>();
    for (const rp of state.recentProjects) {
      const commands = rp.serverCommands ?? (rp.serverCommand ? [rp.serverCommand] : []);
      if (commands.length > 0) {
        recentByKey.set(projectKey(rp.path, rp.serverId), commands);
      }
    }

    const projectTabs = state.tabs.filter(
      (t) => !t.isDevServerTab && !t.isServersTab && !t.isKanbanTab && !t.isSettingsTab && t.workingDir
    );

    log("project tabs eligible:", projectTabs.map((t) => ({
      id: t.id,
      name: t.name,
      workingDir: t.workingDir,
      serverId: t.serverId ?? "(local)",
      serverCommand: t.serverCommand ?? "(none — will check recentProjects)",
    })));

    if (projectTabs.length === 0) {
      log("no project tabs to restore — likely restoreLastSession is OFF");
      toast(
        "skipped",
        "No project tabs to restore",
        state.restoreLastSession
          ? "Open a project tab first, then restart."
          : 'Settings → "Restore last session" is OFF, so project tabs (and their dev servers) are dropped between launches.',
      );
      return;
    }

    const seenKeys = new Set<string>();
    let spawned = 0;
    const spawnDetails: string[] = [];
    const skipReasons: string[] = [];
    const failures: string[] = [];

    for (const tab of projectTabs) {
      // A paused conversation can reopen even when project restore is off.
      if (recoveredTabs.has(tab.id)) continue;
      const tabKey = projectKey(tab.workingDir, tab.serverId);
      // The project's saved list wins over the tab's single command: it holds
      // every server, and its first entry already mirrors what the tab carries.
      const commands =
        recentByKey.get(tabKey) ?? (tab.serverCommand ? [tab.serverCommand] : []);
      if (commands.length === 0) {
        log(`SKIP ${tab.name} — no serverCommand on tab and no match in recentProjects (key=${tabKey})`);
        skipReasons.push(`${tab.name}: no server command set (configure it in the dev-server panel)`);
        continue;
      }

      // Backfill serverCommand on the tab if it was only in recentProjects
      if (!tab.serverCommand) {
        useAppStore.setState((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tab.id ? { ...t, serverCommand: commands[0] } : t
          ),
        }));
      }

      for (const command of commands) {
        // Keyed per COMMAND now — two tabs on the same project still spawn its
        // servers once each, but the project's second server is not mistaken
        // for a duplicate of its first.
        const runKey = `${tabKey}|${command}`;
        if (seenKeys.has(runKey)) {
          log(`SKIP ${tab.name} — duplicate of an already-spawned server (key=${runKey})`);
          continue;
        }
        seenKeys.add(runKey);

        log(`SPAWN ${tab.name} → command="${command}" serverId=${tab.serverId ?? "(local)"} cwd=${tab.workingDir}`);
        try {
          // persist=false: we are iterating the persisted list right now, and
          // syncing mid-loop rewrites it from the rows created SO FAR — one
          // throw partway through would silently drop the rest of the user's
          // servers from disk.
          spawnDevServer(tab.id, tab.name, tab.workingDir, command, tab.serverId, false);
          spawned++;
          spawnDetails.push(`${tab.name} ${tab.serverId ? "(SSH)" : "(local)"} → ${command}`);
        } catch (err) {
          log(`FAILED to spawn for ${tab.name}`, err);
          failures.push(`${tab.name} (${command}): ${String(err)}`);
        }
      }
    }

    log(`done — spawned ${spawned} of ${projectTabs.length} project tabs`);

    // Restore summary toast.
    //
    // FAILURES always surface: a dev server that did not start is something the
    // user has to know about, and they may not have DevTools open.
    //
    // The success and nothing-to-spawn variants are DIAGNOSTIC — they were added
    // to make the restore path visible while it was being debugged, and firing
    // them on every launch means a normal, entirely successful startup greets the
    // user with a popup listing what worked. Dev builds only.
    if (failures.length > 0) {
      toast("error", `Dev-server restore failed (${failures.length} error${failures.length > 1 ? "s" : ""})`, failures.join("\n"));
    } else if (import.meta.env.DEV) {
      if (spawned > 0) {
        const skipNote = skipReasons.length > 0 ? `\nSkipped: ${skipReasons.length}` : "";
        toast("ok", `Dev-server restore: ${spawned} spawned`, `${spawnDetails.join("\n")}${skipNote}`);
      } else if (skipReasons.length > 0) {
        toast("skipped", `Dev-server restore: nothing to spawn`, skipReasons.join("\n"));
      }
    }
  }, []);

  // Intercept OS-level window close (Alt+F4, taskbar X). Always flush session state
  // synchronously so Zustand's persist middleware writes the final snapshot to
  // localStorage before the webview is torn down. Then show confirm dialog if enabled.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    getCurrentWindow().onCloseRequested((event) => {
      const s = useAppStore.getState();
      // Sync each open project tab's layout into recentProjects.lastLayout so
      // quick-open restores the exact layout the user last had — even when
      // restoreLastSession is off.
      const working = hasWork();
      if (s.confirmQuit || working) event.preventDefault();
      try { s.flushTabLayoutsToRecent(s.tabs); }
      catch {
        event.preventDefault();
        window.dispatchEvent(new Event("made:pause-quit"));
        return;
      }
      if (s.confirmQuit || working)
        window.dispatchEvent(new Event(working ? "made:pause-quit" : "made:quit-requested"));
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, []);

  // P2b: single app-level window-focus listener. IMPORTANT: on Windows this
  // event mirrors the WEBVIEW's focus (WebView2 GotFocus/LostFocus), not the
  // OS window's — clicking a native terminal HWND fires payload=false while
  // the app is still foreground. So it feeds the raw webviewFocused input;
  // the store derives appWindowFocused = webviewFocused || nativePaneFocused
  // (the latter driven by the panes' focus_gained/focus_lost events). Panes
  // compute cursor focus as isActive && appWindowFocused (JS-authoritative).
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    getCurrentWindow().onFocusChanged(({ payload }) => {
      useAppStore.getState().setWebviewFocused(payload);
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, []);

  // App-wide "which KIND of pane did the user last engage" delegate: a click
  // inside any non-terminal pane (editor, file viewer, kanban, code review,
  // game, browser chrome) must hollow every terminal cursor. Terminal panes
  // carry data-terminal-id on the same element as data-pane-id; clicks outside
  // any pane (tab bar, sidebar) deliberately leave the state unchanged.
  // Native-pane and browser-page clicks never reach the DOM — those flip the
  // flag via focus_gained→handleTerminalFocus and BrowserPreview's made-focus.
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const pane = (e.target as HTMLElement | null)?.closest?.("[data-pane-id]");
      if (!pane) return;
      useAppStore.getState().setNonTerminalPaneActive(!pane.hasAttribute("data-terminal-id"));
    };
    document.addEventListener("mousedown", onMouseDown, true);
    return () => document.removeEventListener("mousedown", onMouseDown, true);
  }, []);

  // OS-window minimized state (transition events from the win32_border
  // wnd_proc — onFocusChanged above cannot see this, it mirrors webview
  // focus). Feeds pane-notification suppression + auto-switch-while-minimized.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<boolean>("made:window-minimized", (e) => {
      useAppStore.getState().setWindowMinimized(e.payload);
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, []);

  // Unlock Web Audio for notification sounds on the first interaction this
  // webview sees. Chromium user activation is sticky per document, but native
  // pane HWNDs never grant it — the earlier the context resumes, the smaller
  // the window where a notification chime is silently blocked.
  useEffect(() => installAudioUnlock(), []);

  // Belt-and-braces flush in case the webview unloads without onCloseRequested
  // firing (browser preview, unusual Tauri paths). localStorage writes inside
  // beforeunload are synchronous via Zustand's persist middleware.
  useEffect(() => {
    const handler = () => {
      const s = useAppStore.getState();
      s.flushTabLayoutsToRecent(s.tabs);
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);

  // Watch Windows clipboard for new images (adds to TabBar strip automatically)
  useClipboardWatcher();

  // Also pick up snips saved straight to the OS Screenshots folder (opt-in)
  useScreenshotFolderWatcher();

  // Handle file drops from OS onto terminal panes / MadeComposer
  useFileDrop();

  // Track AI working time from burst events
  useAiTimeTracker();

  // Push the tab-badge detection mode into terminal-activity (the lib can't
  // read the store itself — store/terminalSlice imports it, cycle risk).
  const aiWorkingMarkerDetection = useAppStore((s) => s.aiWorkingMarkerDetection);
  useEffect(() => {
    setAiActivityDetectionMode(aiWorkingMarkerDetection ? "markers" : "hysteresis");
  }, [aiWorkingMarkerDetection]);

  // Auto-update checker
  const updateState = useUpdateChecker();

  // Inject theme CSS variables into :root, and mirror them to the overlay
  // webview (a separate document with no access to this :root — its popups
  // read the same --ezy-* vars so they always match the app theme).
  const themeVarsRef = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    const s = theme.surface;
    // Which mark reads on top of a solid accent fill. Decided once per theme,
    // by contrast — MADE's accents run from #dc2626 to #a6e22e, so "white on
    // accent" is right for some themes and invisible on others.
    // A user-picked accent replaces the theme's, and with it the three
    // companion tokens — hover/dim/glow are separate vars all over the chrome,
    // so leaving them theme-authored makes a hover state snap back to the old
    // color. Derived here rather than asking the user for four colors.
    const accent = colorOverrides?.accent ?? s.accent;
    const accentShades = colorOverrides?.accent
      ? deriveAccentShades(colorOverrides.accent)
      : { hover: s.accentHover, dim: s.accentDim, glow: s.accentGlow };
    const tone = accentTone(accent);
    const vars: Record<string, string> = {
      "--ezy-bg": s.bg,
      "--ezy-surface": s.surface,
      "--ezy-surface-raised": s.surfaceRaised,
      "--ezy-border": s.border,
      "--ezy-border-subtle": s.borderSubtle,
      "--ezy-border-light": s.borderLight,
      "--ezy-text": s.text,
      "--ezy-text-secondary": s.textSecondary,
      "--ezy-text-muted": s.textMuted,
      "--ezy-accent": accent,
      "--ezy-accent-hover": accentShades.hover,
      "--ezy-accent-dim": accentShades.dim,
      "--ezy-accent-glow": accentShades.glow,
      // For anything drawn ON the accent — checkbox ticks today, and the place
      // to reach for instead of hardcoding "#fff" the next time something sits
      // on an accent fill. Rides to the overlay with the rest.
      "--ezy-on-accent": tone === "dark" ? ON_ACCENT_DARK : ON_ACCENT_LIGHT,
      "--ezy-red": s.red,
      "--ezy-cyan": s.cyan,
      "--ezy-diff-add": colorOverrides?.diffAdd ?? s.diffAdd ?? SEMANTIC_DIFF_ADD,
      "--ezy-diff-remove": colorOverrides?.diffRemove ?? s.diffRemove ?? SEMANTIC_DIFF_REMOVE,
      // Active tab / active tab-strip toggle. Falls back to `surface` so only
      // a theme whose bg→surface step is too shallow to find the selected tab
      // has to opt in — see `tabActive` in lib/themes.ts.
      "--ezy-tab-active": s.tabActive ?? s.surface,
      // DOM text selection, taken from the TERMINAL palette on purpose: xterm,
      // the native renderer and CodeMirror all already draw selection from
      // these two, so chrome text highlights the same color as terminal output
      // instead of falling back to the browser's blue.
      "--ezy-selection": colorOverrides?.selectionBackground ?? theme.terminal.selectionBackground ?? s.surfaceRaised,
      "--ezy-selection-text": colorOverrides?.selectionForeground ?? theme.terminal.selectionForeground ?? s.text,
      // Unitless multiplier consumed by every corner-radius calc() in the
      // app (and mirrored to the overlay like the color vars). The user's
      // global override wins when set; `null` (the default) defers to the
      // theme, so a theme that means to be round stays round and one that
      // means to be square stays square until someone decides otherwise.
      "--ezy-radius-scale": String(radiusScaleOverride ?? theme.radiusScale ?? 1),
      // Same idea for type: a ratio, not a size, because the chrome is
      // authored at 17 different sizes and they all have to move together.
      // Divided by the anchor so `uiFontSize === UI_FONT_SIZE_DEFAULT` yields
      // exactly 1 and the app renders as authored.
      "--ezy-font-scale": String(uiFontSize / UI_FONT_SIZE_DEFAULT),
      // The selectable sans face. Rides along with the theme vars precisely so
      // it reaches the overlay too — the overlay has no other channel, and
      // context menus rendering in a different font than the app is the exact
      // inconsistency this setting exists to avoid.
      // Resolved through the registry rather than indexed directly: the
      // persisted id outlives the font list, and an unknown one must fall back
      // to the default instead of writing "undefined" into the var.
      "--ezy-font-ui": uiFontStack(uiFont),
      // Tracking is part of the face, so it ships on the same channel and from
      // the same registry entry — a font that reached the overlay without its
      // spacing would be the family bug over again, one property down.
      "--ezy-tracking-ui": uiFontTracking(uiFont),
      // Not a style — a setting, carried on the only channel that reaches the
      // overlay. Its own tooltips (menu rows, session picker) read it at hover
      // time, so "Hover tooltips: off" means off everywhere, not everywhere
      // except inside a dropdown.
      "--ezy-hover-tips": hoverTooltips ? "1" : "0",
    };
    const root = document.documentElement;
    // The checkbox tick in index.css is an SVG data-URI, and a data-URI is
    // rendered in an isolated context — it cannot read `--ezy-on-accent` (or
    // inherit `currentColor`). So the stylesheet carries BOTH marks and this
    // attribute picks one. Set alongside the vars so the tick can never
    // disagree with the token.
    root.dataset.accentTone = tone;
    for (const [name, value] of Object.entries(vars)) {
      root.style.setProperty(name, value);
    }
    themeVarsRef.current = vars;
    emitOverlayTheme(vars);
  }, [theme, uiFont, uiFontSize, radiusScaleOverride, colorOverrides, hoverTooltips]);

  // The overlay may finish loading after the first theme emit — re-emit when
  // it announces itself ready (also covers overlay reloads in dev).
  useEffect(() => {
    let un: UnlistenFn | undefined;
    let disposed = false;
    listenOverlayReady(() => {
      if (themeVarsRef.current) emitOverlayTheme(themeVarsRef.current);
    }).then((u) => {
      if (disposed) u();
      else un = u;
    });
    return () => {
      disposed = true;
      un?.();
    };
  }, []);

  // Focus-handoff popups (pane search) make the OVERLAY the foreground
  // window; fold its focus into appWindowFocused so the app doesn't render
  // "unfocused" (dimmed headers, hollow cursors) while the user types there.
  useEffect(() => {
    let un: UnlistenFn | undefined;
    let disposed = false;
    listenOverlayFocus((focused) => {
      useAppStore.getState().setOverlayFocused(focused);
    }).then((u) => {
      if (disposed) u();
      else un = u;
    });
    return () => {
      disposed = true;
      un?.();
    };
  }, []);

  // Listen for snippet panel open events from TerminalHeader
  useEffect(() => {
    const handler = () => setShowSnippets(true);
    window.addEventListener("made:open-snippets", handler);
    return () => window.removeEventListener("made:open-snippets", handler);
  }, []);

  // Listen for keyboard shortcuts modal open events from TabBar settings menu
  useEffect(() => {
    const handler = () => setShowShortcuts(true);
    window.addEventListener("made:open-shortcuts", handler);
    return () => window.removeEventListener("made:open-shortcuts", handler);
  }, []);

  // Listen for command palette open events from GlobalContextMenu
  useEffect(() => {
    const handler = () => setShowPalette(true);
    window.addEventListener("made:open-palette", handler);
    return () => window.removeEventListener("made:open-palette", handler);
  }, []);

  // Give the active agent pane first refusal. Shell and legacy panes keep
  // the existing global search dialog.
  useEffect(() => {
    const handler = () => {
      if (window.dispatchEvent(new Event("made:open-sent-prompts", { cancelable: true })))
        setShowPromptSearch(true);
    };
    window.addEventListener("made:open-prompt-search", handler);
    return () => window.removeEventListener("made:open-prompt-search", handler);
  }, []);


  // Global keyboard shortcuts (capture phase — fires before xterm/composer handlers)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const { ctrlKey, shiftKey, altKey, key } = e;
      // Helper: prevent default AND stop propagation (capture phase blocks xterm)
      const consume = () => { e.preventDefault(); e.stopPropagation(); };

      // Keybinding-table migration. `probeKeybinding` is a DEV-only read-only
      // instrument (step B): it reports what the table WOULD resolve, so the
      // table can be proven against real usage before any behaviour moves.
      // The MIGRATED gate (step C) is the actual handover — a command added to
      // that set stops reaching the legacy switch below and runs through
      // runCommand instead. It starts empty, so today this changes nothing.
      probeKeybinding(e);
      const matched = matchCommand(e);
      if (matched && MIGRATED.has(matched)) {
        consume();
        runCommand(matched);
        return;
      }

      // Voice activation: hotkey behaviour depends on voiceActivationMode.
      //   "toggle" — pressing the hotkey starts; pressing again stops.
      //   "hold"   — keydown starts, keyup stops (push-to-talk).
      const voiceState = useAppStore.getState();
      if (VOICE_ENABLED && voiceState.voiceEnabled && matchesHotkey(e, voiceState.pttHotkey)) {
        if (e.repeat) {
          consume();
          return;
        }
        consume();
        if (voiceState.voiceActivationMode === "hold") {
          window.dispatchEvent(new Event("made:voice-start"));
        } else {
          window.dispatchEvent(new Event("made:voice-toggle"));
        }
        return;
      }

      // ── WebView2 browser accelerators ──────────────────────────────────
      // The webview is an app shell, not a browser page: a stray reload chord
      // (Chrome muscle memory) tears the DOM down and orphans every native
      // pane HWND, killing in-flight work — the Settings reload button with
      // its confirm is the ONE sanctioned path. Swallow every browser chord
      // that would otherwise fall through to WebView2.
      //
      // Focused xterm panes are exempt where noted: xterm preventDefaults
      // everything it feeds the PTY (TUI F-keys, readline chords), so those
      // never reach WebView2 anyway, and the exemption keeps them working.
      // Native panes never route keys through the DOM at all.
      {
        const t = e.target as HTMLElement | null;
        const inXterm = !!t?.closest?.(".xterm");
        const editable =
          !!t &&
          (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
        // Ctrl+Shift+R (hard refresh) — the accident this block exists for.
        // Consumed even over a terminal: no TUI wants the chord, and losing a
        // pane's work costs more than a swallowed keystroke ever could.
        if (ctrlKey && shiftKey && key.toLowerCase() === "r") {
          consume();
          return;
        }
        // F5 / Ctrl+F5 / Shift+F5 — same reload, different fingers. TUIs do
        // use F5 (xterm consumes it first when focused), hence the exemption.
        if (key === "F5" && !inXterm) {
          consume();
          return;
        }
        if (!inXterm && !editable) {
          // Browser chrome with no app meaning: print, save page, open file
          // (navigates the shell away — as fatal as reload), view source,
          // downloads, history, the Edge find bar, the caret-browsing prompt,
          // and history navigation. Editables are exempt so CodeMirror's
          // Ctrl+S save and Alt+arrow keymaps keep working.
          const lower = key.toLowerCase();
          if (
            ctrlKey &&
            !shiftKey &&
            !altKey &&
            (lower === "p" || lower === "s" || lower === "o" || lower === "u" || lower === "j" || lower === "h")
          ) {
            consume();
            return;
          }
          if (key === "F3" || key === "F7") {
            consume();
            return;
          }
          if (altKey && !ctrlKey && !shiftKey && (key === "ArrowLeft" || key === "ArrowRight")) {
            consume();
            return;
          }
        }
      }

      // Esc → minimize topmost expanded/floating pane back into the grid.
      // Skip when no expanded/floating pane exists, or when a non-textarea/input
      // dialog is open (palette, modals) — those have their own Esc handlers.
      if (key === "Escape" && !ctrlKey && !shiftKey && !altKey) {
        const store = useAppStore.getState();
        if (store.openFullscreenModals.has("add-panes")) return;
        const ids = Object.keys(store.paneModes);
        if (ids.length > 0) {
          // Prefer the topmost one in floatOrder (last entry).
          const topmost = [...store.floatOrder].reverse().find((id) => store.paneModes[id]) ?? ids[ids.length - 1];
          // Don't shadow Esc inside text inputs (autocomplete dropdowns etc.).
          const target = e.target as HTMLElement | null;
          const isEditable = !!target && (
            target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable
          );
          if (!isEditable && !target?.closest("[data-mc-popup]")) {
            consume();
            store.minimizePane(topmost);
            return;
          }
        }
      }

      // Alt+1..9 → Switch to tab by number
      // Use e.code (physical key) because Alt+digit on Windows can produce
      // special characters in e.key depending on keyboard layout / alt-codes.
      if (altKey && !ctrlKey && !shiftKey) {
        const code = e.code; // "Digit1".."Digit9"
        if (code >= "Digit1" && code <= "Digit9") {
          consume();
          const store = useAppStore.getState();
          const cycleable = store.tabs.filter((t) => !t.isDevServerTab && !t.isServersTab && !t.isKanbanTab && !t.isSettingsTab);
          const idx = parseInt(code.slice(5)) - 1; // "Digit1" → 0
          if (idx < cycleable.length) {
            store.setActiveTab(cycleable[idx].id);
          }
          return;
        }
      }

      if (!ctrlKey) return;

      // Ctrl (no Shift) shortcuts
      if (!shiftKey) {
        // Ctrl+F — open search in the active pane (terminal, editor, file viewer, code review, kanban).
        // Always consume so the WebView's native Find never shows — even when
        // no pane claims the shortcut.
        if (key === "f" || key === "F") {
          consume();
          getActivePaneSearchOpener()?.();
          return;
        }
        switch (key) {
          case "k":
            // Ctrl+K → Command Palette
            consume();
            setShowPalette((v) => !v);
            return;
          case "b":
            // Ctrl+B → Toggle Sidebar
            consume();
            toggleSidebar();
            return;
          case "/":
            // Ctrl+/ → Keyboard Shortcuts
            consume();
            setShowShortcuts((v) => !v);
            return;
          case ",":
            // Ctrl+, → Toggle Settings panel
            consume();
            if (!useAppStore.getState().settingsPanelOpen) {
              useAppStore.setState({ sidebarOpen: false, devServerPanelOpen: false });
            }
            useAppStore.getState().toggleSettingsPanel();
            return;
          case "r":
          case "R":
            // Ctrl+R → Search prompt history
            consume();
            if (window.dispatchEvent(new Event("made:open-sent-prompts", { cancelable: true })))
              setShowPromptSearch(v => !v);
            return;
          case "1":
            // Ctrl+1 → new Claude pane (vertical / grid)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "claude" } }));
            return;
          case "2":
            // Ctrl+2 → new Codex pane
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "codex" } }));
            return;
          case "3":
            // Ctrl+3 → new Antigravity pane
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "agy" } }));
            return;
          case "d":
            // Ctrl+D → Split pane vertically (new pane right)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "shell" } }));
            return;
          case "w":
            // Ctrl+W → Close current pane
            consume();
            window.dispatchEvent(new Event("made:close-pane"));
            return;
          case "l":
            // Ctrl+L → Clear terminal
            consume();
            window.dispatchEvent(new Event("made:clear-terminal"));
            return;
          case "=":
          case "+":
            // Ctrl+= / Ctrl++ → Zoom in (increase font size)
            consume();
            window.dispatchEvent(new CustomEvent("made:font-zoom", { detail: { delta: 1 } }));
            return;
          case "-":
            // Ctrl+- → Zoom out (decrease font size)
            consume();
            window.dispatchEvent(new CustomEvent("made:font-zoom", { detail: { delta: -1 } }));
            return;
          case "0":
            // Ctrl+0 → Reset CLI font size to default. Dispatched through the
            // same made:font-zoom channel (Workspace resolves the active
            // terminal type), so it works for BOTH the xterm and native
            // renderers — the native pane forwards Ctrl+0 via key_down_preview.
            consume();
            window.dispatchEvent(new CustomEvent("made:font-zoom", { detail: { reset: true } }));
            return;
          case "Tab":
            // Ctrl+Tab → next project tab, wrapping at the end. Excludes ALL
            // system tabs (dev-server, servers, kanban, settings) so cycling
            // stays within real project tabs and always wraps back to the
            // first project after the last one.
            consume();
            {
              const store = useAppStore.getState();
              const cycleable = store.tabs.filter((t) => !t.isDevServerTab && !t.isServersTab && !t.isKanbanTab && !t.isSettingsTab);
              if (cycleable.length > 0) {
                const currentIndex = cycleable.findIndex((t) => t.id === store.activeTabId);
                const nextIndex = (currentIndex + 1) % cycleable.length;
                store.setActiveTab(cycleable[nextIndex].id);
              }
            }
            return;
        }
      }

      // Ctrl+Shift shortcuts
      if (shiftKey) {
        const store = useAppStore.getState();

        switch (key) {
          case "T":
            // Ctrl+Shift+T → New tab
            consume();
            window.dispatchEvent(new Event("made:new-tab"));
            return;
          case "N":
            // Ctrl+Shift+N → New project/tab
            consume();
            window.dispatchEvent(new Event("made:new-tab"));
            return;
          case "F":
            // Ctrl+Shift+F → Open Code Review
            consume();
            window.dispatchEvent(new Event("made:open-codereview"));
            return;
          case "W":
            // Ctrl+Shift+W → Close current tab
            consume();
            {
              const activeId = store.activeTabId;
              if (activeId) store.removeTab(activeId);
            }
            return;
          case "D":
            // Ctrl+Shift+D → Split pane horizontally (new pane below)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "shell", direction: "vertical" } }));
            return;
          case "P":
            // Ctrl+Shift+P → Command palette (alias)
            consume();
            setShowPalette((v) => !v);
            return;
          case "E":
            // Ctrl+Shift+E → Toggle file explorer sidebar
            consume();
            {
              const s = useAppStore.getState();
              if (s.sidebarOpen && s.sidebarTab === "files") {
                s.toggleSidebar();
              } else {
                s.setSidebarTab("files");
                if (!s.sidebarOpen) s.toggleSidebar();
              }
            }
            return;
          case "K":
            // Ctrl+Shift+K → Toggle the NexusMind knowledge sidebar
            consume();
            runCommand("app.toggleKnowledge");
            return;
          case "C":
            // Ctrl+Shift+C → Copy (explicit)
            consume();
            document.execCommand("copy");
            return;
          case "V":
            // Ctrl+Shift+V → Paste (explicit)
            consume();
            navigator.clipboard.readText().then((text) => {
              window.dispatchEvent(new CustomEvent("made:paste-text", { detail: { text } }));
            }).catch(() => {});
            return;
          case "]":
            // Ctrl+Shift+] → Focus next pane
            consume();
            window.dispatchEvent(new Event("made:focus-next-pane"));
            return;
          case "[":
            // Ctrl+Shift+[ → Focus previous pane
            consume();
            window.dispatchEvent(new Event("made:focus-prev-pane"));
            return;
          case "!":
            // Ctrl+Shift+1 → New Claude pane (horizontal split)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "claude", direction: "vertical" } }));
            return;
          case "@":
            // Ctrl+Shift+2 → New Codex pane (horizontal split)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "codex", direction: "vertical" } }));
            return;
          case "#":
            // Ctrl+Shift+3 → New Antigravity pane (horizontal split)
            consume();
            window.dispatchEvent(new CustomEvent("made:split-terminal", { detail: { type: "agy", direction: "vertical" } }));
            return;
          case "G":
            // Ctrl+Shift+G → Toggle Mini Games button visibility
            consume();
            store.toggleMiniGamesButton();
            return;
          case "Tab":
            // Ctrl+Shift+Tab → previous project tab, wrapping at the start.
            // Mirrors the Ctrl+Tab filter so forward/back are symmetric.
            consume();
            {
              const cycleable = store.tabs.filter((t) => !t.isDevServerTab && !t.isServersTab && !t.isKanbanTab && !t.isSettingsTab);
              if (cycleable.length > 0) {
                const currentIndex = cycleable.findIndex((t) => t.id === store.activeTabId);
                const prevIndex = (currentIndex - 1 + cycleable.length) % cycleable.length;
                store.setActiveTab(cycleable[prevIndex].id);
              }
            }
            return;
        }
      }
    };

    // Push-to-talk release: stop recording when ANY part of the hotkey is
    // released, but only while we're actually listening. Using the permissive
    // matchesHotkeyRelease handles the user lifting keys one at a time.
    // Only fires in "hold" mode; toggle mode handles start/stop on keydown.
    const upHandler = (e: KeyboardEvent) => {
      if (!VOICE_ENABLED) return;
      const v = useAppStore.getState();
      if (!v.voiceEnabled || v.voiceActivationMode !== "hold") return;
      if (v.voiceHudState !== "listening") return;
      if (matchesHotkeyRelease(e, v.pttHotkey)) {
        e.preventDefault();
        e.stopPropagation();
        window.dispatchEvent(new Event("made:voice-stop"));
      }
    };

    // Use capture phase so global shortcuts fire BEFORE xterm's key handler
    // (xterm textarea intercepts keys in bubble phase and sends them to PTY)
    window.addEventListener("keydown", handler, true);
    window.addEventListener("keyup", upHandler, true);
    return () => {
      window.removeEventListener("keydown", handler, true);
      window.removeEventListener("keyup", upHandler, true);
    };
  }, []);

  const handleOpenFile = useCallback((filePath: string, lineNumber?: number) => {
    window.dispatchEvent(
      // `toggle` marks this as a ROW CLICK (file explorer / knowledge rows):
      // clicking the already-active file closes it. Pane links and search
      // results dispatch their own events without the flag, so a link to the
      // open file can never close it out from under the user.
      new CustomEvent("made:open-file", { detail: { filePath, lineNumber, toggle: true } })
    );
  }, []);

  return (
    <div className="flex flex-col h-full w-full" style={{ backgroundColor: "var(--ezy-bg)" }}>
      <WindowResizeHandles />
      <NativePaneVisibilityCoordinator />
      <OverlayDismissOwner />
      {!isVertical && <TabBar />}
      <UpdateBanner {...updateState} />
      <div className="flex-1 min-h-0 flex">
        {isVertical && sidebarSide === "left" && <VerticalBar />}
        {sidebarOpen && sidebarSide === "left" && (
          <Sidebar
            rootDir={activeTab?.workingDir || ""}
            onOpenFile={handleOpenFile}
          />
        )}
        {devServerPanelOpen && <DevServerTab />}
        {settingsOpen && <SettingsPane />}
        <div className="flex-1 min-w-0 relative">
          {/* System tabs: rendered standalone, only when explicitly active */}
          {activeTabId === "kanban-tab" && (
            <div className="h-full w-full" style={{ position: "relative" }}>
              <KanbanBoard />
            </div>
          )}
          {activeTabId === "servers-tab" && (
            <div className="h-full w-full" style={{ position: "relative" }}>
              <ServersPanel />
            </div>
          )}
          {/* Startup screen: no project tab active */}
          {!hasActiveProjectTab && activeTabId !== "kanban-tab" && activeTabId !== "servers-tab" && (
            <div className="h-full w-full" style={{
              display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
              backgroundColor: "var(--ezy-bg)", gap: 32, padding: "0 40px",
              position: "relative", overflow: "hidden",
            }}>
              {/* subtle atmospheric glow behind the wordmark */}
              <div aria-hidden="true" style={{
                position: "absolute", inset: 0, pointerEvents: "none",
                background: "radial-gradient(ellipse 55% 42% at 50% 40%, var(--ezy-surface-raised) 0%, transparent 70%)",
                opacity: 0.45,
              }} />
              <div style={{ textAlign: "center", position: "relative" }}>
                <h1 aria-label="MADE" style={{
                  margin: 0, display: "flex", justifyContent: "center", gap: "0.5em",
                  fontFamily: '"Sora Variable", system-ui, sans-serif', fontWeight: 200,
                  fontSize: "clamp(46px, 9vw, 86px)", lineHeight: 1,
                  textTransform: "uppercase", color: "var(--ezy-text)",
                }}>
                  {["M", "A", "D", "E"].map((ch, i) => (
                    <span key={ch} className="made-splash-letter" style={{ animationDelay: `${0.12 + i * 0.1}s` }}>
                      {ch}
                    </span>
                  ))}
                </h1>
                <p className="made-splash-sub" style={{
                  margin: "20px 0 0", fontSize: "calc(var(--ezy-font-scale, 1) * 12.5px)", fontWeight: 300,
                  color: "var(--ezy-text-muted)", textTransform: "lowercase",
                  letterSpacing: "0.24em", paddingLeft: "0.24em",
                  fontFamily: '"Sora Variable", system-ui, sans-serif',
                }}>
                  open a project to get started
                </p>
              </div>
              {recentProjects.length > 0 && (
                <div className="made-splash-rise" style={{ width: "100%", maxWidth: 480, position: "relative" }}>
                  <div style={{
                    fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", fontWeight: 600, color: "var(--ezy-text-muted)",
                    textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 8,
                  }}>Recent Projects</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    {recentProjects.slice(0, 8).map((project) => (
                      <button
                        key={project.id}
                        onClick={() => window.dispatchEvent(new CustomEvent("made:open-recent", { detail: { path: project.path, name: project.name } }))}
                        style={{
                          display: "flex", alignItems: "center", gap: 10,
                          padding: "8px 12px", borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)", border: "none",
                          background: "transparent", cursor: "pointer", textAlign: "left", width: "100%",
                        }}
                        onMouseEnter={(e) => e.currentTarget.style.backgroundColor = "var(--ezy-surface-raised)"}
                        onMouseLeave={(e) => e.currentTarget.style.backgroundColor = "transparent"}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="var(--ezy-text-muted)">
                          <path d="M1.75 1A1.75 1.75 0 000 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0016 13.25v-8.5A1.75 1.75 0 0014.25 3H7.5a.25.25 0 01-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75z"/>
                        </svg>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 13px)", fontWeight: 500, color: "var(--ezy-text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {project.name}
                          </div>
                          <div style={{ fontSize: "calc(var(--ezy-font-scale, 1) * 11px)", color: "var(--ezy-text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {jiraVirtualDirLabel(project.path)}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {/* Raises the "+" launcher menu rather than jumping straight to
                  the folder picker: on a fresh install this is the only visible
                  entry point, and the picker alone hid every other way to start
                  — New Project, New Jira Project, a remote server. Passes itself
                  as the anchor so the menu opens under this button. The listener
                  lives in useTabLaunchMenu, which every tab bar mode mounts. */}
              <button
                className="made-splash-rise made-splash-open-btn"
                onClick={(e) =>
                  window.dispatchEvent(
                    new CustomEvent("made:open-launch-menu", {
                      detail: { anchor: e.currentTarget },
                    }),
                  )
                }
                style={{
                  padding: "9px 22px", borderRadius: "calc(var(--ezy-radius-scale, 1) * 8px)", position: "relative",
                  background: "var(--ezy-surface-raised)", color: "var(--ezy-text)",
                  fontSize: "calc(var(--ezy-font-scale, 1) * 13px)", fontWeight: 500, cursor: "pointer",
                  letterSpacing: "0.02em",
                  fontFamily: '"Sora Variable", system-ui, sans-serif',
                  display: "inline-flex", alignItems: "center", gap: 8,
                }}
              >
                Open Project
                {/* The one signal that this reveals choices instead of opening a
                    dialog — without it the menu is a surprise. */}
                <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                  <path d="M1.5 3.5L5 7L8.5 3.5" stroke="var(--ezy-text-muted)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
          )}
          {/* Project tabs */}
          {tabs.map((tab) => {
            if (tab.isDevServerTab || tab.isKanbanTab || tab.isServersTab || tab.isSettingsTab) return null;
            const isActive = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className="h-full w-full"
                style={{
                  display: isActive ? "block" : "none",
                  position: isActive ? "relative" : "absolute",
                }}
              >
                <Workspace tab={tab} />
              </div>
            );
          })}
        </div>
        {/* Right-docked and app-level, so one games panel is shared by every
            project tab — opening and closing it are global by construction.
            Sits outside the tab loop above for exactly that reason. */}
        {gameSidebarOpen && <GameSidebar />}
        {/* Right dock mirrors the whole rail: tab strip on the window edge,
            sidebar panel inside it, games innermost next to the content. */}
        {sidebarOpen && sidebarSide === "right" && (
          <Sidebar
            rootDir={activeTab?.workingDir || ""}
            onOpenFile={handleOpenFile}
          />
        )}
        {isVertical && sidebarSide === "right" && <VerticalBar />}
      </div>
      <CommandPalette
        open={showPalette}
        onClose={() => setShowPalette(false)}
        extraActions={paletteExtraActions}
      />
      {showSnippets && <SnippetPanel onClose={() => setShowSnippets(false)} />}
      {showHistory && <CommandHistory onClose={() => setShowHistory(false)} />}
      {showShortcuts && <KeyboardShortcutsModal onClose={() => setShowShortcuts(false)} />}
      {showPromptSearch && (
        <PromptHistorySearch
          onClose={() => setShowPromptSearch(false)}
          onSelect={(text) => {
            window.dispatchEvent(new CustomEvent("made:insert-prompt", { detail: text }));
          }}
        />
      )}
      <ImageInsertUndoToast />
      <UploadErrorToast />
      <UndoCloseToast />
      <UndoClearToast />
      <JiraDetectedTicketToast />
      {VOICE_ENABLED && <VoiceHud />}
      {VOICE_ENABLED && <VoiceController />}
      <GlobalContextMenu />
      {/* NOT inside an isVertical branch: both tab bars route their X through
          getCurrentWindow().close(), and this is the only listener for the
          made:quit-requested event App's onCloseRequested raises. */}
      <QuitConfirmModal />
      <WorkPanel />
      <PromptModal />
      <UnlockKeychainModal />
      <CliInstallModal />
      <NewJiraTicketModal />
      <TooltipHost />
      <JiraMcpStartupCheck />
      <KnowledgeMcpStartupCheck />
      <WslHealthCheck />
      <HibernationEngine />
      {/* NexusMind. The engine owns the single made:knowledge-changed listener
          and the active-tab attach; the modals are always mounted and read
          their open state from the knowledge store. */}
      <KnowledgeEngine />
      <KnowledgeToastHost />
      <KnowledgeApprovalHost />
      <KnowledgeConflictModal />
      <KnowledgeRevisionModal />
      <KnowledgeContextPreviewModal />
      <JiraNotifyEngine />
      <DevServerTerminalHost />
      <DevServerRestoreToast />
      <PaneNotificationStack />
      <OsToastHost />
      <SoundPickerHost />
      {changelogToShow && (
        <ChangelogModal
          version={changelogToShow.version}
          notes={changelogToShow.notes}
          onClose={handleCloseChangelog}
        />
      )}
      {pendingDir && (
        <TemplatePicker
          onSelect={handleTemplateSelected}
          onClose={() => setPendingDir(null)}
          initialServerCommand={matchingRecentForPending?.serverCommand}
          initialNoDevServer={matchingRecentForPending?.noDevServer}
          projectPath={pendingDir.dir}
          serverId={pendingDir.serverId}
        />
      )}
    </div>
  );
}
