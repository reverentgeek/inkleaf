import { defaultClientConditions, defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  // CodeMirror breaks with an "Unrecognized extension value" error if two
  // copies of @codemirror/state (or /view) end up in the graph — its
  // instanceof checks fail across module instances. A dependency bump that
  // leaves direct and transitive deps on different patch versions is enough
  // to trigger it, so force a single instance of each.
  resolve: {
    // Vite resolves worker imports with the page's "browser" condition, which
    // can pick a file that needs `document` and stops the worker at startup
    // (decode-named-character-reference, used by micromark, has one). Accept
    // "worker" too: such packages list it before "browser". Vite has no
    // worker-only setting, so the page gets the same files, and the editor,
    // workers and backend all decode entities with the same table.
    conditions: ["worker", ...defaultClientConditions],
    dedupe: [
      "@codemirror/state",
      "@codemirror/view",
      "@codemirror/language",
      "@codemirror/autocomplete",
    ],
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
