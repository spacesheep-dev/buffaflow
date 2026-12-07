import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Until packages/core exports createEngine, the tests run on a small stand-in (test/stand-in/core.ts) so the
// Worker's plumbing can be tested; once it does, they run on the real engine with no change here.
const coreIndex = fileURLToPath(new URL("../core/src/index.ts", import.meta.url));
const realEngine = /export\s+(\{[^}]*\bcreateEngine\b|function\s+createEngine|const\s+createEngine|\*\s+from\s+["']\.\/engine)/.test(
  readFileSync(coreIndex, "utf8"),
);

// Tests run inside workerd (Miniflare): the Worker under test is test/test-worker.ts, which is the real Worker plus a
// fake host (FakeSteps) bound to itself as HOST, and a Ledger object that records every step the host was asked to run.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", FakeSteps: "WorkerEntrypoint" },
    }),
  ],
  resolve: realEngine
    ? {}
    : { alias: { "@graph-engine/core": fileURLToPath(new URL("./test/stand-in/core.ts", import.meta.url)) } },
  test: { name: "worker", include: ["test/**/*.test.ts"], testTimeout: 30_000 },
});
