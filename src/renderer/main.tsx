import React from "react";
import ReactDOM from "react-dom/client";
import "@aetherAssembly/ui/styles.css";
import "katex/dist/katex.min.css";
import "./app.css";
import App from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { installAndroidBridge } from "./lib/android";

installAndroidBridge();

// Electron's preload sets window.driftleaf via contextBridge before any renderer script
// runs, so it's already present here under Electron. Under Tauri nothing has set it yet —
// install the Tauri adapter (src/tauri-bridge) in that case so this file is the only place
// that needs to know which shell it's running under; every component downstream just uses
// window.driftleaf, unchanged. See docs/ELECTRON_MIGRATION_REVIEW.md, Phase 2.
async function ensureDriftleafApi(): Promise<void> {
  if (window.driftleaf) return;
  if (!("__TAURI_INTERNALS__" in window)) return;
  const { tauriDriftleafApi } = await import("../tauri-bridge");
  window.driftleaf = tauriDriftleafApi;
}

function renderApp(): void {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

// The page can load again while the shell keeps running: a reload, or on Android a WebView
// that recovers from a crash or a screen that is recreated. The shell may then still hold
// the branch that was open, which this fresh page knows nothing about, and unlocking would
// fail with "Lock the current branch before opening another one". A page that has just
// loaded has no unlocked branch of its own and no unsaved drafts, so close whatever the
// shell kept before showing the unlock screen. When nothing is open this does nothing.
async function closeLeftoverBranch(): Promise<void> {
  try {
    await window.driftleaf?.vault.lock();
  } catch (error) {
    console.error("Could not close a branch left open by an earlier page:", error);
  }
}

// Render even if bridge setup fails — a visibly broken app (with an error in the console) is
// far easier to diagnose than a silently blank page from an unhandled rejection here.
ensureDriftleafApi()
  .catch((error: unknown) => {
    console.error("Failed to install the Tauri driftleaf bridge:", error);
  })
  .then(closeLeftoverBranch)
  .finally(renderApp);
