import { useLayoutEffect, useRef, useState, type ClipboardEvent } from "react";
import { answerWithImages, type QuestionTransport } from "../lib/codex-questions";
import { prepareImagePaths, type ImageTarget } from "../lib/prompt-image-delivery";
import { pastedImageFiles, readPastedImage } from "../lib/prompt-image-paste";
import { promptImage, type PromptImage } from "../lib/prompt-images";
import type { Screen } from "./useComposerScreen";
import type { QueueWriter } from "../lib/queue-transport";

export interface AnswerTarget extends ImageTarget {
  read: () => Promise<Screen>;
  write: QueueWriter;
  current: () => boolean;
  openTerminal: () => void;
}

type Draft = { text: string; images: PromptImage[]; choice?: number };

// Keep per-question drafts separate from the main composer. A change to the
// visible options invalidates pending writes, but preserves the page draft.
export function useCodexAnswer<Action>(
  identity: string, key: string, {read, write, current, terminalId, backend, serverId}: AnswerTarget,
  dispatch: (action: Action, transport: QuestionTransport) => Promise<boolean>,
) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState("");
  const [pasting, setPasting] = useState(false);
  const [sending, setSending] = useState(false);
  const [review, setReview] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const attempt = useRef(0);
  const locked = useRef(false);
  const draft = drafts[key] ?? { text: "", images: [] };
  const { images } = draft;
  const latest = useRef(current);
  useLayoutEffect(() => { latest.current = current; });
  // Bind an in-flight answer to the original PTY as well as the current
  // dialog state. The same terminal id may now have a new process.
  const available = () => current() && latest.current();
  const busy = pasting || sending;
  useLayoutEffect(() => { setDrafts({}); }, [terminalId, backend, serverId]);
  useLayoutEffect(() => {
    locked.current = false;
    if (options.current) options.current.scrollTop = 0;
    setPasting(false);
    setError("");
    setSending(false);
    setReview(false);
    return () => { attempt.current++; };
  }, [identity, terminalId, backend, serverId]);

  function update(change: Partial<Draft>) {
    setError("");
    setDrafts(previous => ({...previous, [key]: {...(previous[key] ?? draft), ...change}}));
  }

  async function pasteImages(event: ClipboardEvent) {
    const files = pastedImageFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (locked.current || !available()) return;
    locked.current = true;
    const token = ++attempt.current;
    setPasting(true);
    setError("");
    try {
      const merged = new Map(images.map(image => [image.id, image]));
      for (const file of files) {
        const image = await promptImage(await readPastedImage(file));
        if (token !== attempt.current || !available()) return;
        merged.set(image.id, image);
      }
      update({images: Array.from(merged.values())});
    } catch (e) {
      if (token === attempt.current) setError(e instanceof Error ? e.message : "Could not paste this image.");
    } finally {
      if (token === attempt.current) {
        locked.current = false;
        setPasting(false);
      }
    }
  }

  async function act(action: Action) {
    if (locked.current) return;
    locked.current = true;
    const token = ++attempt.current;
    setSending(true);
    setError("");
    const valid = () => token === attempt.current && available();
    // Keep images in memory while navigating questions. Create files only
    // after an explicit answer and a successful live question check.
    let preparationError = "";
    const attach = images.length ? async (answer: string) => {
      try {
        const paths = await prepareImagePaths(images, {terminalId, backend, serverId}, valid);
        if (paths && valid()) return answerWithImages(answer, paths);
      } catch (e) {
        preparationError = e instanceof Error ? e.message : "Could not prepare the images. Try again.";
      }
    } : undefined;
    const sent = await dispatch(action, {read, write, current: valid, attach}).catch(() => false);
    if (token !== attempt.current) return;
    if (preparationError) {
      setError(preparationError);
      locked.current = false;
      setSending(false);
      return;
    }
    if (sent && (typeof action === "object" || action === "accept")) update({text: "", images: [], choice: undefined});
    // Keep an answered card locked until the CLI redraws. A missing redraw
    // must not cause another Enter or an automatic retry.
    if (sent && (action === "up" || action === "down")) {
      locked.current = false;
      setSending(false);
    } else if (!sent) setReview(true);
    else window.setTimeout(() => { if (token === attempt.current) setReview(true); }, 2000);
  }

  function retry() {
    attempt.current++;
    locked.current = false;
    setReview(false);
    setSending(false);
  }

  return { act, retry, draft, update, error, busy, review, pasteImages, options, sending };
}
