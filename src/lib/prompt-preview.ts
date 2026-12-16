import { useAppStore } from "../store";
import { getDevServerActions } from "./dev-server-actions";
import { openDevServerUrl } from "./open-dev-server-url";
import { sameProjectFolder, type PromptWorkspace } from "./prompt-git";
import { promptForInput } from "./prompt-modal";
import { createDevServer } from "./spawn-dev-server";

/** Never open the original project's server for an isolated change. A
 * project without a running preview can start one with an explicit command. */
export async function previewWorktree(space: PromptWorkspace) {
  const app = useAppStore.getState();
  const tab = app.tabs.find(tab => tab.id === app.activeTabId);
  if (!tab || tab.serverId || !sameProjectFolder(space.path,tab.workingDir))
    throw new Error("Open the worktree tab to preview it.");
  const servers = app.devServers.filter(s => !s.serverId && sameProjectFolder(s.workingDir,space.path));
  const running = servers.find(s => s.status === "running" && s.port > 0);
  if (running) { openDevServerUrl(running,{inApp:true}); return; }
  let terminalId = servers.find(s => s.status === "starting")?.terminalId;
  if (!terminalId) {
    const source = app.devServers.find(s => !s.serverId && sameProjectFolder(s.workingDir,space.root));
    const command = await promptForInput({title:"Preview isolated worktree", label:"Development server command",
      detail:"Run in " + space.path + ". Choose a free port if your original app is running.",
      initialValue:servers[0]?.command ?? source?.command ?? "",
      validate:value => value.trim() && !/[\r\n\x00-\x1f]/.test(value) ? null : "Enter a single command.",
      confirmLabel:"Start preview"});
    if (!command?.trim() || useAppStore.getState().activeTabId !== tab.id) return;
    const previous = servers.find(s => s.command === command.trim());
    if (previous) {
      const actions = getDevServerActions(previous.id);
      if (!actions) throw new Error("Start the worktree server in Dev Servers.");
      actions.start();
      terminalId = previous.terminalId;
    } else {
      terminalId = createDevServer({ tabId:tab.id, projectName:tab.name, workingDir:space.path,
        command:command.trim(), persist:false });
    }
  }
  const state = useAppStore.getState();
  if (!state.devServerPanelOpen) state.toggleDevServerPanel();
  const release = useAppStore.subscribe(next => {
    const server = next.devServers.find(s => s.terminalId === terminalId);
    if (next.activeTabId !== tab.id || !server || server.status === "stopped" || server.status === "error") stop();
    else if (server.status === "running" && server.port > 0) {
      stop();
      openDevServerUrl(server,{inApp:true});
    }
  });
  const timer = window.setTimeout(stop,120000);
  function stop() { release(); window.clearTimeout(timer); }
}
