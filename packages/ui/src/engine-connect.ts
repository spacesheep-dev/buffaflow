// The engine's calls over Connect: EngineService in proto/buffaflow/v1/runs.proto, served by the dev server and the
// Worker. The protos are the wire; the screens get the contract's types, converted here once with core's mappers.
import { createClient } from "@connectrpc/connect";
import {
  journalEntryFromProto, listRunsToProto, runIndexRowFromProto, runViewFromProto, signalToProto, startToProto, valueFromProto,
  type Graph, type JournalEntry, type Json, type ListRunsQuery, type RunIndexRow, type RunView, type Signal,
} from "@buffaflow/core";
import { EngineService } from "@buffaflow/proto";
import { callAs, transportTo } from "./connect-base.ts";

export interface StartRun {
  scope?: string;
  workflow?: string;
  graph: Graph;
  input?: Json;
  startKey?: string;
}

export interface EngineCalls {
  // The reads take a signal: the screen that asked cancels them when it's left, so they don't hold up the next one.
  listRuns(q: ListRunsQuery, signal?: AbortSignal): Promise<{ runs: RunIndexRow[]; cursor?: string }>;
  getRun(run: string, signal?: AbortSignal): Promise<RunView>;
  /** One page in seq order after `after`; an empty page is the end. */
  listRunEvents(run: string, after: number, limit: number, signal?: AbortSignal): Promise<JournalEntry[]>;
  getPayload(run: string, seq: number, signal?: AbortSignal): Promise<Json>;
  startRun(req: StartRun): Promise<{ run: string; existing: boolean }>;
  retryStep(run: string, step: string): Promise<void>;
  resetToNode(run: string, node: string): Promise<void>;
  cancelRun(run: string, reason: string): Promise<void>;
  sendSignal(run: string, signal: Signal): Promise<void>;
  /**
   * Follow a run's journal from `after`. Reconnects from the last seq seen when the stream drops.
   * `onState` says whether it's connected. Returns a stop function.
   */
  watchRun(run: string, after: number, onEntry: (e: JournalEntry) => void, onState: (live: boolean) => void): () => void;
}

export function engineOverConnect(base: string): EngineCalls {
  const engine = createClient(EngineService, transportTo(base));
  const call = <T>(name: string, fn: () => Promise<T>): Promise<T> => callAs(`${EngineService.typeName}/${name}`, fn);

  return {
    listRuns: (q, signal) =>
      call("ListRuns", async () => {
        const r = await engine.listRuns(listRunsToProto(q), { signal });
        return { runs: r.runs.map(runIndexRowFromProto), ...(r.cursor ? { cursor: r.cursor } : {}) };
      }),
    getRun: (run, signal) => call("GetRun", async () => runViewFromProto((await engine.getRun({ run }, { signal })).run!)),
    listRunEvents: (run, after, limit, signal) =>
      call("ListRunEvents", async () => (await engine.listRunEvents({ run, afterSeq: after, limit }, { signal })).events.map(journalEntryFromProto)),
    getPayload: (run, seq, signal) =>
      call("GetPayload", async () => {
        const r = await engine.getPayload({ run, seq }, { signal });
        return r.payload ? valueFromProto(r.payload) : null;
      }),
    startRun: (req) =>
      // No scope: the server's own (the dev server's "local").
      call("StartRun", async () => {
        const r = await engine.startRun(startToProto({ ...req, scope: req.scope ?? "" }));
        return { run: r.run, existing: r.existing };
      }),
    retryStep: (run, step) => call("RetryStep", async () => void (await engine.retryStep({ run, step }))),
    resetToNode: (run, node) => call("ResetToNode", async () => void (await engine.resetToNode({ run, node }))),
    cancelRun: (run, reason) => call("CancelRun", async () => void (await engine.cancelRun({ run, reason }))),
    sendSignal: (run, signal) => call("SendSignal", async () => void (await engine.sendSignal({ run, signal: signalToProto(signal) }))),
    watchRun: (run, after, onEntry, onState) => watch(base, run, after, onEntry, onState),
  };
}

/**
 * WatchRun, again from the last seq seen whenever the stream ends or breaks: backing off 1 s to 30 s, and back to 1 s
 * once an entry comes. A stream that ends cleanly is a run that ended; a retry or reset can start it again, so it is
 * still asked, slowly.
 */
function watch(base: string, run: string, after: number, onEntry: (e: JournalEntry) => void, onState: (live: boolean) => void): () => void {
  let last = after;
  let delay = 1000;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new AbortController();
  // Live once the server has answered the call: a quiet run sends its first message only after 15 s.
  const engine = createClient(EngineService, transportTo(base, (res) => res.ok && !stop.signal.aborted && onState(true)));
  const follow = async (): Promise<void> => {
    try {
      for await (const m of engine.watchRun({ run, afterSeq: last }, { signal: stop.signal })) {
        if (!m.entry) continue; // a keep-alive
        const e = journalEntryFromProto(m.entry);
        if (e.seq <= last) continue;
        last = e.seq;
        ended = e.type === "run_ended";
        delay = 1000;
        onEntry(e);
      }
    } catch {
      // dropped, offline, or refused: asked again below, as EventSource did
    }
    if (stop.signal.aborted) return;
    // A run that ended closes its stream: not "down" (PROJ-110). It's still asked, slowly, in case a retry starts it.
    if (ended) delay = 30_000;
    else onState(false);
    timer = setTimeout(() => void follow(), delay);
    delay = Math.min(delay * 2, 30_000);
  };
  void follow();
  return () => {
    stop.abort();
    if (timer) clearTimeout(timer);
  };
}
