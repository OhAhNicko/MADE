import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LuChevronLeft, LuChevronRight, LuMessageCircleQuestion, LuPencil, LuSquareTerminal } from "react-icons/lu";
import { questionButtonLabel, questionKey, sendQuestionAction, type CodexCard, type QuestionAction } from "../lib/codex-questions";
import type { QuestionHint } from "../lib/composer-activity";
import type { Screen } from "../hooks/useComposerScreen";
import type { QueueWriter } from "../lib/queue-transport";

interface Props {
  card: CodexCard;
  hints?: QuestionHint[];
  read: () => Promise<Screen>;
  write: QueueWriter;
  current: () => boolean;
  openTerminal: () => void;
}

/** Only the visible pane's live question editor can authorize a key.
 * Transcript hints are for presentation, never a source of key presses. */
export default function CodexQuestions({card, hints, read, write, current, openTerminal}: Props) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [review, setReview] = useState(false);
  const attempt = useRef(0);
  const locked = useRef(false);
  const identity = card.kind === "codex-question" ? questionKey(card)
    : card.kind === "codex-queued" ? "queued-" + card.count : card.kind;
  useLayoutEffect(() => {
    locked.current = false;
    setSending(false);
    setReview(false);
    return () => { attempt.current++; };
  }, [identity]);

  async function act(action: QuestionAction) {
    if (locked.current) return;
    locked.current = true;
    const token = ++attempt.current;
    setSending(true);
    const valid = () => token === attempt.current && current();
    const sent = await sendQuestionAction(card, action, {read, write, current: valid}).catch(() => false);
    if (token !== attempt.current) return;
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
  }, [identity]);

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

  const key = JSON.stringify([card.title,card.options]);
  const text = drafts[key] ?? "";
  const filled = !!text.trim();
  const submit = () => void act(filled ? {text} : "skip");
  return <section className="mc-ask" data-mc-popup aria-label="Codex question" aria-busy={sending}
    data-ctx-surface="composer-chat" data-ctx-label={card.title} onKeyDown={e => e.stopPropagation()}>
    <header>
      <LuMessageCircleQuestion size={15}/>
      <strong dir="auto">{card.title}</strong>
      {card.count > 1 && <div className="mc-ask-pages">
        <span>{card.page} of {card.count}</span>
        <button type="button" disabled={sending || !card.previous} aria-label="Previous question"
          onClick={() => void act("previous")}><LuChevronLeft size={14}/></button>
        <button type="button" disabled={sending || !card.next} aria-label="Next question"
          onClick={() => void act("next")}><LuChevronRight size={14}/></button>
      </div>}
      {terminal}
    </header>
    <div className="mc-ask-options">
      {card.options.map((label,i) => {
        const recommended = /\s*\(recommended\)\s*$/i;
        return <button key={i} type="button" disabled={sending} onClick={() => void act({index:i})}>
          <span>{i+1}</span><strong dir="auto">{label.replace(recommended, "")}
            {recommended.test(label) && <small>Recommended</small>}</strong>
        </button>;
      })}
      <label>
        <LuPencil size={14}/>
        <input aria-label="Type your answer" placeholder="Type your answer" value={text} readOnly={sending}
          maxLength={4096} autoComplete="off" dir="auto"
          onChange={e => setDrafts({...drafts,[key]:e.target.value})}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && filled && !sending) {
              e.preventDefault();
              submit();
            }
          }}/>
      </label>
    </div>
    <footer><button type="button" disabled={sending} onClick={submit} data-filled={filled || undefined}>
      {questionButtonLabel(card,text)}
    </button></footer>
  </section>;
}
