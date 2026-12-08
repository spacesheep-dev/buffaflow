import { WorkerEntrypoint } from "cloudflare:workers";
import type { JournalEntry, Json, ListRunsQuery, RunId, RunIndexRow, RunView, Signal, StartRequest, StepId } from "@buffaflow/core";
import type { Env, Remote } from "./env.ts";
import type { IndexObject } from "./index-object.ts";
import { limitFor, parseLimits, type Grant, type LimiterObject } from "./limiter-object.ts";
import type { RunObject } from "./run-object.ts";
import { checkListQuery, signalRequest, startRequest, type Graph, type GraphProblem, type NodeTypeInfo } from "@buffaflow/core";
import { core } from "./engine-core.ts";
import { engineRoutes, fetchHandler, isConnectPath } from "@buffaflow/connect";
import { serveHttp, HttpError } from "./http.ts";
import { newRunId, RUN_ID } from "./ids.ts";

export { RunObject } from "./run-object.ts";
export { IndexObject } from "./index-object.ts";
export { LimiterObject } from "./limiter-object.ts";
export type { Env, Steps } from "./env.ts";

/**
 * The engine, for Spacesheep's service binding. fetch() serves EngineService (runs.proto) with Connect, and the runs
 * UI's /v1 JSON routes; Spacesheep checks access and proxies both. Every EngineApi call is also a Workers RPC method. watchRun gives a stream of JSON lines, one journal entry each;
 * a blank line is a keep-alive (run-object.ts, watch), to skip.
 */
export class Engine extends WorkerEntrypoint<Env> {
  override async fetch(req: Request): Promise<Response> {
    if (isConnectPath(new URL(req.url).pathname)) {
      const res = fetchHandler(engineRoutes({ ...this.calls(), watchRun: (run, afterSeq) => this.watchEntries(run, afterSeq) }, { pingMs: Number(this.env.WATCH_PING_MS ?? 15_000) || 15_000 }))(req);
      if (res) return res;
    }
    return serveHttp(req, this);
  }

  /** This entrypoint's calls as plain functions: an RPC target's methods are on its prototype, which a spread drops. */
  private calls() {
    return {
      start: (req: StartRequest) => this.start(req),
      signal: (run: RunId, signal: Signal) => this.signal(run, signal),
      cancel: (run: RunId, reason: string, actor?: Json) => this.cancel(run, reason, actor),
      wake: (run: RunId) => this.wake(run),
      listRuns: (q: ListRunsQuery) => this.listRuns(q),
      getRun: (run: RunId) => this.getRun(run),
      listRunEvents: (run: RunId, afterSeq?: number, limit?: number) => this.listRunEvents(run, afterSeq, limit),
      getPayload: (run: RunId, seq: number) => this.getPayload(run, seq),
      exportJournalPages: (run: RunId) => this.exportJournalPages(run),
      retryStep: (run: RunId, step: StepId, actor?: Json) => this.retryStep(run, step, actor),
      resetToNode: (run: RunId, node: string, actor?: Json) => this.resetToNode(run, node, actor),
    };
  }

  /** watchRun's lines as entries, for WatchRun. The run object's blank keep-alive lines are skipped. */
  private async *watchEntries(run: RunId, afterSeq?: number): AsyncGenerator<JournalEntry> {
    const reader = (await this.watchRun(run, afterSeq)).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) yield JSON.parse(line) as JournalEntry;
        }
      }
    } finally {
      // The reader left: the run object's writer is told, and frees the view.
      await reader.cancel().catch(() => {});
    }
  }

  /** The engine's own check of a graph against the host's node types, with the flow types added (and winning over a
   *  host type of the same name), so a host that saves workflows never copies core. Pure: no run, no storage. */
  checkGraph(graph: Graph, types: NodeTypeInfo[]): GraphProblem[] {
    return core().checkGraph(graph, types);
  }

  /** The engine's flow node types (if, for each, wait...), for a host's node catalog. */
  flowNodeTypes(): NodeTypeInfo[] {
    return core().flowNodeTypes();
  }

  async start(req: StartRequest): Promise<{ run: RunId; existing: boolean }> {
    // Checked here, not only in the HTTP routes: a start over RPC gets the same refusals.
    req = startRequest(req);
    let run = newRunId();
    if (req.startKey != null) {
      // The engine looks for the key's holder in its store, but each run's journal is in its own object: claim the
      // key here and start in the holder's object, where the engine finds the run (or takes the place of a start
      // that died before writing). The engine's own claim there returns the same run.
      run = await this.index(req.scope).claimStartKey(req.startKey, run);
    }
    const obj = this.runObject(run);
    const type = firstStepType(req.graph, parseLimits(this.env.LIMITS));
    if (type === undefined) return obj.start(run, req);
    // On Cloudflare a caller's first call to an object costs ~250 ms: the run object's own first ask of the limiter
    // paid it before step 1. Asked here instead, it overlaps making the run object, which getRun does (a read: it
    // makes no tables for an id that was never started). holdMs 0: the hold time needs the host's node types, which
    // only the run object loads, so the lease lasts the limiter's grace until the run object extends it.
    const limiter = this.env.LIMITER.getByName(req.scope) as unknown as Remote<LimiterObject>;
    const [got] = await Promise.all([
      limiter.acquire(type, Date.now(), undefined, 0, run).catch(() => undefined), // refused or failed: the run asks itself
      obj.getRun(run).catch(() => undefined),
    ]);
    const grant: Grant | undefined = got?.ok && got.lease ? { type, lease: got.lease, ...(got.keepUntil !== undefined ? { keepUntil: got.keepUntil } : {}), ...(got.contended ? { contended: true as const } : {}) } : undefined;
    try {
      return await obj.start(run, req, grant);
    } catch (err) {
      // Most likely never handed over; if it was, it's given back twice, which is harmless. Not told: it runs out in 30 s.
      if (grant) this.ctx.waitUntil(limiter.release(grant.lease).catch(() => {}));
      throw err;
    }
  }

  async signal(run: RunId, signal: Signal): Promise<void> {
    await this.runObject(run).signal(run, signalRequest(signal));
  }

  async cancel(run: RunId, reason: string, actor?: Json): Promise<void> {
    await this.runObject(run).cancel(run, reason, actor);
  }

  /** The timer fired, or someone wants the run looked at again: safe to call any time. */
  async wake(run: RunId): Promise<void> {
    await this.runObject(run).wake(run);
  }

  // ---------- read calls ----------

  async listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }> {
    if (!q?.scope) throw new HttpError(400, "invalid", "scope: is required (the index is kept per scope)");
    checkListQuery(q);
    return this.index(q.scope).listRuns(q);
  }

  async getRun(run: RunId): Promise<RunView | undefined> {
    if (!RUN_ID.test(run)) return undefined;
    return this.runObject(run).getRun(run);
  }

  async listRunEvents(run: RunId, afterSeq?: number, limit?: number): Promise<JournalEntry[]> {
    return this.runObject(run).listRunEvents(run, afterSeq, limit);
  }

  async getPayload(run: RunId, seq: number): Promise<Json> {
    return this.runObject(run).getPayload(run, seq);
  }

  async watchRun(run: RunId, afterSeq?: number): Promise<ReadableStream<Uint8Array>> {
    return this.runObject(run).watch(run, afterSeq ?? 0);
  }

  async exportJournal(run: RunId): Promise<string> {
    return this.runObject(run).exportJournal(run);
  }

  /**
   * The export a page at a time, for a run too big for one answer (32 MiB between Workers). In this Worker only:
   * an async iterable can't cross a service binding. Another Worker reads GET /v1/runs/:run/journal, which streams
   * these pages, or pages listRunEvents.
   */
  async *exportJournalPages(run: RunId): AsyncIterable<string> {
    for (let after = 0; ; ) {
      const page = await this.runObject(run).journalPage(run, after);
      if (page.text) yield page.text;
      if (page.end) return;
      after = page.last;
    }
  }

  // ---------- change calls ----------

  async retryStep(run: RunId, step: StepId, actor?: Json): Promise<void> {
    await this.runObject(run).retryStep(run, step, actor);
  }

  async resetToNode(run: RunId, node: string, actor?: Json): Promise<void> {
    await this.runObject(run).resetToNode(run, node, actor);
  }

  private index(scope: string) {
    return this.env.INDEX.getByName(scope) as unknown as Remote<IndexObject>;
  }

  private runObject(run: RunId) {
    if (typeof run !== "string" || !RUN_ID.test(run)) throw new HttpError(404, "not_found", `no run ${String(run)}`);
    return this.env.RUN.getByName(run) as unknown as Remote<RunObject>;
  }
}

/**
 * The node type of a run's first step, when the Engine can tell without the host's node types and it has a limit:
 * every node nothing wires into (the event, and value nodes) wires only into one node, which isn't a flow node. The
 * run object checks it against the node types and gives back a slot that doesn't fit.
 */
export function firstStepType(graph: StartRequest["graph"], limits: ReturnType<typeof parseLimits>): string | undefined {
  const into = new Set(graph.wires.map((w) => w.to.node));
  const entries = new Set(graph.nodes.filter((n) => !into.has(n.id)).map((n) => n.id));
  const next = new Set(graph.wires.filter((w) => entries.has(w.from.node)).map((w) => w.to.node));
  if (entries.size === 0 || next.size !== 1) return undefined;
  const [id] = next;
  const type = graph.nodes.find((n) => n.id === id)?.type;
  if (type === undefined || type.startsWith("flow.")) return undefined;
  return limitFor(limits, type) ? type : undefined;
}

/** No public route: the Worker is reached only through its service binding. */
export default {
  async fetch(): Promise<Response> {
    return new Response(JSON.stringify({ error: { code: "not_found", message: "use the Engine service binding" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  },
} satisfies ExportedHandler<Env>;
