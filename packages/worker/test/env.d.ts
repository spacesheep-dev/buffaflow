import type { TestEnv } from "./fake-steps.ts";
import type { Engine } from "../src/index.ts";

declare global {
  namespace Cloudflare {
    interface Env extends TestEnv {
      ENGINE: Service<Engine>;
    }
  }
}
