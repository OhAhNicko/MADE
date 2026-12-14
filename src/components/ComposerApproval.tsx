import { useRef, useState } from "react";
import { LuChevronRight, LuShieldAlert, LuSquareTerminal } from "react-icons/lu";
import { answerAgyApproval, needsTerminal, type AgyApproval } from "../lib/agy-approval";
import type { Screen } from "../hooks/useComposerScreen";

interface Props {
  prompt?: AgyApproval;
  read: () => Promise<Screen>;
  write: (keys: string) => void;
  current: () => boolean;
  openTerminal: () => void;
}

const labels = ["Run once", "Allow for this conversation", "Always allow in settings", "Cancel"];

export default function ComposerApproval({ prompt, read, write, current, openTerminal }: Props) {
  const panel = useRef<HTMLElement>(null);
  const locked = useRef(false);
  const [confirm, setConfirm] = useState<number>();
  const [status, setStatus] = useState<"ready" | "sending" | "sent" | "review">("ready");

  async function choose(index: number) {
    if (!prompt || locked.current) return;
    if (needsTerminal(prompt, index)) { openTerminal(); return; }
    if ((index === 1 || index === 2) && confirm !== index) {
      setConfirm(index);
      return;
    }
    locked.current = true;
    setStatus("sending");
    const ok = await answerAgyApproval(prompt, index, confirm === index, {
      read, write,
      current: () => !document.hidden && !!panel.current?.isConnected && !!panel.current.getClientRects().length && current(),
    }).catch(() => false);
    if (panel.current) setStatus(ok ? "sent" : "review");
  }

  return <section ref={panel} className="mc-approval" role="group" aria-label="Antigravity request"
    data-ctx-surface="composer-chat" data-ctx-label={prompt?.command ?? ""}>
    <header>
      <LuShieldAlert aria-hidden="true" size={16}/>
      <strong>{prompt ? "Run this command?" : "Antigravity needs your input"}</strong>
    </header>
    {prompt && <>
      {prompt.reason && <p>{prompt.reason}</p>}
      <pre dir="ltr">{prompt.command}</pre>
      {status === "ready" && (confirm === undefined ? (
        <div className="mc-approval-choices">
          {labels.map((label, index) => {
            const review = needsTerminal(prompt, index);
            return <button type="button" key={label} onClick={() => void choose(index)}>
              <span>{index + 1}</span>{label}
              {review && <small>Review in Terminal</small>}
              {(index === 1 || index === 2) && <LuChevronRight size={13} aria-hidden="true"/>}
            </button>;
          })}
        </div>
      ) : <div className="mc-approval-confirm">
        <p>{prompt.options[confirm]}</p>
        <button type="button" onClick={() => setConfirm(undefined)}>Back</button>
        <button type="button" onClick={() => void choose(confirm)}>{labels[confirm]}</button>
      </div>)}
      {status !== "ready" && <p role="status">{status === "review"
        ? "The prompt changed or couldn’t be verified. Review it in Terminal."
        : status === "sent" ? "Waiting for Antigravity…" : "Checking the command…"}</p>}
    </>}
    <footer>
      <button type="button" className="mc-approval-review" onClick={openTerminal}>
        <LuSquareTerminal size={14} aria-hidden="true"/>Review in Terminal
      </button>
    </footer>
  </section>;
}
