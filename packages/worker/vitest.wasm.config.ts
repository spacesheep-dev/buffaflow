import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Worker suite again, on the Rust core as wasm (ENGINE = "wasm"): test/test-worker-wasm.ts. Needs the module built
// first: `cargo build --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm` in crates/.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.wasm.toml" },
      additionalExports: { Engine: "WorkerEntrypoint", FakeSteps: "WorkerEntrypoint" },
    }),
  ],
  test: { name: "worker-wasm", include: ["test/**/*.test.ts"], exclude: ["test/connect-host/**", "**/node_modules/**"], testTimeout: 30_000 },
});
