// Drives <graph-engine-app> against an engine and checks each section: Workflows, a workflow's graph, starting a run
// from the form (it opens in Runs), a run on its graph, Waiting on you, Node types and Settings.
//
//   node scripts/smoke-app.ts --base http://127.0.0.1:7431 --workflow release   (the real engine: scripts/real/seed.sh,
//   with the graphs of scripts/real copied into its workflows folder)
//   node scripts/smoke-app.ts                                                   (the mock, on a free port)
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
let base = flag("--base") ?? "";
const wf = flag("--workflow") ?? "Release notes";
let mock: ReturnType<typeof spawn> | undefined;
if (!base) {
  const port = 8900 + Math.floor(Math.random() * 90);
  mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok) => mock!.stdout!.once("data", () => ok()));
  base = `http://localhost:${port}`;
}
const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");
const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`✕ ${name}: ${(e as Error).message.split("\n")[0]}`);
  }
}
const q = (sel: string) => page.locator(`graph-engine-app ${sel}`);
const count = (sel: string) => page.evaluate((s) => document.querySelector("graph-engine-app")!.shadowRoot!.querySelectorAll(s).length, sel);
const text = (sel: string) => page.evaluate((s) => document.querySelector("graph-engine-app")!.shadowRoot!.querySelector(s)?.textContent ?? "", sel);
async function until(what: string, fn: () => Promise<boolean>, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const go = async (hash: string) => {
  await page.goto(`${base}/?theme=light${hash}`);
  await until("the page", async () => (await count(".shell-main > *")) > 0 && (await count(".progress")) === 0);
};
const api = async <T>(path: string): Promise<T> => (await (await fetch(`${base}/v1${path}`)).json()) as T;

await check("Workflows lists every workflow the engine has", async () => {
  const want = (await api<{ workflows: unknown[] }>("/workflows")).workflows.length;
  if (!want) throw new Error("the engine has no workflows: copy scripts/real/*.json into its workflows folder");
  await go("#/workflows");
  await until(`${want} rows`, async () => (await count(".wf-tbl a.tr")) === want);
});

await check("a workflow's page draws every node of its graph", async () => {
  const g = await api<{ graph: { nodes: unknown[] } }>(`/workflows/${encodeURIComponent(wf)}`);
  await go(`#/workflows/${encodeURIComponent(wf)}`);
  await until(`${g.graph.nodes.length} nodes`, async () => (await count(".gnode")) === g.graph.nodes.length);
  await q(".gnode").first().click();
  await until("the node's detail", async () => (await text(".side h2")).length > 0);
});

let started = "";
await check("Start a run: the form starts one and opens it in Runs", async () => {
  await go(`#/workflows/${encodeURIComponent(wf)}/start`);
  await until("the form", async () => (await count(".dialog")) === 1);
  const key = `smoke-${Date.now().toString(36)}`;
  await q(".dialog .keyrow input").fill(key);
  await q(".dialog .btn.primary").click();
  await until("the run's page", async () => /#\/runs\/./.test(page.url()), 10000);
  started = decodeURIComponent(page.url().split("#/runs/")[1]!);
  const runs = await api<{ runs: Array<{ run: string; workflow?: string }> }>(`/runs?workflow=${encodeURIComponent(wf)}&limit=50`);
  if (!runs.runs.some((r) => r.run === started)) throw new Error(`${started} isn't among ${wf}'s runs`);
  await until("its head", async () => (await text(".head h1")).length > 0);
});

await check("the same start key opens the first run, not a second", async () => {
  if (!started) throw new Error("no run started");
  const before = (await api<{ runs: unknown[] }>(`/runs?workflow=${encodeURIComponent(wf)}&limit=500`)).runs.length;
  const key = `smoke-again-${Date.now().toString(36)}`;
  for (let i = 0; i < 2; i++) {
    await go(`#/workflows/${encodeURIComponent(wf)}/start`);
    await until("the form", async () => (await count(".dialog")) === 1);
    await q(".dialog .keyrow input").fill(key);
    await q(".dialog .btn.primary").click();
    await until("the run's page", async () => /#\/runs\/./.test(page.url()), 10000);
  }
  const after = (await api<{ runs: unknown[] }>(`/runs?workflow=${encodeURIComponent(wf)}&limit=500`)).runs.length;
  if (after !== before + 1) throw new Error(`${after - before} runs started with one key`);
});

await check("a failed run's Graph tab colours its nodes; a node click opens its step", async () => {
  // After smoke.ts the seed's failed runs are fixed; the release run Start began fails at its 7th item in a few seconds.
  let failed: { run: string } | undefined;
  await until("a failed run", async () => !!(failed = (await api<{ runs: Array<{ run: string }> }>("/runs?status=failed&limit=1")).runs[0]), 30000).catch(() => {
    throw new Error("no failed run");
  });
  if (!failed) throw new Error("no failed run");
  await go(`#/runs/${encodeURIComponent(failed.run)}`);
  await until("the run", async () => (await count(".head h1")) > 0);
  await page.keyboard.press("g");
  await until("a failed node", async () => (await count(".gnode.s-failed")) > 0);
  if ((await count(".gnode.s-done")) === 0) throw new Error("no done node");
  const node = q(".gnode.s-done").first();
  const label = (await node.locator(".gh b").textContent())!;
  await node.click();
  await until(`the panel on ${label}`, async () => (await text(".drawer h2")).includes(label));
});

await check("Waiting on you shows each waiting step with its timer", async () => {
  const waiting = (await api<{ runs: unknown[] }>("/runs?status=waiting&limit=200")).runs.length;
  await go("#/waiting");
  await until("cards", async () => (await count(".card")) >= waiting && (await count(".card")) > 0);
  if (!/(Wakes|Times out) in/.test(await text(".card .timer"))) throw new Error(`timer says "${await text(".card .timer")}"`);
  const nav = await text(".nav-i.on");
  if (!nav.includes("Waiting")) throw new Error("the nav doesn't mark Waiting on you");
});

await check("an ask's choice answers it with {choice}, and the run goes on", async () => {
  // The first step waiting on a person's answer that isn't an unknown outcome (those send {decision}).
  type V = { graph: { nodes: Array<{ id: string; label?: string }> }; steps: Array<{ step: string; node: string; status: string; waitingOn?: { on: string; match?: { where?: Record<string, unknown> } } }> };
  let found: { run: string; step: string; label: string } | undefined;
  const look = async () => {
    for (const r of (await api<{ runs: Array<{ run: string }> }>("/runs?status=waiting&limit=200")).runs) {
      const v = await api<V>(`/runs/${encodeURIComponent(r.run)}`);
      const s = v.steps.find((x) => x.status === "waiting" && x.waitingOn?.on === "answer" && x.waitingOn.match?.where?.step !== x.step);
      if (s) return (found = { run: r.run, step: s.step, label: v.graph.nodes.find((n) => n.id === s.node)?.label ?? s.node });
    }
    return undefined;
  };
  // An earlier pass answered the seed's ask: start another approval run (the seed's workflow), which asks again.
  if (!(await look())) {
    const wf = await fetch(`${base}/v1/workflows/approval`);
    if (!wf.ok) throw new Error("no run is waiting on an answer, and there's no approval workflow to start one");
    const { graph } = (await wf.json()) as { graph: unknown };
    await fetch(`${base}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workflow: "approval", graph, input: { tag: "v2.4.1" } }) });
    await until("the new run to ask", async () => !!(await look()));
  }
  if (!found) throw new Error("no run is waiting on an answer");
  await go("#/waiting");
  const card = q(".card").filter({ hasText: found.label }).first();
  await card.waitFor({ timeout: 10000 });
  const label = (await card.locator(".choices .btn.primary").textContent())!.trim();
  await card.locator(".choices .btn.primary").click();
  await until(`${found.step} to stop waiting`, async () => {
    const v = await api<V>(`/runs/${encodeURIComponent(found!.run)}`);
    return v.steps.find((x) => x.step === found!.step)?.status !== "waiting";
  });
  const { events } = await api<{ events: Array<{ type: string; signal?: { name: string; payload?: Record<string, unknown> } }> }>(`/runs/${encodeURIComponent(found.run)}/events?after=0&limit=5000`);
  const sent = events.find((e) => e.type === "signal_received" && e.signal?.name === "answer")?.signal?.payload;
  if (!sent || typeof sent.choice !== "string" || sent.choice.toLowerCase() !== label.toLowerCase() || "port" in sent) {
    throw new Error(`sent ${JSON.stringify(sent)} for "${label}"`);
  }
});

await check("Node types lists the engine's catalogue, flow types included", async () => {
  const types = (await api<{ types: Array<{ name: string }> }>("/node-types")).types;
  await go("#/node-types");
  await until(`${types.length} rows`, async () => (await count(".nt-tbl .tr:not(.th)")) === types.length);
  if (!(await text(".nt-tbl")).includes("flow.for_each")) throw new Error("no flow.for_each");
});

await check("Settings shows the limits and telemetry, and no secret", async () => {
  await go("#/settings");
  await until("the sections", async () => (await count(".panel-sec")) >= 2);
  const all = await text(".pbody");
  if (/OTEL_EXPORTER_OTLP_HEADERS=|authorization|api[-_]?key/i.test(all)) throw new Error("a secret is on the page");
});

await check("1 to 5 move between sections", async () => {
  await go("#/workflows");
  await page.keyboard.press("4");
  await until("Node types", async () => page.url().endsWith("#/node-types"));
  await page.keyboard.press("1");
  await until("Runs", async () => /#\/runs/.test(page.url()));
});

await browser.close();
mock?.kill();
console.log(`\n${passed} of ${passed + failures.length} passed${failures.length ? `; failed: ${failures.join(", ")}` : ""}`);
if (errors.length) console.log("page errors:\n" + errors.join("\n"));
process.exit(failures.length ? 1 : 0);
