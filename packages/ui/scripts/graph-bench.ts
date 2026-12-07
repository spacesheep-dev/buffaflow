// How fast the canvas pans: a real mouse drag across N nodes in headless Chromium, measured as the time
// between animation frames in the page while the drag goes on. A frame Chromium is late to draw holds the next one back.
// The target is 60 a second: every frame within 16.7 ms. Chromium here draws up to 120 a second.
//   node scripts/graph-bench.ts [outDir] [--n 500] [--shell]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { OUT, startPage } from "./graph-page.ts";

const args = process.argv.slice(2);
const n = args.includes("--n") ? Number(args[args.indexOf("--n") + 1]) : 500;
const out = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--n") ?? OUT;
mkdirSync(out, { recursive: true });
const shell = args.includes("--shell"); // the headless shell, for comparison: software drawing
const { base, browser, close } = await startPage({ full: !shell });

interface Result {
  what: string;
  zoom: string;
  nodesInView: number;
  seconds: number;
  fps: number;
  p50: number;
  p95: number;
  p99: number;
  worst: number;
  over17ms: number;
  frames: number;
}

async function measure(page: Page, what: string, where: "bg" | "node" = "bg"): Promise<Result> {
  const from = await spot(page, where); // found before the clock starts: the search itself holds the page up
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const w = window as unknown as { __f: number[]; __on: boolean };
    w.__f = [];
    w.__on = true;
    const tick = (t: number) => {
      if (!w.__on) return;
      w.__f.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const t0 = Date.now();
  await (where === "bg" ? drag(page, where, from) : drag(page, where, from, 120, 90));
  const seconds = (Date.now() - t0) / 1000;
  const stamps = await page.evaluate(() => {
    const w = window as unknown as { __f: number[]; __on: boolean };
    w.__on = false;
    return w.__f;
  });
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!).sort((a, b) => a - b);
  const at = (q: number) => Math.round(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))]! * 10) / 10;
  const info = await page.evaluate(() => {
    const r = document.querySelector(".gc")!.getBoundingClientRect();
    const inView = [...document.querySelectorAll(".gn")].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom;
    }).length;
    return { inView, zoom: (document.querySelector(".gc-zoom .pct") as HTMLElement).innerText };
  });
  console.error(`${what}: ${seconds}s`);
  return {
    what, zoom: info.zoom, nodesInView: info.inView, seconds: Math.round(seconds * 100) / 100,
    fps: Math.round((gaps.length / ((stamps.at(-1)! - stamps[0]!) / 1000)) * 10) / 10,
    p50: at(0.5), p95: at(0.95), p99: at(0.99), worst: at(1), over17ms: gaps.filter((g) => g > 17).length, frames: gaps.length,
  };
}

/** A point in the middle of the canvas with nothing under it (where: "bg") or on a node's title (where: "node"). */
async function spot(page: Page, where: "bg" | "node"): Promise<{ x: number; y: number }> {
  const at = await page.evaluate((where) => {
    for (let y = 300; y < 700; y += 5)
      for (let x = 500; x < 1000; x += 5) {
        const e = document.elementFromPoint(x, y)!;
        const cl = e.getAttribute("class") ?? "";
        if (where === "node" ? !!e.closest(".gn-h") : e.classList.contains("gc") || /gc-(world|view)/.test(cl)) return { x, y };
      }
    return null;
  }, where);
  if (!at) throw new Error(`no ${where} to grab`);
  return at;
}

/** Drag from a point in two circles: 240 real mouse moves, about 3 seconds. */
async function drag(page: Page, where: "bg" | "node", { x, y }: { x: number; y: number }, rx = 260, ry = 180): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 0; i < 240; i++) {
    const a = (i / 120) * Math.PI * 2;
    await page.mouse.move(x + Math.cos(a) * rx - rx, y + Math.sin(a) * ry);
    await new Promise((r) => setTimeout(r, 6));
  }
  const cls = await page.evaluate(() => document.querySelector(".gc")!.className);
  if (where === "bg" ? !/panning/.test(cls) : !/dragging/.test(cls)) throw new Error(`not a ${where} drag: ${cls}`);
  await page.mouse.up();
}

const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const results: Result[] = [];
const open = async (mode: string) => {
  await page.goto(`${base}?graph=big&n=${n}&mode=${mode}&theme=light`);
  await page.waitForSelector(".gc .gn");
  await page.waitForTimeout(400);
};
const count = async () => page.locator(".gn").count();

await open("view");
const nodes = await count();
const wires = await page.locator(".gc-world path.gw").count();
results.push(await measure(page, "pan, as it opens (readable)"));
await page.locator(".gc").focus();
await page.keyboard.press("f");
await page.waitForTimeout(300);
results.push(await measure(page, "pan, all nodes in view (Fit)"));
await page.locator('.gc-zoom [aria-label="Zoom in"]').click({ clickCount: 5, delay: 30 });
await page.waitForTimeout(300);
results.push(await measure(page, "pan, zoomed part way"));
await open("run");
results.push(await measure(page, "pan, run mode"));
await open("edit");
results.push(await measure(page, "pan, edit mode"));
// dragging one node redraws its wires each frame: not asked for, but worth knowing
await open("edit");
results.push(await measure(page, "drag one node, edit mode", "node"));
await close();

const report = { nodes, wires, viewport: "1440x900 @2x", chrome: shell ? "headless shell 1155 (software drawing)" : "Chromium 1155, new headless", results };
writeFileSync(join(out, "graph-bench.json"), JSON.stringify(report, null, 2) + "\n");
console.log(`${nodes} nodes, ${wires} wires`);
console.table(results);
