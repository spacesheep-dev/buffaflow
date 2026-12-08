import { defineConfig } from "vite";

// The app is index.html mounting <graph-engine-app> (runs.html: <graph-runs> alone). dist/graph-engine-app.js and
// dist/graph-runs.js are the elements alone, for embedding.
export default defineConfig({
  base: "./",
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  server: { proxy: { "/v1": "http://localhost:8787", "/graphengine.v1.LibraryService": "http://localhost:8787" } },
  build: {
    outDir: "dist",
    rollupOptions: {
      input: { index: "index.html", runs: "runs.html", "graph-runs": "src/element.tsx", "graph-engine-app": "src/app-element.tsx" },
      output: { entryFileNames: "[name].js", chunkFileNames: "[name].js", assetFileNames: "[name][extname]" },
    },
  },
});
