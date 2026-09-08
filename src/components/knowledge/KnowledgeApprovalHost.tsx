import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useOverlayToast } from "../../lib/useOverlayToast";
import type { OverlayRect } from "../../lib/overlay-bridge";
import { projectLeafName, sameProjectPath } from "../../lib/knowledge/keys";
import { KNOWLEDGE_CLI_PRODUCT_NAME } from "../../lib/knowledge/mcp";
import type { KnowledgeCli } from "../../lib/knowledge/types";
import { findAllTerminalIds } from "../../lib/layout-utils";
import { useAppStore } from "../../store";
import { getProjectColor } from "../../store/recentProjectsSlice";

/**
 * The approve/deny surface for agent writes under the `ask` policy.
 *
 * The service parks the write, emits `made:knowledge-approval`, and waits;
 * `knowledge_respond_approval` releases it. Until 2026-08-08 NOTHING listened
 * to that event — the emitter, the responder command and the footer's pending
 * count all existed and were individually tested, while every ask-policy
 * write could only ever time out to a denial. Found live in runtime step 9.3,
 * after four static review waves missed the hole between two verified ends.
 *
 * An overlay toast, not a DOM card: panes are native pane territory, where
 * DOM can never paint above the child HWNDs.
 *
 * WHERE and WHAT (user, 2026-09-08 — two identical cards, answered blind):
 * each request is its own card, anchored to the top-right of the pane whose
 * agent asked, so the project and the agent are unmistakable; a pane that is
 * not on screen (another tab) sends its card to the pane area instead, with
 * the project as the headline and the tab named in the line under it. One
 * card per anchor at a time — the next request on the same pane waits its
 * turn. A click elsewhere is the user going on with their work, not a
 * verdict, so it never dismisses a card; only the X does.
 *
 * DUPLICATES are the service's job: answering one request releases every
 * other parked write that verdict covers ("Allow session" = the same agent
 * session, "Trust project" = the whole project) and announces the ids on
 * `made:knowledge-approval-resolved`, so the covered cards vanish instead of
 * asking again for what is already granted. Dismissing hides a card without
 * answering it — the service's own window then denies it.
 */
interface ApprovalRequest {
  requestId: string;
  projectPath: string;
  agentKind: string;
  /** The asking pane's terminal id (MADE_PANE_ID), when attribution held. */
  paneId: string | null;
  method: string;
}

type Anchor = { key: string; rect: OverlayRect };

const APPROVAL_EVENT = "made:knowledge-approval";
const RESOLVED_EVENT = "made:knowledge-approval-resolved";

/** What the agent is asking to do, in the user's words. */
const METHOD_PHRASE: Record<string, string> = {
  create_note: "create a note",
  update_note: "update a note",
  update_state: "update the project state",
  add_decision: "record a decision",
  add_learning: "record a learning",
  create_handoff: "write a handoff",
  create_task: "add a task",
  update_task: "update a task",
  link_entities: "link two notes",
};

function methodPhrase(method: string): string {
  const bare = method.replace(/^knowledge_/, "");
  // Honest even for methods added later: "add_decision" → "add decision".
  return METHOD_PHRASE[bare] ?? bare.replace(/_/g, " ");
}

function agentName(kind: string): string {
  return KNOWLEDGE_CLI_PRODUCT_NAME[kind as KnowledgeCli] ?? kind;
}

function rectOf(el: Element): OverlayRect | null {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return {
    x: Math.round(r.x),
    y: Math.round(r.y),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

/**
 * Where a request's card goes: the asking pane while it is on screen, else
 * the pane area (the grid root), else the window. The key is what "same
 * anchor" means for the one-card-per-anchor rule.
 */
function anchorFor(paneId: string | null): Anchor {
  if (paneId) {
    const el = document.querySelector(`[data-terminal-id="${CSS.escape(paneId)}"]`);
    // The surface below the header: native panes put the id on that element
    // already, xterm panes mark it as a child. Never the header — its
    // hover controls live in the corner the card takes.
    const surface = el?.querySelector("[data-terminal-surface]") ?? el;
    const rect = surface ? rectOf(surface) : null;
    if (rect) return { key: paneId, rect };
  }
  const grid = document.querySelector("[data-grid-root]");
  const rect = grid ? rectOf(grid) : null;
  if (rect) return { key: "grid", rect };
  return {
    key: "window",
    rect: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
  };
}

/**
 * Anchors for every queued request, re-read each frame while any card is up.
 * A rAF re-read of rendered geometry, not a ResizeObserver: position-only
 * moves (a splitter drag, a tab switch) never resize the pane element.
 */
function useAnchors(queue: ApprovalRequest[]): Record<string, Anchor> {
  const [anchors, setAnchors] = useState<Record<string, Anchor>>({});
  const membership = queue.map((r) => `${r.requestId}:${r.paneId ?? ""}`).join("|");
  useEffect(() => {
    if (queue.length === 0) {
      setAnchors({});
      return;
    }
    let raf = 0;
    let last = "";
    const tick = () => {
      const next: Record<string, Anchor> = {};
      for (const r of queue) next[r.requestId] = anchorFor(r.paneId);
      const json = JSON.stringify(next);
      if (json !== last) {
        last = json;
        setAnchors(next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // `membership` is the queue's identity; the queue object itself changes
    // on every state update without changing what is anchored.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membership]);
  return anchors;
}

/** The tab a terminal lives in, for naming the pane when it is off screen. */
function tabNameForTerminal(terminalId: string | null): string | null {
  if (!terminalId) return null;
  const tab = useAppStore
    .getState()
    .tabs.find((t) => t.layout && findAllTerminalIds(t.layout).includes(terminalId));
  return tab ? tab.customName || tab.name : null;
}

/** The project's own color, as the tab bar shows it, or nothing. */
function railColorFor(projectPath: string): string | undefined {
  const colors = useAppStore.getState().projectColors;
  for (const [path, id] of Object.entries(colors)) {
    if (sameProjectPath(path, projectPath)) return getProjectColor(id) ?? undefined;
  }
  return undefined;
}

type Verdict = "approve" | "always" | "deny" | "dismiss";

function ApprovalCard({
  request,
  open,
  anchor,
  onRespond,
}: {
  request: ApprovalRequest;
  open: boolean;
  anchor: Anchor | null;
  onRespond: (request: ApprovalRequest, verdict: Verdict) => void;
}) {
  const onPane = !!request.paneId && anchor?.key === request.paneId;
  const tabName = onPane ? null : tabNameForTerminal(request.paneId);
  const who = tabName ? `${agentName(request.agentKind)} in ${tabName}` : agentName(request.agentKind);

  useOverlayToast({
    id: `knowledge-approval-${request.requestId}`,
    open: open && !!anchor,
    rect: anchor?.rect ?? null,
    dismissOnOutsidePointer: false,
    payload:
      open && anchor
        ? {
            placement: "anchored",
            variant: "surface",
            layout: "card",
            railColor: railColorFor(request.projectPath),
            title: projectLeafName(request.projectPath) || request.projectPath,
            detailTooltip: request.projectPath,
            detail: `${who} wants to ${methodPhrase(request.method)}`,
            // Labels match the SERVICE's real semantics (verified 2026-08-08):
            // "approve" grants the whole agent session, and "always" flips the
            // project's policy to trusted PERMANENTLY.
            buttons: [
              { label: "Allow session", action: "approve", variant: "primary" },
              { label: "Trust project", action: "always", variant: "quiet" },
              { label: "Deny", action: "deny", variant: "danger" },
            ],
            dismissable: true,
          }
        : null,
    onAction: (action) => {
      onRespond(
        request,
        action === "approve" || action === "always" || action === "deny" ? action : "dismiss",
      );
    },
  });

  return null;
}

export default function KnowledgeApprovalHost() {
  const [queue, setQueue] = useState<ApprovalRequest[]>([]);

  useEffect(() => {
    const unlisteners: UnlistenFn[] = [];
    // StrictMode-safe listen (the KnowledgeEngine pattern): the throwaway
    // mount's cleanup can run before the handles resolve.
    let disposed = false;
    const keep = (p: Promise<UnlistenFn>) =>
      void p.then((handle) => {
        if (disposed) handle();
        else unlisteners.push(handle);
      });

    keep(
      listen<Record<string, unknown>>(APPROVAL_EVENT, (event) => {
        if (disposed) return;
        const p = event.payload ?? {};
        const requestId = typeof p.requestId === "string" ? p.requestId : "";
        if (!requestId) return;
        const request: ApprovalRequest = {
          requestId,
          projectPath: typeof p.projectPath === "string" ? p.projectPath : "",
          agentKind: typeof p.agentKind === "string" ? p.agentKind : "",
          paneId: typeof p.paneId === "string" && p.paneId ? p.paneId : null,
          method: typeof p.method === "string" ? p.method : "write",
        };
        setQueue((prev) =>
          prev.some((r) => r.requestId === requestId) ? prev : [...prev, request],
        );
      }),
    );
    keep(
      listen<{ requestIds?: unknown }>(RESOLVED_EVENT, (event) => {
        if (disposed) return;
        const ids = Array.isArray(event.payload?.requestIds)
          ? event.payload.requestIds.filter((id): id is string => typeof id === "string")
          : [];
        if (ids.length > 0) setQueue((prev) => prev.filter((r) => !ids.includes(r.requestId)));
      }),
    );
    return () => {
      disposed = true;
      for (const un of unlisteners) un();
    };
  }, []);

  const anchors = useAnchors(queue);

  const respond = (request: ApprovalRequest, verdict: Verdict) => {
    setQueue((prev) => prev.filter((r) => r.requestId !== request.requestId));
    if (verdict === "dismiss") return;
    // The answer names every request it covered; drop those cards at once
    // rather than waiting for the resolved event to arrive. A request the
    // service already timed out answers with a clean "no longer waiting"
    // error, which is not the user's problem.
    void invoke<string[]>("knowledge_respond_approval", {
      requestId: request.requestId,
      verdict,
    })
      .then((resolved) => {
        if (Array.isArray(resolved) && resolved.length > 0) {
          setQueue((prev) => prev.filter((r) => !resolved.includes(r.requestId)));
        }
      })
      .catch(() => {});
  };

  // One card per anchor: the first request on a pane (or on the pane area)
  // shows; later ones on the same anchor wait for it to be answered.
  const shown = new Set<string>();
  return (
    <>
      {queue.map((request) => {
        const anchor = anchors[request.requestId] ?? null;
        const open = !!anchor && !shown.has(anchor.key);
        if (open) shown.add(anchor!.key);
        return (
          <ApprovalCard
            key={request.requestId}
            request={request}
            open={open}
            anchor={anchor}
            onRespond={respond}
          />
        );
      })}
    </>
  );
}
