import type { ChatImage } from "./composer-turns";

export type Loaded = { dataUri: string; path?: string };
export const TILE = 80;
export const GAP = 8;
export const STRIDE = TILE + GAP;
export const PAD = 14;

export function stripWindow(count: number, left: number, width: number) {
  const start = Math.max(0, Math.min(count, Math.floor((left - PAD) / STRIDE) - 2));
  const end = Math.min(count, Math.ceil((left + width - PAD) / STRIDE) + 2);
  return { start, end };
}

export function stripPosition(index: number, width: number) {
  return Math.max(0, PAD + index * STRIDE + (TILE - width) / 2);
}

export const imageIdentity = (image: ChatImage) => JSON.stringify([
  image.sourceSession, image.source, image.revision, image.path, image.localPath,
]);

// Cache only the working set, with both a byte budget and an entry limit.
// Source-backed rows are immutable per revision. Plain files may be edited.
export class ImageCache {
  private entries = new Map<string, { value: Loaded; until: number }>();
  private inFlight = new Map<string, Promise<Loaded | null>>();
  private size = 0;
  private readonly budget: number;
  private readonly limit: number;
  constructor(budget: number, limit: number) {
    this.budget = budget;
    this.limit = limit;
  }

  private evict(key: string) {
    const row = this.entries.get(key);
    if (row) this.size -= row.value.dataUri.length;
    this.entries.delete(key);
  }

  get(key: string, fetch: () => Promise<Loaded | null>, immutable: boolean) {
    const found = this.entries.get(key);
    if (found && found.until > Date.now()) {
      this.entries.delete(key);
      this.entries.set(key, found);
      return Promise.resolve(found.value);
    }
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const pending = Promise.resolve().then(fetch).then(value => {
      if (value && value.dataUri.length <= this.budget) {
        this.evict(key);
        this.entries.set(key, { value, until: immutable ? Infinity : Date.now() + 15000 });
        this.size += value.dataUri.length;
        while (this.size > this.budget || this.entries.size > this.limit)
          this.evict(this.entries.keys().next().value!);
      }
      return value;
    }).catch(() => null).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, pending);
    return pending;
  }
}

// Only visible thumbnails enter the queue. A click bypasses this queue and
// joins the original read, so scrolling never puts a preview behind the strip.
export class ThumbnailQueue {
  private pending: (() => void)[] = [];
  private active = 0;
  private readonly concurrency: number;
  constructor(concurrency = 3) { this.concurrency = concurrency; }

  schedule(signal: AbortSignal, read: () => Promise<Loaded | null>) {
    return new Promise<Loaded | null>(resolve => {
      const job = () => {
        this.active++;
        const done = () => { this.active--; this.drain(); };
        if (signal.aborted) { this.active--; resolve(null); return; }
        Promise.resolve().then(read).then(resolve, () => resolve(null)).finally(done);
      };
      this.pending.push(job);
      this.drain();
    });
  }

  private drain() {
    while (this.pending.length && this.active < this.concurrency) this.pending.shift()!();
  }
}

export async function makeThumbnail(dataUri: string): Promise<string | null> {
  const img = new Image();
  img.decoding = "async";
  img.src = dataUri;
  await img.decode();
  if (!img.naturalWidth || !img.naturalHeight) return null;
  const scale = Math.min(1, 200 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const thumb = canvas.toDataURL("image/webp", 0.78);
  return thumb.startsWith("data:image/") ? thumb : null;
}
