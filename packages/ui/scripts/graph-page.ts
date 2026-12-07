// The canvas's own page (graph.html) on a Vite dev server, with a headless Chrome looking at it: shared by the
// stills, the checks and the speed test.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { createServer } from "vite";

const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");
export const OUT = join(homedir(), "Documents/message-board/output/proj-54-build/full");

export async function startPage(): Promise<{ base: string; browser: Browser; close: () => Promise<void> }> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const server = await createServer({ root, logLevel: "error", server: { port: 5300 + Math.floor(Math.random() * 400), strictPort: false } });
  await server.listen();
  const base = `${server.resolvedUrls!.local[0]!.replace(/\/$/, "")}/graph.html`;
  const browser = await chromium.launch({ executablePath: CHROME });
  return { base, browser, close: async () => (await browser.close(), await server.close()) };
}
