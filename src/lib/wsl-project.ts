/** Windows fs commands and recent projects use UNC. The form shows Linux paths. */
export function wslProjectParent(distro: string, path: string): string {
  if (!distro || distro === "." || distro === ".." || /[\\/:]/.test(distro) || !path.startsWith("/")) return "";
  const parts = path.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || /[\\:*?"<>|]/.test(part))) return "";
  return ["\\\\wsl.localhost", distro, ...parts].join("\\");
}

/** Reject selections outside the distro the terminal will actually use. */
export function fromWslFolderPicker(distro: string, selected: string): string | null {
  const match = selected.replace(/\\/g, "/").match(/^\/\/(?:\?\/UNC\/)?(?:wsl\.localhost|wsl\$)\/([^/]+)(\/.*)?$/i);
  return match && match[1].toLowerCase() === distro.toLowerCase() ? match[2] || "/" : null;
}
