// The Worker built on the TypeScript core (ENGINE = "ts": `wrangler deploy --env ts`). index-wasm.ts, the default, is the same Worker on the Rust core.
import { useCore } from "./engine-core.ts";
import { tsCore } from "./engine-ts.ts";

useCore(tsCore);

export * from "./worker.ts";
export { default } from "./worker.ts";
