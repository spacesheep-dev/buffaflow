import { WorkerEntrypoint } from "cloudflare:workers";
import type { JournalEntry, Json, ListRunsQuery, RunId, RunIndexRow, RunView, Signal, StartRequest, StepId } from "@graph-engine/core";
import type { Env, Remote } from "./env.ts";
import type { IndexObject } from "./index-object.ts";
import type { RunObject } from "./run-object.ts";
import { signalRequest, startRequest } from "@graph-engine/core";
import { serveHttp, HttpError } from "./http.ts";
import { newRunId, RUN_ID } from "./ids.ts";

export { RunObject } from "./run-object.ts";
export { IndexObject } from "./index-object.ts";
export { LimiterObject } from "./limiter-object.ts";
export type { Env, Steps } from "./env.ts";

/**
 * The engine, for Spacesheep's service binding: every EngineApi call over RPC, and the runs UI's HTTP routes through
 * fetch() (Spacesheep checks access and proxies them). watchRun gives a stream of JSON lines, one journal entry each;
 * a blank line is a keep-alive (run-object.ts, watch), to skip.
 */
export class Engine extends WorkerEntrypoint<Env> {
  override async fetch(req: Request): Promise<Response> {
    return serveHttp(req, this);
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
    return this.runObject(run).start(run, req);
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

/** No public route: the Worker is reached only through its service binding. */
export default {
  async fetch(): Promise<Response> {
    return new Response(JSON.stringify({ error: { code: "not_found", message: "use the Engine service binding" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  },
} satisfies ExportedHandler<Env>;
