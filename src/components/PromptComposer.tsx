import { isHistoryCommand } from "../lib/session-history";
import { readSessionsIndex } from "../lib/sessions-index";
import { readSessionContext } from "../lib/context-parser";
import { truncateSessionTitle } from "../lib/session-title";
import { toWslPath } from "../lib/terminal-config";
import { getCachedDistro } from "../lib/wsl-cache";
import { chatCommand, cleanName, commandChoices, commandError, renameConfirmed, type ChatCommand } from "../lib/composer-commands";
import ComposerCommandPanel from "./ComposerCommandPanel";
import { loginPrompt } from "../lib/cli-login";
import { isAiCli } from "../lib/cli-catalog";
import { requestCliInstall } from "../lib/cli-install-modal";
import { useRef, useEffect, useState, useSyncExternalStore } from "react";
import { watchWork, workPending } from "../lib/work-registry";
import { useReferences } from "./ComposerReferences";
import { insertReference, moveMarks, type RefMark } from "../lib/composer-references";
import { invoke } from "@tauri-apps/api/core";
import type { Terminal } from "@xterm/xterm";
import { promptify } from "../lib/promptify";
import { useAppStore } from "../store";
import { useOverlayMenu } from "../lib/useOverlayMenu";
import { useClipboardImageStore, type ClipboardImage } from "../store/clipboardImageStore";
import { useBrowserConsoleStore } from "../store/browserConsoleStore";
import { getImageLabel, resolveImagePath } from "../lib/clipboard-insert";
import { registerImageMask } from "../lib/image-mask";
import { attachAtCaret, labeledDraft, markerRanges, removeMarker, replaceMarkers,
  restoreMarkers, snapSelection, visibleFiles } from "../lib/composer-attachments";
import ComposerImagePills from "./ComposerImagePills";
import { SLASH_COMMANDS, SLASH_ARG_HINTS, loadUserSkills, type SlashCommand } from "../lib/slash-commands";
import { resolveTerminalFontFamily, terminalFontStack } from "../lib/terminal-fonts";
import { useKnowledgeStore } from "../store/knowledgeStore";
import { canonicalProjectKey } from "../lib/knowledge/keys";
import { getCachedNoteIndex, warmNoteIndex } from "../lib/knowledge/note-index-cache";
import * as knowledgeApi from "../lib/knowledge/api";
import {
  CORE_REFS,
  extractRefs,
  findAtToken,
  isRefQueryPlausible,
  takeFreshRefPreview,
} from "../lib/knowledge/refs";
import KnowledgeRefStrip from "./knowledge/KnowledgeRefStrip";
import { HiMiniArrowLongRight, HiMiniArrowLongLeft } from "react-icons/hi2";
import { FaWandMagicSparkles, FaCopy, FaDeleteLeft } from "react-icons/fa6";
import { useUndoClearStore } from "../store/undoClearStore";
import { BiSolidSend } from "react-icons/bi";
import { AiFillCode } from "react-icons/ai";
import { FaAngleRight, FaExpand, FaBug } from "react-icons/fa";
import { open } from "@tauri-apps/plugin-dialog";
import { LuHistory, LuImages, LuArrowUp, LuEllipsis, LuLoaderCircle, LuMic, LuPlus, LuWandSparkles } from "react-icons/lu";
import ComposerMeter from "./ComposerMeter";
import { codexFooter } from "../lib/cli-statusline";
import { contextLine, contextPercentage, usageLines, type AccountUsage } from "../lib/composer-usage";
import { isImagePath, readImageDataUri } from "../lib/screenshots";
import { nativeTermFocusKeyboard, nativeTermScrollToBottom } from "../lib/native-term-bridge";
import { useComposerFocus, useComposerScreen } from "../hooks/useComposerScreen";
import { inspectDialog } from "../lib/composer-dialog";
import type { ChatImage } from "../lib/composer-turns";
import { displayMessage, recalledImages, rememberImages } from "../lib/composer-images";
import ComposerChat, { type Sent } from "./ComposerChat";
import ComposerPicker, { PendingModel, type ComposerTarget } from "./ComposerPicker";
import { usePendingModel } from "../hooks/usePendingModel";
import ComposerPermissions from "./ComposerPermissions";
import { codexPermissionMenu, sessionPermission } from "../lib/session-permissions";
import PromptList from "./PromptList";
import { usePromptQueue } from "../hooks/usePromptQueue";
import { prepareReview, type ReviewDraft } from "../lib/queue-report";
import { deliver, type QueueWriter } from "../lib/queue-transport";
import { library, type PromptRef } from "../lib/prompt-library";
import { recordPrompt } from "../lib/prompt-activity";
import { queueOwners } from "../lib/queue-checkpoints";
import "./composer.css";
import ImagePreviewModal from "./ImagePreviewModal";

const PLACEHOLDER_SUGGESTIONS = [
  "Fix the bug in...",
  "Refactor this to be more readable",
  "Add error handling for edge cases",
  "Write tests for the recent changes",
  "Explain how this module works",
  "Find and fix potential issues in...",
  "Add input validation to...",
  "Review this file for security issues",
  "Simplify the logic in...",
  "Add types to the untyped functions",
  "Optimize the slow query in...",
  "Create a reusable hook for...",
  "Add retry logic for failed requests",
  "Find unused code and clean up",
  "Add logging for debugging...",
  "Write a helper function for...",
  "Add keyboard shortcuts for...",
  "Implement loading and error states",
  "Move this into a shared utility",
  "Add caching to reduce API calls",
];

/** Stable empty array to avoid selector re-renders when pane has no history. */
const EMPTY_HISTORY: string[] = [];

/**
 * While a fullscreen modal (screenshot viewer, palette, search) is open, the
 * modal owns the keyboard: none of the composer's AUTONOMOUS refocus paths
 * (prompt-scan transitions, periodic safety net, mount) may claim it. The
 * viewer runs a `window` keydown handler that drops every key whose target is
 * a textarea, so a mid-modal `focus()` here silently killed its arrow keys.
 * User-initiated focus (submit, popup accept, insert-path click) stays
 * ungated — those can't fire while a modal covers the composer.
 */
const fullscreenModalOpen = () =>
  useAppStore.getState().openFullscreenModals.size > 0;

/** One row of the `@`-reference popup. */
interface AtMatch {
  /** The exact token inserted into the prompt, leading "@" included. */
  ref: string;
  /** Right-hand column: what this reference pulls in. */
  description: string;
}

/**
 * Ceiling on `@note/…` rows.
 *
 * The popup only ever paints 8, so a larger list costs nothing to render — but
 * "(1/473)" in the counter is not a number anyone can act on, and arrow-cycling
 * through it is not navigation. Past this many candidates the answer is to type
 * more of the slug.
 */
const AT_NOTE_LIMIT = 50;

/** How long a hung knowledge service may delay Enter before we send as typed. */
const REF_EXPAND_TIMEOUT_MS = 1500;

function randomPlaceholder(): string {
  return PLACEHOLDER_SUGGESTIONS[Math.floor(Math.random() * PLACEHOLDER_SUGGESTIONS.length)];
}

/** Lighten a hex color by a fixed amount (0-255 per channel). */
function lightenHex(hex: string, amount: number): string {
  const h = hex.replace("#", "");
  const r = Math.min(255, parseInt(h.substring(0, 2), 16) + amount);
  const g = Math.min(255, parseInt(h.substring(2, 4), 16) + amount);
  const b = Math.min(255, parseInt(h.substring(4, 6), 16) + amount);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/** Convert hex to rgba. */
function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

const ARROW_ICON_STYLE: React.CSSProperties = { display: "inline-block", verticalAlign: "middle", transform: "scale(1.5)", position: "relative", top: -1 };

/**
 * Replace "->" and "<-" with visual arrow ligatures + invisible filler char
 * to maintain 2-char width alignment with the textarea underneath.
 */
function renderWithArrows(text: string): React.ReactNode {
  if (!text.includes("->") && !text.includes("<-")) return text;
  // Split on -> and <- while keeping the delimiter
  const parts = text.split(/(<-|->)/);
  const nodes: React.ReactNode[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === "->") {
      nodes.push(<span key={`→${i}`}><HiMiniArrowLongRight style={ARROW_ICON_STYLE} /><span style={{ color: "transparent" }}>-</span></span>);
    } else if (p === "<-") {
      nodes.push(<span key={`←${i}`}><HiMiniArrowLongLeft style={ARROW_ICON_STYLE} /><span style={{ color: "transparent" }}>-</span></span>);
    } else if (p) {
      nodes.push(p);
    }
  }
  return <>{nodes}</>;
}

interface PromptComposerProps extends ComposerTarget {
  expectTranscript?: boolean;
  ticketPane?: boolean;
  accountUsage?: AccountUsage | null;
  nativeId?: number | null;
  nativeCellHeight?: number;
  isTabActive: boolean;
  onActivate: () => void;
  serverId?: string;
  /** Update pane-local history and scroll markers after the shared paste starts. */
  onSubmit: (text: string) => void;
  onClose: () => void;
  write: QueueWriter;
  alwaysVisible: boolean;
  terminalBg: string;
  terminalFg: string;
  terminalCursor: string;
  fontSize: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
  terminal: Terminal | null;
  workingDir: string;
  scrollToPrompt: () => void;
  scrollToNextPrompt: () => void;
  isActive: boolean;
  didStealRef: React.MutableRefObject<boolean>;
  /** When true, skip auto-focus on mount (pane opened in background). */
  suppressAutoFocus?: boolean;
}

export default function PromptComposer({
  onSubmit,
  onClose,
  write,
  alwaysVisible,
  terminalBg: paneBg,
  terminalFg: paneFg,
  terminalCursor: paneCursor,
  fontSize,
  containerRef,
  terminal: xterm,
  state, backend, sessionId, context, expectTranscript, ticketPane, accountUsage, nativeId, nativeCellHeight, isTabActive, onActivate, serverId,
  terminalId,
  terminalType,
  workingDir,
  scrollToPrompt,
  scrollToNextPrompt,
  isActive,
  didStealRef,
  suppressAutoFocus = false,
}: PromptComposerProps) {
  const { docked, chat } = state;
  const terminalBg = docked ? "#202020" : paneBg;
  const terminalFg = docked ? "#e5e5e5" : paneFg;
  const terminalCursor = docked ? "#eeeeee" : paneCursor;
  // Only inline xterm reads and modifies the xterm prompt. Chat never steals
  // typed CLI text or uses the xterm renderer's private geometry.
  const terminal = docked ? null : xterm;
  const [tools, setTools] = useState(false);
  const [sent, setSent] = useState<Sent | null>(null);
  const listKey = JSON.stringify([workingDir, backend, serverId, terminalType]);
  const mediaKey = sessionId ? JSON.stringify([backend, serverId, terminalType, sessionId]) : undefined;
  const [sentImages, setSentImages] = useState<ChatImage[]>(() => recalledImages(mediaKey));
  const [imageCount, setImageCount] = useState(0);
  const imageSession = useRef(mediaKey);
  const [showImages, setShowImages] = useState(false);
  useEffect(() => {
    // The first id assignment belongs to the prompt that launched the chat.
    // A switch away from a known id must drop its path mappings.
    if (imageSession.current && imageSession.current !== mediaKey) {
      setSentImages(recalledImages(mediaKey));
      setShowImages(false);
    } else {
      rememberImages(mediaKey, sentImages);
    }
    imageSession.current = mediaKey;
  }, [mediaKey, sentImages]);
  useEffect(() => {
    if (!sent) return;
    if (sent.sessionId && sent.sessionId !== sessionId) {
      setSent(null);
      return;
    }
    const timer = setTimeout(() => setSent(null), Math.max(0, sent.at + 30000 - Date.now()));
    return () => clearTimeout(timer);
  }, [sessionId, sent]);
  const [attachmentError, setAttachmentError] = useState("");
  const [commandPanel, setCommandPanel] = useState<(ChatCommand & { before?: string[]; selected?: string }) | null>(null);
  const [sendingCommand, setSendingCommand] = useState(false);
  useEffect(() => { setCommandPanel(null); }, [chat, sessionId, state.isCurrent]);
  // The ref guards the next keydown and model switch synchronously. State
  // releases toolbar controls even when an async submit exits early.
  const submitInFlightRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const notifyChat = useRef<((text: string) => void) | null>(null);
  const captureBrief = useRef<(() => string | undefined) | null>(null);
  const compactRequest = useRef<{ expires: number; count: number } | null>(null);
  const contextMode = useAppStore(s => s.composerContextMode);
  const usageMode = useAppStore(s => s.composerUsageMode);
  function showTerminal() {
    state.setTerminal(true);
    requestAnimationFrame(() => {
      if (!isActiveRef.current || fullscreenModalOpen()) return;
      if (nativeId != null) void nativeTermFocusKeyboard(nativeId).catch(() => {});
      else xterm?.focus();
    });
  }
  // Track the terminal's actual font size (may differ from the store value when
  // TerminalPane's doFit() scales font down for narrow panes). Updated by
  // resize observers so the composer re-renders when the terminal font changes.
  const [measuredFontSize, setEffectiveFontSize] = useState(terminal?.options.fontSize ?? fontSize);
  // The pane's face — same source the terminal itself resolves, including the
  // per-CLI override, because every layer below draws ON TOP of terminal text
  // (the ghost textarea, the tag overlay, the slash-command color overlay). A
  // different family here is a visible glyph-by-glyph misalignment, not a
  // styling nicety. Resolved inside the selector so it yields a string; a
  // selector returning the font triple as an object re-renders forever.
  const effectiveFontSize = docked ? 13 : nativeId != null ? fontSize : measuredFontSize;
  const terminalStack = useAppStore((s) =>
    terminalFontStack(resolveTerminalFontFamily(s, terminalType)),
  );
  const fontStack = docked ? "var(--ezy-font-ui, system-ui)" : terminalStack;
  const panePromptHistory = useAppStore((s) => s.panePromptHistory);
  const promptHistory = panePromptHistory[terminalId] ?? EMPTY_HISTORY;
  const addPromptHistory = useAppStore((s) => s.addPromptHistory);
  const composerExpansion = useAppStore((s) => s.composerExpansion);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive && isTabActive;
  const [value, setValue] = useState("");
  // Start offscreen (-9999) until first valid prompt is found; avoids flash at top
  const [topOffset, setTopOffset] = useState<number>(-9999);
  const [measuredHeight, setCellHeight] = useState(0);
  const cellHeight = nativeCellHeight ?? measuredHeight;
  const { screen, offset, read } = useComposerScreen(nativeId, xterm, isTabActive, docked, chat, nativeCellHeight, containerRef, composerRef, terminalType);
  const live = docked && state.ready && terminalType === "codex" ? codexFooter(screen.lines) : null;
  const agy = terminalType === "agy" && state.ready ? state.agyReading : undefined;
  // Some Antigravity versions acknowledge /compact only in the terminal.
  const compactCount = terminalType === "agy" ? screen.lines.filter(line =>
    /^\s*(?:[✓✔●✦]\s*)?Conversation compacted\.?\s*$/i.test(line)).length : 0;
  useEffect(() => {
    const pending = compactRequest.current;
    if (!pending || !screen.bottom || pending.count >= compactCount) return;
    compactRequest.current = null;
    if (pending.expires > Date.now()) notifyChat.current?.("Context compacted");
  }, [screen.bottom, compactCount]);
  const tokens = (terminalType === "agy" ? null : contextLine(context, contextMode))
    ?? contextPercentage(agy?.percentLeft ?? live?.percentLeft ?? accountUsage?.percentLeft, contextMode);
  const account = terminalType === "agy" ? agy : accountUsage ?? context;
  const usage = usageLines(terminalType, {
    rateLimitWeekly: live?.rateLimitWeekly ?? account?.rateLimitWeekly ?? null,
    rateLimitFiveHour: live?.rateLimitFiveHour ?? account?.rateLimitFiveHour ?? null,
    rateLimitPool: agy?.rateLimitPool,
  }, usageMode);
  const nativeInline = nativeId != null && !docked;
  const [loginOpen, setLoginOpen] = useState(false);
  const loginRequested = docked && state.ready && screen.bottom && loginPrompt(terminalType, screen.lines);
  const signingIn = loginOpen || loginRequested;
  const authDialog = useRef<AbortController | null>(null);
  const offered = useRef(false);
  function openSignIn() {
    if (!isAiCli(terminalType) || !state.isCurrent() || fullscreenModalOpen()) return;
    offered.current = true;
    authDialog.current?.abort();
    const controller = new AbortController();
    authDialog.current = controller;
    setLoginOpen(true);
    requestCliInstall({ cli: terminalType, backend, serverId, signIn: true,
      attached: { read, write, current: state.isCurrent, signal: controller.signal,
        onDismiss: () => setLoginOpen(false) } });
  }
  useEffect(() => {
    if (!loginRequested) { offered.current = false; return; }
    if (loginOpen) return;
    if (!isTabActive || !isActive || offered.current) return;
    const timer = setTimeout(openSignIn, 180);
    return () => clearTimeout(timer);
  }, [loginRequested, loginOpen, isTabActive, isActive, state.isCurrent, read]);
  useEffect(() => {
    setLoginOpen(false);
    offered.current = false;
    return () => { authDialog.current?.abort(); };
  }, [state.isCurrent]);
  // Only accept the current process's live controls. A replacement PTY can
  // reuse the same session id and initially display the previous frame.
  const permissionFrame = useRef({ screen, process: state.isCurrent, changing: state.permissionBusy });
  useEffect(() => {
    const previous = permissionFrame.current;
    // Consume frames even while switching. A polling frame may still show
    // the old menu when the live transaction already confirmed the new mode.
    permissionFrame.current = { screen, process: state.isCurrent, changing: state.permissionBusy };
    if (!docked || !state.isCurrent() || state.permissionBusy || signingIn || previous.screen === screen) return;
    let observed = sessionPermission(terminalType, screen, state.launchedPermission);
    if (terminalType === "codex") {
      const manual = previous.process === state.isCurrent && !previous.changing && codexPermissionMenu(previous.screen);
      observed = codexPermissionMenu(screen)?.active ?? (manual ? observed : undefined);
    }
    if (observed) state.reportPermission(observed);
  }, [screen, docked, terminalType, state.isCurrent, state.permissionBusy, state.launchedPermission, state.reportPermission, signingIn]);
  const inputDialog = chat ? inspectDialog(screen.lines, terminalType) : undefined;
  const codexQuestion = !!inputDialog?.kind.startsWith("codex-");
  useEffect(() => {
    if (codexQuestion) setCommandPanel(null);
  }, [codexQuestion]);
  const pausingWork = useSyncExternalStore(watchWork, () => workPending(terminalId) && !queueOwners.has(terminalId));
  const changes = usePendingModel({
    terminalId, cli: terminalType, scope: listKey, sessionId, state, read, write,
    liveModel: agy?.model ?? live?.model,
    busy: () => submitInFlightRef.current || pausingWork || sendingCommand || signingIn || (!!sent && Date.now() - sent.at < 3000),
    onChange: text => notifyChat.current?.(text), onError: setAttachmentError,
  });
  const waiting = pausingWork || sendingCommand || changes.applying || state.permissionBusy || signingIn || (!!inputDialog && inputDialog.kind !== "none");
  const [hidden, setHidden] = useState(false);
  const hiddenRef = useRef(false);
  const visible = !signingIn && (docked ? chat : (nativeInline ? offset != null : !hidden));
  useComposerFocus(isActive && isTabActive, visible, nativeId, textareaRef, !suppressAutoFocus && (chat || !docked));
  const resizingUntilRef = useRef(0); // timestamp until which auto-hide is suppressed (resize transition)
  // Silent by default. Enable with `window.__ezyComposerDebug = true` in DevTools
  // to trace hide/show transitions and scanner behavior.
  const debugLog = (msg: string, extra?: Record<string, unknown>) => {
    if (typeof window === "undefined" || !(window as any).__ezyComposerDebug) return;
    // eslint-disable-next-line no-console
    console.debug(`[MadeComposer ${terminalId}] ${msg}`, extra ?? {});
  };
  const debugTransition = (next: boolean, path: string, extra?: Record<string, unknown>) => {
    debugLog(`${next ? "HIDE" : "SHOW"} via ${path}`, extra);
  };
  const notAtBottomSinceRef = useRef(0); // hysteresis: timestamp when isAtBottom first failed
  const showTimeRef = useRef(0); // timestamp when composer last became visible
  const didStealText = didStealRef;
  // History navigation: -1 = composing new text, 0 = most recent, 1 = second most recent, etc.
  const [historyIdx, setHistoryIdx] = useState(-1);
  const draftRef = useRef(""); // saves in-progress text when navigating history
  const [promptifying, setPromptifying] = useState(false);

  async function rewritePrompt() {
    const draft = textareaRef.current?.value;
    if (!draft?.trim() || promptifying) return;
    setPromptifying(true);
    if (docked) setAttachmentError("");
    try {
      const input = hasPills ? labeledDraft(draft, localImages) : draft;
      const rewritten = await promptify(input.trim(), queue.active);
      // Don't replace a newer draft if the user typed or sent while waiting.
      if (textareaRef.current?.value !== draft || !rewritten.trim() || rewritten === input.trim()) return;
      setValue(hasPills ? restoreMarkers(rewritten, localImages) : rewritten);
      setHistoryIdx(-1);
      if (isActiveRef.current && !fullscreenModalOpen()) textareaRef.current.focus();
    } catch (error) {
      if (textareaRef.current?.value !== draft) return;
      if (docked) setAttachmentError(error instanceof Error ? error.message : String(error));
      else console.error("[Promptifier]", error);
    } finally {
      setPromptifying(false);
    }
  }
  const [placeholder, setPlaceholder] = useState(randomPlaceholder);
  const [ghostText, setGhostText] = useState("");
  const [cliSuggestion, setCliSuggestion] = useState("");
  const [slashMatches, setSlashMatches] = useState<SlashCommand[]>([]);
  const [slashSelectedIdx, setSlashSelectedIdx] = useState(0);
  const [slashScrollOffset, setSlashScrollOffset] = useState(0);
  const SLASH_VISIBLE = 8;
  const [legacySkills, setUserSkills] = useState<SlashCommand[]>([]);
  const slashGhostEnabled = useAppStore((s) => s.slashCommandGhostText);
  // `@`-reference popup — structurally the slash popup, and deliberately so:
  // the two are mutually exclusive (a token starts with "/" or "@", never
  // both, because each scanner walks back to whitespace) so they can share
  // every interaction rule without sharing state.
  const [atMatches, setAtMatches] = useState<AtMatch[]>([]);
  const [atSelectedIdx, setAtSelectedIdx] = useState(0);
  const [atScrollOffset, setAtScrollOffset] = useState(0);
  const AT_VISIBLE = 8;
  const atTokenRef = useRef<{ start: number; end: number } | null>(null); // position of current @ token in value
  /** Only the AI CLIs read a prompt; a shell pane has nothing to do with @memory. */
  const isAgentPane =
    terminalType === "claude" || terminalType === "codex" || terminalType === "agy";
  const knowledgeKey = canonicalProjectKey(workingDir);
  // Primitive selectors: an object selector here would re-render every composer
  // on every note-list refresh, and a derived array would never compare equal.
  const knowledgeUsable = useKnowledgeStore((s) => {
    const p = s.projects[knowledgeKey];
    return p?.status === "ready" || p?.status === "readonly";
  });
  const knowledgeRevision = useKnowledgeStore((s) => s.projects[knowledgeKey]?.revision ?? 0);
  const queue = usePromptQueue({
    scope: listKey, terminalId, terminalType, workingDir, serverId, backend, sessionId, state, read, write, onSubmit, changes,
    model: agy?.model ?? live?.model, brief: () => captureBrief.current?.(),
    busy: () => submitInFlightRef.current || changes.isApplying() || state.permissionBusy || signingIn || pausingWork,
  });
  const permissionTarget = {
    terminalId, terminalType, state, sessionId, read, write, openTerminal: showTerminal,
    blocked: queue.active || waiting || submitting, onError: setAttachmentError,
  };
  const promptLineIdxRef = useRef(-1); // last known prompt line for re-scanning
  const submittedLineIdxRef = useRef(-1); // line to skip after submit (old echoed >)
  const valueRef = useRef(value);
  valueRef.current = value;
  const inserted = useRef<{text: string; ref?: PromptRef} | undefined>(undefined);
  useEffect(() => {
    if (inserted.current && value.trim() !== inserted.current.text) {
      inserted.current = undefined;
      setAttachmentError(old => old === "Inserted for review. Send from the composer when ready." ? "" : old);
    }
  }, [value]);
  const preparedChange = useRef<ReviewDraft | null>(null);
  function prepareChange(key: string, text: string) {
    const change = prepareReview(preparedChange.current, valueRef.current, queue.run?.id + key, text);
    preparedChange.current = change;
    const { draft } = change;
    setValue(draft);
    setHistoryIdx(-1);
    setGhostText("");
    setSlashMatches([]);
    setAtMatches([]);
    draftRef.current = "";
    requestAnimationFrame(() => {
      const field = textareaRef.current;
      if (!field?.isConnected || field.value !== draft) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(draft.length, draft.length);
      field.scrollTop = field.scrollHeight;
    });
  }
  const imgCycleRef = useRef<{ num: number; marker?: string } | null>(null); // tracks current [Img N] for Tab cycling
  const slashTokenRef = useRef<{ start: number; end: number } | null>(null); // position of current slash token in value
  type Attachment = ClipboardImage & { marker?: string };
  const [files, setLocalImages] = useState<Attachment[]>([]);
  // A recalled history row has no attachments. Going back down restores
  // the markers and thumbnails belonging to the original draft.
  const localImages = visibleFiles(files, value);
  const filesRef = useRef(files);
  filesRef.current = files;
  const nextSlot = useRef(1);
  const clearedFiles = useRef<{ text: string; files: Attachment[] } | null>(null);
  useEffect(() => useUndoClearStore.subscribe(state => {
    if (state.clearedText !== clearedFiles.current?.text) clearedFiles.current = null;
  }), []);
  const [picked, setPicked] = useState<{ text: string; marks: RefMark[] }>({ text: "", marks: [] });
  const marks = moveMarks(picked.text, value, picked.marks);
  useEffect(() => {
    if (picked.text !== value && picked.marks.length) setPicked({ text: value, marks });
  }, [value, picked]);
  const hasPills = localImages.some(image => image.marker);
  const decorated = hasPills || marks.length > 0;
  const references = useReferences({
    enabled: docked && isAgentPane && !queue.active, visible: chat && isTabActive && !signingIn,
    cli: terminalType, backend, serverId, workingDir, value, notes: atMatches,
    commands: SLASH_COMMANDS[terminalType] ?? [],
    controls: command => void openProviderControls(command, true),
    apply: (choice, range, open) => {
      if (choice.command) {
        slashTokenRef.current = range;
        selectSlashCommand(choice.command, open);
        return;
      }
      const edit = insertReference(value, range, choice);
      if (edit.mark) {
        const updated = moveMarks(value, edit.text, marks);
        setPicked({ text: edit.text, marks: [...updated, edit.mark] });
      }
      editAttachments(edit.text, edit.caret, visibleFiles(files, edit.text));
    },
  });
  const userSkills = docked ? references.skillRows.filter(skill => skill.token.startsWith("/"))
    .map(skill => ({ name: skill.token.slice(1), description: skill.description })) : legacySkills;
  const plainDraft = hasPills ? replaceMarkers(value, localImages, () => "") : value;

  function editAttachments(text: string, caret: number, images: Attachment[]) {
    const field = textareaRef.current;
    if (!field) return;
    filesRef.current = images;
    setLocalImages(images);
    setValue(text);
    setHistoryIdx(-1);
    setGhostText("");
    setSlashMatches([]);
    closeAtPopup();
    imgCycleRef.current = null;
    requestAnimationFrame(() => {
      if (!field.isConnected || field.value !== text) return;
      field.setSelectionRange(caret, caret);
      if (isActiveRef.current && !fullscreenModalOpen()) field.focus({ preventScroll: true });
    });
  }

  function insertFiles(items: (ClipboardImage | string)[], cycle?: { from: number; num: number }) {
    const field = textareaRef.current;
    if (!field?.isConnected) return;
    const text = field.value;
    const start = cycle?.from ?? field.selectionStart;
    const end = cycle ? text.length : field.selectionEnd;
    const edit = attachAtCaret<Attachment>(text, start, end, filesRef.current, items, nextSlot.current);
    if (!edit) return;
    nextSlot.current = edit.nextSlot;
    editAttachments(edit.text, edit.caret, edit.files);
    if (cycle) imgCycleRef.current = { num: cycle.num, marker: edit.first };
  }

  function detachImage(image: Attachment) {
    if (!image.marker) {
      setLocalImages(old => old.filter(file => file.id !== image.id));
      return;
    }
    const removed = removeMarker(value, image.marker, textareaRef.current?.selectionStart ?? value.length);
    editAttachments(removed.text, removed.caret, localImages.filter(file => file !== image));
  }

  async function attachFiles(paths?: string[]) {
    try {
      const selected = paths ?? await open({ multiple: true });
      if (!selected) return;
      setAttachmentError("");
      const items: (ClipboardImage | string)[] = [];
      for (const path of selected) {
        const dataUri = isImagePath(path) ? await readImageDataUri(path) : null;
        if (dataUri) {
          items.push({ id: crypto.randomUUID(), timestamp: Date.now(), winPath: path, dataUri, source: "external" });
        } else {
          const resolved = await resolveImagePath(path, "drop", terminalId);
          if (resolved) items.push(resolved);
        }
      }
      insertFiles(items);
    } catch (e) { setAttachmentError(String(e)); }
  }
  const [previewImage, setPreviewImage] = useState<{ dataUri: string; winPath: string } | null>(null);
  const [imgCtxMenu, setImgCtxMenu] = useState<{ x: number; y: number; imgId: string } | null>(null);
  // Overlay-rendered at the cursor (kind "anchored-menu"). Id stays
  // per-instance: every mounted composer runs this hook, and a shared id
  // would let a second composer's close-emit clobber the open menu.
  useOverlayMenu({
    id: `prompt-composer-image-menu-${terminalId}`,
    open: !!imgCtxMenu,
    anchorPoint: imgCtxMenu ? { x: imgCtxMenu.x, y: imgCtxMenu.y } : null,
    payload: imgCtxMenu
      ? {
          placement: "below-start",
          width: 160,
          sections: [
            {
              items: [
                { actionId: "expand", label: "Expand" },
                { actionId: "copy", label: "Copy" },
                { actionId: "copy-path", label: "Copy filepath" },
                { actionId: "attached", label: "Attached to prompt", disabled: true },
                { actionId: "delete", label: "Delete", danger: true },
              ],
            },
          ],
        }
      : null,
    onAction: (actionId) => {
      const img = imgCtxMenu
        ? localImages.find((im) => im.id === imgCtxMenu.imgId)
        : null;
      if (!img) return;
      switch (actionId) {
        case "expand":
          setPreviewImage({ dataUri: img.dataUri, winPath: img.winPath });
          break;
        case "copy":
          void invoke("copy_image_to_clipboard", { path: img.winPath }).catch(() => {});
          break;
        case "copy-path":
          void resolveImagePath(img.winPath, "clipboard").then((p) => {
            if (p) navigator.clipboard.writeText(p).catch(() => {});
          });
          break;
        case "delete":
          detachImage(img);
          break;
      }
    },
    onClose: () => setImgCtxMenu(null),
  });
  const [consoleSnippet, setConsoleSnippet] = useState<{ tag: string; formatted: string } | null>(null);
  const consoleTagRef = useRef<string | null>(null); // current tag text in textarea
  const browserPreviewOpen = useBrowserConsoleStore((s) => s.active);
  const consoleEntryCount = useBrowserConsoleStore((s) => s.entries.length);
  const consoleSelectMode = useBrowserConsoleStore((s) => s.selectMode);
  const consoleSelectedIds = useBrowserConsoleStore((s) => s.selectedIds);
  const autoDebug = useBrowserConsoleStore((s) => s.autoDebug);
  const consoleErrorCount = useBrowserConsoleStore((s) =>
    s.entries.reduce((n, e) => n + (e.method === "error" ? 1 : 0), 0),
  );
  const pendingImage = useClipboardImageStore((s) => s.pendingComposerImage);

  // Listen for file-drop events dispatched by the global useFileDrop hook
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const handler = (e: Event) => {
      const { paths, local } = (e as CustomEvent<{ paths: string[]; local?: boolean }>).detail;
      if (!paths.length) return;
      if (local) { void attachFiles(paths); return; }
      const insertion = paths.join(" ");
      setValue((prev) => (prev ? prev + " " + insertion : insertion));
    };
    el.addEventListener("made:file-drop", handler);
    return () => el.removeEventListener("made:file-drop", handler);
  }, []);

  // Listen for global prompt insert (from Ctrl+R search modal)
  useEffect(() => {
    const handler = (e: Event) => {
      if (!isActiveRef.current || !composerRef.current?.getClientRects().length) return;
      const text = (e as CustomEvent<string>).detail;
      if (text && !queueOwners.has(terminalId)) {
        setValue(previous => previous ? previous + "\n\n" + text : text);
        setHistoryIdx(-1);
        draftRef.current = "";
        setTimeout(() => textareaRef.current?.focus(), 30);
      }
    };
    window.addEventListener("made:insert-prompt", handler);
    return () => window.removeEventListener("made:insert-prompt", handler);
  }, [terminalId]);

  // Listen for undo-clear-composer events (from UndoClearToast Ctrl+Z / Undo button)
  useEffect(() => {
    const handler = (e: Event) => {
      if (!isActiveRef.current || !composerRef.current?.getClientRects().length) return;
      const text = (e as CustomEvent<string>).detail;
      if (text) {
        const saved = clearedFiles.current;
        if (saved?.text === text) setLocalImages(saved.files);
        setValue(saved?.text === text ? text : replaceMarkers(text, [], () => ""));
        setHistoryIdx(-1);
        draftRef.current = "";
        setTimeout(() => textareaRef.current?.focus(), 30);
      }
    };
    window.addEventListener("made:undo-clear-composer", handler);
    return () => window.removeEventListener("made:undo-clear-composer", handler);
  }, []);

  // Detect dim/ghost cell: SGR dim, palette grays, or RGB grays.
  function isCellDim(cell: { isDim(): number; isFgPalette(): boolean; isFgRGB(): boolean; getFgColor(): number }): boolean {
    if (cell.isDim()) return true;
    if (cell.isFgPalette()) {
      const c = cell.getFgColor();
      // Palette 8 = bright black; 232-250 = xterm-256 dark grays
      return c === 8 || (c >= 232 && c <= 250);
    }
    if (cell.isFgRGB()) {
      const rgb = cell.getFgColor();
      const r = (rgb >> 16) & 0xFF;
      const g = (rgb >> 8) & 0xFF;
      const b = rgb & 0xFF;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      // Gray-ish and dim (all channels close, below brightness threshold)
      return max < 180 && (max - min) < 40;
    }
    return false;
  }

  // Detect interactive CLI mode (question dialogs, plan acceptance, tool permissions).
  // Only checks lines BELOW the prompt line — old hints scrolled above don't count.
  // Each CLI has its own hint strings — adjust these when testing each CLI's interactive UI.
  // Strings that mark the CLI as showing an interactive dialog rather than an
  // idle prompt. Compared lowercased against the rendered line.
  //
  // The resume picker entries are transcribed from a real screenshot of the
  // failure (2026-07-25), not guessed. It renders:
  //
  //     Resume session
  //     ⌕ Welcome
  //     No sessions match "Welcome".
  //     Type to Search · Enter to select · Esc to clear
  //
  // Only "enter to select" was in this table before, and it sits >4 lines below
  // the prompt so Tier 1 missed it, while Tier 2 needs 2+ DISTINCT hints —
  // Claude says "Esc to clear", not the "esc to cancel" we looked for. So the
  // picker read as a normal prompt, the steal fired, and it grabbed banner text
  // into the search box: the "Welcome" glitch on restart.
  const RESUME_PICKER_HINTS = [
    "type to search",
    "esc to clear",
    "resume session",
    "no sessions match",
  ];
  const interactiveHints: Record<string, string[]> = {
    claude: ["enter to select", "arrow keys", "esc to cancel", ...RESUME_PICKER_HINTS],
    codex: ["enter to select", "arrow keys", "esc to cancel"],   // TODO: verify with actual Codex interactive UI
    agy: ["enter to select", "arrow keys", "esc to cancel"],
  };

  function isInteractiveMode(promptLineIdx: number): boolean {
    if (!terminal) return false;
    const buf = terminal.buffer.active;
    const vpEnd = buf.viewportY + terminal.rows - 1;

    // Tier 0: Selection marker detection — an INDENTED ❯/›/» at the prompt
    // position means this is a CLI selection list (visually aligned under a
    // question). A column-0 ❯ is NOT a selection marker — newer Claude Code
    // uses ❯ as its idle input prompt glyph, so flagging it would permanently
    // hide the composer. Numbered selection lists like /resume are already
    // filtered out in Pass 1 by the `/^\d+[.)]/` digit guard.
    if (seenPass1Ref.current) {
      const line = buf.getLine(promptLineIdx);
      if (line) {
        const raw = line.translateToString(false);
        const firstCharCol = raw.search(/\S/);
        if (firstCharCol > 0) {
          const ch = raw[firstCharCol];
          if (ch === "❯" || ch === "›" || ch === "»") {
            debugLog("interactive:tier0 indented-selection-marker", { line: promptLineIdx, firstChar: ch });
            return true;
          }
        }
      }
    }

    // Tier 1: Within 4 lines of prompt, any single hint is definitive.
    // Interactive dialogs with few options show hints right next to the prompt.
    const hints = interactiveHints[terminalType] ?? interactiveHints.claude;
    const nearEnd = Math.min(promptLineIdx + 4, vpEnd);
    for (let i = promptLineIdx; i <= nearEnd; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString().toLowerCase();
      const hit = hints.find((h) => text.includes(h));
      if (hit) {
        debugLog("interactive:tier1 hint near prompt", { line: i, hint: hit });
        return true;
      }
    }

    // Tier 2: Beyond 4 lines to viewport bottom, require 2+ distinct hints.
    // Large dialogs (many options) push hints far from the prompt/selection
    // marker. Requiring 2+ matches avoids false positives from status bars
    // (e.g. Antigravity's bar can match a single hint like "esc to cancel").
    const matched = new Set<string>();
    for (let i = nearEnd + 1; i <= vpEnd; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString().toLowerCase();
      for (const h of hints) {
        if (text.includes(h)) matched.add(h);
      }
      if (matched.size >= 2) {
        debugLog("interactive:tier2 ≥2 hints below", { matches: Array.from(matched) });
        return true;
      }
    }
    return false;
  }

  // Debug-only: small buffer snapshot (lines around `lineIdx`) for field
  // diagnosis of exactly what text the steal would capture. Only invoked from
  // inside debugLog(...) calls, which stay silent unless window.__ezyComposerDebug.
  function bufferSnapshot(lineIdx: number): string[] {
    if (!terminal) return [];
    const buf = terminal.buffer.active;
    const out: string[] = [];
    for (let i = lineIdx - 1; i <= lineIdx + 1; i++) {
      const line = buf.getLine(i);
      out.push(`${i}: ${line ? JSON.stringify(line.translateToString(true)) : "<null>"}`);
    }
    return out;
  }

  // Scan viewport for the prompt line and return its pixel offset (or null).
  // Extracted as a plain function so it can be called from both the initial
  // effect and the continuous onRender listener.
  function scanPromptPosition(): { offset: number; existing: string; cellHeight: number; promptLineIdx: number; promptPass: 1 | 2 | 3 } | null {
    const container = containerRef.current;
    if (!container || !terminal) return null;
    const screen = container.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return null;

    // Get accurate cell height. The xterm canvas is sized to exactly
    // rows * cellHeight (no unused space), unlike screen.clientHeight which
    // may include unused pixels at the bottom that cause drift.
    const canvas = screen.querySelector("canvas") as HTMLCanvasElement | null;
    const core = (terminal as any)._core;
    const rendererCellH: number | undefined = core?._renderService?.dimensions?.css?.cell?.height;
    const canvasH = canvas?.style.height ? parseFloat(canvas.style.height) : 0;
    const cellHeight = rendererCellH
      ?? (canvasH > 0 ? canvasH / terminal.rows : screen.clientHeight / terminal.rows);
    const buf = terminal.buffer.active;
    const parentEl = container.parentElement;
    const screenTopPx = parentEl
      ? screen.getBoundingClientRect().top - parentEl.getBoundingClientRect().top
      : 0;

    const vpStart = buf.viewportY;
    const vpEnd = vpStart + terminal.rows - 1;

    // Pass 1: prompt-like characters (>, ❯, ›, »)
    // Also matches prompts inside a box border ("│ > text │" — Claude/Codex/Antigravity idle UI).
    for (let i = vpEnd; i >= vpStart; i--) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString().trim();
      const m = text.match(/^(?:│\s+)?([>❯›»])\s?(.*)/);
      if (m) {
        // Skip indented prompt chars (selection markers in interactive UI),
        // but allow prompts sitting just inside a box border ("│ > ").
        const rawText = line.translateToString(false);
        const promptCol = rawText.search(/[>❯›»]/);
        const prefix = rawText.slice(0, promptCol);
        const isBorderBoxPrompt = /^│\s*$/.test(prefix);
        if (promptCol > 1 && !isBorderBoxPrompt) continue;
        // Skip numbered selection items (e.g., "> 3. Option text")
        const after = (m[2] ?? "").replace(/│\s*$/, "").trim();
        if (/^\d+[.)]/.test(after)) continue;
        // Skip if > is far from the bottom of viewport content — it's an old prompt,
        // not the current input prompt (which is always near the bottom)
        let lastContentLine = i;
        for (let j = vpEnd; j > i; j--) {
          const b = buf.getLine(j);
          if (b && b.translateToString().trim().length > 0) { lastContentLine = j; break; }
        }
        if (lastContentLine - i > 6) continue;

        const row = i - vpStart;
        // Build existing from non-dim cells only (excludes CLI ghost suggestions).
        // Stop at closing box border "│" so we don't capture it as typed text.
        let existing = "";
        let contentCol = 0;
        for (let c = 0; c < terminal.cols; c++) {
          const cell = line.getCell(c);
          if (!cell) break;
          const ch = cell.getChars();
          if (ch && /[>❯›»]/.test(ch)) {
            contentCol = c + 1;
            const next = line.getCell(c + 1);
            if (next && next.getChars() === " ") contentCol = c + 2;
            break;
          }
        }
        for (let c = contentCol; c < terminal.cols; c++) {
          const cell = line.getCell(c);
          if (!cell) break;
          const ch = cell.getChars();
          if (!ch) continue;
          if (ch === "│") break;
          if (isCellDim(cell)) break;
          existing += ch;
        }
        return { offset: Math.round(screenTopPx + row * cellHeight), existing: existing.trimEnd(), cellHeight, promptLineIdx: i, promptPass: 1 };
      }
    }

    // Pass 2: shell prompts ending with $ or >
    for (let i = vpEnd; i >= vpStart; i--) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString().trim();
      if (/[>$❯]\s*$/.test(text) && text.length < 80) {
        const row = i - vpStart;
        return { offset: Math.round(screenTopPx + row * cellHeight), existing: "", cellHeight, promptLineIdx: i, promptPass: 2 };
      }
    }

    // Last resort: last non-empty line
    for (let i = vpEnd; i >= vpStart; i--) {
      const line = buf.getLine(i);
      if (!line) continue;
      if (line.translateToString().trim().length > 0) {
        const row = i - vpStart;
        return { offset: Math.round(screenTopPx + row * cellHeight), existing: "", cellHeight, promptLineIdx: i, promptPass: 3 };
      }
    }
    return null;
  }

  // Scan the prompt line for CLI autocomplete suggestion (dimmed/gray ghost text).
  function scanCliSuggestion(promptLineIdx: number): string {
    if (!terminal) return "";
    const buf = terminal.buffer.active;
    const line = buf.getLine(promptLineIdx);
    if (!line) return "";

    // Find content start (after prompt char + optional space)
    let contentStart = 0;
    for (let col = 0; col < terminal.cols; col++) {
      const cell = line.getCell(col);
      if (!cell) break;
      const ch = cell.getChars();
      if (ch && /[>❯›»]/.test(ch)) {
        contentStart = col + 1;
        const next = line.getCell(col + 1);
        if (next && next.getChars() === " ") contentStart = col + 2;
        break;
      }
    }

    // Scan cells: skip non-dim (user text), collect dim/gray (suggestion)
    let suggestion = "";
    let seenDim = false;
    for (let col = contentStart; col < terminal.cols; col++) {
      const cell = line.getCell(col);
      if (!cell) break;
      const ch = cell.getChars();
      if (!ch && !seenDim) continue;
      if (!ch && seenDim) break;

      if (isCellDim(cell)) {
        seenDim = true;
        suggestion += ch;
      } else if (seenDim) {
        break;
      }
    }

    const trimmed = suggestion.trimEnd();
    return trimmed;
  }

  // Initial scan + steal text on mount.
  // Also poll quickly until the prompt is found (Claude CLI takes a few seconds to start).
  const foundPromptRef = useRef(false);
  const seenPass1Ref = useRef(false); // tracks if we've ever found a Pass 1 prompt (real "> " prompt)
  useEffect(() => {
    if (!terminal) return;
    function tryFind() {
      const result = scanPromptPosition();
      if (result) {
        foundPromptRef.current = true;
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
        promptLineIdxRef.current = result.promptLineIdx;
        if (result.promptPass === 1) seenPass1Ref.current = true;

        // During startup the Claude banner ("Welcome to Claude Code") and the
        // resume/session picker are transiently on screen and can match a scan.
        // Mirror the steady-state onRender hide path: never force-show or steal
        // while the prompt is an interactive dialog, or on a Pass 2/3 banner
        // match after a real Pass 1 was already seen. Without this guard the
        // steal grabbed banner fragments ("Welcome"/"to") into the textarea and
        // the focused composer swallowed the Enter meant for the picker —
        // breaking resume (~50%) and sending stray prompts.
        const interactive = isInteractiveMode(result.promptLineIdx);
        const isBannerPass = result.promptPass !== 1 && seenPass1Ref.current;
        const isResizing = Date.now() < resizingUntilRef.current;
        if (!isResizing && (interactive || isBannerPass)) {
          debugTransition(true, "tryFind:interactive-or-banner", {
            promptPass: result.promptPass, seenPass1: seenPass1Ref.current, interactive,
          });
          if (!hiddenRef.current) {
            hiddenRef.current = true;
            setHidden(true);
            if (isActiveRef.current) {
              textareaRef.current?.blur();
              if (document.hasFocus() && !fullscreenModalOpen()) terminal?.focus();
            }
          }
          return true; // counts as a poll hit for stabilization; just don't steal/show
        }

        // Safe to show (a background pane's onRender may have hidden it before
        // the poll found the prompt).
        if (hiddenRef.current) {
          hiddenRef.current = false;
          setHidden(false);
        }

        // Only steal a STABLE, non-interactive Pass-1 prompt — never a transient
        // startup frame. Defer until the prompt has been on screen for a short
        // settle window the poll already tracks via firstHitAt (600ms leaves a
        // safe margin before the 1s stabilization clears the interval, so the
        // steal reliably fires on a tick before clearInterval). This preserves
        // the legitimate "sync text typed directly into the CLI" feature.
        const stableEnough =
          result.promptPass === 1 && firstHitAt > 0 && Date.now() - firstHitAt >= 600;
        if (!interactive && stableEnough && result.existing && !didStealText.current) {
          debugLog("tryFind:STEAL candidate", {
            existing: result.existing,
            promptPass: result.promptPass,
            interactive,
            promptLineIdx: result.promptLineIdx,
            snapshot: bufferSnapshot(result.promptLineIdx),
          });
          didStealText.current = true;
          setValue(result.existing);
          write("\x7f".repeat(result.existing.length));
        }
        return true;
      }
      return false;
    }
    // Poll every 200ms until the prompt position stabilizes.
    // Don't stop immediately on first hit — the CLI's TUI may still be loading and the
    // initial position (e.g. from startup noise) can be wrong. Keep polling for 1s after
    // first success so the position corrects once the real prompt settles.
    const start = Date.now();
    let firstHitAt = 0;
    const timer = setInterval(() => {
      const found = tryFind();
      const now = Date.now();
      if (found && firstHitAt === 0) firstHitAt = now;
      const timedOut = now - start > 15000;
      const stabilized = firstHitAt > 0 && now - firstHitAt >= 1000;
      if (timedOut || stabilized) clearInterval(timer);
    }, 200);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal]);

  // Continuously reposition when terminal renders (prompt may move after commands).
  // When position changes (new prompt appeared), auto-focus the textarea.
  const lastOffsetRef = useRef(0);
  useEffect(() => {
    if (!terminal) return;
    const disposable = terminal.onRender(() => {
      const buf = terminal.buffer.active;
      const vpStart = buf.viewportY;
      const vpEnd = vpStart + terminal.rows - 1;
      // 3-line tolerance: during rapid output (e.g. dialogue appearing), baseY can
      // momentarily exceed viewportY before auto-scroll catches up. Without tolerance,
      // the code skips the interactive mode detection path (Case 1).
      const isAtBottom = buf.length - (vpStart + terminal.rows) <= 3;

      // Known prompt line — check if it's within the visible viewport
      const promptIdx = promptLineIdxRef.current;
      const isPromptVisible = promptIdx >= 0 && promptIdx >= vpStart && promptIdx <= vpEnd;

      // Helper: compute pixel offset + cellHeight for a known buffer line index
      // without re-scanning (avoids matching old > chars when scrolled)
      function offsetForLine(lineIdx: number): { offset: number; cellHeight: number } | null {
        const container = containerRef.current;
        if (!container) return null;
        const scr = container.querySelector(".xterm-screen") as HTMLElement | null;
        if (!scr) return null;
        const parentEl = container.parentElement;
        const sTop = parentEl
          ? scr.getBoundingClientRect().top - parentEl.getBoundingClientRect().top
          : 0;
        const canvas = scr.querySelector("canvas") as HTMLCanvasElement | null;
        const core = (terminal as any)._core;
        const rCellH: number | undefined = core?._renderService?.dimensions?.css?.cell?.height;
        const cH = canvas?.style.height ? parseFloat(canvas.style.height) : 0;
        const rows = terminal!.rows;
        const ch = rCellH ?? (cH > 0 ? cH / rows : scr.clientHeight / rows);
        const row = lineIdx - vpStart;
        return { offset: Math.round(sTop + row * ch), cellHeight: ch };
      }

      // ── Background panes ──
      if (!isActiveRef.current) {
        if (isPromptVisible) {
          // Prompt at known index — unhide (unless interactive dialog is active)
          if (hiddenRef.current && !isInteractiveMode(promptIdx)) {

            hiddenRef.current = false;
            setHidden(false);
          }
          notAtBottomSinceRef.current = 0;
        } else if (isAtBottom) {
          // Terminal at bottom but promptLineIdxRef is stale (e.g. Antigravity cleared
          // buffer on SIGWINCH). Scan for prompt at its new position.
          const check = scanPromptPosition();
          if (check) {
            promptLineIdxRef.current = check.promptLineIdx;
            setTopOffset(check.offset);
            setCellHeight(check.cellHeight);
            if (hiddenRef.current && !isInteractiveMode(check.promptLineIdx)) {

              hiddenRef.current = false;
              setHidden(false);
            }
          }
          // Don't hide even if scan fails — at bottom means prompt will appear
          notAtBottomSinceRef.current = 0;
        } else {
          // Not at bottom, prompt not visible — user scrolled away
          if (!hiddenRef.current && promptLineIdxRef.current >= 0) {
            debugTransition(true, "background:scrolled-away");
            hiddenRef.current = true;
            setHidden(true);
          }
          notAtBottomSinceRef.current = notAtBottomSinceRef.current || Date.now();
        }
        return;
      }

      // ── Active pane ──

      // Case 1: At the bottom — do a full scan to find/update the prompt
      if (isAtBottom) {
        notAtBottomSinceRef.current = 0;

        const result = scanPromptPosition();
        if (!result) return;

        // Skip the old echoed prompt line after a submit — wait for the NEW prompt
        if (submittedLineIdxRef.current >= 0 && result.promptLineIdx === submittedLineIdxRef.current) return;
        // Found a new prompt — clear the skip marker
        submittedLineIdxRef.current = -1;

        // For always-visible CLI composers, hide during interactive mode.
        // Also hide on Pass 2/3 if we've previously seen a Pass 1 prompt —
        // during startup the CLI hasn't rendered its real prompt yet, so Pass 2/3
        // matches are just banner text, not interactive dialogs.
        // Skip auto-hide during resize transitions — CLIs like Antigravity clear and
        // redraw the screen on SIGWINCH, causing mid-redraw scans to find Pass 2/3.
        if (result.promptPass === 1) seenPass1Ref.current = true;
        const isResizing = Date.now() < resizingUntilRef.current;
        if (alwaysVisible && !isResizing && (
          isInteractiveMode(result.promptLineIdx) ||
          (result.promptPass !== 1 && seenPass1Ref.current)
        )) {
          debugTransition(true, "active:case1:interactive-or-pass2/3", {
            promptPass: result.promptPass, seenPass1: seenPass1Ref.current, interactive: isInteractiveMode(result.promptLineIdx),
          });
          setHidden(true);
          hiddenRef.current = true;
          textareaRef.current?.blur();
          if (document.hasFocus() && !fullscreenModalOpen()) terminal.focus();
          return;
        }

        // Transitioning from hidden → visible (AI finished, prompt reappeared)
        if (hiddenRef.current) {
          // Don't call scrollToBottom() here — it fights manual scrolling.
          // The user or TerminalPane's doFit() manages scroll position.
          setTimeout(() => {
            if (isActiveRef.current && document.hasFocus() && !fullscreenModalOpen()) {
              textareaRef.current?.focus();
            }
          }, 30);
          showTimeRef.current = Date.now();
        }
        setHidden(false);
        hiddenRef.current = false;
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
        promptLineIdxRef.current = result.promptLineIdx;
        if (!valueRef.current) {
          setCliSuggestion(scanCliSuggestion(result.promptLineIdx));
        }
        if (result.offset !== lastOffsetRef.current) {
          lastOffsetRef.current = result.offset;
          if (alwaysVisible) {
            setTimeout(() => {
              if (isActiveRef.current && document.hasFocus() && !fullscreenModalOpen()) {
                textareaRef.current?.focus();
              }
            }, 30);
          }
        }
        return;
      }

      // Case 2: Scrolled but prompt line still visible — reposition without re-scanning.
      // Validate the stored line still looks like a prompt (it may have become
      // stale if the CLI output new content and the prompt moved to a new line).
      if (isPromptVisible) {
        notAtBottomSinceRef.current = 0;
        const storedLine = buf.getLine(promptIdx);
        const storedText = storedLine?.translateToString().trim() ?? "";
        const stillLooksLikePrompt = /^(?:│\s+)?[>❯›»]/.test(storedText);

        if (stillLooksLikePrompt) {
          const result = offsetForLine(promptIdx);
          if (result != null) {
            setTopOffset(result.offset);
            setCellHeight(result.cellHeight);
            if (hiddenRef.current) {
              setHidden(false);
              hiddenRef.current = false;
            }
          }
          return;
        }
        // Stored prompt line is stale — fall through to full scan
        const freshResult = scanPromptPosition();
        if (freshResult) {
          setTopOffset(freshResult.offset);
          setCellHeight(freshResult.cellHeight);
          promptLineIdxRef.current = freshResult.promptLineIdx;
          if (hiddenRef.current) {
            setHidden(false);
            hiddenRef.current = false;
          }
        } else if (!hiddenRef.current) {
          debugTransition(true, "active:case2:stale-prompt-and-no-fresh");
          hiddenRef.current = true;
          setHidden(true);
          textareaRef.current?.blur();
        }
        return;
      }

      // Case 3: Prompt scrolled out of view — hide.
      if (!hiddenRef.current) {
        debugTransition(true, "active:case3:scrolled-out", { isAtBottom, isPromptVisible });
        hiddenRef.current = true;
        setHidden(true);
        textareaRef.current?.blur();
      }
    });
    return () => disposable.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal, alwaysVisible]);

  // Re-scan when the xterm screen is resized (fitAddon.fit ran, layout settled).
  // This corrects stale topOffset/cellHeight when 16 panes open simultaneously and
  // the CSS grid layout wasn't stable when the initial tryFind() fired.
  //
  // Also observe the container's parent (the position:relative wrapper) — this
  // element resizes immediately during pane drag, while .xterm-screen only resizes
  // after fitAddon.fit() runs (debounced 100ms). Without this, the composer stays
  // at its old position during the entire drag.
  useEffect(() => {
    if (!terminal) return;
    const container = containerRef.current;
    if (!container) return;
    const screen = container.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return;

    function doScan() {
      const result = scanPromptPosition();
      if (result) {
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
        promptLineIdxRef.current = result.promptLineIdx;
      }
      // Sync effective font size — doFit() may have scaled the terminal font
      // for narrow panes without triggering a React re-render.
      if (terminal) {
        setEffectiveFontSize(terminal.options.fontSize ?? fontSize);
      }
    }

    // Scan that also unhides the composer if a valid prompt is found.
    // Used by resize observers to recover from mid-resize auto-hide.
    function doScanAndUnhide() {
      const result = scanPromptPosition();
      if (result) {
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
        promptLineIdxRef.current = result.promptLineIdx;
        if (result.promptPass === 1 && hiddenRef.current && !isInteractiveMode(result.promptLineIdx)) {

          setHidden(false);
          hiddenRef.current = false;
        }
      }
    }

    // Observer on .xterm-screen: fires after fitAddon.fit().
    // Double-rAF matches the settling pattern in TerminalPane's doFit() —
    // WebGL renderer processes resize asynchronously and needs two frames.
    let rafId1 = 0;
    let rafId2 = 0;
    const screenObserver = new ResizeObserver(() => {
      // Suppress auto-hide during resize transitions — CLIs like Antigravity
      // clear and redraw the screen on SIGWINCH, causing mid-redraw scans
      // to find Pass 2/3 and hide the composer permanently.
      resizingUntilRef.current = Date.now() + 500;
      cancelAnimationFrame(rafId1);
      cancelAnimationFrame(rafId2);
      rafId1 = requestAnimationFrame(() => {
        rafId2 = requestAnimationFrame(doScan);
      });
    });
    screenObserver.observe(screen);

    // Observer on container parent: fires immediately during pane drag.
    // The terminal re-fits after 100ms debounce, then needs ~2 frames to settle.
    // Schedule two scans: one at 150ms (during drag, best-effort) and a final
    // correction at 350ms (guaranteed settled after fit + WebGL double-rAF).
    // The final scan also unhides the composer if it was hidden mid-resize.
    let parentTimer1: ReturnType<typeof setTimeout> | undefined;
    let parentTimer2: ReturnType<typeof setTimeout> | undefined;
    const parent = container.parentElement;
    const parentObserver = parent ? new ResizeObserver(() => {
      resizingUntilRef.current = Date.now() + 500;
      clearTimeout(parentTimer1);
      clearTimeout(parentTimer2);
      parentTimer1 = setTimeout(doScan, 150);
      parentTimer2 = setTimeout(doScanAndUnhide, 350);
    }) : null;
    parentObserver?.observe(parent!);

    return () => {
      cancelAnimationFrame(rafId1);
      cancelAnimationFrame(rafId2);
      clearTimeout(parentTimer1);
      clearTimeout(parentTimer2);
      screenObserver.disconnect();
      parentObserver?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal]);

  // Periodic position correction — catches any alignment drift for all panes
  // (including background/unfocused). Runs every 10s, lightweight: one buffer
  // scan + 2 DOM rect reads. Also recovers hidden composers if prompt reappeared.
  useEffect(() => {
    if (!terminal) return;
    const interval = setInterval(() => {
      const result = scanPromptPosition();
      if (result) {
        // Only update state when values actually changed to avoid unnecessary re-renders
        setTopOffset((prev) => (prev === result.offset ? prev : result.offset));
        setCellHeight((prev) => (prev === result.cellHeight ? prev : result.cellHeight));
        promptLineIdxRef.current = result.promptLineIdx;
        if (result.promptPass === 1) {
          if (isInteractiveMode(result.promptLineIdx)) {
            // Safety net: hide if onRender missed the interactive transition
            if (!hiddenRef.current) {
              debugTransition(true, "periodic:interactive");
              hiddenRef.current = true;
              setHidden(true);
              textareaRef.current?.blur();
              if (isActiveRef.current && !fullscreenModalOpen()) terminal.focus();
            }
          } else if (hiddenRef.current) {
            debugTransition(false, "periodic:recover");
            hiddenRef.current = false;
            setHidden(false);
          }
        }
      }
    }, 10000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal]);

  // Pick up pending images targeted at this pane
  useEffect(() => {
    if (!pendingImage || pendingImage.terminalId !== terminalId) return;
    const img = pendingImage.image;
    if (docked) {
      useClipboardImageStore.getState().setPendingComposerImage(null);
      insertFiles([img]);
      return;
    }
    let added = false;
    setLocalImages((prev) => {
      if (prev.some((i) => i.id === img.id)) return prev;
      added = true;
      return [...prev, img];
    });
    useClipboardImageStore.getState().setPendingComposerImage(null);
    // When a new image is attached, append a trailing space to the textarea
    // so the user's next keystroke doesn't collide with any existing text.
    if (added) {
      setValue((prev) => (prev.length === 0 || prev.endsWith(" ") ? prev : prev + " "));
    }
    // Return focus to the composer and place cursor at end so the user can
    // type immediately after clicking "Insert path" in the preview modal.
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    });
  }, [pendingImage, terminalId, docked]);

  // Load user-defined custom commands from ~/.<cli>/commands/ and <project>/.<cli>/commands/
  // Runs for claude, codex, and agy; re-runs if terminalType or workingDir changes.
  useEffect(() => {
    if (docked) return;
    let stale = false;
    loadUserSkills(terminalType, workingDir).then(rows => { if (!stale) setUserSkills(rows); }).catch(() => {});
    return () => { stale = true; };
  }, [terminalType, workingDir, docked]);

  // Register this pane's composer as mounted. The
  // registry is presence-only: screenshot attaches resolve their TARGET from
  // the caret pane, then ask the registry whether that pane has a composer.
  // (The old "claim active-composer on mount" global let background panes in
  // other tabs steal the attach target every time their composer remounted.)
  useEffect(() => {
    useClipboardImageStore.getState().registerComposer(terminalId);
    return () => {
      useClipboardImageStore.getState().unregisterComposer(terminalId);
    };
  }, [terminalId]);

  // Re-focus the textarea after the user clicks the terminal area, but only when
  // scrolled to the bottom. This uses a delayed refocus instead of mousedown
  // preventDefault, so scrolling, text selection, and scrollbar drag all work normally.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !alwaysVisible) return;
    function onClick() {
      if (hiddenRef.current) return;
      if (!terminal) return;
      const buf = terminal.buffer.active;
      const isAtBottom = buf.viewportY + terminal.rows >= buf.length - 1;
      if (!isAtBottom) return;
      // Short delay lets xterm process the click first, then reclaim focus
      setTimeout(() => textareaRef.current?.focus(), 150);
    }
    container.addEventListener("click", onClick);
    return () => container.removeEventListener("click", onClick);
  }, [containerRef, alwaysVisible, terminal]);

  // Auto-resize textarea height based on expansion mode.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const sh = ta.scrollHeight;
    if (docked || composerExpansion === "scroll") {
      const h = Math.min(sh, 120);
      ta.style.height = `${h}px`;
      ta.style.overflowY = sh > 120 ? "auto" : "hidden";
    } else {
      const h = Math.min(sh, 200);
      ta.style.height = `${h}px`;
      ta.style.overflowY = "hidden";
    }
  }, [value, composerExpansion, docked, visible]);

  // "down" mode: add paddingBottom to the xterm parent so the terminal shrinks,
  // making room for the composer at the bottom. The existing ResizeObserver on the
  // xterm container detects the size change and calls fitAddon.fit() automatically.
  useEffect(() => {
    if (docked || composerExpansion !== "down") {
      // Reset padding when not in "down" mode
      const parent = containerRef.current?.parentElement;
      if (parent) parent.style.paddingBottom = "";
      return;
    }
    const composerEl = composerRef.current;
    const parent = containerRef.current?.parentElement;
    if (!composerEl || !parent) return;

    const ro = new ResizeObserver(() => {
      const h = composerEl.offsetHeight;
      parent.style.paddingBottom = h > 0 ? `${h}px` : "";
    });
    ro.observe(composerEl);
    // Set initial padding
    const h = composerEl.offsetHeight;
    parent.style.paddingBottom = h > 0 ? `${h}px` : "";

    return () => {
      ro.disconnect();
      parent.style.paddingBottom = "";
    };
  }, [composerExpansion, containerRef, docked]);

  // Re-scan prompt position after expansion mode changes.
  // When switching from "down" → "up"/"scroll", the paddingBottom cleanup alters
  // the layout. Wait one frame for the browser reflow before re-scanning so that
  // topOffset and cellHeight reflect the actual post-cleanup geometry.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const result = scanPromptPosition();
      if (result) {
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
      }
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerExpansion]);

  // Scan when pane becomes active OR terminal becomes available.
  // Sets promptLineIdxRef + shows composer (the initial poll and onRender
  // skip scanning for inactive panes, so this fills the gap).
  useEffect(() => {
    if (!terminal) return;
    requestAnimationFrame(() => {
      const result = scanPromptPosition();
      if (result) {
        setTopOffset(result.offset);
        setCellHeight(result.cellHeight);
        promptLineIdxRef.current = result.promptLineIdx;
        if (hiddenRef.current) {
          setHidden(false);
          hiddenRef.current = false;
        }
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, terminal]);

  // Re-scan prompt position after font size changes (Ctrl+Scroll zoom).
  // fitAddon.fit() runs and reflows the terminal, but the ResizeObserver may
  // fire before xterm finishes re-rendering. Double-rAF waits for xterm to
  // settle before re-scanning.
  useEffect(() => {
    if (!terminal) return;
    setEffectiveFontSize(terminal.options.fontSize ?? fontSize);
    const raf1 = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const result = scanPromptPosition();
        if (result) {
          setTopOffset(result.offset);
          setCellHeight(result.cellHeight);
        }
      });
    });
    return () => cancelAnimationFrame(raf1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontSize]);

  // Dynamically update [Console, N rows] tag as user selects/deselects entries
  useEffect(() => {
    if (!consoleSelectMode) return;
    const store = useBrowserConsoleStore.getState();
    const selected = store.entries.filter((e) => store.selectedIds.has(e.id));
    const oldTag = consoleTagRef.current;

    if (selected.length === 0) {
      // Remove tag + its visual space from textarea
      if (oldTag) {
        setValue((prev) => prev.replace(oldTag + " ", "").replace(" " + oldTag, "").replace(oldTag, ""));
        consoleTagRef.current = null;
        setConsoleSnippet(null);
      }
      return;
    }

    const newTag = `[Console, ${selected.length} row${selected.length > 1 ? "s" : ""}]`;
    const lines = selected.map((e) => `[${e.method}] ${e.text}`).join("\n");
    const formatted = `--- Browser Console (${selected.length} entr${selected.length > 1 ? "ies" : "y"}) ---\n${lines}\n---`;
    setConsoleSnippet({ tag: newTag, formatted });

    if (oldTag) {
      // Replace old tag text with updated tag (space stays in place)
      setValue((prev) => prev.replace(oldTag, newTag));
    } else {
      // Insert tag with a visual space: before if text precedes, after otherwise
      const ta = textareaRef.current;
      if (ta) {
        const before = ta.value.slice(0, ta.selectionStart);
        const after = ta.value.slice(ta.selectionEnd);
        const hasBefore = before.trimEnd().length > 0;
        const insert = hasBefore ? " " + newTag : newTag + " ";
        setValue(before + insert + after);
        setTimeout(() => {
          ta.selectionStart = ta.selectionEnd = before.length + insert.length;
          ta.focus();
        }, 0);
      }
    }
    consoleTagRef.current = newTag;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleSelectedIds, consoleSelectMode]);

  // One-click insert all console errors as a placeholder tag
  const insertErrorDebug = () => {
    const store = useBrowserConsoleStore.getState();
    const errors = store.entries.filter((e) => e.method === "error");
    if (errors.length === 0) return;

    // Exit manual select mode if active
    if (store.selectMode) store.setSelectMode(false);

    const newTag = `[Error Debug, ${errors.length} error${errors.length > 1 ? "s" : ""}]`;
    const lines = errors.map((e) => `[error] ${e.text}`).join("\n");
    const formatted = `--- Browser Console Errors (${errors.length} entr${errors.length > 1 ? "ies" : "y"}) ---\n${lines}\n---`;

    const oldTag = consoleTagRef.current;
    if (oldTag) {
      setValue((prev) => prev.replace(oldTag, newTag));
    } else {
      const ta = textareaRef.current;
      if (ta) {
        const before = ta.value.slice(0, ta.selectionStart);
        const after = ta.value.slice(ta.selectionEnd);
        const hasBefore = before.trimEnd().length > 0;
        const insert = hasBefore ? " " + newTag : newTag + " ";
        setValue(before + insert + after);
        setTimeout(() => {
          ta.selectionStart = ta.selectionEnd = before.length + insert.length;
          ta.focus();
        }, 0);
      }
    }
    consoleTagRef.current = newTag;
    setConsoleSnippet({ tag: newTag, formatted });
  };

  // Re-scan CLI suggestion when textarea empties; clear when user types anything
  useEffect(() => {
    if (!value && promptLineIdxRef.current >= 0) {
      setCliSuggestion(scanCliSuggestion(promptLineIdxRef.current));
    } else if (value) {
      setCliSuggestion("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  // Find the slash token at the cursor position (works mid-sentence).
  // Returns the query text after "/" and the character range, or null if no token.
  function findSlashToken(val: string, cursorPos: number): { query: string; start: number; end: number } | null {
    // Search backwards from cursor for "/" preceded by start-of-string or whitespace
    for (let i = cursorPos - 1; i >= 0; i--) {
      const ch = val[i];
      if (ch === " " || ch === "\n" || ch === "\t") return null; // whitespace before finding /
      if (ch === "/") {
        if (i === 0 || /\s/.test(val[i - 1])) {
          return { query: val.slice(i + 1, cursorPos).toLowerCase(), start: i, end: cursorPos };
        }
        return null; // "/" in the middle of a word
      }
    }
    return null;
  }

  function computeSlashMatches(val: string, cursorPos: number): SlashCommand[] {
    if (queue.active) { slashTokenRef.current = null; return []; }
    const commands = commandChoices(terminalType, userSkills);
    if (!commands.length) { slashTokenRef.current = null; return []; }
    const token = findSlashToken(val, cursorPos);
    if (!token) { slashTokenRef.current = null; return []; }
    slashTokenRef.current = { start: token.start, end: token.end };
    const query = token.query;
    const matches = query === "" ? commands : commands.filter((c) => (c.label ?? c.name).startsWith(query));
    // Auto-close: exactly 1 match, query is exact label, no arg hint → popup closes so next Enter submits directly
    if (matches.length === 1 && query !== "") {
      const only = matches[0];
      const label = (only.label ?? only.name).toLowerCase();
      const hasArgHint = !!(SLASH_ARG_HINTS[terminalType] ?? {})[only.name];
      if (label === query && !hasArgHint) { slashTokenRef.current = null; return []; }
    }
    return matches;
  }

  function openSessionHistory() {
    window.dispatchEvent(new CustomEvent("made:open-session-history", {
      detail: { terminalId, anchor: historyButton.current },
    }));
  }

  function clearCommand() {
    setValue("");
    setHistoryIdx(-1);
    draftRef.current = "";
    imgCycleRef.current = null;
    setGhostText("");
    setSlashMatches([]);
    setSlashSelectedIdx(0);
    setSlashScrollOffset(0);
    slashTokenRef.current = null;
  }

  function runHistoryCommand(text: string) {
    if (!isHistoryCommand(text, chat, ticketPane)) return false;
    clearCommand();
    openSessionHistory();
    return true;
  }

  function openCommandPanel(cmd: ChatCommand) {
    if (cmd.action === "send" || cmd.action === "live") return false;
    if (cmd.action === "references") {
      const file = cmd.name === "mention" || cmd.name === "add-dir";
      const trigger = file ? "@" : terminalType === "codex" ? "$" : "/";
      clearCommand();
      setValue(trigger);
      references.update(trigger, 1, file ? "Files" : "Skills");
      if (cmd.name !== "skills" && cmd.name !== "mention") references.review(cmd.name);
      requestAnimationFrame(() => {
        if (!isActiveRef.current || fullscreenModalOpen()) return;
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(1,1);
      });
      return true;
    }
    if (cmd.action === "model" || cmd.action === "permissions") {
      const button = composerRef.current?.querySelector<HTMLButtonElement>('[data-mc-command="' + cmd.action + '"]');
      if (!button || button.disabled) {
        setAttachmentError("Finish the current dialog before opening this picker.");
        return true;
      }
      if (button.getAttribute("aria-expanded") !== "true") button.click();
    } else {
      setCommandPanel(cmd);
    }
    clearCommand();
    setAttachmentError("");
    return true;
  }

  function selectSlashCommand(cmd: SlashCommand, openPanel = true) {
    const token = slashTokenRef.current;
    const insertion = "/" + cmd.name + " ";
    let newVal: string;
    let cursorAt: number;
    if (token) {
      // Splice into position — works mid-sentence
      newVal = value.slice(0, token.start) + insertion + value.slice(token.end);
      cursorAt = token.start + insertion.length;
    } else {
      newVal = insertion;
      cursorAt = insertion.length;
    }
    if (runHistoryCommand(newVal)) return;
    const action = chat && openPanel && !waiting && !localImages.length && !consoleSnippet &&
      chatCommand(terminalType, newVal, userSkills);
    if (action && openCommandPanel(action)) return;
    setValue(newVal);
    setHistoryIdx(-1);
    imgCycleRef.current = null;
    setSlashMatches([]);
    setSlashSelectedIdx(0); setSlashScrollOffset(0);
    slashTokenRef.current = null;
    updateGhost(newVal);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (ta) { ta.selectionStart = ta.selectionEnd = cursorAt; ta.focus(); }
    }, 0);
  }

  /**
   * Rows for the `@`-reference popup at `cursorPos`, or none.
   *
   * Three gates, each of which would otherwise produce a popup that lies: the
   * pane must be an agent that will read the expansion; the project's knowledge
   * must be attached and readable; and the note index must be resolved, because
   * offering the eight core refs while silently omitting every `@note/…` would
   * read as "this project has no notes".
   */
  function computeAtMatches(val: string, cursorPos: number): AtMatch[] {
    if (!isAgentPane || !knowledgeUsable) { atTokenRef.current = null; return []; }
    const token = findAtToken(val, cursorPos);
    if (!token || !isRefQueryPlausible(token.query)) { atTokenRef.current = null; return []; }

    const notes = getCachedNoteIndex(workingDir);
    if (!notes) {
      // Cold cache: resolve it for the next keystroke rather than opening a
      // popup that cannot complete note slugs. Deduped and cached inside, so
      // this is one list walk, not one per character.
      void warmNoteIndex(workingDir);
      atTokenRef.current = null;
      return [];
    }
    atTokenRef.current = { start: token.start, end: token.end };

    const query = token.query;
    let matches: AtMatch[];
    if (query.startsWith("note/")) {
      // Inside `note/`, match anywhere in the slug: people remember a word from
      // the title, not how the slug starts.
      const sub = query.slice("note/".length);
      matches = notes
        .filter((n) => !sub || n.slug.toLowerCase().includes(sub))
        .slice(0, AT_NOTE_LIMIT)
        .map((n) => ({ ref: `@note/${n.slug}`, description: n.title }));
    } else {
      const core = CORE_REFS.filter((r) => r.name.startsWith(query)).map((r) => ({
        ref: `@${r.name}`,
        description: r.description,
      }));
      const noteRows = notes
        .filter((n) => `note/${n.slug}`.toLowerCase().startsWith(query))
        .slice(0, AT_NOTE_LIMIT)
        .map((n) => ({ ref: `@note/${n.slug}`, description: n.title }));
      matches = [...core, ...noteRows];
    }

    // Auto-close on an exact reference, same as the slash popup: the token is
    // already complete, so the next Enter should send rather than re-select.
    if (matches.length === 1 && query !== "" && matches[0].ref.slice(1).toLowerCase() === query) {
      atTokenRef.current = null;
      return [];
    }
    return matches;
  }

  function selectAtRef(m: AtMatch) {
    const token = atTokenRef.current;
    const insertion = m.ref + " ";
    let newVal: string;
    let cursorAt: number;
    if (token) {
      newVal = value.slice(0, token.start) + insertion + value.slice(token.end);
      cursorAt = token.start + insertion.length;
    } else {
      newVal = insertion;
      cursorAt = insertion.length;
    }
    setValue(newVal);
    setHistoryIdx(-1);
    imgCycleRef.current = null;
    setAtMatches([]);
    setAtSelectedIdx(0); setAtScrollOffset(0);
    atTokenRef.current = null;
    updateGhost(newVal);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (ta) { ta.selectionStart = ta.selectionEnd = cursorAt; ta.focus(); }
    }, 0);
  }

  /** Drop the `@` popup without touching the slash popup's state. */
  function closeAtPopup() {
    setAtMatches([]);
    setAtSelectedIdx(0); setAtScrollOffset(0);
    atTokenRef.current = null;
  }

  /**
   * The context block for `refs`, or null when it could not be produced.
   *
   * Never throws and never outlives its deadline: a knowledge service that has
   * wedged must cost the user 1.5 seconds once, not their Enter key.
   *
   * Resolves but records NOTHING — the audit entry is written by the caller
   * once the prompt has actually gone out (`recordContext`). Recording here
   * asserted a delivery this function cannot know happened: the 1500ms deadline
   * abandons the wait, but nothing cancels the backend, so a late-completing
   * resolve logged "context supplied" for a prompt that was sent bare.
   */
  async function resolveRefsForSubmit(refs: string[]) {
    // The strip asked this exact question a moment ago; reusing its answer is
    // what keeps Enter instant on the common path. The reused package is no
    // staler than the preview the user was shown — bounded by PREVIEW_REUSE_MS
    // plus however long a backend change takes to reach this store.
    const reused = takeFreshRefPreview(terminalId, refs, knowledgeRevision);
    if (reused) return reused;
    return knowledgeApi.resolveRefs({
      projectPath: workingDir,
      refs,
      record: false,
      terminalId,
      agentKind: terminalType,
      timeoutMs: REF_EXPAND_TIMEOUT_MS,
    }).catch(() => null);
  }

  async function pastePrompt(outgoing: string) {
    if (!textareaRef.current?.isConnected) return false;
    if (docked || nativeInline) {
      const live = await read().catch(() => null);
      const modal = live && inspectDialog(live.lines, terminalType);
      if (!modal || !textareaRef.current?.isConnected || modal.kind !== "none") {
        if (chat && !modal) setAttachmentError("Couldn’t verify the CLI prompt. Your draft is still here.");
        return false;
      }
    }
    return state.paste(outgoing, write, read);
  }

  const libraryTarget = useRef({ sessionId, waiting, chat, localImages, consoleSnippet });
  libraryTarget.current = { sessionId, waiting, chat, localImages, consoleSnippet };

  async function applyLibraryPrompt(text: string, send: boolean, ref?: PromptRef) {
    const field = textareaRef.current;
    if (!field || !state.isCurrent() || !isActiveRef.current || !chat || submitInFlightRef.current)
      throw new Error("Return to the active chat to use this prompt.");
    if (queue.active || queueOwners.has(terminalId))
      throw new Error("This pane is running a list. Save the prompt for later.");
    const draft = field.value;
    if (send && !draft && !localImages.length && !consoleSnippet && !/^\s*\//.test(text)) {
      if (!await submit({ text, ref })) throw new Error("Wait for an idle agent or insert the prompt to review it.");
      requestAnimationFrame(() => {
        if (isActiveRef.current && state.isCurrent() && sessionId === libraryTarget.current.sessionId
            && field.isConnected && !fullscreenModalOpen()) field.focus({preventScroll:true});
      });
      return;
    }
    const combined = draft ? draft + "\n\n" + text : text;
    inserted.current = {text:combined.trim(), ref: draft ? undefined : ref};
    setValue(combined);
    setHistoryIdx(-1);
    setGhostText("");
    setSlashMatches([]);
    setAtMatches([]);
    draftRef.current = "";
    if (send) setAttachmentError("Inserted for review. Send from the composer when ready.");
    requestAnimationFrame(() => {
      if (!field.isConnected || field.value !== combined) return;
      field.focus();
      field.setSelectionRange(combined.length, combined.length);
      field.scrollTop = field.scrollHeight;
    });
  }

  function closeCommand() {
    setCommandPanel(null);
    requestAnimationFrame(() => {
      if (isActiveRef.current && !fullscreenModalOpen()) textareaRef.current?.focus({ preventScroll: true });
    });
  }

  async function openProviderControls(command: string, terminal = false) {
    const [name, ...args] = command.split(" ");
    const argument = args.join(" ");
    if (waiting || queue.active || submitInFlightRef.current || changes.isApplying() || !state.isCurrent()) return;
    const field = textareaRef.current;
    if (!field) return;
    submitInFlightRef.current = true;
    setCommandPanel(null);
    try {
      await runCliControl({ name, argument, action: "live" }, field.value, true, terminal);
    } finally { submitInFlightRef.current = false; }
  }

  async function runCliControl(cmd: ChatCommand, original: string, keepDraft = false, terminal = false) {
    const current = () => state.isCurrent() && !!textareaRef.current?.isConnected &&
      libraryTarget.current.chat && libraryTarget.current.sessionId === sessionId && !queueOwners.has(terminalId);
    const requested = cmd.name === "rename" ? cleanName(cmd.argument) : cmd.argument;
    const text = "/" + cmd.name + (requested ? " " + requested : "");
    setSendingCommand(true);
    setAttachmentError("");
    try {
      const result = await state.command(text, write, read, () => current() && textareaRef.current?.value === original);
      if (!current()) return;
      if (result.status !== "sent") {
        setAttachmentError(result.status === "busy" ? "The CLI is busy or has a draft. Your command is still here."
          : result.status === "failed" ? "The CLI could not receive this command."
          : "Submission wasn’t confirmed. Check the CLI input before retrying.");
        return;
      }
      // Provider-owned settings may include secrets. The user explicitly
      // opened these controls in Terminal. Do not copy their output to Chat.
      if (terminal) { showTerminal(); return; }
      if (cmd.action === "live") setCommandPanel({ ...cmd, before: result.before });
      if (cmd.name === "compact" && terminalType === "agy")
        compactRequest.current = { expires: Date.now() + 15000, count: compactCount };

      // An Enter write is not a receipt. A rename may be stored in the
      // CLI database without a message in the transcript or terminal.
      const attempts = cmd.name === "rename" ? [180, 400, 800, 1400] : [200];
      for (const delay of attempts) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!current()) return;
        const frame = await read().catch(() => null);
        if (!current()) return;
        const after = frame?.lines ?? [];
        const error = commandError(result.before, after);
        if (error) {
          setCommandPanel(null);
          setAttachmentError(error);
          return;
        }
        if (cmd.name !== "rename") break;
        let confirmed = renameConfirmed(terminalType, requested, result.before, after);
        if (!confirmed && sessionId) {
          const path = backend === "wsl" ? toWslPath(workingDir) : workingDir;
          let title = "";
          if (terminalType === "claude") {
            // Modern Claude writes custom-title events directly to the transcript.
            await readSessionContext(terminalType, sessionId, backend, serverId, path,
              (_, name) => { title = name ?? ""; });
          } else {
            const rows = await readSessionsIndex(path, backend, serverId, terminalType, sessionId, true);
            const row = rows.find(entry => entry.sessionId === sessionId && !entry.isSidechain);
            title = row?.customTitle || (terminalType === "agy" ? row?.summary : "") || "";
          }
          if (!current()) return;
          confirmed = !!title && cleanName(title) === requested;
        }
        if (confirmed) {
          if (sessionId) useAppStore.getState().renameProjectSession(workingDir, sessionId, truncateSessionTitle(requested));
          notifyChat.current?.("Session renamed to " + requested);
          break;
        }
        if (delay === attempts[attempts.length - 1]) {
          setAttachmentError("The CLI hasn’t confirmed the new name. The command is still here.");
          return;
        }
      }
      if (!keepDraft && textareaRef.current?.value === original) clearCommand();
    } finally { setSendingCommand(false); }
  }

  async function submit(direct?: { text: string; ref?: PromptRef }) {
    if (queue.run?.pauseRequested || workPending(terminalId)) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const original = ta.value;
    let text = (direct?.text ?? original).trim();
    const staged = inserted.current?.text === text ? inserted.current : undefined;
    const source = direct ? direct.ref : staged?.ref;
    if (queue.active && (direct || staged)) {
      setAttachmentError("A prompt list is running. This saved prompt was kept out of its notes.");
      return;
    }
    if (submitInFlightRef.current || changes.isApplying() || (!queue.active && runHistoryCommand(text))) return;
    const control = chat && !queue.active && !direct && chatCommand(terminalType, text, userSkills);
    if (control && (localImages.length || consoleSnippet)) {
      setAttachmentError("Remove attachments before running a slash command.");
      return;
    }
    if (control && !waiting && openCommandPanel(control)) return;
    if ((!text && (!docked || !localImages.length)) || !state.ready || (waiting && !queue.active)) return;
    // One submit at a time. Everything below can suspend — image upload,
    // reference resolution — while the text stays in the textarea, so a second
    // Enter in that window re-read it and handed the CLI the same prompt twice.
    // The flag goes up AFTER the empty check so pressing Enter on an empty
    // composer stays the no-op it has always been.
    submitInFlightRef.current = true;
    setSubmitting(true);
    try {
      if (control) {
        await runCliControl(control, original);
        return;
      }
      let attachments: ChatImage[] = [];
      // Resolve attached images: replace [Img N] labels with actual file paths
      // so CLIs (Claude, Codex, Antigravity) can read the image files. For remote
      // SSH terminals, resolveImagePath uploads the bytes and returns a remote
      // /tmp/made/... path; null means upload failed and the image is dropped
      // from the prompt (an error toast is shown by resolveImagePath).
      if (localImages.length > 0) {
        const storeImages = useClipboardImageStore.getState().images;
        const imageNumberFor = (winPath: string) => {
          const idx = storeImages.findIndex((im) => im.winPath === winPath);
          return idx >= 0 ? idx + 1 : storeImages.length + 1;
        };

        const resolvedEntries = await Promise.all(
          localImages.map(async (img) => ({
            img,
            filePath: await resolveImagePath(img.winPath, "clipboard", terminalId),
          }))
        );
        const resolvedImages = resolvedEntries.filter(
          (e): e is { img: Attachment; filePath: string } => e.filePath !== null
        );
        if (hasPills) {
          if (resolvedImages.length !== localImages.length) {
            setAttachmentError("An image could not be uploaded. Retry or remove it before sending.");
            return;
          }
          text = replaceMarkers(text, localImages, index => resolvedImages[index].filePath);
          resolvedImages.forEach(({ img, filePath }, i) => {
            if (img.marker) registerImageMask(terminalId, filePath, i + 1);
          });
        }

        attachments = resolvedImages.map(({ img, filePath }) => ({
          path: filePath, localPath: img.winPath, dataUri: img.dataUri, capture: img.source !== "external",
        }));

        // Legacy inline attachments use clipboard [Img N] labels.
        const inline = resolvedImages.filter(({ img }) => !img.marker);
        for (const { img, filePath } of inline) {
          const label = getImageLabel(img.winPath);
          if (text.includes(label)) {
            text = text.split(label).join(filePath);
            registerImageMask(terminalId, filePath, imageNumberFor(img.winPath));
          }
        }

        // Append file paths for attached images not yet referenced in text
        const unreferenced = inline.filter(
          ({ filePath }) => !text.includes(filePath)
        );
        if (unreferenced.length > 0) {
          text =
            text + " " + unreferenced.map(({ filePath }) => filePath).join(" ");
          for (const { img, filePath } of unreferenced) {
            registerImageMask(terminalId, filePath, imageNumberFor(img.winPath));
          }
        }

        // Strip any [Img N] labels left over from images that failed to upload
        // — leaving raw labels would send "[Img 2]" to the CLI as if it were the
        // user's text, which is just noise.
        const failedImages = resolvedEntries
          .filter((e) => e.filePath === null)
          .map((e) => e.img);
        for (const img of failedImages) {
          const label = getImageLabel(img.winPath);
          text = text.split(label).join("").replace(/\s{2,}/g, " ").trim();
        }
      }
      // Expand console snippet placeholder into formatted text
      if (consoleSnippet) {
        // Strip the visual space around the tag, then expand
        const expansion = "\n\n" + consoleSnippet.formatted + "\n\n";
        const tag = consoleSnippet.tag;
        if (text.includes(tag + " ")) {
          text = text.replace(tag + " ", expansion);
        } else if (text.includes(" " + tag)) {
          text = text.replace(" " + tag, expansion);
        } else {
          text = text.replace(tag, expansion);
        }
        setConsoleSnippet(null);
        consoleTagRef.current = null;
        useBrowserConsoleStore.getState().clearSelection();
      }
      // Knowledge @-references: the documents they name are APPENDED below the
      // prompt, which is why `text` and `outgoing` stay separate from here on.
      // The user's own words are never rewritten, and history keeps what they
      // typed — pressing Up should return a prompt, not several KB of memory.
      let outgoing = text;
      /** Sources actually appended, recorded only once the prompt has gone out. */
      let supplied: { entityId: string; revision: number }[] | null = null;
      if (!queue.active && isAgentPane && knowledgeUsable) {
        const refs = extractRefs(text);
        if (refs.length > 0) {
          const pkg = await resolveRefsForSubmit(refs);
          if (pkg?.renderedPromptContext) {
            outgoing = text + "\n\n" + pkg.renderedPromptContext;
            supplied = pkg.sources.map((s) => ({ entityId: s.entityId, revision: s.revision }));
          } else {
            // Sending the prompt as typed is the right failure: the agent gets a
            // question it can still answer. Saying so is what stops the user
            // assuming it was given context it never received. Raised through the
            // store because this submit may also be closing the composer.
            useKnowledgeStore.getState().raiseRefFallback();
          }
        }
      }
      if (!text.trim()) return;
      if (queue.active) {
        // The queue owns PTY input. Save the note first, even if a dialog
        // is open, and let the driver deliver it in the right turn.
        try {
          if (!queue.addNote(text)) return;
          setAttachmentError("");
        } catch (e) {
          setAttachmentError(e instanceof Error ? e.message : "Could not save your note.");
          return;
        }
      } else if (direct) {
        const current = () => {
          const live = libraryTarget.current;
          return state.isCurrent() && sessionId === live.sessionId && isActiveRef.current
            && live.chat && !live.waiting && !live.localImages.length && !live.consoleSnippet
            && !queueOwners.has(terminalId) && ta.isConnected && !ta.value && !state.isPasting();
        };
        const delivery = await deliver(terminalType, outgoing, {current, write, read});
        if (delivery !== "sent") {
          throw new Error(delivery === "busy" ? "The agent input is busy. Insert the prompt to review it."
            : "Could not confirm submission. Check Terminal before trying again.");
        }
      } else if (!await pastePrompt(outgoing)) return;
      if (docked && !queue.active) {
        compactRequest.current = terminalType === "agy" && /^\/compact(?:\s|$)/i.test(text)
          ? { expires: Date.now() + 120000, count: compactCount } : null;
        if (!/^\/(?:clear|new|compact)(?:\s|$)/i.test(text) && !(terminalType === "claude" && text === "/reset")) {
          setSent({ text, sessionId, at: Date.now(), images: attachments });
        } else setSent(null);
        if (attachments.length) {
          // Keep the wire-to-local mapping across the first session id
          // assignment, without retaining full-size image bytes in history.
          const paths = attachments.map(({ path, localPath, capture }) => ({ path, localPath, capture }));
          setSentImages(old => [...new Map([...old, ...paths].map(image => [image.path, image])).values()]);
        }
      }
      // Reusing a prompt must never silently reattach a temporary file or
      // send a local image path to a different project.
      const authored = attachments.length ? displayMessage({ role: "user", text }, attachments).text : text;
      if (authored) addPromptHistory(terminalId, authored);
      if (!queue.active) {
        if (isAgentPane && authored)
          recordPrompt(library, { terminalId, terminalType, sessionId, workingDir, serverId }, authored, source);
        onSubmit(text);
      }
      inserted.current = undefined;
      if (staged || direct) setAttachmentError("");
      // The prompt is out. NOW the ledger can honestly say what went with it —
      // the revisions from the package that was actually appended, not a fresh
      // resolution of whatever the graph holds a moment later.
      if (supplied && supplied.length > 0) {
        void knowledgeApi
          .recordContext({
            projectPath: workingDir,
            entityIds: supplied,
            terminalId,
            agentKind: terminalType,
          })
          .catch(() => {});
      }
      if (direct || ta.value !== original) return true;
      setLocalImages([]);
      setValue("");
      setHistoryIdx(-1);
      draftRef.current = "";
      // Mark the old prompt line so the scan skips it (it'll be echoed as
      // command history). Don't reset promptLineIdxRef to -1 — that causes
      // the composer to vanish entirely in some CLIs (e.g. Antigravity).
      submittedLineIdxRef.current = promptLineIdxRef.current;
      setPlaceholder(randomPlaceholder());
      if (alwaysVisible) {
        setTimeout(() => textareaRef.current?.focus(), 30);
      } else {
        onClose();
      }
      return true;
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
  }

  function copySelection(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const ta = e.currentTarget;
    const selected = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (!markerRanges(selected).length) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", labeledDraft(selected, localImages));
    if (e.type === "cut") {
      const text = ta.value.slice(0, ta.selectionStart) + ta.value.slice(ta.selectionEnd);
      editAttachments(text, ta.selectionStart, visibleFiles(localImages, text));
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    const field = textareaRef.current;
    if (e.nativeEvent.isComposing || (docked && references.keyDown(e))) return;
    if (decorated && field && field.selectionStart === field.selectionEnd && !e.nativeEvent.isComposing) {
      const pos = field.selectionStart;
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const step = e.key === "ArrowLeft" ? -1 : 1;
        const { start } = snapSelection(value, pos + step, pos + step, step, marks);
        if (start !== pos + step) {
          e.preventDefault();
          field.setSelectionRange(start, start);
          return;
        }
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        const range = [...markerRanges(value), ...marks].find(({ from, to }) => e.key === "Backspace"
          ? pos === to || (pos === to + 1 && value[to] === " ")
          : pos === from);
        if (range && "kind" in range) {
          e.preventDefault();
          const edit = removeMarker(value, range.token, pos, range.from);
          editAttachments(edit.text, edit.caret, localImages);
          return;
        }
        const file = range && localImages.find(item => item.marker === range.token);
        if (file) { e.preventDefault(); detachImage(file); return; }
      }
    }
    // Slash command popup: intercept arrows, Tab, Enter, Escape when popup is open
    if (!docked && slashMatches.length > 0) {
      if (e.key === "ArrowDown" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setSlashSelectedIdx((prev) => {
          const next = (prev + 1) % slashMatches.length;
          setSlashScrollOffset((off) => {
            if (next === 0) return 0; // wrapped to top
            if (next >= off + SLASH_VISIBLE) return next - SLASH_VISIBLE + 1;
            return off;
          });
          return next;
        });
        return;
      }
      if (e.key === "ArrowUp" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setSlashSelectedIdx((prev) => {
          const next = (prev - 1 + slashMatches.length) % slashMatches.length;
          setSlashScrollOffset((off) => {
            if (next === slashMatches.length - 1) return Math.max(0, slashMatches.length - SLASH_VISIBLE); // wrapped to bottom
            if (next < off) return next;
            return off;
          });
          return next;
        });
        return;
      }
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        selectSlashCommand(slashMatches[slashSelectedIdx], false);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const cmd = slashMatches[slashSelectedIdx];
        const token = slashTokenRef.current;
        const typedQuery = token ? value.slice(token.start + 1, token.end).toLowerCase() : "";
        const cmdLabel = (cmd.label ?? cmd.name).toLowerCase();
        const hasArgHint = !!(SLASH_ARG_HINTS[terminalType] ?? {})[cmd.name];
        // If user already typed the exact command name and it needs no argument,
        // close the popup and submit directly — no double-Enter needed.
        if (typedQuery === cmdLabel && !hasArgHint) {
          setSlashMatches([]);
          setSlashSelectedIdx(0); setSlashScrollOffset(0);
          slashTokenRef.current = null;
          submit();
        } else {
          selectSlashCommand(cmd);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashMatches([]);
        setSlashSelectedIdx(0); setSlashScrollOffset(0);
        return;
      }
    }
    // `@`-reference popup: same interception set as the slash popup above, and
    // deliberately placed after it — the two can never both be open, so the
    // order only decides which block is read first, not which one wins.
    if (!docked && atMatches.length > 0) {
      if (e.key === "ArrowDown" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setAtSelectedIdx((prev) => {
          const next = (prev + 1) % atMatches.length;
          setAtScrollOffset((off) => {
            if (next === 0) return 0; // wrapped to top
            if (next >= off + AT_VISIBLE) return next - AT_VISIBLE + 1;
            return off;
          });
          return next;
        });
        return;
      }
      if (e.key === "ArrowUp" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setAtSelectedIdx((prev) => {
          const next = (prev - 1 + atMatches.length) % atMatches.length;
          setAtScrollOffset((off) => {
            if (next === atMatches.length - 1) return Math.max(0, atMatches.length - AT_VISIBLE); // wrapped to bottom
            if (next < off) return next;
            return off;
          });
          return next;
        });
        return;
      }
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        selectAtRef(atMatches[atSelectedIdx]);
        return;
      }
      // Enter completes the reference — UNLESS the user has already typed one
      // in full, in which case it sends, exactly as the slash popup does.
      //
      // The auto-close in computeAtMatches only fires on a lone match, so a
      // slug that is a prefix of another ("auth" beside "oauth-flow") leaves
      // the popup open on a complete, correct token. Selecting row 0 there
      // rewrote the user's "@note/auth" into a DIFFERENT note and sent that —
      // so a fully-typed reference has to win over the ranking.
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const token = atTokenRef.current;
        const typed = token ? value.slice(token.start + 1, token.end).toLowerCase() : "";
        if (typed !== "" && atMatches.some((m) => m.ref.slice(1).toLowerCase() === typed)) {
          closeAtPopup();
          submit();
        } else {
          selectAtRef(atMatches[atSelectedIdx]);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeAtPopup();
        return;
      }
    }
    // Scroll-to-prompt: PgUp/PgDn jump between prompts (same behavior as terminal)
    if (!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      if (chat && (e.key === "PageUp" || e.key === "PageDown")) {
        const log = composerRef.current?.parentElement?.querySelector(".mc-scroll");
        if (log) {
          e.preventDefault();
          log.scrollBy(0, (e.key === "PageUp" ? -1 : 1) * log.clientHeight * 0.9);
        }
        return;
      }
      if (e.key === "PageUp") {
        e.preventDefault();
        scrollToPrompt();
        return;
      }
      if (e.key === "PageDown") {
        e.preventDefault();
        scrollToNextPrompt();
        return;
      }
    }
    // Ctrl+I — toggle composer off (even in always-visible mode)
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.key === "i" || e.key === "I")) {
      e.preventDefault();
      onClose();
      return;
    }
    // Ctrl+V — attach image if clipboard has one, otherwise default paste
    if ((e.ctrlKey || (docked && e.metaKey)) && !e.shiftKey && !e.altKey && (e.key === "v" || e.key === "V")) {
      const store = useClipboardImageStore.getState();
      // Only attach image if the most recent clipboard content is an image
      if (store.images.length > 0 && store.lastSeq === store.lastImageSeq) {
        e.preventDefault();
        const img = store.images[0];
        if (docked) { insertFiles([img]); return; }
        setLocalImages((prev) => {
          if (prev.some((i) => i.id === img.id)) return prev;
          return [...prev, img];
        });
        return;
      }
      // Otherwise let default paste happen
      return;
    }
    // Ctrl+Backspace — custom word deletion that treats "/command" as a single unit
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === "Backspace") {
      const ta = textareaRef.current;
      if (!ta) return;
      const pos = ta.selectionStart;
      if (pos === 0 || (decorated && pos !== ta.selectionEnd)) return;
      const text = ta.value;
      let i = pos - 1;
      // Skip trailing whitespace
      while (i >= 0 && /\s/.test(text[i])) i--;
      // Skip word characters (stop at whitespace or /)
      while (i >= 0 && !/\s/.test(text[i]) && text[i] !== "/") i--;
      // If we landed on "/" preceded by start-of-string or whitespace, delete it too
      if (i >= 0 && text[i] === "/" && (i === 0 || /\s/.test(text[i - 1]))) {
        i--;
      }
      const deleteFrom = decorated ? snapSelection(text, i + 1, pos, 0, marks).start : i + 1;
      if (deleteFrom < pos) {
        e.preventDefault();
        const newVal = text.slice(0, deleteFrom) + text.slice(pos);
        setValue(newVal);
        setHistoryIdx(-1);
        imgCycleRef.current = null;
        updateGhost(newVal);
        if (docked) references.update(newVal, deleteFrom);
        const matches = computeSlashMatches(newVal, deleteFrom);
        setSlashMatches(matches);
        setSlashSelectedIdx(0); setSlashScrollOffset(0);
        // Deleting back through an "@" token must move its popup with it —
        // a popup left open here would hold a token range into text that no
        // longer exists, and selecting a row would splice at the wrong offset.
        const atM = computeAtMatches(newVal, deleteFrom);
        setAtMatches(atM);
        setAtSelectedIdx(0); setAtScrollOffset(0);
        setTimeout(() => { ta.selectionStart = ta.selectionEnd = deleteFrom; }, 0);
      }
      return;
    }
    // Leave Tab to the browser so the permission card is keyboard reachable.
    // Escape and Shift+Tab would otherwise affect the underlying CLI menu.
    if (chat && (waiting || codexQuestion) && (e.key === "Escape" || e.key === "Tab")) return;
    // ESC — forward to terminal (cancel Claude operation)
    if (e.key === "Escape") {
      e.preventDefault();
      write("\x1b");
      return;
    }
    // Up arrow — navigate to previous prompt in history (only when cursor is on first line)
    if (e.key === "ArrowUp" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      // Skip if hidden or just re-shown (prevents accidental triggers during interactive dialogue)
      if (hiddenRef.current || Date.now() - showTimeRef.current < 300) return;
      const ta = textareaRef.current;
      const cursorOnFirstLine = !ta || !ta.value.substring(0, ta.selectionStart).includes("\n");
      if (!cursorOnFirstLine) return; // let textarea handle cursor movement
      if (promptHistory.length === 0) return;
      e.preventDefault();
      const newIdx = historyIdx + 1;
      if (newIdx >= promptHistory.length) return; // already at oldest
      if (historyIdx === -1) draftRef.current = value; // save current draft
      setHistoryIdx(newIdx);
      setValue(promptHistory[newIdx]);
      return;
    }
    // Down arrow — navigate to next (newer) prompt or back to draft (only when cursor is on last line)
    if (e.key === "ArrowDown" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      // Skip if hidden or just re-shown (prevents accidental triggers during interactive dialogue)
      if (hiddenRef.current || Date.now() - showTimeRef.current < 300) return;
      const ta = textareaRef.current;
      const cursorOnLastLine = !ta || !ta.value.substring(ta.selectionEnd).includes("\n");
      if (!cursorOnLastLine) return; // let textarea handle cursor movement
      if (historyIdx < 0) return; // already at draft
      e.preventDefault();
      const newIdx = historyIdx - 1;
      if (newIdx < 0) {
        setHistoryIdx(-1);
        setValue(draftRef.current);
      } else {
        setHistoryIdx(newIdx);
        setValue(promptHistory[newIdx]);
      }
      return;
    }
    // Shift+Tab — forward to terminal (e.g. mode toggle in Claude) but keep focus
    if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      write("\x1b[Z");
      return;
    }
    // Tab — autocomplete [Img N] from "im"/"img" trigger, or cycle (replace) to next image
    if (e.key === "Tab" && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      const ta = textareaRef.current;
      if (!ta) return;
      const text = ta.value;
      const clipStore = useClipboardImageStore.getState();
      const imageCount = Math.min(clipStore.images.length, 3);

      if (imageCount > 0 && docked) {
        const cycle = imgCycleRef.current;
        const suffix = cycle?.marker && text.endsWith(cycle.marker + " ") ? cycle.marker + " " : "";
        const trigger = suffix || (text.endsWith("img") ? "img" : text.endsWith("im") ? "im" : "");
        if (trigger) {
          e.preventDefault();
          const from = text.length - trigger.length;
          const start = suffix && cycle ? cycle.num : 0;
          for (let i = 0; i < imageCount; i++) {
            const index = (start + i) % imageCount;
            const candidate = clipStore.images[index];
            if (localImages.some(img => img.winPath === candidate.winPath && img.marker !== cycle?.marker)) continue;
            insertFiles([candidate], { from, num: index + 1 });
            break;
          }
          return;
        }
      } else if (imageCount > 0) {
        // Cycling — replace current [Img N] with [Img next]
        if (imgCycleRef.current) {
          const prevLabel = `[Img ${imgCycleRef.current.num}]`;
          const nextNum = (imgCycleRef.current.num % imageCount) + 1;
          const nextLabel = `[Img ${nextNum}]`;
          if (text.endsWith(prevLabel)) {
            e.preventDefault();
            const newText = text.slice(0, -prevLabel.length) + nextLabel;
            imgCycleRef.current = { num: nextNum };
            setValue(newText);
            setGhostText("");
            // Swap composer thumbnail: remove old, add new
            const oldNum = nextNum === 1 ? imageCount : nextNum - 1;
            const oldImg = clipStore.images[oldNum - 1];
            const newImg = clipStore.images[nextNum - 1];
            setLocalImages((prev) => {
              let updated = oldImg ? prev.filter((i) => i.id !== oldImg.id) : prev;
              if (newImg && !updated.some((i) => i.id === newImg.id)) {
                updated = [...updated, newImg];
              }
              return updated;
            });
            return;
          }
        }

        // First TAB — "im" or "img" trigger → erase trigger, insert [Img 1]
        const triggerLen = text.endsWith("img") ? 3 : text.endsWith("im") ? 2 : 0;
        if (triggerLen > 0) {
          e.preventDefault();
          const label = "[Img 1]";
          const newText = text.slice(0, -triggerLen) + label;
          imgCycleRef.current = { num: 1 };
          setValue(newText);
          setGhostText("");
          const img = clipStore.images[0];
          if (img) {
            setLocalImages((prev) => {
              if (prev.some((i) => i.id === img.id)) return prev;
              return [...prev, img];
            });
          }
          return;
        }
      }

      // CLI autocomplete — accept suggestion into textarea only (sent on Enter via onSubmit)
      if (cliSuggestion) {
        e.preventDefault();
        setValue(value + cliSuggestion);
        setCliSuggestion("");
        return;
      }

      // Placeholder ghost — accept the rotating placeholder suggestion (strip trailing "...", add space)
      if (!docked && !value && placeholder) {
        e.preventDefault();
        setValue(placeholder.replace(/\.\.\.$/, "") + " ");
        return;
      }

      // No match — let default Tab behavior happen
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }
  }

  // Compute ghost text for "im"/"img" autocomplete
  // Returns the next available image number (skips already-referenced images)
  function nextAvailableImageNum(text: string): number | null {
    const images = useClipboardImageStore.getState().images;
    if (images.length === 0) return null;
    for (let i = 0; i < images.length; i++) {
      if (docked) {
        if (i >= 3) break;
        if (!localImages.some(img => img.winPath === images[i].winPath)) return i + 1;
      } else if (!text.includes(`[Img ${i + 1}]`)) return i + 1;
    }
    return null;
  }

  function updateGhost(text: string) {
    const num = nextAvailableImageNum(text);
    if (num === null) { setGhostText(""); return; }
    if (text.endsWith("img")) {
      setGhostText(` ${num}]`);
    } else if (text.endsWith("im")) {
      setGhostText(`g ${num}]`);
    } else {
      setGhostText("");
    }
  }

  // Image ghost text takes priority over CLI suggestion
  // Image ghost text works with any value; CLI suggestion only when textarea is empty
  const effectiveGhost = ghostText || (!value ? cliSuggestion : "");

  // Slash command inline ghost suffix (opt-in setting): remainder of top match name after what's typed
  const slashGhostSuffix = (() => {
    if (!slashGhostEnabled || slashMatches.length === 0 || !slashTokenRef.current) return "";
    const top = slashMatches[slashSelectedIdx] ?? slashMatches[0];
    const token = slashTokenRef.current;
    const typed = value.slice(token.start + 1, token.end); // text after "/"
    return (top.label ?? top.name).slice(typed.length);
  })();

  // Argument hint ghost: shown after a completed "/<cmd> " token.
  // e.g. "some text /rename " → shows "[name]". Disappears as user types argument.
  const argHintGhost = (() => {
    const ta = textareaRef.current;
    if (!ta) return "";
    const cursor = ta.selectionStart ?? value.length;
    // Look for "/<cmd> " ending exactly at cursor
    const before = value.slice(0, cursor);
    const m = before.match(/(?:^|\s)\/([a-z][\w-]*) $/);
    if (!m) return "";
    return (SLASH_ARG_HINTS[terminalType] ?? {})[m[1]] ?? "";
  })();

  // Build set of all known command names for highlighting completed commands in the textarea
  const knownCommandNames = (() => {
    const names = new Set<string>();
    for (const c of (SLASH_COMMANDS[terminalType] ?? [])) names.add(c.name);
    for (const c of userSkills) names.add(c.name);
    return names;
  })();

  // Segment the value into normal text and recognized slash command tokens for coloring.
  // A command token is "/<name>" at start-of-string or after whitespace, followed by whitespace or end.
  const styledSegments = (() => {
    if (!value || knownCommandNames.size === 0) return null;
    const segments: Array<{ text: string; isCmd: boolean }> = [];
    let i = 0;
    let hasCmd = false;
    while (i < value.length) {
      if (value[i] === "/" && (i === 0 || /\s/.test(value[i - 1]))) {
        let found = false;
        for (const name of knownCommandNames) {
          if (value.startsWith(name, i + 1) &&
              (i + 1 + name.length >= value.length || /\s/.test(value[i + 1 + name.length]))) {
            const cmdText = "/" + name;
            segments.push({ text: cmdText, isCmd: true });
            i += cmdText.length;
            hasCmd = true;
            found = true;
            break;
          }
        }
        if (!found) {
          // Collect as normal text
          let j = i + 1;
          while (j < value.length && !(value[j] === "/" && (j === 0 || /\s/.test(value[j - 1])))) j++;
          segments.push({ text: value.slice(i, j), isCmd: false });
          i = j;
        }
      } else {
        let j = i + 1;
        while (j < value.length && !(value[j] === "/" && /\s/.test(value[j - 1]))) j++;
        segments.push({ text: value.slice(i, j), isCmd: false });
        i = j;
      }
    }
    return hasCmd ? segments : null;
  })();

  const hasArrows = value.includes("->") || value.includes("<-");

  const useCard = terminalType === "codex" || terminalType === "agy";
  const isAntigravity = terminalType === "agy";
  const isCodex = terminalType === "codex";

  void (isCodex); // used by cardLeft/cardRight/cardPadding below
  const cardLeft = isCodex ? 7 : isAntigravity ? 8 : 0;
  const cardRight = isCodex ? 11 : isAntigravity ? 10 : 14;
  const cardPadding = isCodex
    ? `${Math.round((cellHeight + 12) / 2)}px 10px ${Math.round((cellHeight + 12) / 2) - 1}px`
    : isAntigravity
      ? `${Math.round((cellHeight * 0.4 + 6) / 2) - 2}px 10px ${Math.round((cellHeight * 0.4 + 6) / 2)}px`
      : "3px 10px";

  // All modes: position the composer so its top edge aligns with the prompt row.
  // The composer always starts at the prompt and grows downward naturally.
  // Mode differences (up vs down vs scroll) only affect textarea height behavior
  // and whether paddingBottom is used — NOT the anchor position.
  // Per-CLI vertical nudge to align with each CLI's input prompt
  // Nudge derived from card padding formulas so it auto-scales with cellHeight.
  // Compensates for: card top-padding + border (1px) + textarea wrapper top (4px).
  // Claude composer height ≈ 6px padding + effectiveFontSize*1.4.
  // The overflow beyond one cellHeight goes downward into the statusbar.
  // Shift the composer up by the overflow amount so it goes into the prompt
  // line above (which the composer already covers).
  const actualFont = terminal?.options.fontSize ?? effectiveFontSize;
  const claudeComposerH = 6 + actualFont * 1.4;
  const claudeOverflow = cellHeight > 0 ? Math.max(0, claudeComposerH - cellHeight) : 0;
  const promptNudge = isCodex
    ? -(Math.round((cellHeight + 12) / 2) + 4)
    : isAntigravity
      ? -(Math.round((cellHeight * 0.4 + 6) / 2) + 2)
      : -(Math.round(claudeOverflow) - 3);
  const hasExtraTools = browserPreviewOpen || !!value.trim();
  const positionStyle: React.CSSProperties = {
    top: offset == null ? topOffset + promptNudge : Math.max(0, offset + promptNudge),
  };

  return (
    <>
    {signingIn && (
      <div className="mc-chat" style={{ display: "grid", placeItems: "center", padding: 18 }}>
        <button type="button" onClick={openSignIn}
          style={{ padding: "10px 18px", background: "#e5e5e5", color: "#171717", borderRadius: 9 }}>
          Continue sign-in
        </button>
      </div>
    )}
    {docked && !signingIn && <ComposerChat key={terminalId + terminalType} {...{ sessionId, expectTranscript, backend, terminalId, terminalType, context, state, workingDir, serverId, screen, read, write, sent }}
      hasHistory={live?.hasHistory} openHistory={ticketPane ? undefined : openSessionHistory}
      queue={queue} prepareChange={prepareChange} notifyChat={notifyChat} captureBrief={captureBrief}
      modelPending={!!changes.pending} observeModelWork={changes.observeWork}
      resumeLiveQuestion={() => {
        if (nativeId != null) void nativeTermScrollToBottom(nativeId).catch(() => {});
        else xterm?.scrollToBottom();
      }}
      manager={commandPanel?.action === "agents" ? commandPanel : undefined}
      manage={selected => setCommandPanel({ name: "agents", argument: "", action: "agents", selected })}
      toolsCommand={commandPanel?.action === "tools" ? commandPanel.name : undefined}
      closeManager={closeCommand} onControls={openProviderControls} controlsEnabled={!waiting && !queue.active && state.ready}
      draftPending={!!value.trim() || !!localImages.length || !!consoleSnippet}
      workBlocked={submitting || changes.applying || sendingCommand || signingIn || !!commandPanel}
      commandOpen={commandPanel?.action === "live"} visible={isTabActive && chat} openTerminal={showTerminal} setSent={setSent}
      sentImages={imageSession.current && imageSession.current !== mediaKey ? [] : sentImages} onImageCount={setImageCount} showImages={showImages} setShowImages={setShowImages}/>}
    <div
      ref={composerRef}
      data-composer={docked && !chat ? undefined : ""}
      data-terminal-id={terminalId}
      data-ctx-surface={docked ? "composer-chat" : undefined}
      className={docked ? "mc-dock" : undefined}
      onMouseDownCapture={e => {
        if (!isActive) onActivate();
        if (!docked || e.button !== 0 || !(e.target instanceof Element)) return;
        // Only the dock's own empty surfaces delegate a click. Leave native
        // text selection, popovers, buttons and their icons to their owners.
        const control = e.target.closest(
          "button, input, textarea, select, a, label, summary, [tabindex], [contenteditable], [data-mc-popup], [role=button]"
        );
        if (!e.currentTarget.contains(e.target) || e.currentTarget.contains(control)) return;
        e.preventDefault();
        const field = textareaRef.current;
        field?.focus({ preventScroll: true });
        if (field && field.selectionStart !== field.selectionEnd)
          field.setSelectionRange(field.selectionEnd, field.selectionEnd);
      }}
      style={signingIn || (docked && !chat) ? { display: "none" } : docked ? undefined : {
        position: "absolute",
        ...positionStyle,
        left: cardLeft,
        right: cardRight,
        zIndex: 20,
        backgroundColor: useCard ? lightenHex(terminalBg, 20) : terminalBg,
        padding: cardPadding,
        display: !visible ? "none" : "flex",
        alignItems: "center",
        gap: 8,
        ...(useCard
          ? {
              border: `1px solid ${hexToRgba(terminalCursor, 0.25)}`,
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 6px)",
              boxShadow: `0 2px 8px rgba(0,0,0,0.35), 0 0 0 1px rgba(0,0,0,0.15)`,
            }
          : {}),
      }}
      onClick={(e) => e.stopPropagation()}
      onWheel={(e) => {
        if (docked || e.ctrlKey) return; // let Ctrl+Scroll propagate for zoom
        if (terminal) terminal.scrollLines(e.deltaY > 0 ? 3 : -3);
      }}
    >
      {/* Slash command popup — appears above the composer */}
      {docked && references.ui}
      {!docked && slashMatches.length > 0 && (() => {
        const hasMore = slashMatches.length > SLASH_VISIBLE;
        const canScrollUp = slashScrollOffset > 0;
        const canScrollDown = slashScrollOffset + SLASH_VISIBLE < slashMatches.length;
        const visibleSlice = slashMatches.slice(slashScrollOffset, slashScrollOffset + SLASH_VISIBLE);
        return (
          <div data-mc-popup
            style={{
              position: "absolute",
              bottom: "100%",
              left: 0,
              right: 0,
              marginBottom: 4,
              backgroundColor: lightenHex(terminalBg, 18),
              border: `1px solid ${hexToRgba(terminalCursor, 0.2)}`,
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
              boxShadow: "0 -2px 10px rgba(0,0,0,0.4)",
              zIndex: 10,
              overflow: "hidden",
            }}
          >
            {visibleSlice.map((cmd, visIdx) => {
              const realIdx = slashScrollOffset + visIdx;
              return (
                <div
                  key={cmd.name + (cmd.label ?? "")}
                  onMouseDown={(e) => { e.preventDefault(); selectSlashCommand(cmd); }}
                  onMouseEnter={() => setSlashSelectedIdx(realIdx)}
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    gap: 10,
                    padding: "4px 10px",
                    cursor: "pointer",
                    backgroundColor: realIdx === slashSelectedIdx ? lightenHex(terminalBg, 36) : "transparent",
                  }}
                >
                  <span
                    style={{
                      fontFamily: fontStack,
                      fontSize: effectiveFontSize - 1,
                      minWidth: 90,
                      flexShrink: 0,
                    }}
                  >
                    {(() => {
                      const label = cmd.label ?? cmd.name;
                      const token = slashTokenRef.current;
                      const matchLen = token ? value.slice(token.start + 1, token.end).length : 0;
                      return (
                        <>
                          <span style={{ color: terminalCursor }}>/{label.slice(0, matchLen)}</span>
                          <span style={{ color: terminalFg, opacity: 0.5 }}>{label.slice(matchLen)}</span>
                        </>
                      );
                    })()}
                  </span>
                  <span
                    style={{
                      fontSize: effectiveFontSize - 2,
                      color: terminalFg,
                      opacity: 0.5,
                      overflow: "hidden",
                      whiteSpace: "nowrap",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {cmd.description}
                  </span>
                </div>
              );
            })}
            {/* Footer: arrows (only when scrollable) + page counter (always) */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "3px 10px 4px",
                fontSize: effectiveFontSize - 2,
                color: terminalFg,
                opacity: 0.45,
              }}
            >
              {hasMore && (
                <>
                  <span style={{ opacity: canScrollUp ? 1 : 0.3 }}>&#9650;</span>
                  <span style={{ opacity: canScrollDown ? 1 : 0.3 }}>&#9660;</span>
                </>
              )}
              <span style={{ marginLeft: hasMore ? 2 : 0 }}>
                ({slashSelectedIdx + 1}/{slashMatches.length})
              </span>
            </div>
          </div>
        );
      })()}
      {/* Knowledge @-reference popup — same surface as the slash popup, because
          it is the same gesture: name a thing, get it completed. */}
      {!docked && atMatches.length > 0 && (() => {
        const hasMore = atMatches.length > AT_VISIBLE;
        const canScrollUp = atScrollOffset > 0;
        const canScrollDown = atScrollOffset + AT_VISIBLE < atMatches.length;
        const visibleSlice = atMatches.slice(atScrollOffset, atScrollOffset + AT_VISIBLE);
        const token = atTokenRef.current;
        const typed = token ? value.slice(token.start + 1, token.end).toLowerCase() : "";
        return (
          <div data-mc-popup
            style={{
              position: "absolute",
              bottom: "100%",
              left: 0,
              right: 0,
              marginBottom: 4,
              backgroundColor: lightenHex(terminalBg, 18),
              border: `1px solid ${hexToRgba(terminalCursor, 0.2)}`,
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 5px)",
              boxShadow: "0 -2px 10px rgba(0,0,0,0.4)",
              zIndex: 10,
              overflow: "hidden",
            }}
          >
            {visibleSlice.map((m, visIdx) => {
              const realIdx = atScrollOffset + visIdx;
              const name = m.ref.slice(1);
              // Highlight what they typed WHEREVER it landed: inside `note/`
              // the match is a substring, not a prefix, and colouring the first
              // N characters there would point at the wrong letters.
              const hit = typed ? name.toLowerCase().indexOf(typed) : -1;
              return (
                <div
                  key={m.ref}
                  onMouseDown={(e) => { e.preventDefault(); selectAtRef(m); }}
                  onMouseEnter={() => setAtSelectedIdx(realIdx)}
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    gap: 10,
                    padding: "4px 10px",
                    cursor: "pointer",
                    backgroundColor: realIdx === atSelectedIdx ? lightenHex(terminalBg, 36) : "transparent",
                  }}
                >
                  <span
                    style={{
                      fontFamily: fontStack,
                      fontSize: effectiveFontSize - 1,
                      flexShrink: 0,
                      overflow: "hidden",
                      whiteSpace: "nowrap",
                      textOverflow: "ellipsis",
                    }}
                  >
                    <span style={{ color: terminalCursor }}>@</span>
                    {hit < 0 ? (
                      <span style={{ color: terminalFg, opacity: 0.5 }}>{name}</span>
                    ) : (
                      <>
                        <span style={{ color: terminalFg, opacity: 0.5 }}>{name.slice(0, hit)}</span>
                        <span style={{ color: terminalCursor }}>{name.slice(hit, hit + typed.length)}</span>
                        <span style={{ color: terminalFg, opacity: 0.5 }}>{name.slice(hit + typed.length)}</span>
                      </>
                    )}
                  </span>
                  <span
                    style={{
                      marginLeft: "auto",
                      textAlign: "right",
                      fontSize: effectiveFontSize - 2,
                      color: terminalFg,
                      opacity: 0.5,
                      overflow: "hidden",
                      whiteSpace: "nowrap",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {m.description}
                  </span>
                </div>
              );
            })}
            {/* Footer: arrows (only when scrollable) + page counter (always) */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "3px 10px 4px",
                fontSize: effectiveFontSize - 2,
                color: terminalFg,
                opacity: 0.45,
              }}
            >
              {hasMore && (
                <>
                  <span style={{ opacity: canScrollUp ? 1 : 0.3 }}>&#9650;</span>
                  <span style={{ opacity: canScrollDown ? 1 : 0.3 }}>&#9660;</span>
                </>
              )}
              <span style={{ marginLeft: hasMore ? 2 : 0 }}>
                ({atSelectedIdx + 1}/{atMatches.length})
              </span>
            </div>
          </div>
        );
      })()}
      {!docked && <FaAngleRight
        style={{
          color: terminalCursor,
          fontSize: effectiveFontSize,
          flexShrink: 0,
          opacity: 0.7,
          userSelect: "none",
          position: "relative",
          top: useCard ? 0 : -3,
          transform: "scale(1.2)",
        }}
      />}
      <div className={docked ? "mc-entry" : undefined} style={docked ? undefined : { flex: 1, position: "relative", minWidth: 0, top: isAntigravity ? 4 : isCodex ? 4 : 0 }}>
        <textarea
          aria-label="Message"
          placeholder={docked && !effectiveGhost ? (queue.run?.pauseRequested ? "Waiting for the agent to stop…"
            : queue.active ? "Add a note to this run…" : "Ask anything, @ or /") : undefined}
          ref={textareaRef}
          value={value}
          onChange={(e) => {
            let newVal = e.target.value;
            // Protect console tag + its adjacent space from deletion
            const tag = consoleTagRef.current;
            if (tag) {
              if (!newVal.includes(tag)) return;
              const idx = newVal.indexOf(tag);
              const hasSpaceAfter = newVal[idx + tag.length] === " ";
              const hasSpaceBefore = idx > 0 && newVal[idx - 1] === " ";
              const oldIdx = value.indexOf(tag);
              const hadSpaceAfter = value[oldIdx + tag.length] === " ";
              const hadSpaceBefore = oldIdx > 0 && value[oldIdx - 1] === " ";
              if ((hadSpaceAfter && !hasSpaceAfter) || (hadSpaceBefore && !hasSpaceBefore)) return;
              // Auto-insert space when user types directly before the tag
              if (idx > 0 && !hasSpaceBefore && newVal[idx - 1] !== " ") {
                newVal = newVal.slice(0, idx) + " " + newVal.slice(idx);
              }
            }
            setValue(newVal); setHistoryIdx(-1); imgCycleRef.current = null; updateGhost(newVal);
            const cursorPos = e.target.selectionStart ?? newVal.length;
            if (docked) references.update(newVal, cursorPos);
            const matches = computeSlashMatches(newVal, cursorPos);
            setSlashMatches(matches);
            setSlashSelectedIdx(0); setSlashScrollOffset(0);
            const atM = computeAtMatches(newVal, cursorPos);
            setAtMatches(atM);
            setAtSelectedIdx(0); setAtScrollOffset(0);
          }}
          onSelect={decorated ? e => {
            const ta = e.currentTarget;
            const { start, end } = snapSelection(ta.value, ta.selectionStart, ta.selectionEnd, 0, marks);
            if (start !== ta.selectionStart || end !== ta.selectionEnd)
              ta.setSelectionRange(start, end, ta.selectionDirection);
          } : undefined}
          onCut={hasPills ? copySelection : undefined}
          onCopy={hasPills ? copySelection : undefined}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            // Warm the note index while the user is still deciding what to
            // type: the `@` popup has to be right on its first painted frame,
            // and a list that arrives late pops open under their typing.
            if (isAgentPane && knowledgeUsable) void warmNoteIndex(workingDir);
            // Re-scan position on focus to correct any accumulated drift + unhide
            const result = scanPromptPosition();
            if (result) {
              setTopOffset(result.offset);
              setCellHeight(result.cellHeight);
              if (hiddenRef.current) {
                setHidden(false);
                hiddenRef.current = false;
              }
            }
          }}
          onBlur={() => { references.close(); setSlashMatches([]); setSlashSelectedIdx(0); setSlashScrollOffset(0); closeAtPopup(); }}
          onAuxClick={(e) => {
            if (e.button !== 1) return; // middle-click only
            e.preventDefault();
            navigator.clipboard.readText().then((text) => {
              if (!text) return;
              const ta = textareaRef.current;
              if (!ta) return;
              const start = ta.selectionStart;
              const end = ta.selectionEnd;
              const newVal = value.slice(0, start) + text + value.slice(end);
              setValue(newVal);
              const cursor = start + text.length;
              requestAnimationFrame(() => { ta.selectionStart = ta.selectionEnd = cursor; });
            }).catch(() => {});
          }}
          onWheel={(e) => {
            e.stopPropagation();
            // Forward wheel events to the terminal so scrolling works while composer has focus
            if (terminal) {
              terminal.scrollLines(e.deltaY > 0 ? 3 : -3);
            }
          }}
          rows={1}
          spellCheck={false}
          style={{
            width: "100%",
            backgroundColor: "transparent",
            color: decorated || (consoleTagRef.current && value.includes(consoleTagRef.current)) || styledSegments || hasArrows ? "transparent" : terminalFg,
            fontFamily: fontStack,
            fontSize: effectiveFontSize,
            lineHeight: 1.4,
            letterSpacing: docked ? "normal" : 1,
            border: "none",
            outline: "none",
            resize: "none",
            padding: 0,
            margin: 0,
            marginTop: 0,
            overflowY: composerExpansion === "scroll" ? "auto" : "hidden",
            overflowX: "hidden",
            caretColor: terminalCursor,
            opacity: promptifying ? 0.65 : 1,
          }}
        />
        {/* Console tag overlay — renders all text with the tag grayed out */}
        {!decorated && consoleTagRef.current && value.includes(consoleTagRef.current) && (() => {
          const tag = consoleTagRef.current!;
          const idx = value.indexOf(tag);
          const before = value.slice(0, idx);
          const after = value.slice(idx + tag.length);
          return (
            <div
              aria-hidden
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                pointerEvents: "none",
                fontFamily: fontStack,
                fontSize: effectiveFontSize,
                lineHeight: 1.4,
                letterSpacing: docked ? "normal" : 1,
                padding: 0,
                margin: 0,
                marginTop: 0,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              <span style={{ color: terminalFg }}>{renderWithArrows(before)}</span>
              <span style={{ color: terminalFg, opacity: 0.35 }}>{renderWithArrows(tag)}</span>
              <span style={{ color: terminalFg }}>{renderWithArrows(after)}</span>
            </div>
          );
        })()}
        {/* Slash command color overlay — renders completed commands in teal */}
        {!decorated && styledSegments && !(consoleTagRef.current && value.includes(consoleTagRef.current)) && (
          <div
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              pointerEvents: "none",
              fontFamily: fontStack,
              fontSize: effectiveFontSize,
              lineHeight: 1.4,
              letterSpacing: docked ? "normal" : 1,
              padding: 0,
              margin: 0,
              marginTop: 0,
                whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {styledSegments.map((seg, i) => (
              <span key={i} style={{ color: seg.isCmd ? "#5eead4" : terminalFg }}>{renderWithArrows(seg.text)}</span>
            ))}
          </div>
        )}
        {/* Arrow ligature overlay — renders -> as → when no other overlay is active */}
        {!decorated && hasArrows && !styledSegments && !(consoleTagRef.current && value.includes(consoleTagRef.current)) && (
          <div
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              pointerEvents: "none",
              fontFamily: fontStack,
              fontSize: effectiveFontSize,
              lineHeight: 1.4,
              letterSpacing: docked ? "normal" : 1,
              padding: 0,
              margin: 0,
              marginTop: 0,
                whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              color: terminalFg,
            }}
          >
            {renderWithArrows(value)}
          </div>
        )}
        {/* Ghost text overlay — shows image autocomplete, CLI suggestion, slash command ghost, or arg hint */}
        {(effectiveGhost || slashGhostSuffix || argHintGhost) && (
          <div
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: value ? 0 : 10,
              right: 0,
              pointerEvents: "none",
              fontFamily: fontStack,
              fontSize: effectiveFontSize,
              lineHeight: 1.4,
              letterSpacing: docked ? "normal" : 1,
              padding: 0,
              margin: 0,
              marginTop: 0,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              color: "transparent",
            }}
          >
            {/* Invisible real text to push ghost to the right position */}
            <span>{value}</span>
            {effectiveGhost && <span style={{ color: terminalFg, opacity: 0.35 }}>{effectiveGhost}</span>}
            {slashGhostSuffix && <span style={{ color: terminalFg, opacity: 0.35 }}>{slashGhostSuffix}</span>}
            {argHintGhost && <span style={{ color: terminalFg, opacity: 0.35 }}>{argHintGhost}</span>}
          </div>
        )}
        {decorated && <ComposerImagePills references={marks} field={textareaRef} text={value} files={localImages}
          commands={knownCommandNames} consoleTag={consoleTagRef.current}/>}
        {/* Custom placeholder overlay — offset from cursor to prevent overlap */}
        {!docked && !value && !effectiveGhost && !slashGhostSuffix && !argHintGhost && (
          <div
            aria-hidden
            style={{
              position: "absolute",
              top: 0,
              left: 10,
              right: 0,
              pointerEvents: "none",
              fontFamily: fontStack,
              fontSize: effectiveFontSize,
              lineHeight: 1.4,
              letterSpacing: docked ? "normal" : 1,
              padding: 0,
              margin: 0,
              marginTop: 0,
              whiteSpace: "nowrap",
              overflow: "hidden",
              color: terminalFg,
              opacity: 0.3,
            }}
          >
            {placeholder}
          </div>
        )}
        {/* What the references in this prompt will add to it, before Enter.
            Renders nothing until the prompt actually names one. */}
        {isAgentPane && !!workingDir && (
          <KnowledgeRefStrip
            value={value}
            workingDir={workingDir}
            terminalId={terminalId}
            color={terminalFg}
            fontSize={effectiveFontSize}
          />
        )}
      </div>
      {docked && localImages.length > 0 && <div className="mc-attachments">
        {localImages.map((img, i) => <div key={img.id} onContextMenu={e => {
          e.preventDefault(); e.stopPropagation();
          setImgCtxMenu({ x: e.clientX, y: e.clientY, imgId: img.id });
        }}>
          <button aria-label={"Preview image " + (i + 1)} onClick={() => setPreviewImage(img)}>
            <img src={img.dataUri} alt=""/><span>#{i + 1}</span>
          </button>
          <button aria-label="Remove image" onClick={() => detachImage(img)}>×</button>
        </div>)}
      </div>}
      {/* Attached image thumbnails */}
      {!docked && localImages.map((img, i) => (
          <div
            key={img.id}
            onClick={() => setLocalImages((prev) => prev.filter((im) => im.id !== img.id))}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setImgCtxMenu({ x: e.clientX, y: e.clientY, imgId: img.id });
            }}
            style={{
              position: "relative",
              top: useCard ? 0 : -5,
              width: 26,
              height: 26,
              borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
              overflow: "hidden",
              cursor: "pointer",
              border: `1px solid ${terminalCursor}`,
              flexShrink: 0,
            }}
            data-tooltip={`Image ${i + 1} attached`}
            data-tooltip-hint="Click to remove · right-click for options"
          >
            <img
              src={img.dataUri}
              alt={`Image ${i + 1}`}
              style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
            />
            {/* Number badge (top-left) */}
            <div
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: 8,
                height: 8,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: terminalCursor,
                borderBottomRightRadius: 2,
                fontSize: "calc(var(--ezy-font-scale, 1) * 6px)",
                fontWeight: 700,
                color: "#fff",
                lineHeight: 1,
              }}
            >
              {i + 1}
            </div>
            {/* View full image button (top-right) */}
            <div
              onClick={(e) => {
                e.stopPropagation();
                setPreviewImage({ dataUri: img.dataUri, winPath: img.winPath });
              }}
              style={{
                position: "absolute",
                top: 0,
                right: 0,
                width: 14,
                height: 14,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "rgba(0,0,0,0.6)",
                borderBottomLeftRadius: 3,
                opacity: 0,
                transition: "opacity 120ms ease",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
              onMouseLeave={(e) => { e.currentTarget.style.opacity = "0"; }}
            >
              <FaExpand size={8} color="white" />
            </div>
          </div>
        ))}
      <div className={docked ? "mc-extra" : undefined}
        style={{ display: docked ? (tools && hasExtraTools ? "flex" : "none") : "contents" }}>
      {docked && <span>Prompt tools</span>}
      {/* Error Debug button — auto-collects error entries */}
      {browserPreviewOpen && autoDebug && consoleErrorCount > 0 && (
        <div
          tabIndex={0}
          onClick={insertErrorDebug}
          style={{
            flexShrink: 0,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            gap: 4,
            padding: "2px 6px",
            borderRadius: "calc(var(--ezy-radius-scale, 1) * 4px)",
            backgroundColor: "#dc2626",
            color: "#fff",
            fontSize: "calc(var(--ezy-font-scale, 1) * 11px)",
            fontWeight: 600,
            fontVariantNumeric: "tabular-nums",
            transition: "opacity 120ms ease",
            opacity: 0.9,
            position: "relative",
            top: useCard ? 0 : -3,
          }}
          onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
          onMouseLeave={(e) => { e.currentTarget.style.opacity = "0.9"; }}
          data-tooltip={`Insert ${consoleErrorCount} console error${consoleErrorCount > 1 ? "s" : ""} into prompt`}
        >
          <FaBug size={10} color="#fff" />
          {consoleErrorCount}
        </div>
      )}
      {/* Console insert button — only visible when browser preview is open */}
      {browserPreviewOpen && (
        <div
          tabIndex={0}
          onClick={() => {
            const store = useBrowserConsoleStore.getState();
            if (store.selectMode) {
              // Exit select mode — remove only the tag (+ adjacent space) from textarea
              store.setSelectMode(false);
              const tag = consoleTagRef.current;
              if (tag) {
                setValue((prev) => prev.replace(tag + " ", "").replace(" " + tag, "").replace(tag, "").trim());
              }
              setConsoleSnippet(null);
              consoleTagRef.current = null;
            } else {
              store.setRequestOpenConsole(true);
              store.setSelectMode(true);
            }
          }}
          style={{
            flexShrink: 0,
            marginTop: 0,
            cursor: "pointer",
            opacity: consoleSelectMode ? 1 : consoleEntryCount > 0 ? 0.6 : 0.2,
            transition: "opacity 120ms ease",
            position: "relative",
            top: useCard ? 0 : -3,
          }}
          onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
          onMouseLeave={(e) => {
            e.currentTarget.style.opacity = consoleSelectMode ? "1" : consoleEntryCount > 0 ? "0.6" : "0.2";
          }}
          data-tooltip={consoleSelectMode ? "Done selecting" : "Select console entries to insert"}
        >
          <AiFillCode size={16} color={terminalCursor} />
        </div>
      )}
      {/* Copy / Clear — stacked vertically to save space */}
      {value.trim() && (
        <div style={{
          display: "flex",
          flexDirection: "column",
          gap: 5,
          flexShrink: 0,
          position: "relative",
          top: useCard ? 0 : -3,
        }}>
          <div
            tabIndex={0}
            onClick={() => {
              const text = textareaRef.current?.value;
              if (text) navigator.clipboard.writeText(labeledDraft(text, localImages)).catch(() => {});
            }}
            style={{
              cursor: "pointer",
              opacity: 0.4,
              transition: "opacity 120ms ease",
              lineHeight: 0,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
            onMouseLeave={(e) => { e.currentTarget.style.opacity = "0.4"; }}
           
          >
            <FaCopy size={10} color={terminalCursor} />
          </div>
          <div
            tabIndex={0}
            onClick={() => {
              const text = textareaRef.current?.value;
              if (!text?.trim()) return;
              clearedFiles.current = hasPills ? { text, files: localImages } : null;
              useUndoClearStore.getState().setClearedText(text);
              setValue("");
              setHistoryIdx(-1);
              draftRef.current = "";
              imgCycleRef.current = null;
              setGhostText("");
              setLocalImages([]);
              if (consoleSnippet) {
                setConsoleSnippet(null);
                consoleTagRef.current = null;
                useBrowserConsoleStore.getState().clearSelection();
              }
            }}
            style={{
              cursor: "pointer",
              opacity: 0.4,
              transition: "opacity 120ms ease",
              lineHeight: 0,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.opacity = "1"; }}
            onMouseLeave={(e) => { e.currentTarget.style.opacity = "0.4"; }}
            data-tooltip="Clear (Ctrl+Z to undo)"
          >
            <FaDeleteLeft size={11} color={terminalCursor} />
          </div>
        </div>
      )}
      </div>
      {docked && <PendingModel changes={changes}/>}
      <div className={docked ? "mc-toolbar" : undefined} style={docked ? undefined : { display: "contents" }}>
      {docked && <>
        <button aria-label="Attach files" data-tooltip="Attach files" onClick={() => void attachFiles()}><LuPlus size={16}/></button>
        <ComposerPermissions {...permissionTarget}
          onTools={() => setCommandPanel({ name: "permissions", argument: "", action: "tools" })}/>
        {isAgentPane && <PromptList key={listKey} queue={queue}
          target={permissionTarget} project={{ path: queue.projectDirectory, serverId }} draft={plainDraft}
          current={isActive && isTabActive && chat} usePrompt={applyLibraryPrompt}
          hasAttachments={!!localImages.length || !!consoleSnippet}
          ready={state.ready && !waiting} remote={backend === "ssh"}/>}
      </>}
      <button type="button" className="mc-promptifier" aria-label="Promptifier"
        data-tooltip="Promptifier — clarify this draft" aria-busy={promptifying}
        disabled={!plainDraft.trim() || promptifying} onClick={rewritePrompt}
        style={docked ? undefined : { position: "relative", top: useCard ? 0 : -3, color: terminalCursor }}>
        {promptifying ? <LuLoaderCircle size={16} className="animate-spin"/>
          : docked ? <LuWandSparkles size={15}/> : <FaWandMagicSparkles size={16}/>}
      </button>
      {docked ? <>
        <ComposerMeter kind="usage" lines={usage}/>
        {!ticketPane && <button ref={historyButton} type="button" aria-label="Agent session history"
          data-tooltip="Agent session history" onClick={openSessionHistory}><LuHistory size={15}/></button>}
        {chat && imageCount > 0 && <button className="mc-image-count" aria-label="Session images"
          data-tooltip="Session images" onClick={() => setShowImages(true)}>
          <LuImages size={13}/>{imageCount}
        </button>}
        {hasExtraTools && <button aria-label="More prompt tools" data-tooltip="More prompt tools"
          aria-expanded={tools} onClick={() => setTools(!tools)}><LuEllipsis size={15}/></button>}
        <div className="mc-send-tools">
          <ComposerPicker key={JSON.stringify([terminalType, backend, serverId])} serverId={serverId} isTabActive={isTabActive}
            liveModel={agy?.model ?? live?.model} liveFast={live?.fast}
            {...{ sessionId, backend, terminalId, terminalType, context, state, changes }}/>
          <ComposerMeter kind="context" lines={tokens ? [tokens] : []}/>
          <button className="mc-voice" aria-label="Voice typing" data-tooltip="Use Windows voice typing (Win+H)" onClick={() => {
            textareaRef.current?.focus(); setAttachmentError("Press Win+H to dictate into the message field.");
          }}><LuMic size={15}/></button>
          <button className="mc-send" aria-label={queue.active ? "Send note" : "Send"} onClick={() => void submit()}
            data-tooltip={queue.run?.pauseRequested ? "Waiting for the agent to stop"
              : queue.active ? "Clarify the current task and remaining prompts" : undefined}
            disabled={queue.active ? !!queue.run?.pauseRequested || !state.ready || (!value.trim() && !localImages.length)
              : !isHistoryCommand(value, chat, ticketPane) && (!state.ready || waiting || (!value.trim() && !localImages.length))}>
            <LuArrowUp size={17}/>
          </button>
        </div>
      </> : <div
        tabIndex={0}
        onClick={() => void submit()}
        style={{
          flexShrink: 0,
          marginTop: 0,
          cursor: value.trim() ? "pointer" : "default",
          opacity: value.trim() ? 0.8 : 0.25,
          transition: "opacity 120ms ease",
          position: "relative",
          top: useCard ? 0 : -3,
        }}
        onMouseEnter={(e) => {
          if (value.trim()) e.currentTarget.style.opacity = "1";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.opacity = value.trim() ? "0.8" : "0.25";
        }}
        data-tooltip="Send (Enter)"
      >
        <BiSolidSend size={16} color={terminalCursor} />
      </div>}
      </div>
      {docked && attachmentError &&
        <button className="mc-error" onClick={() => setAttachmentError("")}>{attachmentError}</button>}
    </div>
    {chat && commandPanel && commandPanel.action !== "agents" && commandPanel.action !== "tools" &&
      !signingIn && <ComposerCommandPanel command={commandPanel}
      cli={terminalType} directory={workingDir} commands={commandChoices(terminalType, userSkills)}
      links={{ workingDir: backend === "wsl" ? toWslPath(workingDir) : workingDir, backend, distro: getCachedDistro(), serverId }}
      currentTitle={useAppStore.getState().projectSessions[workingDir.replace(/\\/g, "/")]
        ?.find(entry => entry.id === sessionId)?.name || context?.sessionName || ""}
      fields={[
        ["CLI", terminalType === "codex" ? "Codex" : terminalType === "agy" ? "Antigravity" : "Claude Code"],
        ["Project", workingDir],
        ["Model", agy?.model?.id ?? live?.model?.id ?? context?.model ?? state.launchedModel?.id ?? "Not reported"],
        ["Effort", agy?.model?.effort ?? live?.model?.effort ?? context?.effort ?? state.launchedModel?.effort ?? "Default"],
        ["Context", tokens?.value ?? "Not reported"],
        ...usage.map(item => [item.label, item.value] as [string, string]),
        ...(context?.costUsd != null ? [["Cost", "$" + context.costUsd.toFixed(2)] as [string, string]] : []),
        ["Session", sessionId || "Not linked yet"],
      ]}
      {...{ screen, read, write }} current={() => state.isCurrent() && !state.isPasting() && !state.permissionBusy}
      onClose={closeCommand} onTerminal={() => { setCommandPanel(null); showTerminal(); }}
      onSelect={(text, send) => {
        setCommandPanel(null);
        setValue(text);
        requestAnimationFrame(() => {
          const field = textareaRef.current;
          if (!field || field.value !== text || !state.isCurrent()) return;
          field.focus();
          field.setSelectionRange(text.length, text.length);
          if (send) void submit();
        });
      }}/>}
    {previewImage && (
      <ImagePreviewModal
        dataUri={previewImage.dataUri}
        winPath={previewImage.winPath}
        overlayKey={`image-preview-composer-${terminalId}`}
        onDelete={() => {
          const file = localImages.find(img => img.winPath === previewImage.winPath);
          if (file) detachImage(file);
          setPreviewImage(null);
        }}
        onClose={() => setPreviewImage(null)}
      />
    )}
    </>
  );
}
