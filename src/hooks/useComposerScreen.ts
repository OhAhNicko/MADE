import type { TerminalType } from "../types";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { nativeTermGetBufferLines, nativeTermGetViewportState, nativeTermFocusKeyboard } from "../lib/native-term-bridge";
import { queueRegion } from "../native-term/frameSync";
import { useAppStore } from "../store";
import { inspectDialog } from "../lib/composer-dialog";

type ElementRef = RefObject<HTMLDivElement | null>;
export type Screen = { lines: string[]; bottom: boolean; editorLines?: string[] };
const empty: Screen = { lines: [], bottom: false };

// No text deletion here. A plain native buffer read cannot tell typed input
// from a dim suggestion. Only use it to identify and place the prompt.
function promptRow(screen: Screen, cli?: TerminalType) {
  if (!screen.bottom || inspectDialog(screen.lines, cli).kind !== "none") return -1;
  let last = -1;
  for (let i = screen.lines.length - 1; i >= 0; i--) {
    const line = screen.lines[i];
    if (!line.trim()) continue;
    if (last < 0) last = i;
    if (last - i > 6) break;
    if (/^(?:\s?|│\s*)[>❯›»](?!\s*\d+[.)])/.test(line)) return i;
  }
  return -1;
}

export function useComposerScreen(
  nativeId: number | null | undefined, xterm: Terminal | null, visible: boolean,
  docked: boolean, chat: boolean, cellHeight: number | undefined, anchor: ElementRef,
  composer: ElementRef, cli?: TerminalType,
) {
  const [screen, setScreen] = useState(empty);
  const readStatus = docked;
  const read = useCallback(async (): Promise<Screen> => {
    if (nativeId != null) {
      const vp = await nativeTermGetViewportState(nativeId);
      return { bottom: vp.viewportY === 0, lines: await nativeTermGetBufferLines(nativeId, 0, vp.rows) };
    }
    if (!xterm) return empty;
    const buf = xterm.buffer.active;
    const rows = Array.from({ length: xterm.rows }, (_, i) => buf.getLine(buf.baseY + i));
    const lines = rows.map(row => row?.translateToString(true) ?? "");
    const result: Screen = { bottom: buf.baseY === buf.viewportY, lines };
    // Retain physical rows for positioning, activity and approval checks.
    // Rejoin only xterm-confirmed soft wraps for Antigravity's model editor.
    if (cli === "agy" && rows.some(row => row?.isWrapped)) {
      const logical: string[] = [];
      rows.forEach((row, i) => {
        const text = rows[i + 1]?.isWrapped ? row?.translateToString(false) ?? "" : lines[i];
        if (row?.isWrapped && logical.length) logical[logical.length - 1] += text;
        else logical.push(text);
      });
      result.editorLines = logical;
    }
    return result;
  }, [nativeId, xterm, cli]);

  useEffect(() => {
    if (!visible || (!chat && !readStatus && (docked || nativeId == null))) return;
    let cancelled = false;
    let timer: number;
    const tick = async () => {
      if (!document.hidden && anchor.current?.clientHeight) {
        const next = await read().catch(() => empty);
        if (cancelled) return;
        setScreen(prev => prev.bottom === next.bottom && prev.lines.length === next.lines.length &&
          prev.lines.every((line, i) => line === next.lines[i]) ? prev : next);
      }
      timer = window.setTimeout(tick, chat ? 380 : docked ? 1000 : 140);
    };
    void tick();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [read, chat, docked, nativeId, visible, anchor, readStatus]);

  // A DOM z-index can't outrank the child HWND. Clip only the input and
  // open popovers, in logical pane coordinates. Clear on every exit path.
  useEffect(() => {
    const el = composer.current;
    const pane = anchor.current;
    if (!el || !pane || nativeId == null || chat || !visible) return;
    let previous = "";
    const update = () => {
      const base = pane.getBoundingClientRect();
      const targets = Array.from(el.querySelectorAll<HTMLElement>("[data-mc-popup]"));
      if (!docked) targets.push(el);
      const holes = targets.map(t => t.getBoundingClientRect())
        .filter(r => r.width && r.height && r.bottom > base.top && r.top < base.bottom)
        .map(r => ({ x: r.left - base.left, y: r.top - base.top, width: r.width, height: r.height }));
      const key = JSON.stringify(holes);
      if (key !== previous) { previous = key; queueRegion(nativeId, holes); }
    };
    const ro = new ResizeObserver(update);
    ro.observe(el);
    ro.observe(pane);
    const mo = new MutationObserver(update);
    mo.observe(el, { subtree: true, childList: true, attributes: true });
    update();
    return () => { ro.disconnect(); mo.disconnect(); queueRegion(nativeId, []); };
  }, [nativeId, chat, visible, docked, anchor, composer]);

  const row = nativeId != null && !docked ? promptRow(screen, cli) : -1;
  const pane = anchor.current;
  const origin = row >= 0 && pane?.parentElement
    ? pane.getBoundingClientRect().top - pane.parentElement.getBoundingClientRect().top : 0;
  const offset = row < 0 || !cellHeight ? null : Math.round(origin + row * cellHeight);
  return { screen, read, offset };
}

export function useComposerFocus(
  active: boolean, visible: boolean, nativeId: number | null | undefined,
  textarea: RefObject<HTMLTextAreaElement | null>, auto: boolean,
) {
  const held = useRef(false);
  useEffect(() => {
    const el = textarea.current;
    if (!active || !el) return;
    if (!visible) {
      if (held.current && nativeId != null && !useAppStore.getState().openFullscreenModals.size) {
        void nativeTermFocusKeyboard(nativeId).catch(() => {});
      }
      held.current = false;
      return;
    }
    if (!auto) return;
    const timer = window.setTimeout(() => {
      const state = useAppStore.getState();
      if (!state.appWindowFocused || state.openFullscreenModals.size || state.overlayFocused ||
          state.nonTerminalPaneActive || !el.isConnected || !el.getClientRects().length) return;
      const owner = document.activeElement;
      // Clicking an interactive control in a background chat also activates
      // its pane. A delayed focus here would blur the control and close it.
      if (owner !== el && owner?.closest(".mc-chat, .mc-dock, .mc-command-panel") &&
          el.closest(".mc-surface")?.contains(owner)) return;
      if (owner !== el && owner?.matches("textarea, input, [contenteditable=true]") &&
          !owner.closest("[data-terminal-id]")) return;
      if (nativeId != null && !document.hasFocus()) void getCurrentWebview().setFocus().catch(() => {});
      el.focus({ preventScroll: true });
    }, 60);
    const onFocus = () => { held.current = true; };
    const onBlur = () => { held.current = false; };
    el.addEventListener("focus", onFocus);
    el.addEventListener("blur", onBlur);
    return () => {
      clearTimeout(timer);
      el.removeEventListener("focus", onFocus);
      el.removeEventListener("blur", onBlur);
    };
  }, [active, visible, nativeId, textarea, auto]);
}
