import { useEffect, useRef } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { emitOverlayPopup, listenOverlayAction, type OverlayRect } from "./overlay-bridge";
import { useDismissOnOutsidePointer } from "./overlay-dismiss";

/**
 * Payload for the overlay's generic "toast" renderer (OverlayRoot). Covers all
 * of MADE's floating toasts: undo-close, undo-clear, image-insert-undo
 * (surface cards with an action button), upload-error and dev-server-restore
 * (solid status cards). Must stay JSON-safe — it crosses the event bus.
 */
export type OverlayToastPayload = {
  /** anchored = top-right INSIDE the popup's rect (the hook's `rect`), for a
   *  card that belongs to one pane; falls back to bottom-right without one. */
  placement: "bottom-center" | "bottom-right" | "anchored";
  /** card = two lines (title as headline, detail under it) with the buttons on
   *  their own row — the approval prompt. Default is the single-line row. */
  layout?: "row" | "card";
  /** Card layout only: a 3px rail down the left edge in this color — the
   *  project's own color, the same cue the vertical tab bar uses. */
  railColor?: string;
  /** surface = themed card (--ezy-surface-raised); solid = colored status bg. */
  variant: "surface" | "solid";
  /** Background for the solid variant (e.g. "#dc2626"). */
  bg?: string;
  title: string;
  detail?: string;
  /** Hover tooltip for the detail line (e.g. full path under a filename). */
  detailTooltip?: string;
  /** Data-URI thumbnail rendered left of the text (surface variant). */
  thumbnailUrl?: string;
  /** Action button (e.g. Undo) — `action` is bounced back via overlay:action. */
  button?: { label: string; action: string };
  /** Multi-choice row (e.g. Approve / Always / Deny). Renders instead of
   *  `button` when present. `primary` = accent fill, `danger` = red fill,
   *  `quiet` = bordered surface. */
  buttons?: Array<{ label: string; action: string; variant?: "primary" | "quiet" | "danger" }>;
  /** Small hint after the button, e.g. "Ctrl+Z". */
  shortcutHint?: string;
  /** Show an X button that bounces the "dismiss" action. */
  dismissable?: boolean;
  /** Makes the card itself a click target bouncing this action. */
  clickAction?: string;
};

/**
 * Generic viewport-anchored popup driver: publishes `payload` to the overlay
 * webview under `kind` while `open`, and routes bounced actions back. The
 * popup positions itself in the overlay (no anchor rect is streamed — the
 * rect sent is a zero placeholder because OverlayRoot drops null-rect
 * popups). Keyboard shortcuts stay in the MAIN webview: the overlay is
 * WS_EX_NOACTIVATE and never receives keystrokes.
 */
export function useOverlayViewportPopup(opts: {
  id: string;
  kind: string;
  open: boolean;
  payload: unknown;
  /** Anchor rect for placements that use one (`anchored`); zero otherwise. */
  rect?: OverlayRect | null;
  /** Default true. A prompt that must be ANSWERED (approval) passes false: a
   *  click elsewhere is the user going on with their work, not a verdict. */
  dismissOnOutsidePointer?: boolean;
  onAction?: (action: string) => void;
}): void {
  const { id, kind, open } = opts;
  // Serialize so a new inline payload object each render doesn't re-emit.
  const payloadJson = JSON.stringify(opts.payload ?? null);
  const rectJson = JSON.stringify(opts.rect ?? null);
  const dismissOnOutside = opts.dismissOnOutsidePointer !== false;
  // Keep the latest handler without resubscribing the action listener.
  const onActionRef = useRef(opts.onAction);
  onActionRef.current = opts.onAction;

  // Outside-click dismissal (see overlay-dismiss.ts): report it as the same
  // "__dismiss__" action the overlay used to bounce back from its backdrop, so
  // owners need no new branch.
  useDismissOnOutsidePointer(open && dismissOnOutside, () =>
    onActionRef.current?.("__dismiss__"),
  );

  // Close only on open→false / unmount (payloadJson deliberately excluded —
  // payload updates must overwrite the popup in place, not close/reopen it).
  useEffect(() => {
    if (!open) {
      emitOverlayPopup({ id, kind, open: false, rect: null });
      return;
    }
    return () => {
      emitOverlayPopup({ id, kind, open: false, rect: null });
    };
  }, [id, kind, open]);

  useEffect(() => {
    if (!open) return;
    const send = () =>
      emitOverlayPopup({
        id,
        kind,
        open: true,
        rect: (JSON.parse(rectJson) as OverlayRect | null) ?? { x: 0, y: 0, width: 0, height: 0 },
        payload: JSON.parse(payloadJson),
      });
    send();
    // Keepalive for the overlay's ghost-sweep (the bus is fire-and-forget).
    const iv = setInterval(send, 750);
    return () => clearInterval(iv);
  }, [id, kind, open, payloadJson, rectJson]);

  useEffect(() => {
    if (!open) return;
    let un: UnlistenFn | undefined;
    let disposed = false;
    listenOverlayAction((msg) => {
      if (msg.id !== id) return;
      onActionRef.current?.(msg.action);
    }).then((u) => {
      if (disposed) u();
      else un = u;
    });
    return () => {
      disposed = true;
      un?.();
    };
  }, [id, open]);
}

/** Toast-flavored wrapper over useOverlayViewportPopup (kind "toast"). */
export function useOverlayToast(opts: {
  id: string;
  open: boolean;
  payload: OverlayToastPayload | null;
  rect?: OverlayRect | null;
  dismissOnOutsidePointer?: boolean;
  onAction?: (action: string) => void;
}): void {
  useOverlayViewportPopup({
    id: opts.id,
    kind: "toast",
    open: opts.open,
    payload: opts.payload,
    rect: opts.rect,
    dismissOnOutsidePointer: opts.dismissOnOutsidePointer,
    onAction: opts.onAction,
  });
}
