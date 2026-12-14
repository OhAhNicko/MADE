import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

export function useQueueAwake(id?: string) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!id) { setStatus(""); return; }
    let stopped = false;
    let lock: WakeLockSentinel | undefined;
    let pending = false;
    const windows = isTauri() && /Windows/i.test(navigator.userAgent);
    async function renew() {
      if (stopped || pending) return;
      pending = true;
      try {
        if (windows) {
          if (!await invoke<boolean>("prompt_queue_awake", { id, active: true })) throw new Error();
        } else if (!lock || lock.released) {
          lock = await navigator.wakeLock.request("screen");
          if (stopped) { await lock.release(); return; }
          lock.addEventListener("release", () => { if (!stopped) setStatus("Wake lock released"); });
        }
        if (!stopped) setStatus(windows ? "Keeping awake" : "Screen awake");
      } catch {
        if (!stopped) setStatus("Sleep prevention unavailable");
      } finally { pending = false; }
    }
    void renew();
    const timer = window.setInterval(renew, 30_000);
    document.addEventListener("visibilitychange", renew);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", renew);
      if (windows) void invoke("prompt_queue_awake", { id, active: false }).catch(() => {});
      else void lock?.release().catch(() => {});
    };
  }, [id]);
  return id ? status : "";
}
