// Stills of a long Waiting on you: the card drawn from its list row while its view is on the way, the same card once it is, and the
// "Showing 20 of N. Show 20 more" line at rest, under the pointer and with keyboard focus. 1440 and 390 wide,
// light and dark.
//
//   node scripts/stills-waiting.ts [outDir] [--waiting 170]   (run `pnpm build` first; starts the mock on a free port)
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Locator, type Page } from "playwright-core";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const at = args.indexOf("--waiting");
const WAITING = at >= 0 ? Number(args[at + 1]) : 170;
const out = args[0] && !args[0].startsWith("--") ? args[0] : join(tmpdir(), "buffaflow-waiting");
mkdirSync(out, { recursive: true });
const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");

const port = await new Promise<number>((ok) => {
  const probe = createServer().listen(0, () => {
    const p = (probe.address() as AddressInfo).port;
    probe.close(() => ok(p));
  });
});
const mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MOCK_WAITING: String(WAITING) } });
await new Promise<void>((ok) => mock.stdout!.once("data", () => ok()));
const origin = `http://localhost:${port}`;

const browser = await chromium.launch({ executablePath: CHROME });
const shots: string[] = [];
const has = (page: Page, sel: string, want: boolean) =>
  page.waitForFunction(([s, w]) => !!document.querySelector("buffaflow-app")?.shadowRoot?.querySelector(s as string) === w, [sel, want] as const, { timeout: 30000 });

async function closeUp(page: Page, el: Locator, name: string, pad = 24) {
  await el.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250); // hover transitions
  const b = (await el.boundingBox())!;
  const view = page.viewportSize()!;
  const x = Math.max(0, b.x - pad);
  const y = Math.max(0, b.y - pad);
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file, clip: { x, y, width: Math.min(view.width - x, b.width + 2 * pad), height: Math.min(view.height - y, b.height + 2 * pad) } });
  shots.push(file);
}

try {
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1440, 390]) {
      const tag = `${width}-${theme}`;
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2, colorScheme: theme });

      // the card before its view is back: every answer is 2.5 s late, so the list is drawn and the views are not
      let page = await ctx.newPage();
      await page.goto(`${origin}/?theme=${theme}&base=${encodeURIComponent(`${origin}/x/slow-2500`)}#/waiting`);
      await has(page, ".ap-filling", true);
      await page.waitForTimeout(300);
      const file = join(out, `filling-screen-${tag}.png`);
      await page.screenshot({ path: file });
      shots.push(file);
      const run = await page.locator(".ap-filling").first().locator(".ap-link").getAttribute("href");
      await closeUp(page, page.locator(".ap-filling").first(), `filling-card-${tag}`);
      // the same card once its view is back: it should stand where the placeholder stood, as tall
      const card = page.locator(`.ap-ask:not(.ap-filling):has(.ap-link[href="${run}"])`);
      await card.waitFor({ timeout: 30000 });
      await closeUp(page, card, `filled-card-${tag}`);
      await page.close();

      // the line under the 20 cards
      for (const how of ["rest", "hover", "focus"] as const) {
        page = await ctx.newPage();
        await page.goto(`${origin}/?theme=${theme}&base=${encodeURIComponent(origin)}#/waiting`);
        await has(page, ".ap-ask", true);
        await has(page, ".ap-filling", false);
        const line = page.locator(".ap-note", { hasText: "Showing" });
        const button = line.locator("button");
        await line.scrollIntoViewIfNeeded();
        if (how === "hover") await button.hover();
        if (how === "focus") {
          await page.keyboard.press("Tab"); // keyboard first, so focus shows as keyboard focus
          await button.focus();
        }
        await closeUp(page, line, `more-${how}-${tag}`);
        await page.close();
      }
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  mock.kill();
}
console.log(`${shots.length} stills in ${out}`);
