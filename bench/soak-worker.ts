// Memory under load, on the Worker: the same soak as bench/soak.ts (see soak-lib.ts), against the real Worker in
// `wrangler dev --local` (workerd), each run a Durable Object with its journal in SQLite on disk.
//
//   node bench/soak-worker.ts [--api connect] [--minutes 10] [--runs 2000] [--rate 400] [--no-write]
//
// Heap is the Worker's isolate, read over workerd's inspector (Runtime.getHeapUsage) with no GC forced first:
// HeapProfiler.collectGarbage gets no answer from workerd and holds up the calls after it. RSS is the workerd process. Nothing is deployed and no Cloudflare login is needed.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { arg, failed, longRun, soak, writeReport } from "./soak-lib.ts";

const here = dirname(fileURLToPath(import.meta.url));
const workerDir = join(here, "../packages/worker");
const MINUTES = arg("minutes", 10);
const RUNS = arg("runs", 2000);
const RATE = arg("rate", 400);
const WRITE = !process.argv.includes("--no-write");
const CONNECT = process.argv[process.argv.indexOf("--api") + 1] === "connect" && process.argv.includes("--api");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const port = await freePort();
const inspectorPort = await freePort();
const state = mkdtempSync(join(tmpdir(), "ge-soak-worker-"));
let log = "";
// Its own process group, so stopping it stops its workerd and nobody else's.
const wrangler = spawn(
  "npx",
  ["wrangler", "dev", "-c", "bench/soak.wrangler.toml", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspectorPort), "--persist-to", state, "--show-interactive-dev-session=false", "--log-level", "warn"],
  { cwd: workerDir, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } },
);
wrangler.stdout.on("data", (d: Buffer) => void (log = (log + d.toString()).slice(-20_000)));
wrangler.stderr.on("data", (d: Buffer) => void (log = (log + d.toString()).slice(-20_000)));
let stopped = false;
const stop = (): void => {
  if (stopped) return;
  stopped = true;
  try {
    process.kill(-wrangler.pid!, "SIGTERM");
  } catch {}
  rmSync(state, { recursive: true, force: true });
};
process.on("exit", stop);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

const base = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
  try {
    const res = await fetch(`${base}/v1/runs?scope=soak`);
    await res.arrayBuffer();
    if (res.status === 200) break;
  } catch {}
  if (i > 120 || wrangler.exitCode !== null) throw new Error(`wrangler dev didn't start:\n${log}`);
  await sleep(500);
}

// wrangler starts two workerd processes in its group: a proxy on our port, and the one that runs the Worker.
const workerd = (): number => {
  const out = execFileSync("ps", ["-axo", "pid=,pgid=,command="]).toString().split("\n");
  const mine = out
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && Number(m[2]) === wrangler.pid && /workerd/.test(m[3]!) && / serve /.test(m[3]!))
    .filter((m) => !m[3]!.includes(`entry=127.0.0.1:${port} `));
  if (mine.length !== 1) throw new Error(`expected one workerd running the Worker, found ${mine.length}`);
  return Number(mine[0]![1]);
};
const pid = workerd();
const rss = (): number => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) * 1024;

// The inspector: one target per Worker service; ours is the only one in this config.
interface Target {
  id: string;
  title?: string;
  webSocketDebuggerUrl: string;
}
const targets = (await (await fetch(`http://127.0.0.1:${inspectorPort}/json`)).json()) as Target[];
if (targets.length === 0) throw new Error("no inspector target");
// wrangler's inspector proxy wants an Origin; Node's WebSocket takes headers as an option.
const ws = new WebSocket(targets[0]!.webSocketDebuggerUrl, { headers: { origin: `http://127.0.0.1:${inspectorPort}` } } as never);
await new Promise<void>((resolve, reject) => {
  ws.addEventListener("open", () => resolve());
  ws.addEventListener("error", () => reject(new Error("the inspector didn't open")));
});
let nextId = 1;
const pending = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
  if (msg.id !== undefined) pending.get(msg.id)?.(msg);
});
const cdp = <T>(method: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method}: no answer from the inspector`)), 30_000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result as T);
    });
    ws.send(JSON.stringify({ id, method }));
  });
const measure = async (): Promise<{ heap: number; rss: number }> => {
  const heap = await cdp<{ usedSize: number }>("Runtime.getHeapUsage");
  return { heap: heap.usedSize, rss: rss() };
};

const ex = (from: string, to: string) => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } });
/** ev -> a (parks on an event for a year) -> b */
const graph = {
  version: "v1",
  nodes: [{ id: "ev", type: "soak.start" }, { id: "a", type: "soak.park" }, { id: "b", type: "soak.park" }],
  wires: [ex("ev", "a"), ex("a", "b")],
};
const post = (path: string, body: string) => fetch(base + path, { method: "POST", body, headers: { "content-type": "application/json" } });
const each = async <T>(items: T[], at: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let i = 0;
  await Promise.all(Array.from({ length: at }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
};
const runs: string[] = [];
await each(Array.from({ length: RUNS }, (_, i) => i), 8, async (i) => {
  const res = await post("/v1/runs", JSON.stringify({ scope: "soak", graph, input: { n: i, text: "x".repeat(200) } }));
  if (res.status !== 200) throw new Error(`start: ${res.status} ${await res.text()}`);
  runs.push(((await res.json()) as { run: string }).run);
});
// Parked: every run waiting, and each given the one signal the soak will keep resending.
await each(runs, 8, async (run) => {
  for (let i = 0; ; i++) {
    const row = (await (await fetch(`${base}/v1/runs/${run}`)).json()) as { index?: { status: string } };
    if (row.index?.status === "waiting") break;
    if (i > 200) throw new Error(`run ${run} didn't park: ${JSON.stringify(row).slice(0, 300)}`);
    await sleep(50);
  }
  const res = await post(`/v1/runs/${run}/signal`, JSON.stringify({ id: "soak-1", name: "noise", payload: { n: 1 } }));
  await res.arrayBuffer();
  if (res.status !== 200) throw new Error(`signal: ${res.status}`);
});
const waiting = async (run: string): Promise<void> => {
  for (let i = 0; ((await (await fetch(`${base}/v1/runs/${run}`)).json()) as { index?: { status: string } }).index?.status !== "waiting"; i++) {
    if (i > 200) throw new Error(`run ${run} didn't park`);
    await sleep(50);
  }
};
const slow = CONNECT
  ? {
      ...(await longRun(base, async () => {
        const res = await post("/v1/runs", JSON.stringify({ scope: "soak", graph, input: { n: -1 } }));
        const { run } = (await res.json()) as { run: string };
        await waiting(run);
        return run;
      })),
      readers: 4,
      delayMs: 2,
    }
  : undefined;
console.log(`${runs.length} runs parked on 127.0.0.1:${port} (workerd pid ${pid})`);

const version = (() => {
  try {
    return execFileSync("npx", ["wrangler", "--version"], { cwd: workerDir }).toString().trim().split("\n").pop()!;
  } catch {
    return "?";
  }
})();
const result = await soak({
  target: CONNECT ? "worker-connect" : "worker",
  ...(CONNECT ? { api: "connect" as const, slow } : {}),
  what: "The real Worker in `wrangler dev --local`: " + (CONNECT ? "EngineService over Connect" : "HTTP") + " to a fetch handler, on to the Engine entrypoint, on to one Durable Object a run (its journal in SQLite on disk), with the host on the same Worker.",
  notes: [
    "Heap is the Worker's isolate (every run object, the index and the limiter share it), read over the inspector. No GC is forced first (workerd doesn't answer the inspector's call for one), so a sample includes garbage V8 hasn't collected yet and the line is a sawtooth: read its floor and the slope. RSS is the whole workerd process, SQLite's memory included.",
    "There is no cache of runs to evict here: a run object leaves memory when workerd evicts it, after about 10 s without a request. At this pace a run is touched every 5 s on average, so most of the objects stay in memory throughout.",
    "Local workerd doesn't enforce the 128 MB limit, and a deployed Worker spreads objects over many isolates: this shows whether memory grows, not how much a deployed object uses.",
  ],
  runtime: `wrangler ${version} (workerd), driven from Node ${process.version}`,
  base,
  runs,
  minutes: MINUTES,
  rate: RATE,
  only: arg("only", -1),
  measure,
});
ws.close();
// A run object that stored anything has a SQLite file in workerd's state: more files than runs started means objects
// made for ids nobody started (metadata.sqlite is workerd's own, one a class). Counted before the state is removed.
const doDir = join(state, "v3/do");
const runObjects = existsSync(doDir)
  ? readdirSync(doDir).filter((d) => d.endsWith("-RunObject")).flatMap((d) => readdirSync(join(doDir, d))).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite").length
  : -1;
const started = runs.length + (slow ? 1 : 0);
result.notes.push(
  runObjects < 0
    ? "Run objects on disk: not counted (workerd's state folder wasn't where expected)."
    : `Run objects on disk at the end: ${runObjects.toLocaleString("en")} for ${started.toLocaleString("en")} runs started${slow ? " (the slow readers' long run is one)" : ""}, so ${(runObjects - started).toLocaleString("en")} for ids nobody started (${(result.counts["a run that doesn't exist"] ?? 0).toLocaleString("en")} such touches).`,
);
console.log(result.notes[result.notes.length - 1]);
stop();
if (WRITE) writeReport(result);
console.log(`slope ${result.slopeMBPerMinute.toFixed(3)} MB a minute, ${failed(result)} answers of 500 or more; by status ${JSON.stringify(result.statuses)}`);
process.exit(failed(result) ? 1 : 0);
