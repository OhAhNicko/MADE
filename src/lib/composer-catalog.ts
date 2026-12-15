import type { CliTarget } from "./cli-availability";
import { agyModels, type AgyEntry } from "./agy-models.ts";
import { validSlug, type ComposerModel } from "./composer-models.ts";

type Provider = "agy" | "codex";
export type ModelList = { models: ComposerModel[]; cached: boolean };
type Snapshot = ModelList & { loading: boolean; revision: number };
type CatalogLoader = () => Promise<ModelList | AgyEntry[]>;
export const CATALOG_PREFIX = "made.model-catalog.v1:";
const DAY = 24 * 60 * 60 * 1000;

export function catalogKey(cli: Provider, target: CliTarget) {
  // SSH connection parameters must never be written to local storage.
  if (target.backend === "ssh" || (target.backend === "wsl" && !target.distro)) return;
  return CATALOG_PREFIX + JSON.stringify([cli, target.backend, target.distro]);
}

// Rebuild variants from validated CLI labels on every cold start. Neither
// raw provider output nor user choices or launch arguments belong here.
function metadata(cli: Provider, entries: unknown): ComposerModel[] {
  if (!Array.isArray(entries)) return [];
  const rows: ComposerModel[] = [];
  for (const entry of entries) {
    if (!validSlug(entry?.id) || typeof entry.name !== "string" || !entry.name.trim() ||
        entry.name.length > 200 || /[\x00-\x1f\x7f]/.test(entry.name)) continue;
    const efforts = cli === "codex" && Array.isArray(entry.efforts) ? entry.efforts.filter(validSlug) : [];
    rows.push({ id: entry.id, name: entry.name, efforts,
      defaultEffort: efforts.includes(entry.defaultEffort) ? entry.defaultEffort : undefined,
      fast: cli === "codex" && entry.fast === true });
  }
  return rows;
}

function restore(key: string | undefined, cli: Provider) {
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 256 * 1024) return [];
    const saved = JSON.parse(raw);
    const age = Date.now() - saved.at;
    if (!Number.isFinite(age) || age < 0 || age > DAY) return [];
    const entries = metadata(cli, saved.entries);
    return cli === "agy" ? agyModels(entries) : entries;
  } catch { return []; }
}

/** Each entry is shared by panes on one target. A disk snapshot makes the
 * first render useful, but never counts as a live refresh for this run. */
export function createCatalog(cli: Provider, target: CliTarget) {
  const key = catalogKey(cli, target);
  const models = restore(key, cli);
  let snapshot: Snapshot = { models, cached: !!models.length, loading: false, revision: 0 };
  let freshUntil = 0;
  const listeners = new Set<() => void>();
  function publish(next: Snapshot) {
    snapshot = next;
    listeners.forEach(listener => listener());
  }
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    invalidate() {
      freshUntil = 0;
      try { if (key) localStorage.removeItem(key); } catch { /* Storage is optional. */ }
      publish({ models: [], cached: false, loading: false, revision: snapshot.revision + 1 });
    },
    async refresh(load: CatalogLoader, force = false) {
      if (snapshot.loading || (!force && Date.now() < freshUntil)) return;
      const { revision } = snapshot;
      publish({ ...snapshot, loading: true });
      try {
        const result = await load();
        if (revision !== snapshot.revision) return;
        const fallback = !Array.isArray(result) && result.cached;
        const entries = metadata(cli, Array.isArray(result) ? result : result.models);
        const next = cli === "agy" ? agyModels(entries) : entries;
        if (fallback) {
          // A different Codex installation can leave a partial fallback.
          // It must not replace a good live snapshot or extend its lifetime.
          freshUntil = 0;
          const previous = snapshot.models.length ? snapshot.models : next;
          publish({ models: previous, cached: !!previous.length, loading: false, revision });
          return;
        }
        // A successful response is authoritative, even if an account lost access.
        const now = Date.now();
        freshUntil = next.length ? now + 60_000 : 0;
        if (key) {
          try {
            const saved = JSON.stringify({ at: now, entries });
            if (next.length && saved.length <= 256 * 1024) localStorage.setItem(key, saved);
            else localStorage.removeItem(key);
          } catch { /* The in-memory list still works if storage is full. */ }
        }
        publish({ models: next, cached: false, loading: false, revision });
      } catch {
        if (revision !== snapshot.revision) return;
        freshUntil = 0;
        publish({ ...snapshot, loading: false, cached: !!snapshot.models.length });
      }
    },
  };
}

const catalogs = new Map<string, ReturnType<typeof createCatalog>>();

export function modelCatalog(cli: Provider, target: CliTarget) {
  const id = JSON.stringify([cli, target]);
  let catalog = catalogs.get(id);
  if (!catalog) {
    catalog = createCatalog(cli, target);
    catalogs.set(id, catalog);
  }
  return catalog;
}
