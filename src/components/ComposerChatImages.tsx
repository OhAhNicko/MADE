import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { ImageCache, ThumbnailQueue, imageIdentity, makeThumbnail, type Loaded } from "../lib/composer-media";
import { mediaScope, readThumbnail, storeThumbnail } from "../lib/composer-image-index";
import { LuImageOff } from "react-icons/lu";
import { useClipboardImageStore, type ClipboardImage } from "../store/clipboardImageStore";
import { dataUriBytes, measureDataUri, openImageFileInViewer, readImageDataUri } from "../lib/screenshots";
import { flattenToPng, saveAnnotated } from "../lib/annotations";
import { openScreenshotViewer } from "../lib/screenshot-viewer";
import { toWslPath } from "../lib/terminal-config";
import { imageKey, isCapture, localImagePath, pathKey, sessionImages } from "../lib/composer-images";
import type { ChatImage, ChatMessage } from "../lib/composer-turns";
import type { TerminalBackend } from "../types";
import ScreenshotsOverlay from "./ScreenshotsOverlay";

type Target = {
  cli: string;
  backend: TerminalBackend;
  sessionId?: string;
  projectPath: string;
  distro: string | null;
};
type Reader = (image: ChatImage) => Promise<Loaded | null>;

// The editor's attach and copy actions require a real file. An embedded
// transcript image gets a working copy only when a file action needs it.
async function workingCopy(dataUri: string, size: { width: number; height: number }) {
  const png = dataUri.startsWith("data:image/png;base64,") ? dataUri.split(",")[1]
    : await flattenToPng(dataUri, [], null, { w: size.width, h: size.height });
  return (await saveAnnotated(png)).path;
}

const Media = createContext<{
  thumbnail: (image: ChatImage, signal: AbortSignal) => Promise<Loaded | null>;
  open: (image: ChatImage) => void;
} | null>(null);

// All tiles in the same scrolling surface share one observer.
const observers = new Map<Element | null, {
  observer: IntersectionObserver;
  targets: Map<Element, (visible: boolean) => void>;
}>();

function observeImage(target: HTMLElement, callback: (visible: boolean) => void) {
  const root = target.closest(".mc-scroll, [data-session-strip]");
  let group = observers.get(root);
  if (!group) {
    const targets = new Map<Element, (visible: boolean) => void>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: "250px 100px" });
    group = { targets, observer };
    observers.set(root, group);
  }
  group.targets.set(target, callback);
  group.observer.observe(target);
  return () => {
    group.observer.unobserve(target);
    group.targets.delete(target);
    if (!group.targets.size) {
      group.observer.disconnect();
      observers.delete(root);
    }
  };
}

function useVisibleImage(image: ChatImage, element: React.RefObject<HTMLElement | null>) {
  const { thumbnail } = useContext(Media)!;
  const key = imageIdentity(image);
  const [loaded, setLoaded] = useState<Loaded | null>();
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    let request: AbortController | undefined;
    const stop = observeImage(target, visible => {
      request?.abort();
      if (!visible) {
        // A missing file collapses to a link. Don't expand it back into an
        // empty frame if that size change alone moved it out of view.
        setLoaded(previous => previous === null ? null : undefined);
        return;
      }
      request = new AbortController();
      const { signal } = request;
      void thumbnail(image, signal).then(result => {
        if (!signal.aborted) setLoaded(result);
      });
    });
    return () => { request?.abort(); stop(); };
    // Parent renders can recreate metadata without changing the source.
  }, [thumbnail, key, image.dataUri, element]);
  return { loaded, fail: () => setLoaded(null) };
}

// A file link has no session gallery entry. Keep the existing link as the
// click target even if the draft has moved or cannot be decoded.
export function ReplyImage({ path, children }: { path: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const image = useMemo(() => ({ localPath: path }), [path]);
  const { loaded, fail } = useVisibleImage(image, ref);
  return <span ref={ref} className={loaded === null ? undefined : "mc-reply-image"}>
    {loaded !== null && <span className="mc-reply-frame" aria-hidden="true">
      {loaded && <img src={loaded.dataUri} alt="" decoding="async" onError={fail}/>}
    </span>}
    <span>{children}</span>
  </span>;
}

function FilmstripThumbnail({ image }: { image: ChatImage }) {
  const ref = useRef<HTMLDivElement>(null);
  const { loaded, fail } = useVisibleImage(image, ref);
  return <div ref={ref} className="mc-filmstrip-thumb">
    {loaded ? <img src={loaded.dataUri} alt="" decoding="async" onError={fail}/>
      : loaded === null ? <LuImageOff size={16}/> : null}
  </div>;
}

function Thumbnail({ image, label }: { image: ChatImage; label: string }) {
  const media = useContext(Media)!;
  const button = useRef<HTMLButtonElement>(null);
  const { loaded, fail } = useVisibleImage(image, button);
  return <button ref={button} type="button" className="mc-thumbnail" aria-label={label}
    aria-busy={loaded === undefined} disabled={loaded === null}
    data-tooltip={loaded === null ? "Image unavailable" : "Open in image editor"}
    onClick={() => media.open(image)}>
    {loaded ? <img src={loaded.dataUri} alt="" decoding="async" onError={fail}/>
      : loaded === null ? <LuImageOff size={16}/> : null}
  </button>;
}

export function ChatThumbnails({ images, caption }: { images: ChatImage[]; caption?: string }) {
  return <figure className="mc-image-group">
    <div>{images.map((image, i) => <Thumbnail key={imageKey(image) + i} image={image}
      label={(caption ?? "Attached image") + " " + (i + 1)}/>)}</div>
    {caption && <figcaption>{caption}</figcaption>}
  </figure>;
}

interface Props {
  rows: ChatMessage[];
  target: Target;
  terminalId: string;
  visible: boolean;
  onImageCount: (count: number) => void;
  showImages: boolean;
  setShowImages: (open: boolean) => void;
  children: ReactNode;
}

export function ChatImageProvider({
  rows, target, terminalId, visible, onImageCount, showImages, setShowImages, children,
}: Props) {
  const clipboard = useClipboardImageStore(s => s.images);
  const captured = useMemo(() => {
    const paths = new Set<string>();
    for (const img of clipboard) {
      if (img.source === "external") continue;
      for (const path of [img.winPath, img.originalPath, img.tempPath]) {
        if (path) { paths.add(pathKey(path)); paths.add(pathKey(toWslPath(path))); }
      }
    }
    // Preserve screenshot provenance after a capture leaves the global strip.
    for (const row of rows) {
      for (const image of row.images ?? []) {
        if (image.capture) paths.add(imageKey(image));
      }
    }
    return paths;
  }, [clipboard, rows]);
  const gallery = useMemo(() => sessionImages(rows, captured), [rows, captured]);
  const [copies, setCopies] = useState<ClipboardImage[]>([]);
  const [selected, setSelected] = useState<string>();
  const save = useCallback((copy: ClipboardImage) => setCopies(old => [...old, copy]), []);
  useEffect(() => onImageCount(gallery.length + copies.length), [gallery.length, copies.length, onImageCount]);

  const cache = useMemo(() => ({
    scope: mediaScope(target), originals: new ImageCache(32 * 1024 * 1024, 12),
    small: new ImageCache(6 * 1024 * 1024, 256), queue: new ThumbnailQueue(),
  }), [target]);
  const pathFor = useCallback((image: ChatImage) => image.localPath ||
    (image.path && localImagePath(image.path, target.backend, target.projectPath, target.distro)), [target]);

  const loadOriginal = useCallback<Reader>(async image => {
    const path = pathFor(image);
    const sessionId = image.sourceSession ?? target.sessionId;
    if (image.source && sessionId && target.backend !== "ssh") {
      const uri = await invoke<string>("composer_chat_read", { ...target, sessionId, image: image.source }).catch(() => null);
      if (typeof uri === "string" && uri.startsWith("data:image/")) return { dataUri: uri };
    }
    if (!path) return null;
    const existing = useClipboardImageStore.getState().images.find(i =>
      i.winPath === path || i.originalPath === path || i.tempPath === path);
    const dataUri = existing?.dataUri ?? await readImageDataUri(path);
    return dataUri ? { dataUri, path } : null;
  }, [target, pathFor]);

  const read = useCallback<Reader>(image => {
    if (image.dataUri) return Promise.resolve({ dataUri: image.dataUri, path: pathFor(image) });
    return cache.originals.get(imageIdentity(image), () => loadOriginal(image), !!image.revision);
  }, [cache, pathFor, loadOriginal]);

  const thumbnail = useCallback((image: ChatImage, signal: AbortSignal) => {
    return cache.queue.schedule(signal, async () => {
      if (image.dataUri) return read(image);
      const identity = imageIdentity(image);
      return cache.small.get(identity, async () => {
        const path = pathFor(image);
        const revision = image.revision ?? (path && !image.source
          ? await invoke<string>("read_image_data_uri", { path, versionOnly: true }).catch(() => undefined)
          : undefined);
        const key = target.sessionId && revision && target.backend !== "ssh"
          ? JSON.stringify([cache.scope, identity, revision]) : undefined;
        const cached = key && await readThumbnail(key);
        if (cached) return { dataUri: cached };
        const full = await read(image);
        if (!full) return null;
        const small = await makeThumbnail(full.dataUri).catch(() => null);
        if (!small) return full;
        if (key) void storeThumbnail(key, small);
        return { dataUri: small };
      }, !!image.revision);
    });
  }, [cache, pathFor, read, target]);

  const open = useCallback(async (image: ChatImage) => {
    if (isCapture(image, captured)) {
      const loaded = await read(image);
      if (!loaded) return;
      const match = clipboard.find(i => i.dataUri === loaded.dataUri ||
        [i.winPath, i.originalPath, i.tempPath].some(path => path && (path === loaded.path || pathKey(path) === imageKey(image) || toWslPath(path) === image.path)));
      if (match) openScreenshotViewer(match.id);
      else if (loaded.path) void openImageFileInViewer(loaded.path);
      else {
        // A restored screenshot may survive in the transcript after its
        // original temporary file and global filmstrip row have expired.
        void measureDataUri(loaded.dataUri).then(async size => {
          if (size) await openImageFileInViewer(await workingCopy(loaded.dataUri, size));
        }).catch(() => {});
      }
      return;
    }
    setSelected(imageKey(image));
    setShowImages(true);
  }, [captured, clipboard, setShowImages, read]);

  const media = useMemo(() => ({ thumbnail, open }), [thumbnail, open]);
  const close = useCallback(() => {
    setSelected(undefined);
    setShowImages(false);
  }, [setShowImages]);
  useEffect(() => { if (!visible) close(); }, [visible, close]);

  return <Media.Provider value={media}>
    {children}
    {showImages && visible && <SessionEditor key={cache.scope} {...{ gallery, selected, read, terminalId, copies, save, close }}
      session={target.sessionId || terminalId}/>}
  </Media.Provider>;
}

interface SessionProps {
  gallery: ChatImage[];
  selected?: string;
  read: Reader;
  session: string;
  terminalId: string;
  copies: ClipboardImage[];
  save: (image: ClipboardImage) => void;
  close: () => void;
}

function SessionEditor({ gallery, selected, read, session, terminalId, copies, save, close }: SessionProps) {
  // A long session can contain hundreds of images. Keep a light index for
  // the strip and load full-resolution bytes only on selection or an action.
  const entries = useMemo(() => new Map(gallery.map(image => [
    "session-" + session + "-" + encodeURIComponent(imageKey(image)), image,
  ])), [session, gallery]);
  const images = useMemo(() => Array.from(entries, ([id, image], index): ClipboardImage => ({
    id, timestamp: Date.now(), source: "external", dataUri: "",
    winPath: image.localPath || image.path || "Session image " + (index + 1),
  })).concat(copies), [entries, copies]);
  const selectedId = selected ? "session-" + session + "-" + encodeURIComponent(selected) : undefined;
  const embedded = useRef(new WeakSet<ClipboardImage>());
  const exports = useRef(new WeakMap<ClipboardImage, Promise<ClipboardImage | null>>());
  const load = useCallback(async (row: ClipboardImage): Promise<ClipboardImage | null> => {
    if (row.dataUri) return row;
    const image = entries.get(row.id);
    if (!image) return null;
    const result = await read(image);
    if (!result) return null;
    const { dataUri } = result;
    const ready = { ...row, winPath: result.path || row.winPath, dataUri, bytes: dataUriBytes(dataUri) };
    if (!result.path) embedded.current.add(ready);
    return ready;
  }, [read, entries]);

  // Preview and zoom use the original bytes directly. File actions share
  // a lazy export. Failed exports remain retryable without closing Chat.
  const prepareFile = useCallback((row: ClipboardImage): Promise<ClipboardImage | null> => {
    if (!embedded.current.has(row)) return Promise.resolve(row);
    const previous = exports.current.get(row);
    if (previous) return previous;
    const pending = measureDataUri(row.dataUri).then(async size => {
      if (!size) return null;
      const path = await workingCopy(row.dataUri, size);
      return { ...row, ...size, winPath: path };
    }).catch(() => null);
    exports.current.set(row, pending);
    void pending.then(result => { if (!result) exports.current.delete(row); });
    return pending;
  }, []);

  return <ScreenshotsOverlay open overlayKey={"session-images-" + terminalId}
    initialImageId={selectedId} session={{
      terminalId, images, save, load, prepareFile,
      identity: row => { const entry = entries.get(row.id); return entry ? imageIdentity(entry) : row.id; },
      thumbnail: row => <FilmstripThumbnail image={entries.get(row.id)!}/>,
    }} onClose={close}/>;
}
