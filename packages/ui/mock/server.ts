// Mock engine for building the UI before the engine lands: the contract's HTTP API over fixture journals,
// with one live run, and the change calls doing roughly what the engine would. Also serves dist/.
//
//   node mock/server.ts [--port 8787]     (MOCK_WAITING=300 adds that many runs parked on an ask)
//
// The UI's calls are Connect: EngineService (gecore's engineRoutes over the mock's runs, below) and LibraryService
// (library-connect.ts). The HTTP routes stay for older UIs.
// Paths may start with /x/<flags>/ to force a state: /x/empty, /x/fail, /x/fail-run, /x/fail-list,
// /x/fail-payload, /x/slow-3000 (comma-separated). The UI's base-url points there for the state stills.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { engineRoutes, type EngineCalls } from "@buffaflow/connect";
import { EngineService } from "@buffaflow/proto";
import type { GraphNode, JournalEntry, Json, ListRunsQuery, NewEntry, RunStatus, Signal, StartRequest } from "../../core/src/contract.ts";
import { EngineError, checkListQuery, compareWaiting, waitingCursor, waitingKey } from "@buffaflow/core";
import { deriveView, payloadOf, type MockRun } from "./derive.ts";
import { fixtureRuns, graphs, Journal, runId } from "./fixtures.ts";
import { extraRuns, manyWaiting, nodeTypes, settings, workflows } from "./library.ts";
import { LIBRARY_PATH, mockLibrary } from "./library-connect.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const DIST = join(here, "..", "dist");
const ENGINE_PATH = `/${EngineService.typeName}/`;
const TESTDATA = join(here, "..", "..", "..", "testdata", "golden");
const portArg = process.argv.indexOf("--port");
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : Number(process.env.PORT ?? 8787);

const library = workflows(Date.now());
const runs = new Map<string, MockRun>();
/** "<scope>|<startKey>" -> run: a second start with the same key opens the first run, as the engine does. */
const startKeys = new Map<string, string>();
for (const r of [...fixtureRuns(Date.now(), TESTDATA), ...extraRuns(Date.now()), ...manyWaiting(Date.now(), Number(process.env.MOCK_WAITING ?? 0))]) runs.set((r.entries[0] as { run: string }).run, r);

/** LibraryService over Connect: the UI's library calls. */
const libraryService = mockLibrary(library, (workflow) =>
  [...runs.keys()].map((id) => view(id).index).filter((r) => r.workflow === workflow).sort((a, b) => b.startedAt - a.startedAt)[0],
);

type Watcher = (e: JournalEntry) => void;
const watchers = new Map<string, Set<Watcher>>();

function append(id: string, entries: NewEntry[]): void {
  const run = runs.get(id);
  if (!run) return;
  for (const e of entries) {
    const full = { ...e, seq: run.entries.length + 1 } as JournalEntry;
    run.entries.push(full);
    for (const w of watchers.get(id) ?? []) w(full);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const view = (id: string) => deriveView(runs.get(id)!);
const ended = (id: string) => ["done", "failed", "cancelled"].includes(view(id).index.status);

// ---------- what the engine would do next, roughly ----------

const topLevel = (s: string) => !s.includes("[");

/** Run `nodes` in order, one after another; a wait node parks; the end of the graph ends the run. */
async function proceed(id: string, nodes: GraphNode[]): Promise<void> {
  for (const node of nodes) {
    if (ended(id)) return;
    const prior = view(id).steps.find((s) => s.step === node.id);
    const attempt = (prior?.attempts ?? 0) + 1;
    append(id, [{ type: "step_started", at: Date.now(), step: node.id, node: node.id, input: { from: "mock" }, key: `${id}/${node.id}`, attempt }]);
    await sleep(900 + Math.random() * 1400);
    if (ended(id)) return;
    if (node.type === "ask") {
      append(id, [{ type: "step_waiting", at: Date.now(), step: node.id, wait: { on: "answer", match: { name: "answer" }, timeout: "2d" }, deadline: Date.now() + 2 * 86400e3 }]);
      return;
    }
    if (node.type === "flow.wait") {
      append(id, [{ type: "step_waiting", at: Date.now(), step: node.id, wait: { on: "time", until: Date.now() + 7 * 86400e3 }, deadline: Date.now() + 7 * 86400e3 }]);
      return;
    }
    append(id, [{ type: "step_done", at: Date.now(), step: node.id, outputs: { ok: true }, port: "then", next: [] }]);
  }
  if (!ended(id)) append(id, [{ type: "run_ended", at: Date.now(), status: "done" }]);
}

/** The graph's nodes after `node`, skipping the ones a For-each runs for each item. */
function after(id: string, node: string): GraphNode[] {
  const g = runs.get(id)!.entries[0] as Extract<JournalEntry, { type: "run_started" }>;
  const nodes = g.graph.nodes;
  const i = nodes.findIndex((n) => n.id === node);
  const inLoop = new Set(view(id).steps.filter((s) => !topLevel(s.step)).map((s) => s.node));
  return nodes.slice(i + 1).filter((n) => !inLoop.has(n.id) && n.type !== "trigger");
}

async function retry(id: string, step: string): Promise<void> {
  const s = view(id).steps.find((x) => x.step === step)!;
  append(id, [
    { type: "step_reset", at: Date.now(), step, by: "retry", actor: { name: "James Briggs" } },
    { type: "step_started", at: Date.now(), step, node: s.node, input: { retried: true }, key: `${id}/${step}`, attempt: s.attempts + 1 },
  ]);
  await sleep(1800);
  append(id, [{ type: "step_done", at: Date.now(), step, outputs: { summary: "Done on retry." }, port: "then", next: [] }]);
  let from = s.node;
  if (!topLevel(step)) {
    // the item's For-each finishes once its items have
    const v = view(id);
    const loop = v.graph.nodes[v.graph.nodes.findIndex((n) => n.id === s.node) - 1];
    if (loop && v.steps.filter((x) => x.node === s.node).every((x) => x.status === "done")) {
      append(id, [
        { type: "step_reset", at: Date.now(), step: loop.id, by: "retry" },
        { type: "step_done", at: Date.now(), step: loop.id, outputs: { items: v.steps.filter((x) => x.node === s.node).length }, port: "then", next: [] },
      ]);
      from = loop.id;
    } else return;
  }
  await proceed(id, after(id, from));
}

async function reset(id: string, node: string): Promise<void> {
  const v = view(id);
  const order = v.graph.nodes.map((n) => n.id);
  const from = order.indexOf(node);
  const resets = v.steps.filter((s) => s.status !== "not_run" && order.indexOf(s.node) >= from);
  append(id, resets.map((s) => ({ type: "step_reset" as const, at: Date.now(), step: s.step, by: "reset" as const, actor: { name: "James Briggs" } })));
  const nodeDef = v.graph.nodes[from]!;
  await proceed(id, [nodeDef, ...after(id, node)]);
}

function signal(id: string, sig: Signal): void {
  const v = view(id);
  append(id, [{ type: "signal_received", at: Date.now(), signal: sig }]);
  const s = v.steps.find((x) => x.status === "waiting" && (x.waitingOn?.match?.name === sig.name || (x.waitingOn?.on === "job" && sig.name === "job.done")));
  if (!s) return;
  append(id, [
    { type: "signal_taken", at: Date.now(), signalId: sig.id, step: s.step },
    { type: "step_done", at: Date.now() + 30, step: s.step, outputs: (sig.payload ?? {}) as Record<string, Json>, port: "then", next: [] },
  ]);
  void proceed(id, after(id, s.node));
}

/**
 * One run always going: "Triage new issue", a step every second or two, a new one 8 s after it ends. The new one
 * replaces the last, so the list keeps the same number of runs (stills taken minutes apart agree).
 */
async function liveLoop(): Promise<void> {
  let last: string | undefined;
  for (;;) {
    const t0 = Date.now();
    if (last) runs.delete(last);
    const j = new Journal(runId(t0));
    last = j.run;
    j.start(t0, graphs.triage, { issue: 900 + Math.floor(Math.random() * 99), title: "Board won't load on Safari" });
    runs.set(j.run, { workflow: "Triage new issue", entries: j.entries });
    append(j.run, [{ type: "step_started", at: t0 + 5, step: "opened", node: "opened", input: {}, key: `${j.run}/opened`, attempt: 1 }]);
    append(j.run, [{ type: "step_done", at: t0 + 30, step: "opened", outputs: { issue: 912 }, port: "then", next: ["classify"] }]);
    await proceed(j.run, after(j.run, "opened"));
    await sleep(8000);
  }
}

/** A new run, or the one its start key already holds. */
function startRun(b: StartRequest): { run: string; existing: boolean } {
  const scope = b.scope || "aurelio";
  const key = b.startKey ? `${scope}|${b.startKey}` : "";
  if (key && startKeys.has(key)) return { run: startKeys.get(key)!, existing: true };
  const t0 = Date.now();
  const j = new Journal(runId(t0));
  j.start(t0, b.graph, b.input ?? null, scope);
  runs.set(j.run, { workflow: b.workflow ?? "", entries: j.entries });
  if (key) startKeys.set(key, j.run);
  void proceed(j.run, b.graph.nodes);
  return { run: j.run, existing: false };
}

// ---------- EngineService over Connect: the UI's engine calls ----------

/** The request's /x/<flags>, for the calls below. */
const flagsHere = new AsyncLocalStorage<Set<string>>();
function gate(failing?: string): Set<string> {
  const flags = flagsHere.getStore() ?? new Set<string>();
  if (flags.has("fail")) throw new Error("the engine's store is unavailable (mock: /x/fail)");
  if (failing && flags.has(failing)) throw new Error(`${failing} (mock)`);
  return flags;
}
/** The run, or not_found. */
function runOf(id: string): MockRun {
  const run = runs.get(id);
  if (!run || gate().has("empty")) throw new EngineError("not_found", `no run ${id}`);
  return run;
}
function stepToChange(id: string, step: string) {
  const s = view(id).steps.find((x) => x.step === step);
  if (!s) throw new EngineError("not_found", `no step ${step}`);
  return s;
}

/** The mock's runs as an engine: gecore's engineRoutes serve them, as the dev server and the Worker do. */
const calls: EngineCalls = {
  async start(req) {
    gate();
    return startRun(req);
  },
  async signal(id, sig) {
    runOf(id);
    if (ended(id)) throw new EngineError("conflict", `run ${id} has ended`);
    signal(id, sig);
  },
  async cancel(id, reason) {
    runOf(id);
    if (ended(id)) throw new EngineError("conflict", `run ${id} has ended (${view(id).index.status})`);
    append(id, [{ type: "run_ended", at: Date.now(), status: "cancelled", reason: reason || "Cancelled" }]);
  },
  async wake(id) {
    runOf(id);
  },
  async retryStep(id, step) {
    runOf(id);
    const s = stepToChange(id, step);
    if (!["failed", "timed_out", "waiting"].includes(s.status)) throw new EngineError("conflict", `step ${s.step} is ${s.status}: only a failed step can be retried`);
    void retry(id, s.step);
  },
  async resetToNode(id, node) {
    runOf(id);
    if (!view(id).graph.nodes.some((x) => x.id === node)) throw new EngineError("not_found", `no node ${node}`);
    void reset(id, node);
  },
  async listRuns(q) {
    const flags = gate("fail-list");
    return flags.has("empty") ? { runs: [] } : listRuns(q);
  },
  async getRun(id) {
    runOf(id);
    gate("fail-run");
    return view(id);
  },
  async listRunEvents(id, after = 0, limit = 5000) {
    const run = runOf(id);
    gate("fail-run");
    return run.entries.filter((e) => e.seq > after).slice(0, limit);
  },
  async getPayload(id, seq) {
    const run = runOf(id);
    gate("fail-payload");
    const p = payloadOf(run, seq);
    if (p === undefined) throw new EngineError("not_found", `no entry ${seq}`);
    return p;
  },
  async *watchRun(id, after = 0) {
    const run = runOf(id);
    const queue: JournalEntry[] = run.entries.filter((e) => e.seq > after);
    let wake: (() => void) | undefined;
    const w: Watcher = (e) => {
      queue.push(e);
      wake?.();
    };
    const set = watchers.get(id) ?? new Set();
    set.add(w);
    watchers.set(id, set);
    try {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        await new Promise<void>((go) => (wake = go));
        wake = undefined;
      }
    } finally {
      set.delete(w);
    }
  },
  async *exportJournalPages(id) {
    const run = runOf(id);
    yield [JSON.stringify({ format: 1, run: id }), ...run.entries.map((e) => JSON.stringify(e))].join("\n") + "\n";
  },
};
const engineService = connectNodeAdapter({ routes: engineRoutes(calls, { defaultScope: "aurelio" }), grpc: false, grpcWeb: false });

// ---------- HTTP ----------

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}
const fail = (res: ServerResponse, status: number, code: string, message: string) => send(res, status, { error: { code, message } });

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  try {
    return s ? (JSON.parse(s) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function listRuns(q: ListRunsQuery): { runs: ReturnType<typeof view>["index"][]; cursor?: string } {
  checkListQuery(q);
  let rows = [...runs.keys()].map((id) => view(id).index);
  if (q.scope) rows = rows.filter((r) => r.scope === q.scope);
  if (q.workflow) rows = rows.filter((r) => r.workflow === q.workflow);
  if (q.order === "waiting") {
    // as the stores answer it: waiting runs only, by kind, deadline and longest wait; the cursor is the last row's key
    const after = q.cursor ? waitingCursor(q.cursor) : undefined;
    const limit = Math.min(q.limit ?? 50, 500);
    const keys = rows
      .filter((r) => r.status === "waiting" && (!q.waitingOn?.length || (r.waitingOn !== undefined && q.waitingOn.includes(r.waitingOn))))
      .map(waitingKey)
      .filter((k) => !after || compareWaiting(k, after) > 0)
      .sort(compareWaiting);
    const page = keys.slice(0, limit);
    return { runs: page.map((k) => rows.find((r) => r.run === k.r)!), ...(keys.length > limit ? { cursor: JSON.stringify(page.at(-1)) } : {}) };
  }
  if (q.status?.length) rows = rows.filter((r) => q.status!.includes(r.status));
  if (q.before) rows = rows.filter((r) => r.startedAt < q.before!);
  rows.sort((a, b) => (q.failedFirst ? Number(b.status === "failed") - Number(a.status === "failed") : 0) || b.startedAt - a.startedAt);
  const start = q.cursor ? Number(q.cursor) : 0;
  const limit = Math.min(q.limit ?? 50, 500);
  const page = rows.slice(start, start + limit);
  return { runs: page, ...(start + limit < rows.length ? { cursor: String(start + limit) } : {}) };
}

async function api(req: IncomingMessage, res: ServerResponse, path: string, url: URL, flags: Set<string>): Promise<void> {
  const parts = path.split("/").filter(Boolean); // ["v1","runs",":run",...]
  const id = parts[2];
  const what = parts[3];
  const method = req.method ?? "GET";
  if (flags.has("fail")) return fail(res, 500, "internal", "the engine's store is unavailable (mock: /x/fail)");

  // the library: workflows, node types, settings (/x/no-library: a host that keeps no graphs, as the Worker)
  if (parts[1] === "node-types" || parts[1] === "settings" || parts[1] === "workflows") {
    if (flags.has("no-library")) return fail(res, 404, "not_found", `no route ${method} ${path}`);
    if (flags.has("fail-list")) return fail(res, 500, "internal", `${parts[1]}: the host's registry timed out (mock)`);
    if (parts[1] === "node-types") return send(res, 200, { types: flags.has("empty") ? [] : nodeTypes });
    if (parts[1] === "settings") return send(res, 200, flags.has("empty") ? { limits: {}, telemetry: {} } : settings);
    if (flags.has("empty")) return parts[2] ? fail(res, 404, "not_found", `no workflow ${parts[2]}`) : send(res, 200, { workflows: [] });
    if (!parts[2]) {
      const all = [...runs.keys()].map((id) => view(id).index);
      return send(res, 200, {
        workflows: library.map((w) => {
          const last = all.filter((r) => r.workflow === w.id).sort((a, b) => b.startedAt - a.startedAt)[0];
          return { id: w.id, ...(w.name ? { name: w.name } : {}), nodes: w.graph.nodes.length, updatedAt: w.updatedAt, ...(w.runsAs ? { runsAs: w.runsAs } : {}), ...(last ? { lastRun: { run: last.run, status: last.status, startedAt: last.startedAt } } : {}) };
        }),
      });
    }
    const wid = decodeURIComponent(parts[2]);
    const w = library.find((x) => x.id === wid);
    if (!w) return fail(res, 404, "not_found", `no workflow ${parts[2]}`);
    if (flags.has("fail-run")) return fail(res, 500, "internal", `reading ${parts[2]}.json: unexpected end of JSON (mock)`);
    return send(res, 200, { id: w.id, ...(w.name ? { name: w.name } : {}), graph: w.graph, updatedAt: w.updatedAt, ...(w.runsAs ? { runsAs: w.runsAs } : {}) });
  }

  if (parts.length === 2 && method === "GET") {
    if (flags.has("fail-list")) return fail(res, 500, "internal", "listRuns: store timed out (mock)");
    if (flags.has("empty")) return send(res, 200, { runs: [] });
    const p = url.searchParams;
    const n = (k: string) => (p.get(k) ? Number(p.get(k)) : undefined);
    return send(
      res,
      200,
      listRuns({
        scope: p.get("scope") ?? undefined,
        workflow: p.get("workflow") ?? undefined,
        status: p.get("status") ? (p.get("status")!.split(",") as RunStatus[]) : undefined,
        before: n("before"),
        limit: n("limit"),
        cursor: p.get("cursor") ?? undefined,
        failedFirst: p.get("failedFirst") === "1",
      }),
    );
  }
  if (parts.length === 2 && method === "POST") {
    const b = await body(req);
    return send(res, 200, startRun(b as unknown as StartRequest));
  }
  if (!id || !runs.has(id) || flags.has("empty")) return fail(res, 404, "not_found", `no run ${id ?? ""}`);
  const run = runs.get(id)!;

  if (method === "GET") {
    if (!what) {
      if (flags.has("fail-run")) return fail(res, 500, "internal", "getRun: journal read failed at seq 41 (mock)");
      return send(res, 200, view(id));
    }
    if (what === "events") {
      if (flags.has("fail-run")) return fail(res, 500, "internal", "listRunEvents: journal read failed (mock)");
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 1000);
      return send(res, 200, { events: run.entries.filter((e) => e.seq > after).slice(0, limit) });
    }
    if (what === "payload") {
      if (flags.has("fail-payload")) return fail(res, 500, "internal", "getPayload: blob store unavailable (mock)");
      const p = payloadOf(run, Number(parts[4]));
      return p === undefined ? fail(res, 404, "not_found", `no entry ${parts[4]}`) : send(res, 200, p);
    }
    if (what === "journal") {
      res.writeHead(200, { "content-type": "application/x-ndjson", "access-control-allow-origin": "*" });
      return void res.end([JSON.stringify({ format: 1, run: id }), ...run.entries.map((e) => JSON.stringify(e))].join("\n") + "\n");
    }
    if (what === "watch") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
      res.write(": open\n\n"); // send the headers now, so the client knows it's connected
      const after = Number(url.searchParams.get("after") ?? 0);
      for (const e of run.entries) if (e.seq > after) res.write(`data: ${JSON.stringify(e)}\n\n`);
      const w: Watcher = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      const set = watchers.get(id) ?? new Set();
      set.add(w);
      watchers.set(id, set);
      const beat = setInterval(() => res.write(": beat\n\n"), 15000);
      req.on("close", () => {
        set.delete(w);
        clearInterval(beat);
      });
      return;
    }
  }
  if (method === "POST") {
    const b = await body(req);
    const v = view(id);
    if (what === "cancel") {
      if (ended(id)) return fail(res, 409, "ended", `run ${id} has ended (${v.index.status})`);
      append(id, [{ type: "run_ended", at: Date.now(), status: "cancelled", reason: String(b.reason || "Cancelled") }]);
      return send(res, 200, {});
    }
    if (what === "retry") {
      const s = v.steps.find((x) => x.step === b.step);
      if (!s) return fail(res, 404, "not_found", `no step ${String(b.step)}`);
      if (!["failed", "timed_out", "waiting"].includes(s.status)) return fail(res, 409, "not_failed", `step ${s.step} is ${s.status}: only a failed step can be retried`);
      void retry(id, s.step);
      return send(res, 200, {});
    }
    if (what === "reset") {
      const node = String(b.node ?? "");
      if (!v.graph.nodes.some((x) => x.id === node)) return fail(res, 404, "not_found", `no node ${node}`);
      void reset(id, node);
      return send(res, 200, {});
    }
    if (what === "signal") {
      if (typeof b.name !== "string" || !b.name) return fail(res, 400, "invalid", "a signal needs a name");
      if (ended(id)) return fail(res, 409, "ended", `run ${id} has ended`);
      signal(id, { id: String(b.id ?? `sig_${Date.now()}`), name: b.name, ...(b.payload !== undefined ? { payload: b.payload as Json } : {}) });
      return send(res, 200, {});
    }
  }
  return fail(res, 404, "not_found", `no route ${method} ${path}`);
}

function staticFile(res: ServerResponse, path: string): void {
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) return fail(res, 400, "invalid", "bad path");
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  if (!existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    return void res.end("dist/ isn't built: pnpm --filter @buffaflow/ui build");
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  let path = url.pathname;
  const flags = new Set<string>();
  const m = /^\/x\/([^/]+)(\/.*)$/.exec(path);
  if (m) {
    m[1]!.split(",").forEach((f) => flags.add(f));
    path = m[2]!;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, connect-protocol-version, connect-timeout-ms", "access-control-allow-methods": "GET,POST" });
    return void res.end();
  }
  const slow = [...flags].find((f) => f.startsWith("slow-"));
  if (slow) await sleep(Number(slow.slice(5)));
  try {
    if (path.startsWith(LIBRARY_PATH)) libraryService(req, res, path, flags);
    else if (path.startsWith(ENGINE_PATH)) {
      req.url = path;
      res.setHeader("access-control-allow-origin", "*");
      flagsHere.run(flags, () => engineService(req, res));
    }
    else if (path.startsWith("/v1/")) await api(req, res, path.replace(/\/$/, ""), url, flags);
    else staticFile(res, path);
  } catch (e) {
    fail(res, 500, "internal", String(e));
  }
});

server.listen(PORT, () => {
  console.log(`mock engine on http://localhost:${PORT} · ${runs.size} runs · /x/<flags>/v1/... for states`);
  void liveLoop();
});

