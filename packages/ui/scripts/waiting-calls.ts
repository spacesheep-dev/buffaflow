// Counts the UI's engine calls with many runs waiting, and times what the next screen pays for them.
//
//   node scripts/waiting-calls.ts [--waiting 300] [--slow 20] [--reps 3]
//
// Starts the mock with `--waiting` runs parked on an ask and every answer `--slow` ms late, then in a browser:
// opens Runs, opens Waiting on you until its cards show, and leaves for a workflow's editor. Prints the calls each
// screen made, by method, and how long the editor's GetWorkflow took after the click (median of `--reps`).
// Needs a fresh build: node_modules/.bin/vite build
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const num = (k: string, d: number) => (args.includes(k) ? Number(args[args.indexOf(k) + 1]) : d);
const WAITING = num("--waiting", 300);
const SLOW = num("--slow", 20);
const REPS = num("--reps", 3);
const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");

const port = await new Promise<number>((ok) => {
  const srv = createServer().listen(0, "127.0.0.1", () => {
    const { port } = srv.address() as AddressInfo;
    srv.close(() => ok(port));
  });
});
const mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MOCK_WAITING: String(WAITING) } });
await new Promise<void>((ok) => mock.stdout!.once("data", () => ok()));
const origin = `http://localhost:${port}`;
const browser = await chromium.launch({ executablePath: CHROME });
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

interface Rep {
  runs: Record<string, number>;
  waiting: Record<string, number>;
  listMs: number;
  cardsMs: number;
  cards: number;
  editorMs: number;
  after: Record<string, number>;
}
async function rep(): Promise<Rep> {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  let calls: Record<string, number> = {};
  let onWorkflow: (() => void) | undefined;
  page.on("request", (r) => {
    const m = /\/buffaflow\.v1\.\w+\/(\w+)$/.exec(r.url());
    if (m) calls[m[1]!] = (calls[m[1]!] ?? 0) + 1;
  });
  page.on("requestfinished", (r) => r.url().endsWith("/GetWorkflow") && onWorkflow?.());
  const cut = () => {
    const was = calls;
    calls = {};
    return was;
  };
  const count = (sel: string) => page.evaluate((s) => document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll(s).length, sel);
  const until = async (fn: () => Promise<boolean>) => {
    const t0 = Date.now();
    while (!(await fn().catch(() => false))) {
      if (Date.now() - t0 > 60_000) throw new Error("timed out");
      await page.waitForTimeout(20);
    }
  };
  await page.goto(`${origin}/index.html?base=${encodeURIComponent(`${origin}/x/slow-${SLOW}`)}#/runs`);
  await until(async () => (await count(".row, tr[data-run], [data-run]")) > 0 || (await count("a[href^='#/runs/']")) > 0);
  await page.waitForTimeout(500);
  const runs = cut();
  const t0 = Date.now();
  await page.evaluate(() => void (location.hash = "#/waiting"));
  await until(async () => (await count(".ap-ask")) > 0);
  const listMs = Date.now() - t0;
  await until(async () => (await count(".ap-ask")) > 0 && (await count(".ap-filling")) === 0);
  const cardsMs = Date.now() - t0;
  const cards = await count(".ap-ask");
  await page.waitForTimeout(300); // the cards' own reads have started
  const waiting = cut();
  const got = new Promise<void>((ok) => (onWorkflow = ok));
  const t1 = Date.now();
  await page.evaluate(() => void (location.hash = "#/workflows/Release%20notes"));
  await got;
  const editorMs = Date.now() - t1;
  await page.waitForTimeout(1500);
  const after = cut();
  await page.context().close();
  return { runs, waiting, listMs, cardsMs, cards, editorMs, after };
}

try {
  const reps: Rep[] = [];
  for (let i = 0; i < REPS; i++) reps.push(await rep());
  const say = (c: Record<string, number>) => Object.entries(c).sort().map(([k, n]) => `${k} ${n}`).join(", ") || "none";
  const r = reps[0]!;
  console.log(`${WAITING} runs waiting, each answer ${SLOW} ms late, ${REPS} reps`);
  console.log(`Runs list:            ${say(r.runs)}`);
  console.log(`Waiting on you:       ${say(r.waiting)}  (${r.cards} cards: list drawn after ${median(reps.map((x) => x.listMs))} ms, every card filled after ${median(reps.map((x) => x.cardsMs))} ms)`);
  console.log(`after leaving it:     ${say(r.after)}`);
  console.log(`editor's GetWorkflow: ${median(reps.map((x) => x.editorMs))} ms after the click  (${reps.map((x) => x.editorMs).join(", ")})`);
} finally {
  await browser.close();
  mock.kill();
}
