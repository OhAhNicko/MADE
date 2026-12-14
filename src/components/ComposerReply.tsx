import { memo, useMemo, useState, type ReactNode } from "react";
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

function AnswerHeading({ text }: { text: string }) {
  const [copy, setCopy] = useState("Copy answer");
  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(text);
      setCopy("Copied");
    } catch { setCopy("Copy failed"); }
  }
  return <div className="mc-answer-heading">
    <LuCircleCheck aria-hidden="true" size={15}/>
    <span>Final answer</span>
    <div/>
    <button aria-label={copy} data-tooltip={copy} onClick={copyAnswer}
      onMouseLeave={() => setCopy("Copy answer")} onBlur={() => setCopy("Copy answer")}>
      {copy === "Copied" ? <LuCheck size={14}/> : <LuCopy size={14}/>}
    </button>
  </div>;
}

export default memo(function ComposerReply({ row, target }: { row: ChatMessage; target: ComposerLinkTarget }) {
  const plugins = useMemo(() => [linkReferences(target)], [target]);
  return <>
    {row.phase === "final" && <AnswerHeading text={row.text}/>}
    <div className="mc-reply">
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
