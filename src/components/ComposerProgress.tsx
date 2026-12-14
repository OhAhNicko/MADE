import { useEffect, useRef, useState } from "react";
import { LuLoaderCircle } from "react-icons/lu";
import { elapsedLabel } from "../lib/composer-activity";

interface TimerProps {
  start?: number;
  duration?: number;
  running: boolean;
  finished: boolean;
}

/** Only the visible running turn ticks. Historical turns get a measured
 * duration from the transcript, with a local fallback for live-only panes. */
export function TurnTime({ start, duration, running, finished }: TimerProps) {
  const began = useRef<number | null>(null);
  const [elapsed, setElapsed] = useState<number>();
  useEffect(() => {
    if (duration != null) return;
    if (finished && began.current != null) {
      setElapsed(Math.max(0, Date.now() - began.current));
      began.current = null;
      return;
    }
    if (!running) return;
    began.current ??= Math.min(start ?? Date.now(), Date.now());
    const from = began.current;
    const tick = () => setElapsed(Math.max(0, Date.now() - from));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [start, duration, running, finished]);
  const ms = duration ?? elapsed;
  if (ms == null || (!running && !finished && duration == null)) return null;
  return <div className="mc-turn-time" role="timer">
    {running && duration == null ? "Working for " : "Worked for "}{ms < 1000 ? "<1s" : elapsedLabel(0, ms)}
  </div>;
}

export function LiveStatus({ label }: { label: string }) {
  return <div className="mc-live-status" role="status" aria-atomic="true">
    <LuLoaderCircle size={15} aria-hidden="true"/><span>{label}</span>
  </div>;
}
