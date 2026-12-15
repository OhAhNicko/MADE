import { useEffect, useSyncExternalStore } from "react";
import { library, type LibraryState } from "../lib/prompt-library";
import { useAppStore } from "../store";

export function usePromptLibrary(): LibraryState {
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  useEffect(() => {
    void library.init(useAppStore.getState().globalPromptHistory)
      .catch(() => { /* The snapshot carries the storage error. */ });
  }, []);
  return state;
}
