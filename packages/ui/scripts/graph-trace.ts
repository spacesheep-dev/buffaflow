// Where a pan's time goes: a Chromium performance trace of the same drag graph-bench.ts makes, summed by event.
//   node scripts/graph-trace.ts [outDir] [--n 500] [--zoom fit|open]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPage } from "./graph-page.ts";

const args = process.argv.slice(2);
const flag = (name: string, d: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : d);
const n = Number(flag("--n", "500"));
const zoom = flag("--zoom", "fit");
const out = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "/tmp/graph-trace";
mkdirSync(out, { recursive: true });
const { base, browser, close } = await startPage({ full: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
await page.goto(`${base}?graph=big&n=${n}&mode=view&theme=light`);
await page.waitForSelector(".gc .gn");
await page.waitForTimeout(400);
if (zoom === "fit") {
  await page.locator(".gc").focus();
  await page.keyboard.press("f");
}
await page.waitForTimeout(700);
const at = await page.evaluate(() => {
  for (let y = 300; y < 700; y += 5)
    for (let x = 500; x < 1000; x += 5) {
      const e = document.elementFromPoint(x, y)!;
      if (e.classList.contains("gc") || /gc-(world|view)/.test(e.getAttribute("class") ?? "")) return { x, y };
    }
  return null;
});
if (!at) throw new Error("no background to grab");
await browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "cc", "gpu", "viz", "blink", "benchmark"] });
await page.mouse.move(at.x, at.y);
await page.mouse.down();
for (let i = 0; i < 240; i++) {
  const a = (i / 120) * Math.PI * 2;
  await page.mouse.move(at.x + Math.cos(a) * 260 - 260, at.y + Math.sin(a) * 180);
  await new Promise((r) => setTimeout(r, 6));
}
await page.mouse.up();
const buf = await browser.stopTracing();
await close();
writeFileSync(join(out, `trace-${zoom}.json`), buf);

interface Ev { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number; cat: string; args?: { name?: string } }
const events = (JSON.parse(buf.toString()) as { traceEvents: Ev[] }).traceEvents;
const threads = new Map<string, string>();
for (const e of events) if (e.ph === "M" && e.name === "thread_name") threads.set(`${e.pid}:${e.tid}`, e.args?.name ?? "?");
const sum = new Map<string, { ms: number; n: number; max: number }>();
for (const e of events) {
  if (e.ph !== "X" || !e.dur) continue;
  const k = `${threads.get(`${e.pid}:${e.tid}`) ?? "?"} | ${e.name}`;
  const s = sum.get(k) ?? { ms: 0, n: 0, max: 0 };
  s.ms += e.dur / 1000;
  s.n++;
  s.max = Math.max(s.max, e.dur / 1000);
  sum.set(k, s);
}
const rows = [...sum].map(([what, s]) => ({ what, ms: Math.round(s.ms), n: s.n, avg: Math.round((s.ms / s.n) * 100) / 100, max: Math.round(s.max * 10) / 10 })).sort((a, b) => b.ms - a.ms).slice(0, 45);
console.table(rows);
