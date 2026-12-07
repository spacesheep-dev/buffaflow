// `graph-engine dev`: the HTTP API from contract.ts over a local engine, plus the runs UI's static files.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import {
  ConflictError, HTTP_PREFIX, type EngineApi, type Graph, type Json, type ListRunsQuery, type NodeTypeInfo, type RunStatus, type SettingsView,
  type Signal, type TraceContext, type WorkflowSummary,
} from "@graph-engine/core";
import { checkGraph } from "@graph-engine/core";
import { newSignalId } from "./util.ts";
import { WORKFLOW_ID, type WorkflowFolder } from "./workflows.ts";

export interface ServeOptions {
  engine: EngineApi;
  /** Before a run starts: stand-in hosts learn its graph's node types (and the dev server picks the workflow's fixtures). */
  beforeStart?: (graph: Graph, workflow?: string) => void;
  /** Before a call that carries a run on (signal, cancel, retry, reset): its host learns its graph. */
  beforeChange?: (run: string) => Promise<void>;
  /** The runs UI's built files; a placeholder page when missing. */
  uiDir?: string;
  /** Default scope for runs started without one. */
  scope?: string;
  /** The workflows and node types routes; without it they are 404, as on the Worker. */
  library?: Library;
  /** GET /v1/settings; 404 without it. */
  settings?: () => SettingsView;
}

/** Graphs kept in a folder, and the node types they can use. */
export interface Library {
  workflows: WorkflowFolder;
  /** Every node type a graph can use here. */
  nodeTypes(): NodeTypeInfo[];
  /** Node types for checking this graph (a stand-in host learns the graph's own first, as it does when a run starts). */
  typesFor(graph: Graph, workflow?: string): (name: string) => NodeTypeInfo | undefined;
}

/** An error with an HTTP status: {error: {code, message}}. */
export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const STATUSES: RunStatus[] = ["running", "waiting", "done", "failed", "cancelled"];

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

export function createApiServer(opts: ServeOptions): Server {
  return createServer((req, res) => {
    handle(opts, req, res).catch((e: unknown) => sendError(res, e));
  });
}

async function handle(opts: ServeOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return;
  }
  if (url.pathname === HTTP_PREFIX || url.pathname.startsWith(HTTP_PREFIX + "/")) {
    await api(opts, req, res, url);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(404, "not_found", `no ${req.method} ${url.pathname}`);
  serveStatic(opts.uiDir, url.pathname, res);
}

async function api(opts: ServeOptions, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const { engine } = opts;
  const parts = url.pathname.slice(HTTP_PREFIX.length).split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method ?? "GET";
  const param = (p: string, i: number) =>
    i === 1 && parts[0] === "runs" ? ":run" : i === 1 && parts[0] === "workflows" ? ":id" : i === 3 && parts[2] === "payload" ? ":seq" : p;
  const route = `${method} /${parts.map(param).join("/")}`;
  const run = parts[1] ?? "";
  const q = url.searchParams;

  switch (route) {
    case "GET /runs": {
      const query: ListRunsQuery = {};
      for (const key of ["scope", "workflow", "cursor"] as const) {
        const v = q.get(key);
        if (v !== null) query[key] = v;
      }
      const status = q.get("status");
      if (status) {
        const list = status.split(",").filter(Boolean);
        const bad = list.find((s) => !STATUSES.includes(s as RunStatus));
        if (bad) throw new HttpError(400, "invalid", `status "${bad}" isn't one of ${STATUSES.join(", ")}`);
        query.status = list as RunStatus[];
      }
      if (q.has("before")) query.before = int(q.get("before"), "before");
      if (q.has("limit")) query.limit = int(q.get("limit"), "limit");
      if (q.get("failedFirst") === "1" || q.get("failedFirst") === "true") query.failedFirst = true;
      return sendJson(res, 200, await engine.listRuns(query));
    }
    case "POST /runs": {
      const body = (await readJson(req)) as { scope?: string; workflow?: string; graph?: Graph; input?: Json; startKey?: string; actor?: Json; trace?: TraceContext };
      if (!body.graph || !Array.isArray(body.graph.nodes)) throw new HttpError(400, "invalid", "body needs a graph");
      opts.beforeStart?.(body.graph, typeof body.workflow === "string" ? body.workflow : undefined);
      const started = await engine.start({ ...body, scope: body.scope ?? opts.scope ?? "local", graph: body.graph, ...traceOf(req, body) });
      return sendJson(res, 200, started);
    }
    case "GET /runs/:run": {
      const view = await engine.getRun(run);
      if (!view) throw notFound(run);
      return sendJson(res, 200, view);
    }
    case "GET /runs/:run/events": {
      await mustExist(engine, run);
      const after = q.has("after") ? int(q.get("after"), "after") : undefined;
      const limit = q.has("limit") ? int(q.get("limit"), "limit") : undefined;
      return sendJson(res, 200, { events: await engine.listRunEvents(run, after, limit) });
    }
    case "GET /runs/:run/payload/:seq": {
      await mustExist(engine, run);
      return sendJson(res, 200, await engine.getPayload(run, int(parts[3] ?? "", "seq")));
    }
    case "GET /runs/:run/watch":
      await mustExist(engine, run);
      return watch(engine, run, q.has("after") ? int(q.get("after"), "after") : undefined, req, res);
    case "GET /runs/:run/journal": {
      await mustExist(engine, run);
      // A page at a time, each once the socket took the one before: a long journal is never held whole.
      res.writeHead(200, {
        "content-type": "application/x-ndjson",
        "content-disposition": `attachment; filename="${run}.jsonl"`,
      });
      try {
        for await (const page of engine.exportJournalPages(run)) {
          if (!res.write(page.endsWith("\n") ? page : page + "\n")) await new Promise<void>((go) => res.once("drain", go));
        }
        res.end();
      } catch (err) {
        res.destroy(err as Error); // the headers are sent: the reader sees a cut-off answer, not a short journal
      }
      return;
    }
    case "POST /runs/:run/signal": {
      await changing(opts, run);
      const body = (await readJson(req)) as Partial<Signal>;
      if (!body.name) throw new HttpError(400, "invalid", "a signal needs a name");
      const signal: Signal = { id: body.id ?? newSignalId(), name: body.name };
      if (body.payload !== undefined) signal.payload = body.payload;
      await engine.signal(run, signal);
      return sendJson(res, 200, { ok: true, id: signal.id });
    }
    case "POST /runs/:run/cancel": {
      await changing(opts, run);
      const body = (await readJson(req)) as { reason?: string; actor?: Json };
      await engine.cancel(run, body.reason ?? "cancelled", body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "POST /runs/:run/retry": {
      await changing(opts, run);
      const body = (await readJson(req)) as { step?: string; actor?: Json };
      if (!body.step) throw new HttpError(400, "invalid", "retry needs a step");
      await engine.retryStep(run, body.step, body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "POST /runs/:run/reset": {
      await changing(opts, run);
      const body = (await readJson(req)) as { node?: string; actor?: Json };
      if (!body.node) throw new HttpError(400, "invalid", "reset needs a node");
      await engine.resetToNode(run, body.node, body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "GET /node-types":
      return sendJson(res, 200, { types: library(opts, route).nodeTypes() });
    case "GET /workflows": {
      const { workflows } = library(opts, route);
      const scope = q.get("scope") ?? undefined;
      const list: WorkflowSummary[] = [];
      for (const id of workflows.ids()) {
        let summary: WorkflowSummary;
        try {
          const w = workflows.read(id);
          if (!w) continue; // gone since the folder was listed
          summary = { id, nodes: Array.isArray(w.graph?.nodes) ? w.graph.nodes.length : 0, updatedAt: w.updatedAt };
          const name = (w.graph as { name?: unknown } | null)?.name;
          if (typeof name === "string" && name) summary.name = name;
        } catch {
          continue; // a file that isn't JSON: GET /workflows/:id says why
        }
        const { runs } = await engine.listRuns({ workflow: id, limit: 1, ...(scope ? { scope } : {}) });
        const last = runs[0];
        if (last) summary.lastRun = { run: last.run, status: last.status, startedAt: last.startedAt };
        list.push(summary);
      }
      return sendJson(res, 200, { workflows: list });
    }
    case "GET /workflows/:id": {
      const w = library(opts, route).workflows.read(workflowId(run));
      if (!w) throw new HttpError(404, "not_found", `no workflow ${run}`);
      return sendJson(res, 200, w);
    }
    case "PUT /workflows/:id": {
      const lib = library(opts, route);
      const id = workflowId(run);
      const graph = graphIn(await readJson(req));
      const updatedAt = lib.workflows.write(id, graph);
      return sendJson(res, 200, { id, updatedAt, problems: checkGraph(graph, lib.typesFor(graph, id)) });
    }
    case "POST /graphs/check": {
      const lib = library(opts, route);
      const graph = graphIn(await readJson(req));
      return sendJson(res, 200, { problems: checkGraph(graph, lib.typesFor(graph)) });
    }
    case "GET /settings":
      if (!opts.settings) throw new HttpError(404, "not_found", `no route ${route}`);
      return sendJson(res, 200, opts.settings());
    default:
      throw new HttpError(404, "not_found", `no route ${method} ${url.pathname}`);
  }
}

async function watch(engine: EngineApi, run: string, after: number | undefined, req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(": watching " + run + "\n\n");
  const iterator = engine.watchRun(run, after)[Symbol.asyncIterator]();
  let closed = false;
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => {
    closed = true;
    clearInterval(ping);
    void iterator.return?.();
  });
  try {
    while (!closed) {
      const next = await iterator.next();
      if (next.done || closed) break;
      res.write(`id: ${next.value.seq}\ndata: ${JSON.stringify(next.value)}\n\n`);
    }
  } finally {
    clearInterval(ping);
    if (!res.writableEnded) res.end();
  }
}

function serveStatic(uiDir: string | undefined, pathname: string, res: ServerResponse): void {
  const root = uiDir ? resolve(uiDir) : undefined;
  if (root && existsSync(join(root, "index.html"))) {
    const wanted = normalize(join(root, decodeURIComponent(pathname)));
    const inside = wanted === root || wanted.startsWith(root + sep);
    let file = inside && existsSync(wanted) && statSync(wanted).isFile() ? wanted : undefined;
    // A path the UI routes itself (/runs/run_…) gets its index.html; a missing asset is a 404.
    if (!file && !extname(pathname)) file = join(root, "index.html");
    if (!file) throw new HttpError(404, "not_found", `no file ${pathname}`);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
    return;
  }
  if (pathname !== "/" && pathname !== "/index.html") throw new HttpError(404, "not_found", `no file ${pathname}`);
  res.writeHead(200, { "content-type": MIME[".html"] });
  res.end(PLACEHOLDER);
}

const PLACEHOLDER = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>graph-engine dev</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}
code{background:#f2f2f2;padding:.1em .3em;border-radius:3px}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}code{background:#222}}</style>
</head><body>
<h1>graph-engine dev</h1>
<p>The API is up. The runs UI isn't built yet: run <code>pnpm --filter @graph-engine/ui build</code>, then reload.</p>
<p>Meanwhile: <a href="/v1/runs?failedFirst=1">/v1/runs</a></p>
<ul id="runs"></ul>
<script>
fetch('/v1/runs?failedFirst=1').then(r=>r.json()).then(({runs})=>{
  const ul=document.getElementById('runs');
  for(const r of runs){const li=document.createElement('li');const a=document.createElement('a');
    a.href='/v1/runs/'+r.run;a.textContent=r.run+' '+r.status+(r.summary?': '+r.summary:'');li.append(a);ul.append(li);}
});
</script>
</body></html>
`;

async function mustExist(engine: EngineApi, run: string): Promise<void> {
  if (!(await engine.getRun(run))) throw notFound(run);
}

async function changing(opts: ServeOptions, run: string): Promise<void> {
  await mustExist(opts.engine, run);
  await opts.beforeChange?.(run);
}

function library(opts: ServeOptions, route: string): Library {
  if (!opts.library) throw new HttpError(404, "not_found", `no route ${route}`);
  return opts.library;
}

function workflowId(id: string): string {
  if (!WORKFLOW_ID.test(id)) throw new HttpError(400, "invalid", `workflow id ${JSON.stringify(id)} must match ${WORKFLOW_ID.source}`);
  return id;
}

/** A body's graph: any object is saved and checked (its problems say what's wrong); anything else is a 400. */
function graphIn(body: unknown): Graph {
  const graph = (body as { graph?: unknown } | null)?.graph;
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) throw new HttpError(400, "invalid", "body needs a graph");
  return graph as Graph;
}

const notFound = (run: string) => new HttpError(404, "not_found", `no run ${run}`);

function int(text: string | null, name: string): number {
  const n = Number(text);
  if (text === null || text === "" || !Number.isInteger(n)) throw new HttpError(400, "invalid", `${name} must be a whole number`);
  return n;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 10 * 1024 * 1024) throw new HttpError(400, "invalid", "body over 10 MB");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid", "body isn't JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Engine errors to HTTP: a status and code the error carries, a ConflictError is 409, anything else 500. */
export function toHttpError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof ConflictError) return new HttpError(409, "conflict", e.message);
  const err = e as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof err?.message === "string" ? err.message : String(e);
  if (typeof err?.status === "number" && [400, 404, 409].includes(err.status)) {
    return new HttpError(err.status, typeof err.code === "string" ? err.code : "error", message);
  }
  const byCode: Record<string, number> = { not_found: 404, invalid: 400, invalid_argument: 400, conflict: 409, failed_precondition: 409 };
  if (typeof err?.code === "string" && byCode[err.code]) return new HttpError(byCode[err.code]!, err.code, message);
  return new HttpError(500, "internal", message);
}

function sendError(res: ServerResponse, e: unknown): void {
  const err = toHttpError(e);
  if (err.status === 500) console.error(e);
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, err.status, { error: { code: err.code, message: err.message } });
}

/** The caller's W3C trace context, from the body or the traceparent header: the run's trace becomes a child of it. */
function traceOf(req: IncomingMessage, body: { trace?: TraceContext }): { trace?: TraceContext } {
  if (body.trace) return { trace: body.trace };
  const traceparent = req.headers.traceparent;
  if (typeof traceparent !== "string") return {};
  const tracestate = req.headers.tracestate;
  return { trace: typeof tracestate === "string" ? { traceparent, tracestate } : { traceparent } };
}
