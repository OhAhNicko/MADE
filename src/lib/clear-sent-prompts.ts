import { useAppStore } from "../store";
import { library, type SentPrompt, type SentQuery } from "./prompt-library";

// The old Up-arrow and global recall buffers contain strings, not IDs.
// Retain only the matching strings while scanning a requested cleanup.
function recallCleanup() {
  const snapshot = useAppStore.getState();
  const recent = new Set(snapshot.globalPromptHistory);
  const remove = new Set<string>();
  const panes = new Map<string, Set<string>>();
  return {
    empty: !recent.size && !Object.keys(snapshot.panePromptHistory).length,
    include(row: SentPrompt) {
      if (recent.has(row.text)) remove.add(row.text);
      if (!snapshot.panePromptHistory[row.terminalId]?.includes(row.text)) return;
      const texts = panes.get(row.terminalId) ?? new Set<string>();
      texts.add(row.text);
      panes.set(row.terminalId, texts);
    },
    apply() {
      if (!remove.size && !panes.size) return;
      useAppStore.setState(state => ({
        globalPromptHistory: state.globalPromptHistory.filter(text => !remove.has(text)),
        panePromptHistory: Object.fromEntries(Object.entries(state.panePromptHistory).map(([id, texts]) =>
          [id, panes.has(id) ? texts.filter(text => !panes.get(id)?.has(text)) : texts])),
      }));
    },
  };
}

async function eachMatch(filter: SentQuery, visit: (row: SentPrompt) => void) {
  let after: string | undefined;
  do {
    const page = await library.querySent({ ...filter, after, take: 256 });
    page.rows.forEach(visit);
    after = page.after;
  } while (after);
}

// Settings and the Sent toolbar share the same scoped, confirmed action.
export async function clearSentPrompts({scope, count, version}: {
  scope?: string; count: number; version?: number;
}) {
  const all = !scope || scope === "*";
  const recall = recallCleanup();
  if (!all && !recall.empty) await eachMatch({scope}, recall.include);
  await library.clearScope(scope, count, version);
  if (all) useAppStore.setState({globalPromptHistory: [], panePromptHistory: {}});
  else recall.apply();
}

// Freeze the matching IDs before confirmation, including rows the user
// hasn't scrolled to yet. Never delete new sends that arrive afterward.
export async function matchingCleanup(filter: SentQuery | SentPrompt) {
  const ids: string[] = [];
  const recall = recallCleanup();
  function include(row: SentPrompt) {
    ids.push(row.id);
    recall.include(row);
  }
  if ("id" in filter) include(filter);
  else await eachMatch(filter, include);
  return {
    count: ids.length,
    async clear() {
      await library.clearSent(ids);
      recall.apply();
    },
  };
}
