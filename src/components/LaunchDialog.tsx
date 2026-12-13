import { AntigravityIcon } from "./AntigravityIcon";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { LuGitCompare, LuGlobe, LuKanban, LuTerminal } from "react-icons/lu";
import { SiClaude, SiOpenai } from "react-icons/si";
import type { PaneLayout, TerminalType } from "../types";
import ModalCloseButton from "./ModalCloseButton";
import "./TemplatePicker.css";

export const FLEET_AGENTS: { type: TerminalType; label: string; description: string }[] = [
  { type: "claude", label: "Claude", description: "Claude Code" },
  { type: "codex", label: "Codex", description: "Codex CLI" },
  { type: "agy", label: "Antigravity", description: "Antigravity CLI" },
  { type: "shell", label: "Shell", description: "Default shell for this project" },
];

export const AGENT_ICON = {
  claude: SiClaude, codex: SiOpenai, agy: AntigravityIcon, shell: LuTerminal, devserver: LuTerminal,
};

export const EXTRAS = [
  { type: "codereview", label: "Git diff", description: "Git diff viewer", Icon: LuGitCompare },
  { type: "browser", label: "Preview", description: "Built-in web preview", Icon: LuGlobe },
  { type: "kanban", label: "Tasks", description: "Kanban task board", Icon: LuKanban },
] as const;

// Draw the actual split tree without mounting terminals or registering panes.
export function renderLaunchGrid(
  pane: PaneLayout,
  renderLeaf: (leaf: Exclude<PaneLayout, { type: "split" }>, size: number) => ReactNode,
  size = 100,
): ReactNode {
  if (pane.type !== "split") return renderLeaf(pane, size);
  return (
    <div className="launch-split" data-direction={pane.direction} style={{ flex: size }}>
      {renderLaunchGrid(pane.children[0], renderLeaf, pane.sizes?.[0] ?? 50)}
      {renderLaunchGrid(pane.children[1], renderLeaf, pane.sizes?.[1] ?? 50)}
    </div>
  );
}

export function LaunchDialog({ onClose, children, batchCount }: {
  onClose: () => void;
  children: ReactNode;
  batchCount?: number;
}) {
  const batch = batchCount !== undefined;
  const panel = useRef<HTMLDivElement>(null);
  // The compact and portrait layouts reflow first. For smaller webviews and
  // larger UI fonts, fit the resulting panel as a whole without clipping it.
  useLayoutEffect(() => {
    const node = panel.current!;
    const fit = () => {
      const scale = Math.min(1, (window.innerWidth - 24) / node.offsetWidth, (window.innerHeight - 24) / node.offsetHeight);
      node.style.transform = scale < 1 ? `scale(${Math.max(0.01, scale)})` : "";
    };
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    window.addEventListener("resize", fit);
    fit();
    const previous = document.activeElement;
    node.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className="launch-backdrop" onClick={onClose}>
      <div className={batch ? "launch pane-batch" : "launch"} ref={panel}
        data-ctx-surface={batch ? "pane-batch" : undefined}
        data-ctx-has-choices={batch ? !!batchCount : undefined} role="dialog" aria-modal="true" tabIndex={-1}
        aria-labelledby="launch-title" onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key !== "Tab") return;
          const controls = e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled");
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (e.shiftKey && (e.target === first || e.target === panel.current)) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && e.target === last) {
            e.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="launch-close"><ModalCloseButton onClose={onClose} /></div>
        {children}
      </div>
    </div>
  );
}
