import { agyTitleCommand, parseAgyReading, type AgyReading } from "./agy-meter.ts";
import type { PaneLayout, PaneLeaf, ProjectSession, SessionIndexEntry, TerminalBackend, TerminalType } from "../types";

export function validSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** A saved launch is scoped to the CLI, machine, directory AND exact id.
 * Raw ids written by older, directory-based guesses have no such binding. */
export function sessionScope(type: TerminalType, backend: TerminalBackend, project: string, host = "") {
  let path = project.replace(/\\/g, "/").replace(/\/+$/, "") || (project.startsWith("/") ? "/" : "");
  if (backend === "windows") path = path.toLowerCase();
  return JSON.stringify([type, backend, host, path]);
}

export function sessionBinding(scope: string, id: string) {
  return scope + ":" + id;
}

export function boundSession(leaf: Pick<PaneLeaf, "sessionResumeId" | "sessionBinding">, scope: string) {
  const id = leaf.sessionResumeId;
  return validSessionId(id) && leaf.sessionBinding === sessionBinding(scope, id) ? id : undefined;
}

export function ownsSession(session: ProjectSession, scope: string) {
  return validSessionId(session.id) && session.madeBinding === sessionBinding(scope, session.id);
}

export function liveSessionIds(tabs: readonly { layout?: PaneLayout | null }[], except?: string) {
  const ids = new Set<string>();
  const visit = (node: PaneLayout) => {
    if (node.type === "split") node.children.forEach(visit);
    if (node.type === "terminal" && node.terminalId !== except && node.sessionResumeId && node.sessionBinding) {
      ids.add(node.sessionResumeId);
    }
  };
  for (const tab of tabs) if (tab.layout) visit(tab.layout);
  return ids;
}

/** Work on the freshly decoded store or a new layout, never a live sibling.
 * Do not remove any transcript, project-session metadata or user rename. */
export function sanitizeSessions(layout?: PaneLayout | null, taken = new Set<string>()) {
  if (!layout) return;
  if (layout.type === "split") {
    for (const child of layout.children) sanitizeSessions(child, taken);
  } else if (layout.type === "terminal") {
    const id = layout.sessionResumeId;
    if (!validSessionId(id) || !layout.sessionBinding?.endsWith(":" + id) || taken.has(id)) {
      delete layout.sessionResumeId;
      delete layout.sessionBinding;
    } else taken.add(id);
  }
}

// Codex uses a 32-character title, including the ellipsis. Only accept its
// anchored thread-id form from the launching PTY, never text or OSC output
// that merely mentions an id. A short prefix alone is not a resume id.
const codexTitle = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-(?:[a-f0-9]{5}\.\.\.|[a-f0-9]{12}))(?:\s|$)/i;

export function sessionTitleReader(
  cli: TerminalType, marker: string, report?: (sample: AgyReading) => void, resumeId?: string,
) {
  let conversation = resumeId;
  const decoder = new TextDecoder();
  let pending = "";
  return (bytes: Uint8Array): string | undefined => {
    if (!pending && !bytes.includes(27)) return;
    const input = pending + decoder.decode(bytes, { stream: true });
    // Keep an OSC whose two-byte ST terminator was split across reads.
    const last = input.lastIndexOf("\x1b");
    const start = input.lastIndexOf("\x1b]");
    const tail = input.endsWith("\x1b") && start >= 0 && !input.slice(start).includes("\x07") ? start : last;
    pending = tail >= 0 && input.length - tail <= 2054 && !input.slice(tail).includes("\x07") ? input.slice(tail) : "";
    let firstId: string | undefined;
    for (const match of input.matchAll(/\x1b\](?:0|2);([^\x07\x1b]{1,2048})(?:\x07|\x1b\\)/g)) {
      const title = match[1].trim();
      if (cli === "codex") {
        const id = codexTitle.exec(title)?.[1];
        if (id) return id.replace(/\.\.\.$/, "").toLowerCase();
      }
      if (cli === "agy" && marker && title.startsWith(marker)) {
        // Before the first prompt there may be meter data but no UUID.
        // Lock readings to the first UUID (or the explicit resume target).
        const payload = title.slice(marker.length);
        const offset = payload.indexOf("[");
        const id = offset < 0 ? payload : payload.slice(0, offset);
        if ((id && !validSessionId(id)) || (conversation && conversation !== id)) continue;
        const sample = offset < 0 ? undefined : parseAgyReading(payload.slice(offset));
        if (offset >= 0 && !sample) continue;
        if (id) {
          conversation = id;
          firstId ??= id;
        }
        if (sample) report?.(sample);
      }
    }
    return firstId;
  };
}

export function resolveSessionPrefix(prefix: string, entries: readonly SessionIndexEntry[]) {
  if (prefix.length < 29 || !/^[a-f0-9-]+$/i.test(prefix)) return;
  const matches = new Set(entries.filter(row => !row.isSidechain && validSessionId(row.sessionId)
    && row.sessionId.toLowerCase().startsWith(prefix.toLowerCase())).map(row => row.sessionId));
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** A single PTY generation can bind once. A write to the index may lag the
 * first title until the user actually sends something. Retry on activity,
 * coalescing PTY chunks, with no background scan of idle panes. */
export function watchSessionTitle(
  cli: TerminalType,
  marker: string,
  lookup: (prefix: string) => Promise<SessionIndexEntry[]>,
  assign: (id: string) => void,
  interval = 1500,
  report?: (sample: AgyReading) => void,
  resumeId?: string,
) {
  const read = sessionTitleReader(cli, marker, report, resumeId);
  let bound = !!resumeId;
  let prefix: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let busy = false;
  let pending = false;
  let next = 0;
  function schedule() {
    if (timer || stopped || bound) return;
    if (busy) { pending = true; return; }
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped || !prefix) return;
      busy = true;
      next = Date.now() + interval;
      try {
        const id = resolveSessionPrefix(prefix, await lookup(prefix));
        if (stopped || !id) return;
        bound = true;
        assign(id);
      } catch {
        // Unavailable index. Wait for more output from this same PTY.
      } finally {
        busy = false;
        if (pending) { pending = false; schedule(); }
      }
    }, Math.max(Math.min(interval, 250), next - Date.now()));
  }
  return {
    feed(bytes: Uint8Array) {
      if (stopped) return;
      // Antigravity keeps reporting meters after ownership is settled.
      if (cli === "agy" && report) {
        const current = read(bytes);
        if (bound) return;
        prefix ??= current;
      } else {
        if (bound) return;
        prefix ??= read(bytes);
      }
      if (prefix) schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** Session-local CLI flags only. Keep the AGY review policy in the same
 * --settings object. No project, prompt or other user text enters the command. */
export function addSessionTitleArgs(cli: TerminalType, backend: TerminalBackend, args: string[], marker: string) {
  if (cli === "codex") {
    args.push("-c", "tui.terminal_title=['thread-id']");
  } else if (cli === "agy") {
    const command = agyTitleCommand(backend, marker);
    const at = args.indexOf("--settings");
    const settings = at < 0 ? {} : JSON.parse(args[at + 1]);
    settings.title = { type: "command", command };
    if (at < 0) args.push("--settings", JSON.stringify(settings));
    else args[at + 1] = JSON.stringify(settings);
  }
}
