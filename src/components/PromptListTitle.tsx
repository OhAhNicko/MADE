import { useId, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent } from "react";
import { heading } from "../lib/prompt-queue";

interface Props {
  text: string;
  number: number;
  visible: boolean;
  disabled: boolean;
  onEdit: () => void;
}

function usePromptPreview<T extends HTMLElement>(text: string, number: number, visible = true, disabled = false) {
  const id = useId();
  const anchor = useRef<T>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<"waiting" | "open">();
  const open = preview === "open" && visible && !disabled;

  function show() {
    if (visible && !disabled && text) setPreview(current => current ?? "waiting");
  }

  useLayoutEffect(() => {
    if (!preview) return;
    const hide = () => setPreview(undefined);
    if (!visible || disabled) return hide();
    const timer = preview === "waiting" ? window.setTimeout(() => setPreview("open"), 400) : undefined;
    function dismiss(event: Event) {
      if (tip.current?.contains(event.target as Node)) return;
      if (event.type === "pointerover" && anchor.current?.contains(event.target as Node)) return;
      if (event instanceof KeyboardEvent && event.key === "Escape" && preview === "open") {
        event.preventDefault();
        event.stopPropagation();
      }
      hide();
    }
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("pointerover", dismiss, true);
    window.addEventListener("blur", hide);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("pointerover", dismiss, true);
      window.removeEventListener("blur", hide);
    };
  }, [preview, visible, disabled]);

  // The positioned ancestor is the Prompts panel or the Chat scroll area.
  // Keep the card inside the pane and touching the title for scrolling.
  useLayoutEffect(() => {
    const title = anchor.current;
    const popup = tip.current;
    const panel = popup?.offsetParent;
    if (!open || !title || !popup || !panel) return;
    const place = () => {
      const bounds = title.getBoundingClientRect();
      const area = panel.getBoundingClientRect();
      const above = bounds.top - area.top - panel.clientTop;
      const below = panel.clientHeight - above - bounds.height;
      const left = Math.min(bounds.left - area.left, panel.clientWidth - popup.offsetWidth - 10);
      popup.style.left = Math.max(10, left) + "px";
      popup.style.maxHeight = Math.max(0, Math.max(above, below) - 10) + "px";
      popup.style.top = (panel.scrollTop + above + (below >= above ? bounds.height - 1 : 1 - popup.offsetHeight)) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(title);
    observer.observe(popup);
    return () => observer.disconnect();
  }, [open]);

  const hover = {
    ref: anchor,
    onPointerEnter: (e: PointerEvent) => { if (!e.buttons && e.pointerType === "mouse") show(); },
    onPointerLeave: () => setPreview(undefined),
  };
  const focus = {
    "aria-describedby": open ? id : undefined,
    onFocus: (e: React.FocusEvent) => { if (e.currentTarget.matches(":focus-visible")) show(); },
    onBlur: () => setPreview(undefined),
  };
  const tooltip = open && <div ref={tip} role="tooltip" id={id} className="mc-meter-tip ple-tip"
    onClick={e => e.preventDefault()}>
    <div className="ple-tip-label"><strong>Prompt {number}</strong>
      <div>{anchor.current?.tagName === "SUMMARY"
        ? anchor.current.closest("details")?.open ? "Click to collapse" : "Click to expand"
        : "Click text to edit"}</div>
    </div>
    <div className="ple-tip-body">{text}</div>
  </div>;
  return { hover, focus, tooltip };
}

export function PromptSummary({ text, number, children }: { text: string; number: number; children: ReactNode }) {
  const { hover, focus, tooltip } = usePromptPreview<HTMLElement>(text, number);
  return <summary {...hover} {...focus}>{children}{tooltip}</summary>;
}

export default function PromptListTitle({ text, number, visible, disabled, onEdit }: Props) {
  const { hover, focus, tooltip } = usePromptPreview<HTMLDivElement>(text, number, visible, disabled);
  return <div {...hover} className="ple-summary">
    <button type="button" className="ple-text" disabled={disabled}
      aria-label={"Edit prompt " + number} {...focus} onClick={onEdit}>
      <span>{heading(text) || "Empty prompt"}</span>
    </button>
    {tooltip}
  </div>;
}
