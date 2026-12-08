// Stills of every screen and state of <graph-runs> (runs.html), at 1440 and 390 wide, light and dark: the evidence
// for review. The whole app's screens are scripts/stills-app.ts.
//
//   node scripts/stills.ts [outDir] [--base http://localhost:8787]   (builds nothing: run `pnpm build` first)
//
// Without --base it starts the mock server on a free port. The states come from the mock's /x/<flags>/ paths,
// "offline" from cutting the browser's network after a first visit filled the cache.
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import type { RunStatus } from "@buffaflow/core";
import { engineAt } from "./engine.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const baseArg = args.indexOf("--base");
const out = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--base") ?? join(homedir(), "Documents/message-board/output/proj-54-build");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]! : "";
mkdirSync(out, { recursive: true });

const CHROME =
  process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");

let base = baseArg > 0 ? args[baseArg + 1]! : "";
const REAL = !!base;
/** The seed's runs carry their workflow's id; the mock's, a name. */
const W = REAL
  ? { release: "release", invoice: "invoice", onboard: "onboard", triage: "triage" }
  : { release: "Release notes", invoice: "Invoice totals", onboard: "Onboard new member", triage: "Triage new issue" };
let mock: ReturnType<typeof spawn> | undefined;
if (!base) {
  // a port the OS says is free: a random one in a fixed range can land on another dev server, and the stills then
  // show that server's page
  const port = await new Promise<number>((ok) => {
    const probe = createServer().listen(0, () => {
      const p = (probe.address() as AddressInfo).port;
      probe.close(() => ok(p));
    });
  });
  mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok) => mock!.stdout!.once("data", () => ok()));
  base = `http://localhost:${port}`;
}

const browser = await chromium.launch({ executablePath: CHROME });
const widths = [1440, 390];
const themes = ["light", "dark"] as const;
const shots: string[] = [];

async function shot(page: Page, name: string): Promise<void> {
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  shots.push(file);
}

/** Open the app at `engine` (the base-url), optionally on a run, and wait for it to settle. */
async function open(page: Page, engine: string, theme: string, hash = "", settle = true): Promise<void> {
  await page.goto(`${base}/runs.html?theme=${theme}&base=${encodeURIComponent(engine)}${hash}`);
  if (settle) {
    await page.waitForFunction(() => {
      const r = document.querySelector("graph-runs")?.shadowRoot;
      return !!r && !r.querySelector(".progress") && !r.querySelector(".skel");
    }, undefined, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
}

/** The failed run to show: "Release notes" (design B's run) when there is one, else the first failed. */
const failedRunId = async (): Promise<string> => {
  const runs = await engineAt(base).runs({ status: ["failed"], limit: 50 });
  return (runs.find((x) => x.workflow === W.release) ?? runs[0]!).run;
};
const runOf = async (workflow: string, status = ""): Promise<string> => {
  for (let i = 0; i < 40; i++) {
    const [r] = await engineAt(base).runs({ workflow, ...(status ? { status: [status as RunStatus] } : {}), limit: 1 });
    if (r) return r.run;
    await new Promise((ok) => setTimeout(ok, 500)); // the live run restarts every few seconds
  }
  throw new Error(`no ${status} run of ${workflow}`);
};

for (const w of widths) {
  for (const theme of themes) {
    const tag = `${w}-${theme}`;
    const ctx = await browser.newContext({ viewport: { width: w, height: w > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme });
    const page = await ctx.newPage();
    const want = (n: string) => !only || n.includes(only);

    // the list (on a phone, the list screen; wide, the list with the first run)
    if (want("list")) {
      await open(page, base, theme);
      await shot(page, `list-${tag}`);
    }
    // a failed run
    const failed = await failedRunId();
    if (want("failed")) {
      await open(page, base, theme, `#/runs/${failed}`);
      await shot(page, `run-failed-${tag}`);
    }
    // hover and focus, wide only (a phone has neither): a hovered packed row, a hovered failed try with its
    // tooltip, and the focus ring on each action button (Cancel run shows only on live or waiting runs)
    if (w > 600 && want("hover")) {
      await open(page, base, theme, `#/runs/${failed}`);
      const lanes = page.locator("graph-runs .lane");
      const packed = lanes.filter({ hasText: /items/ }).first();
      await packed.locator(".lbl").hover();
      await page.waitForTimeout(150);
      await shot(page, `hover-row-${tag}`);
      await page.locator("graph-runs .b.fail:not(.span)").nth(1).hover(); // try 2, not the For each's span
      await page.waitForTimeout(150);
      await shot(page, `hover-fail-${tag}`);
      await page.mouse.move(0, 0);
    }
    if (w > 600 && want("focus")) {
      const head = async (name: string, label: RegExp, run: string) => {
        await open(page, base, theme, `#/runs/${run}`);
        const b = page.locator("graph-runs .head .actions button", { hasText: label });
        if (!(await b.isEnabled().catch(() => false))) return console.error(`focus: ${name} is not enabled on ${run}`);
        await page.keyboard.press("Shift"); // keyboard modality, so :focus-visible matches
        await b.focus();
        await page.waitForTimeout(100);
        const box = (await page.locator("graph-runs .head").boundingBox())!;
        const file = join(out, `focus-${name}-${tag}.png`);
        await page.screenshot({ path: file, clip: { x: box.x + box.width - 560, y: box.y, width: 560, height: box.height } });
        shots.push(file);
      };
      await head("retry", /Retry step/, failed);
      await head("reset", /Reset/, failed);
      const waiting = await runOf(W.onboard);
      await head("event", /Event/, waiting);
      await head("cancel", /Cancel run/, waiting);
    }
    // a run with waits of days, squashed
    if (want("waits")) {
      await open(page, base, theme, `#/runs/${await runOf(W.onboard)}`);
      await shot(page, `run-waits-${tag}`);
    }
    // a live run
    if (want("live")) {
      await open(page, base, theme, `#/runs/${await runOf(W.triage, "running")}`);
      await page.waitForTimeout(1500);
      await shot(page, `run-live-${tag}`);
    }
    // loading: last data shown at once, refreshing underneath (cache filled by the visits above; the engine is slow)
    if (want("loading")) {
      await open(page, base, theme, `#/runs/${failed}`);
      // the same engine, answering slowly: what was loaded before shows at once, refreshing underneath
      await page.route(/\/buffaflow\.v1\./, async (route) => {
        await new Promise((r) => setTimeout(r, 8000));
        await route.continue().catch(() => {});
      });
      await page.reload({ waitUntil: "domcontentloaded" }); // the same URL: goto would only change the hash
      await page.waitForTimeout(700);
      await shot(page, `state-loading-${tag}`);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      // and with nothing cached: skeletons
      const fresh = await browser.newContext({ viewport: { width: w, height: w > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme });
      const p2 = await fresh.newPage();
      await open(p2, `${base}/x/slow-8000`, theme, w > 600 ? `#/runs/${failed}` : "", false);
      await p2.waitForTimeout(700);
      await shot(p2, `state-loading-cold-${tag}`);
      await fresh.close();
    }
    // empty
    if (want("empty")) {
      await open(page, `${base}/x/empty`, theme, "");
      await shot(page, `state-empty-${tag}`);
    }
    // error: the run fails to load, with where and Retry
    if (want("error")) {
      const fresh = await browser.newContext({ viewport: { width: w, height: w > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme });
      const p2 = await fresh.newPage();
      await open(p2, `${base}/x/fail-run`, theme, `#/runs/${failed}`);
      await shot(p2, `state-error-${tag}`);
      await fresh.close();
    }
    // offline: the network goes, the last data stays
    if (want("offline")) {
      await open(page, base, theme, `#/runs/${failed}`);
      await ctx.setOffline(true);
      // the next request finds no network: step to the next run and back, which reloads this one
      await page.keyboard.press("j");
      await page.waitForTimeout(300);
      await page.keyboard.press("k");
      await page.waitForTimeout(1200);
      await shot(page, `state-offline-${tag}`);
      await ctx.setOffline(false);
    }
    await ctx.close();
  }
}

await browser.close();
mock?.kill();
console.log(shots.join("\n"));
