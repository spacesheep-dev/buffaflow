// Stills of the graph canvas: view, edit and run, light and dark, 1440 and 390 wide (a phone looks and doesn't edit).
//   node scripts/graph-stills.ts [outDir] [--only <part of a name>]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { OUT, startPage } from "./graph-page.ts";

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]! : "";
const out = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--only") ?? OUT;
mkdirSync(out, { recursive: true });
const { base, browser, close } = await startPage();
const shots: string[] = [];

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`${base}?${query}`);
  await page.waitForSelector(".gc .gn");
  await page.waitForTimeout(250);
}
async function shot(page: Page, name: string): Promise<void> {
  if (only && !name.includes(only)) return;
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  shots.push(file);
}
/** A close-up of one node, hovered: its ports as a hover shows them. */
async function hovered(page: Page, name: string, node: string): Promise<void> {
  if (only && !name.includes(only)) return;
  const box = page.locator(`.gn[data-node="${node}"]`);
  await box.hover();
  await page.waitForTimeout(100);
  const b = (await box.boundingBox())!;
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file, clip: { x: Math.max(0, b.x - 140), y: Math.max(0, b.y - 50), width: b.width + 280, height: b.height + 100 } });
  shots.push(file);
}
const pin = (page: Page, node: string, port: string) => page.locator(`.gn[data-node="${node}"] .gp[data-port="${port}"] .pin`);

for (const w of [1440, 390]) {
  for (const theme of ["light", "dark"] as const) {
    const tag = `${w}-${theme}`;
    const ctx = await browser.newContext({ viewport: { width: w, height: w > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme, hasTouch: w < 600 });
    const page = await ctx.newPage();

    await open(page, `graph=demo&mode=view&theme=${theme}`);
    await shot(page, `graph-view-${tag}`);

    if (w > 600) {
      // an action's failed: shown on hover once then is wired (Ask the author), not before (Post notes)
      await hovered(page, `graph-failed-then-wired-${tag}`, "ok");
      await hovered(page, `graph-failed-then-unwired-${tag}`, "post");
    }

    await open(page, `graph=demo&mode=run&theme=${theme}&select=flag`);
    await shot(page, `graph-run-${tag}`);

    if (w > 600) {
      // edit: a node selected, its panel open, and the graph's problems on nodes and ports
      await open(page, `graph=demo&mode=edit&theme=${theme}`);
      await page.locator('.gn[data-node="post"] .gn-h').click();
      await shot(page, `graph-edit-panel-${tag}`);

      // the problems list
      await page.keyboard.press("Escape");
      await page.locator(".gc-bar .btn", { hasText: /problem/ }).click();
      await shot(page, `graph-edit-problems-${tag}`);
      await page.keyboard.press("Escape");

      // the add-node list
      await page.locator(".gc-bar .btn", { hasText: "+ Node" }).click();
      await page.waitForTimeout(100);
      await shot(page, `graph-edit-add-${tag}`);
      await page.keyboard.press("Escape");

      // a wire mid-drag: ports it may land on stay bright, and it has snapped to one
      const from = (await pin(page, "owner", "out|record").boundingBox())!;
      const to = (await pin(page, "ok", "in|who").boundingBox())!;
      await page.mouse.move(from.x + 5, from.y + 5);
      await page.mouse.down();
      await page.mouse.move(to.x - 40, to.y + 30, { steps: 6 });
      await page.mouse.move(to.x - 6, to.y + 9, { steps: 3 });
      await page.waitForTimeout(120);
      await shot(page, `graph-edit-wire-${tag}`);
      await page.mouse.up();

      // 500 nodes, laid out by itself
      await open(page, `graph=big&n=500&mode=view&theme=${theme}`);
      await shot(page, `graph-500-${tag}`);
      // and all of it at once: Fit
      await page.locator(".gc").focus();
      await page.keyboard.press("f");
      await page.waitForTimeout(400);
      await shot(page, `graph-500-fit-${tag}`);
    }
    await ctx.close();
  }
}
await close();
console.log(shots.join("\n"));
