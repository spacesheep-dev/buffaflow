import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (Miniflare): the Worker under test is test/test-worker.ts, which is the real Worker plus a
// fake host (FakeSteps) bound to itself as HOST, and a Ledger object that records every step the host was asked to run.
// The Worker imports the Rust core as wasm: build it first (`pnpm wasm` at the top; `pnpm test` does).
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", FakeSteps: "WorkerEntrypoint" },
    }),
  ],
  // test/connect-host runs in its own project (vitest.connect-host.config.ts), on a Worker set to reach its host over Connect.
  test: { name: "worker", include: ["test/**/*.test.ts"], exclude: ["test/connect-host/**", "**/node_modules/**"], testTimeout: 30_000 },
});
