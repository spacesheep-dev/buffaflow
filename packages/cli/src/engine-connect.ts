// EngineService over Connect on the dev server: the same engine and the same guards as the /v1 JSON routes.
import { TooManyWatchersError, WATCHERS_PER_RUN_MAX, EngineError, watchAfter, type EngineApi, type JournalEntry } from "@graph-engine/core";
import { engineRoutes, type EngineCalls } from "@graph-engine/connect";
import type { ConnectRouter } from "@connectrpc/connect";
import type { ServeOptions } from "./server.ts";

/** The engine's calls with what the JSON routes do around them: a read of a run that isn't there is not_found, a change tells the host first. */
export function devEngineRoutes(opts: ServeOptions, watching: Map<string, number>): (router: ConnectRouter) => void {
  const engine: EngineApi = opts.engine;
  const mustExist = async (run: string): Promise<void> => {
    if (!(await engine.getRun(run))) throw new EngineError("not_found", `no run ${run}`);
  };
  const changing = async (run: string): Promise<void> => {
    await mustExist(run);
    await opts.beforeChange?.(run);
  };
  const calls: EngineCalls = {
    start(req) {
      opts.beforeStart?.(req.graph, req.workflow);
      return engine.start(req);
    },
    signal: async (run, signal) => (await changing(run), engine.signal(run, signal)),
    cancel: async (run, reason, actor) => (await changing(run), engine.cancel(run, reason || "cancelled", actor)),
    wake: async (run) => (await changing(run), engine.wake(run)),
    retryStep: async (run, step, actor) => (await changing(run), engine.retryStep(run, step, actor)),
    resetToNode: async (run, node, actor) => (await changing(run), engine.resetToNode(run, node, actor)),
    listRuns: (q) => engine.listRuns(q),
    getRun: (run) => engine.getRun(run),
    listRunEvents: async (run, afterSeq, limit) => (await mustExist(run), engine.listRunEvents(run, afterSeq, limit)),
    getPayload: async (run, seq) => (await mustExist(run), engine.getPayload(run, seq)),
    // Not a generator around the engine's watch: a reader that leaves a quiet run must reach it, or its place here
    // and among the run's watchers is held for good (watchAfter).
    watchRun: (run, afterSeq) =>
      watchAfter<JournalEntry>(
        async () => {
          await mustExist(run);
          // Counted with the JSON route's live views: one limit a run, whichever way they came.
          const open = watching.get(run) ?? 0;
          if (open >= WATCHERS_PER_RUN_MAX) throw new TooManyWatchersError(run);
          watching.set(run, open + 1);
          return () => {
            const left = (watching.get(run) ?? 1) - 1;
            if (left > 0) watching.set(run, left);
            else watching.delete(run);
          };
        },
        () => engine.watchRun(run, afterSeq),
      ),
    async *exportJournalPages(run): AsyncGenerator<string> {
      await mustExist(run);
      yield* engine.exportJournalPages(run);
    },
  };
  return engineRoutes(calls, { defaultScope: opts.scope ?? "local" });
}
