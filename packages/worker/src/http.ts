import {
  BODY_MAX, HTTP_PREFIX, TooLargeError, cancelBody, errorAnswer, parseBody, pathParts, resetBody, retryBody, signalRequest, startRequest, traceContext, wholeNumber,
} from "@buffaflow/core";
import type { EngineApi, ListRunsQuery, RunStatus } from "@buffaflow/core";

/** What the routes call: the Engine entrypoint's methods, with watchRun as a byte stream of JSON lines. */
export type HttpApi = Omit<EngineApi, "watchRun" | "wake"> & {
  watchRun(run: string, afterSeq?: number): Promise<ReadableStream<Uint8Array>>;
};

/** An error with its HTTP status. `code` crosses RPC with it. */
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
    const e = errorAnswer(err);
    // A 500 is ours, not the caller's: they get no internals (the log has them).
    if (e.status >= 500) console.error(err);
    return json({ error: { code: e.code, message: e.status >= 500 ? "internal error" : e.message } }, e.status);
  }
}

async function route(req: Request, api: HttpApi): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith(HTTP_PREFIX + "/")) throw new HttpError(404, "not_found", `no route ${url.pathname}`);
  const parts = pathParts(url.pathname.slice(HTTP_PREFIX.length + 1));
  const q = url.searchParams;
  const m = req.method;

  if (parts[0] !== "runs") throw new HttpError(404, "not_found", `no route ${url.pathname}`);

  if (parts.length === 1) {
    if (m === "GET") return json(await api.listRuns(listQuery(q)));
    if (m === "POST") {
      const start = startRequest(await readBody(req, BODY_MAX.start));
      // The caller's W3C trace context: the run's trace becomes a child of it. A malformed header is ignored.
      if (!start.trace) {
        const trace = traceContext(req.headers.get("traceparent"), req.headers.get("tracestate") ?? undefined);
        if (trace) start.trace = trace;
      }
      return json(await api.start(start));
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
    return json({ events: await api.listRunEvents(run, wholeNumber(q.get("after"), "after"), wholeNumber(q.get("limit"), "limit", 1)) });
  }
  if (m === "GET" && parts.length === 4 && what === "payload") {
    return json(await api.getPayload(run, wholeNumber(parts[3], "seq", 1)!));
  }
  if (m === "GET" && parts.length === 3 && what === "watch") {
    const lastId = req.headers.get("Last-Event-ID");
    // A reconnecting EventSource sends the last id it saw; one that isn't a number is ignored.
    const after = lastId !== null && /^\d{1,15}$/.test(lastId) ? Number(lastId) : wholeNumber(q.get("after"), "after");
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
    switch (what) {
      case "signal":
        await api.signal(run, signalRequest(await readBody(req, BODY_MAX.signal)));
        return json({});
      case "cancel": {
        const body = cancelBody(await readBody(req, BODY_MAX.change));
        await api.cancel(run, body.reason ?? "", body.actor);
        return json({});
      }
      case "retry": {
        const body = retryBody(await readBody(req, BODY_MAX.change));
        await api.retryStep(run, body.step, body.actor);
        return json({});
      }
      case "reset": {
        const body = resetBody(await readBody(req, BODY_MAX.change));
        await api.resetToNode(run, body.node, body.actor);
        return json({});
      }
    }
  }
  throw new HttpError(404, "not_found", `no route ${m} ${url.pathname}`);
}

function listQuery(q: URLSearchParams): ListRunsQuery {
  const out: ListRunsQuery = {};
  const scope = q.get("scope");
  if (!scope) throw bad("scope: is required");
  out.scope = scope;
  const workflow = q.get("workflow");
  if (workflow !== null) out.workflow = workflow;
  const status = q.get("status");
  if (status) {
    const list = status.split(",").filter(Boolean);
    for (const s of list) if (!STATUSES.includes(s as RunStatus)) throw bad(`status: ${JSON.stringify(s.slice(0, 40))} isn't one of ${STATUSES.join(", ")}`);
    out.status = list as RunStatus[];
  }
  // startedBefore, else its old name
  const before = q.has("startedBefore") ? wholeNumber(q.get("startedBefore"), "startedBefore") : wholeNumber(q.get("before"), "before");
  if (before !== undefined) out.before = before;
  const limit = wholeNumber(q.get("limit"), "limit", 1);
  if (limit !== undefined) out.limit = limit;
  const cursor = q.get("cursor");
  if (cursor) out.cursor = cursor;
  const ff = q.get("failedFirst");
  if (ff === "1" || ff === "true") out.failedFirst = true;
  // order=waiting and waitingOn=answer,event: what they may be is the engine's to say (checkListQuery)
  const order = q.get("order");
  if (order) out.order = order as "waiting";
  const on = q.get("waitingOn");
  if (on) out.waitingOn = on.split(",").filter(Boolean) as NonNullable<ListRunsQuery["waitingOn"]>;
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
          // A blank line is the run object's keep-alive: passed on, so a reader that left is found here too.
          if (!line) {
            c.enqueue(enc.encode(": ping\n\n"));
            continue;
          }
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

/**
 * The body's JSON object, read up to `limit` bytes: past it the answer is 413 and the rest is not read. A declared
 * length over the limit is refused before a byte is read.
 */
async function readBody(req: Request, limit: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (declared > limit) throw new TooLargeError(limit);
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new TooLargeError(limit);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return parseBody(bytes);
}

function json(v: unknown, status = 200): Response {
  return new Response(JSON.stringify(v ?? null), { status, headers: { "content-type": "application/json" } });
}

function bad(message: string): HttpError {
  return new HttpError(400, "invalid", message);
}

function methodNotAllowed(m: string): HttpError {
  return new HttpError(404, "not_found", `no ${m} here`);
}
