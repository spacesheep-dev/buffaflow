// `buffaflow dev`: the HTTP API from contract.ts over a local engine, plus the runs UI's static files.
// EngineService (engine-connect.ts) and LibraryService (connect.ts) are served over Connect beside it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import {
  BODY_MAX, HTTP_PREFIX, TooLargeError, TooManyWatchersError, WATCHERS_PER_RUN_MAX, cancelBody, checkGraph, errorAnswer, graphShape, parseBody, pathParts, resetBody,
  retryBody, signalRequest, startRequest, traceContext, wholeNumber,
  type EngineApi, type Graph, type GraphProblem, type ListRunsQuery, type NodeTypeInfo, type RunStatus, type SettingsView, type Signal, type WorkflowSummary,
} from "@buffaflow/core";
import type { ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { isConnectPath } from "@buffaflow/connect";
import { libraryRoutes } from "./connect.ts";
import { devEngineRoutes } from "./engine-connect.ts";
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
  /** More Connect services beside EngineService (the library's), on the same router and under the same access check. */
  connectRoutes?: (router: ConnectRouter) => void;
  /**
   * Answer only this machine's pages (default true): a request whose Origin or Host isn't localhost is refused, so
   * a web page elsewhere can't start or read runs through the developer's browser. False for a host that checks
   * access itself.
   */
  localOnly?: boolean;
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

/** What one server keeps between requests. */
interface Serving {
  /** Open live views, by run. */
  watching: Map<string, number>;
  /** The Connect services (proto/buffaflow/v1): EngineService, and whatever opts.connectRoutes adds. */
  connect: (req: IncomingMessage, res: ServerResponse) => void;
}

export function createApiServer(opts: ServeOptions): Server {
  const watching = new Map<string, number>();
  const serving: Serving = {
    watching,
    connect: connectNodeAdapter({
      routes(router) {
        devEngineRoutes(opts, watching)(router);
        libraryRoutes(opts)(router);
        opts.connectRoutes?.(router);
      },
    }),
  };
  const server = createServer((req, res) => {
    handle(opts, serving, req, res).catch((e: unknown) => sendError(req, res, e));
  });
  // A request's headers and body must arrive in this long: a client that trickles bytes doesn't hold a socket open.
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  return server;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Is this Origin ("http://localhost:5173") or Host ("127.0.0.1:7420") header this machine's? */
function isLocal(header: string, isOrigin: boolean): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(isOrigin ? header : `http://${header}`).hostname);
  } catch {
    return false;
  }
}

async function handle(opts: ServeOptions, serving: Serving, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "invalid", "path: isn't a URL path");
  }
  const origin = req.headers.origin;
  if (opts.localOnly !== false) {
    // A page on another site (or a name pointed at 127.0.0.1) must not reach a server that starts runs.
    if (origin !== undefined && !isLocal(origin, true)) throw new HttpError(403, "forbidden", "origin: this server answers only pages on this machine");
    if (req.headers.host !== undefined && !isLocal(req.headers.host, false)) throw new HttpError(403, "forbidden", "host: this server answers only to localhost");
    if (origin !== undefined) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
  } else res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "content-type, connect-protocol-version, connect-timeout-ms, x-user-agent, traceparent, tracestate",
    });
    res.end();
    return;
  }
  if (isConnectPath(url.pathname)) {
    serving.connect(req, res);
    return;
  }
  if (url.pathname === HTTP_PREFIX || url.pathname.startsWith(HTTP_PREFIX + "/")) {
    await api(opts, serving, req, res, url);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(404, "not_found", `no ${req.method} ${url.pathname}`);
  serveStatic(opts.uiDir, url.pathname, res);
}

async function api(opts: ServeOptions, serving: Serving, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const { engine } = opts;
  const parts = pathParts(url.pathname.slice(HTTP_PREFIX.length));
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
        if (bad) throw new HttpError(400, "invalid", `status: ${JSON.stringify(bad.slice(0, 40))} isn't one of ${STATUSES.join(", ")}`);
        query.status = list as RunStatus[];
      }
      const before = wholeNumber(q.get("before"), "before");
      if (before !== undefined) query.before = before;
      const limit = wholeNumber(q.get("limit"), "limit", 1);
      if (limit !== undefined) query.limit = limit;
      if (q.get("failedFirst") === "1" || q.get("failedFirst") === "true") query.failedFirst = true;
      // order=waiting and waitingOn=answer,event: what they may be is the engine's to say (checkListQuery)
      if (q.get("order")) query.order = q.get("order") as "waiting";
      if (q.get("waitingOn")) query.waitingOn = q.get("waitingOn")!.split(",").filter(Boolean) as NonNullable<ListRunsQuery["waitingOn"]>;
      return sendJson(res, 200, await engine.listRuns(query));
    }
    case "POST /runs": {
      const start = startRequest(await readBody(req, BODY_MAX.start), opts.scope ?? "local");
      // The caller's W3C trace context, from the body or the traceparent header (a malformed header is ignored).
      if (!start.trace) {
        const trace = traceContext(req.headers.traceparent, req.headers.tracestate);
        if (trace) start.trace = trace;
      }
      opts.beforeStart?.(start.graph, start.workflow);
      return sendJson(res, 200, await engine.start(start));
    }
    case "GET /runs/:run": {
      const view = await engine.getRun(run);
      if (!view) throw notFound(run);
      return sendJson(res, 200, view);
    }
    case "GET /runs/:run/events": {
      await mustExist(engine, run);
      return sendJson(res, 200, { events: await engine.listRunEvents(run, wholeNumber(q.get("after"), "after"), wholeNumber(q.get("limit"), "limit", 1)) });
    }
    case "GET /runs/:run/payload/:seq": {
      await mustExist(engine, run);
      const seq = wholeNumber(parts[3], "seq", 1);
      if (seq === undefined) throw new HttpError(400, "invalid", "seq: is required");
      return sendJson(res, 200, await engine.getPayload(run, seq));
    }
    case "GET /runs/:run/watch": {
      await mustExist(engine, run);
      // A reconnecting EventSource sends the last id it saw; one that isn't a number is ignored.
      const lastId = req.headers["last-event-id"];
      const after = typeof lastId === "string" && /^\d{1,15}$/.test(lastId) ? Number(lastId) : wholeNumber(q.get("after"), "after");
      return watch(engine, serving, run, after, req, res);
    }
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
      // The body first: a body that is too big or malformed is refused before the run is looked at.
      // The sender's id is required, as on the Worker and over Connect: it is what makes a resend safe.
      const signal: Signal = signalRequest(await readBody(req, BODY_MAX.signal));
      await changing(opts, run);
      await engine.signal(run, signal);
      return sendJson(res, 200, { ok: true, id: signal.id });
    }
    case "POST /runs/:run/cancel": {
      const body = cancelBody(await readBody(req, BODY_MAX.change));
      await changing(opts, run);
      await engine.cancel(run, body.reason ?? "cancelled", body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "POST /runs/:run/retry": {
      const body = retryBody(await readBody(req, BODY_MAX.change));
      await changing(opts, run);
      await engine.retryStep(run, body.step, body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "POST /runs/:run/reset": {
      const body = resetBody(await readBody(req, BODY_MAX.change));
      await changing(opts, run);
      await engine.resetToNode(run, body.node, body.actor);
      return sendJson(res, 200, { ok: true });
    }
    case "GET /node-types":
      return sendJson(res, 200, { types: library(opts, route).nodeTypes() });
    case "GET /workflows":
      return sendJson(res, 200, {
        workflows: await workflowSummaries(engine, library(opts, route), q.get("scope") ?? undefined, q.get("includeArchived") === "1" || q.get("includeArchived") === "true"),
      });
    case "GET /workflows/:id": {
      const w = library(opts, route).workflows.read(workflowId(run));
      if (!w) throw new HttpError(404, "not_found", `no workflow ${run}`);
      return sendJson(res, 200, w);
    }
    case "PUT /workflows/:id": {
      const lib = library(opts, route);
      const id = workflowId(run);
      const body = await readBody(req, BODY_MAX.graph);
      return sendJson(res, 200, saveWorkflow(lib, id, graphIn(body), workflowName(body.name)));
    }
    case "POST /workflows/:id/archive": {
      const lib = library(opts, route);
      const id = workflowId(run);
      const body = await readBody(req, BODY_MAX.change);
      if (typeof body.archived !== "boolean") throw new HttpError(400, "invalid", "archived: must be true or false");
      return sendJson(res, 200, archiveWorkflow(lib, id, body.archived));
    }
    case "POST /graphs/check": {
      const lib = library(opts, route);
      const graph = graphIn(await readBody(req, BODY_MAX.graph));
      return sendJson(res, 200, { problems: checkGraph(graph, lib.typesFor(graph)) });
    }
    case "GET /settings":
      if (!opts.settings) throw new HttpError(404, "not_found", `no route ${route}`);
      return sendJson(res, 200, opts.settings());
    default:
      throw new HttpError(404, "not_found", `no route ${method} ${url.pathname}`);
  }
}

/**
 * A run's entries as Server-Sent Events. Pulled, not pushed: the next entry is read from the engine only once the
 * socket took the one before, so a slow reader costs its own socket's buffer and nothing more. The engine's
 * watchRun reads the store outside the run's lock, so a reader that stops holds up no step.
 */
async function watch(engine: EngineApi, serving: Serving, run: string, after: number | undefined, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const open = serving.watching.get(run) ?? 0;
  if (open >= WATCHERS_PER_RUN_MAX) throw new TooManyWatchersError(run);
  serving.watching.set(run, open + 1);
  const iterator = engine.watchRun(run, after)[Symbol.asyncIterator]();
  let closed = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    const left = (serving.watching.get(run) ?? 1) - 1;
    if (left > 0) serving.watching.set(run, left);
    else serving.watching.delete(run);
    void iterator.return?.();
  };
  res.on("close", close);
  /** Write, and wait for the socket when it is full (or gone). */
  const write = (text: string): Promise<void> | undefined =>
    res.write(text) ? undefined : new Promise<void>((go) => {
      const done = (): void => {
        res.off("drain", done);
        res.off("close", done);
        go();
      };
      res.once("drain", done);
      res.once("close", done);
    });
  try {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    await write(": watching " + run + "\n\n");
    // A ping only when the socket has room: a reader that stopped gets nothing more queued for it.
    ping = setInterval(() => {
      if (!res.writableNeedDrain && !closed) res.write(": ping\n\n");
    }, 15_000);
    while (!closed) {
      const next = await iterator.next();
      if (next.done || closed) break;
      await write(`id: ${next.value.seq}\ndata: ${JSON.stringify(next.value)}\n\n`);
    }
  } finally {
    close();
    if (!res.writableEnded) res.end();
  }
}

function serveStatic(uiDir: string | undefined, pathname: string, res: ServerResponse): void {
  const root = uiDir ? resolve(uiDir) : undefined;
  if (root && existsSync(join(root, "index.html"))) {
    const wanted = normalize(join(root, pathParts(pathname).join(sep)));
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
<title>buffaflow dev</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}
code{background:#f2f2f2;padding:.1em .3em;border-radius:3px}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}code{background:#222}}</style>
</head><body>
<h1>buffaflow dev</h1>
<p>The API is up. The runs UI isn't built yet: run <code>pnpm --filter @buffaflow/ui build</code>, then reload.</p>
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

/**
 * Every workflow in the folder, with its newest run; archived ones only when asked. A file that isn't JSON is left
 * out: GET /workflows/:id says why.
 */
export async function workflowSummaries(engine: EngineApi, lib: Library, scope?: string, includeArchived = false): Promise<WorkflowSummary[]> {
  const list: WorkflowSummary[] = [];
  for (const id of lib.workflows.ids()) {
    let summary: WorkflowSummary;
    try {
      const w = lib.workflows.read(id);
      if (!w) continue; // gone since the folder was listed
      summary = { id, nodes: Array.isArray(w.graph?.nodes) ? w.graph.nodes.length : 0, updatedAt: w.updatedAt };
      if (w.name) summary.name = w.name;
      if (w.archivedAt) {
        if (!includeArchived) continue;
        summary.archivedAt = w.archivedAt;
      }
    } catch {
      continue;
    }
    const { runs } = await engine.listRuns({ workflow: id, limit: 1, ...(scope ? { scope } : {}) });
    const last = runs[0];
    if (last) summary.lastRun = { run: last.run, status: last.status, startedAt: last.startedAt };
    list.push(summary);
  }
  return list;
}

/** Saved even with problems; the answer lists them. No name (or an empty one) keeps the name the workflow has. */
export function saveWorkflow(lib: Library, id: string, graph: Graph, name?: string): { id: string; updatedAt: number; problems: GraphProblem[] } {
  const updatedAt = lib.workflows.write(id, graph, name);
  return { id, updatedAt, problems: checkGraph(graph, lib.typesFor(graph, id)) };
}

/** Archive a workflow or restore it. The dev library has no trigger rules, so there is nothing to pause. */
export function archiveWorkflow(lib: Library, id: string, archived: boolean): { id: string; archivedAt?: number } {
  const w = lib.workflows.archive(id, archived);
  if (!w) throw new HttpError(404, "not_found", `no workflow ${id}`);
  return { id, ...(w.archivedAt ? { archivedAt: w.archivedAt } : {}) };
}

export function library(opts: ServeOptions, route: string): Library {
  if (!opts.library) throw new HttpError(404, "not_found", `no route ${route}`);
  return opts.library;
}

/** The longest display name a workflow may have, in characters, after trimming. */
export const WORKFLOW_NAME_MAX = 200;

/**
 * A save's display name: trimmed, and undefined when empty (a save without a name keeps the one it has). One longer
 * than WORKFLOW_NAME_MAX is refused, not cut short, so nobody loses words without knowing.
 */
export function workflowName(name: unknown): string | undefined {
  if (name === undefined) return undefined;
  if (typeof name !== "string") throw new HttpError(400, "invalid", "name: must be a string");
  const trimmed = name.trim();
  const n = [...trimmed].length;
  if (n > WORKFLOW_NAME_MAX) throw new HttpError(400, "invalid", `name: is ${n} characters long; the most is ${WORKFLOW_NAME_MAX}`);
  return trimmed || undefined;
}

export function workflowId(id: string): string {
  if (!WORKFLOW_ID.test(id)) throw new HttpError(400, "invalid", `workflow id ${JSON.stringify(id)} must match ${WORKFLOW_ID.source}`);
  return id;
}

/**
 * A body's graph. One with the right shape is saved and checked whatever is in it (its problems say what's wrong);
 * one the engine couldn't even read (a node that isn't an object, wires that aren't a list) is a 400 naming the place.
 */
function graphIn(body: Record<string, unknown>): Graph {
  return graphShape(body.graph, "graph");
}

const notFound = (run: string) => new HttpError(404, "not_found", `no run ${run}`);

/**
 * The body's JSON object, read up to `limit` bytes. Past it the answer is 413 and no more is read: a declared
 * length over the limit is refused before a byte is read, and a body sent in chunks as soon as it passes.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"] ?? "") > limit) return Promise.reject(new TooLargeError(limit));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onGone);
      req.off("close", onGone);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        stop();
        req.pause();
        reject(new TooLargeError(limit));
      } else chunks.push(chunk);
    };
    const onEnd = (): void => {
      stop();
      try {
        resolve(parseBody(Buffer.concat(chunks)));
      } catch (e) {
        reject(e as Error);
      }
    };
    const onGone = (): void => {
      stop();
      reject(new HttpError(400, "invalid", "body: the request was cut off"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onGone);
    req.on("close", onGone);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Any error as {error: {code, message}}: never a stack trace. A 500 goes to the console too. */
function sendError(req: IncomingMessage, res: ServerResponse, e: unknown): void {
  const err = errorAnswer(e);
  if (err.status >= 500) console.error(e);
  if (res.headersSent) {
    // Part of an answer is out already (a stream): cut it, so the reader doesn't take it for a whole one.
    res.destroy();
    return;
  }
  const answer = (): void => sendJson(res, err.status, { error: { code: err.code, message: err.message } });
  if (req.complete) return answer();
  // The request's body is still coming (too big, or refused before it was read). A client in the middle of sending
  // reads no answer until it has finished, and gets a broken pipe if the socket closes under it. So what is left
  // is thrown away as it arrives, 16 MB and 5 s at most, then the answer goes out and the connection closes.
  res.setHeader("connection", "close");
  let thrown = 0;
  let answered = false;
  const finish = (whole: boolean): void => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    req.off("data", onData);
    if (!whole) res.once("finish", () => req.destroy());
    if (!res.destroyed) answer();
  };
  const onData = (c: Buffer): void => {
    thrown += c.length;
    if (thrown > 16 * 1024 * 1024) finish(false);
  };
  const timer = setTimeout(() => finish(false), 5_000);
  req.on("data", onData);
  req.once("end", () => finish(true));
  req.once("close", () => finish(false));
  req.resume();
}
