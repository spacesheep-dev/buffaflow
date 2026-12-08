// The UI smoke tests' runs, started on the engine Worker under `pnpm dev:ui` as scripts/real/seed.sh starts them on
// `graph-engine dev`: a failed release and invoice, onboard waiting on time, approval waiting on an answer, a running
// triage. Each over EngineService in proto JSON, through the stand-in, which pins the scope.
//
//   (cd packages/worker && pnpm dev:ui), then: node packages/ui/scripts/real/seed-worker.ts [http://localhost:8787]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const base = process.argv[2] ?? "http://localhost:8787";
const real = fileURLToPath(new URL(".", import.meta.url));
const call = async (method: string, body: unknown): Promise<Record<string, unknown>> => {
  const res = await fetch(`${base}/graphengine.v1.EngineService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${method}: ${res.status} ${JSON.stringify(json)}`);
  return json;
};
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

for (const id of ["release", "invoice", "onboard", "approval", "triage"]) {
  const graph = JSON.parse(readFileSync(`${real}${id}.json`, "utf8"));
  const fx = JSON.parse(readFileSync(`${real}${id}.fixtures.json`, "utf8")) as { input?: unknown };
  const { run } = await call("StartRun", { workflow: id, graph, input: fx.input ?? {} });
  console.log(`${id}: ${run}`);
  if (id !== "triage") await sleep(1500);
}
const { runs } = (await call("ListRuns", {})) as { runs: Array<{ run: string; workflow: string; status: string; summary?: string }> };
for (const r of runs) console.log(`${r.run}  ${r.status.replace("RUN_STATUS_", "").toLowerCase().padEnd(8)} ${r.workflow.padEnd(9)} ${r.summary ?? ""}`);
