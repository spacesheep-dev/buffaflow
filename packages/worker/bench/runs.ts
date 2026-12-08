// What the HTTP benches share (dev.ts through `wrangler dev`, cloud.ts against a deployed bench Worker): the graphs, and
// one run timed from the POST that starts it to the GET that first sees it ended.
export const wire = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
export const linear = (n: number) => ({
  version: "v1",
  nodes: [{ id: "ev", type: "bench.start" }, ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "bench.step" }))],
  wires: Array.from({ length: n }, (_, i) => wire(i ? `s${i - 1}` : "ev", "then", `s${i}`)),
});
export const forEach = (n: number, concurrency: number, step = "bench.step") => ({
  version: "v1",
  nodes: [
    { id: "ev", type: "bench.start" },
    { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency } },
    { id: "s", type: step },
  ],
  wires: [wire("ev", "then", "each"), wire("each", "each", "s")],
});

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
export const list = (xs: number[]) => xs.map((x) => x.toFixed(0)).join(", ");

export interface Timed {
  /** POST to the GET that first saw it end, on this machine's clock. */
  ms: number;
  /** POST sent to its response's headers: on a new isolate, its cold start (plus DNS and TLS on a new connection). */
  firstByteMs: number;
  /** The run's own endedAt − startedAt, on the Worker's clock: no network in it. */
  serverMs: number;
  /** The x-bench-rev header the POST came back with (cloud.ts: which deploy answered). */
  rev: string | null;
  run: string;
}

/** A response's JSON; anything else (a Cloudflare error page, say) fails with its status and first 200 characters. */
export async function readJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what}: HTTP ${res.status}, not JSON: ${JSON.stringify(text.slice(0, 200))}`);
  }
}

export async function once(base: string, scope: string, graph: unknown, pollMs = 10): Promise<Timed> {
  const t0 = performance.now();
  const res = await fetch(`${base}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope, workflow: "bench", graph, input: {} }) });
  const firstByteMs = performance.now() - t0;
  if (!res.ok) throw new Error(`start: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const rev = res.headers.get("x-bench-rev");
  const { run } = await readJson<{ run: string }>(res, "start");
  for (;;) {
    const v = await readJson<{ index?: { status?: string; startedAt?: number; endedAt?: number } }>(await fetch(`${base}/v1/runs/${run}`), `GET /v1/runs/${run}`);
    const status = v.index?.status;
    if (status === "done") return { ms: performance.now() - t0, firstByteMs, serverMs: (v.index!.endedAt ?? NaN) - (v.index!.startedAt ?? NaN), rev, run };
    if (status === "failed" || status === "cancelled") throw new Error(`run ${run} ${status}`);
    await sleep(pollMs);
  }
}
