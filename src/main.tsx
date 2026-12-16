import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { restoreWork } from "./lib/work-startup";
import "./index.css";
import { migrateEzyDevToMade } from "./lib/migrate-ezydev-to-made";
import { pruneArchivedJiraPanes } from "./lib/jira-project";
import { prefetchHomeDir } from "./lib/jira-virtual-dir";
import { ensureFreshBrowserSession } from "./browser-view/bridge";
import { ensureFreshSession as ensureFreshNativeTermSession } from "./lib/native-term-bridge";
import { useAppStore } from "./store";
import AppErrorBoundary, {
  installGlobalErrorLogging,
} from "./components/AppErrorBoundary";

installGlobalErrorLogging();
migrateEzyDevToMade();
// Keyed Jira projects have a virtual workingDir; panes there spawn in the
// projects dir or home. Home must be known SYNCHRONOUSLY at spawn time, so
// warm the cache now.
prefetchHomeDir();

// Reap native child windows orphaned by a PREVIOUS page load (dev/HMR full
// reload or Ctrl+R while a pane or browser preview existed). The reap used to
// run only inside the NEXT surface create — so a reload after which no new
// surface was created left the orphan HWND painting over everything at stale
// bounds indefinitely (the "browser stuck on top" bug: DOM can never cover a
// child HWND, and with its page gone nothing would ever destroy it). Both
// reaps share the create path's window-memoised promise, so a later create
// still AWAITS this same reap — the boot call cannot race a create and the
// reap still cannot touch this page's own surfaces.
void ensureFreshBrowserSession();
void ensureFreshNativeTermSession();

// Expose the store on window for DevTools-driven feature-flag toggling
// (e.g. native terminal renderer) while no Settings UI exists yet.
(window as unknown as { useAppStore: typeof useAppStore }).useAppStore = useAppStore;

async function mount() {
  await restoreWork();
  // Prune after recovery and before any archived ticket can mount.
  pruneArchivedJiraPanes();
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      {/* Outside <App/> deliberately: a render error anywhere inside, including in
          the chrome itself, must still leave something on screen. Without this the
          whole window went blank while the native panes kept painting. */}
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </React.StrictMode>,
  );
}
void mount();
