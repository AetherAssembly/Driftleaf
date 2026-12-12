// Dev/build config for the Tauri shell's renderer — the only frontend build this project
// has (Electron, and the separate Electron-only vite config it used, were removed once
// Tauri fully replaced it).
import { defineConfig } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Dev server only, and only when scripts/dev/web-harness.mjs started it: loads the script
// that stands in for the Tauri shell so the renderer can run in an ordinary browser. Never
// part of a build (`apply: "serve"`), and inert unless the variable is set.
function webHarness(): Plugin {
  const harnessUrl = process.env.DRIFTLEAF_WEB_HARNESS;
  return {
    name: "driftleaf-web-harness",
    apply: "serve",
    transformIndexHtml: () =>
      harnessUrl
        ? [{ tag: "script", attrs: { src: `${harnessUrl}/harness.js` }, injectTo: "head-prepend" }]
        : [],
  };
}

// KaTeX's stylesheet lists every font as WOFF2, WOFF, and TTF. All the web views Tauri uses
// (WebView2, WKWebView, WebKitGTK) read WOFF2, so the other two would only add weight.
function katexWoff2Only(): Plugin {
  return {
    name: "driftleaf-katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css$/.test(id)) return null;
      const trimmed = code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, "");
      if (/\.(?:woff|ttf)\)/.test(trimmed)) this.error("KaTeX's @font-face format changed; update this plugin");
      return { code: trimmed, map: null };
    },
  };
}

export default defineConfig({
  plugins: [react(), webHarness(), katexWoff2Only()],
  server: {
    port: 5183,
    strictPort: true,
  },
  build: {
    outDir: path.resolve(rootDir, "dist"),
    // The default 500 kB limit is about download time; these files load from the installed
    // app. The largest chunk is elkjs (Mermaid's optional ELK layout), one prebuilt file that
    // cannot be split and is only loaded by a diagram that asks for it. This sits just above it.
    chunkSizeWarningLimit: 1550,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // The last two are otherwise dozens of tiny files. Both stay lazily loaded, which is
          // why Vite's preload helper (used by the startup code) must not end up inside them.
          groups: [
            { name: "preload-helper", test: /vite[\\/]preload-helper/, priority: 1 },
            { name: "legacy-languages", test: /[\\/]@codemirror[\\/]legacy-modes[\\/]/ },
            { name: "mermaid-parser", test: /[\\/]@mermaid-js[\\/]parser[\\/]/ },
          ],
        },
      },
    },
  },
  resolve: {
    // Mermaid asks for an older KaTeX of its own; share the app's copy, which is also the one
    // the bundled stylesheet belongs to.
    dedupe: ["katex"],
    alias: {
      "@": path.resolve(rootDir, "src"),
    },
  },
});
