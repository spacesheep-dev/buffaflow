// Big runs in the real Worker: a For each over 10,000 items (the most one loop takes) with 4, 8 and 10 steps an item
// (the last passes the journal's cap), and one of 15 KB payloads. For each: the time to build it, to resume it after
// the object is aborted, and what getRun, a page of events, every page, and the streamed /journal cost.
// `npx vitest run -c vitest.big.config.ts --silent=false --reporter=verbose` in this folder; results print as BIG lines.
import { env } from "cloudflare:workers";
import { it } from "vitest";
import type { Graph, RunId } from "@graph-engine/core";
import type { Remote } from "../src/env.ts";
import type { Engine } from "../src/index.ts";
import type { RunObject } from "../src/run-object.ts";

const bindings = env as unknown as { ENGINE: unknown; RUN: DurableObjectNamespace };
const engine = bindings.ENGINE as Remote<Omit<Engine, "fetch" | "ctx" | "env">>;
const runObject = (run: RunId) => bindings.RUN.getByName(run) as unknown as Remote<RunObject>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wire = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });

function big(items: number, stepsPerItem: number, outer: number, type = "bench.step"): Graph {
  const body = Array.from({ length: stepsPerItem }, (_, i) => `b${i}`);
  const nodes: unknown[] = [
    { id: "ev", type: "bench.start" },
    { id: "each", type: "flow.for_each", values: { items: Array.from({ length: items }, (_, i) => i), concurrency: 20 } },
    ...body.map((id) => ({ id, type })),
    { id: "park", type: "bench.park" },
  ];
  const wires: unknown[] = [wire("each", "each", body[0]!), ...body.slice(1).map((id, i) => wire(body[i]!, "then", id))];
  // Big payloads go down the chain too: each step's 15 KB is the next one's input.
  if (type === "bench.big") for (let i = 1; i < body.length; i++) wires.push({ from: { node: body[i - 1]!, port: "value" }, to: { node: body[i]!, port: "in" } });
  if (outer > 1) {
    nodes.push({ id: "outer", type: "flow.for_each", values: { items: Array.from({ length: outer }, (_, i) => i), concurrency: 1 } });
    wires.push(wire("ev", "then", "outer"), wire("outer", "each", "each"), wire("outer", "done", "park"));
  } else wires.push(wire("ev", "then", "each"), wire("each", "done", "park"));
  return { version: "v1", nodes, wires } as Graph;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ms: Date.now() - t0, value };
  } catch (err) {
    return { ms: Date.now() - t0, error: String((err as Error).message ?? err).slice(0, 160) };
  }
}

async function measure(name: string, graph: Graph): Promise<void> {
  const t0 = Date.now();
  const { run } = await engine.start({ scope: `big_${name.replace(/\W/g, "_")}`, workflow: "big", graph, input: {} });
  let st = await runObject(run).status();
  while (st.runStatus !== "waiting" && st.runStatus !== "failed") {
    if (Date.now() - t0 > 1_500_000) throw new Error(`${name}: ${st.runStatus ?? "no row"} after ${Date.now() - t0} ms at seq ${st.lastSeq}`);
    await sleep(250);
    st = await runObject(run).status();
  }
  const buildMs = Date.now() - t0;
  const out: Record<string, unknown> = { name, status: st.runStatus, entries: st.lastSeq, hostSteps: st.spent.hostCalls, buildMs, sqliteMB: +(st.bytes / 1048576).toFixed(1) };

  await runObject(run).testAbort().catch(() => {}); // memory gone, storage kept
  const resume = await timed(() => runObject(run).wake(run)); // the first call replays the journal
  out.resumeMs = resume.error ?? resume.ms;

  const view = await timed(() => engine.getRun(run));
  const v = view.value as { steps: unknown[]; index: { summary?: string } } | undefined;
  out.getRun = view.error ?? { ms: view.ms, steps: v!.steps.length, jsonMB: +(JSON.stringify(v).length / 1048576).toFixed(1) };
  if (st.runStatus === "failed") out.summary = v?.index.summary;
  const page = await timed(() => engine.listRunEvents(run));
  out.eventsPage = page.error ?? { ms: page.ms, entries: (page.value as unknown[]).length, MB: +(JSON.stringify(page.value).length / 1048576).toFixed(1) };
  const all = await timed(async () => {
    let n = 0, pages = 0;
    for (let after = 0; ; pages++) {
      const p = (await engine.listRunEvents(run, after)) as { seq: number }[];
      if (!p.length) return { entries: n, pages };
      n += p.length;
      after = p[p.length - 1]!.seq;
    }
  });
  out.eventsAll = all.error ?? { ms: all.ms, ...all.value };
  const exp = await timed(async () => {
    const res = await (engine as unknown as { fetch(r: Request): Promise<Response> }).fetch(new Request(`https://engine/v1/runs/${run}/journal`));
    let bytes = 0, lines = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) lines++;
    }
    return { status: res.status, MB: +(bytes / 1048576).toFixed(1), lines };
  });
  out.journalRoute = exp.error ?? { ms: exp.ms, ...exp.value };
  console.log("BIG " + JSON.stringify(out));
  await engine.cancel(run, "bench over").catch(() => {});
}

it("10,000 items x 4 steps (100k entries)", () => measure("10,000 x 4", big(10_000, 4, 1)));
it("10,000 items x 8 steps (180k entries)", () => measure("10,000 x 8", big(10_000, 8, 1)));
it("10,000 items x 10 steps: stopped at the cap", () => measure("10,000 x 10 (over the cap)", big(10_000, 10, 1)));
it("2,000 items x 4 steps of 15 KB each (20k entries, about 250 MB)", () => measure("2,000 x 4, 15 KB payloads", big(2_000, 4, 1, "bench.big")));
