import { useMemo, type RefObject } from "react";
import { useAppStore } from "../store";
import { paneBatchCapacity } from "../lib/pane-batch";
import { TERMINAL_CONFIGS } from "../lib/terminal-config";
import { useOverlayMenu } from "../lib/useOverlayMenu";
import type { OverlayMenuPlacement } from "../lib/overlay-menu-model";

interface AddPaneMenuOptions {
  id: string;
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  placement: OverlayMenuPlacement;
  onClose: () => void;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
}

// Both tab bars share one menu. Only the single-pane rows have a Split Down action.
export function useAddPaneMenu(opts: AddPaneMenuOptions) {
  const cliYolo = useAppStore((s) => s.cliYolo);
  const tab = useAppStore((s) => opts.open ? s.tabs.find((t) => t.id === s.activeTabId) : undefined);
  const wideGrid = useAppStore((s) => s.wideGridLayout);
  const capacity = useMemo(() => tab ? paneBatchCapacity(tab.layout, wideGrid) : 0, [tab, wideGrid]);
  const reason = capacity === 0 ? "The current layout has no free space"
    : capacity === 1 ? "Only one pane fits. Choose an agent above." : undefined;

  useOverlayMenu({
    id: opts.id,
    open: opts.open,
    anchorRef: opts.anchorRef,
    payload: opts.open ? {
      placement: opts.placement,
      width: 220,
      gap: 2,
      hoverTracking: !!opts.onHoverIn,
      sections: [
        {
          title: "Add pane",
          items: (["claude", "codex", "agy", "shell"] as const).map((type) => ({
            actionId: `split:${type}`,
            label: TERMINAL_CONFIGS[type].label,
            iconId: `cli-${type}`,
            badge: cliYolo[type] ? "YOLO" : undefined,
            trailing: { actionId: `split-down:${type}`, iconId: "split-down", title: "Split Down" },
          })),
        },
        {
          items: [{
            actionId: "batch",
            label: "Add multiple panes…",
            iconId: "add-panes",
            disabled: !!reason,
            disabledReason: reason,
          }],
        },
      ],
    } : null,
    onAction(actionId) {
      if (actionId === "__hoverin__") return opts.onHoverIn?.();
      if (actionId === "__hoverout__") return opts.onHoverOut?.();
      if (actionId === "batch") {
        if (tab && !reason) {
          window.dispatchEvent(new CustomEvent("made:add-panes", { detail: { tabId: tab.id } }));
        }
        return;
      }
      const [verb, type] = actionId.split(":");
      if (verb === "split" || verb === "split-down") {
        window.dispatchEvent(new CustomEvent("made:split-terminal", {
          detail: verb === "split-down" ? { type, direction: "vertical" } : { type },
        }));
      }
    },
    onClose: opts.onClose,
  });
}
