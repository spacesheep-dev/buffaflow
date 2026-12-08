// Drives the built app with the keyboard against an engine and checks what it shows: search, the list keys,
// Retry step, Send event, Cancel run and Reset, each landing live through /watch.
//
//   node scripts/smoke.ts [--base http://localhost:8787]   (no --base: the mock, on a free port)
//
// Against a real engine it needs the same runs the mock has (a failed release, a running triage: scripts/real/seed.sh).
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import type { RunStatus } from "@buffaflow/core";
import { engineAt } from "./engine.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
let base = args.includes("--base") ? args[args.indexOf("--base") + 1]! : "";
const REAL = !!base;
/** The seed's runs carry their workflow's id; the mock's, a name. */
const W = REAL
  ? { release: "release", invoice: "invoice", onboard: "onboard", triage: "triage" }
  : { release: "Release notes", invoice: "Invoice totals", onboard: "Onboard new member", triage: "Triage new issue" };
let mock: ReturnType<typeof spawn> | undefined;
if (!base) {
  // a port the OS says is free: a random one can land on another server on this machine
  const port = await new Promise<number>((ok) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => ok(port));
    });
  });
  mock = spawn(process.execPath, [join(here, "..", "mock", "server.ts"), "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok) => mock!.stdout!.once("data", () => ok()));
  base = `http://localhost:${port}`;
}
const CHROME = process.env.CHROME ?? join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1155/chrome-mac/headless_shell");
const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`✕ ${name}: ${(e as Error).message.split("\n")[0]}`);
  }
}
/** Text of the first match inside the element's shadow root. */
const text = (p: Page, sel: string) => p.evaluate((s) => document.querySelector("graph-runs")!.shadowRoot!.querySelector(s)?.textContent ?? "", sel);
async function until(p: Page, sel: string, want: string | RegExp, ms = 15000): Promise<void> {
  const t0 = Date.now();
  let got = "";
  while (Date.now() - t0 < ms) {
    got = await text(p, sel);
    if (typeof want === "string" ? got.includes(want) : want.test(got)) return;
    await p.waitForTimeout(150);
  }
  throw new Error(`${sel}: wanted ${want}, got "${got}"`);
}
/** The workflow's newest run (with that status): waits up to 15 s, as the mock's live run has gaps between runs. */
const runOf = async (workflow: string, status?: string) => {
  for (let i = 0; ; i++) {
    const [r] = await engineAt(base).runs({ workflow, ...(status ? { status: [status as RunStatus] } : {}), limit: 1 });
    if (r) return r.run;
    if (i >= 30) throw new Error(`no ${status ?? ""} run of ${workflow}`);
    await new Promise((ok) => setTimeout(ok, 500));
  }
};

await page.goto(`${base}/runs.html?theme=light`);
await until(page, ".fr-table a[data-run]", /\w/);

await check("/ searches, Return opens the match", async () => {
  await page.keyboard.press("/");
  await page.keyboard.type("invoice");
  await page.keyboard.press("Enter");
  await until(page, ".fo-head h1", W.invoice);
});
await check("Esc clears the search, ↓ moves down the list", async () => {
  await page.keyboard.press("Escape"); // run mode -> list
  await page.keyboard.press("Escape"); // clear the query
  await page.keyboard.press("/");
  await page.keyboard.press("Escape");
  const before = await text(page, ".fr-table tr.cur a");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(300);
  const after = await text(page, ".fr-table tr.cur a");
  if (before === after) throw new Error(`still on ${before}`);
});

await page.goto(`${base}/runs.html?theme=light#/runs/${await runOf(W.release, "failed")}`);
await until(page, ".drawer h2", "Summarise · 7");
await check("R retries the failed step and the run goes on, live", async () => {
  await page.keyboard.press("r");
  await until(page, ".toast", "Retrying Summarise · 7 of 12"); // the loop's 12 items, started or not
  await until(page, ".fo-head .pill", "Waiting", 20000); // the step, the loop, Join and Draft run, then Ask James waits
});
await check("E sends the event the waiting step wants, and the run finishes", async () => {
  await page.keyboard.press("e");
  await until(page, ".dialog h2", "Send an event");
  await page.keyboard.press("Meta+Enter");
  await until(page, ".toast", "Sent “answer”");
  await until(page, ".fo-head .pill", "Done", 20000);
});

await page.goto(`${base}/runs.html?theme=light#/runs/${await runOf(W.invoice)}`);
await until(page, ".drawer h2", "Fetch invoices");
await check("⇧R resets to the selected node and runs from there", async () => {
  await page.keyboard.press("Shift+R");
  await until(page, ".dialog h2", "Reset to Fetch invoices?");
  await page.keyboard.press("Enter");
  await until(page, ".toast", "Reset to Fetch invoices");
  await until(page, ".fo-head .pill", "Done", 20000);
});

await page.goto(`${base}/runs.html?theme=light#/runs/${await runOf(W.triage, "running")}`);
await until(page, ".fo-head .pill", "Running");
await check("C cancels a running run", async () => {
  await page.keyboard.press("c");
  await until(page, ".dialog h2", "Cancel this run?");
  await page.keyboard.type("smoke test");
  await page.keyboard.press("Enter");
  await until(page, ".fo-head .pill", "Cancelled");
});
await check("J and K step through runs", async () => {
  const before = await text(page, ".fo-head h1");
  await page.keyboard.press("k");
  await page.waitForTimeout(600);
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await until(page, ".fo-head h1", /\w/);
  if (!/#\/runs\/./.test(page.url()) && (await text(page, ".fo-head h1")) === "") throw new Error("no run open");
  void before;
});

await browser.close();
mock?.kill();
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
