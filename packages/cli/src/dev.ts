// `graph-engine dev`: the HTTP API and the runs UI over the runs file, waking runs when they're due.
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { Graph, LimitConfig, RunId, RunIndexRow } from "@graph-engine/core";
import { fileExists, openEnv, type Env } from "./env.ts";
import { FixtureHost, type Fixtures } from "./host.ts";
import { hostSpec } from "./hosts.ts";
import { envOptions, readJsonFile, type Io } from "./main.ts";
import { JournalPrinter } from "./print.ts";
import { createApiServer, type Library } from "./server.ts";
import { flag, newRunId, UsageError, type Parsed } from "./util.ts";
import { listNodeTypes, settingsView, WorkflowFolder } from "./workflows.ts";

/** Where the runs UI's build lands. */
export const UI_DIST = resolve(import.meta.dirname, "../../ui/dist");

export interface DevServer {
  url: string;
  env: Env;
  /** The workflows folder. */
  workflows: string;
  close(): Promise<void>;
}

/** Start the dev server (also used by tests). */
export async function startDev(args: Parsed, io: Io): Promise<DevServer> {
  const port = Number(flag(args, "port") ?? process.env.PORT ?? 7420);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port ${port} isn't a port`);
  const given = flag(args, "host");
  const fallback = hostSpec(given ?? (fileExists("fixtures.json") ? "fixtures.json" : undefined));
  // The fixtures' limits, as `run` uses them.
  const limits: LimitConfig = (fallback && !/^https?:/.test(fallback) ? readJsonFile<Fixtures>(fallback, "fixtures").limits : undefined) ?? {};
  const envOpts = envOptions(args, fallback);
  if (Object.keys(limits).length) envOpts.limits = limits;
  const env = await openEnv(envOpts);
  const { engine, hosts } = env;
  const library = devLibrary(env, fallback, new WorkflowFolder(resolve(flag(args, "workflows") ?? "workflows")));

  /** Teach the run's host its graph before the engine calls it. */
  const prepare = async (run: RunId) => {
    const view = await engine.getRun(run);
    if (view) hosts.prepare(run, view.graph);
  };
  const wake = async (run: RunId) => {
    await prepare(run);
    await engine.wake(run);
  };

  // One line per journal entry, prefixed with its run, so the terminal shows what the UI shows.
  const printers = new Map<RunId, JournalPrinter>();
  const quiet = !!args.flags.quiet;
  const stopPrinting = env.onAppend((run, entries) => {
    if (quiet) return;
    let p = printers.get(run);
    if (!p) printers.set(run, (p = new JournalPrinter((line) => io.out(`${run.slice(-6)}  ${line}`), { color: io.color })));
    for (const e of entries) p.print(e);
  });

  const server = createApiServer({
    engine,
    uiDir: flag(args, "ui") ?? UI_DIST,
    scope: "local",
    beforeStart: (graph) => {
      const id = newRunId(env.clock.now());
      env.ids.push(id);
      hosts.prepare(id, graph, fallback);
    },
    beforeChange: prepare,
    library,
    settings: () => settingsView(limits),
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => ok());
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Due wakes come from the runs file's timer: a wake set by any process (a `run` that left) is found here.
  const stopTimer = env.storedTimer.start(wake);

  // A run left running by a process that died has its step re-sent now, rather than at its attempt's deadline.
  void (async () => {
    for (const run of await allRuns(env, "running")) await wake(run.run).catch(() => {});
  })();

  return {
    url,
    env,
    workflows: library.workflows.dir,
    async close() {
      stopTimer();
      stopPrinting();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      await env.close();
    },
  };
}

/**
 * Workflows in a folder, checked against the host new runs use: a stand-in host knows a type once it has seen
 * a graph that uses it, so the palette lists the types the saved graphs (and the fixtures' nodeTypes) name.
 */
export function devLibrary(env: Env, spec: string, workflows: WorkflowFolder): Library {
  const host = () => env.hosts.open(spec);
  // A graph being edited may be half-made: what can't be read teaches nothing, and the check says why.
  const learn = (h: ReturnType<typeof host>, graph: Graph) => {
    try {
      h.learn(graph);
    } catch {}
  };
  return {
    workflows,
    nodeTypes() {
      const h = host();
      const names = new Set<string>(h instanceof FixtureHost ? Object.keys(h.fixtures.nodeTypes ?? {}) : []);
      for (const id of workflows.ids()) {
        let graph: Graph | undefined;
        try {
          graph = workflows.read(id)?.graph;
        } catch {
          continue;
        }
        if (!graph || !Array.isArray(graph.nodes)) continue;
        learn(h, graph);
        for (const node of graph.nodes) if (typeof node?.type === "string") names.add(node.type);
      }
      return listNodeTypes(names, (name) => h.nodeType(name));
    },
    typesFor(graph) {
      const h = host();
      learn(h, graph);
      return (name) => h.nodeType(name);
    },
  };
}

async function allRuns(env: Env, status: RunIndexRow["status"]): Promise<RunIndexRow[]> {
  const out: RunIndexRow[] = [];
  let cursor: string | undefined;
  do {
    const q: Parameters<Env["engine"]["listRuns"]>[0] = { status: [status], limit: 500 };
    if (cursor) q.cursor = cursor;
    const page = await env.engine.listRuns(q);
    out.push(...page.runs);
    cursor = page.cursor;
  } while (cursor);
  return out;
}

export async function cmdDev(args: Parsed, io: Io): Promise<number> {
  const dev = await startDev(args, io);
  const ui = fileExists(resolve(flag(args, "ui") ?? UI_DIST, "index.html")) ? "runs UI" : "placeholder page (runs UI not built)";
  io.out(`graph-engine dev on ${dev.url}  (${ui}; API at ${dev.url}/v1/runs; runs file ${dev.env.db ?? "memory"}; workflows in ${dev.workflows})`);
  io.out("Ctrl-C to stop. Waiting runs wake on time while this runs.");
  await new Promise<void>((done) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void dev.close().then(done);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  return 0;
}
