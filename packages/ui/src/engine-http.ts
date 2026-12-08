// The engine's calls over its HTTP API (packages/core/src/contract.ts, "HTTP for the runs UI"). The one file to
// swap for EngineService over Connect (runs.proto) once it is served: the rest of the UI only sees EngineCalls.
import type { Graph, JournalEntry, Json, ListRunsQuery, RunIndexRow, RunView, Signal } from "@graph-engine/core";
import { ApiError, OfflineError } from "./api.ts";

export interface StartRun {
  scope?: string;
  workflow?: string;
  graph: Graph;
  input?: Json;
  startKey?: string;
}

export interface EngineCalls {
  listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }>;
  getRun(run: string): Promise<RunView>;
  /** One page in seq order after `after`; an empty page is the end. */
  listRunEvents(run: string, after: number, limit: number): Promise<JournalEntry[]>;
  getPayload(run: string, seq: number): Promise<Json>;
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

export function engineOverHttp(base: string): EngineCalls {
  return new HttpEngine(base);
}

class HttpEngine implements EngineCalls {
  private readonly base: string;
  constructor(base: string) {
    this.base = base;
  }

  private url(path: string): string {
    return `${this.base}/v1${path}`;
  }

  private async req<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    const where = `${method} /v1${path.split("?")[0]}`;
    let res: Response;
    try {
      res = await fetch(this.url(path), {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new OfflineError(where, e);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new ApiError(res.status, "bad_response", `not JSON: ${text.slice(0, 120)}`, where);
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? String(res.status), err?.message ?? res.statusText, where);
    }
    return json as T;
  }

  listRuns(q: ListRunsQuery) {
    const p = new URLSearchParams();
    if (q.scope) p.set("scope", q.scope);
    if (q.workflow) p.set("workflow", q.workflow);
    if (q.status?.length) p.set("status", q.status.join(","));
    if (q.before !== undefined) p.set("before", String(q.before));
    if (q.limit !== undefined) p.set("limit", String(q.limit));
    if (q.cursor) p.set("cursor", q.cursor);
    if (q.failedFirst) p.set("failedFirst", "1");
    return this.req<{ runs: RunIndexRow[]; cursor?: string }>("GET", `/runs?${p}`);
  }
  getRun(run: string) {
    return this.req<RunView>("GET", `/runs/${encodeURIComponent(run)}`);
  }
  async listRunEvents(run: string, after: number, limit: number) {
    return (await this.req<{ events: JournalEntry[] }>("GET", `/runs/${encodeURIComponent(run)}/events?after=${after}&limit=${limit}`)).events;
  }
  getPayload(run: string, seq: number) {
    return this.req<Json>("GET", `/runs/${encodeURIComponent(run)}/payload/${seq}`);
  }
  startRun(req: StartRun) {
    return this.req<{ run: string; existing: boolean }>("POST", "/runs", req);
  }
  async retryStep(run: string, step: string) {
    await this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/retry`, { step });
  }
  async resetToNode(run: string, node: string) {
    await this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/reset`, { node });
  }
  async cancelRun(run: string, reason: string) {
    await this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/cancel`, { reason });
  }
  async sendSignal(run: string, signal: Signal) {
    await this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/signal`, signal);
  }

  watchRun(run: string, after: number, onEntry: (e: JournalEntry) => void, onState: (live: boolean) => void): () => void {
    let last = after;
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let delay = 1000;
    const connect = () => {
      if (stopped) return;
      es = new EventSource(this.url(`/runs/${encodeURIComponent(run)}/watch?after=${last}`));
      es.onopen = () => {
        delay = 1000;
        onState(true);
      };
      es.onmessage = (m) => {
        try {
          const e = JSON.parse(m.data as string) as JournalEntry;
          if (e.seq <= last) return;
          last = e.seq;
          onEntry(e);
        } catch {
          // a line that isn't an entry: skip it
        }
      };
      es.onerror = () => {
        es?.close();
        onState(false);
        if (!stopped) timer = setTimeout(connect, (delay = Math.min(delay * 2, 30_000)));
      };
    };
    connect();
    return () => {
      stopped = true;
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }
}
