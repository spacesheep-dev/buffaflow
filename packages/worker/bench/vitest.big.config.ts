import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The big-run bench (minutes): `npx vitest run -c vitest.big.config.ts --silent=false` in this folder.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", BenchSteps: "WorkerEntrypoint" },
    }),
  ],
  test: { name: "worker-big", include: ["big.long.ts"], testTimeout: 1_800_000 },
});
