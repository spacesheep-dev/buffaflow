import type { TestEnv } from "./fake-steps.ts";

declare global {
  /** Vite's glob import, used to load testdata into the Worker's tests (Workers have no file system). */
  interface ImportMeta {
    glob<T = unknown>(pattern: string, options: { eager: true; import?: string; query?: string }): Record<string, T>;
  }

  namespace Cloudflare {
    interface Env extends TestEnv {
      ENGINE: Fetcher;
    }
  }
}
