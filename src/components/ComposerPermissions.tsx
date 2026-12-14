import { useEffect, useRef, useState } from "react";
import { LuHand, LuShieldAlert, LuShieldCheck } from "react-icons/lu";
import { confirmAction } from "../lib/prompt-modal";
import { getTerminalActions } from "../lib/terminal-actions";
import type { PermissionMode } from "../lib/composer-permissions";
import type { ComposerTarget } from "./ComposerPicker";

const choices = [
  { mode: "ask", label: "Ask for approval", Icon: LuHand },
  { mode: "auto", label: "Approve for me", Icon: LuShieldCheck },
  { mode: "full", label: "Full access", Icon: LuShieldAlert },
] as const;

type Props = Pick<ComposerTarget, "terminalId" | "terminalType" | "sessionId" | "state">;

function permissionDetails(terminalType: Props["terminalType"]): Record<PermissionMode, string> {
  return {
    ask: "The CLI will ask you to review actions that need approval.",
    auto: terminalType === "agy"
      ? "Antigravity reviews edits and commands in Auto mode. Some actions can still need your approval."
      : terminalType === "claude"
        ? "Claude will review actions in Auto mode if your account supports it."
        : "Codex will review approval requests automatically in the workspace sandbox.",
    full: terminalType === "codex"
      ? "Codex can run commands without approval or sandbox restrictions. Only use this in a trusted environment."
      : "The CLI can edit files and run commands without asking. Only use this in a trusted environment.",
  };
}

export async function restartWithPermission(
  { terminalId, terminalType, state, sessionId }: Props,
  mode: PermissionMode,
  anchor: React.RefObject<HTMLElement | null>,
) {
  if (mode === state.launchedPermission || !state.isCurrent()) return;
  const actions = getTerminalActions(terminalId);
  const choice = choices.find(c => c.mode === mode);
  if (!actions || !choice || !await confirmAction({
    title: "Restart this pane with “" + choice.label + "”?",
    detail: permissionDetails(terminalType)[mode] + " Running work will stop. " +
      (sessionId ? "MADE will try to resume this conversation." : "A new conversation will start."),
    confirmLabel: "Restart pane",
    danger: mode === "full",
  })) return;
  if (!anchor.current?.isConnected || !state.isCurrent() || getTerminalActions(terminalId) !== actions) return;
  state.setPermission(mode);
  actions.restart();
}

export default function ComposerPermissions(props: Props) {
  const { terminalType, state } = props;
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const active = state.launchedPermission;
  const selected = choices.find(c => c.mode === active);
  const details = permissionDetails(terminalType);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  async function choose(choice: Pick<typeof choices[number], "mode" | "label">) {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
    await restartWithPermission(props, choice.mode, box);
  }

  return <div ref={box} className="mc-permissions"
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => {
      if (e.key === "Escape" && open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setOpen(true);
        requestAnimationFrame(() => {
          const items = Array.from(menu.current?.querySelectorAll("button") ?? []);
          const index = items.findIndex(item => item === document.activeElement);
          const next = index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
          items[next]?.focus();
        });
      }
    }}>
    <button ref={trigger} aria-label="Permissions" aria-expanded={open} aria-haspopup="menu"
      data-tooltip={"Permissions · " + (selected?.label ?? "CLI default")}
      disabled={!state.ready} onClick={() => setOpen(!open)}>
      {active === "auto" ? <LuShieldCheck size={14}/> : <LuShieldAlert size={14}/>}
    </button>
    {open && <div ref={menu} className="mc-permission-menu" data-mc-popup role="menu" aria-label="Permissions">
      {choices.map(({ Icon, ...choice }) =>
        <button key={choice.mode} role="menuitemradio" aria-checked={active === choice.mode}
          data-mode={choice.mode} data-tooltip={details[choice.mode]} onClick={() => void choose(choice)}>
          <span aria-hidden="true"/><Icon size={14}/>{choice.label}
        </button>
      )}
    </div>}
  </div>;
}
