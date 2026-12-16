import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from "react";
import { LuChevronLeft, LuChevronRight, LuMessageCircleQuestion, LuPencil, LuSquareTerminal } from "react-icons/lu";
import { answerWithImages, questionButtonLabel, questionKey, sendQuestionAction, type CodexCard, type QuestionAction } from "../lib/codex-questions";
import { prepareImagePaths, type ImageTarget } from "../lib/prompt-image-delivery";
import { pastedImageFiles, readPastedImage } from "../lib/prompt-image-paste";
import { promptImage, type PromptImage } from "../lib/prompt-images";
import PromptImages from "./PromptImages";
import type { QuestionHint } from "../lib/composer-activity";
import type { Screen } from "../hooks/useComposerScreen";
import type { QueueWriter } from "../lib/queue-transport";

interface Props extends ImageTarget {
  card: CodexCard;
  hints?: QuestionHint[];
  read: () => Promise<Screen>;
  write: QueueWriter;
  current: () => boolean;
  openTerminal: () => void;
}

type Draft = { text: string; images: PromptImage[] };

/** Only the visible pane's live question editor can authorize a key.
 * Transcript hints are for presentation, never a source of key presses. */
export default function CodexQuestions({card, hints, read, write, current, openTerminal, terminalId, backend, serverId}: Props) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState("");
  const [pasting, setPasting] = useState(false);
  const [sending, setSending] = useState(false);
  const [review, setReview] = useState(false);
  const attempt = useRef(0);
  const locked = useRef(false);
  const identity = card.kind === "codex-question" ? questionKey(card)
    : card.kind === "codex-queued" ? "queued-" + card.count : card.kind;
  const draft = drafts[identity] ?? { text: "", images: [] };
  const { text, images } = draft;
  const busy = pasting || sending;
  useLayoutEffect(() => { setDrafts({}); }, [terminalId, backend, serverId]);
  useLayoutEffect(() => {
    locked.current = false;
    setPasting(false);
    setError("");
    setSending(false);
    setReview(false);
    return () => { attempt.current++; };
  }, [identity, terminalId, backend, serverId]);

  function update(change: Partial<Draft>) {
    setError("");
    setDrafts(previous => ({...previous, [identity]: {...(previous[identity] ?? draft), ...change}}));
  }

  async function pasteImages(event: ClipboardEvent) {
    const files = pastedImageFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    if (locked.current || !current()) return;
    locked.current = true;
    const token = ++attempt.current;
    setPasting(true);
    setError("");
    try {
      const merged = new Map(images.map(image => [image.id, image]));
      for (const file of files) {
        const image = await promptImage(await readPastedImage(file));
        if (token !== attempt.current || !current()) return;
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

  async function act(action: QuestionAction) {
    if (locked.current) return;
    locked.current = true;
    const token = ++attempt.current;
    setSending(true);
    setError("");
    const valid = () => token === attempt.current && current();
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
    const sent = await sendQuestionAction(card, action, {read, write, current: valid, attach}).catch(() => false);
    if (token !== attempt.current) return;
    if (preparationError) {
      setError(preparationError);
      locked.current = false;
      setSending(false);
      return;
    }
    if (sent && typeof action === "object") update({text: "", images: []});
    // Keep an answered card locked until the CLI redraws. A missing redraw
    // must not cause another Enter or an automatic retry.
    if (!sent) setReview(true);
    else window.setTimeout(() => { if (token === attempt.current) setReview(true); }, 2000);
  }

  useEffect(() => {
    if (card.kind !== "codex-queued") return;
    // Expand once to reveal the native choices and suspend the CLI countdown.
    // Wait out any pending paste, and re-read the screen before Shift+Left.
    const timer = window.setTimeout(() => void act("open"), 160);
    return () => window.clearTimeout(timer);
  }, [identity, terminalId, backend, serverId]);

  const terminal = <button type="button" aria-label="Review in Terminal" data-tooltip="Review in Terminal"
    onClick={openTerminal}><LuSquareTerminal size={15}/></button>;
  if (card.kind !== "codex-question" || review || (card.draft && !sending)) {
    const pending = card.kind === "codex-queued" && !review;
    return <section className="mc-ask mc-ask-pending" data-mc-popup aria-label="Codex questions">
      <LuMessageCircleQuestion size={15}/>
      <span role="status">{pending
        ? (hints?.length === card.count ? hints[0].title : "Opening Codex questions…")
        : "Check the current question in Terminal."}</span>
      <button type="button" onClick={openTerminal}>Review in Terminal</button>
    </section>;
  }

  const filled = !!text.trim() || !!images.length;
  const submit = () => void act(filled ? {text} : "skip");
  return <section className="mc-ask" data-mc-popup aria-label="Codex question" aria-busy={busy}
    data-prompt-image-target="" data-terminal-id={terminalId} onPaste={pasteImages}
    data-ctx-surface="composer-chat" data-ctx-label={card.title} onKeyDown={e => e.stopPropagation()}>
    <header>
      <LuMessageCircleQuestion size={15}/>
      <strong dir="auto">{card.title}</strong>
      {card.count > 1 && <div className="mc-ask-pages">
        <span>{card.page} of {card.count}</span>
        <button type="button" disabled={busy || !card.previous} aria-label="Previous question"
          onClick={() => void act("previous")}><LuChevronLeft size={14}/></button>
        <button type="button" disabled={busy || !card.next} aria-label="Next question"
          onClick={() => void act("next")}><LuChevronRight size={14}/></button>
      </div>}
      {terminal}
    </header>
    <div className="mc-ask-options">
      {card.options.map((label,i) => {
        const recommended = /\s*\(recommended\)\s*$/i;
        return <button key={i} type="button" disabled={busy} onClick={() => void act({index:i})}>
          <span>{i+1}</span><strong dir="auto">{label.replace(recommended, "")}
            {recommended.test(label) && <small>Recommended</small>}</strong>
        </button>;
      })}
      <label>
        <LuPencil size={14}/>
        <input aria-label="Type your answer" placeholder="Type an answer or paste an image" value={text} readOnly={busy}
          maxLength={4096} autoComplete="off" dir="auto"
          onChange={e => update({text:e.target.value})}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && filled && !busy) {
              e.preventDefault();
              submit();
            }
          }}/>
      </label>
    </div>
    <PromptImages images={images} disabled={busy} onRemove={id => update({images: images.filter(image => image.id !== id)})}/>
    <footer>
      {error ? <span className="mc-ask-image-note" role="alert">{error}</span> : !!images.length &&
        <span className="mc-ask-image-note">{backend === "ssh" || serverId
          ? "Images upload to this SSH host when you reply." : "Your reply will include image paths."}</span>}
      <button type="button" disabled={busy} onClick={submit} data-filled={filled || undefined}>
        {questionButtonLabel(card, text, !!images.length)}
      </button>
    </footer>
  </section>;
}
