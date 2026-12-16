import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { LuArrowUp, LuChevronDown, LuExternalLink, LuFileDiff, LuGitBranch, LuGitMerge,
  LuMessageSquarePlus, LuRedo2, LuRefreshCw, LuTrash2, LuUndo2 } from "react-icons/lu";
import type { QueueController } from "../hooks/usePromptQueue";
import type { PromptWorkspace } from "../lib/prompt-git";
import { heading } from "../lib/prompt-queue";
import { confirmAction } from "../lib/prompt-modal";
import { CopyMessage } from "./ComposerReply";
import "./queue-review.css";

type Target = number | "merge" | "drop" | "preview" | "status";
type Preview = { target: Target; snapshot: PromptWorkspace; approved?: number[] };
type Action = "discard" | "revert" | "restore" | "merge" | "drop";
const count = (n: number) => n + (n === 1 ? " file" : " files");

// All rows share a single transaction. A confirmation belongs to the exact
// run, selection and revision that produced its preview.
export function useQueueReview(queue: QueueController) {
  const { run, active } = queue;
  const space = run?.workspace;
  const [pending, setPending] = useState<Target>();
  const [error, setError] = useState<{ target: Target; text: string }>();
  const [preview, setPreview] = useState<Preview>();
  const [selection, setSelection] = useState<number[]>([]);
  const locked = useRef(false);
  const generation = useRef(0);
  const items = useMemo(() => new Map(space?.items.map(row => [row.item, row])), [space?.items]);
  const kept = useMemo(() => [...items.values()].filter(row => row.files.length && row.state === "kept")
    .map(row => row.item).sort((a,b) => a-b), [items]);
  const partial = !!space?.merged && !!space.approved && space.approved.length < kept.length;
  useLayoutEffect(() => {
    setPreview(undefined);
    setSelection([]);
    setError(undefined);
    return () => { generation.current++; };
  }, [run?.id, space?.revision, active]);

  async function perform(target: Target, action: (current: () => boolean) => Promise<void>) {
    if (locked.current || !space) return;
    const token = generation.current;
    const current = () => token === generation.current;
    locked.current = true;
    setPending(target);
    setError(undefined);
    try { await action(current); }
    catch (e) {
      if (current()) setError({ target, text: e instanceof Error ? e.message : String(e) });
    } finally {
      locked.current = false;
      setPending(undefined);
    }
  }

  function show(target: Target) {
    void perform(target, async current => {
      setPreview(undefined);
      if (target === "preview") { await queue.preview(); return; }
      if (target === "status") { await queue.review("status"); return; }
      const approved = target === "merge" ? selection : undefined;
      const snapshot = await queue.review("diff", typeof target === "number" ? target : undefined, approved);
      if (!current()) return;
      if (snapshot.revision !== space?.revision) {
        await queue.review("status");
        throw new Error("The changes have been updated. Open the preview again.");
      }
      setPreview({ target, snapshot, approved });
    });
  }

  function apply(action: Action) {
    if (!space || !run || active || !preview || preview.snapshot.conflict || preview.snapshot.revision !== space.revision) return;
    const { target, snapshot, approved } = preview;
    const item = typeof target === "number" ? target : undefined;
    const name = item === undefined ? "" : item === run.prompts.length ? "verification changes" : "prompt " + (item + 1);
    const destination = space.isolated ? "the isolated worktree" : "your current project";
    const changes = approved?.length ?? 0;
    const caution = space.isolated ? "" : " Cancel if the diff includes your own edits.";
    const confirmations = {
      revert: { title: "Revert " + name + "?", confirmLabel: "Revert", danger: true,
        detail: "Undo these changes in " + destination + ". You can restore them later." + caution },
      restore: { title: "Restore " + name + "?", confirmLabel: "Restore",
        detail: "Reapply the reviewed changes in " + destination + "." },
      discard: { title: "Discard " + name + "?", confirmLabel: "Discard", danger: true,
        detail: "Remove these changes from " + destination + ". You cannot restore a discarded change from this list." + caution },
      merge: { title: "Merge into " + space.sourceBranch + "?", confirmLabel: "Merge approved changes",
        detail: "Create a local commit with " + changes + (changes === 1 ? " approved change." : " approved changes.") +
          " This closes review." + (changes < kept.length
            ? " Unapproved changes stay in the worktree. Retest the selected changes together after merging." : "") },
      drop: { title: "Discard the entire worktree?", confirmLabel: "Discard worktree", danger: true,
        detail: snapshot.recoveryPath
          ? "To preserve ignored files, MADE will keep the branch and move the worktree to " + snapshot.recoveryPath
          : "Remove the isolated folder, its branch and all unmerged changes. The original project and saved report stay intact." },
    };
    void perform(target, async current => {
      if (!await confirmAction(confirmations[action]) || !current()) return;
      // On failure require a fresh preview before the user can try again.
      setPreview(undefined);
      await queue.review(action, item, approved, snapshot.revision);
    });
  }

  function select(next: number[]) {
    if (locked.current) return;
    setSelection(next);
    setPreview(undefined);
    setError(undefined);
  }

  return {
    queue, space, items, kept, selection, select, perform, show, apply, preview, partial,
    close: () => { setPreview(undefined); setError(undefined); },
    pending, busy: pending !== undefined, error,
  };
}

type Review = ReturnType<typeof useQueueReview>;

function RecoveryPath({ path, moved }: { path: string; moved?: boolean }) {
  return <div data-ctx-surface="composer-chat" data-ctx-label={path}>
    <small>{moved ? "MADE kept the branch and moved the worktree here to preserve ignored files."
      : "This worktree contains ignored files. MADE will keep the branch and move the folder here."}</small>
    <div className="mqr-actions"><strong>{path}</strong><CopyMessage text={path} label="Copy recovery path"/></div>
  </div>;
}

export function reviewLabel(review: Review, item: number) {
  const { space } = review;
  const row = review.items.get(item);
  if (!row?.files.length || !space) return;
  if (row.state === "reverted") return "Reverted";
  if (row.state === "discarded") return "Discarded";
  if (space.merged && space.approved?.includes(item)) return "Merged";
  if (space.dropped) return "Discarded";
  if (space.merged) return "Excluded";
}

function Feedback({ review, target }: { review: Review; target: Target }) {
  if (review.error?.target === target)
    return <div role="alert" className="mq-problem">{review.error.text}</div>;
  if (review.pending === target) return <small role="status">Checking changes…</small>;
}

// Display the exact patch as plain text, including binary and rename notices.
// Batch adjacent lines so a large patch need not create a node per line.
function Patch({ text }: { text: string }) {
  const parts = useMemo(() => {
    const groups: { kind: string; text: string }[] = [];
    for (const line of text.split(/(?<=\n)/)) {
      const kind = /^(?:diff --git |@@|--- |\+\+\+ )/.test(line) ? "heading"
        : line[0] === "+" ? "add" : line[0] === "-" ? "remove" : "context";
      const last = groups[groups.length - 1];
      if (last?.kind === kind) last.text += line;
      else groups.push({ kind, text: line });
    }
    return groups;
  }, [text]);
  return <pre className="mqr-patch" tabIndex={0} aria-label="Changes"
    data-ctx-surface="composer-chat" data-ctx-label={text}>
    {parts.map((part,i) => <span key={i} data-kind={part.kind}>{part.text}</span>)}
  </pre>;
}

function PreviewChanges({ review, target }: { review: Review; target: Target }) {
  const { space, busy, queue, preview } = review;
  if (!space || preview?.target !== target) return null;
  const { snapshot, approved } = preview;
  const item = typeof target === "number" ? review.items.get(target) : undefined;
  const files = item?.files ?? [...new Set(snapshot.items.filter(row => row.state === "kept" &&
    (!approved || approved.includes(row.item))).flatMap(row => row.files))];
  const writable = !queue.active && !space.dropped && (!space.merged || target === "drop");
  const canAct = writable && !busy && !snapshot.conflict && !(snapshot.truncated && !space.isolated);
  const title = item ? count(files.length) + " changed" : target === "merge" ? "Selected changes" : "Worktree changes";
  return <div className="mqr-preview" role="region" aria-label={title}>
    <div className="mqr-actions">
      <strong>{title}</strong>
      <button type="button" disabled={busy} onClick={() => review.show(target)}
        aria-label="Refresh changes" data-tooltip="Refresh changes"><LuRefreshCw/></button>
    </div>
    <div className="mqr-paths">{files.map(file => <div key={file} dir="auto"
      data-ctx-surface="composer-chat" data-ctx-label={file}>{file}</div>)}</div>
    {snapshot.diff ? <Patch text={snapshot.diff}/> : <small>No text diff to display.</small>}
    {snapshot.truncated && <small>The diff is too large to show in full. {space.isolated
      ? "Review the files in the project." : "Review and undo this change manually to protect other work."}</small>}
    {target === "merge" && !!approved && approved.length < review.kept.length &&
      <small>These changes may depend on excluded work. Retest them together after merging.</small>}
    {target === "merge" && queue.run?.suite?.status !== "pass" &&
      <div role="alert" className="mq-problem">The full set of checks did not pass.</div>}
    {target === "drop" && snapshot.recoveryPath && <RecoveryPath path={snapshot.recoveryPath}/>}
    {item && !space.isolated && writable && item.state === "kept" &&
      <small>Check for your own edits made while this task ran before removing its changes.</small>}
    {writable && snapshot.conflict && <div role="alert" className="mq-problem">{snapshot.conflict}</div>}
    {writable && <div className="mqr-actions">
      {item?.state === "kept" && <>
        <button type="button" disabled={!canAct} onClick={() => review.apply("revert")}
          data-tooltip="Undo this change and keep the option to restore it"><LuUndo2/>Revert</button>
        <button type="button" disabled={!canAct} onClick={() => review.apply("discard")}
          className="mqr-danger" data-tooltip="Permanently exclude this change"><LuTrash2/>Discard</button>
      </>}
      {item?.state === "reverted" && <button type="button" disabled={!canAct}
        onClick={() => review.apply("restore")}><LuRedo2/>Restore</button>}
      {target === "merge" && <button type="button" className="mqr-primary" disabled={!canAct || !approved?.length}
        onClick={() => review.apply("merge")}><LuGitMerge/>Merge approved changes</button>}
      {target === "drop" && <button type="button" className="mqr-danger" disabled={!canAct}
        onClick={() => review.apply("drop")}><LuTrash2/>Discard entire worktree</button>}
    </div>}
  </div>;
}

export function ItemReview({ review, item }: { review: Review; item: number }) {
  const { queue, space, busy } = review;
  const [draft,setDraft] = useState("");
  const [editing,setEditing] = useState(false);
  const row = review.items.get(item);
  if (!space || !row || !queue.run) return null;
  const shown = review.preview?.target === item;
  const canRequest = !queue.active && !!queue.run.ended && item < queue.run.prompts.length &&
    !space.dropped && !space.merged && row.state === "kept";
  if (!row.files.length && !canRequest) return null;
  function request() {
    if (!draft.trim() || busy) return;
    void review.perform(item, async current => {
      if (queue.differentConversation && !await confirmAction({
        title: "Request changes in this conversation?",
        detail: "The agent will receive this task, its notes and the earlier results, then rerun the focused checks.",
        confirmLabel: "Send request",
      })) return;
      if (!current()) return;
      await queue.requestChanges(item, draft.trim());
      setDraft("");
      setEditing(false);
    });
  }
  return <div className="mqr-item">
    <div className="mqr-actions">
      {!!row.files.length && <button type="button" aria-expanded={shown} disabled={busy}
        data-tooltip={!shown && !queue.active && !space.merged && !space.dropped && row.state === "kept"
          ? "Review, revert or discard these changes" : undefined}
        onClick={() => shown ? review.close() : review.show(item)}>
        <LuFileDiff/>{shown ? "Hide changes" : "View changes · " + count(row.files.length)}
      </button>}
      {canRequest && <button type="button" aria-expanded={editing} disabled={busy}
        onClick={() => setEditing(!editing)}><LuMessageSquarePlus/>{editing ? "Cancel" : "Request changes"}</button>}
    </div>
    <PreviewChanges review={review} target={item}/>
    {canRequest && editing && <>
      <div className="mq-note-field">
        <textarea autoFocus aria-label={"Change request for prompt " + (item + 1)} rows={1}
          placeholder="What should change?" value={draft} readOnly={busy} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") setEditing(false);
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (!e.repeat) request();
            }
          }}/>
        <button type="button" disabled={busy || !draft.trim()} onClick={request} aria-label="Send request">
          <LuArrowUp/><span>Send</span>
        </button>
      </div>
      <small>{queue.away ? "Sending starts the agent in the isolated worktree to update this task and rerun the focused checks."
        : "The agent will update this task and rerun the focused checks."}</small>
    </>}
    <Feedback review={review} target={item}/>
  </div>;
}

export function RunReview({ review }: { review: Review }) {
  const { queue, space, busy, kept, selection, preview } = review;
  const run = queue.run;
  const selected = useMemo(() => new Set(selection), [selection]);
  if (!space || !run || (!space.items.length && !space.isolated)) return null;
  const changed = space.verificationChanged || space.items.some(row => row.state !== "kept");
  if (!space.isolated && !changed) return null;
  const canMerge = !queue.active && space.isolated && !space.merged && !space.dropped && !!run.ended && !!kept.length;
  const merged = space.merged ? "Merged into " + space.sourceBranch : undefined;
  return <div className="mqr-run" data-ctx-surface="composer-chat" data-ctx-label={space.path}>
    {space.isolated && <div className="mqr-actions">
      <strong data-tooltip={space.path}><LuGitBranch/>{merged || (space.dropped ? "Worktree discarded" : "Isolated worktree")}</strong>
      {queue.active && <small>{run.conversation === "fork" ? "Forked chat" : run.conversation === "handoff" ? "Chat summary" : "New chat"}</small>}
      {!queue.active && !space.dropped && <button disabled={busy} type="button" aria-label="Refresh worktree"
        data-tooltip="Refresh worktree" onClick={() => review.show("status")}><LuRefreshCw/></button>}
      {!space.dropped && <button disabled={busy} type="button" data-tooltip="Open the isolated project to test your changes"
        onClick={() => review.show("preview")}><LuExternalLink/>Preview</button>}
      {!queue.active && !space.dropped && <button type="button" className="mqr-danger" aria-expanded={preview?.target === "drop"}
        disabled={busy} onClick={() => preview?.target === "drop" ? review.close() : review.show("drop")}>
        {preview?.target === "drop" ? "Cancel discard" : space.merged ? "Remove worktree…" : "Discard run…"}
      </button>}
    </div>}
    <Feedback review={review} target="status"/>
    <Feedback review={review} target="preview"/>
    <PreviewChanges review={review} target="drop"/>
    <Feedback review={review} target="drop"/>
    {space.dropped && space.recoveryPath && <RecoveryPath path={space.recoveryPath} moved/>}
    {review.partial ? <small>Only the approved changes were merged. Retest them together in the original project.</small>
      : changed && run.ended && <small>The report shows the original run. Recheck the changes you kept.</small>}
    {canMerge && <details>
      <summary><span>Review for merge</span><small>{selection.length} of {kept.length} approved</small><LuChevronDown className="mq-chevron"/></summary>
      <div className="mqr-actions">
        <strong>Choose changes for {space.sourceBranch}</strong>
        <button type="button" disabled={busy} onClick={() => review.select(selection.length === kept.length ? [] : kept)}>
          {selection.length === kept.length ? "Clear all" : "Select all"}
        </button>
      </div>
      <div className="mqr-options">
        {kept.map(i => {
          const label = i === run.prompts.length ? "Verification changes" : (i + 1) + ". " + heading(run.prompts[i]);
          const checked = selected.has(i);
          return <label key={i} data-ctx-surface="composer-chat" data-ctx-label={label}>
            <input type="checkbox" checked={checked} disabled={busy}
              onChange={() => review.select(kept.filter(n => n === i ? !checked : selected.has(n)))}/>
            <span>{label}</span>
            <small>{count(review.items.get(i)!.files.length)}</small>
          </label>;
        })}
      </div>
      {preview?.target !== "merge" && <button type="button" disabled={busy || !selection.length}
        onClick={() => review.show("merge")}><LuFileDiff/>Preview merge</button>}
      <PreviewChanges review={review} target="merge"/>
      <Feedback review={review} target="merge"/>
    </details>}
  </div>;
}
