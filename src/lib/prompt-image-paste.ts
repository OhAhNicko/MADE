const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const sizeError = "Choose an image up to 16 MB.";

// Chromium normally exposes the same files through both collections.
// Capture the File objects during the paste event, before the clipboard
// becomes inaccessible. Never substitute a previous gallery entry.
export function pastedImageFiles(data: DataTransfer): File[] {
  const isImage = (file: File) => file.type.startsWith("image/") ||
    (!file.type && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name));
  const files = Array.from(data.files ?? []).filter(isImage);
  if (files.length) return files;
  return Array.from(data.items ?? []).flatMap(item => {
    const file = item.kind === "file" && item.getAsFile();
    return file && (isImage(file) || item.type.startsWith("image/")) ? [file] : [];
  });
}

// The attachment writer accepts PNG only. Validate even files labelled
// image/png, and preserve the original bytes for real PNG screenshots.
export async function readPastedImage(file: Blob): Promise<Blob> {
  if (file.size > MAX_IMAGE_BYTES) throw new Error(sizeError);
  if (!file.size) throw new Error("The image is empty.");
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("Could not decode the image. Try a PNG or JPEG.");
  });
  try {
    const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => value === header[i])) {
      return file.slice(0, file.size, "image/png");
    }
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not prepare the image.");
    ctx.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("Could not convert the image to PNG.");
    if (png.size > MAX_IMAGE_BYTES) throw new Error(sizeError);
    return png;
  } finally {
    bitmap.close();
  }
}

// Hidden tabs can still have a mounted Prompts panel. Only a visible
// picker or the marked row's own pane can claim a clipboard capture.
export function hasPromptImageTarget(terminalId: string | null): boolean {
  for (const element of document.querySelectorAll("[data-prompt-image-picker], [data-prompt-image-target]")) {
    if (!element.getClientRects().length || element.closest("[hidden]")) continue;
    if (element.hasAttribute("data-prompt-image-picker")) return true;
    if (terminalId && element.closest<HTMLElement>("[data-terminal-id]")?.dataset.terminalId === terminalId)
      return true;
  }
  return false;
}
