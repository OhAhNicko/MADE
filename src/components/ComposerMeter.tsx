import { useId, useLayoutEffect, useRef, useState } from "react";
import type { MeterLine } from "../lib/composer-usage";

interface Props {
  kind: "context" | "usage";
  lines: MeterLine[];
}

/** The tooltip belongs to the dock, so native clipping and narrow split
 * boundaries work the same way as they do for the permission picker. */
export default function ComposerMeter({ kind, lines: measurements }: Props) {
  const lines: MeterLine[] = measurements.length ? measurements : [{
    label: kind === "usage" ? "Account usage" : "Context",
    value: "No reading from CLI", percent: null,
  }];
  const id = useId();
  const marker = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const button = marker.current;
    const popup = tip.current;
    const toolbar = popup?.offsetParent;
    if (!open || !button || !popup || !toolbar) return;
    const place = () => {
      const area = toolbar.getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      const edge = kind === "usage" ? bounds.left : bounds.right - popup.offsetWidth;
      const left = Math.max(0, Math.min(edge - area.left, area.width - popup.offsetWidth));
      popup.style.left = left + "px";
      popup.style.bottom = (area.bottom - bounds.top + 8) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(toolbar);
    observer.observe(popup);
    return () => observer.disconnect();
  }, [open, kind, lines.length]);

  const description = lines.map(l => [l.label, l.ring, l.value].filter(Boolean).join(" ")).join(", ");
  return <span ref={marker} className={`mc-meter mc-meter-${kind}`} tabIndex={0} role="img"
    aria-label={description} aria-describedby={open ? id : undefined}
    onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
    onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
    onKeyDown={e => {
      if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); }
    }}>
    <svg aria-hidden="true" width={lines.length > 1 ? 20 : 16} height={lines.length > 1 ? 20 : 16}
      viewBox="0 0 20 20" fill="none">
      {lines.map(({ label, percent }, i) => <g key={label} strokeWidth={lines.length > 1 ? 2 : 2.5}>
        <circle cx="10" cy="10" r={i ? 5 : 8.5} stroke="#4b4b4b"/>
        {percent == null ? <path d="M7 10h6" stroke="currentColor" strokeWidth="1.5"/> :
        <circle cx="10" cy="10" r={i ? 5 : 8.5} stroke={i ? "#bcbcbc" : "currentColor"}
          transform="rotate(-90 10 10)" pathLength="100" strokeDasharray={percent + " 100"}/>}
      </g>)}
    </svg>
    {open && <span ref={tip} data-mc-popup className="mc-meter-tip" role="tooltip" id={id}>
      {lines.map(line => <span className="mc-meter-row" key={line.label}>
        <span className="mc-meter-label">
          <strong>{line.label}</strong>{line.ring && <small>{line.ring}</small>}
          <span>{line.value}</span>
        </span>
        {line.percent != null && <span className="mc-meter-track"><span style={{ width: line.percent + "%" }}/></span>}
      </span>)}
    </span>}
  </span>;
}
