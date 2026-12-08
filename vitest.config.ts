import { defineConfig } from "vitest/config";

// Two kinds of test: the Worker's run inside workerd (Miniflare, packages/worker/vitest.config.ts, and again on the
// wasm core: vitest.wasm.config.ts), everything else in Node.
export default defineConfig({
  test: {
    projects: [
      "packages/worker",
      // The same suite on the Rust core as wasm: build the module first (`pnpm wasm`).
      "packages/worker/vitest.wasm.config.ts",
      "packages/worker/vitest.connect-host.config.ts",
      {
        test: {
          name: "node",
          include: ["packages/*/test/**/*.test.ts", "bench/**/*.test.ts"],
          exclude: ["packages/worker/**", "**/node_modules/**"],
        },
      },
    ],
  },
});
