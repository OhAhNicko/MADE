import { useEffect, useRef, useState } from "react";
import { LuHand, LuShieldAlert, LuShieldCheck, LuSlidersHorizontal } from "react-icons/lu";
import { confirmAction } from "../lib/prompt-modal";
import { getTerminalActions } from "../lib/terminal-actions";
import type { PermissionMode } from "../lib/composer-permissions";
import { changeSessionPermission } from "../lib/session-permissions";
import type { Frame, QueueWriter } from "../lib/queue-transport";
import type { ComposerTarget } from "./ComposerPicker";

const choices = [
  { mode: "ask", label: "Ask for approval", Icon: LuHand },
  { mode: "auto", label: "Approve for me", Icon: LuShieldCheck },
  { mode: "full", label: "Full access", Icon: LuShieldAlert },
] as const;

export type PermissionTarget = Pick<ComposerTarget, "terminalId" | "terminalType" | "sessionId" | "state"> & {
  read: () => Promise<Frame>;
  write: QueueWriter;
  openTerminal: () => void;
  blocked: boolean;
  onError: (message: string) => void;
};

function permissionDetails(terminalType: PermissionTarget["terminalType"]): Record<PermissionMode, string> {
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

async function restartWithPermission(
  { terminalId, terminalType, state, sessionId }: PermissionTarget,
  mode: PermissionMode,
  anchor: React.RefObject<HTMLElement | null>,
) {
  if (!state.isCurrent()) return;
  const actions = getTerminalActions(terminalId);
  const choice = choices.find(c => c.mode === mode);
  if (!actions || !choice || !await confirmAction({
    title: "Restart this pane with “" + choice.label + "”?",
    detail: "Live switching is unavailable. " + permissionDetails(terminalType)[mode] + " Running work will stop. " +
      (sessionId ? "MADE will try to resume this conversation." : "A new conversation will start."),
    confirmLabel: "Restart pane",
    danger: mode === "full",
  })) return;
  if (!anchor.current?.isConnected || !state.isCurrent() || getTerminalActions(terminalId) !== actions) return;
  state.setPermission(mode);
  actions.restart();
}

export async function choosePermission(target: PermissionTarget, mode: PermissionMode | "check",
  anchor: React.RefObject<HTMLElement | null>) {
  const { state, terminalType, read, write, onError } = target;
  const current = () => !!anchor.current?.isConnected && state.isCurrent() && !state.isPasting();
  if (target.blocked || state.permissionBusy || !current() || state.permission === mode) return;
  onError("");
  state.setPermissionBusy(true);
  try {
    // Full access in Claude and Antigravity requires a launch flag.
    if (terminalType !== "codex" && (mode === "full" || state.launchedPermission === "full")) {
      if (mode !== "check") await restartWithPermission(target, mode, anchor);
      return;
    }
    if (mode === "full" && !await confirmAction({
      title: "Use Full access in this conversation?",
      detail: permissionDetails(terminalType).full, confirmLabel: "Use Full access", danger: true,
    })) return;
    if (!current()) return;
    const result = await changeSessionPermission(terminalType, mode, { current, read, write });
    if (!current()) return;
    if (result === "busy") {
      onError("Wait for the agent to finish and clear any terminal draft before changing permissions.");
    } else if (result === "review") {
      onError("Check the permissions in Terminal. Your conversation is still open.");
      if (target.terminalType !== "codex") target.openTerminal();
    } else if (result === "unavailable") {
      if (mode !== "check") await restartWithPermission(target, mode, anchor);
    } else if (result !== "cancelled") {
      state.reportPermission(result);
    }
  } catch {
    if (current()) onError("Could not verify the permission mode. Check Terminal.");
  } finally {
    if (state.isCurrent()) state.setPermissionBusy(false);
  }
}

export default function ComposerPermissions(props: PermissionTarget & { onTools: () => void }) {
  const { terminalType, state } = props;
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const active = state.permission;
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
    await choosePermission(props, choice.mode, box);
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
    <button ref={trigger} data-mc-command="permissions" aria-label="Permissions" aria-expanded={open} aria-haspopup="menu"
      data-tooltip={"Permissions · " + (selected?.label ?? "CLI default")}
      disabled={!state.ready || props.blocked || state.permissionBusy} onClick={() => setOpen(!open)}>
      {active === "auto" ? <LuShieldCheck size={14}/> : <LuShieldAlert size={14}/>}
    </button>
    {open && <div ref={menu} className="mc-permission-menu" data-mc-popup role="menu" aria-label="Permissions">
      {choices.map(({ Icon, ...choice }) =>
        <button key={choice.mode} role="menuitemradio" aria-checked={active === choice.mode}
          data-mode={choice.mode} data-tooltip={details[choice.mode]} onClick={() => void choose(choice)}>
          <span aria-hidden="true"/><Icon size={14}/>{choice.label}
        </button>
      )}
      <button type="button" className="mc-access-link" role="menuitem" onClick={() => {
        setOpen(false);
        props.onTools();
      }}><span/><LuSlidersHorizontal size={14}/>Tools &amp; access</button>
    </div>}
  </div>;
}
