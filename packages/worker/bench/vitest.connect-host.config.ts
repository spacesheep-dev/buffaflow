import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Worker bench with its host over Connect (HOST_PROTOCOL = "connect"): `node bench/worker.ts --host connect`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.connect-host.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", BenchSteps: "WorkerEntrypoint" },
    }),
  ],
  test: { name: "worker-bench-connect-host", include: ["*.bench.ts"], testTimeout: 600_000 },
});
