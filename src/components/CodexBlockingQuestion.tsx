import { useRef } from "react";
import { useCodexAnswer, type AnswerTarget } from "../hooks/useCodexAnswer";
import PromptImages from "./PromptImages";
import { LuArrowDown, LuArrowUp, LuChevronLeft, LuChevronRight, LuMessageCircleQuestion, LuPencil, LuSquareTerminal } from "react-icons/lu";
import { answerForm, formKey, otherOption, type BlockingCard, type FormAction } from "../lib/codex-blocking";

interface Props extends AnswerTarget {
  card: BlockingCard;
}

export default function CodexBlockingQuestion(props: Props) {
  const { card, openTerminal, terminalId, backend, serverId } = props;
  const identity = formKey(card);
  const input = useRef<HTMLInputElement>(null);
  const { act, retry, draft, update, error, busy, review, sending, pasteImages, options } = useCodexAnswer<FormAction>(
    identity, identity, props, (action, io) => answerForm(card, action, io),
  );
  const disabled = busy || review;
  const terminal = <button type="button" aria-label="Review in Terminal" data-tooltip="Review in Terminal"
    onClick={openTerminal}><LuSquareTerminal size={15}/></button>;
  const notice = review && <div className="mc-form-notice" role="status">
    The question changed or Codex didn’t confirm the answer.
    <button type="button" onClick={retry}>
      Review again
    </button>
  </div>;
  if (card.kind === "codex-confirm") {
    return <section className="mc-ask" data-mc-popup aria-label="Unanswered questions"
      data-ctx-surface="composer-chat" data-ctx-label="Submit with unanswered questions?"
      onKeyDown={e => e.stopPropagation()}>
      <header><LuMessageCircleQuestion size={15}/><strong>Submit with {card.count} unanswered {card.count === 1 ? "question" : "questions"}?</strong>{terminal}</header>
      {notice}
      <footer>
        <button type="button" disabled={disabled} onClick={() => void act({choice:2})}>Go back</button>
        <button type="button" disabled={disabled} data-filled onClick={() => void act({choice:1})}>Submit anyway</button>
      </footer>
    </section>;
  }

  const other = otherOption(card);
  const choices = card.options.filter(option => option !== other);
  const { text, images } = draft;
  const noteChoice = card.mode === "notes" ? card.selected : draft.choice ?? other?.number;
  const note = noteChoice && noteChoice !== other?.number ? choices.find(o => o.number === noteChoice) : undefined;
  const filled = !!text.trim() || !!images.length;
  const showInput = card.mode === "text" || !!note || !!other;
  const editable = !card.draft && showInput;
  const last = card.page === card.count;
  const send = () => {
    if (disabled || (filled && !showInput && !card.draft)) return;
    if (card.draft) void act("accept");
    else if (filled) void act({ text, choice:noteChoice });
    else void act("skip");
  };

  return <section className="mc-ask mc-form" data-mc-popup aria-label="Codex question" aria-busy={busy}
    data-prompt-image-target={editable ? "" : undefined} data-terminal-id={terminalId} onPaste={editable ? pasteImages : undefined}
    data-ctx-surface="composer-chat" data-ctx-label={card.title} onKeyDown={e => {
      e.stopPropagation();
      if (e.target instanceof HTMLInputElement || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "ArrowLeft" && card.page > 1) { e.preventDefault(); void act("previous"); }
      if (e.key === "ArrowRight" && !last) { e.preventDefault(); void act("next"); }
      if (/^[1-9]$/.test(e.key) && choices.some(o => o.number === Number(e.key)) && card.mode === "choices") {
        e.preventDefault(); void act({ choice:Number(e.key) });
      }
    }}>
    <header>
      <LuMessageCircleQuestion size={15}/>
      <strong dir="auto">{card.title}</strong>
      {card.count > 1 && <div className="mc-ask-pages">
        <span>{card.page} of {card.count}</span>
        <button type="button" aria-label="Previous question" disabled={disabled || card.page <= 1}
          onClick={() => void act("previous")}><LuChevronLeft size={14}/></button>
        <button type="button" aria-label="Next question" disabled={disabled || last}
          onClick={() => void act("next")}><LuChevronRight size={14}/></button>
      </div>}
      {terminal}
    </header>
    {card.countdown && <div className="mc-form-meta">Codex will resolve this in {card.countdown}</div>}
    {card.options.length < card.total && <div className="mc-form-more">
      <span>Showing {card.options[0]?.number}–{card.options[card.options.length-1]?.number} of {card.total} options</span>
      <button type="button" disabled={disabled || card.mode !== "choices"} aria-label="Scroll options up" onClick={() => void act("up")}><LuArrowUp/></button>
      <button type="button" disabled={disabled || card.mode !== "choices"} aria-label="Scroll options down" onClick={() => void act("down")}><LuArrowDown/></button>
    </div>}
    <div className="mc-ask-options" ref={options}>
      {choices.map(option => {
        const recommended = /\s*\(recommended\)\s*$/i;
        return <div key={option.number} className="mc-form-choice">
          <button type="button" disabled={disabled || !!card.draft || (card.mode === "notes" && option.number !== card.selected)}
            onClick={() => void act({choice:option.number})}>
            <span>{option.number}</span>
            <strong dir="auto">{option.label.replace(recommended, "")}
              {recommended.test(option.label) && <small>Recommended</small>}
              {option.description && <span className="mc-form-description">{option.description}</span>}
            </strong>
          </button>
          {card.mode === "choices" && !!card.selected && <button className="mc-form-note" type="button" disabled={disabled}
            aria-label={"Add a note to option " + option.number} data-tooltip="Add a note to this answer" onClick={() => {
              update({ choice:option.number });
              requestAnimationFrame(() => input.current?.focus());
            }}><LuPencil size={14}/></button>}
        </div>;
      })}
      {card.draft ? <div className="mc-form-meta">{note ? "Current note for option " + note.number : "Current answer in Codex"}
        <div dir="auto" className="mc-form-draft">{card.draft}</div>
      </div>
        : showInput && <>
          {note && <div className="mc-form-meta">Add a note to option {note.number} · {note.label}
            {card.mode === "choices" && <button type="button" disabled={disabled} onClick={() => update({text:"", images:[], choice:undefined})}>Cancel</button>}
          </div>}
          <label><LuPencil size={14}/><input ref={input} dir="auto" autoComplete="off" maxLength={4096}
            aria-label={note ? "Add a note" : "Type your answer"} placeholder={note ? "Add a note" : "Type your answer"}
            readOnly={disabled} value={text} onChange={event => {
              const value = event.target.value;
              update({ choice:noteChoice || undefined, text:value });
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && filled) {
                event.preventDefault(); send();
              }
            }}/></label>
        </>}
    </div>
    <PromptImages images={card.draft ? undefined : images} disabled={disabled}
      onRemove={id => update({images: images.filter(image => image.id !== id)})}/>
    {notice}
    <footer>
      {error ? <span className="mc-ask-image-note" role="alert">{error}</span> :
        sending && !review ? <span role="status">Waiting for Codex…</span> :
        !card.draft && !showInput && filled ? <span>Scroll to the answer field to submit your draft.</span> :
        !card.draft && !!images.length && <span className="mc-ask-image-note">{backend === "ssh" || serverId
          ? "Images upload to this SSH host when you reply." : "Your reply will include image paths."}</span>}
      <button type="button" disabled={disabled || (filled && !showInput && !card.draft)}
        data-filled={!!card.draft || filled || undefined} onClick={send}>
        {card.draft ? "Submit existing answer" : filled ? "Submit" : last ? "Skip and submit" : "Skip"}
      </button>
    </footer>
  </section>;
}
