import { useCallback, useRef, type RefObject } from "react";
import { choiceFromArgs, validSlug } from "../lib/composer-models";
import { allowsPromptList } from "../lib/composer-permissions";
import { closePromptRun, launchPromptRun, reopenPromptRun, type PromptRunLaunch } from "../lib/prompt-run-launch";
import { sendRunToPane } from "../lib/prompt-run-transfer";
import { activeQueue, newQueue, pauseQueue, revisePrompt, type PromptQueue, type QueueOptions } from "../lib/prompt-queue";
import { validImages, type PromptImage } from "../lib/prompt-images";
import { runImages } from "../lib/prompt-library-db";
import { probeProject, promptGit, sameProjectFolder, workspaceSnapshot, type ReviewAction } from "../lib/prompt-git";
import { folderInUse, queueOwners, runningPane, saveQueue } from "../lib/queue-checkpoints";
import { isTerminalActive } from "../lib/terminal-activity";
import { editorWorking } from "../lib/composer-control";
import { previewWorktree } from "../lib/prompt-preview";
import { useAppStore } from "../store";
import type { QueueTarget } from "./usePromptQueue";

type Commit = (value: PromptQueue, manual?: boolean) => boolean;

function launchArgs(io: QueueTarget, run: PromptQueue, fresh: boolean): PromptRunLaunch {
  const ws = run.workspace;
  if (!ws?.isolated || ws.dropped || io.serverId || io.backend === "ssh")
    throw new Error("This worktree is no longer available.");
  const model = io.changes.confirmed?.choice ?? io.model ?? choiceFromArgs(io.state.args ?? []) ?? io.state.launchedModel;
  return {
    runId:run.id, path:ws.path, sourcePath:ws.root, terminalId:io.terminalId,
    cli:io.terminalType, backend:io.backend, permission:io.state.permission === "full" ? "full" : "auto",
    model: model && validSlug(model.id) ? model : undefined,
    sessionId: fresh ? io.sessionId : run.sessionId,
  };
}

export function useRunWorkspace(target: QueueTarget, run: PromptQueue | null, current: RefObject<PromptQueue | null>,
  latest: RefObject<QueueTarget>, commit: Commit, arm: (run: PromptQueue) => boolean) {
  const { terminalId, terminalType, scope, sessionId, workingDir, backend, state } = target;
  const remote = backend === "ssh" || !!target.serverId;
  const probe = useCallback(() => probeProject(workingDir,remote),[workingDir,remote]);
  const away = !!run?.workspace?.isolated && !sameProjectFolder(workingDir,run.workspace.path);
  const preparing = useRef(false);
  const same = () => latest.current.scope === scope && latest.current.terminalId === terminalId &&
    latest.current.sessionId === sessionId && state.isCurrent();

  async function start(prompts: string[], options: QueueOptions, images?: PromptImage[][]) {
    if (preparing.current || !same() || activeQueue(current.current)) return false;
    if (images && !validImages(images,prompts.length)) throw new Error("Check the prompt images before starting.");
    const next = newQueue(prompts,options,options.isolated ? undefined : sessionId);
    preparing.current = true;
    let retained = false;
    try {
      const git = await probe();
      if (options.isolated && !git.available) throw new Error(git.reason || "This folder needs a Git commit first.");
      if (!options.isolated && git.available && folderInUse(workingDir))
        throw new Error("Another list is using this folder. Choose Isolated worktree to run in parallel.");
      if (!same()) return false;
      if (images) {
        next.imageIds = images.map(row => row.map(image => image.id));
        await runImages.save(next.id,images);
      }
      if (!same()) return false;
      if (git.available) {
        next.workspace = await promptGit(workingDir,next,"create");
        if (!sameProjectFolder(next.workspace.root,workingDir)) throw new Error("The project changed during launch.");
      }
      if (options.isolated) {
        // Make a launch failure recoverable from the source project. No
        // prompt should ever fall back to the original terminal.
        next.sourceSessionId = sessionId;
        const waiting = pauseQueue(next,"Saved. Open the isolated worktree to continue.");
        try { saveQueue(scope,terminalId,waiting); }
        catch {
          // Keep the new directory reachable from the card even when local
          // storage filled up between worktree creation and saving its link.
          retained = true;
          commit(waiting,true);
          throw new Error("Worktree created at " + next.workspace?.path + ". Free local storage before resuming.");
        }
        retained = true;
        if (!same() || activeQueue(current.current)) throw new Error("The pane changed. Open this run from Saved runs.");
        const launch = launchPromptRun(launchArgs(latest.current,next,true));
        next.context = launch.forked ? undefined : target.brief();
        next.conversation = launch.forked ? "fork" : next.context ? "handoff" : "fresh";
        saveQueue(scope,launch.terminalId,pauseQueue(next,"Waiting for the isolated agent. Resume if it was interrupted."));
        sendRunToPane(launch.terminalId,next,true);
        return true;
      }
      if (!same() || !allowsPromptList(latest.current.state.permission)) return false;
      const started = arm(next);
      retained = started || current.current?.id === next.id;
      return started;
    } finally {
      preparing.current = false;
      if (!retained && images) await runImages.remove(next.id);
    }
  }

  function checked() {
    if (!run?.workspace || current.current !== run || activeQueue(run) || runningPane(run.id) || !same())
      throw new Error("The run changed or is still active. Reopen its review.");
    return run;
  }

  async function review(action: ReviewAction, item?: number, approved?: number[], expected?: string) {
    if (!run?.workspace || current.current !== run || remote) throw new Error("Reopen the run before reviewing changes.");
    const space = run.workspace;
    const readOnly = action === "diff" || action === "status";
    if (!readOnly) {
      checked();
      if (!expected || expected !== space.revision || space.activeItem != null || run.checkpoint)
        throw new Error("Review the current changes first.");
      if (action === "merge" && !run.ended) throw new Error("Finish the list before merging.");
      if (action === "drop" && useAppStore.getState().devServers.some(s => !s.serverId &&
          sameProjectFolder(space.path,s.workingDir) && (s.status === "running" || s.status === "starting")))
        throw new Error("Stop the worktree preview server in Dev Servers before discarding this run.");
      const frame = await target.read();
      checked();
      if (folderInUse(space.path) || (action === "merge" && folderInUse(space.root)))
        throw new Error("Another list is using this folder. Wait for it to finish.");
      const livePane = Object.values(useAppStore.getState().terminals).some(pane =>
        !pane.serverId && (sameProjectFolder(space.path,pane.workingDir) ||
          (action === "merge" && sameProjectFolder(space.root,pane.workingDir))) && isTerminalActive(pane.id));
      if (editorWorking(terminalType, frame) || livePane || latest.current.busy())
        throw new Error("Wait for the current agent turn to finish.");
    }
    const result = await promptGit(space.root,run,action,item,approved,expected);
    if (action !== "diff" && !activeQueue(run) && current.current === run) {
      const changed = space.verificationChanged || ["revert","restore","discard"].includes(action) ||
        (action === "status" && result.revision !== space.revision);
      const next = { ...run, workspace: workspaceSnapshot(result,changed) };
      if (!commit(next,true)) throw new Error("Git completed the action. Refresh the run to update its saved state.");
      if (action === "drop" && result.dropped) closePromptRun(space.path,terminalType,backend);
    }
    return result;
  }

  async function verify() {
    const saved = checked();
    const ws = saved.workspace!;
    const actual = await promptGit(ws.root,saved,"status");
    checked();
    if (actual.dropped || actual.revision !== ws.revision || !sameProjectFolder(ws.path,actual.path))
      throw new Error("This workspace changed. Refresh the review first.");
    return saved;
  }

  async function open() {
    const saved = await verify();
    const pane = reopenPromptRun(launchArgs(target,saved,false));
    if (pane.terminalId !== terminalId && !queueOwners.has(pane.terminalId))
      sendRunToPane(pane.terminalId,saved,false);
  }

  async function preview() {
    if (!run?.workspace || run.workspace.dropped) throw new Error("This workspace is no longer available.");
    if (away) await open();
    await previewWorktree(run.workspace);
  }

  async function requestChanges(item: number, text: string) {
    const saved = await verify();
    const next = revisePrompt(saved,item,text,away ? undefined : sessionId);
    if (away) {
      const pane = reopenPromptRun(launchArgs(target,saved,false));
      if (queueOwners.has(pane.terminalId)) throw new Error("Wait for the other list to finish.");
      sendRunToPane(pane.terminalId,next,true);
    } else if (!arm(next)) throw new Error("Check the agent is ready and has Auto or Full access.");
  }

  return { probe, start, away, review, preview, requestChanges, open };
}
