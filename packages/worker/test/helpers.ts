import { env } from "cloudflare:workers";
import type { Graph, GraphWire, Json, RunId, RunView } from "@buffaflow/core";
import type { Remote } from "../src/env.ts";
import type { RunObject } from "../src/run-object.ts";
import type { Engine } from "../src/index.ts";
import type { Ledger } from "./fake-steps.ts";

export const ledger = () => env.LEDGER.getByName("ledger") as unknown as Remote<Ledger>;
/** The Engine entrypoint, as Spacesheep sees it over its service binding. */
export const engine = env.ENGINE as unknown as Remote<Omit<Engine, "fetch" | "ctx" | "env">> & { fetch: Fetcher["fetch"] };
export const runObject = (run: RunId) => env.RUN.getByName(run) as unknown as Remote<RunObject>;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `fn` gives something truthy, or fail after `ms`. */
export async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 10_000, what = "condition"): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export async function untilStatus(run: RunId, statuses: string[], ms = 10_000): Promise<RunView> {
  return until(async () => {
    const v = (await engine.getRun(run)) as RunView | undefined;
    return v && statuses.includes(v.index.status) ? v : undefined;
  }, ms, `${run} to be ${statuses.join("/")}`);
}

const ex = (from: string, to: string, fromPort = "then", toPort = "run"): GraphWire => ({ from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
const da = (from: string, fromPort: string, to: string, toPort: string): GraphWire => ({ from: { node: from, port: fromPort }, to: { node: to, port: toPort } });

/** ev -> a (echo x) -> b (add a.value + 2) */
export const chain: Graph = {
  version: "v1",
  nodes: [
    { id: "ev", type: "test.start" },
    { id: "a", type: "test.echo" },
    { id: "b", type: "test.add", values: { b: 2 } },
  ],
  wires: [ex("ev", "a"), da("ev", "x", "a", "value"), ex("a", "b"), da("a", "value", "b", "a")],
};

/** ev -> a (echo) -> slow (blocks on its gate) -> c (echo) */
export const slowChain: Graph = {
  version: "v1",
  nodes: [
    { id: "ev", type: "test.start" },
    { id: "a", type: "test.echo", values: { value: 1 } },
    { id: "slow", type: "test.slow", values: { value: 2 }, timeout: "30s" },
    { id: "c", type: "test.echo", values: { value: 3 } },
  ],
  wires: [ex("ev", "a"), ex("a", "slow"), ex("slow", "c")],
};

/** ev -> nap (host wait on time, ms) -> pause (flow.wait duration) -> done (echo) */
export function sleepy(ms: number, duration: string): Graph {
  return {
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "nap", type: "test.sleep", values: { ms } },
      { id: "pause", type: "flow.wait", values: { duration } },
      { id: "done", type: "test.echo", values: { value: "woke" } },
    ],
    wires: [ex("ev", "nap"), ex("nap", "pause"), ex("pause", "done")],
  };
}

/** ev -> ask (waits for an answer) -> reply (echo the answer) */
export const asking: Graph = {
  version: "v1",
  nodes: [
    { id: "ev", type: "test.start" },
    { id: "ask", type: "test.ask", values: { question: "ship it?" } },
    { id: "reply", type: "test.echo" },
  ],
  wires: [ex("ev", "ask"), ex("ask", "reply"), da("ask", "answer", "reply", "value")],
};

/** ev -> job (a hand-off parked on a job) */
export const handOff: Graph = {
  version: "v1",
  nodes: [{ id: "ev", type: "test.start" }, { id: "job", type: "test.job" }],
  wires: [ex("ev", "job")],
};

/** ev -> parallel -> n limited echoes */
export function fanOut(n: number): Graph {
  const nodes = [{ id: "ev", type: "test.start" }, { id: "par", type: "flow.parallel" }];
  const wires = [ex("ev", "par")];
  for (let i = 0; i < n; i++) {
    nodes.push({ id: `l${i}`, type: "test.limited", values: { value: i } } as never);
    wires.push(ex("par", `l${i}`, `p${i}`));
  }
  return { version: "v1", nodes, wires };
}

export async function start(graph: Graph, input: Json = {}, scope = "space_test", extra: { startKey?: string; workflow?: string; actor?: Json } = {}) {
  return engine.start({ scope, graph, input, workflow: extra.workflow ?? "wf", ...(extra.startKey ? { startKey: extra.startKey } : {}), ...(extra.actor !== undefined ? { actor: extra.actor } : {}) });
}
