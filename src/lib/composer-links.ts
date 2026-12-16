import type { Root, RootContent } from "hast";
import type { TerminalBackend } from "../types";
import { fromWslFolderPicker, wslProjectParent } from "./wsl-project.ts";

export interface ComposerLinkTarget {
  workingDir: string;
  backend: TerminalBackend;
  distro?: string | null;
  serverId?: string;
}

export type ComposerLink =
  | { kind: "url"; url: string }
  | { kind: "file"; filePath: string; lineNumber?: number; columnNumber?: number; serverId?: string };

const controls = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const drive = /^[a-z]:\//i;
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/i;
const lineSuffix = /(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))$/;

function position(value?: string) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : undefined;
}

// Normalize against the pane's real cwd. Absolute links to generated artifacts
// can legitimately point outside the checkout. Never turn a network authority
// or a Windows device namespace into a local file read.
function filePath(path: string, target: ComposerLinkTarget) {
  const backend = target.serverId ? "ssh" : target.backend;
  const windows = backend === "windows" || backend === "wsl";
  if (backend === "ssh" && !target.serverId) return;
  if (!path || controls.test(path) || path.endsWith("/") || path.startsWith("~")) return;
  const distro = target.distro;
  if (path.startsWith("//")) {
    if (backend !== "wsl" || !distro) return;
    path = fromWslFolderPicker(distro, path) ?? "";
    if (!path) return;
  }
  path = path.replace(/^\/([A-Za-z]:\/)/, "$1");
  if (!path.startsWith("/") && !drive.test(path)) {
    let dir = target.workingDir.replace(/\\/g, "/");
    if (dir.startsWith("//") && distro && backend === "wsl") dir = fromWslFolderPicker(distro, dir) ?? "";
    if (!dir || dir.startsWith("//") || (!dir.startsWith("/") && !drive.test(dir))) return;
    path = dir.replace(/\/+$/, "") + "/" + path;
  }
  const disk = drive.test(path) ? path.slice(0, 2) : "";
  if (disk && !windows) return;
  const parts: string[] = [];
  for (const segment of path.slice(disk.length).split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.pop()) return;
      continue;
    }
    if (/[<>:"|?*]/.test(segment)) return;
    if (windows && (/[. ]$/.test(segment) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(segment))) return;
    parts.push(segment);
  }
  if (!parts.length) return;
  const absolute = disk + "/" + parts.join("/");
  if (!disk && /^\/(?:dev|proc|sys)(\/|$)/.test(absolute)) return;
  if (!windows) return absolute;
  if (disk) return absolute.replace(/\//g, "\\");
  if (backend !== "wsl") return;
  if (/^\/mnt\/[a-z]\//i.test(absolute)) {
    return absolute[5].toUpperCase() + ":" + absolute.slice(6).replace(/\//g, "\\");
  }
  if (!distro || !/^[\w.-]+$/.test(distro)) return;
  return wslProjectParent(distro, absolute) || undefined;
}

export function resolveComposerLink(href: string | undefined, target: ComposerLinkTarget): ComposerLink | undefined {
  if (!href || href.length > 8192 || controls.test(href)) return;
  let raw = href.trim();
  if (localHost.test(raw)) raw = "http://" + raw;
  if (/^https?:\/\/[^/\\\s]/i.test(raw)) {
    if (raw.includes("\\")) return;
    try {
      const url = new URL(raw);
      if (url.username || url.password) return;
      return { kind: "url", url: url.href };
    } catch { return; }
  }
  if (/^file:/i.test(raw)) {
    if (!/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(raw)) return;
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, "");
  }
  const anchor = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(raw);
  let path: string;
  try { path = decodeURIComponent(raw.split(/[?#]/, 1)[0]).replace(/\\/g, "/"); }
  catch { return; }
  const suffix = lineSuffix.exec(path);
  if (suffix) path = path.slice(0, suffix.index);
  if (/^[A-Za-z][\w+.-]*:/.test(path) && !drive.test(path)) return;
  if (!path.includes("/") && !path.includes(".") && !/^(?:Makefile|Dockerfile|LICENSE|README)$/i.test(path)) return;
  const resolved = filePath(path, target);
  if (!resolved) return;
  const line = position(anchor?.[1] ?? suffix?.[1] ?? suffix?.[3]);
  const column = position(anchor?.[2] ?? suffix?.[2] ?? suffix?.[4]);
  return {
    kind: "file", filePath: resolved,
    ...(target.serverId && { serverId: target.serverId }),
    ...(line && { lineNumber: line, ...(column && { columnNumber: column }) }),
  };
}

// GFM handles prose URLs. Raw terminal text and inline code need their own
// scanner. Restrict inferred file names to recognizable source/artifact types.
const knownFile = /\.(?:[cm]?[jt]sx?|rs|py|rb|go|java|swift|[ch](?:pp)?|css|scss|vue|svelte|html?|sh|ps1|bash|zsh|jsonl?|ya?ml|toml|xml|mdx?|txt|csv|sql|log|ini|cfg|env|lock|svg|png|jpe?g|gif|webp|bmp|avif|ico)(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?|\(\d+,\d+\))?$/i;

export function findComposerLinks(text: string, target: ComposerLinkTarget, inlineCode = false) {
  // A single code span can delimit a file name containing spaces.
  if (inlineCode && knownFile.test(text) && /^(?:[a-z]:[\\/]|\.{0,2}\/|[\w.-]+[\\/])/i.test(text)) {
    const link = resolveComposerLink(text, target);
    if (link?.kind === "file") return [{ start: 0, end: text.length, link }];
  }
  const links: { start: number; end: number; link: ComposerLink }[] = [];
  for (const match of text.matchAll(/[^\s<>"'\x60]+/g)) {
    if (match[0].length > 8192) continue;
    const raw = match[0].replace(/^\(+/, "");
    const start = match.index! + match[0].length - raw.length;
    let token = raw.replace(/[.,;:!?\]}]+$/, "");
    if (token.endsWith(")")) {
      let extra = token.split(")").length - token.split("(").length;
      while (extra-- > 0 && token.endsWith(")")) token = token.slice(0, -1);
    }
    if (!/^(?:https?|file):\/\//i.test(token) && !localHost.test(token) && !knownFile.test(token)) continue;
    const link = resolveComposerLink(token, target);
    if (link) links.push({ start, end: start + token.length, link });
  }
  return links;
}

// Only files resolved for this machine (including the pane's WSL distro)
// may load on scroll. Network links and SSH reads require a click.
export function replyImagePath(link: ComposerLink | undefined) {
  if (link?.kind === "file" && !link.serverId && /\.webp$/i.test(link.filePath)) return link.filePath;
}

// Add file references to the Markdown tree after GFM has recognized URLs.
// Never generate HTML or walk into an existing link or fenced code block.
export function linkReferences(target: ComposerLinkTarget, previews: boolean) {
  function visit(nodes: RootContent[], inlineCode = false) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (node.type === "element") {
        if (node.tagName === "a" || node.tagName === "pre") continue;
        // Standalone Markdown images use the same opener as labeled links.
        // An image inside a link stays inside it and provides its alt text.
        if (node.tagName === "img") {
          const { src, alt } = node.properties;
          node.tagName = "a";
          node.properties = { href: src };
          node.children = [{ type: "text", value: String(alt || "Open image") }];
          continue;
        }
        visit(node.children, node.tagName === "code");
        if (previews && node.tagName === "p" && node.children.length > 1) {
          // A row like "Desktop · Mobile" can wrap without a stranded dot.
          const links = node.children.filter(child => child.type !== "text" || !/^[\s·]*$/.test(child.value));
          if (links.length > 1 && links.every(child => child.type === "element" && child.tagName === "a")) {
            const drafts = links.filter(child => child.type === "element" &&
              replyImagePath(resolveComposerLink(String(child.properties.href), target)));
            if (drafts.length) {
              node.properties.className = ["mc-drafts"];
              const other = links.filter(child => !drafts.includes(child));
              node.children = other.length ? [{
                type: "element", tagName: "span", properties: { className: ["mc-draft-links"] },
                children: other.flatMap((link, index) => index ? [{ type: "text" as const, value: " · " }, link] : [link]),
              }, ...drafts] : drafts;
            }
          }
        }
        continue;
      }
      if (node.type !== "text") continue;
      const text = node.value;
      const refs = findComposerLinks(text, target, inlineCode);
      if (!refs.length) continue;
      const parts: RootContent[] = [];
      let from = 0;
      for (const { start, end } of refs) {
        if (start > from) parts.push({ type: "text", value: text.slice(from, start) });
        const value = text.slice(start, end);
        parts.push({ type: "element", tagName: "a", properties: { href: value }, children: [{ type: "text", value }] });
        from = end;
      }
      if (from < text.length) parts.push({ type: "text", value: text.slice(from) });
      nodes.splice(i, 1, ...parts);
    }
  }
  return () => (root: Root) => visit(root.children);
}
