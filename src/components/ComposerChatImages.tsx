import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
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
type Loaded = { dataUri: string; path?: string };
type Reader = (image: ChatImage) => Promise<Loaded | null>;

// The editor's attach and copy actions require a real file. An embedded
// transcript image gets a working copy only after it has been selected.
async function workingCopy(dataUri: string, size: { width: number; height: number }) {
  const png = dataUri.startsWith("data:image/png;base64,") ? dataUri.split(",")[1]
    : await flattenToPng(dataUri, [], null, { w: size.width, h: size.height });
  return (await saveAnnotated(png)).path;
}

const Media = createContext<{
  read: Reader;
  open: (image: ChatImage, loaded: Loaded) => void;
} | null>(null);

function useVisibleImage(image: ChatImage, element: React.RefObject<HTMLElement | null>) {
  const { read } = useContext(Media)!;
  const [loaded, setLoaded] = useState<Loaded | null>();
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    let generation = 0;
    const observer = new IntersectionObserver(([entry]) => {
      const current = ++generation;
      if (!entry.isIntersecting) {
        // A missing file collapses to a link. Don't expand it back into an
        // empty frame if that size change alone moved it out of view.
        setLoaded(previous => previous === null ? null : undefined);
        return;
      }
      void read(image).then(result => {
        if (generation === current) setLoaded(result);
      });
    }, { root: target.closest(".mc-scroll"), rootMargin: "280px 0px" });
    observer.observe(target);
    return () => { ++generation; observer.disconnect(); };
  }, [read, image, element]);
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
    aria-busy={loaded === undefined} disabled={!loaded}
    data-tooltip={loaded === null ? "Image unavailable" : "Open in image editor"}
    onClick={() => { if (loaded) media.open(image, loaded); }}>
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

  const read = useCallback<Reader>(async image => {
    const path = image.localPath || (image.path && localImagePath(image.path, target.backend, target.projectPath, target.distro));
    if (image.dataUri) return { dataUri: image.dataUri, path };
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
  }, [target]);

  const open = useCallback((image: ChatImage, loaded: Loaded) => {
    if (isCapture(image, captured)) {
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
  }, [captured, clipboard, setShowImages]);

  const media = useMemo(() => ({ read, open }), [read, open]);
  const close = useCallback(() => {
    setSelected(undefined);
    setShowImages(false);
  }, [setShowImages]);
  useEffect(() => { if (!visible) close(); }, [visible, close]);

  return <Media.Provider value={media}>
    {children}
    {showImages && visible && <SessionEditor {...{ gallery, selected, read, terminalId, copies, save, close }}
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
  const cache = useRef(new Map<string, Promise<ClipboardImage | null>>());

  const load = useCallback((row: ClipboardImage): Promise<ClipboardImage | null> => {
    if (row.dataUri) return Promise.resolve(row);
    const prev = cache.current.get(row.id);
    if (prev) return prev;
    const image = entries.get(row.id);
    if (!image) return Promise.resolve(null);
    const pending = read(image).then(async result => {
      if (!result) return null;
      const { dataUri } = result;
      const size = await measureDataUri(dataUri);
      if (!size) return null;
      const path = result.path ?? await workingCopy(dataUri, size);
      return { ...row, winPath: path, dataUri, bytes: dataUriBytes(dataUri), ...size };
    }).catch(() => null);
    if (cache.current.size >= 2) cache.current.delete(cache.current.keys().next().value!);
    cache.current.set(row.id, pending);
    return pending;
  }, [read, entries]);

  return <ScreenshotsOverlay open overlayKey={"session-images-" + terminalId}
    initialImageId={selectedId} session={{
      terminalId, images, save, load,
      thumbnail: row => <FilmstripThumbnail image={entries.get(row.id)!}/>,
    }} onClose={close}/>;
}
