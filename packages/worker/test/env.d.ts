import type { TestEnv } from "./fake-steps.ts";

declare global {
  namespace Cloudflare {
    interface Env extends TestEnv {
      ENGINE: Fetcher;
    }
  }
}
