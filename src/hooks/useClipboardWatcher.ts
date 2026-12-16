import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useClipboardImageStore } from "../store/clipboardImageStore";
import { useAppStore } from "../store";
import { attachImage, resolveCaretTerminalId } from "../lib/clipboard-insert";
import { hasPromptImageTarget, pastedImageFiles } from "../lib/prompt-image-paste";
import { dataUriBytes, findOriginal, measureDataUri } from "../lib/screenshots";

interface ClipboardPollResult {
  seq: number;
  image: { path: string; data_uri: string } | null;
}

const POLL_INTERVAL_MS = 1500;

/**
 * Polls the Windows clipboard for new images every 1.5 seconds.
 * Uses GetClipboardSequenceNumber() for fast change detection —
 * only reads the actual image (slow PowerShell) when the clipboard changes.
 * Adds detected images to the session-wide clipboard image store.
 * Optionally auto-inserts the path into the active terminal.
 */
export function useClipboardWatcher() {
  const lastSeqRef = useRef(0);

  useEffect(() => {
    let active = true;
    let polling = false;
    let rowPaste = false;

    const poll = async () => {
      if (!active || polling) return;
      polling = true;
      try {
        const reserved = rowPaste || (useAppStore.getState().autoInsertClipboardImage &&
          hasPromptImageTarget(resolveCaretTerminalId()));
        rowPaste = false;
        const result = await invoke<ClipboardPollResult>(
          "poll_clipboard_image",
          { lastSeq: lastSeqRef.current }
        );

        lastSeqRef.current = result.seq;
        const clipStore = useClipboardImageStore.getState();
        clipStore.setLastSeq(result.seq);

        if (result.image) {
          // Measure before adding: the store matches a clipboard capture to the
          // Screenshots-folder copy of the same snip on dimensions + time, and
          // without dimensions that degrades to a time-only match — too loose
          // to merge (or later delete) on.
          const size = await measureDataUri(result.image.data_uri);

          clipStore.addImage(
            {
              winPath: result.image.path,
              dataUri: result.image.data_uri,
              width: size?.width,
              height: size?.height,
              bytes: dataUriBytes(result.image.data_uri),
            },
            result.seq
          );

          const added = useClipboardImageStore
            .getState()
            .images.find((im) => im.tempPath === result.image!.path);

          // The store rejected it as a byte-identical re-save, so the PNG we
          // just wrote is an orphan nothing points at. Unlink it now instead of
          // leaving it for the 24h sweep — a clipboard that keeps getting
          // touched would otherwise strew a copy of the same image across
          // the MADE temp dir every poll.
          if (!added) {
            void invoke("screenshots_delete", { tempPath: result.image.path }).catch(
              () => {},
            );
          }

          // Find the Snipping Tool original so "delete from the PC" removes
          // both copies. Runs regardless of the folder-watcher setting — the
          // second file exists either way.
          if (added && !added.originalPath) {
            void findOriginal(result.image.path).then((orig) => {
              if (orig) {
                useClipboardImageStore.getState().attachOriginalPath(added.id, orig.path);
              }
            });
          }

          // Auto-insert if setting is enabled. attachImage resolves the caret
          // pane (active terminal, validated against the active tab) and
          // routes to its composer when one is mounted, its PTY otherwise.
          // It is async (may upload to a remote SSH host); the promise
          // resolves itself even on failure (toast is surfaced via the
          // clipboard image store), so just kick it off.
          if (active && !reserved && !rowPaste && added && useAppStore.getState().autoInsertClipboardImage &&
              !hasPromptImageTarget(resolveCaretTerminalId())) {
            void attachImage(added);
          }
        }
      } catch {
        // Polling failed — ignore
      } finally {
        polling = false;
        if (rowPaste) void poll();
      }
    };

    // A row paste can beat the next 1.5 s poll, or arrive while a poll
    // is in flight. Claim it even if the user immediately starts the list.
    // The event's default text behavior is left entirely to the editor.
    function onPaste(event: ClipboardEvent) {
      if (!(event.target instanceof Element) || !event.target.closest("[data-prompt-image-target]") ||
          !useAppStore.getState().autoInsertClipboardImage ||
          !event.clipboardData || !pastedImageFiles(event.clipboardData).length) return;
      rowPaste = true;
      void poll();
    }

    window.addEventListener("paste", onPaste, true);
    // Initial poll
    poll();

    const timer = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.removeEventListener("paste", onPaste, true);
      clearInterval(timer);
    };
  }, []);
}
