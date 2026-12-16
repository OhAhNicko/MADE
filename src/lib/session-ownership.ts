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

// Codex clips the UUID to 29 characters plus three dots. Older versions
// can append a spinner. Never extract an id from terminal prose.
const codexTitle = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-(?:[a-f0-9]{5}\.\.\.|[a-f0-9]{12}))(?:[ \t]+[\u2800-\u28ff])?$/i;

export function sessionTitleReader(
  cli: TerminalType, marker: string, report?: (sample: AgyReading, id?: string) => void,
  resumeId?: string, observed?: (prefix: string) => void,
) {
  let conversation = resumeId;
  const decoder = new TextDecoder();
  let pending = "";
  return (bytes: Uint8Array): string | undefined => {
    if (!pending && !bytes.includes(27)) return;
    const input = pending + decoder.decode(bytes, { stream: true });
    // Retain only a partial OSC, including a split two-byte ST terminator.
    const start = input.lastIndexOf("\x1b]");
    const tail = start >= 0 && input.length - start <= 2054 ? input.slice(start) : "";
    pending = /^\x1b\][^\x07\x1b]*\x1b?$/.test(tail) ? tail : input.endsWith("\x1b") ? "\x1b" : "";
    let latest: string | undefined;
    for (const match of input.matchAll(/\x1b\](?:0|2);([^\x07\x1b]{1,2048})(?:\x07|\x1b\\)/g)) {
      const title = match[1].trim();
      if (cli === "codex") {
        const id = codexTitle.exec(title)?.[1];
        if (!id) continue;
        latest = id.replace(/\.\.\.$/, "").toLowerCase();
        observed?.(latest);
      } else if (cli === "claude" && marker && match[1].startsWith(marker)) {
        const id = match[1].slice(marker.length);
        if (!validSessionId(id)) continue;
        latest = id.toLowerCase();
        observed?.(latest);
      } else if (cli === "agy" && marker && title.startsWith(marker)) {
        // A blank conversation can carry meter data before the first prompt.
        const payload = title.slice(marker.length);
        const offset = payload.indexOf("[");
        const id = offset < 0 ? payload : payload.slice(0, offset);
        if (id ? !validSessionId(id) : !!conversation) continue;
        const sample = offset < 0 ? undefined : parseAgyReading(payload.slice(offset));
        if (offset >= 0 && !sample) continue;
        if (id) {
          conversation = latest = id.toLowerCase();
          observed?.(latest);
        }
        if (sample) report?.(sample, conversation);
      }
    }
    return latest;
  };
}

export function resolveSessionPrefix(prefix: string, entries: readonly SessionIndexEntry[]) {
  if (prefix.length < 29 || !/^[a-f0-9-]+$/i.test(prefix)) return;
  const matches = new Set(entries.filter(row => !row.isSidechain && validSessionId(row.sessionId)
    && row.sessionId.toLowerCase().startsWith(prefix.toLowerCase())).map(row => row.sessionId));
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** /resume can replace the foreground thread without replacing the PTY.
 * Only the first fresh title can establish MADE origin. Each distinct switch
 * invalidates the previous lookup, even when A → B → A reuses a prefix. */
export function watchSessionTitle(
  cli: TerminalType,
  marker: string,
  lookup: (prefix: string, switching: boolean) => Promise<SessionIndexEntry[]>,
  assign: (id: string, switching: boolean) => void,
  interval = 1500,
  report?: (sample: AgyReading) => void,
  resumeId?: string,
  onPending?: (prefix: string, switching: boolean) => void,
  onCurrentTitle?: (id: string) => void,
) {
  let bound = resumeId;
  let first = resumeId?.toLowerCase();
  let switching = !!resumeId;
  let reading: { id: string; sample: AgyReading } | undefined;
  const read = sessionTitleReader(cli, marker, (sample, id) => {
    // Defer readings for a switch until the new conversation is verified.
    if (!id || id === bound?.toLowerCase()) report?.(sample);
    else reading = { id, sample };
  }, resumeId, id => {
    // Multiple titles can arrive together. Resolve only the last, but a
    // change before the first transcript exists is still a switch.
    first ??= id;
    if (!id.startsWith(first) && !first.startsWith(id)) switching = true;
  });

  // Object identity is the revision. An old request can finish after a
  // newer one, but cannot publish its result or restart the old retry loop.
  type Attempt = { prefix: string; switching: boolean; busy: boolean; retries: number; next: number };
  let current: Attempt | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    current = undefined;
  }
  function schedule(attempt: Attempt) {
    if (stopped || timer != null || attempt.busy || current !== attempt) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (current !== attempt) return;
      attempt.busy = true;
      let id: string | undefined;
      try {
        id = resolveSessionPrefix(attempt.prefix, await lookup(attempt.prefix, attempt.switching));
      } catch {
        // The CLI can emit the title before its rollout reaches disk.
      }
      if (current !== attempt) return;
      if (!id) {
        attempt.busy = false;
        attempt.next = Date.now() + interval;
        // Bound idle retries. After that, only further PTY activity retries.
        if (attempt.retries++ < 3) schedule(attempt);
        return;
      }
      current = undefined;
      bound = id;
      switching = true;
      assign(id, attempt.switching);
      if (!stopped && reading?.id === id.toLowerCase()) report?.(reading.sample);
      reading = undefined;
    }, Math.max(Math.min(interval, 250), attempt.next - Date.now()));
  }
  return {
    feed(bytes: Uint8Array) {
      if (stopped) return;
      const prefix = read(bytes);
      if (prefix && bound && bound.toLowerCase().startsWith(prefix)) {
        onCurrentTitle?.(bound);
        reading = undefined;
        if (current) {
          // A pending switch was reverted. Restore the verified binding
          // immediately, even if its transcript is temporarily unavailable.
          cancel();
          assign(bound, true);
        }
        return;
      }
      if (prefix && (!current || prefix !== current.prefix || switching !== current.switching)) {
        cancel();
        if (reading?.id !== prefix) reading = undefined;
        current = { prefix, switching, busy: false, retries: 0, next: 0 };
        onPending?.(prefix, switching);
      }
      if (current) schedule(current);
    },
    retry() {
      if (!current || stopped) return;
      current.retries = 0;
      current.next = 0;
      schedule(current);
    },
    /** Already verified by a single writable file held by the tagged
     * process. Cancel the previous lookup, never cache a prefix bypass. */
    verifyDescriptor(id: string) {
      if (stopped || cli !== "codex" || !validSessionId(id) || (bound === id && !current)) return;
      const change = switching || !!(first && !id.startsWith(first));
      if (change && !current) onPending?.(id, true);
      cancel();
      bound = id;
      first ??= id;
      switching = true;
      assign(id, change);
    },
    stop() {
      stopped = true;
      cancel();
      reading = undefined;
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
