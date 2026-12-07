import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Worker bench runs inside workerd (Miniflare), like the tests: `node bench/worker.ts` at the repo root.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", BenchSteps: "WorkerEntrypoint" },
    }),
  ],
  test: { name: "worker-bench", include: ["*.bench.ts"], testTimeout: 600_000 },
});
