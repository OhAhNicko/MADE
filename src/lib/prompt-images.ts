// Blob handles are cheap to clone in IndexedDB. No gallery paths, remote
// paths or encoded image bytes go into queue checkpoints or sent history.
export interface PromptImage {
  id: string;
  blob: Blob;
}

export function sameImages(left?: PromptImage[], right?: PromptImage[]) {
  return (left?.length ?? 0) === (right?.length ?? 0)
    && (left ?? []).every((image, i) => image.id === right?.[i].id);
}

export function imageRows(items: { images?: PromptImage[] }[]) {
  return items.some(item => item.images?.length) ? items.map(item => item.images ?? []) : undefined;
}

export function validImages(images: PromptImage[][], length: number) {
  return Array.isArray(images) && images.length === length && images.every(row =>
    Array.isArray(row) && row.every(im => typeof im?.id === "string" && /^[a-f0-9]{64}$/.test(im.id)
      && im.blob instanceof Blob && im.blob.type === "image/png" && im.blob.size > 0));
}

export function imageBlob(uri: string) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(uri);
  if (!match) throw new Error("Could not read the selected image.");
  const binary = atob(uri.slice(match[0].length));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], {type: match[1]});
}

export async function promptImage(blob: Blob): Promise<PromptImage> {
  if (blob.type !== "image/png" || !blob.size) throw new Error("Could not prepare this image.");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  const id = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  return { id, blob };
}

export function pngData(image: PromptImage) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(new Error("Could not load this image."));
    reader.readAsDataURL(image.blob);
  });
}
