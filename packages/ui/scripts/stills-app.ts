// Stills of <buffaflow-app>, the library's whole UI: each section and the four states (loading, empty, error,
// offline), at 1440 and 390 wide, light and dark.
//
//   node scripts/stills-app.ts [outDir] [--base http://localhost:8787] [--only workflows]   (run `pnpm build` first)
//
// Without --base it starts the mock server on a free port; the states come from its /x/<flags>/ paths.
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { engineAt } from "./engine.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const VALUED = ["--base", "--workflow", "--only"];
const out = args.find((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1] ?? "")) ?? join(homedir(), "Documents/message-board/output/proj-54-build/full");
const only = flag("--only") ?? "";
const noStates = args.includes("--no-states");
/** The workflow to show: the mock's "Release notes", or the real seed's "release". */
const WF = encodeURIComponent(flag("--workflow") ?? "Release notes");
mkdirSync(out, { recursive: true });

const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");

let base = flag("--base") ?? "";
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

const browser: Browser = await chromium.launch({ executablePath: CHROME });
const shots: string[] = [];
const errors: string[] = [];

async function shot(page: Page, name: string): Promise<void> {
  const file = join(out, `${name}.png`);
  await page.screenshot({ path: file });
  shots.push(file);
}

const settle = async (page: Page) => {
  await page
    .waitForFunction(() => {
      const r = document.querySelector("buffaflow-app")?.shadowRoot;
      return !!r && !!r.querySelector(".shell-main > *") && !r.querySelector(".progress") && !r.querySelector(".skel");
    }, undefined, { timeout: 15000 })
    .catch(() => {});
  await page.waitForTimeout(350);
};

async function open(page: Page, engine: string, theme: string, hash: string, wait = true): Promise<void> {
  await page.goto(`${base}/?theme=${theme}&base=${encodeURIComponent(engine)}${hash}`);
  if (wait) await settle(page);
}

const failedRun = async () => {
  const runs = await engineAt(base).runs({ status: ["failed"], limit: 50 });
  return (runs.find((x) => x.workflow === "Release notes" || x.workflow === decodeURIComponent(WF)) ?? runs[0]!).run;
};

const PAGES: Array<[string, string]> = [
  ["runs-list", "#/runs"],
  ["workflows", "#/workflows"],
  ["editor", `#/workflows/${WF}`],
  ["waiting", "#/waiting"],
  ["node-types", "#/node-types"],
  ["settings", "#/settings"],
];

for (const w of [1440, 390]) {
  for (const theme of ["light", "dark"] as const) {
    const tag = `${w}-${theme}`;
    const size = { viewport: { width: w, height: w > 600 ? 900 : 844 }, deviceScaleFactor: 2, colorScheme: theme } as const;
    const ctx = await browser.newContext(size);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(`${tag}: ${e.message}`));
    const want = (n: string) => !only || n.includes(only);

    for (const [name, hash] of PAGES) {
      if (!want(name)) continue;
      await open(page, base, theme, hash);
      await shot(page, `${name}-${tag}`);
    }
    if (want("editor")) {
      // a step picked: the canvas's panel opens beside it, with its settings and inputs (a phone only looks)
      await open(page, base, theme, `#/workflows/${WF}`);
      // a phone opens at the start and only looks: the tap is on a step in view (.gc clips, so nothing scrolls to one)
      await page.locator("buffaflow-app .gn", { hasText: w > 600 ? "Summarise" : "Get PR" }).first().click();
      await page.waitForTimeout(200);
      await shot(page, `editor-node-${tag}`);
    }
    if (want("start")) {
      await open(page, base, theme, `#/workflows/${WF}/start`);
      await shot(page, `start-${tag}`);
    }
    if (want("run")) {
      // a failed run: its graph, the failed step brought forward
      const failed = await failedRun();
      await open(page, base, theme, `#/runs/${failed}`);
      await page.waitForTimeout(300);
      await shot(page, `run-${tag}`);
      // a click on a node opens its step panel (one in view: the canvas doesn't scroll to a node off its edge)
      await page.locator("buffaflow-app .gn.s-done").first().click();
      await page.waitForTimeout(300);
      if (w < 600) await page.locator("buffaflow-app .drawer").scrollIntoViewIfNeeded();
      await shot(page, `run-step-${tag}`);
      // the same run as a timeline
      await page.locator("buffaflow-app [role=tab]", { hasText: "Timeline" }).click();
      await page.waitForTimeout(300);
      await shot(page, `run-timeline-${tag}`);
      // a run waiting on an answer: the question brought forward
      const asks = await engineAt(base).runs({ status: ["waiting"], limit: 20 });
      const waiting = (asks.find((r) => /answer/.test(r.summary ?? "")) ?? asks[0])?.run;
      if (waiting) {
        await open(page, base, theme, `#/runs/${encodeURIComponent(waiting)}`);
        await page.locator("buffaflow-app [role=tab]", { hasText: "Graph" }).click();
        await page.waitForTimeout(300);
        await shot(page, `run-wait-${tag}`);
      }
    }

    if (w > 600 && (want("hover") || want("editor") || want("workflows"))) {
      // hover and keyboard focus: a workflow card, a node type to drag on, a graph node
      await open(page, base, theme, "#/workflows");
      await page.locator("buffaflow-app .ap-wf").first().hover();
      await page.waitForTimeout(250);
      await shot(page, `hover-workflow-card-${tag}`);
      await page.mouse.move(1, 1);
      await page.keyboard.press("Shift");
      await page.locator("buffaflow-app .ap-wf .ap-link").first().focus();
      await shot(page, `focus-workflow-card-${tag}`);
      await open(page, base, theme, `#/workflows/${WF}`);
      await page.locator("buffaflow-app .ed-type").nth(2).hover();
      await page.waitForTimeout(150);
      await shot(page, `hover-node-type-${tag}`);
      await page.mouse.move(1, 1);
      await page.keyboard.press("Shift");
      await page.locator("buffaflow-app .ed-type").nth(3).focus();
      await shot(page, `focus-node-type-${tag}`);
      await page.evaluate(() => (document.querySelector("buffaflow-app")!.shadowRoot!.activeElement as HTMLElement | null)?.blur());
      await page.locator("buffaflow-app .gn", { hasText: "Get PR" }).first().hover();
      await page.waitForTimeout(250);
      await shot(page, `hover-graph-node-${tag}`);
      // from the keyboard a step is reached from the problems button: Enter opens the list, Enter on one picks its
      // node, centres it left of the panel, and the canvas keeps its ring
      await page.mouse.move(1, 1);
      await page.locator("buffaflow-app .gc-bar .btn", { hasText: /problem/ }).focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(150);
      // a workflow with no problems (the real engine's release) has no list to pick from: no still
      if (await page.locator("buffaflow-app .gc-pop .it").count()) {
        await page.locator("buffaflow-app .gc-pop .it").first().focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(250);
        await shot(page, `focus-graph-node-${tag}`);
      }
    }

    if (!noStates) {
      for (const [name, hash] of PAGES) {
        if (!want(name) && !want("states")) continue;
        // empty
        await open(page, `${base}/x/empty`, theme, hash);
        await shot(page, `state-empty-${name}-${tag}`);
        // error
        const fresh = await browser.newContext(size);
        const p2 = await fresh.newPage();
        await open(p2, `${base}/x/${name === "workflow" ? "fail-run" : "fail-list"}`, theme, hash);
        await shot(p2, `state-error-${name}-${tag}`);
        // loading, nothing cached: skeletons
        await open(p2, `${base}/x/slow-8000`, theme, hash, false);
        await p2.waitForTimeout(700);
        await shot(p2, `state-loading-${name}-${tag}`);
        await fresh.close();
        // offline: loaded once, then the network goes; the last data stays
        await open(page, base, theme, hash);
        await ctx.setOffline(true);
        await page.evaluate(() => dispatchEvent(new Event("online"))); // a refresh now, which finds no network
        await page.waitForTimeout(1200);
        await shot(page, `state-offline-${name}-${tag}`);
        await ctx.setOffline(false);
      }
    }
    await ctx.close();
  }
}

await browser.close();
mock?.kill();
console.log(shots.length, "stills in", out);
if (errors.length) console.log("page errors:\n" + errors.join("\n"));
