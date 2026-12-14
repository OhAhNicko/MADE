// The PTY owns this callback. UI requests can ask the current spawn to
// check its identity again, but cannot provide a session id or a launch tag.
const refreshers = new Map<string, () => void>();

export function refreshPaneSession(terminalId: string) {
  refreshers.get(terminalId)?.();
}

export function registerSessionRefresh(terminalId: string, refresh: () => void) {
  refreshers.set(terminalId, refresh);
  return () => {
    if (refreshers.get(terminalId) === refresh) refreshers.delete(terminalId);
  };
}

/** A terminal may go quiet while its first rollout is opening. Remember
 * activity received during a lookup and bound retries after the last frame. */
export function sessionProbe(
  check: () => Promise<boolean>,
  bound: () => boolean,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let busy = false;
  let queued: "activity" | "refresh" | undefined;
  let retries = 0;
  let next = 0;

  function schedule(urgent = false) {
    if (stopped) return;
    if (busy) {
      if (urgent) queued = "refresh";
      else queued ??= "activity";
      return;
    }
    if (timer != null) {
      if (!urgent) return;
      clearTimeout(timer);
    }
    timer = setTimeout(async () => {
      timer = undefined;
      busy = true;
      let conflict = false;
      try {
        conflict = await check();
      } finally {
        busy = false;
        const pending = queued;
        queued = undefined;
        const verified = bound();
        next = Date.now() + (verified ? 15000 : 2500);
        if (verified) retries = 0;
        if (pending || conflict) schedule(pending === "refresh");
        else if (retries > 0) {
          retries--;
          schedule();
        }
      }
    }, urgent ? 0 : Math.max(bound() ? 1500 : 600, next - Date.now()));
  }

  return {
    activity() {
      if (!bound()) retries = Math.max(1, retries);
      schedule();
    },
    refresh() {
      retries = 2;
      schedule(true);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
