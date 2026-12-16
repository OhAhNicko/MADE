import { useEffect } from "react";
import { LuArrowDown, LuArrowUp, LuChevronLeft, LuChevronRight, LuMessageCircleQuestion, LuPencil, LuSquareTerminal } from "react-icons/lu";
import { questionButtonLabel, questionKey, sendQuestionAction, type CodexCard, type QuestionAction } from "../lib/codex-questions";
import { useCodexAnswer, type AnswerTarget } from "../hooks/useCodexAnswer";
import PromptImages from "./PromptImages";
import type { QuestionHint } from "../lib/composer-activity";

interface Props extends AnswerTarget {
  card: CodexCard;
  hints?: QuestionHint[];
}

/** Only the visible pane's live question editor can authorize a key.
 * Transcript hints are for presentation, never a source of key presses. */
export default function CodexQuestions(props: Props) {
  const {card, hints, current, openTerminal, terminalId, backend, serverId} = props;
  const identity = card.kind === "codex-question" ? questionKey(card)
    : card.kind === "codex-queued" ? "queued-" + card.count : card.kind;
  // Scrolling can change the visible choices without changing the question.
  const key = card.kind === "codex-question" && card.window
    ? JSON.stringify([card.title, card.page, card.count, card.window.total]) : identity;
  const { act, retry, draft, update, error, busy, review, pasteImages, options } = useCodexAnswer<QuestionAction>(
    identity, key, props, (action, io) => sendQuestionAction(card, action, io),
  );
  const { text, images } = draft;

  useEffect(() => {
    if (card.kind !== "codex-queued") return;
    // Expand once to reveal the native choices and suspend the CLI countdown.
    // Wait out any pending paste, and re-read the screen before Shift+Left.
    let remaining = 20;
    function openWhenReady() {
      if (!current() && --remaining > 0) timer = window.setTimeout(openWhenReady, 100);
      else void act("open");
    }
    let timer = window.setTimeout(openWhenReady, 160);
    return () => window.clearTimeout(timer);
  }, [identity, terminalId, backend, serverId]);

  const terminal = <button type="button" aria-label="Review in Terminal" data-tooltip="Review in Terminal"
    onClick={openTerminal}><LuSquareTerminal size={15}/></button>;
  if (card.kind !== "codex-question" || review) {
    const pending = card.kind === "codex-queued" && !review;
    return <section className="mc-ask mc-ask-pending" data-mc-popup aria-label="Codex questions">
      <LuMessageCircleQuestion size={15}/>
      <span role="status">{pending
        ? (hints?.length === card.count ? hints[0].title : "Opening Codex questions…")
        : review ? "Codex didn’t confirm the change. Check the current question."
          : "Waiting for a complete question. Widen the pane if the options are cut off."}</span>
      {review && <button type="button" onClick={() => {
        retry();
        if (card.kind === "codex-queued") void act("open");
      }}>Check again</button>}
      {terminal}
    </section>;
  }

  const filled = !!text.trim() || !!images.length;
  const submit = () => void act(card.draft ? "accept" : filled ? {text} : "skip");
  const offset = (card.window?.first ?? 1) - 1;
  const showInput = !card.window || card.window.hasOther;
  const editable = showInput && !card.draft;
  return <section className="mc-ask" data-mc-popup aria-label="Codex question" aria-busy={busy}
    data-prompt-image-target={editable ? "" : undefined} data-terminal-id={terminalId} onPaste={editable ? pasteImages : undefined}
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
    {card.window && <div className="mc-form-more">
      <span>Option {offset + card.selected + 1} of {card.window.total}</span>
      <button type="button" aria-label="Scroll options up" disabled={busy || !!card.draft}
        onClick={() => void act("up")}><LuArrowUp/></button>
      <button type="button" aria-label="Scroll options down" disabled={busy || !!card.draft}
        onClick={() => void act("down")}><LuArrowDown/></button>
    </div>}
    <div className="mc-ask-options" ref={options}>
      {card.options.map((label,i) => {
        const recommended = /\s*\(recommended\)\s*$/i;
        return <button key={i} type="button" disabled={busy || !!card.draft || (!showInput && !!images.length)} onClick={() => void act({index:i})}>
          <span>{offset+i+1}</span><strong dir="auto">{label.replace(recommended, "")}
            {recommended.test(label) && <small>Recommended</small>}</strong>
        </button>;
      })}
      {card.draft ? <div className="mc-form-meta">Current answer in Codex
        <div dir="auto" className="mc-form-draft">{card.draft}</div>
      </div> :
        showInput && <label>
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
      </label>}
    </div>
    <PromptImages images={card.draft ? undefined : images} disabled={busy} onRemove={id => update({images: images.filter(image => image.id !== id)})}/>
    <footer>
      {error ? <span className="mc-ask-image-note" role="alert">{error}</span> : !card.draft && !showInput && filled ?
        <span className="mc-ask-image-note">Scroll to the answer field to submit your draft.</span> : !card.draft && !!images.length &&
        <span className="mc-ask-image-note">{backend === "ssh" || serverId
          ? "Images upload to this SSH host when you reply." : "Your reply will include image paths."}</span>}
      <button type="button" disabled={busy || (!showInput && filled && !card.draft)} onClick={submit} data-filled={filled || !!card.draft || undefined}>
        {card.draft ? "Submit existing answer" : questionButtonLabel(card, text, !!images.length)}
      </button>
    </footer>
  </section>;
}
