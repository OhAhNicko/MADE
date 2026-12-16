import type { Tab, PaneLayout, PaneLeaf, TerminalType } from "../types";
import { restoreLayout, isSystemTab } from "./restore-sessions.ts";
import { validSessionId } from "./session-ownership.ts";
import { validQueueCheckpoint, checkpoints, saveQueue } from "./queue-checkpoints.ts";
import type { PromptQueue } from "./prompt-queue";

export type SavedOwner = { id: string; session: string } & (
  { token: string; queue?: undefined } | { queue: { scope: string; run: PromptQueue }; token?: undefined }
);
export interface PausedWorkspace {
  key: string;
  active: string;
  tabs: Tab[];
  owners: SavedOwner[];
}

type Env = Parameters<typeof restoreLayout>[2];
type LiveTerminals = Record<string,{type:TerminalType}>;

// Only paused terminal leaves may escape the user's normal restore policy.
// Never serialize commands, credentials, editor tabs, browser URLs or shells.
function pausedLayout(node: PaneLayout | null, wanted: Map<string,SavedOwner>, live?: LiveTerminals): PaneLayout | null {
  if (!node) return null;
  if (node.type === "split") {
    const a = pausedLayout(node.children[0], wanted, live);
    const b = pausedLayout(node.children[1], wanted, live);
    if (!a || !b) return a ?? b;
    return { type:"split", id:node.id, direction:node.direction, sizes:node.sizes, children:[a,b] };
  }
  if (node.type !== "terminal") return null;
  const item = wanted.get(node.terminalId);
  if (!item) return null;
  const cli = live ? live[node.terminalId]?.type : node.terminalType;
  if (!cli || !["claude","codex","agy"].includes(cli) || node.sessionPending ||
      !validSessionId(node.sessionResumeId) || !item.session || item.session !== node.sessionBinding)
    throw new Error("The paused pane no longer owns its conversation.");
  if (item.queue) {
    const {scope,run} = item.queue;
    if (!validQueueCheckpoint({run,pane:item.id}) || run.pausedSession !== item.session ||
        run.sessionId !== node.sessionResumeId || !run.paused || run.sent || run.ended || typeof scope !== "string")
      throw new Error("The paused prompt list changed.");
  } else if (!/^MP-[a-f0-9]{16}$/.test(item.token)) throw new Error("Missing pause receipt.");
  wanted.delete(node.terminalId);
  return {type:"terminal",id:node.id,terminalId:node.terminalId,terminalType:cli,cwd:node.cwd,
    renderer:node.renderer,sessionBinding:item.session,sessionResumeId:node.sessionResumeId};
}

function leaves(node: PaneLayout | null): PaneLeaf[] {
  if (node?.type === "split") return [...leaves(node.children[0]),...leaves(node.children[1])];
  return node?.type === "terminal" ? [node] : [];
}

export function pausedTabs(tabs: readonly Tab[], owners: readonly SavedOwner[], env: Env, live?: LiveTerminals) {
  const wanted = new Map(owners.map(item => [item.id,item]));
  const taken = new Set<string>();
  const result: Tab[] = [];
  if (!wanted.size || wanted.size !== owners.length) throw new Error("Missing or duplicate pane.");
  for (const t of tabs) {
    if (t.serverId || t.backend === "ssh" || isSystemTab(t)) continue;
    const layout = pausedLayout(t.layout,wanted,live);
    if (!layout) continue;
    const tab: Tab = { id:t.id, name:t.name, customName:t.customName, workingDir:t.workingDir, backend:t.backend ?? env.terminalBackend,
      isJiraProject:t.isJiraProject, selectedJiraTicket:t.selectedJiraTicket, jiraSiteId:t.jiraSiteId,
      jiraProjectKey:t.jiraProjectKey, layout };
    restoreLayout(layout,tab,env,taken);
    for (const leaf of leaves(layout)) {
      if (!leaf.sessionBinding) throw new Error("The project, provider or host changed.");
      const owner = owners.find(o => o.id === leaf.terminalId)!;
      if (owner.queue && owner.queue.scope !== JSON.stringify([leaf.cwd ?? tab.workingDir,tab.backend,null,leaf.terminalType]))
        throw new Error("The saved queue belongs to another workspace.");
    }
    result.push(tab);
  }
  if (wanted.size || taken.size !== owners.length) throw new Error("A paused pane could not be saved.");
  return result;
}

// Never overwrite an unrelated or newer tab. A missing terminal type in an
// otherwise matching stored leaf can be repaired from the verified snapshot.
export function mergePausedTabs(current: Tab[], saved: Tab[]) {
  const result = current.slice();
  const added = new Set<string>();
  for (const tab of saved) {
    const index = result.findIndex(t => t.id === tab.id);
    const target = result[index];
    const records = leaves(tab.layout);
    const used = result.flatMap(t => t === target ? [] : leaves(t.layout));
    if (records.some(r => used.some(u => r.sessionBinding === u.sessionBinding || r.terminalId === u.terminalId)))
      throw new Error("The conversation is already open in another pane.");
    if (!target) { result.push(tab); added.add(tab.id); continue; }
    if (target.serverId || target.workingDir !== tab.workingDir || target.backend && target.backend !== tab.backend)
      throw new Error("The saved tab has a different launch target.");
    const remaining = new Map(records.map(row=>[row.terminalId,row]));
    function merge(node: PaneLayout): PaneLayout {
      if (node.type === "split") return {...node,children:[merge(node.children[0]),merge(node.children[1])]};
      if (node.type !== "terminal") return node;
      const record = remaining.get(node.terminalId);
      if (!record) return node;
      if (node.sessionPending || node.sessionResumeId && node.sessionResumeId !== record.sessionResumeId ||
          node.sessionBinding && node.sessionBinding !== record.sessionBinding ||
          node.terminalType && node.terminalType !== record.terminalType || node.cwd !== record.cwd)
        throw new Error("This terminal was replaced.");
      remaining.delete(node.terminalId);
      return record;
    }
    const layout = target.layout && merge(target.layout);
    if (remaining.size) throw new Error("The original pane is missing from the saved layout.");
    result[index] = {...target,layout,isHibernated:false,hibernatedAt:undefined};
  }
  return {tabs:result,added};
}

export const recoveredTabs = new Set<string>();
export const recoveredQueues = new Map<string,string>();

export function restoreSavedQueues(owners: SavedOwner[], storage: Storage = localStorage) {
  for (const {id,session,queue} of owners) {
    if (!queue) continue;
    const {scope,run} = queue;
    const old = checkpoints(scope,storage).find(c => c.run.id === run.id);
    if (old && (old.runningIn || old.run.ended || old.run.attempt > run.attempt ||
        (old.run.attempt === run.attempt && old.run.pausedSession && JSON.stringify(old.run) !== JSON.stringify(run)) ||
        old.run.started !== run.started || JSON.stringify(old.run.prompts) !== JSON.stringify(run.prompts) ||
        old.run.sessionId !== run.sessionId || old.run.results.length > run.results.length ||
        (old.run.notes?.length ?? 0) > (run.notes?.length ?? 0))) throw new Error("A newer prompt list exists.");
    if (!old || JSON.stringify(old.run) !== JSON.stringify(run)) saveQueue(scope,id,run,storage);
    recoveredQueues.set(session,run.id);
  }
}

export function mergedRecovery(saved: PausedWorkspace, current: Tab[], env: Env, storage: Storage = localStorage) {
  const verified = pausedTabs(saved.tabs,saved.owners,env);
  const {tabs,added} = mergePausedTabs(current,verified);
  restoreSavedQueues(saved.owners,storage);
  for (const id of added) recoveredTabs.add(id);
  const activeTabId = tabs.some(t => t.id === saved.active) ? saved.active : verified[0].id;
  return {tabs,activeTabId};
}
