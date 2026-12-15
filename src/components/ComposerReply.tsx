import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "hast";
import { LuArrowUpRight, LuCheck, LuCircleCheck, LuCopy, LuFileText } from "react-icons/lu";
import { findComposerLinks, resolveComposerLink, type ComposerLink, type ComposerLinkTarget } from "../lib/composer-links";
import { openComposerLink } from "../lib/open-composer-link";
import type { ChatMessage } from "../lib/composer-turns";

function ReplyLink({ link, children }: { link: ComposerLink; children: ReactNode }) {
  const web = link.kind === "url";
  const label = web ? link.url : link.filePath + (link.lineNumber ? ":" + link.lineNumber : "");
  return <a className="mc-reply-link" href={web ? link.url : "#"}
    data-tooltip={label} data-tooltip-hint={web ? "Ctrl or ⌘ + click to open in MADE" : "Open in MADE"}
    onClick={event => {
      event.preventDefault();
      event.stopPropagation();
      openComposerLink(link, event.ctrlKey || event.metaKey);
    }}>
    {children}{web ? <LuArrowUpRight aria-hidden="true"/> : <LuFileText aria-hidden="true"/>}
  </a>;
}

/** Same destinations for plain terminal output, without interpreting Markdown. */
export function LinkedText({ text, target }: { text: string; target: ComposerLinkTarget }) {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { start, end, link } of findComposerLinks(text, target)) {
    parts.push(text.slice(from, start), <ReplyLink key={start} link={link}>{text.slice(start, end)}</ReplyLink>);
    from = end;
  }
  return <>{parts}{text.slice(from)}</>;
}

// Add file references to the Markdown tree after GFM has recognized URLs.
// Existing links, code blocks and raw HTML stay untouched. Do not generate HTML.
function linkReferences(target: ComposerLinkTarget) {
  function visit(nodes: RootContent[], inlineCode = false) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (node.type === "element") {
        if (node.tagName !== "a" && node.tagName !== "pre") visit(node.children, node.tagName === "code");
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

// Work on the parsed Markdown. Splitting the source before parsing would
// break a list, a code fence or a link that spans two live updates.
function markAppend(from: number) {
  function mark(nodes: RootContent[]) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start == null || end == null || end <= from) continue;
      if (node.type === "element") {
        if (start >= from && node.tagName !== "a") node.properties["data-mc-new"] = "";
        else if (node.tagName !== "pre" && node.tagName !== "code") mark(node.children);
      } else if (node.type === "text" && end - start === node.value.length) {
        const cut = Math.max(0, from - start);
        const suffix = node.value.slice(cut);
        if (!suffix.trim()) continue;
        node.value = node.value.slice(0, cut);
        nodes.splice(i + 1, 0, { type: "element", tagName: "span", properties: { "data-mc-new": "" },
          children: [{ type: "text", value: suffix }] });
      }
    }
  }
  return () => (root: Root) => mark(root.children);
}

// Grouping and trimming history can remount a previously painted reply.
// Weak keys expire with the pane's rows and do not retain message text.
const painted = new WeakSet<object>();

export function CopyMessage({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 1600);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Copied");
    } catch { setStatus("Copy failed"); }
  }
  return <button type="button" aria-label={status || label} data-tooltip={status || label} onClick={copy}>
    {status === "Copied" ? <LuCheck size={14}/> : <LuCopy size={14}/>}
  </button>;
}

export function AnswerHeading({ text }: { text: string }) {
  return <div className="mc-answer-heading">
    <LuCircleCheck aria-hidden="true" size={15}/>
    <span>Final answer</span>
    <div/>
    <CopyMessage text={text} label="Copy answer"/>
  </div>;
}

export default memo(function ComposerReply({ row, target }: { row: ChatMessage; target: ComposerLinkTarget }) {
  const body = useRef<HTMLDivElement>(null);
  const reveal = row.reveal;
  const plugins = useMemo(() => reveal?.from
    ? [linkReferences(target), markAppend(reveal.from)]
    : [linkReferences(target)], [target, reveal]);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !reveal || painted.has(reveal)) return;
    painted.add(reveal);
    if (!matchMedia("(prefers-reduced-motion: no-preference)").matches || !el.getClientRects().length) return;
    const parts = reveal.from ? el.querySelectorAll<HTMLElement>("[data-mc-new]") : [el];
    for (const part of parts) {
      // Relative positioning moves inline text without changing its wrapping.
      const inline = getComputedStyle(part).display === "inline";
      part.animate(inline
        ? [{ opacity: .2, top: "2px" }, { opacity: 1, top: "0" }]
        : [{ opacity: .2, transform: "translateY(3px)" }, { opacity: 1, transform: "translateY(0)" }],
        { duration: 180, easing: "cubic-bezier(.2,.7,.25,1)" });
    }
  }, [reveal]);
  return <>
    {row.phase === "final" && <AnswerHeading text={row.text}/>}
    <div ref={body} className="mc-reply">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={plugins}
        urlTransform={url => resolveComposerLink(url, target) ? url : ""}
        components={{
          img: ({ src, alt }) => {
            const link = typeof src === "string" ? resolveComposerLink(src, target) : undefined;
            return link ? <ReplyLink link={link}>{alt || "Open image"}</ReplyLink> : <span>{alt}</span>;
          },
          a: ({ href, children }) => {
            const link = resolveComposerLink(href, target);
            return link ? <ReplyLink link={link}>{children}</ReplyLink> : <span>{children}</span>;
          },
        }}>{row.text}</ReactMarkdown>
    </div>
  </>;
});
