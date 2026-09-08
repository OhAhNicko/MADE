import { useEffect, useRef, useCallback, useState, useMemo } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { SearchAddon } from "@xterm/addon-search";
import { getTheme, getEffectiveTerminalTheme, getActivePaneBg, getInactivePaneBg } from "../lib/themes";
import { usePty } from "../hooks/usePty";
import { useAppStore } from "../store";
import { registerPtyWrite, unregisterPtyWrite, registerTerminalFocus, unregisterTerminalFocus, getTerminalDataListener } from "../store/terminalSlice";
import { useClipboardImageStore } from "../store/clipboardImageStore";
import type { TerminalType } from "../types";
import { DEFAULT_CLI_FONT_SIZE, getProjectColor } from "../store/recentProjectsSlice";
import { CommandBlockParser, type CommandBlock } from "../lib/command-block-parser";
import { addPaneNotification, parseNotifyOsc } from "../lib/pane-notifications";
import { ensureGeminiNotificationsSeeded } from "../lib/gemini-notifications";
import { shouldInjectShellIntegration } from "../lib/shell-integration";
import {
  registerPaneStateProbe,
  setPaneExited,
  getPaneState,
  clearPaneState,
} from "../lib/pane-state-registry";
import { supportsSessionResume } from "../lib/session-resume";
import { createFilePathLinkProvider } from "../lib/file-link-provider";
import { attachLinkUnderlines } from "../lib/xterm-link-underline";
import { readSessionFirstPrompt, slugify } from "../lib/sessions-index";
import { invoke } from "@tauri-apps/api/core";
import { toWslPath } from "../lib/terminal-config";
import { getCachedDistro } from "../lib/wsl-cache";
import { recordTerminalActivity, recordTerminalWrite, recordTerminalResize, clearTerminalActivity } from "../lib/terminal-activity";
import { applyImageMask, clearImageMasks } from "../lib/image-mask";
import XtermTuiScrollbar from "./XtermTuiScrollbar";
import TerminalHeader from "./TerminalHeader";
import CliMissingCard, { RemoteOfflineCard } from "./CliMissingCard";
import { useCliPreflight } from "../hooks/useCliPreflight";
import { isAiCli } from "../lib/cli-availability";
import { SshSpawnFailureWatch, sshWatchLog } from "../lib/ssh-reachability";
import CommandBlockOverlay from "./CommandBlockOverlay";
import { useClipboardImagePaste } from "../hooks/useClipboardImagePaste";
import PromptComposer from "./PromptComposer";
import PaneSearchBar from "./PaneSearchBar";
import { useXtermSearch } from "../hooks/usePaneSearch";
import { registerPaneSearch, unregisterPaneSearch } from "../lib/pane-search-registry";
import { registerTerminalActions, unregisterTerminalActions } from "../lib/terminal-actions";
import { isPromptLine as isCliPromptLine, promptLineText } from "../lib/prompt-lines";
import hackRegularUrl from "../fonts/hack-regular.woff2?url";
import hackBoldUrl from "../fonts/hack-bold.woff2?url";
import { resolveTerminalFontFamily, terminalFontStack } from "../lib/terminal-fonts";
import {
  claimedSessionIds,
  claimSessionId,
  paneSpawnMs,
  panesWithLockedSession,
  paneWorkingDir,
  lookupClaudeBySpawn,
} from "../lib/session-dedup";
import { useSessionContext } from "../hooks/useSessionContext";

// Session claim/dedup state now lives in lib/session-dedup so the xterm pane,
// the native pane and useSessionContext share ONE universe without an import
// cycle. Re-exported here because existing call sites import them from this
// module — xterm and native panes must never resolve ownership against
// separate state.
export {
  claimedSessionIds,
  claimSessionId,
  paneSpawnMs,
  panesWithLockedSession,
  paneWorkingDir,
  newerResumablePaneStillResolving,
  otherResumablePaneSharesDir,
  sessionDebugEnabled,
  sessionDebug,
  lookupClaudeBySpawn,
} from "../lib/session-dedup";

/** The row height xterm panes have always rendered at. The user's
 *  `terminalLineHeight` is a SCALE on top of it (1 = exactly this), so the
 *  default setting keeps today's look instead of tightening every pane. */
const XTERM_BASE_LINE_HEIGHT = 1.2;

/**
 * The user's scrollback depth, reduced for dense layouts.
 *
 * A crowded tab has always kept less history per pane — sixteen panes at full
 * depth is a lot of buffer, and this is the only renderer that holds it in the
 * webview's heap. So the old ladder survives as a MULTIPLIER of the setting
 * rather than as fixed numbers: at the default 10000 these fractions reproduce
 * exactly the 10000 / 5000 / 3000 / 1500 the panes shipped with, and raising
 * the setting still raises every tier.
 */
function tieredScrollback(lines: number, paneCount: number): number {
  const fraction =
    paneCount <= 3 ? 1 : paneCount <= 6 ? 0.5 : paneCount <= 9 ? 0.3 : 0.15;
  return Math.round(lines * fraction);
}

// Load Hack font via JS FontFace API — bypasses CSS @font-face which
// can fail silently in Tauri's WebView due to URL resolution issues.
let hackFontReady: Promise<void> | null = null;
function ensureHackFont(): Promise<void> {
  if (hackFontReady) return hackFontReady;
  const regular = new FontFace("Hack", `url(${hackRegularUrl})`, { weight: "400", style: "normal" });
  const bold = new FontFace("Hack", `url(${hackBoldUrl})`, { weight: "700", style: "normal" });
  document.fonts.add(regular);
  document.fonts.add(bold);
  hackFontReady = Promise.all([regular.load(), bold.load()]).then(() => {});
  return hackFontReady;
}

/** Terminal IDs that should suppress auto-focus on init (background open). */
export const suppressFocusTerminals = new Set<string>();

interface TerminalPaneProps {
  terminalId: string;
  terminalType: TerminalType;
  workingDir: string;
  isActive: boolean;
  /** Is this pane's tab the one on screen? `isActive` is true in one pane PER
   *  TAB and every tab stays mounted, so `isActive` alone cannot tell a pane
   *  the user is looking at from one parked behind `display:none`. */
  isTabActive: boolean;
  paneCount?: number;
  onClose: () => void;
  onChangeType: (type: TerminalType) => void;
  onFocus: () => void;
  onSwapPane?: (fromTerminalId: string, toTerminalId: string) => void;
  onExplainError?: (block: CommandBlock) => void;
  onPtyReady?: () => void;
  onPtyExit?: (exitCode: number) => void;
  hideChrome?: boolean;
  /** Jira stacked sub-tickets — see TerminalPane. */
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  serverId?: string;
  sessionResumeId?: string;
  onSessionResumeId?: (id: string) => void;
  onSwitchSession?: (newSessionId: string | undefined) => void;
  /** Per-tab backend override. Falls back to global setting if omitted. */
  backend?: import("../types").TerminalBackend;
  /** Overrides the per-project pane tint (Jira per-ticket colors). */
  paneTintOverride?: string | null;
}

export default function TerminalPane({
  terminalId,
  terminalType,
  workingDir,
  isActive,
  isTabActive,
  paneTintOverride,
  onClose,
  onChangeType,
  onFocus,
  onSwapPane,
  onExplainError,
  onPtyReady,
  onPtyExit,
  hideChrome,
  collapsible,
  collapsed,
  onToggleCollapse,
  serverId,
  sessionResumeId,
  onSessionResumeId,
  onSwitchSession,
  paneCount = 1,
  backend,
}: TerminalPaneProps) {
  // Seed claimed set with persisted IDs so new panes don't steal them
  if (sessionResumeId) claimedSessionIds.add(sessionResumeId);

  // Track whether the session came from a trusted source (props/restore or explicit switch)
  // vs detected from disk (may claim old/wrong session). Untrusted sessions don't show names.
  const [sessionTrusted, setSessionTrusted] = useState(!!sessionResumeId);

  // Register persisted session in per-project registry AND kick off auto-naming
  // from the session's first user prompt. Retries every 5s until a name is set
  // or the session is renamed.
  const registeredRef = useRef<string | null>(null);
  useEffect(() => {
    if (sessionResumeId && registeredRef.current !== sessionResumeId) {
      registeredRef.current = sessionResumeId;
      useAppStore.getState().registerProjectSession(workingDir, {
        id: sessionResumeId,
        name: "",
        type: terminalType,
        createdAt: Date.now(),
        isRenamed: false,
      });
    }
    if (!sessionResumeId || !supportsSessionResume(terminalType)) return;
    const sid = sessionResumeId;
    const wd = workingDir;
    let cancelled = false;
    let intervalId: ReturnType<typeof setInterval> | undefined;

    const tryFetch = async (): Promise<boolean> => {
      const store = useAppStore.getState();
      const key = wd.replace(/\\/g, "/");
      const existing = (store.projectSessions[key] ?? []).find((s) => s.id === sid);
      if (existing?.isRenamed) return true;
      if (existing?.name) return true;
      const isSsh = !!serverId;
      const effectiveBackend = isSsh
        ? "ssh"
        : (backendRef.current ?? useAppStore.getState().terminalBackend ?? "wsl");
      // WSL backend needs a Unix path; SSH wd is already remote Unix.
      const pathForBackend = effectiveBackend === "wsl" ? toWslPath(wd) : wd;
      try {
        const prompt = await readSessionFirstPrompt(pathForBackend, effectiveBackend, sid, serverId);
        if (prompt) {
          const slug = slugify(prompt);
          if (slug) {
            store.updateProjectSessionAutoName(wd, sid, slug);
            return true;
          }
        }
      } catch { /* silent */ }
      return false;
    };

    const start = setTimeout(async () => {
      if (cancelled) return;
      if (await tryFetch()) return;
      intervalId = setInterval(async () => {
        if (cancelled) return;
        if (await tryFetch()) {
          if (intervalId) { clearInterval(intervalId); intervalId = undefined; }
        }
      }, 5000);
    }, 2000);

    return () => {
      cancelled = true;
      clearTimeout(start);
      if (intervalId) clearInterval(intervalId);
    };
  }, [sessionResumeId, workingDir, terminalType, serverId]);
  const serverName = useAppStore((s) => {
    if (!serverId) return undefined;
    return s.servers.find((srv) => srv.id === serverId)?.name;
  });
  const themeId = useAppStore((s) => s.themeId);
  const vibrantColors = useAppStore((s) => s.vibrantColors);
  const nonTerminalPaneActive = useAppStore((s) => s.nonTerminalPaneActive);
  const theme = getTheme(themeId);
  // Project-color wash (Settings > Appearance > Theme > "Project color pane
  // tint"). Key normalization mirrors TabBar's projectColors lookup.
  const projectPaneTint = useAppStore((s) => s.projectPaneTint);
  const projectColorId = useAppStore(
    (s) => s.projectColors[workingDir.replace(/\\/g, "/")] ?? null,
  );
  // A per-ticket override (Jira) wins over the project wash and ignores the
  // global tint toggle — the ticket color IS the pane's identity there.
  const paneTint = paneTintOverride ?? (projectPaneTint ? getProjectColor(projectColorId) : null);
  // Whole percent in the store (Settings stepper) → 0..1 blend fraction here.
  const paneTintAmount = useAppStore((s) => s.projectPaneTintStrength) / 100;
  // The isActive arg of getEffectiveTerminalTheme exists solely to apply the
  // active-pane lift, so the "Lighten active pane" toggle gates it here — off
  // means active and inactive panes paint the identical background and the
  // header stays the only active marker.
  const activePaneLift = useAppStore((s) => s.activePaneLift);
  const liftActive = isActive && activePaneLift;
  // Active user color preset — sparse overrides layered onto the theme
  // inside getEffectiveTerminalTheme (Settings > Appearance > Terminal colors).
  const activeColorPreset = useAppStore(
    (s) => s.colorPresets.find((p) => p.id === s.activeColorPresetId) ?? null,
  );
  const colorOverrides = activeColorPreset?.overrides ?? null;
  const effectiveTerminalTheme = useMemo(() => getEffectiveTerminalTheme(themeId, vibrantColors, liftActive, paneTint, paneTintAmount, colorOverrides), [themeId, vibrantColors, liftActive, paneTint, paneTintAmount, colorOverrides]);
  const activePaneBg = useMemo(() => getActivePaneBg(themeId, paneTint, paneTintAmount, colorOverrides), [themeId, paneTint, paneTintAmount, colorOverrides]);
  const containerBg = liftActive ? activePaneBg : getInactivePaneBg(themeId, paneTint, paneTintAmount, colorOverrides);
  const cliFontSize = useAppStore((s) => s.cliFontSizes[terminalType] ?? DEFAULT_CLI_FONT_SIZE);
  const copyOnSelect = useAppStore((s) => s.copyOnSelect);
  const copyOnSelectRef = useRef(copyOnSelect);
  useEffect(() => { copyOnSelectRef.current = copyOnSelect; }, [copyOnSelect]);
  const backendRef = useRef(backend);
  backendRef.current = backend;
  // Same pattern for serverId — the late-detection effect has empty deps so
  // it needs a ref to see the latest serverId without remounting.
  const serverIdRef = useRef(serverId);
  serverIdRef.current = serverId;

  // One-time Gemini notification seed — see lib/gemini-notifications.
  useEffect(() => {
    if (terminalType === "gemini" && !serverId) ensureGeminiNotificationsSeeded(backend);
  }, [terminalType, backend, serverId]);
  // isActive may change between effect schedule and async initTerminal completion;
  // the ref lets initTerminal decide whether to focus without stale closure.
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const focusRestorerRef = useRef<(() => void) | null>(null);
  // Consume suppressFocusTerminals synchronously on first render so the
  // value is available to PromptComposer's suppressAutoFocus prop BEFORE
  // any useEffects fire.  initTerminal (async) later sets up the DOM blocker.
  const focusSuppressedRef = useRef<boolean | null>(null);
  if (focusSuppressedRef.current === null) {
    focusSuppressedRef.current = suppressFocusTerminals.has(terminalId);
    if (focusSuppressedRef.current) {
      suppressFocusTerminals.delete(terminalId);
    }
  }
  const [launchedWithYolo, setLaunchedWithYolo] = useState(() => !!useAppStore.getState().cliYolo[terminalType]);
  const [restartKey, setRestartKey] = useState(0);
  const [exited, setExited] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const composerDidStealRef = useRef(false);
  const [commandBlocks, setCommandBlocks] = useState<CommandBlock[]>([]);
  const blockParserRef = useRef<CommandBlockParser | null>(null);
  const recordedBlocksRef = useRef<Set<string>>(new Set());
  const initialDims = useRef({ cols: 80, rows: 24 });
  const [termReady, setTermReady] = useState(false);
  // Is the CLI this pane wants actually installed on its backend? Blocks the
  // spawn rather than letting it open on "command not found" — see
  // useCliPreflight. Non-CLI panes and unanswerable backends resolve to "ok".
  const preflight = useCliPreflight({ terminalType, backend, serverId });
  // Did ssh die before ever connecting? Set to the ssh client's error line at
  // exit time, and shows the "No connection" card over the dead terminal
  // instead of leaving `ssh: connect to host … Connection timed out` as the
  // pane's only content. Remote panes only; matched pre-connection failures
  // only (mid-session drops keep the scrollback visible).
  const [sshOffline, setSshOffline] = useState<string | null>(null);
  const sshWatchRef = useRef<SshSpawnFailureWatch | null>(null);
  if (serverId && !sshWatchRef.current) sshWatchRef.current = new SshSpawnFailureWatch();
  // One-shot guard for the resume self-heal below: a fresh spawn carries no
  // resume id so it cannot re-fail, but a guard beats trusting that forever.
  const resumeHealTriedRef = useRef(false);
  // handleRestart is declared far below; the exit handler reaches it via ref.
  const restartRef = useRef<() => void>(() => {});
  // Corroboration timer for data-time verdicts, and the "matched but the pane
  // stayed alive" latch (the error text can appear INSIDE a healthy pane —
  // Claude running ssh in its Bash tool — so a match alone must never act).
  const sshVerdictTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sshFalseAlarmRef = useRef(false);
  const sshFirstDataLoggedRef = useRef(false);
  useEffect(() => () => {
    if (sshVerdictTimerRef.current) clearTimeout(sshVerdictTimerRef.current);
  }, []);

  // Apply the watch's verdict to a pane that is KNOWN dead: resume-id
  // rejection → drop the id and respawn fresh once; ssh connect failure →
  // the "No connection" card. Called from handlePtyExit and from the
  // data-time corroboration timer in handlePtyData.
  const applySshVerdict = useCallback(() => {
    const w = sshWatchRef.current;
    if (!w) return;
    const deadId = sessionResumeIdPropRef.current;
    if (deadId && !resumeHealTriedRef.current && w.resumeFailure(deadId)) {
      resumeHealTriedRef.current = true;
      sshWatchLog(`${terminalId} verdict: heal ${deadId.slice(0, 8)} — respawning fresh`);
      useAppStore.getState().removeProjectSession(workingDirRef.current || "", deadId);
      setSessionTrusted(false);
      sessionResumeIdPropRef.current = undefined;
      onSessionResumeIdRef.current?.("");
      restartRef.current();
      return;
    }
    const connectFailure = w.failure();
    if (connectFailure) {
      sshWatchLog(`${terminalId} verdict: offline "${connectFailure}"`);
      setSshOffline(connectFailure);
      setComposerOpen(false);
      return;
    }
    sshWatchLog(
      `${terminalId} verdict: none raw=${w.rawLength()} sample="${w.sample()}"`,
    );
  }, [terminalId]);
  const [zoomIndicator, setZoomIndicator] = useState<number | null>(null);
  const zoomIndicatorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusBump, setSearchFocusBump] = useState(0);
  const xtermSearch = useXtermSearch(
    searchAddon,
    effectiveTerminalTheme.searchMatch,
    effectiveTerminalTheme.searchMatchActive,
  );
  const jumpBtnRef = useRef<HTMLDivElement>(null);
  // Bumped on prompt submit; re-zeroes the TUI scrollbar's estimate,
  // because a submitted prompt lands the transcript at the bottom.
  const [xtermSubmitNonce, setXtermSubmitNonce] = useState(0);
  const scrollToPromptRef = useRef<() => void>(() => {});
  const scrollToNextPromptRef = useRef<() => void>(() => {});
  // Track prompts submitted via PromptComposer with their buffer line + timestamp
  const promptTimestampsRef = useRef<{ text: string; line: number; timestamp: number }[]>([]);
  // Saved scroll position — continuously updated by onScroll so the value is always
  // current BEFORE display:none / DOM detach / fit() can reset the xterm viewport to 0.
  const savedViewportYRef = useRef<number | null>(null);
  const wasAtBottomRef = useRef(true);
  // When true, the scroll guard in onScroll is bypassed (used by intentional scrolls
  // like Ctrl+Home or prompt navigation that legitimately go to low viewport positions).
  const scrollGuardActiveRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const paneCountRef = useRef(paneCount);
  paneCountRef.current = paneCount;
  const cliFontSizeRef = useRef(cliFontSize);
  cliFontSizeRef.current = cliFontSize;
  // The pane's face as a CSS stack. Resolved INSIDE the selector so what comes
  // out is a string — a selector returning the {global, per-CLI, map} triple
  // would be a fresh object every render and re-render forever.
  const fontStack = useAppStore((s) =>
    terminalFontStack(resolveTerminalFontFamily(s, terminalType)),
  );
  const fontStackRef = useRef(fontStack);
  fontStackRef.current = fontStack;
  // Renderer knobs shared with the native pane (Settings > Appearance). Read
  // through refs at init — like the font size — and re-applied live by the
  // effect below, so a change never tears the terminal down. Dim strength and
  // cursor alpha have no xterm equivalent and are native-only by design.
  const terminalLineHeight = useAppStore((s) => s.terminalLineHeight);
  const boldUsesBright = useAppStore((s) => s.boldUsesBright);
  const minContrast = useAppStore((s) => s.minContrast);
  const scrollbackLines = useAppStore((s) => s.scrollbackLines);
  const terminalLineHeightRef = useRef(terminalLineHeight);
  terminalLineHeightRef.current = terminalLineHeight;
  const boldUsesBrightRef = useRef(boldUsesBright);
  boldUsesBrightRef.current = boldUsesBright;
  const minContrastRef = useRef(minContrast);
  minContrastRef.current = minContrast;
  const scrollbackLinesRef = useRef(scrollbackLines);
  scrollbackLinesRef.current = scrollbackLines;
  const useShellIntegration = shouldInjectShellIntegration(terminalType);
  // MadeComposer is only for AI CLI terminals — not plain shell or devserver
  const composerSupported = terminalType !== "shell" && terminalType !== "devserver";
  const composerSupportedRef = useRef(composerSupported);
  composerSupportedRef.current = composerSupported;

  // Session resume: look up session ID from Claude's local storage on disk
  const onSessionResumeIdRef = useRef(onSessionResumeId);
  onSessionResumeIdRef.current = onSessionResumeId;
  const terminalTypeRef = useRef(terminalType);
  terminalTypeRef.current = terminalType;
  const workingDirRef = useRef(workingDir);
  workingDirRef.current = workingDir;
  const sessionResumeIdPropRef = useRef(sessionResumeId);
  sessionResumeIdPropRef.current = sessionResumeId;
  const sessionLookupDone = useRef(false);
  // Cancels any pending session-lookup retry timers. Reassigned per attempt chain.
  const sessionRetryCancelRef = useRef<(() => void) | null>(null);
  // Records when the PTY first produced output — used to bound session detection
  // so brand-new panes can't be assigned to pre-existing sessions in the project.
  const ptySpawnTimeRef = useRef<number>(0);
  // Tracks whether we're waiting for PTY data after a restart (hides composer until loaded)
  const awaitingRestartDataRef = useRef(false);

  // Header context (model / context % / cost / session name / rate limits) plus
  // late-detection, drift-detection and registry auto-naming. Shared verbatim
  // with TerminalPaneNative — see hooks/useSessionContext.
  const { contextInfo, setContextInfo, refreshContext } = useSessionContext({
    terminalId,
    terminalType,
    workingDir,
    sessionResumeId,
    serverIdRef,
    backendRef,
    workingDirRef,
    ptySpawnTimeRef,
    sessionResumeIdPropRef,
    onSessionResumeIdRef,
    setSessionTrusted,
  });

  // Context the OSC 9/99/777 notification handlers read at event time. A ref,
  // not closure captures: the handlers are registered once in the terminal
  // init effect, while the session name / resume id arrive later from the
  // 5s context poll.
  const notifCtxRef = useRef({
    terminalType,
    workingDir,
    backend,
    serverId,
    sessionResumeId,
    sessionName: contextInfo?.sessionName as string | undefined,
  });
  notifCtxRef.current = {
    terminalType,
    workingDir,
    backend,
    serverId,
    sessionResumeId,
    sessionName: contextInfo?.sessionName ?? undefined,
  };

  // --- Write-batching: coalesce PTY data chunks and flush once per animation frame ---
  const pendingChunksRef = useRef<Uint8Array[]>([]);
  const pendingBytesRef = useRef(0);
  const batchRafRef = useRef(0);

  const flushPtyBatch = useCallback(() => {
    batchRafRef.current = 0;
    const term = terminalRef.current;
    const chunks = pendingChunksRef.current;
    const totalBytes = pendingBytesRef.current;
    if (!term || chunks.length === 0) return;

    // Concatenate all pending chunks into a single buffer
    let payload: Uint8Array;
    if (chunks.length === 1) {
      payload = chunks[0];
    } else {
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      payload = merged;
    }

    // Optional: mask registered image paths in the ECHO stream so users see
    // [Image #N] instead of the raw file path. The PTY input (stdin) was never
    // modified, so the CLI still receives the real path when the user hits Enter.
    // Happy-path only: matches are per-chunk substring; split echoes bypass masking.
    if (useAppStore.getState().maskImagePathsInTerminal) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(payload);
      const masked = applyImageMask(terminalId, decoded);
      if (masked !== decoded) {
        payload = new TextEncoder().encode(masked);
      }
    }

    term.write(payload);
    pendingChunksRef.current = [];
    pendingBytesRef.current = 0;

    // Batch activity recording per flush instead of per chunk
    recordTerminalActivity(terminalId, terminalTypeRef.current, totalBytes, payload);
  }, [terminalId]);

  const handlePtyData = useCallback((data: Uint8Array) => {
    // Remote panes: watch the spawn's earliest output for fatal verdicts —
    // AT data time, because on_data and on_exit are separate IPC channels
    // with no cross-channel ordering guarantee, so the exit event can land
    // in JS BEFORE the final chunk that carries the error and an exit-only
    // check misses it. The 1.2s timer corroborates against pane death before
    // acting — ssh exits within milliseconds of printing these.
    const sshWatch = sshWatchRef.current;
    if (sshWatch) {
      sshWatch.note(data);
      if (!sshFirstDataLoggedRef.current) {
        sshFirstDataLoggedRef.current = true;
        sshWatchLog(`${terminalId} first data len=${data.length}`);
      }
      if (!sshFalseAlarmRef.current && sshVerdictTimerRef.current == null) {
        const deadId = sessionResumeIdPropRef.current;
        if (sshWatch.failure() || (deadId && sshWatch.resumeFailure(deadId))) {
          sshWatchLog(`${terminalId} match at data time — corroborating in 1.2s`);
          sshVerdictTimerRef.current = setTimeout(() => {
            sshVerdictTimerRef.current = null;
            const dead = getPaneState(terminalId).exited;
            sshWatchLog(`${terminalId} corroborate: exited=${dead}`);
            if (dead) applySshVerdict();
            else sshFalseAlarmRef.current = true;
          }, 1200);
        }
      }
    }
    // Queue data for batched write on next animation frame
    pendingChunksRef.current.push(new Uint8Array(data));
    pendingBytesRef.current += data.length;
    if (!batchRafRef.current) {
      batchRafRef.current = requestAnimationFrame(flushPtyBatch);
    }

    // These side-effects must stay immediate (per-chunk):
    // Notify external data listeners (e.g. port detection for dev servers)
    getTerminalDataListener(terminalId)?.(data);

    // Re-open composer after restart once PTY has started producing output
    if (awaitingRestartDataRef.current) {
      awaitingRestartDataRef.current = false;
      const s = useAppStore.getState();
      if (composerSupported && s.promptComposerEnabled && s.promptComposerAlwaysVisible) {
        setComposerOpen(true);
      }
    }

    // On first data from a resumable CLI, look up session ID from disk after a short delay.
    // Skip if this pane already has a session ID (restored from persist).
    if (!sessionLookupDone.current && supportsSessionResume(terminalTypeRef.current) && !sessionResumeIdPropRef.current) {
      sessionLookupDone.current = true;
      // Capture when the PTY started producing data. Any Claude session file
      // with startedAt < this value belongs to a DIFFERENT pane/instance.
      // Subtract 2s for clock skew + early sidecar write.
      ptySpawnTimeRef.current = Date.now() - 2000;

      // Track IDs that failed atomic claim (another pane claimed between invoke and claim).
      // Added to excludeIds on retries so the backend returns different results.
      const skippedIds = new Set<string>();

      const lookupSession = async (): Promise<boolean> => {
        try {
          const sshServerId = serverIdRef.current;
          const isSsh = !!sshServerId;
          const backend = isSsh
            ? "ssh"
            : (backendRef.current ?? useAppStore.getState().terminalBackend ?? "wsl");
          const type = terminalTypeRef.current;
          const excludeIds = [...claimedSessionIds, ...skippedIds];
          let id: string | null = null;

          // For Claude, prefer precise detection via ~/.claude/sessions/*.json
          // (pid sidecars with cwd + startedAt). Only returns sessions started
          // AFTER this pane spawned. Falls back to mtime-based detection below.
          // Skipped for SSH — sidecar precise detection isn't mirrored remotely.
          if (type === "claude" && !isSsh) {
            try {
              id = await lookupClaudeBySpawn(backend, workingDirRef.current, ptySpawnTimeRef.current, excludeIds, "initial");
              if (id) {
                console.log(`[SessionResume] precise (spawn-based) match: ${id.slice(0, 8)}`);
              }
            } catch (e) {
              console.warn("[SessionResume] spawn-based lookup failed, falling back:", e);
            }
            if (id) {
              if (!claimSessionId(id)) {
                skippedIds.add(id);
                id = null;
              } else {
                setSessionTrusted(true);
                sessionResumeIdPropRef.current = id;
                onSessionResumeIdRef.current?.(id);
                return true;
              }
            }
          }

          // For Claude, only claim sessions modified within the last 2 minutes.
          // This prevents new panes from picking up old sessions (whose cost
          // would be incorrectly shown as this pane's cost).
          const claudeMaxAge = type === "claude" ? 120 : undefined;

          if (isSsh) {
            // SSH backend: workingDir is already the remote Unix path. Look up
            // server creds and dispatch to the *_ssh commands.
            const server = useAppStore.getState().servers.find((s) => s.id === sshServerId);
            const remoteCwd = workingDirRef.current;
            console.log(`[SessionResume] lookup for ${type} (ssh), remoteCwd="${remoteCwd}"`);
            if (!server || !remoteCwd) { console.log(`[SessionResume] missing ssh server or cwd, skipping`); return false; }
            if (server.authMethod !== "ssh-key" || !server.sshKeyPath) {
              console.warn(`[SessionResume] ssh-key required for ${server.name || server.host}, skipping`);
              return false;
            }
            const sshArgs = {
              host: server.host,
              username: server.username,
              identityFile: server.sshKeyPath,
              remoteProjectPath: remoteCwd,
              excludeIds,
            };
            if (type === "claude") {
              id = await invoke<string | null>("get_claude_session_id_ssh", { ...sshArgs, maxAgeSecs: claudeMaxAge });
            } else if (type === "codex") {
              id = await invoke<string | null>("get_codex_session_id_ssh", { ...sshArgs, maxAgeSecs: null });
            } else if (type === "gemini") {
              id = await invoke<string | null>("get_gemini_session_id_ssh", { ...sshArgs, maxAgeSecs: null });
            }
          } else if (backend === "native") {
            // macOS/Linux native: use native paths and native session commands
            const nativeCwd = workingDirRef.current;
            console.log(`[SessionResume] lookup for ${type} (native), cwd="${nativeCwd}"`);
            if (!nativeCwd) { console.log(`[SessionResume] no cwd, skipping`); return false; }
            if (type === "claude") {
              id = await invoke<string | null>("get_claude_session_id_native", { projectPath: nativeCwd, excludeIds, maxAgeSecs: claudeMaxAge });
            } else if (type === "codex") {
              id = await invoke<string | null>("get_codex_session_id_native", { projectPath: nativeCwd, excludeIds });
            } else if (type === "gemini") {
              id = await invoke<string | null>("get_gemini_session_id_native", { projectPath: nativeCwd, excludeIds });
            }
          } else if (backend === "windows") {
            // Windows native: use native Windows path and Windows session commands
            const winCwd = workingDirRef.current;
            console.log(`[SessionResume] lookup for ${type} (windows), cwd="${winCwd}"`);
            if (!winCwd) { console.log(`[SessionResume] no cwd, skipping`); return false; }
            if (type === "claude") {
              id = await invoke<string | null>("get_claude_session_id_windows", { projectPath: winCwd, excludeIds, maxAgeSecs: claudeMaxAge });
            } else if (type === "codex") {
              id = await invoke<string | null>("get_codex_session_id_windows", { projectPath: winCwd, excludeIds });
            } else if (type === "gemini") {
              id = await invoke<string | null>("get_gemini_session_id_windows", { projectPath: winCwd, excludeIds });
            }
          } else {
            // WSL backend: convert path and use WSL commands
            const wslCwd = toWslPath(workingDirRef.current);
            console.log(`[SessionResume] lookup for ${type}, wslCwd="${wslCwd}", workingDir="${workingDirRef.current}"`);
            if (!wslCwd) { console.log(`[SessionResume] no wslCwd, skipping`); return false; }
            if (type === "claude") {
              id = await invoke<string | null>("get_claude_session_id", { projectPath: wslCwd, excludeIds, maxAgeSecs: claudeMaxAge, distro: getCachedDistro() });
            } else if (type === "codex") {
              id = await invoke<string | null>("get_codex_session_id", { projectPath: wslCwd, excludeIds, distro: getCachedDistro() });
            } else if (type === "gemini") {
              id = await invoke<string | null>("get_gemini_session_id", { projectPath: wslCwd, excludeIds, distro: getCachedDistro() });
            }
          }

          console.log(`[SessionResume] ${type} lookup result: id=${id}`);
          if (id) {
            // Atomic claim: if another pane already claimed this ID between
            // our invoke() and now, back off and retry with a different ID.
            // (claimedSessionIds + maxAgeSecs are sufficient to prevent
            // cross-pane theft and stale session claims — no need to also
            // check projectSessions, which persists across app restarts and
            // blocks reclaiming sessions that Claude CLI reuses.)
            if (!claimSessionId(id)) {
              console.log(`[SessionResume] ${id.slice(0, 8)} already claimed by another pane`);
              skippedIds.add(id);
              return false;
            }
            setSessionTrusted(true);
            // Eagerly update ref so handleRestart sees the new ID
            // even before React re-renders with the updated prop.
            sessionResumeIdPropRef.current = id;
            onSessionResumeIdRef.current?.(id);
            return true;
          }
        } catch (e) {
          console.error(`[SessionResume] disk lookup failed:`, e);
        }
        return false;
      };

      // Retry schedule: 5s, 20s, then 60s × 10 (12 attempts, ~10.5 min total).
      // Claude Code can take >60s to create its session file on cold starts;
      // extended polling gives slow spawns a chance without burning CPU.
      // The recency filter (120s) still prevents claiming stale sessions.
      const RETRY_DELAYS_MS = [5_000, 20_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000];
      let attempt = 0;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      const scheduleNext = () => {
        if (attempt >= RETRY_DELAYS_MS.length) return;
        const delay = RETRY_DELAYS_MS[attempt++];
        timerId = setTimeout(async () => {
          timerId = null;
          if (await lookupSession()) return;
          scheduleNext();
        }, delay);
      };
      sessionRetryCancelRef.current?.();
      sessionRetryCancelRef.current = () => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        attempt = RETRY_DELAYS_MS.length;
      };
      scheduleNext();
    }
  }, []);

  const onPtyExitRef = useRef(onPtyExit);
  onPtyExitRef.current = onPtyExit;

  const onPtyReadyRef = useRef(onPtyReady);
  onPtyReadyRef.current = onPtyReady;

  const handlePtyExit = useCallback((exitCode: number) => {
    setExited(true);
    setPaneExited(terminalId, true);
    clearTerminalActivity(terminalId);
    sessionRetryCancelRef.current?.();
    terminalRef.current?.write("\r\n\x1b[38;2;139;148;158m[Process exited]\x1b[0m\r\n");
    // The pane is dead — apply any spawn verdict the watch has already seen
    // (resume-id rejection → heal; connect failure → offline card). The
    // data-time corroboration timer in handlePtyData covers the opposite
    // ordering, where this exit event outruns the error-carrying data chunk.
    if (sshWatchRef.current) sshWatchLog(`${terminalId} pty exit code=${exitCode}`);
    applySshVerdict();
    onPtyExitRef.current?.(exitCode);
  }, [terminalId, applySshVerdict]);

  // MADE assigned this Claude session's id at spawn (`--session-id`), so the
  // detect-by-newest-jsonl-mtime dance is unnecessary: claim it directly.
  // `claimSessionId` still runs so two panes can never hold the same id, and
  // `sessionTrusted` marks it authoritative rather than guessed.
  const handleSessionIdAssigned = useCallback(
    (id: string) => {
      // Empty id = "the stored session is gone, forget it" (see
      // sessionStillExists). Clear rather than claim, so the pane stops
      // retrying a dead id on every launch and the next spawn gets a fresh one.
      if (!id) {
        setSessionTrusted(false);
        sessionResumeIdPropRef.current = undefined;
        onSessionResumeIdRef.current?.("");
        return;
      }
      if (!claimSessionId(id)) return; // already held by another pane
      setSessionTrusted(true);
      sessionResumeIdPropRef.current = id;
      onSessionResumeIdRef.current?.(id);
      console.log(`[SessionResume] assigned at spawn: ${id.slice(0, 8)}`);
    },
    [],
  );

  const { write, resize, kill } = usePty({
    terminalType,
    terminalId,
    workingDir,
    cols: initialDims.current.cols,
    rows: initialDims.current.rows,
    onData: handlePtyData,
    onExit: handlePtyExit,
    serverId,
    sessionResumeId,
    onSessionIdAssigned: handleSessionIdAssigned,
    // "PTY ready" must mean the process EXISTS. This used to fire from the
    // registerPtyWrite effect at React mount — but on cold boot the spawn
    // awaits WSL/CLI caches for seconds, and write() drops data until the
    // spawn resolves, so the dev-server auto-start command written 300ms
    // after mount vanished into a not-yet-spawned PTY every startup.
    onSpawned: () => onPtyReadyRef.current?.(),
    injectShellIntegration: useShellIntegration,
    ready: termReady && preflight.gate === "ok",
    restartKey,
    forceYolo: launchedWithYolo,
    backend,
  });

  // Initialize xterm.js (waits for Hack font to load — canvas renderer
  // only uses fonts available at init time, unlike DOM text which auto-swaps)
  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;

    // Ensure Hack font is loaded before creating the terminal.
    // Canvas/WebGL renderers snapshot the font at init — late-loading fonts are ignored.
    const container = containerRef.current;
    ensureHackFont()
      .catch(() => {}) // font load failed — proceed with fallback fonts
      .then(() => {
        if (cancelled || !container.isConnected) return;
        initTerminal(container);
      });

    function initTerminal(el: HTMLElement) {

    function showZoomIndicator(size: number) {
      clearTimeout(zoomIndicatorTimer.current);
      setZoomIndicator(size);
      zoomIndicatorTimer.current = setTimeout(() => setZoomIndicator(null), 1200);
    }

    const manyPanes = paneCountRef.current > 6; // used for WebGL stagger delay
    const baseFontSize = cliFontSizeRef.current;
    const baseFontStack = fontStackRef.current;

    const term = new Terminal({
      theme: effectiveTerminalTheme,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      fontFamily: baseFontStack,
      fontSize: baseFontSize,
      fontWeight: "normal",
      fontWeightBold: "bold",
      lineHeight: XTERM_BASE_LINE_HEIGHT * terminalLineHeightRef.current,
      letterSpacing: 0, // Must stay 0 — any value >0 gaps box-drawing chars in ALL renderers (DOM, WebGL, Canvas)
      allowTransparency: true,
      allowProposedApi: true,
      scrollback: tieredScrollback(scrollbackLinesRef.current, paneCountRef.current),
      minimumContrastRatio: minContrastRef.current,
      drawBoldTextInBrightColors: boldUsesBrightRef.current,
      // ConPTY (Windows/PowerShell) needs explicit pty hinting so xterm.js applies
      // its Windows-specific reflow + cursor-tracking heuristics. Without this,
      // PSReadLine's cursor coordinates desync after line wraps and typed text
      // overlaps prior output. Apply for any non-native backend on Windows —
      // PowerShell shell panes spawn through ConPTY whether the backend is
      // "windows" or "wsl".
      ...(backend !== "native" ? { windowsPty: { backend: "conpty" as const } } : {}),
      // OSC 8 hyperlinks (vite/claude emit these for their localhost URLs).
      // Without a handler, xterm core falls back to a native confirm() —
      // "WARNING: This link could potentially be dangerous", rendered by
      // WebView2 as a bare OS dialog — whose OK then calls window.open(),
      // which Tauri blocks. The link was both scary AND dead. Route like
      // every other terminal URL instead: Ctrl/Cmd+Click → MADE's browser
      // pane, plain click → system browser (PaneGrid owns both paths).
      // file:// URIs open in the MADE file viewer (native-pane parity —
      // useNativeFileLinks does the same strip). Other schemes are ignored,
      // matching xterm's own non-http refusal.
      linkHandler: {
        activate: (event, uri) => {
          // dlog seam: plain-click activation has failed silently before
          // (openUrl swallowed rejections) — keep the fork visible.
          void invoke("debug_log_line", { line: `[xterm-link] osc8 activate uri=${uri} ctrl=${event.ctrlKey} meta=${event.metaKey}` }).catch(() => {});
          if (/^https?:\/\//i.test(uri)) {
            window.dispatchEvent(new CustomEvent("made:open-url", {
              detail: { url: uri, inApp: event.ctrlKey || event.metaKey },
            }));
          } else if (uri.startsWith("file://")) {
            window.dispatchEvent(new CustomEvent("made:open-file", {
              detail: { filePath: uri.replace(/^file:\/\/(?:localhost)?/, "") },
            }));
          }
        },
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon((event, uri) => {
      // Plain-text URLs. Ctrl/Cmd+Click → MADE's browser pane (what the
      // link tooltip promises), plain click → system default browser.
      // Both routed through made:open-url — PaneGrid opens external via
      // Tauri's opener plugin because window.open() is blocked in the
      // WebView, and owns the in-app browser-pane layout mutation.
      void invoke("debug_log_line", { line: `[xterm-link] weblinks activate uri=${uri} ctrl=${event.ctrlKey} meta=${event.metaKey}` }).catch(() => {});
      window.dispatchEvent(new CustomEvent("made:open-url", {
        detail: { url: uri, inApp: event.ctrlKey || event.metaKey },
      }));
    }));

    const addon = new SearchAddon();
    term.loadAddon(addon);
    searchAddonRef.current = addon;
    setSearchAddon(addon);

    // File path link provider — Ctrl+Click to open in FileViewerPane
    const fileLinkDisposable = term.registerLinkProvider(
      createFilePathLinkProvider(term, workingDir)
    );

    let disposed = false;
    term.open(el);

    // Always-on link underlines (xterm/native parity — see
    // xterm-link-underline.ts). Attached after open() so .xterm-screen exists.
    const linkUnderlineDispose = attachLinkUnderlines(term);

    // When "Open panes in background" created this terminal, suppress ALL
    // focus attempts until the user explicitly activates this pane.
    //
    // Override the textarea's `focus` method at the DOM instance level.
    // This shadows HTMLElement.prototype.focus on this specific element,
    // blocking ALL focus regardless of source — xterm internal core calls,
    // browser auto-focus, tab navigation, everything. No event-listener
    // registration-order issues (capture-phase listeners on the target
    // element fire in registration order, not by phase — xterm registers
    // its listener in open() before us, so it would fire first).
    if (focusSuppressedRef.current) {
      const textarea = el.querySelector('textarea');
      if (textarea) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (textarea as any).focus = function () { /* blocked */ };
        focusRestorerRef.current = () => {
          // Remove instance override → prototype method is restored
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          delete (textarea as any).focus;
          focusSuppressedRef.current = false;
          focusRestorerRef.current = null;
        };
      }

      // Blur immediately in case open() or the browser already focused it
      term.blur();
    }

    term.onSelectionChange(() => {
      if (!copyOnSelectRef.current) return;
      const sel = term.getSelection();
      if (sel) navigator.clipboard.writeText(sel).catch(() => {});
    });

    // Context-menu state probe. Unlike a native pane (whose state lives in
    // another process and is pushed over event channels), everything the menu
    // needs is readable straight off this Terminal — and xterm.js fires no
    // event for mode changes, so reading on demand is both simpler and fresher
    // than mirroring on a timer.
    registerPaneStateProbe(terminalId, () => ({
      selection: term.getSelection(),
      altScreen: term.buffer.active.type === "alternate",
      mouseReporting: term.modes.mouseTrackingMode !== "none",
    }));

    // Unicode 11 for correct emoji widths — must load after open()
    try {
      const unicode11 = new Unicode11Addon();
      term.loadAddon(unicode11);
      term.unicode.activeVersion = "11";
    } catch {
      // Fall back to default unicode handling
    }

    // Defer PTY-ready signal until layout has settled. The first fit() can
    // race with CSS grid distribution during session restore — measuring
    // before panels have final sizes yields tiny cols (e.g. 5). Double-rAF
    // waits one full layout+paint cycle; if cols are still unreasonably
    // small (container in transitional state), retry up to 10×100ms before
    // giving up. This prevents spawning PTYs at 5 cols which causes TUI
    // apps (Claude CLI) to render their welcome screen in a 5-char column.
    let readySignalled = false;
    let readyRetries = 0;
    const MAX_READY_RETRIES = 10; // 10 × 100ms = 1s max extra wait
    const MIN_READY_COLS = 20;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // Wraps fitAddon.fit() with a min-cols guard. Layout transitions
    // (panel drag, animation, browser-preview slide, splitter drag) can
    // briefly yield tiny container widths. Applying fit at that moment
    // resizes the PTY to e.g. cols=5, causing TUI apps (Claude CLI) to
    // re-render at that width — those hard-wrapped lines get baked into
    // the scrollback as permanent narrow text. We skip the fit when
    // proposed cols would be too narrow; ResizeObserver / next timer
    // tick re-evaluates once the layout settles.
    function safeFit() {
      const proposed = fitAddon.proposeDimensions();
      if (proposed && proposed.cols < MIN_READY_COLS) return;
      fitAddon.fit();
    }

    safeFit();

    function signalReady() {
      if (readySignalled || disposed) return;

      // Verify dimensions are reasonable — during session restore, CSS grid
      // may not have distributed final sizes yet, giving us tiny cols.
      // Retry a few times to wait for layout to settle.
      if (term.cols < MIN_READY_COLS && readyRetries < MAX_READY_RETRIES) {
        readyRetries++;
        retryTimer = setTimeout(() => {
          if (disposed) return;
          try {
            if (el.clientWidth > 0 && el.clientHeight > 0) {
              safeFit();
            }
          } catch { /* container may be detached */ }
          signalReady();
        }, 100);
        return;
      }

      readySignalled = true;
      initialDims.current = { cols: term.cols, rows: term.rows };
      setTermReady(true);
    }

    let settleRaf2 = 0;
    const settleRaf1 = requestAnimationFrame(() => {
      settleRaf2 = requestAnimationFrame(() => {
        try {
          if (!disposed && el.clientWidth > 0 && el.clientHeight > 0) {
            safeFit();
          }
        } catch { /* container may be detached */ }
        signalReady();
      });
    });
    // Safety net for late layout shifts (autoSaveId restoring panel sizes)
    const settleTimer = setTimeout(() => {
      try {
        if (!disposed && el.clientWidth > 0 && el.clientHeight > 0) {
          safeFit();
        }
      } catch { /* container may be detached */ }
      signalReady();
    }, 300);

    // Defer WebGL addon — GPU context init is expensive and blocks first paint.
    // Always try WebGL (DOM renderer applies letterSpacing as CSS letter-spacing,
    // creating 1px gaps between box-drawing chars → dashed appearance).
    // Stagger delay for many panes to reduce peak concurrent GPU context requests.
    // Chrome caps at ~16 WebGL contexts = MAX_PANES, so all panes should get one.
    // Try/catch handles failures gracefully (falls back to canvas/DOM renderer).
    const webglDelay = manyPanes ? 200 + Math.floor(Math.random() * 800) : 200;
    const webglTimer = setTimeout(() => {
      try {
        if (!disposed && el.offsetHeight) {
          const buf = term.buffer.active;
          const wasAtBottom = buf.baseY - buf.viewportY <= 3;
          const savedViewport = buf.viewportY;
          const webgl = new WebglAddon();
          term.loadAddon(webgl);
          // Force WebGL to rebuild glyph atlas with the correct font
          term.options.fontFamily = baseFontStack;
          term.options.fontSize = baseFontSize;
          safeFit();
          if (wasAtBottom) {
            term.scrollToBottom();
          } else {
            term.scrollToLine(Math.min(savedViewport, buf.baseY));
          }
        }
      } catch {
        // Context limit exceeded — canvas/DOM renderer is the fallback
      }
    }, webglDelay);

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    // Font load is async, so the isActive effect may have fired while
    // terminalRef was still null, swallowing focus. Re-focus now that
    // the terminal exists — skip when the pane was opened in background
    // (suppressed) or is no longer the active pane.
    if (
      isActiveRef.current &&
      !focusSuppressedRef.current &&
      useAppStore.getState().openFullscreenModals.size === 0
    ) {
      term.focus();
    }

    // Register command block parser for shell terminals
    if (useShellIntegration) {
      const parser = new CommandBlockParser(term, setCommandBlocks);
      parser.register();
      blockParserRef.current = parser;
    }

    // Desktop-notification OSCs (9 / 99 / 777) → central pane-notification
    // stack. Mirrors the native renderer's Rust OscNotifyScanner so both pane
    // types announce finished turns / permission prompts. Registered for all
    // terminal types (the Rust scanner is unconditional too); parseNotifyOsc
    // drops ConEmu progress (OSC 9;4;…) and empty payloads.
    const notifOscDisposables = ([9, 99, 777] as const).map((osc) =>
      term.parser.registerOscHandler(osc, (data) => {
        const n = parseNotifyOsc(osc, data);
        if (n) {
          const c = notifCtxRef.current;
          void addPaneNotification({
            terminalId,
            terminalType: c.terminalType,
            title: n.title,
            body: n.body,
            paneLabel: c.sessionName,
            workingDir: c.workingDir,
            backend: c.backend,
            serverId: c.serverId,
            sessionResumeId: c.sessionResumeId,
          });
        }
        return true;
      }),
    );

    // Scroll-to-prompt — PgUp jumps to the last prompt.
    // Repeated presses navigate backwards through earlier prompts.

    // Clear the scroll guard and sync tracked position to where the terminal
    // actually is. Must be called in a rAF so xterm has settled.
    function clearScrollGuard() {
      requestAnimationFrame(() => {
        try {
          const buf = term.buffer.active;
          savedViewportYRef.current = buf.viewportY;
          wasAtBottomRef.current = buf.baseY - buf.viewportY <= 3;
        } catch { /* disposed */ }
        scrollGuardActiveRef.current = false;
      });
    }

    // Match prompt-like lines for PgUp/PgDn fallback when shell integration
    // is absent. Predicate lives in lib/prompt-lines so the native renderer
    // runs the SAME test — a second copy there is what left native prompt
    // navigation broken (it indexed OSC 133 lines that never arrive).
    function isPromptLine(raw: string): boolean {
      return isCliPromptLine(raw, terminalTypeRef.current);
    }

    function scrollToPrompt() {
      scrollGuardActiveRef.current = true;
      const buf = term.buffer.active;
      const viewportTop = buf.viewportY;

      // Try command blocks first (shell integration provides precise prompt lines)
      const parser = blockParserRef.current;
      if (parser) {
        const blocks = parser.getBlocks();
        const completed = blocks.filter(b => b.exitCode !== null);
        if (completed.length > 0) {
          // Find the last prompt line above the current viewport top
          for (let i = completed.length - 1; i >= 0; i--) {
            if (completed[i].promptLine < viewportTop) {
              term.scrollToLine(completed[i].promptLine);
              clearScrollGuard();
              return;
            }
          }
          // All prompts are at or below viewport — scroll to the last one
          term.scrollToLine(completed[completed.length - 1].promptLine);
          clearScrollGuard();
          return;
        }
      }

      // Fallback: scan buffer backwards for prompt-like lines.
      // AI terminals use `> ` user-message markers; shells use `$`/`#`/`❯`.
      const startLine = Math.max(0, viewportTop - 1);
      for (let i = startLine; i >= 0; i--) {
        const line = buf.getLine(i);
        if (!line) continue;
        const raw = line.translateToString(false);
        if (isPromptLine(raw)) {
          term.scrollToLine(i);
          clearScrollGuard();
          return;
        }
      }
      scrollGuardActiveRef.current = false;
    }

    function scrollToNextPrompt() {
      scrollGuardActiveRef.current = true;
      const buf = term.buffer.active;
      const viewportTop = buf.viewportY;

      const parser = blockParserRef.current;
      if (parser) {
        const blocks = parser.getBlocks();
        const completed = blocks.filter(b => b.exitCode !== null);
        if (completed.length > 0) {
          // Find the first completed prompt below the current viewport
          // Use viewportTop + 2 to skip the prompt we're currently viewing
          const threshold = viewportTop + 2;
          for (let i = 0; i < completed.length; i++) {
            if (completed[i].promptLine >= threshold) {
              term.scrollToLine(completed[i].promptLine);
              clearScrollGuard();
              return;
            }
          }
        }
      }

      // Fallback: scan buffer forwards for prompt-like lines.
      const maxLine = buf.baseY + term.rows;
      for (let i = viewportTop + 2; i < maxLine; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const raw = line.translateToString(false);
        if (isPromptLine(raw)) {
          term.scrollToLine(i);
          clearScrollGuard();
          return;
        }
      }
      // No next prompt found — scroll to bottom
      term.scrollToBottom();
      clearScrollGuard();
    }

    scrollToPromptRef.current = scrollToPrompt;
    scrollToNextPromptRef.current = scrollToNextPrompt;

    // IMG TAB autocomplete — type "img" then press TAB to insert [Img 1],
    // press TAB again to cycle through [Img 2], [Img 3].
    const imgRecentChars = { current: "" };
    const imgCycle = { current: null as { num: number } | null };

    // Inline ghost text — written directly to xterm via ANSI escape sequences.
    // We search the buffer for the trigger text ("im"/"img") because TUI apps
    // like Claude CLI hide the real cursor and draw their own, so cursorY is
    // unreliable for positioning.
    let hintTimer: ReturnType<typeof setTimeout> | undefined;
    let ghostInfo: { row: number; col: number; len: number } | null = null;

    function showInlineHint(text: string, trigger: string) {
      clearInlineHint();
      hintTimer = setTimeout(() => {
        if (disposed) return;
        const buf = term.buffer.active;
        // Search ALL buffer lines — TUI apps like Claude CLI render near the
        // top of the screen, so searching only the last N lines misses them.
        for (let i = buf.length - 1; i >= 0; i--) {
          const line = buf.getLine(i);
          if (!line) continue;
          const lineText = line.translateToString().trimEnd();
          if (lineText.toLowerCase().endsWith(trigger)) {
            const row = i - buf.baseY + 1;
            const col = lineText.length + 1;
            term.write(`\x1b7\x1b[${row};${col}H\x1b[90m${text}\x1b[0m\x1b8`);
            ghostInfo = { row, col, len: text.length };
            return;
          }
        }
      }, 300);
    }

    function clearInlineHint() {
      clearTimeout(hintTimer);
      if (ghostInfo) {
        const { row, col, len } = ghostInfo;
        // Save cursor, move to ghost position, overwrite with spaces, restore
        term.write(`\x1b7\x1b[${row};${col}H${" ".repeat(len)}\x1b8`);
        ghostInfo = null;
      }
    }

    term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type !== "keydown") return true;

      // Ctrl+I — toggle prompt composer (AI terminals only)
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.key === "i" || e.key === "I")) {
        const enabled = useAppStore.getState().promptComposerEnabled;
        if (enabled && composerSupportedRef.current) {
          setComposerOpen((v) => {
            composerDismissedRef.current = v; // closing → dismissed; opening → clear
            return !v;
          });
          return false;
        }
      }

      // Windows Terminal keybindings
      if (e.key === "End" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        term.scrollToBottom();
        return false;
      }
      if (e.key === "Home" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        scrollGuardActiveRef.current = true;
        term.scrollToTop();
        clearScrollGuard();
        return false;
      }
      if (e.key === "ArrowUp" && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
        term.scrollLines(-1);
        return false;
      }
      if (e.key === "ArrowDown" && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
        term.scrollLines(1);
        return false;
      }
      if (e.key === "Backspace" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        write("\x1b\x7f"); // backward-kill-word (same as Alt+Backspace)
        return false;
      }
      if (e.key === "Delete" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        write("\x1b[3;3~"); // kill-word forward (same as Alt+Delete)
        return false;
      }

      // Ctrl+0 — reset font size to default
      if (e.key === "0" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        const store = useAppStore.getState();
        store.setCliFontSize(terminalTypeRef.current, DEFAULT_CLI_FONT_SIZE);
        showZoomIndicator(DEFAULT_CLI_FONT_SIZE);
        return false;
      }

      // Scroll-to-prompt: PgUp/PgDn jump between prompts
      if (!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        if (e.key === "PageUp") {
          scrollToPrompt();
          return false;
        }
        if (e.key === "PageDown") {
          scrollToNextPrompt();
          return false;
        }
      }

      // TAB without modifiers — check for img autocomplete
      if (e.key === "Tab" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        const clipStore = useClipboardImageStore.getState();
        const imageCount = Math.min(clipStore.images.length, 3);

        if (imgCycle.current && imageCount > 0) {
          // Cycling — erase current label, insert next
          e.preventDefault();
          const prevLabel = `[Img ${imgCycle.current.num}]`;
          const nextNum = (imgCycle.current.num % imageCount) + 1;
          const nextLabel = `[Img ${nextNum}]`;
          imgCycle.current = { num: nextNum };
          clipStore.setLastInsertion({ text: nextLabel, terminalId, timestamp: Date.now() });
          clearInlineHint();
          // Defer write — synchronous invoke during xterm key processing can be swallowed
          setTimeout(() => {
            write("\x7f".repeat(prevLabel.length));
            setTimeout(() => write(nextLabel), 5);
          }, 0);
          return false;
        }

        if (imgRecentChars.current.toLowerCase().endsWith("img") && imageCount > 0) {
          // First TAB — erase "img", insert [Img 1]
          e.preventDefault();
          const label = "[Img 1]";
          imgRecentChars.current = "";
          imgCycle.current = { num: 1 };
          clipStore.setLastInsertion({ text: label, terminalId, timestamp: Date.now() });
          clearInlineHint();
          // Defer write — synchronous invoke during xterm key processing can be swallowed
          setTimeout(() => {
            write("\x7f".repeat(3));
            setTimeout(() => write(label), 5);
          }, 0);
          return false;
        }

        if (imgRecentChars.current.toLowerCase().endsWith("im") && imageCount > 0) {
          // First TAB from "im" — erase "im", insert [Img 1]
          e.preventDefault();
          const label = "[Img 1]";
          imgRecentChars.current = "";
          imgCycle.current = { num: 1 };
          clipStore.setLastInsertion({ text: label, terminalId, timestamp: Date.now() });
          clearInlineHint();
          setTimeout(() => {
            write("\x7f".repeat(2));
            setTimeout(() => write(label), 5);
          }, 0);
          return false;
        }

        clearInlineHint();
        return true; // Let shell handle normal TAB completion
      }

      // Mark real user keystrokes for activity tracking (not TUI control sequences)
      if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key.length === 1 || e.key === "Enter" || e.key === "Backspace")) {
        recordTerminalWrite(terminalId);
      }

      // Track typed characters for autocomplete detection
      if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.key.length === 1) {
          imgRecentChars.current = (imgRecentChars.current + e.key).slice(-3);
          imgCycle.current = null;

          // Show inline ghost text for partial/full "img" match
          const clipStore = useClipboardImageStore.getState();
          const imageCount = Math.min(clipStore.images.length, 3);
          const buf = imgRecentChars.current.toLowerCase();
          if (buf === "img" && imageCount > 0) {
            showInlineHint(" 1]", "img");
          } else if (buf.endsWith("im") && imageCount > 0) {
            showInlineHint("g 1]", "im");
          } else {
            clearInlineHint();
          }
        } else if (e.key === "Backspace") {
          imgRecentChars.current = imgRecentChars.current.slice(0, -1);
          imgCycle.current = null;
          clearInlineHint();
        } else if (!["Shift", "CapsLock"].includes(e.key)) {
          imgRecentChars.current = "";
          imgCycle.current = null;
          clearInlineHint();
        }
      }

      return true; // Let xterm handle all other keys
    });

    // Wire terminal input to PTY
    const dataDisposable = term.onData((data) => {
      if (!exited) write(data);
    });

    const resizeDisposable = term.onResize((e) => {
      recordTerminalResize(terminalId);
      resize(e.cols, e.rows);
    });

    // Debounced ResizeObserver for auto-fit + dynamic font scaling.
    // Without debounce, N panes × 60fps = N×60 fit() calls/sec during window resize,
    // each doing synchronous DOM measurement + PTY resize IPC → blocks main thread.
    // 100ms debounce: fit() fires once after resize stops. Zero work during drag.
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    let currentFontSize = baseFontSize;
    // Persistent scroll state across a resize sequence — when doFit() is called
    // multiple times in quick succession (ResizeObserver fires multiple times during
    // layout changes), the viewport position captured by the FIRST call is the only
    // reliable one. Subsequent calls may read a stale/reset viewport (WebGL renderer
    // can asynchronously reset viewportY between calls). By locking the scroll state
    // on the first call and only clearing it after the final deferred restore, we
    // guarantee the user's scroll position survives the entire resize sequence.
    let resizeLocked = false;
    let resizeWasAtBottom = false;
    let resizeSavedViewport = 0;
    let resizeRafId1 = 0;
    let resizeRafId2 = 0;
    function doFit() {
      try {
        if (el.clientWidth === 0 || el.clientHeight === 0) return;
        const w = el.clientWidth;
        const targetSize = w < 300 ? Math.max(baseFontSize - 3, 10) : w < 450 ? Math.max(baseFontSize - 2, 11) : w < 600 ? Math.max(baseFontSize - 1, 12) : baseFontSize;
        if (targetSize !== currentFontSize) {
          currentFontSize = targetSize;
          term.options.fontSize = targetSize;
        }
        // Skip fit when proposed cols would be too narrow. Layout transitions
        // (panel drag, animation, browser-preview slide) can briefly yield
        // tiny container widths. Applying the fit would resize the PTY to
        // e.g. cols=10, causing TUI apps (Claude CLI) to re-render at that
        // width — those hard-wrapped lines get baked into the scrollback
        // and never reflow when the layout settles, leaving permanent
        // narrow text visible when scrolling up. ResizeObserver fires again
        // when the container grows, so skipping here is safe.
        const proposed = fitAddon.proposeDimensions();
        if (proposed && proposed.cols < MIN_READY_COLS) return;
        // Preserve scroll position across fit — layout changes (e.g. game pane
        // toggle, browser preview) resize the container, and fit() resets viewport.
        // Save BEFORE fit, restore AFTER fit + after a rAF to ensure xterm has
        // processed the resize internally.
        //
        // CRITICAL: Only capture viewport state on the FIRST doFit() in a resize
        // sequence. Subsequent calls may read a corrupted viewportY (WebGL renderer
        // resets it asynchronously after fit()). The locked state persists until
        // the double-rAF deferred restore completes.
        const buf = term.buffer.active;
        if (!resizeLocked) {
          let vY = buf.viewportY;
          let wasBot = buf.baseY - vY <= 3;
          // After DOM detachment (slot moved between Panel divs), viewportY
          // reads as 0 because the browser reset scrollTop while the element
          // was disconnected. Try two fallbacks:
          // 1) savedViewportYRef (updated by onScroll before detachment)
          // 2) data attributes on the viewport element (survive detachment)
          if (vY <= 1 && buf.baseY > 20) {
            if (savedViewportYRef.current !== null && savedViewportYRef.current > 1) {
              vY = Math.min(savedViewportYRef.current, buf.baseY);
              wasBot = wasAtBottomRef.current;
            } else {
              const vp = el.querySelector(".xterm-viewport") as HTMLElement | null;
              const domY = parseFloat(vp?.dataset.savedViewportY ?? "0");
              if (domY > 1) {
                vY = Math.min(domY, buf.baseY);
                wasBot = vp?.dataset.savedWasAtBottom === "1";
              }
            }
          }
          resizeWasAtBottom = wasBot;
          resizeSavedViewport = vY;
          resizeLocked = true;
        }
        // Cancel any pending deferred restores from a previous doFit() call —
        // they would use the same locked state, but the terminal dimensions have
        // changed again so we need a fresh deferred restore after THIS fit().
        cancelAnimationFrame(resizeRafId1);
        cancelAnimationFrame(resizeRafId2);
        fitAddon.fit();
        // Immediate restore
        if (resizeWasAtBottom) {
          term.scrollToBottom();
        } else {
          term.scrollToLine(Math.min(resizeSavedViewport, buf.baseY));
        }
        // Deferred restore — xterm may process the resize asynchronously
        // (especially with WebGL renderer), resetting scroll after our
        // immediate restore. Double-rAF ensures we restore after xterm settles.
        // Save the viewport position right after fit — if it changes before
        // the deferred restore, the user scrolled manually and we should not
        // override their position.
        const postFitViewport = term.buffer.active.viewportY;
        resizeRafId1 = requestAnimationFrame(() => {
          resizeRafId2 = requestAnimationFrame(() => {
            try {
              const buf2 = term.buffer.active;
              if (resizeWasAtBottom) {
                // ALWAYS re-scroll to bottom — active output between the
                // immediate restore and this rAF may have pushed baseY past
                // viewportY, breaking xterm's auto-follow. Re-engaging bottom
                // ensures the terminal keeps following new output.
                term.scrollToBottom();
              } else if (buf2.viewportY === postFitViewport) {
                // Only restore if viewport hasn't been manually scrolled since fit
                term.scrollToLine(Math.min(resizeSavedViewport, buf2.baseY));
              }
            } catch { /* disposed */ }
            // Unlock: the resize sequence is complete, next doFit() captures fresh state
            resizeLocked = false;
          });
        });
      } catch {
        // Container may be detached
      }
    }
    const observer = new ResizeObserver(() => {
      clearTimeout(fitTimer);
      // Always debounce. The previous code had an "immediate fit on dw>50"
      // branch for scroll-drift protection on big layout changes, but during a
      // fast window-resize drag that branch fired per-pane per-frame, doing
      // N × 60/sec WebGL buffer reallocations and freezing the system. The
      // unified debounce coalesces all in-flight resizes into one fit() after
      // the layout settles; a ~150ms visible drift on big jumps is the
      // accepted trade-off for eliminating the freeze.
      // Exception note: Gemini CLI clears and redraws on SIGWINCH causing a
      // "reload" flash — always debouncing means exactly one resize after
      // layout settles, which is what Gemini wants anyway.
      fitTimer = setTimeout(doFit, 150);
    });
    observer.observe(el);

    // "Jump to bottom" button — positioned below the scrollbar thumb when scrolled up
    function updateJumpBtn() {
      const btn = jumpBtnRef.current;
      if (!btn) return;
      const buf = term.buffer.active;
      if (buf.viewportY >= buf.baseY) {
        btn.style.display = "none";
      } else {
        const totalLines = buf.baseY + term.rows;
        const thumbBottom = (buf.viewportY + term.rows) / totalLines;
        const containerH = el.clientHeight;
        const y = Math.min(Math.round(thumbBottom * containerH) + 6, containerH - 28);
        btn.style.display = "flex";
        btn.style.top = `${y}px`;
      }
    }
    const scrollDisposable = term.onScroll(() => {
      updateJumpBtn();
      const buf = term.buffer.active;
      const currentY = buf.viewportY;

      // --- Universal scroll guard ---
      // Many operations (DOM detach, fitAddon.fit(), WebGL async resets) can
      // reset the xterm viewport toward the top without user intent.
      // Detection: viewportY suddenly drops far from saved position toward the
      // buffer start. The "jump ratio" (how far toward 0 vs. where we were)
      // catches both full resets (→0) and partial resets (→5, →10).
      // Gradual user scrolling updates savedViewportYRef each step, keeping
      // the ratio small. Intentional jumps set scrollGuardActiveRef.
      if (scrollGuardActiveRef.current) {
        // Guard restoration in progress — do NOT update saved position.
        // fit() / WebGL may fire intermediate resets during restoration;
        // tracking those would corrupt the good saved value.
        return;
      }
      const savedY = savedViewportYRef.current;
      // Trigger when viewport jumped more than 80% toward the top from a
      // significant position (savedY > 20 prevents false positives on short buffers).
      const jumpedToTop = savedY !== null && savedY > 20 && buf.baseY > 20 &&
        currentY < savedY * 0.2;
      if (jumpedToTop) {
        // Automated reset detected — restore last known good position
        scrollGuardActiveRef.current = true;
        const restoreY = Math.min(savedY, buf.baseY);
        const wasBottom = wasAtBottomRef.current;
        if (wasBottom) {
          term.scrollToBottom();
        } else {
          term.scrollToLine(restoreY);
        }
        // Double-rAF: WebGL / doFit() may async-reset again after our restore.
        // Check and re-restore, then sync refs to the final settled position.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            try {
              const buf2 = term.buffer.active;
              if (savedY > 20 && buf2.viewportY < savedY * 0.2 && buf2.baseY > 20) {
                if (wasBottom) {
                  term.scrollToBottom();
                } else {
                  term.scrollToLine(Math.min(restoreY, buf2.baseY));
                }
              }
              // Sync refs to the final settled position before clearing the guard
              savedViewportYRef.current = buf2.viewportY;
              wasAtBottomRef.current = buf2.baseY - buf2.viewportY <= 3;
            } catch { /* disposed */ }
            scrollGuardActiveRef.current = false;
          });
        });
        return; // Don't update savedViewportYRef — keep the good value
      }

      // Normal scroll — track position
      savedViewportYRef.current = currentY;
      wasAtBottomRef.current = buf.baseY - currentY <= 3;
      // Persist to DOM — these data attributes survive DOM detachment (which
      // silently resets scrollTop). Used by PaneGrid for slot restoration and
      // by doFit() as a fallback when savedViewportYRef might be stale.
      const vp = el.querySelector(".xterm-viewport") as HTMLElement | null;
      if (vp) {
        vp.dataset.savedScrollTop = String(vp.scrollTop);
        vp.dataset.savedViewportY = String(currentY);
        vp.dataset.savedWasAtBottom = buf.baseY - currentY <= 3 ? "1" : "0";
      }
    });
    let jumpDebounce: ReturnType<typeof setTimeout> | undefined;
    const renderDisposable = term.onRender(() => {
      clearTimeout(jumpDebounce);
      jumpDebounce = setTimeout(updateJumpBtn, 200);
    });

    // Ctrl+Scroll wheel — zoom font size (per terminal type)
    const MIN_FONT_SIZE = 8;
    const MAX_FONT_SIZE = 32;

    // Velocity-ramped scrollback wheel, mirroring the native pane's curve
    // (win32.rs WM_MOUSEWHEEL) so both renderers feel identical: notches
    // arriving <120ms apart compound the multiplier, a pause resets it, so
    // slow scrolling stays exactly LINES_PER_NOTCH and only a flick travels.
    const LINES_PER_NOTCH = 3;
    const ACCEL_WINDOW_MS = 120;
    // Mirrored in win32.rs (WM_MOUSEWHEEL) — change them together.
    const ACCEL_GROWTH = 1.75;
    const ACCEL_MAX = 34;
    // Gentler curve for a mouse-tracking TUI, where the wheel belongs to the
    // program and Claude runs a ramp of its own — see the long note in
    // win32.rs. Mirrored there; change together.
    const TUI_ACCEL_GROWTH = 1.4;
    const TUI_ACCEL_MAX = 12;
    let wheelStreak = 1;
    let lastWheelAt = 0;
    // Re-entrancy guard: the TUI ramp works by re-dispatching the wheel event
    // so xterm.js emits its own mouse report for each one. Without this, each
    // synthetic event would be re-accelerated and the first flick would never
    // terminate.
    let repeatingWheel = false;

    function handleWheel(e: WheelEvent) {
      if (!e.ctrlKey) {
        const term = terminalRef.current;
        if (!term || !useAppStore.getState().wheelAcceleration) return;
        if (repeatingWheel) return;
        if (e.shiftKey || e.deltaY === 0) return;

        // Mouse-tracking TUI: the wheel is the program's, so MADE cannot scroll
        // anything itself — it can only send MORE of what the user already did.
        // xterm.js owns the mouse-report encoding, so the multiplier is applied
        // by re-dispatching the same event rather than by hand-encoding SGR.
        if (term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none") {
          // NOT on an SSH pane. Here the multiplier's output is escape
          // sequences on the wire: one flick becomes up to 12 wheel reports
          // back-to-back. Locally the CLI's reader drains them one at a time,
          // but across a network round-trip they queue up and land in a single
          // read — and the Ink parser these CLIs use handles the first report,
          // loses sync, and spills the remainder into the composer as literal
          // text (`65;129;35M65;129;35M…`, tails like `18M` when the pile
          // breaks mid-report). One physical notch, one report.
          //
          // Only this branch is affected: on the normal buffer MADE scrolls its
          // own viewport and nothing reaches the PTY, so acceleration there is
          // free and stays on for every pane.
          if (serverIdRef.current) return;
          const now = e.timeStamp;
          const fast = lastWheelAt > 0 && now - lastWheelAt < ACCEL_WINDOW_MS;
          lastWheelAt = now;
          wheelStreak = fast ? Math.min(wheelStreak * TUI_ACCEL_GROWTH, TUI_ACCEL_MAX) : 1;
          const extra = Math.round(wheelStreak) - 1;
          if (extra <= 0) return; // let the original event through untouched
          // MUST target xterm's own element, not our container. xterm.js binds
          // its mouse handling to `term.element`, a CHILD of `el` — and a DOM
          // event dispatched on an ancestor never reaches a descendant's
          // listener, so dispatching on `el` would have been a silent no-op.
          const target = term.element ?? el;
          repeatingWheel = true;
          try {
            for (let i = 0; i < extra; i++) {
              target.dispatchEvent(
                new WheelEvent("wheel", {
                  deltaY: e.deltaY,
                  deltaX: e.deltaX,
                  deltaMode: e.deltaMode,
                  clientX: e.clientX,
                  clientY: e.clientY,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            }
          } finally {
            repeatingWheel = false;
          }
          return; // the original event already reached xterm.js as notch #1
        }

        const now = e.timeStamp;
        const fast = lastWheelAt > 0 && now - lastWheelAt < ACCEL_WINDOW_MS;
        lastWheelAt = now;
        wheelStreak = fast ? Math.min(wheelStreak * ACCEL_GROWTH, ACCEL_MAX) : 1;

        // deltaMode 1 = lines, 0 = pixels (the common case).
        const notches = e.deltaMode === 1 ? e.deltaY : e.deltaY / 100;
        const lines = Math.round(notches * LINES_PER_NOTCH * wheelStreak);
        if (lines === 0) return;
        e.preventDefault();
        term.scrollLines(lines);
        return;
      }
      e.preventDefault(); // prevent browser zoom
      const store = useAppStore.getState();
      const currentSize = store.cliFontSizes[terminalTypeRef.current] ?? DEFAULT_CLI_FONT_SIZE;
      const delta = e.deltaY < 0 ? 1 : -1;
      const newSize = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, currentSize + delta));
      if (newSize !== currentSize) {
        store.setCliFontSize(terminalTypeRef.current, newSize);
        showZoomIndicator(newSize);
      }
    }
    el.addEventListener("wheel", handleWheel, { passive: false });

    // --- DOM-level scroll guard (second layer) ---
    // xterm's public onScroll API may not fire for all viewport changes (e.g.,
    // during fit() buffer reflow in production builds). As a safety net, we also
    // watch the raw DOM scroll event on the .xterm-viewport element, which fires
    // for EVERY scrollTop change without exception.
    const viewportEl = el.querySelector(".xterm-viewport") as HTMLElement | null;
    let domGuardTimer = 0;
    function onViewportScroll() {
      if (scrollGuardActiveRef.current) return;
      const buf = term.buffer.active;
      const currentY = buf.viewportY;
      const savedY = savedViewportYRef.current;
      // Same ratio-based detection as the xterm onScroll guard
      const jumpedToTop = savedY !== null && savedY > 20 && buf.baseY > 20 &&
        currentY < savedY * 0.2;
      if (jumpedToTop) {
        scrollGuardActiveRef.current = true;
        const restoreY = Math.min(savedY, buf.baseY);
        const wasBottom = wasAtBottomRef.current;
        if (wasBottom) {
          term.scrollToBottom();
        } else {
          term.scrollToLine(restoreY);
        }
        // Clear guard after settling — use setTimeout (more reliable than
        // rAF in production builds where rAF timing can differ).
        clearTimeout(domGuardTimer);
        domGuardTimer = window.setTimeout(() => {
          try {
            const buf2 = term.buffer.active;
            // One more check — if still near top, restore again
            if (savedY > 20 && buf2.viewportY < savedY * 0.2 && buf2.baseY > 20) {
              if (wasBottom) term.scrollToBottom();
              else term.scrollToLine(Math.min(restoreY, buf2.baseY));
            }
            savedViewportYRef.current = buf2.viewportY;
            wasAtBottomRef.current = buf2.baseY - buf2.viewportY <= 3;
          } catch { /* disposed */ }
          scrollGuardActiveRef.current = false;
        }, 150);
      } else {
        // Normal scroll — track position (catches events xterm onScroll missed)
        savedViewportYRef.current = currentY;
        wasAtBottomRef.current = buf.baseY - currentY <= 3;
        // Persist to DOM for PaneGrid slot restoration + doFit() fallback
        if (viewportEl) {
          viewportEl.dataset.savedScrollTop = String(viewportEl.scrollTop);
          viewportEl.dataset.savedViewportY = String(currentY);
          viewportEl.dataset.savedWasAtBottom = buf.baseY - currentY <= 3 ? "1" : "0";
        }
      }
    }
    viewportEl?.addEventListener("scroll", onViewportScroll, { passive: true });

    cleanupRef.current = () => {
      viewportEl?.removeEventListener("scroll", onViewportScroll);
      clearTimeout(domGuardTimer);
      el.removeEventListener("wheel", handleWheel);
      disposed = true;
      clearInlineHint();
      clearTimeout(webglTimer);
      clearTimeout(jumpDebounce);
      cancelAnimationFrame(settleRaf1);
      cancelAnimationFrame(settleRaf2);
      clearTimeout(settleTimer);
      clearTimeout(retryTimer);
      clearTimeout(fitTimer);
      cancelAnimationFrame(resizeRafId1);
      cancelAnimationFrame(resizeRafId2);
      // Flush any pending write batch synchronously before disposing
      if (batchRafRef.current) {
        cancelAnimationFrame(batchRafRef.current);
        batchRafRef.current = 0;
        flushPtyBatch();
      }
      observer.disconnect();
      fileLinkDisposable.dispose();
      linkUnderlineDispose();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      scrollDisposable.dispose();
      renderDisposable.dispose();
      blockParserRef.current?.dispose();
      blockParserRef.current = null;
      for (const d of notifOscDisposables) d.dispose();
      searchAddonRef.current = null;
      setSearchAddon(null);
      clearTerminalActivity(terminalId);
      clearImageMasks(terminalId);
      // Drop the probe before disposing — it closes over `term`, and a menu
      // built after dispose would otherwise reach into a dead instance.
      clearPaneState(terminalId);
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
    } // end initTerminal

    return () => {
      cancelled = true;
      cleanupRef.current?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  // Register PTY write callback for external access (AI explain, snippets).
  // onPtyReady is NOT fired here — registration happens at mount, long before
  // the PTY exists; it fires from usePty's onSpawned instead (see above).
  useEffect(() => {
    registerPtyWrite(terminalId, write);
    return () => unregisterPtyWrite(terminalId);
  }, [terminalId, write]);

  // Register xterm focus callback so external actions (e.g. clipboard paste path
  // from ImagePreviewModal) can return focus to this pane.
  useEffect(() => {
    registerTerminalFocus(terminalId, () => {
      // Fullscreen modals own the keyboard — e.g. the screenshot viewer's
      // context-menu attach inserts without closing the viewer, and focusing
      // the xterm textarea here would make the viewer drop every key.
      if (useAppStore.getState().openFullscreenModals.size > 0) return;
      terminalRef.current?.focus();
    });
    return () => unregisterTerminalFocus(terminalId);
  }, [terminalId]);

  // Feed completed command blocks into history store
  useEffect(() => {
    const addHistoryEntry = useAppStore.getState().addHistoryEntry;
    const tabs = useAppStore.getState().tabs;
    const tab = tabs.find((t) =>
      t.layout?.type === "terminal" ? t.layout.terminalId === terminalId : false
    );
    const tabName = tab?.name ?? "Shell";

    for (const block of commandBlocks) {
      if (block.exitCode !== null && !recordedBlocksRef.current.has(block.id)) {
        recordedBlocksRef.current.add(block.id);
        addHistoryEntry({
          command: block.command,
          exitCode: block.exitCode,
          timestamp: block.timestamp,
          endTimestamp: block.endTimestamp,
          workingDir,
          terminalId,
          tabName,
        });
      }
    }
  }, [commandBlocks, terminalId, workingDir]);

  // Clear terminal when CLI type changes (PTY restarts via usePty)
  const prevTypeRef = useRef(terminalType);
  useEffect(() => {
    if (prevTypeRef.current !== terminalType) {
      prevTypeRef.current = terminalType;
      if (terminalRef.current) {
        terminalRef.current.clear();
        terminalRef.current.reset();
      }
      setExited(false);
      setPaneExited(terminalId, false);
      setContextInfo(null);
      setCommandBlocks([]);
      sessionRetryCancelRef.current?.();
      sessionLookupDone.current = false;
    }
  }, [terminalType]);


  // Register this resumable pane's spawn ordering + locked state so older panes
  // don't steal a newly-added pane's session (see newerResumablePaneStillResolving).
  useEffect(() => {
    if (supportsSessionResume(terminalType)) {
      if (!paneSpawnMs.has(terminalId)) paneSpawnMs.set(terminalId, Date.now());
      paneWorkingDir.set(terminalId, workingDir.replace(/\\/g, "/"));
    } else {
      paneSpawnMs.delete(terminalId);
      paneWorkingDir.delete(terminalId);
    }
  }, [terminalId, terminalType, workingDir]);
  useEffect(() => {
    if (sessionResumeId) panesWithLockedSession.add(terminalId);
    else panesWithLockedSession.delete(terminalId);
  }, [sessionResumeId, terminalId]);
  useEffect(() => () => {
    paneSpawnMs.delete(terminalId);
    panesWithLockedSession.delete(terminalId);
    paneWorkingDir.delete(terminalId);
  }, [terminalId]);

  // Composer settings — declared early because isActive effect references them.
  const composerAlwaysVisible = useAppStore((s) => s.promptComposerEnabled && s.promptComposerAlwaysVisible);
  const composerGlobalEnabled = useAppStore((s) => s.promptComposerEnabled);
  const composerDismissedRef = useRef(false);

  // Close any open composer immediately when the global "Enable MadeComposer"
  // setting is turned off (otherwise stale composers linger until per-pane Ctrl+I).
  useEffect(() => {
    if (!composerGlobalEnabled && composerOpen) {
      setComposerOpen(false);
    }
  }, [composerGlobalEnabled, composerOpen]);

  // Focus the active pane — also removes the DOM focus blocker if it was
  // installed by the "open in background" feature, and opens the deferred
  // composer (was skipped to prevent focus steal on background open).
  //
  // `isTabActive` is load-bearing in BOTH directions:
  //   - as a dep, because a tab switch does not change `isActive` (it is
  //     per-Workspace and every tab stays mounted), so without it this effect
  //     never re-ran on the one transition that most needs it. Hiding the tab
  //     had blurred the textarea, and nothing focused it again — the pane came
  //     back looking active but swallowing every keystroke until clicked.
  //   - as a guard, because a background tab's active pane calling .focus()
  //     yanks DOM focus out of the tab the user is actually looking at. That
  //     could already happen here whenever a composer flag changed.
  // Composer opening stays on `isActive` alone: it is not focus, and deferring
  // it until the tab is viewed would regress the background-open flow.
  useEffect(() => {
    if (isActive) {
      // Never claim while a fullscreen modal (screenshot viewer, palette,
      // search) is open — term.focus() lands on xterm's helper TEXTAREA,
      // which the modal's keydown handlers treat as "user is typing" and
      // drop every key.
      if (isTabActive && useAppStore.getState().openFullscreenModals.size === 0) {
        focusRestorerRef.current?.();
        terminalRef.current?.focus();
      }
      // Open composer now that the pane is active (deferred from background open)
      if (composerSupported && composerAlwaysVisible && !composerDismissedRef.current && !composerOpen) {
        setComposerOpen(true);
      }
    }
  }, [isActive, isTabActive, composerAlwaysVisible, composerOpen, composerSupported]);

  // Hollow the cursor while a NON-terminal pane (browser/editor/kanban/…) is
  // the engaged one. Panes like kanban/file viewer never steal DOM focus, so
  // xterm's own textarea-blur heuristic misses them — blur explicitly and let
  // xterm's cursorInactiveStyle ("outline") do the rest. No auto-refocus:
  // clicking back into the pane focuses the textarea naturally.
  useEffect(() => {
    if (nonTerminalPaneActive) terminalRef.current?.blur();
  }, [nonTerminalPaneActive]);

  // Force repaint when container becomes visible (tab switch).
  // display:none prevents xterm rendering and resets viewport scrollTop.
  // IntersectionObserver detects when the container becomes visible again.
  // Scroll restoration uses savedViewportYRef (continuously tracked by onScroll).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry || !terminalRef.current) return;
        if (entry.isIntersecting) {
          recordTerminalResize(terminalId);
          // No explicit refresh: Chromium preserves the WebGL canvas across
          // display:none → block, so a manual refresh just causes a visible
          // flash on every pane in the newly-shown tab simultaneously.
          // Restore scroll position from onScroll-tracked ref.
          const savedY = savedViewportYRef.current;
          if (savedY !== null) {
            const term = terminalRef.current;
            const wasBottom = wasAtBottomRef.current;
            scrollGuardActiveRef.current = true;
            const restore = () => {
              try {
                if (wasBottom) {
                  term.scrollToBottom();
                } else {
                  const buf = term.buffer.active;
                  term.scrollToLine(Math.min(savedY, buf.baseY));
                }
              } catch { /* disposed */ }
            };
            restore();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                restore();
                try {
                  const buf = term.buffer.active;
                  savedViewportYRef.current = buf.viewportY;
                  wasAtBottomRef.current = buf.baseY - buf.viewportY <= 3;
                } catch { /* disposed */ }
                scrollGuardActiveRef.current = false;
              });
            });
          }
        }
      },
      { threshold: 0.01 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [terminalId]);

  // Intentionally no document.visibilitychange handler: every TerminalPane
  // installs the same listener, so any minimize/restore/alt-tab/screen-dim
  // event fired refresh() + fit() on every pane in the same frame, which the
  // user perceives as a synchronized flicker across all terminals.
  // Chromium normally preserves the WebGL canvas across hidden→visible, and
  // ResizeObserver still fires if the window size actually changed. If true
  // WebGL context loss ever shows up in the wild, handle it via the
  // 'webglcontextlost' event on the specific canvas instead.

  // Auto-open composer when "always visible" is enabled.
  useEffect(() => {
    // Open composer for all panes (including background). The suppressAutoFocus
    // prop on PromptComposer already prevents focus-stealing for background panes.
    if (composerSupported && composerAlwaysVisible && !composerDismissedRef.current) {
      setComposerOpen(true);
    }
  }, [composerAlwaysVisible, composerSupported]);

  // Theme hot-swap
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = effectiveTerminalTheme;
    }
  }, [effectiveTerminalTheme]);

  // Live update when the user changes any metric-bearing appearance setting:
  // CLI font size, the face, or the line-height scale. All three change the
  // cell box, so the pane is refit and its scroll position restored — the
  // reason these share one effect rather than getting one each.
  //
  // The three that do NOT touch metrics (contrast floor, bold-bright,
  // scrollback depth) ride along because xterm applies them on the next
  // repaint anyway; scrollback is the one xterm can resize live where the
  // native renderer cannot (there it is create-only).
  useEffect(() => {
    const term = terminalRef.current;
    const fit = fitAddonRef.current;
    if (term) {
      term.options.fontSize = cliFontSize;
      term.options.fontFamily = fontStack;
      term.options.lineHeight = XTERM_BASE_LINE_HEIGHT * terminalLineHeight;
      term.options.minimumContrastRatio = minContrast;
      term.options.drawBoldTextInBrightColors = boldUsesBright;
      // Re-tiered here too, or the first run of this effect would wipe the
      // ladder the create call just applied. paneCountRef, NOT the `paneCount`
      // prop as a dep: the tier has always been decided when a pane is built,
      // and re-deciding it on every open/close would truncate a live pane's
      // scrollback out from under the user each time a neighbour appears.
      term.options.scrollback = tieredScrollback(scrollbackLines, paneCountRef.current);
      if (fit) {
        const buf = term.buffer.active;
        const wasAtBottom = buf.baseY - buf.viewportY <= 3;
        const savedViewport = buf.viewportY;
        // Skip fit if proposed cols would be too narrow — same guard as
        // doFit() / visibilitychange to prevent baking narrow output.
        const proposed = fit.proposeDimensions();
        if (proposed && proposed.cols < 20) return;
        fit.fit();
        if (wasAtBottom) {
          term.scrollToBottom();
        } else {
          term.scrollToLine(Math.min(savedViewport, buf.baseY));
        }
      }
    }
  }, [
    cliFontSize,
    fontStack,
    terminalLineHeight,
    minContrast,
    boldUsesBright,
    scrollbackLines,
  ]);

  const handleToggleCollapse = useCallback((blockId: string) => {
    blockParserRef.current?.toggleCollapse(blockId);
  }, []);

  // Clipboard image paste detection — the confirmation UI is the global
  // image-paste toast (ImageInsertUndoToast), not a per-pane card.
  useClipboardImagePaste({
    containerRef,
    terminalRef,
    terminalType,
    terminalId,
    write,
    exited,
    onFocus,
  });

  const handleComposerSubmit = useCallback((text: string) => {
    setXtermSubmitNonce((n) => n + 1);
    const isCli = terminalType === "codex" || terminalType === "gemini" || terminalType === "claude";

    // Record prompt with buffer line + timestamp for prompt history dropdown
    if (isCli && terminalRef.current) {
      const buf = terminalRef.current.buffer.active;
      promptTimestampsRef.current.push({
        text,
        line: buf.baseY + buf.cursorY,
        timestamp: Date.now(),
      });
    }

    if (isCli) {
      // Always use bracketed paste for CLI terminals so the TUI ingests the
      // entire input atomically.  Without it, long text (e.g. file paths for
      // image attachments) may not be fully processed before Enter arrives,
      // causing incomplete submissions.
      //
      // Claude Code parses bracketed paste asynchronously — long text needs a
      // proportionally longer delay before Enter, otherwise Enter arrives while
      // the REPL is still ingesting and the text shows as "[Text #N]" instead
      // of being submitted.  Scale: 150ms base + 1ms per char over 200 chars,
      // capped at 2s.
      const content = text + (terminalType === "gemini" ? " " : "");
      const baseDelay = terminalType === "claude" ? 150 : 80;
      const extraDelay = terminalType === "claude" ? Math.min(Math.max(0, content.length - 200), 1850) : 0;
      const pasteDelay = baseDelay + extraDelay;
      write("\x1b[200~" + content + "\x1b[201~");
      setTimeout(() => write("\r"), pasteDelay);
    } else {
      // Shell terminals: write directly (no bracketed paste needed)
      write(text + "\r");
    }
    // Don't steal focus from textarea when always-visible — the composer handles its own focus
    const alwaysOn = useAppStore.getState().promptComposerEnabled && useAppStore.getState().promptComposerAlwaysVisible;
    if (!alwaysOn) {
      terminalRef.current?.focus();
    }
  }, [write, terminalType]);

  const handleComposerClose = useCallback(() => {
    composerDismissedRef.current = true;
    setComposerOpen(false);
    terminalRef.current?.focus();
  }, []);

  const handleRestart = useCallback(() => {
    if (terminalRef.current) {
      terminalRef.current.clear();
      terminalRef.current.reset();
    }
    // Capture current YOLO state at restart time — updates badge + forceYolo for spawn
    setLaunchedWithYolo(!!useAppStore.getState().cliYolo[terminalType]);
    sshWatchRef.current?.reset();
    setSshOffline(null);
    sshFalseAlarmRef.current = false;
    sshFirstDataLoggedRef.current = false;
    if (sshVerdictTimerRef.current) {
      clearTimeout(sshVerdictTimerRef.current);
      sshVerdictTimerRef.current = null;
    }
    setExited(false);
    setPaneExited(terminalId, false);
    setContextInfo(null);
    setCommandBlocks([]);
    promptTimestampsRef.current = [];
    // Hide composer and search bar until PTY produces output again
    awaitingRestartDataRef.current = true;
    setComposerOpen(false);
    setSearchOpen(false);
    // Only re-enable session lookup if we don't already have a session ID.
    // If we DO have one, keep it — restart should use the SAME session, not find a new one.
    if (!sessionResumeIdPropRef.current) {
      sessionRetryCancelRef.current?.();
      sessionLookupDone.current = false;
    }
    setRestartKey((k) => k + 1);
  }, [terminalType]);
  restartRef.current = handleRestart;

  const onSwitchSessionRef = useRef(onSwitchSession);
  onSwitchSessionRef.current = onSwitchSession;

  const handleSwitchSession = useCallback((newSessionId: string | undefined) => {
    // User explicitly switched — mark as trusted
    setSessionTrusted(!!newSessionId);
    // Release old session claim
    if (sessionResumeIdPropRef.current) {
      claimedSessionIds.delete(sessionResumeIdPropRef.current);
    }
    if (newSessionId) {
      claimedSessionIds.add(newSessionId);
      sessionRetryCancelRef.current?.();
      sessionLookupDone.current = true;
    } else {
      // New session — allow auto-detection to pick up the fresh session
      sessionRetryCancelRef.current?.();
      sessionLookupDone.current = false;
    }
    // Clear terminal
    if (terminalRef.current) {
      terminalRef.current.clear();
      terminalRef.current.reset();
    }
    setLaunchedWithYolo(!!useAppStore.getState().cliYolo[terminalType]);
    sshWatchRef.current?.reset();
    setSshOffline(null);
    resumeHealTriedRef.current = false;
    sshFalseAlarmRef.current = false;
    sshFirstDataLoggedRef.current = false;
    if (sshVerdictTimerRef.current) {
      clearTimeout(sshVerdictTimerRef.current);
      sshVerdictTimerRef.current = null;
    }
    setExited(false);
    setPaneExited(terminalId, false);
    setContextInfo(null);
    setCommandBlocks([]);
    promptTimestampsRef.current = [];
    awaitingRestartDataRef.current = true;
    setComposerOpen(false);
    setSearchOpen(false);
    // Update layout tree (prop will update on re-render)
    onSwitchSessionRef.current?.(newSessionId);
    // Eagerly update ref so the PTY spawn reads the correct session ID
    // before React delivers the prop update.
    sessionResumeIdPropRef.current = newSessionId;
    // Trigger PTY re-spawn
    setRestartKey((k) => k + 1);
  }, [terminalType]);

  // Prompt history dropdown: scan buffer for prompt-like lines and merge with
  // PromptComposer timestamps for clean text + relative time display.
  const getPromptEntries = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return [];
    const buf = term.buffer.active;
    const maxLine = buf.baseY + term.rows;
    const entries: { line: number; text: string; timestamp?: number; fromComposer: boolean }[] = [];

    for (let i = 0; i < maxLine; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const raw = line.translateToString(false);
      // Same predicate as the jump handlers and as the native pane.
      if (!isCliPromptLine(raw, terminalTypeRef.current)) continue;

      // Try to match with a PromptComposer entry (±3 line tolerance)
      const match = promptTimestampsRef.current.find(
        (p) => Math.abs(p.line - i) <= 3
      );
      entries.push({
        line: i,
        text: match?.text ?? promptLineText(raw),
        timestamp: match?.timestamp,
        fromComposer: !!match,
      });
    }
    return entries;
  }, []);

  // Scroll terminal to a specific buffer line (used by prompt history dropdown)
  const handleScrollToPromptLine = useCallback((line: number) => {
    const term = terminalRef.current;
    if (!term) return;
    scrollGuardActiveRef.current = true;
    term.scrollToLine(line);
    requestAnimationFrame(() => {
      try {
        const buf = term.buffer.active;
        savedViewportYRef.current = buf.viewportY;
        wasAtBottomRef.current = buf.baseY - buf.viewportY <= 3;
      } catch { /* disposed */ }
      scrollGuardActiveRef.current = false;
    });
  }, []);

  const handleSearchClose = useCallback(() => {
    searchAddonRef.current?.clearDecorations();
    setSearchOpen(false);
    if (isActive) terminalRef.current?.focus();
  }, [isActive]);

  // Register this pane's "open search" callback so the central Ctrl+F handler
  // in App.tsx can reach us regardless of xterm focus state.
  useEffect(() => {
    registerPaneSearch(terminalId, () => {
      setSearchOpen(true);
      setSearchFocusBump((n) => n + 1);
    });
    return () => unregisterPaneSearch(terminalId);
  }, [terminalId]);

  // Imperative actions the context menu calls. Registered rather than driven by
  // events so an item can never be wired to a listener that doesn't exist.
  useEffect(() => {
    registerTerminalActions(terminalId, {
      scrollToTop: () => terminalRef.current?.scrollToTop(),
      scrollToBottom: () => terminalRef.current?.scrollToBottom(),
      restart: handleRestart,
    });
    return () => unregisterTerminalActions(terminalId);
  }, [terminalId, handleRestart]);

  // Right-click ownership, matching the native renderer's rule exactly
  // (see the WM_RBUTTONDOWN/UP arms in src-tauri/.../window/win32.rs):
  // plain right-click belongs to MADE's context menu, SHIFT+right-click is
  // forwarded to the TUI as a raw button-2 report.
  //
  // xterm.js and the native pane were asymmetric here. The native pane returns
  // early from its wnd_proc, so it is strictly either/or; xterm.js reports on
  // `mousedown` while Chromium raises `contextmenu` independently on button-up,
  // so a right-click in a mouse-tracking TUI produced BOTH a button-2 report
  // and MADE's menu. Two capture-phase listeners on the pane root reconcile it:
  // capture runs ancestor-first, so stopping propagation here prevents xterm's
  // own listener (on a descendant) from ever seeing the event.
  const paneRootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = paneRootRef.current;
    if (!root) return;

    const tracking = () => terminalRef.current?.modes.mouseTrackingMode !== "none";

    // Plain right-press: swallow before xterm can emit a mouse report.
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 2 || e.shiftKey) return;
      if (!tracking()) return;
      e.stopPropagation();
    };

    // Shift+right-click: the report went to the TUI, so MADE must NOT also
    // open a menu on top of it.
    const onContextMenu = (e: MouseEvent) => {
      if (!e.shiftKey) return;
      if (!tracking()) return;
      e.preventDefault();
      e.stopPropagation();
    };

    root.addEventListener("mousedown", onMouseDown, true);
    root.addEventListener("contextmenu", onContextMenu, true);
    return () => {
      root.removeEventListener("mousedown", onMouseDown, true);
      root.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, []);

  const handleClose = useCallback(() => {
    kill();
    onClose();
  }, [kill, onClose]);

  return (
    <div
      ref={paneRootRef}
      className={`terminal-pane flex flex-col h-full w-full ${isActive ? "pane-active" : ""}`}
      style={{ backgroundColor: containerBg }}
      data-terminal-id={terminalId}
      data-terminal-renderer="xterm"
      onClick={(e) => {
        onFocus();
        // Caret parity for EVERY pane type (PowerShell included): a click
        // anywhere in the pane — header, padding, not just xterm's own
        // viewport — lands the caret in the terminal, even when the pane is
        // already active but keyboard focus drifted elsewhere (browser pane,
        // settings). The isActive focus effect only fires on TRANSITIONS, so
        // the already-active case needs this. Never steal from an editable
        // the user actually clicked (composer, rename input).
        const t = e.target as HTMLElement | null;
        if (!t?.closest('input, textarea, select, [contenteditable="true"]')) {
          terminalRef.current?.focus();
        }
      }}
    >
      {!hideChrome && (
        <TerminalHeader
          terminalId={terminalId}
          terminalType={terminalType}
          isActive={isActive}
          onChangeType={onChangeType}
          onClose={handleClose}
          onRestart={handleRestart}
          onSwapPane={onSwapPane}
          serverName={serverName}
          serverId={serverId}
          isYolo={launchedWithYolo}
          contextInfo={contextInfo}
          workingDir={workingDir}
          backend={backend}
          sessionResumeId={sessionResumeId}
          sessionTrusted={sessionTrusted}
          onSwitchSession={handleSwitchSession}
          getPromptEntries={getPromptEntries}
          onScrollToPromptLine={handleScrollToPromptLine}
          onRefreshContext={refreshContext}
          collapsible={collapsible}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
        />
      )}
      {/* data-terminal-surface: the part of the pane below the header — what an
          approval card anchors to, the same rect a native pane's anchor div is. */}
      <div
        className="flex-1 min-h-0 relative"
        data-terminal-surface
        style={{ backgroundColor: containerBg }}
      >
        <div
          ref={containerRef}
          className="h-full w-full"
          style={preflight.gate === "ok" && !sshOffline ? undefined : { visibility: "hidden" }}
        />
        {/* The CLI is not on this backend. The terminal stays mounted but
            hidden — xterm needs a laid-out container to size itself, and it
            has no PTY to show anyway until the gate opens. */}
        {preflight.gate === "missing" && isAiCli(terminalType) && (
          <CliMissingCard
            cli={terminalType}
            backend={preflight.backend}
            server={preflight.server}
            onRecheck={preflight.recheck}
            onStartAnyway={preflight.allow}
            onInstalled={preflight.allow}
          />
        )}
        {/* The server did not answer the reachability probe — "isn't
            installed" would be a lie, and the install could not run anyway. */}
        {preflight.gate === "offline" && isAiCli(terminalType) && (
          <RemoteOfflineCard
            variant="preflight"
            server={preflight.server}
            cli={terminalType}
            onRetry={preflight.recheck}
            onStartAnyway={preflight.allow}
          />
        )}
        {/* ssh exited before ever connecting — any remote pane type. */}
        {sshOffline && (
          <RemoteOfflineCard
            variant="spawn"
            server={preflight.server}
            detail={sshOffline}
            onRetry={handleRestart}
          />
        )}
        {useShellIntegration && (
          <CommandBlockOverlay
            terminal={terminalRef.current}
            blocks={commandBlocks}
            onToggleCollapse={handleToggleCollapse}
            onExplainError={onExplainError}
          />
        )}
        {searchOpen && searchAddonRef.current && (
          <PaneSearchBar
            {...xtermSearch}
            onClose={handleSearchClose}
            isActive={isActive}
            focusBump={searchFocusBump}
          />
        )}
        {composerOpen && !hideChrome && (
          <PromptComposer
            onSubmit={handleComposerSubmit}
            onClose={handleComposerClose}
            write={write}
            alwaysVisible={composerAlwaysVisible}
            terminalBg={theme.terminal.background ?? "#0d1117"}
            terminalFg={theme.terminal.foreground ?? "#e6edf3"}
            terminalCursor={theme.terminal.cursor ?? "#58a6ff"}
            fontSize={cliFontSize}
            containerRef={containerRef}
            terminal={terminalRef.current}
            terminalId={terminalId}
            terminalType={terminalType}
            workingDir={workingDir}
            scrollToPrompt={() => scrollToPromptRef.current()}
            scrollToNextPrompt={() => scrollToNextPromptRef.current()}
            isActive={isActive}
            didStealRef={composerDidStealRef}
            suppressAutoFocus={!!focusSuppressedRef.current}
          />
        )}
        {/* Zoom indicator — shows briefly when Ctrl+Scroll or Ctrl+0 changes font size */}
        {zoomIndicator !== null && (
          <div
            style={{
              position: "absolute",
              top: 8,
              left: "50%",
              transform: "translateX(-50%)",
              padding: "4px 12px",
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
              backgroundColor: "var(--ezy-surface-raised)",
              border: "1px solid var(--ezy-border)",
              color: "var(--ezy-fg)",
              fontSize: "calc(var(--ezy-font-scale, 1) * 12px)",
              fontFamily: "system-ui, sans-serif",
              pointerEvents: "none",
              zIndex: 20,
              opacity: 0.9,
              whiteSpace: "nowrap",
            }}
          >
            {Math.round((zoomIndicator / DEFAULT_CLI_FONT_SIZE) * 100)}%
          </div>
        )}
        {/* Fullscreen-TUI scrollbar. Renders only while the pane is in the
            alternate screen AND the program is mouse-tracking — i.e. Claude's
            fullscreen view, where xterm's own scrollbar has nothing to show
            because the alt buffer has no scrollback. */}
        <XtermTuiScrollbar
          terminal={terminalRef.current}
          terminalType={terminalType}
          write={write}
          sessionId={sessionResumeId}
          workingDir={workingDir}
          backend={backend}
          remote={!!serverId}
          submitNonce={xtermSubmitNonce}
        />
        {/* Jump-to-bottom button — appears below scrollbar thumb when scrolled up */}
        <div
          ref={jumpBtnRef}
          style={{
            display: "none",
            position: "absolute",
            right: 12,
            width: 22,
            height: 22,
            borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
            backgroundColor: "var(--ezy-surface-raised)",
            border: "1px solid var(--ezy-border)",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            zIndex: 10,
            opacity: 0.85,
            transition: "opacity 120ms ease",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
          onMouseLeave={(e) => { e.currentTarget.style.opacity = "0.85"; }}
          onClick={() => terminalRef.current?.scrollToBottom()}
          data-tooltip="Jump to bottom"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="var(--ezy-text-muted)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="2,3 6,7 10,3" />
            <line x1="3" y1="9.5" x2="9" y2="9.5" />
          </svg>
        </div>
      </div>
    </div>
  );
}
