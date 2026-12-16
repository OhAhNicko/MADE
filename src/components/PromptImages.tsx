import { useEffect, useState } from "react";
import { LuX } from "react-icons/lu";
import type { PromptImage } from "../lib/prompt-images";
import { readPromptImages } from "../lib/prompt-image-delivery";
import "./prompt-images.css";

interface Props {
  images?: PromptImage[];
  number?: number;
  disabled?: boolean;
  onRemove?: (id: string) => void;
}

function Thumbnail({ image, label, disabled, onRemove }: {
  image: PromptImage; label: string; disabled?: boolean; onRemove?: (id: string) => void;
}) {
  const [url, setUrl] = useState("");
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const source = URL.createObjectURL(image.blob);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [image.blob]);
  return <div className="mp-shot" data-expanded={expanded || undefined}>
    <button className="mp-shot-view" type="button" aria-expanded={expanded} disabled={disabled}
      aria-label={(expanded ? "Collapse " : "Preview ") + label}
      onClick={() => setExpanded(!expanded)}>
      {url && <img src={url} alt={label} loading="lazy" draggable={false}/>}
    </button>
    {onRemove && <button className="mp-shot-remove" type="button" aria-label={"Remove " + label}
      disabled={disabled} data-tooltip="Remove image" onClick={() => onRemove(image.id)}>
      <LuX aria-hidden size={12}/>
    </button>}
  </div>;
}

export default function PromptImages({images, number, disabled, onRemove}: Props) {
  if (!images?.length) return null;
  const target = number === undefined ? "this answer" : "prompt " + number;
  return <div className="mp-shots" role="group" aria-label={"Images for " + target}>
    {images.map((image, i) => <Thumbnail key={image.id} image={image}
      label={`image ${i+1} for ${target}`} disabled={disabled} onRemove={onRemove}/>)}
  </div>;
}

// Fetch a run's attachments only while its prompt is expanded.
export function RunImages({ runId, item, imageIds }: {runId: string; item: number; imageIds: string[]}) {
  const [images, setImages] = useState<PromptImage[]>();
  useEffect(() => {
    let current = true;
    void readPromptImages(runId, item, imageIds).then(rows => {
      if (current) setImages(rows);
    }).catch(() => { if (current) setImages([]); });
    return () => { current = false; };
  }, [runId, item, imageIds]);
  if (!images) return <small>Loading images…</small>;
  if (!images.length) return <small>Some images are no longer available on this device.</small>;
  return <PromptImages images={images} number={item + 1}/>;
}
