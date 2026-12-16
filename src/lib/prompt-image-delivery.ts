import type { TerminalBackend } from "../types";
import { useAppStore } from "../store";
import { resolveImagePath } from "./clipboard-insert";
import { saveAnnotated } from "./annotations";
import { pngData, type PromptImage } from "./prompt-images";
import { runImages } from "./prompt-library-db";
import { toWslPath } from "./terminal-config";

export interface ImageTarget {
  terminalId: string;
  backend: TerminalBackend;
  serverId?: string;
}

export async function readPromptImages(runId: string, item: number, expected: string[]) {
  if (!expected.length) return [];
  const images = await runImages.read(runId, item);
  if (images.length !== expected.length || images.some((image, i) => image.id !== expected[i]))
    throw new Error("The images for prompt " + (item + 1) + " are unavailable. Reattach them before running.");
  return images;
}

// The native image writer names captures by millisecond. Serialize writes
// from simultaneous queues so consecutive images get distinct files.
let pending = Promise.resolve();
async function prepare(image: PromptImage, current: () => boolean) {
  const png = await pngData(image);
  const write = pending.then(() => {
    if (!current()) return;
    return saveAnnotated(png);
  });
  pending = write.then(() => new Promise<void>(resolve => setTimeout(resolve, 2)), () => {});
  return write;
}

export async function imagePaths(runId: string, item: number, expected: string[], target: ImageTarget, current: () => boolean) {
  const images = await readPromptImages(runId, item, expected);
  return prepareImagePaths(images, target, current);
}

export async function prepareImagePaths(images: PromptImage[], target: ImageTarget, current: () => boolean) {
  const paths: string[] = [];
  for (const image of images) {
    if (!current()) return;
    const saved = await prepare(image, current);
    if (!saved || !current()) return;
    let path: string | null = saved.path;
    if (target.backend === "ssh" || target.serverId) {
      // Only a new app-owned PNG can be uploaded. Never send a path taken
      // from imported Markdown, clipboard text or a restored checkpoint.
      const serverId = useAppStore.getState().terminals[target.terminalId]?.serverId;
      if (!serverId || serverId !== target.serverId) throw new Error("The SSH destination changed.");
      path = await resolveImagePath(saved.path, "clipboard", target.terminalId);
    } else if (target.backend === "wsl") path = toWslPath(saved.path);
    if (!current()) return;
    if (!path || paths.includes(path)) throw new Error("Could not prepare a distinct image file.");
    paths.push(path);
  }
  return paths;
}
