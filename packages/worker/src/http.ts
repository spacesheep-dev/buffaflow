import { HTTP_PREFIX } from "@graph-engine/core";
import type { EngineApi, Json, ListRunsQuery, RunStatus, Signal, TraceContext } from "@graph-engine/core";

/** What the routes call: the Engine entrypoint's methods, with watchRun as a byte stream of JSON lines. */
export type HttpApi = Omit<EngineApi, "watchRun" | "wake"> & {
  watchRun(run: string, afterSeq?: number): Promise<ReadableStream<Uint8Array>>;
};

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

/**
 * The runs UI's routes (contract.ts), served the same as the RPC calls. Reached only through the service binding:
 * Spacesheep checks access and proxies them.
 */
export async function serveHttp(req: Request, api: HttpApi): Promise<Response> {
  try {
    return await route(req, api);
  } catch (err) {
    const e = toHttpError(err);
    if (e.status >= 500) console.error(err);
    return json({ error: { code: e.code, message: e.message } }, e.status);
  }
}

async function route(req: Request, api: HttpApi): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith(HTTP_PREFIX + "/")) throw new HttpError(404, "not_found", `no route ${url.pathname}`);
  const parts = url.pathname.slice(HTTP_PREFIX.length + 1).split("/").map(decodeURIComponent);
  const q = url.searchParams;
  const m = req.method;

  if (parts[0] !== "runs") throw new HttpError(404, "not_found", `no route ${url.pathname}`);

  if (parts.length === 1) {
    if (m === "GET") return json(await api.listRuns(listQuery(q)));
    if (m === "POST") {
      const body = await readJson<{ scope?: string; workflow?: string; graph?: unknown; input?: Json; startKey?: string; actor?: Json; trace?: TraceContext }>(req);
      if (typeof body.scope !== "string" || !body.scope) throw bad("scope is required");
      if (!body.graph || typeof body.graph !== "object") throw bad("graph is required");
      // The caller's W3C trace context: the run's trace becomes a child of it.
      const traceparent = req.headers.get("traceparent");
      if (!body.trace && traceparent) body.trace = { traceparent, ...(req.headers.get("tracestate") ? { tracestate: req.headers.get("tracestate")! } : {}) };
      return json(await api.start(body as Parameters<EngineApi["start"]>[0]));
    }
    throw methodNotAllowed(m);
  }

  const run = parts[1]!;
  const what = parts[2];

  if (parts.length === 2) {
    if (m !== "GET") throw methodNotAllowed(m);
    const view = await api.getRun(run);
    if (!view) throw new HttpError(404, "not_found", `no run ${run}`);
    return json(view);
  }

  if (m === "GET" && parts.length === 3 && what === "events") {
    return json({ events: await api.listRunEvents(run, num(q, "after"), num(q, "limit")) });
  }
  if (m === "GET" && parts.length === 4 && what === "payload") {
    const seq = Number(parts[3]);
    if (!Number.isInteger(seq) || seq < 1) throw bad("seq must be a positive integer");
    return json(await api.getPayload(run, seq));
  }
  if (m === "GET" && parts.length === 3 && what === "watch") {
    const lastId = req.headers.get("Last-Event-ID");
    const after = lastId !== null && lastId !== "" ? Number(lastId) : num(q, "after");
    return sse(await api.watchRun(run, after));
  }
  if (m === "GET" && parts.length === 3 && what === "journal") {
    // Streamed a page at a time. The first page is read before the answer starts, so a missing run is still a 404.
    const pages = api.exportJournalPages(run)[Symbol.asyncIterator]();
    const first = await pages.next();
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (first.done) c.close();
        else c.enqueue(enc.encode(first.value));
      },
      async pull(c) {
        try {
          const next = await pages.next();
          if (next.done) c.close();
          else c.enqueue(enc.encode(next.value));
        } catch (err) {
          c.error(err);
        }
      },
      async cancel() {
        await pages.return?.();
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
  }
  if (m === "POST" && parts.length === 3) {
    const body = await readJson<Record<string, unknown>>(req);
    switch (what) {
      case "signal": {
        if (typeof body.id !== "string" || typeof body.name !== "string") throw bad("a signal needs id and name");
        await api.signal(run, body as unknown as Signal);
        return json({});
      }
      case "cancel":
        await api.cancel(run, typeof body.reason === "string" ? body.reason : "", body.actor as Json | undefined);
        return json({});
      case "retry":
        if (typeof body.step !== "string") throw bad("step is required");
        await api.retryStep(run, body.step, body.actor as Json | undefined);
        return json({});
      case "reset":
        if (typeof body.node !== "string") throw bad("node is required");
        await api.resetToNode(run, body.node, body.actor as Json | undefined);
        return json({});
    }
  }
  throw new HttpError(404, "not_found", `no route ${m} ${url.pathname}`);
}

function listQuery(q: URLSearchParams): ListRunsQuery {
  const out: ListRunsQuery = {};
  const scope = q.get("scope");
  if (!scope) throw bad("scope is required");
  out.scope = scope;
  const workflow = q.get("workflow");
  if (workflow !== null) out.workflow = workflow;
  const status = q.get("status");
  if (status) {
    const list = status.split(",").filter(Boolean);
    for (const s of list) if (!STATUSES.includes(s as RunStatus)) throw bad(`unknown status ${s}`);
    out.status = list as RunStatus[];
  }
  const before = num(q, "before");
  if (before !== undefined) out.before = before;
  const limit = num(q, "limit");
  if (limit !== undefined) out.limit = limit;
  const cursor = q.get("cursor");
  if (cursor) out.cursor = cursor;
  const ff = q.get("failedFirst");
  if (ff === "1" || ff === "true") out.failedFirst = true;
  return out;
}

/** JSON lines in, Server-Sent Events out: `id: <seq>` so a reconnect sends Last-Event-ID. */
function sse(lines: ReadableStream<Uint8Array>): Response {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = "";
  const body = lines.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(": watching\n\n"));
      },
      transform(chunk, c) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const seq = (JSON.parse(line) as { seq: number }).seq;
          c.enqueue(enc.encode(`id: ${seq}\ndata: ${line}\n\n`));
        }
      },
    }),
  );
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  });
}

function num(q: URLSearchParams, k: string): number | undefined {
  const v = q.get(k);
  if (v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`${k} must be a number`);
  return n;
}

async function readJson<T>(req: Request): Promise<T> {
  try {
    const v = (await req.json()) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as T;
  } catch {
    throw bad("the body must be a JSON object");
  }
}

function json(v: unknown, status = 200): Response {
  return new Response(JSON.stringify(v ?? null), { status, headers: { "content-type": "application/json" } });
}

function bad(message: string): HttpError {
  return new HttpError(400, "bad_request", message);
}

function methodNotAllowed(m: string): HttpError {
  return new HttpError(404, "not_found", `no ${m} here`);
}

/**
 * Errors from the engine come back over RPC with their name and message only. Name first, then the message's words.
 */
export function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const e = err instanceof Error ? err : new Error(String(err));
  const text = `${e.name}: ${e.message}`;
  if (/ConflictError|\bconflict/i.test(text)) return new HttpError(409, "conflict", e.message);
  if (/NotFound|not found|no such run|unknown run/i.test(text)) return new HttpError(404, "not_found", e.message);
  if (/BadRequest|ValidationError|invalid|required|unknown (node|step|type)|bad cursor|TypeError: .*JSON/i.test(text)) {
    return new HttpError(400, "bad_request", e.message);
  }
  return new HttpError(500, "internal", e.message);
}
