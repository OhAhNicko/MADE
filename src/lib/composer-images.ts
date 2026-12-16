import type { ChatImage, ChatMessage } from "./composer-turns";
import type { TerminalBackend } from "../types";

// Only the application's capture filenames are inferred from plain text.
// Other paths must come from an attachment we sent or a structured CLI event.
const capturePath = /(?:^|\s)((?:[A-Za-z]:[\\/]|\/)(?:[^\s\\"<>/]+[\\/])*(?:Users[\\/][^\\/\r\n]+[\\/]AppData[\\/]Local[\\/]Temp[\\/])?made(?:-dev)?[\\/]clipboard-\d{10,16}\.png)(?=$|\s)/gi;
const captureFile = /(?:^|[\\/])made(?:-dev)?[\\/]clipboard-\d+(?:-[^\\/]*)?\.png$/i;

// A CLI can echo a manually attached file as plain text with spaces. Remember
// only the mappings MADE actually sent, scoped to this window and session.
const sentBySession = new Map<string, ChatImage[]>();

export function recalledImages(session: string | undefined) {
  return (session && sentBySession.get(session)) || [];
}

export function rememberImages(session: string | undefined, images: readonly ChatImage[]) {
  if (!session || !images.length) return;
  sentBySession.delete(session);
  if (sentBySession.size >= 64) sentBySession.delete(sentBySession.keys().next().value!);
  sentBySession.set(session, images.map(({ path, localPath, capture }) => ({ path, localPath, capture })));
}

export function localImagePath(raw: string, backend: TerminalBackend, cwd: string, distro?: string | null) {
  let path = raw;
  if (/^file:\/\/\//i.test(path)) {
    try { path = decodeURIComponent(new URL(path).pathname).replace(/^\/([A-Za-z]:\/)/, "$1"); }
    catch { return; }
  }
  path = path.replace(/\\/g, "/");
  if (backend === "ssh" || !path || path.startsWith("//") || /[\u0000-\u001f]/.test(path) ||
      /(^|\/)\.\.(\/|$)/.test(path) || /:(?!\/)/.test(path) || /^[a-z]{2,}:/i.test(path) ||
      !/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(path)) return;
  if (!/^(?:\/|[a-z]:\/)/i.test(path)) path = cwd.replace(/[\\/]+$/, "") + "/" + path;
  if (backend === "wsl" && path.startsWith("/")) {
    if (/^\/mnt\/[a-z]\//i.test(path)) path = path[5].toUpperCase() + ":" + path.slice(6);
    else if (distro && /^[\w.-]+$/.test(distro)) path = "//wsl.localhost/" + distro + path;
    else return;
  }
  return backend === "native" ? path : path.replace(/\//g, "\\");
}

// The same capture can be echoed by the CLI under its WSL or Windows path.
export function pathKey(raw: string) {
  let path = raw.replace(/\\/g, "/");
  if (path.startsWith("file:///")) {
    try { path = decodeURIComponent(new URL(path).pathname).replace(/^\/([A-Za-z]:\/)/, "$1"); }
    catch { return path; }
  }
  path = path.replace(/^\/mnt\/([a-z])\//i, "$1:/");
  return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
}

export function imageKey(image: ChatImage) {
  return image.path ? pathKey(image.path) : image.localPath ||
    (image.source ? (image.sourceSession ? image.sourceSession + ":" : "") + image.source.join(":") : "");
}

export function isCapture(image: ChatImage, captures: ReadonlySet<string>) {
  return image.capture || [image.path, image.localPath].some(p => !!p && (captureFile.test(p) || captures.has(pathKey(p))));
}

/** A tool call, result and completed event can arrive in separate polls.
 * Keep the original position, real path and available inline fallback. */
export function mergeMessages(previous: ChatMessage[], incoming: ChatMessage[]) {
  const rows = [...previous];
  const byId = new Map(rows.map((row, i) => [row.id, i]));
  for (const row of incoming) {
    // A background notification reopens the planner, even when it arrives
    // in the next poll. No private system message belongs in the chat.
    if (row.role === "continuation") {
      let i = rows.length - 1;
      while (i >= 0 && rows[i].role === "event" && rows[i].text !== "Context cleared") i--;
      if (rows[i]?.phase === "candidate") rows[i] = { ...rows[i], phase: "progress" };
      continue;
    }
    // Compaction can be recorded by both the tool and the CLI across polls.
    const last = rows[rows.length - 1];
    if (row.role === "event" && last?.role === "event" && last.text === row.text) {
      // The first post-compaction measurement can arrive in a later poll.
      if (row.tokensAfter != null && last.tokensAfter == null) rows[rows.length - 1] = { ...last, ...row };
      continue;
    }
    // Older logs separate a turn's completion from its public text. Fold
    // that signal into the last eligible reply, even across poll boundaries.
    // Activity after a reply and explicit progress are never an answer.
    if (row.role === "complete" || (row.role === "user" && !row.question)) {
      let i = rows.length - 1;
      while (i >= 0 && rows[i].role === "image") i--;
      const candidate = rows[i];
      if (candidate?.role === "assistant" && candidate.text.trim() &&
          (!candidate.phase || (row.role === "complete" && candidate.phase === "candidate"))) {
        rows[i] = { ...candidate, phase: "final" };
      }
      if (row.role === "complete") {
        // The end marker may arrive in a later poll and carries the CLI's
        // measured duration. Attach it to the prompt before discarding it.
        for (; i >= 0; i--) {
          const user = rows[i];
          if (user.role !== "user" || user.question) continue;
          const start = typeof user.at === "string" ? Date.parse(user.at) : user.at;
          const end = typeof row.at === "string" ? Date.parse(row.at) : row.at;
          const ms = row.durationMs ?? (start != null && end != null ? end - start : undefined);
          if (ms != null && Number.isFinite(ms) && ms >= 0) rows[i] = { ...user, durationMs: ms };
          break;
        }
        continue;
      }
    }
    // One Claude response can contain several public text blocks. Keep a
    // single divider and Copy action for adjacent blocks of the same answer.
    if (row.role === "assistant" && row.phase === "final" && !row.images?.length && !row.id &&
        last?.role === "assistant" && last.phase === "final" && !last.id && !last.images?.length) {
      rows[rows.length - 1] = { ...last, text: last.text + "\n\n" + row.text };
      continue;
    }
    const index = row.id ? byId.get(row.id) : undefined;
    if (row.id && !row.text && !row.images?.length) {
      if (index != null) rows[index] = { ...rows[index], output: row.output, ...(row.failed && { failed: true }) };
    } else if (row.role === "image") {
      let images = row.images;
      // A single code-mode call can emit both path-only views and the
      // corresponding embedded output. Only pair an adjacent, complete
      // set for this wrapper. The gallery omits the outer command row.
      if (row.codexView === "output" && images?.length &&
          images.every(img => img.source && !img.path)) {
        const first = rows.length - images.length;
        const parent = index == null ? undefined : rows[index];
        const owns = parent ? index === first - 1 && parent.role === "command" &&
          (parent.text === "exec" || parent.text === "wait") : !row.text;
        if (owns && first >= 0 && rows[first - 1]?.codexView !== "nested") {
          const nested = rows.slice(first);
          if (nested.every(view => view.codexView === "nested" && view.images?.length === 1 &&
              view.images[0].path && !view.images[0].source)) {
            images = images.map((img, i) => ({ ...nested[i].images![0], ...img }));
            for (const view of nested) byId.delete(view.id);
            rows.length = first;
          }
        }
      }
      if (index == null) {
        if (row.id) byId.set(row.id, rows.length);
        rows.push({ ...row, images });
      } else {
        const earlier = rows[index];
        images = images?.map((img, i) => ({ ...earlier.images?.[i], ...img }));
        rows[index] = { ...row, images, text: earlier.text === "Generated image" ? earlier.text : row.text };
      }
    } else {
      if (row.id) byId.set(row.id, rows.length);
      rows.push(row);
    }
  }
  return rows;
}

/** Keep the prompt passed to the CLI intact. Strip only known, successfully
 * attached paths from its presentation, including image-only messages. */
export function displayMessage(row: ChatMessage, known: readonly ChatImage[]): ChatMessage {
  if (row.role !== "user") return row;
  let text = row.text;
  const images = new Map<string, ChatImage>();
  for (const img of row.images ?? []) images.set(imageKey(img), img);
  for (const img of known) {
    if (img.path && text.includes(img.path)) {
      const key = imageKey(img);
      images.set(key, { ...images.get(key), ...img });
    }
  }
  for (const img of images.values()) {
    if (img.path) text = text.split(img.path).join("");
  }
  text = text.replace(capturePath, (_, path) => {
    images.set(pathKey(path), { path, capture: true });
    return "";
  });
  return images.size ? { ...row, text: text.trim(), images: Array.from(images.values()) } : row;
}

export function sessionImages(rows: readonly ChatMessage[], captures: ReadonlySet<string>) {
  const found = new Map<string, ChatImage>();
  for (const row of rows) {
    for (const image of row.images ?? []) {
      const key = imageKey(image);
      if (key && !isCapture(image, captures)) found.set(key, { ...found.get(key), ...image });
    }
  }
  return Array.from(found.values());
}

// Preserve the transcript order of messages and events. A run of tools
// shares one summary, followed by its images in their original order.
export function groupActivity(rows: ChatMessage[]) {
  const groups: ChatMessage[][] = [];
  let commands: ChatMessage[] = [];
  let media: ChatMessage[] = [];
  function flush() {
    if (commands.length) groups.push(commands);
    if (media.length === 1) groups.push(media);
    if (media.length > 1) {
      const images = media.flatMap(row => row.images ?? []);
      const generated = media.reduce((n, row) => n + (row.text === "Generated image" ? row.images?.length ?? 0 : 0), 0);
      const viewed = images.length - generated;
      const count = (verb: string, n: number) => n === 1 ? verb + " image" : verb + " " + n + " images";
      const text = [viewed && count("Viewed", viewed), generated && count("Generated", generated)].filter(Boolean).join(" · ");
      groups.push([{ ...media[0], images, text }]);
    }
    commands = [];
    media = [];
  }
  for (const row of rows) {
    if (row.role === "command") commands.push(row);
    else if (row.role === "image" && row.images?.length) media.push(row);
    else { flush(); groups.push([row]); }
  }
  flush();
  return groups;
}
