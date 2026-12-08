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
  /** Polls answered while the run was still going: how many, their time from here, the bench door's own wait for
   *  them (x-bench-ms; whole views only) and their bytes. */
  polls: number;
  pollsMs: number;
  pollsDoorMs: number;
  pollsBytes: number;
  /** The GET that saw the run ended: the whole view, once. */
  lastViewMs: number;
  lastViewBytes: number;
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

/**
 * `poll`: what is asked every `pollMs` until the run has ended. "view" is the whole run (GET /v1/runs/<run>), which
 * grows with the run; "status" is the bench Worker's /bench/state/<run> (the status alone), with the whole view read
 * once at the end.
 */
export async function once(base: string, scope: string, graph: unknown, pollMs = 10, poll: "view" | "status" = "view"): Promise<Timed> {
  const t0 = performance.now();
  const res = await fetch(`${base}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope, workflow: "bench", graph, input: {} }) });
  const firstByteMs = performance.now() - t0;
  if (!res.ok) throw new Error(`start: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const rev = res.headers.get("x-bench-rev");
  const { run } = await readJson<{ run: string }>(res, "start");
  const mid = { polls: 0, pollsMs: 0, pollsDoorMs: 0, pollsBytes: 0 };
  const ended = (status: string | undefined) => {
    if (status === "failed" || status === "cancelled") throw new Error(`run ${run} ${status}`);
    return status === "done";
  };
  for (;;) {
    const p0 = performance.now();
    if (poll === "status") {
      const text = await (await fetch(`${base}/bench/state/${run}`)).text();
      if (!ended((JSON.parse(text) as { status?: string }).status)) {
        mid.polls++, (mid.pollsMs += performance.now() - p0), (mid.pollsBytes += text.length);
        await sleep(pollMs);
        continue;
      }
    }
    const got = await fetch(`${base}/v1/runs/${run}`);
    const text = await got.text();
    let v: { index?: { status?: string; startedAt?: number; endedAt?: number } };
    try {
      v = JSON.parse(text);
    } catch {
      throw new Error(`GET /v1/runs/${run}: HTTP ${got.status}, not JSON: ${JSON.stringify(text.slice(0, 200))}`);
    }
    if (ended(v.index?.status)) return { ms: performance.now() - t0, firstByteMs, serverMs: (v.index!.endedAt ?? NaN) - (v.index!.startedAt ?? NaN), rev, run, ...mid, lastViewMs: performance.now() - p0, lastViewBytes: text.length };
    mid.polls++, (mid.pollsMs += performance.now() - p0), (mid.pollsDoorMs += Number(got.headers.get("x-bench-ms") ?? 0)), (mid.pollsBytes += text.length);
    await sleep(pollMs);
  }
}
