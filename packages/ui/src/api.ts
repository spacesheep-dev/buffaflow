// Every call the UI makes, with a cache of the last answers so every screen can show what it had at once and refresh
// underneath, and keep showing it when offline. All of it over Connect: the engine's calls are EngineService
// (engine-connect.ts), the library's LibraryService (library-client.ts).
import { engineOverConnect, type EngineCalls, type StartRun } from "./engine-connect.ts";
import { libraryOverConnect, type LibraryCalls } from "./library-client.ts";
import type { Graph, GraphProblem, JournalEntry, Json, ListRunsQuery, NodeTypeInfo, RunIndexRow, RunView, SettingsView, Signal, WorkflowSummary } from "@buffaflow/core";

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

/**
 * An error as the page shows it: the server's own message, never the call, status or code in front of it
 * ("Fix 1 problem first: …", not "buffaflow.v1.EngineService/StartRun → 400 FailedPrecondition: Fix 1 …"). The full
 * text goes to the console for whoever debugs it.
 */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    console.warn(`${e.where} → ${e.status} ${e.code}: ${e.message}`);
    return e.message || `${e.status} ${e.code}`;
  }
  if (e instanceof OfflineError) return e.message;
  return e instanceof Error ? e.message : String(e);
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

export type WaitKind = "answer" | "event" | "job" | "time";
const WAIT_KINDS: WaitKind[] = ["answer", "event", "job", "time"];
/**
 * What a waiting run waits on, as its row says: `waitingOn`, or for a row written before rows had it, the end of
 * its summary ("approve: waiting on answer"). A row that doesn't say: an event.
 */
export function waitKind(r: RunIndexRow): WaitKind {
  if (r.waitingOn) return r.waitingOn;
  const said = / waiting on (\w+)$/.exec(r.summary ?? "")?.[1] as WaitKind | undefined;
  return said && WAIT_KINDS.includes(said) ? said : "event";
}

/** Waiting on you, from one ListRuns: the waiting runs' rows, and the views of the ones shown. */
export interface WaitingList {
  /**
   * The waiting runs, in the store's order (ListRuns with order "waiting"): questions first, then events, jobs and
   * timers. In each, the soonest deadline first, then the ones with no deadline, longest wait first. The first 200,
   * and more only once the cards shown reach past them.
   */
  rows: RunIndexRow[];
  /** More runs wait than `rows` has: counts made from it are "at least". */
  more: boolean;
  /** How many runs of the kind asked for are known (all of `rows` when no kind was), and whether there are more. */
  of: number;
  ofMore: boolean;
  /** The rows of the runs the screen draws cards for, in order: the first `show` of the kind asked for. */
  shown: RunIndexRow[];
  /** The views of `shown` read so far: a card is filled in as its view arrives. */
  views: RunView[];
}
/** How many cards Waiting on you loads at first, and with each "Show more". */
export const WAITING_PAGE = 20;
/** How many rows Waiting on you reads at a time. */
export const WAITING_ROWS = 200;

export interface WorkflowDetail {
  id: string;
  /** Its display name, as the person typed it. Unset: not said (show the id). */
  name?: string;
  graph: Graph;
  updatedAt: number;
  /** Who its runs run as: a display name. Unset: not said. */
  runsAs?: string;
  /** When it was archived. Unset: it isn't. */
  archivedAt?: number;
}

export class Client {
  readonly base: string;
  readonly cache: Cache;
  /** The engine's calls, over Connect (EngineService, engine-connect.ts). */
  private readonly engine: EngineCalls;
  /** The library's calls, over Connect (LibraryService, library-client.ts). */
  private readonly library: LibraryCalls;
  /** A waiting run's view, kept with the row's updatedAt it was read at: read again only once the run has moved. */
  private readonly waitViews = new Map<string, { at: number; view: RunView }>();
  constructor(baseUrl: string) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.cache = new Cache(this.base + "|");
    this.engine = engineOverConnect(this.base);
    this.library = libraryOverConnect(this.base);
  }

  // ---------- reads (cached) ----------

  async listRuns(signal?: AbortSignal): Promise<RunIndexRow[]> {
    // One page of up to 500, failed first: the list filters and searches it in place. The list is this call alone:
    // a run's view and entries are read when it's opened (getRun).
    const r = await this.engine.listRuns({ failedFirst: true, limit: 500 }, signal);
    this.cache.set("runs", r.runs);
    return r.runs;
  }

  async getRun(run: string, signal?: AbortSignal): Promise<RunDetail> {
    const [view, events] = await Promise.all([this.engine.getRun(run, signal), this.allEvents(run, signal)]);
    const d: RunDetail = { view, events: events.list, ...(events.truncated ? { truncated: true } : {}) };
    this.cache.set(`run:${run}`, d, events.list.length < 3000);
    return d;
  }

  /** Every entry, page by page until a page comes back empty (a short page isn't the end), up to MAX_EVENTS. */
  private async allEvents(run: string, signal?: AbortSignal): Promise<{ list: JournalEntry[]; truncated: boolean }> {
    const list: JournalEntry[] = [];
    for (;;) {
      const page = await this.engine.listRunEvents(run, list.at(-1)?.seq ?? 0, PAGE, signal);
      if (!page.length) return { list, truncated: false };
      list.push(...page);
      if (list.length >= MAX_EVENTS) return { list, truncated: true };
    }
  }

  async getView(run: string, signal?: AbortSignal): Promise<RunView> {
    return this.engine.getRun(run, signal);
  }

  async getPayload(run: string, seq: number, signal?: AbortSignal): Promise<Json> {
    const p = await this.engine.getPayload(run, seq, signal);
    this.cache.set(`payload:${run}:${seq}`, p, JSON.stringify(p).length < 50_000);
    return p;
  }

  // ---------- the library: workflows, node types, settings ----------

  /**
   * Whether the host keeps a library (LibraryService answers): `buffaflow dev` does; the Worker, behind Spacesheep,
   * doesn't, as Spacesheep keeps the workflows. Only "unimplemented" means no: any other failure throws, so the last
   * answer (cached) stands while offline.
   */
  async hasLibrary(): Promise<boolean> {
    try {
      this.cache.set("workflows", await this.library.listWorkflows());
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === "Unimplemented") return false;
      throw e;
    }
  }

  /** The live workflows ("workflows" in the cache); with includeArchived, every one ("workflows:all"). */
  async listWorkflows(includeArchived = false): Promise<WorkflowSummary[]> {
    const list = await this.library.listWorkflows(includeArchived);
    if (includeArchived) {
      this.cache.set("workflows:all", list);
      this.cache.set("workflows", list.filter((w) => !w.archivedAt));
    } else this.cache.set("workflows", list);
    return list;
  }

  /**
   * Archive (true) or restore (false) a workflow. The cached lists and the workflow follow at once, so the list it
   * left (or came back to) shows that without waiting for the next load.
   */
  async archiveWorkflow(id: string, archived: boolean): Promise<{ id: string; archivedAt?: number }> {
    const r = await this.library.archiveWorkflow(id, archived);
    const at = r.archivedAt;
    const mark = <T extends { id: string; archivedAt?: number }>(w: T): T => {
      if (w.id !== id) return w;
      const { archivedAt: _, ...rest } = w;
      return (at ? { ...rest, archivedAt: at } : rest) as T;
    };
    const all = this.cache.get<WorkflowSummary[]>("workflows:all")?.data;
    if (all) this.cache.set("workflows:all", all.map(mark));
    const live = this.cache.get<WorkflowSummary[]>("workflows")?.data;
    if (live) {
      if (at) this.cache.set("workflows", live.filter((w) => w.id !== id));
      else {
        const back = (all ?? []).find((w) => w.id === id);
        if (back && !live.some((w) => w.id === id)) this.cache.set("workflows", [mark(back), ...live]);
      }
    }
    const one = this.cache.get<WorkflowDetail>(`workflow:${id}`)?.data;
    if (one) this.cache.set(`workflow:${id}`, mark(one));
    return r;
  }

  async getWorkflow(id: string): Promise<WorkflowDetail> {
    const r = await this.library.getWorkflow(id);
    this.cache.set(`workflow:${id}`, r);
    return r;
  }

  /**
   * Save a workflow's graph (the editor), and its name when given: no name keeps the one it has. The server's problems
   * come back; the saved graph is cached as the workflow.
   */
  /** The engine's problems with a graph (CheckGraph): not cached, the editor asks again as the graph changes. */
  checkGraph(graph: Graph): Promise<GraphProblem[]> {
    return this.library.checkGraph(graph);
  }

  async saveWorkflow(id: string, graph: Graph, name?: string): Promise<GraphProblem[]> {
    const r = await this.library.saveWorkflow(id, graph, name);
    const was = this.cache.get(`workflow:${id}`) as WorkflowDetail | undefined;
    const kept = name || was?.name;
    this.cache.set(`workflow:${id}`, { id, ...(kept ? { name: kept } : {}), graph, updatedAt: r.updatedAt, ...(was?.runsAs ? { runsAs: was.runsAs } : {}) } satisfies WorkflowDetail);
    // and in the list, so a run of it is called by its name at once (the run's header), not its id until the next load
    const list = this.cache.get<WorkflowSummary[]>("workflows")?.data;
    if (list) {
      const old = list.find((w) => w.id === id);
      const row: WorkflowSummary = { ...old, id, ...(kept ? { name: kept } : {}), nodes: graph.nodes.length, updatedAt: r.updatedAt };
      this.cache.set("workflows", old ? list.map((w) => (w.id === id ? row : w)) : [row, ...list]);
    }
    return r.problems;
  }

  /** The host's node types. A host that keeps no library gives []: the graph is drawn from its wires alone. */
  async nodeTypes(): Promise<NodeTypeInfo[]> {
    const types = (await this.library.nodeTypes()) ?? [];
    this.cache.set("node-types", types);
    return types;
  }

  /** Read-only settings. undefined: the host doesn't say. */
  async settings(): Promise<SettingsView | undefined> {
    const r = await this.library.settings();
    if (r) this.cache.set("settings", r);
    return r;
  }

  async listRunsOf(workflow: string): Promise<RunIndexRow[]> {
    const r = await this.engine.listRuns({ workflow, limit: 50 });
    this.cache.set(`workflow-runs:${workflow}`, r.runs);
    return r.runs;
  }

  async waitingCount(): Promise<number> {
    const r = await this.engine.listRuns({ status: ["waiting"], limit: 200 });
    this.cache.set("waiting-count", r.runs.length);
    return r.runs.length;
  }

  /**
   * Waiting on you: the waiting runs from one ListRuns, and a view (GetRun) only for the `show` cards on screen, of
   * the `kind` asked for. A view already read is kept until its run's row moves, so a look every 10 s is one call
   * while nothing changes. With hundreds waiting, the calls don't grow with them. `onPart` hears the list as soon as
   * ListRuns answers (with the views already kept), and again as each view arrives: the screen draws from the first.
   *
   * The store orders the list, so the 200 rows read are the ones that run out first however many wait. Past 200
   * waiting, a kind's cards are a second ListRuns for that kind, and "Show more" past the rows read is the next page.
   */
  async waitingRuns(want: { kind?: WaitKind; show?: number } = {}, signal?: AbortSignal, onPart?: (list: WaitingList) => void): Promise<WaitingList> {
    const show = want.show ?? WAITING_PAGE;
    /** Pages of the list, until it has `atLeast` rows or ends. */
    const read = async (q: ListRunsQuery, atLeast: number) => {
      const rows: RunIndexRow[] = [];
      let cursor: string | undefined;
      do {
        const r = await this.engine.listRuns({ ...q, order: "waiting", limit: WAITING_ROWS, ...(cursor ? { cursor } : {}) }, signal);
        rows.push(...r.runs);
        cursor = r.cursor;
      } while (cursor && rows.length < atLeast);
      return { rows, more: cursor !== undefined };
    };
    const all = await read({}, want.kind ? 0 : show);
    const rows = all.rows;
    const kind = !want.kind ? all : all.more ? await read({ waitingOn: [want.kind] }, show) : { rows: rows.filter((x) => waitKind(x) === want.kind), more: false };
    const shown = kind.rows.slice(0, show);
    const waiting = new Set([...rows, ...kind.rows].map((x) => x.run));
    for (const run of this.waitViews.keys()) if (!waiting.has(run)) this.waitViews.delete(run);
    const fresh = (row: RunIndexRow) => (this.waitViews.get(row.run)?.at === row.updatedAt ? this.waitViews.get(row.run)!.view : undefined);
    const now = (): WaitingList => ({ rows, more: all.more, of: kind.rows.length, ofMore: kind.more, shown, views: shown.map(fresh).filter((v): v is RunView => !!v) });
    onPart?.(now());
    await Promise.all(
      shown.filter((row) => !fresh(row)).map(async (row) => {
        try {
          const view = await this.getView(row.run, signal);
          this.waitViews.set(row.run, { at: row.updatedAt, view });
          if (!signal?.aborted) onPart?.(now());
        } catch (e) {
          if (signal?.aborted) throw e;
          // one run that can't be read doesn't hide the rest
        }
      }),
    );
    const out = now();
    this.cache.set("waiting-list", out, JSON.stringify(out).length < 400_000);
    this.cache.set("waiting-count", rows.length);
    return out;
  }

  startRun(req: StartRun) {
    return this.engine.startRun(req);
  }

  cached<T>(key: string): Cached<T> | undefined {
    return this.cache.get<T>(key);
  }

  // ---------- changes ----------

  retry(run: string, step: string) {
    return this.engine.retryStep(run, step);
  }
  reset(run: string, node: string) {
    return this.engine.resetToNode(run, node);
  }
  cancel(run: string, reason: string) {
    return this.engine.cancelRun(run, reason);
  }
  signal(run: string, signal: Signal) {
    return this.engine.sendSignal(run, signal);
  }

  // ---------- live ----------

  /** Follow a run's journal from `after`, reconnecting from the last seq seen. Returns a stop function. */
  watch(run: string, after: number, onEntry: (e: JournalEntry) => void, onState: (live: boolean) => void): () => void {
    return this.engine.watchRun(run, after, onEntry, onState);
  }
}
