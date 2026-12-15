import { projectKey } from "../src/lib/prompt-library.ts";
import { emptyHistory, mutateHistory } from "../src/lib/sent-history.ts";

// Node has no IndexedDB. Model its item/history separation and transactional
// writes while running the production retention and cleanup logic.
export function storage(initial = []) {
  let items = [];
  let sent = initial.slice().sort((a,b) => b.at - a.at);
  const counts = new Map();
  for (const {project} of sent) {
    const key = projectKey(project);
    if (!counts.has(key)) counts.set(key, {project, count:0});
    counts.get(key).count++;
  }
  let meta = {...emptyHistory(), projects:[...counts.values()]};
  return {
    get sent() { return sent; },
    get items() { return items; },
    load: async () => structuredClone({items, ...meta}),
    commit: async (_, next) => { items = structuredClone(next.items); },
    async updateHistory(action) {
      let next = sent.slice();
      const updated = await mutateHistory(structuredClone(meta), action, {
        get: async id => next.find(row => row.id === id),
        async add(row) {
          next.unshift(structuredClone(row));
          next.sort((a,b) => b.at - a.at);
        },
        async remove(id) { next = next.filter(row => row.id !== id); },
        async oldest(scope, count) {
          return next.filter(row => projectKey(row.project) === scope)
            .reverse().slice(0, count).map(row => row.id);
        },
        async clear() { next = []; },
      });
      meta = updated;
      sent = next;
      return structuredClone(meta);
    },
    async querySent({scope, take = 60, after} = {}) {
      const all = !scope || scope === "*" ? sent : sent.filter(row => projectKey(row.project) === scope);
      const start = after ? all.findIndex(row => row.id === after) + 1 : 0;
      const rows = all.slice(start, start + take);
      return { rows: structuredClone(rows), after: start + take < all.length ? rows.at(-1).id : undefined };
    },
  };
}
