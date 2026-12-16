import { useAppStore } from "../store";
import { toWslPath } from "./terminal-config";
import { checkpoint, forgetWorkspace, savedWorkspace } from "./work-checkpoint";
import { mergedRecovery } from "./work-recovery";

export let recoveryWarning = "";

// Zustand has already applied the ordinary restore policy. Only add the
// exact verified pauses saved at quit, before any project PTY mounts.
export async function restoreWork() {
  try {
    const saved = await savedWorkspace();
    if (!saved) return;
    for (const owner of saved.owners) {
      if (owner.token && await checkpoint(owner.session) !== owner.token)
        throw new Error("The saved conversation moved on.");
    }
    const s = useAppStore.getState();
    const restored = mergedRecovery(saved,s.tabs,{
      terminalBackend:s.terminalBackend, wslDistro:s.wslDistro, projectsDir:s.projectsDir,
      servers:s.servers,toWslPath,
    });
    useAppStore.setState(restored);
    await forgetWorkspace(saved.key);
  } catch {
    recoveryWarning = "Couldn’t fully restore paused work. Check Session History and saved prompt lists before resuming.";
  }
}
