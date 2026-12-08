// EngineService (runs.proto) over an engine: the same calls the /v1 JSON routes make, as Connect.
import { create } from "@bufbuild/protobuf";
import type { ConnectRouter, HandlerContext } from "@connectrpc/connect";
import {
  BODY_MAX, cancelBody, journalEntryToProto, listRunsFromProto, resetBody, retryBody, runIndexRowToProto, runViewToProto, signalFromProto, signalRequest,
  startFromProto, startRequest, traceContext, valueFromProto, valueToProto, EngineError,
  type EngineApi, type JournalEntry,
} from "@graph-engine/core";
import {
  CancelRunResponseSchema, EngineService, ExportJournalResponseSchema, GetPayloadResponseSchema, GetRunResponseSchema, ListRunEventsResponseSchema,
  ListRunsResponseSchema, ResetToNodeResponseSchema, RetryStepResponseSchema, SendSignalResponseSchema, StartRunResponseSchema, WakeRunResponseSchema,
  WatchRunResponseSchema, type ExportJournalResponse, type WatchRunResponse,
} from "@graph-engine/proto";
import { connectError } from "./errors.ts";

/** What the routes call: an engine (core's, or the Worker's entrypoint with its watch stream turned into entries). */
export type EngineCalls = Omit<EngineApi, "exportJournal">;

export interface EngineRoutesOptions {
  /** A quiet WatchRun sends a message with no entry this often. Default 15 s. */
  pingMs?: number;
  /** The scope of a run started without one (the dev server's "local"). Unset: a start without a scope is refused. */
  defaultScope?: string;
}

/** Most bytes a message may be, by kind: the /v1 routes' limits. Past it the call is refused, resource_exhausted. */
const READ = { start: { readMaxBytes: BODY_MAX.start }, signal: { readMaxBytes: BODY_MAX.signal }, change: { readMaxBytes: BODY_MAX.change } };

/** EngineService's routes for a ConnectRouter: `engineRoutes(engine)(router)`, or as `routes` to an adapter. */
export function engineRoutes(api: EngineCalls, options: EngineRoutesOptions = {}): (router: ConnectRouter) => void {
  const pingMs = options.pingMs ?? 15_000;
  const m = EngineService.method;
  /** Runs fn; whatever it throws leaves as a Connect error with our code's Connect code. */
  const call = <I, O>(fn: (req: I, ctx: HandlerContext) => Promise<O>) => async (req: I, ctx: HandlerContext): Promise<O> => {
    try {
      return await fn(req, ctx);
    } catch (err) {
      throw connectError(err);
    }
  };
  const actorOf = (v: { actor?: Parameters<typeof valueFromProto>[0] | undefined }) => (v.actor ? { actor: valueFromProto(v.actor) } : {});

  return (router) => {
    router.rpc(m.startRun, call(async (req, ctx) => {
      if (!req.graph) throw new EngineError("invalid", "graph: is required");
      const body = startFromProto(req);
      const start = startRequest(body.scope ? body : { ...body, scope: undefined }, options.defaultScope);
      // The caller's W3C trace context, from the message or the traceparent header (a malformed header is ignored).
      if (!start.trace) {
        const trace = traceContext(ctx.requestHeader.get("traceparent"), ctx.requestHeader.get("tracestate") ?? undefined);
        if (trace) start.trace = trace;
      }
      return create(StartRunResponseSchema, await api.start(start));
    }), READ.start);

    router.rpc(m.sendSignal, call(async (req) => {
      await api.signal(req.run, signalRequest(signalFromProto(req.signal)));
      return create(SendSignalResponseSchema);
    }), READ.signal);

    router.rpc(m.cancelRun, call(async (req) => {
      const body = cancelBody({ ...(req.reason ? { reason: req.reason } : {}), ...actorOf(req) });
      await api.cancel(req.run, body.reason ?? "", body.actor);
      return create(CancelRunResponseSchema);
    }), READ.change);

    router.rpc(m.wakeRun, call(async (req) => {
      await api.wake(req.run);
      return create(WakeRunResponseSchema);
    }), READ.change);

    router.rpc(m.retryStep, call(async (req) => {
      const body = retryBody({ step: req.step, ...actorOf(req) });
      await api.retryStep(req.run, body.step, body.actor);
      return create(RetryStepResponseSchema);
    }), READ.change);

    router.rpc(m.resetToNode, call(async (req) => {
      const body = resetBody({ node: req.node, ...actorOf(req) });
      await api.resetToNode(req.run, body.node, body.actor);
      return create(ResetToNodeResponseSchema);
    }), READ.change);

    router.rpc(m.listRuns, call(async (req) => {
      const page = await api.listRuns(listRunsFromProto(req));
      return create(ListRunsResponseSchema, { runs: page.runs.map(runIndexRowToProto), cursor: page.cursor ?? "" });
    }), READ.change);

    router.rpc(m.getRun, call(async (req) => {
      const view = await api.getRun(req.run);
      if (!view) throw new EngineError("not_found", `no run ${req.run}`);
      return create(GetRunResponseSchema, { run: runViewToProto(view) });
    }), READ.change);

    router.rpc(m.listRunEvents, call(async (req) => {
      const events = await api.listRunEvents(req.run, req.afterSeq || undefined, req.limit || undefined);
      return create(ListRunEventsResponseSchema, { events: events.map(journalEntryToProto) });
    }), READ.change);

    router.rpc(m.getPayload, call(async (req) => {
      if (!req.seq) throw new EngineError("invalid", "seq: is required");
      return create(GetPayloadResponseSchema, { payload: valueToProto(await api.getPayload(req.run, req.seq)) });
    }), READ.change);

    router.rpc(m.watchRun, async function* (req, ctx): AsyncGenerator<WatchRunResponse> {
      const entries = api.watchRun(req.run, req.afterSeq || undefined)[Symbol.asyncIterator]();
      const gone = new Promise<"gone">((go) => ctx.signal.addEventListener("abort", () => go("gone"), { once: true }));
      let next: Promise<IteratorResult<JournalEntry>> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      try {
        while (!ctx.signal.aborted) {
          next ??= entries.next();
          const quiet = new Promise<"quiet">((go) => void (timer = setTimeout(() => go("quiet"), pingMs)));
          const got = await Promise.race([next, quiet, gone]);
          stop();
          if (got === "gone") return;
          if (got === "quiet") {
            yield create(WatchRunResponseSchema);
            continue;
          }
          next = undefined;
          if (got.done) return;
          yield create(WatchRunResponseSchema, { entry: journalEntryToProto(got.value) });
        }
      } catch (err) {
        throw connectError(err);
      } finally {
        stop();
        // The reader left, or the run ended: leave the engine's watch. Not awaited: a next() still waiting for an
        // entry would hold it.
        next?.catch(() => {});
        void Promise.resolve(entries.return?.()).catch(() => {});
      }
    }, READ.change);

    router.rpc(m.exportJournal, async function* (req): AsyncGenerator<ExportJournalResponse> {
      try {
        for await (const page of api.exportJournalPages(req.run)) {
          if (page) yield create(ExportJournalResponseSchema, { lines: page.endsWith("\n") ? page : page + "\n" });
        }
      } catch (err) {
        throw connectError(err);
      }
    }, READ.change);
  };
}
