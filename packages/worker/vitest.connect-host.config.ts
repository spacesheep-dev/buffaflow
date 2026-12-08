import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The same Worker in workerd with HOST_PROTOCOL = "connect": the engine calls its host's HostService over Connect,
// through the HOST binding's fetch. Only the tests that are about that.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.connect-host.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", FakeSteps: "WorkerEntrypoint" },
    }),
  ],
  test: { name: "worker-connect-host", include: ["test/connect-host/**/*.test.ts"], testTimeout: 30_000 },
});
