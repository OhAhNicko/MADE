import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useAppStore } from "../store";
import { WorkButton } from "./WorkPanel";
import { findAllTerminalIds, findAllBrowserPanes, addBrowserPaneRight, addBrowserPaneLeft, addPaneAsGrid, removePane, generatePaneId, findKanbanPaneId, addKanbanPane } from "../lib/layout-utils";
import { getProjectColor } from "../store/recentProjectsSlice";
import { getQuickOpenServer } from "../lib/dev-server-lookup";
import { openDevServerUrl, wantsInAppOpen } from "../lib/open-dev-server-url";
import { isTerminalActive } from "../lib/terminal-activity";
import { startCustomWindowDrag, toggleMaximizeOnDoubleClick } from "../lib/window-chrome";
import { useTabLaunchMenu } from "../hooks/useTabLaunchMenu";
import ClipboardImageStrip from "./ClipboardImageStrip";
import VoiceMicButton from "./VoiceMicButton";
import { VOICE_ENABLED } from "../lib/voice/feature-flag";
import GitStatusBar from "./GitStatusBar";
import { FaXmark, FaGear, FaServer, FaPlus, FaChevronLeft, FaChevronRight } from "react-icons/fa6";
import { TbBrowserPlus, TbBrowserMinus } from "react-icons/tb";
import { PiKanbanDuotone, PiGameControllerDuotone } from "react-icons/pi";
import { AiOutlinePushpin, AiFillPushpin } from "react-icons/ai";
import { BiSidebar } from "react-icons/bi";

const WIDE_WIDTH = 200;
const COMPACT_WIDTH = 80;
const TAB_ROW_HEIGHT = 32;

function tabInitials(name: string): string {
  const cleaned = name.trim().replace(/[_\-./\\]+/g, " ");
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export default function VerticalTabBar() {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const removeTab = useAppStore((s) => s.removeTab);
  const togglePinTab = useAppStore((s) => s.togglePinTab);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const devServers = useAppStore((s) => s.devServers);
  const recentProjects = useAppStore((s) => s.recentProjects);
  const devServerTabIcon = useAppStore((s) => s.devServerTabIcon);
  const devServerPanelOpen = useAppStore((s) => s.devServerPanelOpen);
  const toggleDevServerPanel = useAppStore((s) => s.toggleDevServerPanel);
  const projectColors = useAppStore((s) => s.projectColors);
  const settingsPanelOpen = useAppStore((s) => s.settingsPanelOpen);
  const showMiniGamesButton = useAppStore((s) => s.showMiniGamesButton ?? false);
  const gameSidebarOpen = useAppStore((s) => s.gameSidebarOpen);
  const showKanbanButton = useAppStore((s) => s.showKanbanButton ?? true);
  const compact = useAppStore((s) => s.verticalTabBarCompact);
  const setCompact = useAppStore((s) => s.setVerticalTabBarCompact);
  const dockedRight = useAppStore((s) => s.sidebarSide) === "right";
  const stripWidth = compact ? COMPACT_WIDTH : WIDE_WIDTH;

  // The "+" launcher menu and its modals. Only one bar is mounted at a time
  // (App renders either TabBar or one of the two strips), so this stays the
  // single owner of the overlay popup id and the made:open-launch-menu listener
  // the startup screen's button depends on. No hover-to-open here — this strip
  // has no such setting, unlike TabBar and the v2 strip.
  const { recentBtnRef, showRecentMenu, handlePlusClick, launchModals } =
    useTabLaunchMenu({ hoverTracking: false });

  const [isMaximized, setIsMaximized] = useState(false);
  useEffect(() => {
    const win = getCurrentWindow();
    win.isMaximized().then(setIsMaximized);
    let unlisten: (() => void) | undefined;
    win.onResized(async () => setIsMaximized(await win.isMaximized())).then((u) => {
      unlisten = u;
    });
    return () => { unlisten?.(); };
  }, []);

  // Poll terminal-activity state once per second so the per-tab WIP badge
  // updates while AI CLIs (Claude/Codex/Antigravity) are streaming output.
  // Mirrors horizontal TabBar's activityTick — without it, isTerminalActive()
  // values are read once at mount and never refreshed.
  const [, setActivityTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setActivityTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const handleMinimize = async () => {
    const win = getCurrentWindow();
    if (await win.isMaximized()) {
      const { invoke } = await import("@tauri-apps/api/core");
      invoke("minimize_from_maximized").catch(() => win.minimize());
    } else {
      win.minimize();
    }
  };

  const handleMaximizeToggle = async () => {
    const win = getCurrentWindow();
    if (await win.isMaximized()) win.unmaximize();
    else win.maximize();
  };

  // Straight to close(): App's onCloseRequested decides whether to confirm and
  // QuitConfirmModal answers it. The old window.confirm here could not quit at
  // all with Confirm-quit on — close() re-entered the interception that had
  // just been preventDefault()ed.
  const handleClose = () => {
    getCurrentWindow().close();
  };

  const visibleTabs = tabs.filter(
    (t) => !t.isDevServerTab && !t.isKanbanTab && !t.isServersTab && !t.isSettingsTab
  );
  const activeTab = tabs.find((t) => t.id === activeTabId);
  // Jira mode: while a Jira project tab is active, the dev server and file
  // sidebar buttons hide — the ticket workflow doesn't use either.
  const jiraMode = useAppStore((s) => s.jiraMode ?? true);
  const hideJiraChrome = jiraMode && !!activeTab?.isJiraProject;
  const activeIsProject =
    !!activeTab &&
    !activeTab.isDevServerTab &&
    !activeTab.isServersTab &&
    !activeTab.isKanbanTab &&
    !activeTab.isSettingsTab;

  const runningDevCount = devServers.filter(
    (s) => s.status === "running" || s.status === "starting"
  ).length;

  const handleSidebarClick = () => {
    if (!sidebarOpen) useAppStore.getState().setSettingsPanelOpen(false);
    toggleSidebar();
  };

  const handleDevServersClick = () => {
    if (!devServerPanelOpen) useAppStore.getState().setSettingsPanelOpen(false);
    toggleDevServerPanel();
  };

  const handleSettingsClick = () => {
    if (!settingsPanelOpen) {
      useAppStore.setState({ sidebarOpen: false, devServerPanelOpen: false });
    }
    useAppStore.getState().toggleSettingsPanel();
  };

  const handleTasksClick = () => {
    const store = useAppStore.getState();
    const tab = store.tabs.find((t) => t.id === store.activeTabId);
    if (!tab || !tab.layout || tab.isDevServerTab || tab.isServersTab || tab.isKanbanTab || tab.isSettingsTab) return;
    const existingId = findKanbanPaneId(tab.layout);
    if (existingId) {
      const newLayout = removePane(tab.layout, existingId);
      if (newLayout) store.updateTabLayout(tab.id, newLayout);
      return;
    }
    const newLayout = addKanbanPane(tab.layout);
    if (newLayout) store.updateTabLayout(tab.id, newLayout);
  };

  const handleBrowserClick = () => {
    const store = useAppStore.getState();
    const tab = store.tabs.find((t) => t.id === store.activeTabId);
    if (!tab || !tab.layout || tab.isDevServerTab || tab.isServersTab || tab.isKanbanTab || tab.isSettingsTab || tab.isJiraProject) return;
    const existing = findAllBrowserPanes(tab.layout);
    if (existing.length > 0) {
      let newLayout: import("../types").PaneLayout | null = tab.layout;
      for (const bp of existing) {
        if (!newLayout) break;
        newLayout = removePane(newLayout, bp.id);
      }
      store.updateTabLayout(tab.id, newLayout);
      return;
    }
    // Bind the new browser pane to this tab so it tracks the live dev-server
    // URL and shows a "Waiting for dev server" state until the port is bound
    // — avoids the "can't reach page" race when starting from cold.
    const ds = getQuickOpenServer(store, { tabId: tab.id }, { requireRunning: true });
    const url = ds ? `http://localhost:${ds.port}` : "about:blank";
    if (store.browserFullColumn) {
      const { layout } = store.browserSpawnLeft
        ? addBrowserPaneLeft(tab.layout, url, 35, tab.id)
        : addBrowserPaneRight(tab.layout, url, 35, tab.id);
      store.updateTabLayout(tab.id, layout);
    } else {
      const newPane = { type: "browser" as const, id: generatePaneId(), url, linkedTabId: tab.id };
      const newLayout = addPaneAsGrid(tab.layout, newPane, store.wideGridLayout);
      store.updateTabLayout(tab.id, newLayout);
    }
  };

  const activeHasBrowser = activeTab?.layout
    ? findAllBrowserPanes(activeTab.layout).length > 0
    : false;

  return (
    <>
    <div
      style={{
        width: stripWidth,
        flexShrink: 0,
        height: "100%",
        backgroundColor: "var(--ezy-bg)",
        // The border faces the main content, whichever side we're docked on.
        ...(dockedRight
          ? { borderLeft: "1px solid var(--ezy-border)" }
          : { borderRight: "1px solid var(--ezy-border)" }),
        display: "flex",
        flexDirection: "column",
        position: "relative",
        zIndex: 60,
      }}
    >
      {/* TOP — window controls row, then nav buttons */}
      <div style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>
        {/* Window controls: [X] [maximize] [minimize] [drag region] */}
        <div
          style={{
            display: "flex",
            alignItems: "stretch",
            height: 32,
            borderBottom: "1px solid var(--ezy-border-subtle)",
          }}
        >
          {/* Close (far left) */}
          <div
            onClick={handleClose}
           
            style={{
              width: compact ? 20 : 40,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              transition: "background-color 120ms ease",
              flexShrink: 0,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "#c42b1c";
              const svg = e.currentTarget.querySelector("svg");
              if (svg) svg.style.stroke = "#fff";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "transparent";
              const svg = e.currentTarget.querySelector("svg");
              if (svg) svg.style.stroke = "var(--ezy-text-secondary)";
            }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="var(--ezy-text-secondary)" strokeWidth="1.2" strokeLinecap="round">
              <line x1="1.5" y1="1.5" x2="10.5" y2="10.5" />
              <line x1="10.5" y1="1.5" x2="1.5" y2="10.5" />
            </svg>
          </div>

          {/* Maximize / Restore */}
          <div
            onClick={handleMaximizeToggle}
            data-tooltip={isMaximized ? "Restore" : "Maximize"}
            style={{
              width: compact ? 20 : 40,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              transition: "background-color 120ms ease",
              flexShrink: 0,
            }}
            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "rgba(255,255,255,0.06)")}
            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "transparent")}
          >
            {isMaximized ? (
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="var(--ezy-text-secondary)" strokeWidth="1">
                <rect x="1.5" y="3.5" width="7" height="7" />
                <polyline points="3.5,3.5 3.5,1.5 10.5,1.5 10.5,8.5 8.5,8.5" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="var(--ezy-text-secondary)" strokeWidth="1">
                <rect x="1.5" y="1.5" width="9" height="9" />
              </svg>
            )}
          </div>

          {/* Minimize */}
          <div
            onClick={handleMinimize}
           
            style={{
              width: compact ? 20 : 40,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              transition: "background-color 120ms ease",
              flexShrink: 0,
            }}
            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "rgba(255,255,255,0.06)")}
            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "transparent")}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <line x1="1" y1="5.5" x2="11" y2="5.5" stroke="var(--ezy-text-secondary)" strokeWidth="1" />
            </svg>
          </div>

          {/* App-owned drag path; avoids Windows' native frame during restore drags. */}
          {!compact && <div onPointerDown={startCustomWindowDrag} onDoubleClick={toggleMaximizeOnDoubleClick} style={{ flex: 1 }} />}

          {/* New tab (far right of controls row) — raises the same launcher menu
              as the horizontal bar and the v2 strip. This used to fire
              made:new-tab straight to the folder picker, so this strip offered
              no route to New Project / New Jira Project / a remote server at
              all; the picker is still inside the menu under Open. */}
          <div
            ref={recentBtnRef}
            onClick={handlePlusClick}
            role="button"
            aria-label="New tab"
            aria-expanded={showRecentMenu}
            style={{
              width: compact ? 20 : 32,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              transition: "background-color 120ms ease",
              flexShrink: 0,
              backgroundColor: showRecentMenu ? "rgba(255,255,255,0.06)" : "transparent",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "rgba(255,255,255,0.06)")}
            onMouseLeave={(e) => {
              if (!showRecentMenu) e.currentTarget.style.backgroundColor = "transparent";
            }}
          >
            <FaPlus size={11} color={showRecentMenu ? "var(--ezy-text)" : "var(--ezy-text-muted)"} />
          </div>
        </div>

        {/* Sidebar toggle — hidden in Jira mode on Jira tabs */}
        {!hideJiraChrome && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: compact ? "center" : "flex-start",
              gap: 10,
              height: 36,
              padding: compact ? "0 6px" : "0 12px",
              cursor: "pointer",
              backgroundColor: sidebarOpen ? "var(--ezy-tab-active)" : "transparent",
              color: sidebarOpen ? "var(--ezy-accent)" : "var(--ezy-text-muted)",
              fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
              transition: "background-color 120ms ease, color 120ms ease",
            }}
            onClick={handleSidebarClick}
            data-tooltip="Explorer"
            onMouseEnter={(e) => {
              if (!sidebarOpen) e.currentTarget.style.backgroundColor = "var(--ezy-surface)";
            }}
            onMouseLeave={(e) => {
              if (!sidebarOpen) e.currentTarget.style.backgroundColor = "transparent";
            }}
          >
            <BiSidebar size={14} color="currentColor" />
            {!compact && <span>Explorer</span>}
          </div>
        )}

        {/* Dev Servers — hidden in Jira mode on Jira tabs */}
        {!hideJiraChrome && (
          <div
            data-tooltip="Dev Servers"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: compact ? "center" : "flex-start",
              gap: 10,
              height: 36,
              padding: compact ? "0 6px" : "0 12px",
              cursor: "pointer",
              position: "relative",
              backgroundColor: devServerPanelOpen ? "var(--ezy-tab-active)" : "transparent",
              color: devServerPanelOpen ? "var(--ezy-accent)" : "var(--ezy-text-muted)",
              fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
              borderBottom: "1px solid var(--ezy-border-subtle)",
              transition: "background-color 120ms ease, color 120ms ease",
            }}
            onClick={handleDevServersClick}
            onMouseEnter={(e) => {
              if (!devServerPanelOpen) e.currentTarget.style.backgroundColor = "var(--ezy-surface)";
            }}
            onMouseLeave={(e) => {
              if (!devServerPanelOpen) e.currentTarget.style.backgroundColor = "transparent";
            }}
          >
            <FaServer size={13} color="currentColor" />
            {!compact && <span>Servers</span>}
            {runningDevCount > 0 && (
              <span
                style={{
                  marginLeft: compact ? 4 : "auto",
                  minWidth: 14,
                  height: 14,
                  borderRadius: "calc(var(--ezy-radius-scale, 1) * 7px)",
                  backgroundColor: "var(--ezy-accent)",
                  border: "1px solid var(--ezy-bg)",
                  fontSize: "calc(var(--ezy-font-scale, 1) * 9px)",
                  fontWeight: 700,
                  color: "#fff",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  lineHeight: 1,
                  padding: "0 4px",
                }}
              >
                {runningDevCount}
              </span>
            )}
          </div>
        )}
      </div>

      {/* MIDDLE — scrollable tabs + git status + per-tab actions */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          overflowX: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Tabs list — tabstrip surface, same as the horizontal bar's strip */}
        <div data-ctx-surface="tabstrip" style={{ display: "flex", flexDirection: "column" }}>
          {visibleTabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const isUserPinned = !!tab.isPinned;
            const dirKey = (tab.workingDir ?? "").replace(/\\/g, "/");
            const colorId = projectColors[dirKey];
            const tabColor = colorId ? getProjectColor(colorId) : null;
            const termIds = tab.layout ? findAllTerminalIds(tab.layout) : [];
            const cliCount = termIds.length;
            const activeCount = termIds.filter((id) => isTerminalActive(id)).length;
            const label = tab.customName ?? tab.name;
            // Dev-server quick-open (Settings > Preview Panes > "Dev server
            // link on tabs"): the tab NAME is the click target — hover
            // underlines it like a link. Skipped in compact mode (initials
            // only). "all" opens a BACKGROUND project's URL without switching
            // tabs. A project can run several dev servers; getQuickOpenServer
            // honours the one the user marked in the dev-server panel.
            const quickDs = !compact && devServerTabIcon !== "off" && (devServerTabIcon === "all" || isActive)
              ? getQuickOpenServer(
                  { devServers, recentProjects },
                  { tabId: tab.id, workingDir: tab.workingDir, serverId: tab.serverId },
                  { requireRunning: true },
                )
              : null;

            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                // Raises the SAME tab context menu as the horizontal bar —
                // the menu engine resolves any element carrying data-tab-id.
                data-tab-id={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className="group"
                data-tooltip={compact ? label : undefined} aria-label={compact ? label : undefined}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: compact ? "center" : "flex-start",
                  gap: compact ? 4 : 6,
                  padding: compact ? "0 6px" : "0 10px 0 12px",
                  height: TAB_ROW_HEIGHT,
                  position: "relative",
                  backgroundColor: isActive ? "var(--ezy-tab-active)" : "transparent",
                  backgroundImage: isUserPinned
                    ? "repeating-linear-gradient(135deg, transparent, transparent 4px, rgba(255,255,255,0.05) 4px, rgba(255,255,255,0.05) 8px)"
                    : undefined,
                  border: "none",
                  borderRight: tabColor ? `2px solid ${tabColor}` : "2px solid transparent",
                  borderBottom: "1px solid var(--ezy-border-subtle)",
                  cursor: "pointer",
                  fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
                  fontWeight: isActive ? 500 : 400,
                  color: isActive ? "var(--ezy-text)" : "var(--ezy-text-muted)",
                  fontFamily: "inherit",
                  transition: "background-color 120ms ease, color 120ms ease",
                  outline: "none",
                  textAlign: "left",
                  width: "100%",
                  userSelect: "none",
                }}
                onMouseEnter={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.backgroundColor = "rgba(255,255,255,0.03)";
                    e.currentTarget.style.color = "var(--ezy-text-secondary)";
                  }
                }}
                onMouseLeave={(e) => {
                  if (!isActive) {
                    e.currentTarget.style.backgroundColor = "transparent";
                    e.currentTarget.style.color = "var(--ezy-text-muted)";
                  }
                }}
              >
                {compact ? (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      width: 26,
                      height: 22,
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                      fontSize: "calc(var(--ezy-font-scale, 1) * 10px)",
                      fontWeight: 700,
                      letterSpacing: "0.02em",
                      backgroundColor: tabColor ?? "var(--ezy-surface-raised)",
                      color: tabColor ? "#fff" : "var(--ezy-text-secondary)",
                      flexShrink: 0,
                    }}
                  >
                    {tabInitials(label)}
                  </span>
                ) : (
                  <span
                    role={quickDs ? "button" : undefined}
                    aria-label={quickDs ? "Open dev server in browser" : undefined}
                    data-tooltip={quickDs ? `Open localhost:${quickDs.port} in browser` : undefined}
                    data-tooltip-hint={quickDs ? "Ctrl+Click opens the MADE browser pane" : undefined}
                    onClick={quickDs ? (e) => {
                      // stopPropagation even in "all" mode: opening a
                      // background project's URL must not also switch tabs.
                      e.stopPropagation();
                      // Second click of a double-click already opened once.
                      if (e.detail > 1) return;
                      openDevServerUrl(quickDs, { inApp: wantsInAppOpen(e) });
                    } : undefined}
                    // Link affordance on hover only: color lift + underline,
                    // no background box — matches the horizontal tab bar.
                    onMouseEnter={quickDs ? (e) => {
                      e.currentTarget.style.color = "var(--ezy-text)";
                      e.currentTarget.style.textDecoration = "underline";
                    } : undefined}
                    onMouseLeave={quickDs ? (e) => {
                      e.currentTarget.style.color = "";
                      e.currentTarget.style.textDecoration = "";
                    } : undefined}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      ...(quickDs ? {
                        cursor: "pointer",
                        transition: "color 120ms ease",
                        textUnderlineOffset: 3,
                      } : null),
                    }}
                  >
                    {label}
                  </span>
                )}

                {!compact && tab.isHibernated && (
                  <span
                    data-tooltip={`Hibernated — ${cliCount} pane${cliCount === 1 ? "" : "s"} sleeping. Click to wake (Claude sessions resume).`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      lineHeight: 1,
                      padding: "1px 4px",
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                      backgroundColor: "var(--ezy-surface-raised)",
                      border: "1px solid var(--ezy-border)",
                      color: "var(--ezy-text-muted)",
                      flexShrink: 0,
                    }}
                  >
                    <svg width="9" height="9" viewBox="0 0 16 16" fill="currentColor">
                      <path d="M9.598 1.591a.749.749 0 01.785-.175 7.001 7.001 0 11-8.967 8.967.75.75 0 01.961-.96 5.5 5.5 0 007.046-7.046.75.75 0 01.175-.786zm1.616 1.945a7 7 0 01-7.678 7.678 5.499 5.499 0 107.678-7.678z" />
                    </svg>
                  </span>
                )}
                {compact && tab.isHibernated && (
                  <span
                    data-tooltip="Hibernated — click to wake"
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 8,
                      height: 8,
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                      backgroundColor: "var(--ezy-surface-raised)",
                      border: "1px solid var(--ezy-border)",
                    }}
                  />
                )}
                {!compact && cliCount > 1 && !tab.isHibernated && (
                  <span
                    style={{
                      fontSize: "calc(var(--ezy-font-scale, 1) * 9px)",
                      fontWeight: 600,
                      lineHeight: 1,
                      padding: "1px 4px",
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                      position: "relative",
                      backgroundColor: "var(--ezy-surface-raised)",
                      border: "1px solid var(--ezy-border)",
                      color: "var(--ezy-text-secondary)",
                      flexShrink: 0,
                    }}
                  >
                    {cliCount}
                    {activeCount > 0 && (
                      <span
                        style={{
                          position: "absolute",
                          top: -7,
                          right: -8,
                          minWidth: 12,
                          height: 12,
                          borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
                          backgroundColor: "var(--ezy-accent)",
                          border: "1px solid var(--ezy-bg)",
                          fontSize: "calc(var(--ezy-font-scale, 1) * 7px)",
                          fontWeight: 700,
                          color: "#fff",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          lineHeight: 1,
                          padding: "0 2px",
                        }}
                      >
                        {activeCount}
                      </span>
                    )}
                  </span>
                )}

                {/* Compact-mode WIP dot — small accent overlay on the right edge of the row */}
                {compact && activeCount > 0 && (
                  <span
                    data-tooltip={`${activeCount} working`}
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 8,
                      height: 8,
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                      backgroundColor: "var(--ezy-accent)",
                      border: "1px solid var(--ezy-bg)",
                    }}
                  />
                )}

                {/* Compact-mode close-on-hover (top-left overlay) */}
                {compact && !isUserPinned && (
                  <span
                    role="button"
                    aria-label="Close tab"
                    className="opacity-0 group-hover:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeTab(tab.id);
                    }}
                    style={{
                      position: "absolute",
                      top: 2,
                      left: 2,
                      width: 14,
                      height: 14,
                      borderRadius: "calc(var(--ezy-radius-scale, 1) * 3px)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: "var(--ezy-bg)",
                      border: "1px solid var(--ezy-border)",
                      cursor: "pointer",
                      transition: "opacity 120ms ease",
                    }}
                  >
                    <FaXmark size={8} color="var(--ezy-text-muted)" />
                  </span>
                )}

                <div
                  style={{
                    display: compact ? "none" : "flex",
                    alignItems: "center",
                    gap: 6,
                    flexShrink: 0,
                  }}
                >
                  {!isUserPinned && (
                    <FaXmark
                      size={10}
                      color="currentColor"
                      className="opacity-0 group-hover:opacity-40 hover:!opacity-100"
                      style={{ cursor: "pointer", transition: "opacity 120ms ease" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeTab(tab.id);
                      }}
                    />
                  )}
                  {isUserPinned ? (
                    <AiFillPushpin
                      size={10}
                      color="var(--ezy-accent)"
                      className="opacity-0 group-hover:opacity-40 hover:!opacity-100"
                      style={{ cursor: "pointer", transition: "opacity 120ms ease" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePinTab(tab.id);
                      }}
                    />
                  ) : (
                    <AiOutlinePushpin
                      size={10}
                      color="currentColor"
                      className="opacity-0 group-hover:opacity-40 hover:!opacity-100"
                      style={{ cursor: "pointer", transition: "opacity 120ms ease" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePinTab(tab.id);
                      }}
                    />
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {/* Per-tab toggles row (Tasks/Browser/Games) — only for project tabs */}
        {activeIsProject && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-around",
              padding: compact ? "6px 4px" : "6px 8px",
              borderTop: "1px solid var(--ezy-border-subtle)",
            }}
          >
            {showKanbanButton && (
              <div
                onClick={handleTasksClick}
                data-tooltip="Tasks"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 34,
                  height: 26,
                  cursor: "pointer",
                  borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                  transition: "background-color 120ms ease",
                }}
                onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "var(--ezy-surface)")}
                onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "transparent")}
              >
                <PiKanbanDuotone size={14} color="var(--ezy-text-muted)" style={{ transform: "scale(1.5)" }} />
              </div>
            )}

            {showMiniGamesButton && (
              <div
                onClick={() => useAppStore.getState().toggleGameSidebar()}
                data-tooltip="Mini Games"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 34,
                  height: 26,
                  cursor: "pointer",
                  borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
                  transition: "background-color 120ms ease",
                }}
                onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "var(--ezy-surface)")}
                onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "transparent")}
              >
                <PiGameControllerDuotone
                  size={14}
                  color={gameSidebarOpen ? "var(--ezy-accent)" : "var(--ezy-text-muted)"}
                  style={{ transform: "scale(1.5)" }}
                />
              </div>
            )}
          </div>
        )}

        {/* Empty space below tabs is grabbable to move the window. */}
        <div onPointerDown={startCustomWindowDrag} onDoubleClick={toggleMaximizeOnDoubleClick} style={{ flex: 1, minHeight: 24 }} />
      </div>

      {/* BOTTOM — git status, voice mic, snip + thumbnails (wrap), browser,
          Settings. Mirrors the horizontal TabBar's right-end order. */}
      <div style={{ flexShrink: 0, borderTop: "1px solid var(--ezy-border)" }}>
        {/* GitStatusBar — project tabs with a workingDir, local or remote.
            See the twin in TabBar.tsx: serverId routes reads over SSH and hides
            the write actions. */}
        {activeTab && activeTab.workingDir && activeIsProject && (
          <div style={{ padding: compact ? "6px 6px" : "6px 10px", borderBottom: "1px solid var(--ezy-border-subtle)" }}>
            {/* key: one instance per directory — see the twin in TabBar.tsx */}
            <GitStatusBar key={`${activeTab.serverId ?? ""}:${activeTab.workingDir}`} workingDir={activeTab.workingDir} serverId={activeTab.serverId} compact={compact} />
          </div>
        )}
        {VOICE_ENABLED && (
          <div style={{ display: "flex", justifyContent: "center", padding: "8px 0 4px" }}>
            <VoiceMicButton size="vertical" />
          </div>
        )}
        <div style={{ padding: "6px 4px" }}>
          <ClipboardImageStrip orientation="vertical" />
        </div>
        {/* Browser Preview — below the screenshot strip, matching the
            horizontal bar's order. Removed entirely for Jira projects: every
            ticket owns its browser pane inside its pair, and a free-standing
            browser would make the migration effect read the layout as legacy
            and rebuild it. */}
        {!activeTab?.isJiraProject && (
          <div
            onClick={activeIsProject ? handleBrowserClick : undefined}
            data-tooltip="Browser Preview"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: compact ? "center" : "flex-start",
              gap: 10,
              height: 36,
              padding: compact ? "0 6px" : "0 12px",
              borderTop: "1px solid var(--ezy-border-subtle)",
              cursor: activeIsProject ? "pointer" : "not-allowed",
              backgroundColor: activeHasBrowser ? "var(--ezy-tab-active)" : "transparent",
              color: activeHasBrowser ? "var(--ezy-accent)" : "var(--ezy-text-muted)",
              opacity: activeIsProject ? 1 : 0.4,
              fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
              transition: "background-color 120ms ease, color 120ms ease",
            }}
            onMouseEnter={(e) => {
              if (!activeHasBrowser && activeIsProject) e.currentTarget.style.backgroundColor = "var(--ezy-surface)";
            }}
            onMouseLeave={(e) => {
              if (!activeHasBrowser) e.currentTarget.style.backgroundColor = "transparent";
            }}
          >
            {activeHasBrowser ? (
              <TbBrowserMinus size={14} color="currentColor" style={{ transform: "scale(1.1)" }} />
            ) : (
              <TbBrowserPlus size={14} color="currentColor" style={{ transform: "scale(1.1)" }} />
            )}
            {!compact && <span>Browser</span>}
          </div>
        )}
        <WorkButton vertical/>
        {/* Settings + compact toggle, side by side */}
        <div
          style={{
            display: "flex",
            alignItems: "stretch",
            height: 36,
            borderTop: "1px solid var(--ezy-border-subtle)",
          }}
        >
          <div
           
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: compact ? "center" : "flex-start",
              gap: 10,
              padding: compact ? "0 6px" : "0 12px",
              cursor: "pointer",
              backgroundColor: settingsPanelOpen ? "var(--ezy-surface)" : "transparent",
              color: settingsPanelOpen ? "var(--ezy-accent)" : "var(--ezy-text-muted)",
              fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
              transition: "background-color 120ms ease, color 120ms ease",
            }}
            onClick={handleSettingsClick}
            onMouseEnter={(e) => {
              if (!settingsPanelOpen) e.currentTarget.style.backgroundColor = "var(--ezy-surface)";
            }}
            onMouseLeave={(e) => {
              if (!settingsPanelOpen) e.currentTarget.style.backgroundColor = "transparent";
            }}
          >
            <FaGear size={13} color="currentColor" />
            {!compact && <span>Settings</span>}
          </div>

          {/* Compact-mode toggle — collapses (200→80) or expands (80→200) the strip */}
          <div
            onClick={() => setCompact(!compact)}
            data-tooltip={compact ? "Expand tab bar" : "Collapse tab bar"}
            style={{
              width: 36,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              borderLeft: "1px solid var(--ezy-border-subtle)",
              color: "var(--ezy-text-muted)",
              transition: "background-color 120ms ease, color 120ms ease",
              flexShrink: 0,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "var(--ezy-surface)";
              e.currentTarget.style.color = "var(--ezy-text)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "transparent";
              e.currentTarget.style.color = "var(--ezy-text-muted)";
            }}
          >
            {/* Collapse points toward the dock edge, expand toward the content
                — so the pair mirrors when the strip is docked right. */}
            {compact !== dockedRight ? (
              <FaChevronRight size={12} color="currentColor" />
            ) : (
              <FaChevronLeft size={12} color="currentColor" />
            )}
          </div>
        </div>
      </div>
    </div>
    {/* Remote browser / New Project / New Jira Project modals — owned by
        useTabLaunchMenu so every bar hosts the same ones. */}
    {launchModals}
    </>
  );
}
