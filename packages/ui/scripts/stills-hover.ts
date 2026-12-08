// Close-up stills of hover and keyboard focus on the runs screens: a Runs row, a filter chip, and the Yes button on
// an ask card, at 1440 wide, light and dark.
//
//   node scripts/stills-hover.ts [outDir]   (run `pnpm build` first; starts the mock server on a free port)
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Locator, type Page } from "playwright-core";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = process.argv[2] ?? join(tmpdir(), "buffaflow-hover");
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
const base = `http://localhost:${port}`;

const browser = await chromium.launch({ executablePath: CHROME });
const shots: string[] = [];

async function open(page: Page, theme: string, hash: string) {
  await page.goto(`${base}/?theme=${theme}&base=${encodeURIComponent(base)}${hash}`);
  await page
    .waitForFunction(() => {
      const r = document.querySelector("buffaflow-app")?.shadowRoot;
      return !!r && !!r.querySelector(".shell-main > *") && !r.querySelector(".progress") && !r.querySelector(".skel");
    }, undefined, { timeout: 15000 })
    .catch(() => {});
  await page.waitForTimeout(400);
}

/** The element and some room around it. */
async function closeUp(page: Page, el: Locator, name: string, pad = 28) {
  await page.waitForTimeout(250); // hover transitions
  const b = (await el.boundingBox())!;
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file, clip: { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad), width: b.width + 2 * pad, height: b.height + 2 * pad } });
  shots.push(file);
}

const CASES: Array<{ name: string; hash: string; el: (p: Page) => Locator }> = [
  { name: "runs-row", hash: "#/runs", el: (p) => p.locator(".fr-table tbody tr").nth(1) },
  { name: "filter-chip", hash: "#/runs", el: (p) => p.locator(".k-chips .k-chip").nth(1) },
  { name: "ask-yes", hash: "#/waiting", el: (p) => p.locator(".ap-ask .k-btn", { hasText: /^Yes$/ }).first() },
];

for (const theme of ["light", "dark"]) {
  for (const c of CASES) {
    for (const how of ["hover", "focus"] as const) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme as "light" | "dark" });
      const page = await ctx.newPage();
      await open(page, theme, c.hash);
      const el = c.el(page);
      if (how === "hover") await el.hover();
      else {
        await page.keyboard.press("Tab"); // keyboard first, so focus shows as keyboard focus
        // a row takes focus through its link
        const target = c.name === "runs-row" ? el.locator("a").first() : el;
        await target.focus();
      }
      await closeUp(page, el, `${c.name}-${how}-1440-${theme}`);
      await ctx.close();
    }
  }
}

await browser.close();
mock.kill();
console.log(`${shots.length} stills in ${out}`);
