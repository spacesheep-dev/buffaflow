// The engine's HTTP API (packages/core/src/contract.ts, "HTTP for the runs UI"), with a cache of the last answers
// so every screen can show what it had at once and refresh underneath, and keep showing it when offline.
import type { Graph, JournalEntry, Json, NodeTypeInfo, RunIndexRow, RunView, SettingsView, Signal, WorkflowSummary } from "@graph-engine/core";

/** A request that got an answer, and the answer was an error. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly where: string; // "GET /v1/runs/run_…"
  constructor(status: number, code: string, message: string, where: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.where = where;
  }
}

/** A request that got no answer: offline, or the engine isn't there. */
export class OfflineError extends Error {
  readonly where: string;
  constructor(where: string, cause: unknown) {
    super(`No answer from ${where}`, { cause });
    this.where = where;
  }
}

export interface Cached<T> {
  at: number; // when it was fetched
  data: T;
}

const STORE_PREFIX = "graph-runs:v1:";

/** The last answers, in memory and in localStorage (best effort: a full or missing store is fine). */
class Cache {
  private mem = new Map<string, Cached<unknown>>();
  private readonly ns: string;
  constructor(ns: string) {
    this.ns = ns;
  }
  get<T>(key: string): Cached<T> | undefined {
    const k = this.ns + key;
    let v = this.mem.get(k);
    if (!v) {
      try {
        const raw = globalThis.localStorage?.getItem(STORE_PREFIX + k);
        if (raw) this.mem.set(k, (v = JSON.parse(raw) as Cached<unknown>));
      } catch {
        // no storage here
      }
    }
    return v as Cached<T> | undefined;
  }
  set<T>(key: string, data: T, persist = true): void {
    const k = this.ns + key;
    const v = { at: Date.now(), data };
    this.mem.set(k, v);
    if (!persist) return;
    try {
      globalThis.localStorage?.setItem(STORE_PREFIX + k, JSON.stringify(v));
    } catch {
      // full: keep it in memory only
    }
  }
}

export interface RunDetail {
  view: RunView;
  events: JournalEntry[];
  /** More entries than the UI loads (MAX_EVENTS): only the first ones are shown. */
  truncated?: boolean;
}

/** A page of events is at most this many, and may be fewer (the Worker also stops a page at about 4 MB). */
const PAGE = 5000;
/** The most entries a run's screen loads: past this, the timeline shows the start of the run and says so. */
export const MAX_EVENTS = 50_000;

export interface WorkflowDetail {
  id: string;
  graph: Graph;
  updatedAt: number;
}

export class Client {
  readonly base: string;
  readonly cache: Cache;
  constructor(baseUrl: string) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.cache = new Cache(this.base + "|");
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

  // ---------- reads (cached) ----------

  async listRuns(): Promise<RunIndexRow[]> {
    // One page of up to 500, failed first: the list filters and searches it in place.
    const r = await this.req<{ runs: RunIndexRow[]; cursor?: string }>("GET", "/runs?failedFirst=1&limit=500");
    this.cache.set("runs", r.runs);
    return r.runs;
  }

  async getRun(run: string): Promise<RunDetail> {
    const [view, events] = await Promise.all([this.req<RunView>("GET", `/runs/${encodeURIComponent(run)}`), this.allEvents(run)]);
    const d: RunDetail = { view, events: events.list, ...(events.truncated ? { truncated: true } : {}) };
    this.cache.set(`run:${run}`, d, events.list.length < 3000);
    return d;
  }

  /** Every entry, page by page until a page comes back empty (a short page isn't the end), up to MAX_EVENTS. */
  private async allEvents(run: string): Promise<{ list: JournalEntry[]; truncated: boolean }> {
    const list: JournalEntry[] = [];
    for (;;) {
      const after = list.at(-1)?.seq ?? 0;
      const page = await this.req<{ events: JournalEntry[] }>("GET", `/runs/${encodeURIComponent(run)}/events?after=${after}&limit=${PAGE}`);
      if (!page.events.length) return { list, truncated: false };
      list.push(...page.events);
      if (list.length >= MAX_EVENTS) return { list, truncated: true };
    }
  }

  async getView(run: string): Promise<RunView> {
    return this.req<RunView>("GET", `/runs/${encodeURIComponent(run)}`);
  }

  async getPayload(run: string, seq: number): Promise<Json> {
    const p = await this.req<Json>("GET", `/runs/${encodeURIComponent(run)}/payload/${seq}`);
    this.cache.set(`payload:${run}:${seq}`, p, JSON.stringify(p).length < 50_000);
    return p;
  }

  // ---------- the library: workflows, node types, settings ----------

  async listWorkflows(): Promise<WorkflowSummary[]> {
    const r = await this.req<{ workflows: WorkflowSummary[] }>("GET", "/workflows");
    this.cache.set("workflows", r.workflows);
    return r.workflows;
  }

  async getWorkflow(id: string): Promise<WorkflowDetail> {
    const r = await this.req<WorkflowDetail>("GET", `/workflows/${encodeURIComponent(id)}`);
    this.cache.set(`workflow:${id}`, r);
    return r;
  }

  /** The host's node types. A host that doesn't say (404) gives []: the graph is drawn from its wires alone. */
  async nodeTypes(): Promise<NodeTypeInfo[]> {
    try {
      const r = await this.req<{ types: NodeTypeInfo[] }>("GET", "/node-types");
      this.cache.set("node-types", r.types);
      return r.types;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return [];
      throw e;
    }
  }

  /** Read-only settings. undefined: the host doesn't say (404). */
  async settings(): Promise<SettingsView | undefined> {
    try {
      const r = await this.req<SettingsView>("GET", "/settings");
      this.cache.set("settings", r);
      return r;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return undefined;
      throw e;
    }
  }

  async listRunsOf(workflow: string): Promise<RunIndexRow[]> {
    const r = await this.req<{ runs: RunIndexRow[] }>("GET", `/runs?workflow=${encodeURIComponent(workflow)}&limit=50`);
    this.cache.set(`workflow-runs:${workflow}`, r.runs);
    return r.runs;
  }

  async waitingCount(): Promise<number> {
    const r = await this.req<{ runs: RunIndexRow[] }>("GET", "/runs?status=waiting&limit=200");
    this.cache.set("waiting-count", r.runs.length);
    return r.runs.length;
  }

  /** Every waiting run's view, for "Waiting on you". */
  async waitingRuns(): Promise<RunView[]> {
    const r = await this.req<{ runs: RunIndexRow[] }>("GET", "/runs?status=waiting&limit=200");
    const views = await Promise.all(r.runs.map((x) => this.getView(x.run).catch(() => undefined)));
    const out = views.filter((v): v is RunView => !!v);
    this.cache.set("waiting", out, JSON.stringify(out).length < 400_000);
    return out;
  }

  startRun(req: { scope?: string; workflow?: string; graph: Graph; input?: Json; startKey?: string }) {
    return this.req<{ run: string; existing: boolean }>("POST", "/runs", req);
  }

  cached<T>(key: string): Cached<T> | undefined {
    return this.cache.get<T>(key);
  }

  // ---------- changes ----------

  retry(run: string, step: string) {
    return this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/retry`, { step });
  }
  reset(run: string, node: string) {
    return this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/reset`, { node });
  }
  cancel(run: string, reason: string) {
    return this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/cancel`, { reason });
  }
  signal(run: string, signal: Signal) {
    return this.req<unknown>("POST", `/runs/${encodeURIComponent(run)}/signal`, signal);
  }

  // ---------- live ----------

  /**
   * Follow a run's journal from `after`. Reconnects from the last seq seen when the stream drops.
   * `onState` says whether it's connected. Returns a stop function.
   */
  watch(run: string, after: number, onEntry: (e: JournalEntry) => void, onState: (live: boolean) => void): () => void {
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
