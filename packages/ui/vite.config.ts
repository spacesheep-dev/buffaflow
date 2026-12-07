import { defineConfig } from "vite";

// The app is index.html mounting <graph-runs>; dist/graph-runs.js is the same element alone, for embedding.
export default defineConfig({
  base: "./",
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  server: { proxy: { "/v1": "http://localhost:8787" } },
  build: {
    outDir: "dist",
    rollupOptions: {
      input: { index: "index.html", "graph-runs": "src/element.tsx" },
      output: { entryFileNames: "[name].js", chunkFileNames: "[name].js", assetFileNames: "[name][extname]" },
    },
  },
});
