import type { ComposerLink } from "./composer-links";
import { isImagePath, openRemoteImageInViewer } from "./screenshots";
import { useAppStore } from "../store";

/** Use the same viewer, browser and SSH routes as the pane and file tree.
 * No agent-supplied path is passed to the OS opener or typed into a shell. */
export function openComposerLink(link: ComposerLink, inApp = false): void {
  if (link.kind === "url") {
    window.dispatchEvent(new CustomEvent("made:open-url", { detail: { url: link.url, inApp } }));
    return;
  }
  const { filePath, lineNumber, columnNumber, serverId } = link;
  const detail = { filePath, lineNumber, columnNumber, serverId };
  if (!serverId) {
    // PaneGrid routes image files to the image viewer and Markdown to preview.
    window.dispatchEvent(new CustomEvent("made:open-file", { detail }));
    return;
  }
  const server = useAppStore.getState().servers.find(s => s.id === serverId);
  if (!server) return;
  const openEditor = () => window.dispatchEvent(new CustomEvent("made:open-remote-editor", { detail }));
  if (isImagePath(filePath)) {
    const identityFile = server.authMethod === "ssh-key" && server.sshKeyPath ? server.sshKeyPath : null;
    void openRemoteImageInViewer({ host: server.host, username: server.username, identityFile }, filePath)
      .then(opened => { if (!opened) openEditor(); });
  } else openEditor();
}
