import { useEffect, useState } from "react";
import { library, type SentPage, type SentQuery } from "../lib/prompt-library";

const pageSize = 60;

// Keep only one page of prompt bodies in React. The cursor stack holds
// time/sequence pairs, so returning to an earlier page needs no offset scan.
export function useSentPrompts(filter: SentQuery | undefined, revision: number) {
  const [navigation, setNavigation] = useState<{ key: string; cursors: string[] }>({ key: "", cursors: [] });
  const [result, setResult] = useState<{ key: string; page?: SentPage; error?: string }>();
  const key = JSON.stringify([filter, revision]);
  const cursors = navigation.key === key ? navigation.cursors : [];
  const after = cursors[cursors.length - 1];
  const request = key + ":" + (after ?? "");
  const visible = result?.key === request ? result : undefined;
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!filter) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const page = await library.querySent({ ...filter, after, signal, take: pageSize });
        if (!signal.aborted) setResult({ key: request, page });
      } catch (e) {
        if (!signal.aborted) setResult({ key: request, error: e instanceof Error ? e.message : "Could not read sent prompts." });
      }
    }, filter.query && !after ? 130 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [filter, after, request, retry]);

  const next = visible?.page?.after;
  return {
    loading: !!filter && !visible,
    rows: visible?.page?.rows ?? [],
    error: visible?.error,
    retry: () => { setResult(undefined); setRetry(value => value + 1); },
    offset: cursors.length * pageSize,
    hasNext: !!next,
    next: () => { if (next) setNavigation({ key, cursors: [...cursors, next] }); },
    previous: () => setNavigation({ key, cursors: cursors.slice(0, -1) }),
  };
}
