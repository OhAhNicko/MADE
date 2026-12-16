import { useLayoutEffect, useRef, type RefObject } from "react";
import { LuImage } from "react-icons/lu";
import { markerRanges, type DraftFile } from "../lib/composer-attachments";

// Mirror the real textarea so selection, IME, accessibility and native
// editing still belong to the field. Keep all highlights in this same
// scrolling layer so they cannot drift apart on multiline prompts.
export default function ComposerImagePills({ field, text, files, commands, consoleTag }: {
  field: RefObject<HTMLTextAreaElement | null>; text: string; files: DraftFile[];
  commands: ReadonlySet<string>; consoleTag: string | null;
}) {
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const input = field.current;
    const overlay = layer.current;
    if (!input || !overlay) return;
    const sync = () => {
      overlay.style.width = input.clientWidth + "px";
      overlay.style.height = input.clientHeight + "px";
      overlay.scrollTop = input.scrollTop;
    };
    const observer = new ResizeObserver(sync);
    observer.observe(input);
    input.addEventListener("scroll", sync);
    sync();
    return () => { observer.disconnect(); input.removeEventListener("scroll", sync); };
  }, [field, text]);

  function highlighted(part: string) {
    return part.split(/(->|<-|\[Console, \d+ rows?\]|\[Error Debug, \d+ errors?\]|(?<!\S)\/[^\s]+(?=\s|$))/g).map((token, i) => {
      if (token === consoleTag) return <span key={i} style={{ opacity: .35 }}>{token}</span>;
      if (token.startsWith("/") && commands.has(token.slice(1))) return <span key={i} style={{ color: "#5eead4" }}>{token}</span>;
      if (token === "->" || token === "<-") return <span key={i} className="mc-draft-arrow" data-arrow={token === "->" ? "→" : "←"}>{token}</span>;
      return token;
    });
  }

  let offset = 0;
  const parts = [];
  for (const { from, to, token } of markerRanges(text)) {
    const index = files.findIndex(file => file.marker === token);
    if (index < 0) continue;
    parts.push(highlighted(text.slice(offset, from)), <span key={from} className="mc-image-token">{token}
      <span><LuImage size={12}/>Image #{index + 1}</span>
    </span>);
    offset = to;
  }
  return <div ref={layer} aria-hidden="true" className="mc-image-layer">{parts}{highlighted(text.slice(offset))}{"\u200b"}</div>;
}
