import { memo, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { LuArrowDown } from "react-icons/lu";
import { visibleTurn, type ChatTurn } from "../lib/composer-turns";

interface Props {
  turns: ChatTurn[];
  log: RefObject<HTMLDivElement | null>;
  follow: RefObject<boolean>;
  visible: boolean;
}

function ComposerTurnRail({ turns, log, follow, visible }: Props) {
  const rail = useRef<HTMLElement>(null);
  const previewId = useId();
  const [active, setActive] = useState(-1);
  const [away, setAway] = useState(false);
  const [preview, setPreview] = useState<number>();
  const card = useRef<HTMLDivElement>(null);
  // Several short turns can share the same clamped scroll position. Keep the
  // chosen one highlighted until the reader actually scrolls away.
  const chosen = useRef<{ index: number; top: number; prompt: string } | null>(null);

  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !visible) {
      setPreview(undefined);
      return;
    }
    const prompts = el.querySelectorAll<HTMLElement>(".mc-user");
    let offsets: number[] = [];
    function track() {
      if (!el) return;
      const { scrollTop, scrollHeight, clientHeight } = el;
      setAway(scrollHeight - scrollTop - clientHeight >= 48);
      const jump = chosen.current;
      if (jump && Math.abs(jump.top - scrollTop) < 1 && turns[jump.index]?.prompt === jump.prompt) {
        setActive(jump.index);
        return;
      }
      chosen.current = null;
      setActive(visibleTurn(offsets, scrollTop, clientHeight, scrollHeight));
    }
    const measure = () => {
      // Only reread layout after a transcript or geometry change. Expanding
      // command output and wrapping long replies both move later prompts.
      // Overlay scrollbars take no layout space. Use the actual occupied
      // width so the marks stay beside the scrollbar and out of the text.
      el.parentElement?.style.setProperty("--mc-scrollbar", (el.offsetWidth - el.clientWidth) + "px");
      offsets = Array.from(prompts, prompt => prompt.offsetTop);
      track();
    };
    const onScroll = () => {
      track();
      if (!chosen.current) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    };
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    measure();
    el.addEventListener("scroll", onScroll);
    return () => {
      el.removeEventListener("scroll", onScroll);
      resize.disconnect();
    };
  }, [visible, turns, log, follow]);

  useLayoutEffect(() => {
    const nav = rail.current;
    const mark = nav?.children[active] as HTMLElement | undefined;
    if (!nav || !mark || nav.matches(":hover")) return;
    if (mark.offsetTop < nav.scrollTop || mark.offsetTop + mark.offsetHeight > nav.scrollTop + nav.clientHeight) {
      nav.scrollTop = mark.offsetTop - nav.clientHeight / 2;
    }
  }, [active, visible, turns.length]);

  function jump(index: number) {
    const el = log.current;
    const prompt = el?.querySelectorAll<HTMLElement>(".mc-user")[index];
    if (!el || !prompt) return;
    el.scrollTop = Math.max(0, prompt.offsetTop - 12);
    chosen.current = { index, top: el.scrollTop, prompt: turns[index].prompt };
    follow.current = index === turns.length - 1 && el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setActive(index);
    setPreview(undefined);
  }

  // Align the first prompt line with its mark. Clamp using the actual card
  // height so shorter previews can stay aligned near the bottom, too.
  useLayoutEffect(() => {
    const nav = rail.current;
    const el = log.current;
    const popup = card.current;
    const mark = preview == null ? null : nav?.children[preview];
    if (!nav || !el || !popup || !mark) return;
    const place = () => {
      const rect = mark.getBoundingClientRect();
      const y = rect.top + rect.height / 2 - el.getBoundingClientRect().top;
      if (y < 0 || y > el.clientHeight) {
        setPreview(undefined);
        return;
      }
      const style = getComputedStyle(popup);
      const top = y - popup.clientTop - parseFloat(style.paddingTop) - parseFloat(style.lineHeight) / 2;
      popup.style.top = Math.max(2, Math.min(top, el.clientHeight - popup.offsetHeight - 2)) + "px";
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(popup);
    resize.observe(el);
    resize.observe(nav);
    nav.addEventListener("scroll", place);
    return () => {
      nav.removeEventListener("scroll", place);
      resize.disconnect();
    };
  }, [log, preview, visible, turns.length]);

  function latest() {
    const el = log.current;
    if (!el) return;
    chosen.current = null;
    setPreview(undefined);
    follow.current = true;
    el.scrollTop = el.scrollHeight;
    setActive(turns.length - 1);
    setAway(false);
  }

  if (!visible) return null;
  const entry = preview == null ? undefined : turns[preview];
  return <>
    {away && <button className="mc-jump-latest" type="button" aria-label="Jump to latest"
      data-tooltip="Jump to latest" onClick={latest}><LuArrowDown size={16}/></button>}
    {turns.length > 0 && <nav ref={rail} className="mc-turns" aria-label="Conversation prompts"
      onMouseLeave={() => setPreview(undefined)}
      onWheel={e => {
        const nav = e.currentTarget;
        if (nav.scrollHeight <= nav.clientHeight && !e.ctrlKey) {
          log.current?.scrollBy(0, e.deltaY);
        }
      }}
      onBlur={() => setPreview(undefined)}
      onKeyDown={e => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setPreview(undefined);
          return;
        }
        const marks = e.currentTarget.querySelectorAll("button");
        const i = Array.from(marks).findIndex(mark => mark === e.target);
        const next = { ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: marks.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        e.stopPropagation();
        marks[Math.max(0, Math.min(marks.length - 1, next))]?.focus();
      }}>
      {turns.map((turn, i) => <button key={i} type="button" className="mc-turn-mark"
        data-ctx-surface="composer-chat" data-ctx-label={turn.prompt}
        aria-current={i === active ? "location" : undefined}
        aria-label={"Prompt " + (i + 1) + ", " + turn.prompt.slice(0, 120)}
        aria-describedby={preview === i ? previewId : undefined}
        tabIndex={i === Math.max(0, active) ? 0 : -1}
        onMouseEnter={() => setPreview(i)}
        onFocus={() => setPreview(i)}
        onClick={() => jump(i)}/>)}
    </nav>}
    {entry && <div ref={card} id={previewId} role="tooltip" className="mc-turn-preview">
      <strong>{entry.prompt.slice(0, 512)}</strong>
      {entry.reply && <span>{entry.reply.slice(0, 768)}</span>}
    </div>}
  </>;
}

export default memo(ComposerTurnRail);
