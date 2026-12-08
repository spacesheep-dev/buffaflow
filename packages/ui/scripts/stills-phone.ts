// Stills of what a phone gets of a workflow made on a wide screen: the Workflows cards with long ids beside their
// names, and the view-only graph of a workflow whose steps were placed in a row. 390 and 1440 wide, light and dark.
//
//   node scripts/stills-phone.ts [outDir]   (run `pnpm build` first; starts the mock on a free port)
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { libraryOverConnect } from "../src/library-client.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = process.argv[2] ?? join(tmpdir(), "buffaflow-phone");
mkdirSync(out, { recursive: true });
const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");

const port = await new Promise<number>((ok) => {
  const probe = createServer().listen(0, () => {
    const p = (probe.address() as AddressInfo).port;
    probe.close(() => ok(p));
  });
});
const mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((ok) => mock.stdout!.once("data", () => ok()));
const origin = `http://localhost:${port}`;

// two workflows as a desktop saves them: a name that isn't the id, and every step placed, five in a row
const lib = libraryOverConnect(origin);
const first = (await lib.listWorkflows())[0]!.id;
const graph = (await lib.getWorkflow(first)).graph;
graph.nodes.slice(0, 5).forEach((n, i) => (n.at = { x: i * 280, y: 0 }));
graph.nodes.slice(5).forEach((n, i) => (n.at = { x: i * 280, y: 260 }));
const MADE = [
  ["task-triage-weekly-digest-for-the-platform-team", "Weekly digest for the platform team"],
  ["e2e-phone-1765210000000-archive-and-restore", "Archive and restore"],
] as const;
for (const [id, name] of MADE) await lib.saveWorkflow(id, graph, name);

const browser = await chromium.launch({ executablePath: CHROME });
const shots: string[] = [];
const has = (page: Page, sel: string) => page.waitForFunction((s) => !!document.querySelector("buffaflow-app")?.shadowRoot?.querySelector(s), sel, { timeout: 30000 });

try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [390, 1440]) {
      const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme, hasTouch: width < 600, isMobile: width < 600 });
      const page = await ctx.newPage();
      const shot = async (name: string) => {
        const file = join(out, `${name}-${width}-${theme}.png`);
        await page.screenshot({ path: file });
        shots.push(file);
      };
      await page.goto(`${origin}/?theme=${theme}&base=${encodeURIComponent(origin)}#/workflows`);
      await has(page, ".ap-wf");
      await page.locator(".ap-wf", { hasText: MADE[0][1] }).scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);
      await shot("cards");
      await page.goto(`${origin}/?theme=${theme}&base=${encodeURIComponent(origin)}#/workflows/${MADE[0][0]}`);
      await has(page, ".gc .gn");
      // as the page opens, not scrolled: the header's row of buttons, the line of problems and the graph's box
      await page.waitForTimeout(500);
      await shot("graph");
      const box = await page.evaluate(() => {
        const r = document.querySelector("buffaflow-app")!.shadowRoot!;
        const c = r.querySelector(".ed-canvas")!.getBoundingClientRect();
        const ns = [...r.querySelectorAll(".gc .gn")].map((n) => n.getBoundingClientRect());
        return { top: Math.round(c.top), height: Math.round(c.height), whole: ns.every((b) => b.left >= c.left && b.right <= c.right && b.top >= c.top && b.bottom <= c.bottom), view: innerHeight };
      });
      const tops = await page.evaluate(() => {
        const r = document.querySelector("buffaflow-app")!.shadowRoot!;
        return [".ap-crumbs", ".ap-title", ".ed-check"].map((q) => Math.round(r.querySelector(q)!.getBoundingClientRect().top * 100) / 100).join(", ");
      });
      console.log(`graph-${width}-${theme}: crumbs, title and problems line start at ${tops} px`);
      console.log(`graph-${width}-${theme}: box ${box.height} px tall at ${box.top} of ${box.view}, every step in it: ${box.whole}`);
      if (width < 600) {
        // a page longer than the screen (a workflow in one column), scrolled: its header slides under the back row,
        // which has a line under it from the first pixel scrolled and none before
        await page.goto(`${origin}/?theme=${theme}&base=${encodeURIComponent(origin)}#/workflows/${encodeURIComponent(first)}`);
        await has(page, ".gc .gn");
        await page.waitForTimeout(500);
        const lined = () =>
          page.evaluate(() => {
            const r = document.querySelector("buffaflow-app")!.shadowRoot!;
            return { at: r.querySelector(".pbody")!.scrollTop, line: getComputedStyle(r.querySelector(".ap-crumbs")!).boxShadow !== "none" };
          });
        // a tall graph in one column opens readable: its box ends above the fold, the zoom bar in view
        await shot("tall");
        const tall = await page.evaluate(() => {
          const r = document.querySelector("buffaflow-app")!.shadowRoot!;
          const c = r.querySelector(".ed-canvas")!.getBoundingClientRect();
          const z = r.querySelector(".gc-zoom")!.getBoundingClientRect();
          return { top: Math.round(c.top), bottom: Math.round(c.bottom), zoom: Math.round(z.bottom), view: innerHeight, pct: r.querySelector(".gc-zoom .pct")?.textContent };
        });
        console.log(`tall-${width}-${theme}: box ${tall.top} to ${tall.bottom} of ${tall.view}, zoom bar ends at ${tall.zoom}, at ${tall.pct}`);
        // on a short screen the box keeps its 280 px, so the page is longer than the screen and scrolls
        await page.setViewportSize({ width, height: 560 });
        await page.waitForTimeout(300);
        const short = await page.evaluate(() => Math.round(document.querySelector("buffaflow-app")!.shadowRoot!.querySelector(".ed-canvas")!.getBoundingClientRect().height));
        const firstTop = await page.evaluate(() => {
          const r = document.querySelector("buffaflow-app")!.shadowRoot!;
          return Math.round((r.querySelector(".gn.k-event") ?? r.querySelector(".gn"))!.getBoundingClientRect().top - r.querySelector(".gc")!.getBoundingClientRect().top);
        });
        await shot("short");
        console.log(`short-${width}-${theme}: at 560 tall the box is ${short} px, the first step's top ${firstTop} px under the box's`);
        const before = await lined();
        await page.evaluate(() => document.querySelector("buffaflow-app")!.shadowRoot!.querySelector(".pbody")!.scrollTo(0, 114));
        await page.waitForTimeout(300);
        const after = await lined();
        await shot("scrolled");
        console.log(`scrolled-${width}-${theme}: line at ${before.at} px: ${before.line}, at ${after.at} px: ${after.line}`);
      }
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  mock.kill();
}
console.log(shots.join("\n"));
