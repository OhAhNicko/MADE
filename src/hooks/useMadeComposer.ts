import type { AgyReading } from "../lib/agy-meter";
import type { ModelChoice } from "../lib/composer-models";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../store";
import type { TerminalType } from "../types";
import type { PermissionMode } from "../lib/composer-permissions";
import { inspectDialog } from "../lib/composer-dialog";
import { sendCommand } from "../lib/composer-commands";
import type { Screen } from "./useComposerScreen";
import type { QueueWriter } from "../lib/queue-transport";
import { nativeTermSetComposerEnabled, type NativeTermId } from "../lib/native-term-bridge";

/** Pane-local overrides last until the user changes mode or disables the feature.
 * Keeping the dock mounted on restart preserves a draft during a model change. */
export function useMadeComposer(type: TerminalType, available: boolean, nativeId?: NativeTermId | null) {
  const enabled = useAppStore(s => s.promptComposerEnabled);
  const v2 = useAppStore(s => s.promptComposerV2);
  const always = useAppStore(s => s.promptComposerAlwaysVisible);
  const supported = enabled && type !== "shell" && type !== "devserver";
  const automatic = v2 || always;
  // The write callbacks use a mutable PTY id. Invalidate in-flight uploads,
  // card replies and delayed Enter as soon as the pane changes process.
  const current = useRef<symbol | null>(null);
  const [pty, setPty] = useState<symbol | null>(null);
  const clearUntil = useRef(0);
  const [clearVersion, setClearVersion] = useState(0);
  // A new title alone can also mean /resume or /new. Only retain prior
  // messages after our own /clear and a switch in this same process.
  const consumeClear = useCallback(() => {
    const requested = clearUntil.current > Date.now();
    clearUntil.current = 0;
    if (requested) setClearVersion(n => n + 1);
    return requested;
  }, []);
  const [agyReading, setAgyReading] = useState<AgyReading>();
  const [launchedModel, setLaunchedModel] = useState<ModelChoice>();
  const [launchedPermission, setLaunchedPermission] = useState<PermissionMode>();
  const [observedPermission, reportPermission] = useState<PermissionMode>();
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [selection, setSelection] = useState<{ type: TerminalType; mode: PermissionMode }>();
  const setPermission = useCallback((mode?: PermissionMode) => {
    setSelection(mode ? { type, mode } : undefined);
  }, [type]);
  const setReady = useCallback((ready: boolean, mode?: PermissionMode, choice?: ModelChoice) => {
    clearUntil.current = 0;
    if (!ready) setAgyReading(undefined);
    setLaunchedModel(ready ? choice : undefined);
    setLaunchedPermission(ready ? mode : undefined);
    reportPermission(undefined);
    setPermissionBusy(false);
    current.current = ready ? Symbol() : null;
    setPty(current.current);
  }, []);
  const isCurrent = useCallback(() => pty !== null && current.current === pty, [pty]);
  const pasting = useRef<symbol | null>(null);
  const [model, setModel] = useState<{ type: TerminalType; args: string[] }>();
  useEffect(() => {
    setReady(false);
    setModel(undefined);
    setSelection(undefined);
    setLaunchedPermission(undefined);
    return () => { current.current = null; };
  }, [type, setReady]);
  const [override, setOverride] = useState<boolean>();
  const [showTerminal, setTerminal] = useState(false);
  useEffect(() => {
    setOverride(undefined);
    setTerminal(false);
  }, [supported, type, v2, always]);
  const open = supported && available && (override ?? automatic);
  const docked = open && v2;
  const toggle = useCallback(() => {
    if (!supported || !available) return false;
    setOverride(old => !(old ?? automatic));
    return true;
  }, [supported, available, automatic]);
  // xterm and the HWND subscribe once, independently of settings changes.
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    if (nativeId == null) return;
    void nativeTermSetComposerEnabled(nativeId, supported && available).catch(() => {});
  }, [nativeId, supported, available]);
  async function command(text: string, write: QueueWriter, read: () => Promise<Screen>, valid: () => boolean) {
    if (!isCurrent() || pasting.current === pty) return { status: "busy" as const };
    pasting.current = pty;
    try {
      const result = await sendCommand(type, text, { read, write, current: () => isCurrent() && valid() });
      if (result.status === "sent" && isCurrent() && (text === "/clear" || (type === "claude" && text === "/reset")))
        clearUntil.current = Date.now() + 15000;
      return result;
    } catch {
      return { status: "review" as const };
    } finally {
      if (pasting.current === pty) pasting.current = null;
    }
  }
  // Bracketed paste keeps multiline prompts atomic. Claude ingests long
  // pastes asynchronously and needs up to two seconds before Enter.
  async function paste(text: string, write: QueueWriter, read: () => Promise<Screen>) {
    if (!isCurrent() || pasting.current === pty) return false;
    pasting.current = pty;
    try {
      if (!await write("\x1b[200~" + text + "\x1b[201~")) return false;
      const delay = type === "claude" ? 150 + Math.min(Math.max(0, text.length - 200), 1850) : 80;
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      if (!isCurrent()) return false;
      const live = await read().catch(() => null);
      if (!isCurrent()) return false;
      // An approval can arrive between paste and Enter. Keep the draft
      // in v2 when Antigravity needs an explicit decision instead.
      const dialog = live && inspectDialog(live.lines, type);
      if (!dialog || dialog.kind !== "none") {
        // A newly arrived question belongs to Chat. Never change views
        // or press Enter merely because the editor is no longer visible.
        if (!docked) setTerminal(true);
        return false;
      }
      const clear = /^\/clear$/i.test(text.trim()) || (type === "claude" && text.trim() === "/reset");
      if (!await write("\r")) return false;
      clearUntil.current = docked && clear ? Date.now() + 15000 : 0;
      return true;
    } catch {
      return false;
    } finally {
      if (pasting.current === pty) pasting.current = null;
    }
  }
  return { clearVersion, consumeClear, isPasting: () => !!pty && pasting.current === pty,
    permission: observedPermission ?? launchedPermission, reportPermission, permissionBusy, setPermissionBusy,
    agyReading, setAgyReading, launchedModel, launchedPermission, setPermission, permissionOverride: selection?.type === type ? selection.mode : undefined,
    ready: pty !== null, setReady, isCurrent, paste, command, setModel, args: model?.type === type ? model.args : undefined,
    open, docked, chat: docked && !showTerminal, alwaysVisible: automatic,
    toggleRef, setTerminal, close: useCallback(() => setOverride(false), []) };
}

export type ComposerState = ReturnType<typeof useMadeComposer>;
