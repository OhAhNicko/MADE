import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { LuBot, LuChevronDown, LuGrip, LuMessageCircleQuestion, LuPencil, LuSquareTerminal, LuX } from "react-icons/lu";
import { getCachedDistro } from "../lib/wsl-cache";
import { toWslPath } from "../lib/terminal-config";
import { isTerminalActive } from "../lib/terminal-activity";
import { inspectDialog, chooseKeys } from "../lib/composer-dialog";
import type { Screen } from "../hooks/useComposerScreen";
import type { ComposerTarget } from "./ComposerPicker";
import type { ListObserver } from "./PromptList";
import { conversationTurns, type ChatImage, type ChatMessage as Message } from "../lib/composer-turns";
import ComposerTurnRail from "./ComposerTurnRail";
import { displayMessage, mergeMessages } from "../lib/composer-images";
import { ChatImageProvider, ChatThumbnails } from "./ComposerChatImages";

interface Batch { cursor: string | null; reset: boolean; messages: Message[]; truncated?: boolean }
export type Sent = { text: string; sessionId?: string; at: number; images?: ChatImage[] };

const Turn = memo(function Turn({ row }: { row: Message }) {
  const [full, setFull] = useState(false);
  return <article data-ctx-surface="composer-chat" data-ctx-label={row.text} className={"mc-" + row.role}>
    {row.images?.length ? <ChatThumbnails images={row.images} caption={row.role === "image" ? row.text : undefined}/> : null}
    {row.role === "image" ? null : row.role === "user" ? <>
      {row.text && <div className={full || (row.text.length <= 420 && row.text.split("\n").length <= 8) ? "" : "mc-truncated"}>{row.text}</div>}
      {(row.text.length > 420 || row.text.split("\n").length > 8) &&
        <button onClick={() => setFull(!full)}>{full ? "Show less" : "Show full message"}</button>}
    </> : row.role === "assistant" ?
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        img: ({alt}) => <span>{alt}</span>,
        a: ({href, children}) => href && /^https?:\/\//i.test(href)
          ? <a href={href} onClick={e => { e.preventDefault(); void openUrl(href); }}>{children}</a>
          : <span>{children}</span>,
      }}>{row.text}</ReactMarkdown> :
      <details>
        <summary>{row.role === "agent" ? <LuBot/> : <LuSquareTerminal/>}<span>{row.text}</span><LuChevronDown/></summary>
        <pre>{row.text}{row.output && "\n\n" + row.output}</pre>
      </details>}
  </article>;
});

function groupCommands(rows: Message[]) {
  const groups: Message[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (row.role === "command" && last?.[0].role === "command") last.push(row);
    else groups.push([row]);
  }
  return groups;
}

type ChatProps = ComposerTarget & {
  workingDir: string;
  visible: boolean;
  screen: Screen;
  read: () => Promise<Screen>;
  write: (keys: string) => void;
  sent: Sent | null;
  sentImages: ChatImage[];
  showImages: boolean;
  onImageCount: (count: number) => void;
  setShowImages: (show: boolean) => void;
  setSent: (sent: null) => void;
  openTerminal: () => void;
  listObserver: React.RefObject<ListObserver | null>;
};

export default function ComposerChat({ sessionId, terminalType, backend, workingDir, terminalId,
  screen, read, write, sent, sentImages, showImages, setShowImages, onImageCount,
  setSent, visible, openTerminal, state, listObserver }: ChatProps) {
  const [rows, setRows] = useState<Message[]>([]);
  const [olderImages, setOlderImages] = useState<Message[]>([]);
  const target = useMemo(() => ({
    cli: terminalType, backend, sessionId, distro: getCachedDistro(),
    projectPath: backend === "wsl" ? toWslPath(workingDir) : workingDir,
  }), [terminalType, backend, sessionId, workingDir]);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  // A session id can exist before any messages. Startup banners, terminal
  // redraws and an empty log are not evidence of a conversation.
  const [sentHere, setSentHere] = useState(false);
  const [answered, setAnswered] = useState("");
  const answering = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const cursor = useRef<string | null>(null);
  const mounted = useRef(false);
  const dialog = inspectDialog(screen.lines, terminalType);
  const signature = JSON.stringify(dialog);
  const terminal = useRef(openTerminal);
  terminal.current = openTerminal;

  useEffect(() => {
    mounted.current = visible;
    return () => { mounted.current = false; };
  }, [visible]);
  useEffect(() => {
    if (!visible || dialog.kind === "none" || (screen.bottom && dialog.kind === "question")) return;
    // Allow a partial TUI redraw to finish before handing off to Terminal.
    const timer = setTimeout(() => terminal.current(), 450);
    return () => clearTimeout(timer);
  }, [visible, dialog.kind, screen.bottom]);
  useEffect(() => {
    if (!visible) return;
    const tick = () => setBusy(isTerminalActive(terminalId));
    tick();
    const timer = setInterval(tick, 750);
    return () => clearInterval(timer);
  }, [terminalId, visible]);
  useEffect(() => {
    if (!visible || !sessionId || backend === "ssh") return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const batch = await invoke<Batch>("composer_chat_read", {
          ...target,
          cursor: cursor.current,
        });
        if (cancelled) return;
        cursor.current = batch.cursor;
        setUnavailable(!batch.cursor);
        if (batch.reset || batch.messages.length) {
          listObserver.current?.(batch.messages);
          setRows(old => mergeMessages(batch.reset ? [] : old, batch.messages).slice(-400));
          // Retain lightweight media references beyond the rolling text window.
          const images = batch.messages.filter(row => row.images?.length);
          if (batch.reset || images.length) {
            setOlderImages(old => mergeMessages(batch.reset ? [] : old, images));
          }
          if (batch.truncated) {
            void invoke<Message[]>("composer_chat_read", { ...target, allImages: true }).then(history => {
              if (!cancelled && Array.isArray(history)) {
                const earlier = mergeMessages([], history);
                setOlderImages(old => mergeMessages(earlier, old));
              }
            }).catch(() => {});
          }
        }
      } catch {
        if (!cancelled) setUnavailable(true);
      }
      if (!cancelled) timer = window.setTimeout(poll, document.hidden ? 4000 : 800);
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [visible, sessionId, backend, target, listObserver]);

  const rendered = useMemo(() => rows.map(row => displayMessage(row, sentImages)), [rows, sentImages]);
  const groups = useMemo(() => groupCommands(rendered), [rendered]);
  // Once acknowledged, drop the optimistic echo permanently. Long tool runs
  // can push the corresponding user message out of even a bounded log.
  const acknowledged = sent && rows.some(m => m.role === "user" && m.text.trim() === sent.text.trim());
  useEffect(() => {
    if (acknowledged) setSent(null);
  }, [acknowledged, setSent]);
  const pending = sent && !acknowledged && (!sent.sessionId || sent.sessionId === sessionId);
  const pendingRow = useMemo(() => pending && sent
    ? displayMessage({ role: "user", text: sent.text, images: sent.images }, []) : null,
    [pending, sent]);
  const turns = useMemo(() => conversationTurns(rendered, pendingRow ? pendingRow.text || "Image attachment" : undefined),
    [rendered, pendingRow]);
  const mediaRows = useMemo(() => [
    ...olderImages, ...rendered, ...(pendingRow ? [pendingRow] : []),
    { role: "user" as const, text: "", images: sentImages },
  ], [olderImages, rendered, pendingRow, sentImages]);
  useEffect(() => {
    if (pending) setSentHere(true);
  }, [pending]);
  const started = sentHere || !!pending || rows.length > 0;
  const fallback = started && (unavailable || backend === "ssh" || !sessionId);
  const live = screen.lines.join("\n").trimEnd();
  useLayoutEffect(() => {
    const el = list.current;
    if (visible && el && follow.current) el.scrollTop = el.scrollHeight;
  }, [rows, sent, screen, busy, visible]);

  async function answer(index: number) {
    if (answering.current || dialog.kind !== "question") return;
    answering.current = true;
    try {
      const live = await read();
      if (!mounted.current || !state.isCurrent()) return;
      if (!live.bottom || JSON.stringify(inspectDialog(live.lines, terminalType)) !== signature) {
        openTerminal();
        return;
      }
      const keys = index < 0 && dialog.allowsSkip ? "\x1b" : chooseKeys(dialog, index);
      if (!keys) return;
      write(keys);
      setAnswered(signature);
    } catch { if (mounted.current) openTerminal(); }
    finally { answering.current = false; }
  }
  useEffect(() => { setAnswered(""); }, [signature]);

  return <ChatImageProvider {...{ target, terminalId, showImages, setShowImages, onImageCount, visible }} rows={mediaRows}>
  <section className="mc-chat" data-ctx-surface="composer-chat" hidden={!state.chat}>
    <div className="mc-history">
      <div ref={list} className="mc-scroll" role="log" aria-label="Conversation">
        <div className="mc-thread">
          {groups.map((group, i) => group.length === 1
            ? <Turn key={group[0].id ?? i} row={group[0]}/>
            : <details key={group[0].id ?? i} className="mc-commands">
                <summary><LuSquareTerminal/>Ran {group.length} commands<LuChevronDown/></summary>
                {group.map((row, j) => <Turn key={row.id ?? j} row={row}/>)}
              </details>)}
          {pendingRow && <Turn row={pendingRow}/>}
          {fallback && live && dialog.kind === "none" &&
            <details className="mc-live" open={backend === "ssh"}>
              <summary><LuSquareTerminal/> Live terminal</summary>
              <pre>{live}</pre>
            </details>}
        </div>
      </div>
      <ComposerTurnRail log={list} follow={follow} turns={turns} visible={visible}/>
    </div>
    {started && busy && <details className="mc-activity">
      <summary className="mc-running"><LuGrip size={12}/> 1 running <LuChevronDown size={12}/></summary>
      <pre>{live}</pre>
    </details>}
    {dialog.kind === "question" && screen.bottom && answered !== signature && <div className="mc-question">
      <header><LuMessageCircleQuestion size={15}/><strong>{dialog.question}</strong>
        <span>{dialog.progress}</span><button aria-label="Answer in Terminal" onClick={openTerminal}><LuX/></button></header>
      {dialog.options.map((o, i) => <button key={i} onClick={() => void answer(i)}>
        <span>{i + 1}</span><strong>{o.replace(/\s*\(recommended\)/i, "")}{" "}
          {/\(recommended\)/i.test(o) && <small>Recommended</small>}</strong>
      </button>)}
      <button className="mc-other" onClick={openTerminal}><LuPencil size={14}/>Answer in Terminal</button>
      {dialog.allowsSkip && <footer><button onClick={() => void answer(-1)}>Skip</button></footer>}
    </div>}
  </section>
  </ChatImageProvider>;
}
