// Drives <buffaflow-app> against an engine and checks each section: Workflows, a workflow's graph, starting a run
// from the form (it opens in Runs), a run on its graph, Waiting on you, Node types and Settings.
//
//   node scripts/smoke-app.ts --base http://127.0.0.1:7431 --workflow release   (the real engine: scripts/real/seed.sh,
//   with the graphs of scripts/real copied into its workflows folder)
//   node scripts/smoke-app.ts                                                   (the mock, on a free port)
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { axe, describeFindings } from "./axe.ts";
import { readFileSync } from "node:fs";
import type { Graph } from "@buffaflow/core";
import { engineAt, type Json } from "./engine.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
let base = flag("--base") ?? "";
const wf = flag("--workflow") ?? "Release notes";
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
// --trace <file.zip>: a Playwright trace of the whole pass, kept when a check fails (npx playwright show-trace <file>)
const traceFile = flag("--trace");
if (process.env.LOG_NAV) {
  page.on("console", (m) => m.text().startsWith("NAV") && console.log(m.text().slice(0, 600)));
  await page.addInitScript(() => {
    let n = 0;
    const rs = history.replaceState.bind(history);
    history.replaceState = (d: unknown, t: string, u?: string | URL | null) => {
      if (n++ < 6) console.log("NAV replaceState " + u + "\n" + new Error().stack!.split("\n").slice(2, 9).join("\n"));
      return rs(d, t, u);
    };
    addEventListener("hashchange", () => n < 12 && console.log("NAV hashchange " + location.hash));
  });
}
if (traceFile) await page.context().tracing.start({ screenshots: true, snapshots: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
// Which way each call went: Connect (EngineService, LibraryService), or the old HTTP routes (/v1/...).
const calls = { library: new Set<string>(), engine: new Set<string>(), http: new Set<string>() };
page.on("request", (r) => {
  const path = new URL(r.url()).pathname;
  const rpc = /\/buffaflow\.v1\.(LibraryService|EngineService)\/(\w+)$/.exec(path);
  if (rpc) (rpc[1] === "LibraryService" ? calls.library : calls.engine).add(rpc[2]!);
  else if (/(^|\/)v1\//.test(path)) calls.http.add(path);
});

let passed = 0;
const failures: string[] = [];
const only = flag("--only");
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  if (only && !only.split(",").some((o) => name.includes(o))) return;
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`✕ ${name}: ${(e as Error).message.split("\n")[0]}`);
    if (traceFile) console.log(`  at ${page.url()}`);
  }
}
const q = (sel: string) => page.locator(`buffaflow-app ${sel}`);
const count = (sel: string) => page.evaluate((s) => document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll(s).length, sel);
const text = (sel: string) => page.evaluate((s) => document.querySelector("buffaflow-app")!.shadowRoot!.querySelector(s)?.textContent ?? "", sel);
/** The toast as shown: in a foot strip on screen (.foot-toast), or the shell's pill (.toast). "" when none. */
const toastShown = () =>
  page.evaluate(() => {
    const root = document.querySelector("buffaflow-app")!.shadowRoot!;
    return [...root.querySelectorAll(".foot-toast, .toast")].map((e) => e.textContent ?? "").find((t) => t !== "") ?? "";
  });
async function until(what: string, fn: () => Promise<boolean>, ms = 15000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const go = async (hash: string, theme = "light") => {
  const url = `${base}/?theme=${theme}${hash}`;
  // the same URL again would be no navigation at all, leaving focus where the last check put it: start the page afresh
  if (page.url() === url) await page.reload();
  else await page.goto(url);
  await until("the page", async () => (await count(".shell-main > *")) > 0 && (await count(".progress")) === 0);
};
const eng = engineAt(base);
/** Whether this host keeps a library. The Worker doesn't: its checks then check the library's sections are hidden. */
const LIB = await eng.hasLibrary();
if (!LIB) console.log("no library here (LibraryService unimplemented): the library's checks are skipped, and its sections must be hidden");
let skipped = 0;
/** A check of the library's sections: run only where there is a library. */
async function libCheck(name: string, fn: () => Promise<void>): Promise<void> {
  if (LIB) return check(name, fn);
  if (only && !only.split(",").some((o) => name.includes(o))) return;
  skipped++;
  console.log(`- ${name}: skipped, no library`);
}
type AskNode = { id: string; type: string; label?: string; values?: Record<string, unknown> };
/** How Waiting on you answers an ask on this node (as waiting.tsx's answerFormFor): Yes / No for an approval, its choices, a text box, or JSON. */
const askHas = (node: AskNode | undefined, types: Array<{ name: string; effect?: string; outputs: Array<{ name: string; execution?: boolean; type?: string }> }>): "approval" | "choices" | "text" | "json" => {
  const type = types.find((t) => t.name === node?.type);
  const outs = type?.outputs ?? [];
  // an approval (a type that changes things, not itself an ask): Yes / No
  if (type?.effect === "changes" && !outs.some((o) => o.name === "answer" && !o.execution)) return "approval";
  if (Array.isArray(node?.values?.choices) && node.values.choices.length > 0) return "choices";
  if (outs.some((o) => o.execution && !["then", "failed", "timeout"].includes(o.name))) return "choices";
  const answer = outs.find((o) => o.name === "answer" && !o.execution);
  return answer?.type && ["object", "array", "list"].includes(answer.type) ? "json" : "text";
};
/** The approval workflow's graph: from the library, or the seed's file where there is none. */
const approvalGraph = async (): Promise<Graph | undefined> =>
  LIB ? (await eng.workflow("approval"))?.graph : (JSON.parse(readFileSync(join(here, "real", "approval.json"), "utf8")) as Graph);
/** Whether what has focus (inside the app's shadow root) matches `sel`, and if `inside` is given, sits in a match of it. */
const focusIs = (sel: string, inside?: string, hasText?: string) =>
  page.evaluate(
    ([sel, inside, hasText]) => {
      let el = document.activeElement as HTMLElement | null;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
      if (!el?.matches(sel)) return false;
      const box = inside ? el.closest(inside) : el;
      return !!box && (!hasText || (box.textContent ?? "").includes(hasText));
    },
    [sel, inside ?? "", hasText ?? ""] as const,
  );
/** Tab (or ⇧Tab) until focus is on `sel`: the keyboard's way to a control. */
async function tabTo(sel: string, inside?: string, hasText?: string, max = 80): Promise<void> {
  for (let i = 0; i < max; i++) {
    if (await focusIs(sel, inside, hasText)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${sel}${hasText ? ` in "${hasText}"` : ""}`);
}

await check("axe finds nothing on any page, light and dark, wide and phone", async () => {
  const failed = (await eng.runs({ status: ["failed"], limit: 1 }))[0]?.run;
  const views: Array<[string, string, () => Promise<void>]> = [
    ["runs", "#/runs", async () => {}],
    ...(failed
      ? ([
          ["run", `#/runs/${encodeURIComponent(failed)}`, async () => void (await until("the graph", async () => (await count(".gn")) > 0))],
          ["run timeline", `#/runs/${encodeURIComponent(failed)}`, async () => {
            await until("the graph", async () => (await count(".gn")) > 0);
            await page.keyboard.press("g");
            await until("the timeline", async () => (await count(".lane")) > 0);
          }],
        ] as Array<[string, string, () => Promise<void>]>)
      : []),
    ...(LIB
      ? ([
          ["workflows", "#/workflows", async () => {}],
          ["workflow", `#/workflows/${encodeURIComponent(wf)}`, async () => void (await until("the graph", async () => (await count(".gn")) > 0))],
          ["start", `#/workflows/${encodeURIComponent(wf)}/start`, async () => void (await until("the form", async () => (await count(".st-form")) > 0))],
        ] as Array<[string, string, () => Promise<void>]>)
      : []),
    ["waiting", "#/waiting", async () => void (await until("cards", async () => (await count(".ap-ask")) > 0))],
    ...(LIB
      ? ([
          ["node types", "#/node-types", async () => {}],
          ["settings", "#/settings", async () => {}],
        ] as Array<[string, string, () => Promise<void>]>)
      : []),
  ];
  const found: string[] = [];
  let n = 0;
  for (const [vw, themes] of [[1440, ["light", "dark"]], [390, ["light", "dark"]]] as const) {
    await page.setViewportSize({ width: vw, height: vw > 500 ? 900 : 844 });
    for (const theme of themes) {
      for (const [name, hash, ready] of views) {
        try {
          await go(hash, theme);
          await ready();
        } catch (e) {
          throw new Error(`${name} ${theme} ${vw}: ${(e as Error).message}`);
        }
        await page.waitForTimeout(250);
        const v = await axe(page);
        n += v.reduce((k, x) => k + x.targets.length, 0);
        for (const line of describeFindings(v)) found.push(`${name} ${theme} ${vw}: ${line}`);
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  console.log(`  axe: ${n} violations over ${views.length * 4} views`);
  if (found.length) {
    for (const f of found) console.log(`  ${f}`);
    throw new Error(`${n} axe violations`);
  }
});

/** Tab through the page: what gets focus, in order, and whether it shows that it has it. */
async function tabWalk(steps = 60): Promise<Array<{ what: string; ring: boolean; top: number; left: number }>> {
  // from the top of the document: a stand-in control before the app takes focus, then Tab goes into the app
  await page.evaluate(() => {
    document.getElementById("tab-start")?.remove();
    const b = document.createElement("button");
    b.id = "tab-start";
    b.textContent = "start";
    document.body.prepend(b);
    b.focus();
  });
  const out: Array<{ what: string; ring: boolean; top: number; left: number }> = [];
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("Tab");
    const f = await page.evaluate(() => {
      let el = document.activeElement as HTMLElement | null;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
      if (!el || el === document.body) return undefined;
      if (el.id === "tab-start") return { what: 'button "start', ring: true, top: 0, left: 0 };
      const cs = getComputedStyle(el);
      const ring = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 1) || (cs.boxShadow !== "none" && cs.boxShadow !== "");
      const r = el.getBoundingClientRect();
      const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
      return { what: `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : ""} "${name}"`, ring, top: Math.round(r.top), left: Math.round(r.left) };
    });
    if (!f || f.what.startsWith("button \"start")) break;
    if (out.some((o) => o.what === f.what && o.top === f.top && o.left === f.left)) break; // round the loop
    out.push(f);
  }
  return out;
}

await check("Tab reaches every control in order, each with a focus ring", async () => {
  const failedRun = (await eng.runs({ status: ["failed"], limit: 1 }))[0]?.run;
  const library = LIB ? ["#/workflows", `#/workflows/${encodeURIComponent(wf)}`, "#/node-types", "#/settings"] : [];
  const pages = [...library, "#/waiting", ...(failedRun ? [`#/runs/${encodeURIComponent(failedRun)}`] : [])];
  const bad: string[] = [];
  for (const hash of pages) {
    await go(hash);
    await page.waitForTimeout(300);
    const positive = await page.evaluate(() => [...document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll("[tabindex]")].filter((e) => Number(e.getAttribute("tabindex")) > 0).length);
    if (positive) bad.push(`${hash}: ${positive} elements with a positive tabindex`);
    const walk = await tabWalk();
    if (walk.length < 3) bad.push(`${hash}: Tab reached only ${walk.length} elements`);
    for (const f of walk) if (!f.ring) bad.push(`${hash}: no focus ring on ${f.what}`);
    if (process.env.SHOW_TABS) console.log(`  ${hash}\n${walk.map((f) => `    ${f.ring ? " " : "✕"} ${f.top},${f.left} ${f.what}`).join("\n")}`);
  }
  if (bad.length) {
    for (const b of [...new Set(bad)]) console.log(`  ${b}`);
    throw new Error(`${bad.length} focus problems`);
  }
});

await libCheck("Workflows lists every workflow the engine has", async () => {
  const want = (await eng.workflows())?.length ?? 0;
  if (!want) throw new Error("the engine has no workflows: copy scripts/real/*.json into its workflows folder");
  await go("#/workflows");
  await until(`${want} cards`, async () => (await count(".ap-wfs .ap-wf")) === want);
});

await libCheck("a workflow opens in the editor with every node of its graph; a click opens the picked step", async () => {
  const g = (await eng.workflow(wf))!;
  await go(`#/workflows/${encodeURIComponent(wf)}`);
  await until(`${g.graph.nodes.length} nodes`, async () => (await count(".gn")) === g.graph.nodes.length);
  await q(".gn").first().click();
  await until("the step's panel", async () => (await text(".gc-side h2")).length > 0);
});

await libCheck("the editor: a pick from a port's list, then a quick move to the next field: focus stays there, and the pick stays as it was", async () => {
  if (!mock) return; // the mock's post type has a "choice" port (as); a real engine's types may have none
  const g = (await eng.workflow(wf))!;
  const post = g.graph.nodes.find((n) => n.type === "post")?.id;
  if (!post) throw new Error(`no post step in ${wf}`);
  await go(`#/workflows/${encodeURIComponent(wf)}`);
  // the step may sit off the canvas's visible part: pick it as a pointer would, on the node itself
  const node = q(`.gn[data-node="${post}"]`);
  await node.waitFor({ state: "attached", timeout: 10000 });
  await node.dispatchEvent("pointerdown", { button: 0, isPrimary: true, pointerId: 1, bubbles: true });
  await node.dispatchEvent("pointerup", { button: 0, isPrimary: true, pointerId: 1, bubbles: true });
  // a port's box, by the list it controls
  const box = (port: string) => `input[aria-controls="ref-${post}-${port}-list"]`;
  const as = box("as");
  await q(as).waitFor({ timeout: 10000 });
  await q(as).click();
  await until("the choices", async () => (await count(`[id="ref-${post}-as-list"] li`)) === 2);
  // in one go, as a quick person or script would: pick, then into the next field before the next frame
  const after = await page.evaluate(
    ([as, next, list]) =>
      new Promise<{ focus: string; value: string }>((done) => {
        const root = document.querySelector("buffaflow-app")!.shadowRoot!;
        root.querySelector(`[id="${list}"] li`)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
        root.querySelector<HTMLInputElement>(next)!.focus();
        requestAnimationFrame(() => requestAnimationFrame(() => done({ focus: (root.activeElement as HTMLElement | null)?.getAttribute("aria-controls") ?? "", value: root.querySelector<HTMLInputElement>(as)!.value })));
      }),
    [as, box("channel"), `ref-${post}-as-list`] as const,
  );
  if (after.focus !== `ref-${post}-channel-list`) throw new Error(`the picker took focus back from the next field (focus is on "${after.focus}")`);
  if (after.value !== "Release bot") throw new Error(`the pick reads "${after.value}"`);
  // what typing there does: it lands in the next field, and the pick stays as it was
  await page.keyboard.type("/");
  if ((await page.evaluate((as) => document.querySelector("buffaflow-app")!.shadowRoot!.querySelector<HTMLInputElement>(as)!.value, as)) !== "Release bot") throw new Error("a key for the next field went into the picker");
  await page.keyboard.press("Backspace");
  // a pick with focus still on the box keeps it there, for more typing: the list, the second choice, Enter
  await q(as).click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await until("James picked, focus still on its box", async () => (await q(as).inputValue()) === "James" && (await focusIs(as)), 3000);
  // away, unsaved: the next check's save mustn't pick these edits up
  await go("#/runs");
});

await libCheck("the editor: a node type dragged onto the graph lands there, ⌘S saves it, and Delete and ⌘S take it off again", async () => {
  const before = (await eng.workflow(wf))!.graph.nodes.length;
  await go(`#/workflows/${encodeURIComponent(wf)}`);
  await until("the graph", async () => (await count(".gn[data-node]")) === before);
  await q(".ed-type").filter({ hasText: /^flow\.wait$/ }).first().dragTo(q(".gc"), { targetPosition: { x: 260, y: 220 } });
  await until("a new node", async () => (await count(".gn[data-node]")) === before + 1);
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+s`);
  await until("saved", async () => (await eng.workflow(wf))!.graph.nodes.length === before + 1, 10000);
  await page.keyboard.press("Delete");
  await until("the node gone", async () => (await count(".gn[data-node]")) === before);
  await page.keyboard.press(`${mod}+s`);
  await until("saved again", async () => (await eng.workflow(wf))!.graph.nodes.length === before, 10000);
});

let started = "";
await libCheck("Start a run, keyboard only: its screen takes focus to the first input, Esc goes back, Enter starts the run", async () => {
  await go(`#/workflows/${encodeURIComponent(wf)}`);
  await tabTo("a.k-btn", undefined, "Start a run");
  await page.keyboard.press("Enter");
  await until("the form", async () => (await count(".st-form")) === 1);
  await until("focus in the form", async () => focusIs("*", ".st-form"));
  await page.keyboard.press("Escape");
  await until("the editor again", async () => (await count(".st-form")) === 0 && !/\/start/.test(page.url()));
  await page.goto(`${base}/?theme=light#/workflows/${encodeURIComponent(wf)}/start`);
  await until("the form", async () => (await count(".st-form")) === 1);
  const key = `smoke-${Date.now().toString(36)}`;
  await tabTo(".st-key input", ".st-form");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.type(key);
  await tabTo("button.k-btn[type=submit]", ".st-form");
  await page.keyboard.press("Enter");
  await until("the run's page", async () => /#\/runs\/./.test(page.url()), 10000);
  started = decodeURIComponent(page.url().split("#/runs/")[1]!);
  const runs = { runs: await eng.runs({ workflow: wf, limit: 50 }) };
  if (!runs.runs.some((r) => r.run === started)) throw new Error(`${started} isn't among ${wf}'s runs`);
  await until("its head", async () => (await text(".fo-head h1")).length > 0);
});

await libCheck("the same start key opens the first run, not a second", async () => {
  if (!started) throw new Error("no run started");
  const before = (await eng.runs({ workflow: wf, limit: 500 })).length;
  const key = `smoke-again-${Date.now().toString(36)}`;
  for (let i = 0; i < 2; i++) {
    await go(`#/workflows/${encodeURIComponent(wf)}/start`);
    await until("the form", async () => (await count(".st-form")) === 1);
    await q(".st-form .st-key input").fill(key);
    await q(".st-form button[type=submit]").click();
    await until("the run's page", async () => /#\/runs\/./.test(page.url()), 10000);
  }
  const after = (await eng.runs({ workflow: wf, limit: 500 })).length;
  if (after !== before + 1) throw new Error(`${after - before} runs started with one key`);
});

await libCheck("a toast stays through Start's own move to its run, then goes by itself in about 4 s, or at the next move", async () => {
  const startOne = async () => {
    await go(`#/workflows/${encodeURIComponent(wf)}/start`);
    await until("the form", async () => (await count(".st-form")) === 1);
    await q(".st-form .st-key input").fill(`toast-${Date.now().toString(36)}`);
    await q(".st-form button[type=submit]").click();
    await until("the run's page", async () => /#\/runs\/./.test(page.url()), 10000);
    await until("the toast on the run's page", async () => (await toastShown()).includes("Started"), 3000);
  };
  await startOne();
  const t0 = Date.now();
  await until("the toast to go by itself", async () => (await toastShown()) === "", 6000);
  if (Date.now() - t0 < 2500) throw new Error(`the toast went after ${Date.now() - t0} ms, before it could be read`);
  await startOne();
  await page.waitForTimeout(1000);
  await page.evaluate(() => void (location.hash = "#/waiting"));
  await until("the toast to go at the move", async () => (await toastShown()) === "", 1000);
});

await check("a failed run opens on its graph, nodes coloured; a node click opens its step", async () => {
  // After smoke.ts the seed's failed runs are fixed; the release run Start began fails at its 7th item in a few seconds.
  let failed: { run: string } | undefined;
  await until("a failed run", async () => !!(failed = (await eng.runs({ status: ["failed"], limit: 1 }))[0]), 30000).catch(() => {
    throw new Error("no failed run");
  });
  if (!failed) throw new Error("no failed run");
  await go(`#/runs/${encodeURIComponent(failed.run)}`);
  await until("the run", async () => (await count(".fo-head h1")) > 0);
  await until("a failed node", async () => (await count(".gn.s-failed")) > 0);
  if ((await count(".gn.s-done")) === 0) throw new Error("no done node");
  const node = q(".gn.s-done").first();
  const label = (await node.locator(".gn-h b").textContent())!;
  await node.click();
  await until(`the panel on ${label}`, async () => (await text(".drawer h2")).includes(label));
});

await check("Runs with the keyboard: / searches, Enter opens the run, Esc goes back to its row", async () => {
  const runs = await eng.runs({ limit: 50 });
  const r = runs.find((x) => x.workflow) ?? runs[0];
  if (!r) throw new Error("no runs");
  await go("#/runs");
  await until("the table", async () => (await count(".fr-table a[data-run]")) > 0);
  await page.keyboard.press("/");
  if (!(await focusIs("input.ap-search"))) {
    const at = await page.evaluate(() => {
      let el = document.activeElement as HTMLElement | null;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
      return el ? `${el.tagName}.${el.className}` : "nothing";
    });
    throw new Error(`/ didn't focus the search (focus on ${at})`);
  }
  await page.keyboard.type(r.run.slice(-8));
  await until("one row", async () => (await count(".fr-table a[data-run]")) === 1);
  await page.keyboard.press("Enter");
  await until("the run", async () => (await count(".fo-head h1")) > 0 && page.url().includes(encodeURIComponent(r.run)));
  await page.keyboard.press("Escape");
  await until("the list", async () => (await count(".fr-table")) > 0 && /#\/runs$/.test(page.url()));
  await until("focus on its row", async () => focusIs(`a[data-run="${r.run}"]`), 3000);
});

await check("Waiting on you shows each waiting step with its timer", async () => {
  const waiting = (await eng.runs({ status: ["waiting"], limit: 200 })).length;
  await go("#/waiting");
  // the first page of cards: 20 at most (api.ts WAITING_PAGE), with "Show more" for the rest
  await until("cards", async () => (await count(".ap-ask:not(.ap-filling)")) >= Math.min(waiting, 20) && (await count(".ap-ask")) > 0);
  if (!/(Wakes|Times out) in/.test(await text(".ap-ask .timer"))) throw new Error(`timer says "${await text(".ap-ask .timer")}"`);
  const nav = await text(".ap-rail a[aria-current]");
  if (!nav.includes("Waiting")) throw new Error("the nav doesn't mark Waiting on you");
});

await check("Waiting on you while loading: the bar is a progressbar in a landmark, axe-clean, and a card says no deadline before its view", async () => {
  // ListRuns and GetRun held, so the bar and the loading cards stay on screen long enough to look at
  const hold = async (route: import("playwright-core").Route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue().catch(() => {});
  };
  await page.route(/EngineService\/(ListRuns|GetRun)$/, hold);
  try {
    // not go(): it waits for the bar to go (the same URL again is a reload, or nothing would load)
    const url = `${base}/?theme=light#/waiting`;
    if (page.url() === url) await page.reload();
    else await page.goto(url);
    await until("the bar", async () => (await count(".progress")) > 0, 5000);
    const bar = await page.evaluate(() => {
      const b = document.querySelector("buffaflow-app")!.shadowRoot!.querySelector(".progress")!;
      return { role: b.getAttribute("role"), label: b.getAttribute("aria-label"), inMain: !!b.closest("main") };
    });
    if (bar.role !== "progressbar" || bar.label !== "Refreshing" || !bar.inMain) throw new Error(`bar: ${JSON.stringify(bar)}`);
    const v = (await axe(page)).filter((f) => f.targets.some((t) => t.includes("progress")) || f.rule === "region");
    if (v.length) throw new Error(`axe while loading: ${describeFindings(v).join("; ")}`);
    await until("loading cards", async () => (await count(".ap-filling")) > 0, 8000);
    const metas = await page.evaluate(() => [...document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll(".ap-filling .k-meta")].map((e) => e.textContent ?? ""));
    const said = metas.filter((m) => m.includes("No deadline"));
    if (said.length) throw new Error(`${said.length} loading card(s) say "No deadline": ${said[0]}`);
  } finally {
    await page.unroute(/EngineService\/(ListRuns|GetRun)$/, hold);
  }
});

await check("Waiting on you's JSON form, keyboard only: it takes focus, Esc gives it back", async () => {
  await go("#/waiting");
  await until("cards", async () => (await count(".ap-ask")) > 0);
  const opener = () =>
    page.evaluate(() => {
      let el = document.activeElement as HTMLElement | null;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
      return !!el?.matches(".choices .k-btn:not(.quiet)") && /…$/.test((el.textContent ?? "").trim()) ? el.textContent!.trim() : "";
    });
  let label = "";
  for (let i = 0; i < 80 && !(label = await opener()); i++) await page.keyboard.press("Tab");
  if (!label) throw new Error("Tab never reached a Send… button");
  await page.keyboard.press("Enter");
  await until("the form to take focus", async () => focusIs("textarea", ".sigform"), 5000);
  await page.keyboard.press("Escape");
  await until("the form to close", async () => (await count(".sigform")) === 0, 5000);
  await until(`focus back on ${label}`, async () => (await opener()) === label, 5000);
});

await check("a run's status change is spoken (aria-live)", async () => {
  // A run waiting on an event (the mock's) or an answer (the seed's approval): open it, wake it, hear it.
  type V = { index: { status: string }; graph: { nodes: Array<{ id: string; type: string }> }; steps: Array<{ step: string; status: string; waitingOn?: { on: string; match?: { name: string; where?: Record<string, unknown> } } }> };
  let target: { run: string; name: string; payload: Record<string, unknown> } | undefined;
  for (const r of (await eng.runs({ status: ["waiting"], limit: 200 }))) {
    const v = (await eng.run(r.run)) as unknown as V;
    const s = v.steps.find((x) => x.status === "waiting" && x.waitingOn?.match && (x.waitingOn.on === "event" || (x.waitingOn.on === "answer" && x.waitingOn.match.where?.step === undefined)));
    if (!s) continue;
    const where = s.waitingOn!.match!.where ?? {};
    target = { run: r.run, name: s.waitingOn!.match!.name, payload: s.waitingOn!.on === "answer" ? { ...where, choice: "approve" } : { ...where } };
    if (s.waitingOn!.on === "event") break;
  }
  if (!target) {
    // an earlier pass woke the seed's: start another approval run, which asks again
    const graph = await approvalGraph();
    if (!graph) throw new Error("no run waits on an event or an answer");
    const { run } = await eng.start({ workflow: "approval", graph, input: { tag: "v2.4.2" } });
    await until("the approval run to ask", async () => ((await eng.run(run)) as unknown as V).steps.some((x) => x.status === "waiting" && x.waitingOn?.on === "answer"));
    const v = (await eng.run(run)) as unknown as V;
    const w = v.steps.find((x) => x.status === "waiting")!.waitingOn!.match!;
    target = { run, name: w.name, payload: { ...(w.where ?? {}), choice: "approve" } };
  }
  await go(`#/runs/${encodeURIComponent(target.run)}`);
  await until("the run", async () => (await count(".fo-head h1")) > 0);
  await page.waitForTimeout(500);
  await eng.signal(target.run, { id: `smoke-${Date.now()}`, name: target.name, payload: target.payload as Json });
  await until("the change to be said", async () => / is now /.test(await text('[role="status"][aria-live="polite"]')), 20000);
});

await check("an ask's choice, with the keyboard, answers it with {choice}, and the run goes on", async () => {
  // The first step waiting on a person's answer that isn't an unknown outcome (those send {decision}).
  type V = { graph: { nodes: AskNode[] }; steps: Array<{ step: string; node: string; status: string; waitingOn?: { on: string; match?: { where?: Record<string, unknown> } } }> };
  const types = LIB ? ((await eng.nodeTypes().catch(() => undefined)) ?? []) : [];
  let found: { run: string; step: string; label: string } | undefined;
  const look = async () => {
    for (const r of (await eng.runs({ status: ["waiting"], limit: 200 }))) {
      const v = (await eng.run(r.run)) as unknown as V;
      const s = v.steps.find((x) => x.status === "waiting" && x.waitingOn?.on === "answer" && x.waitingOn.match?.where?.step !== x.step && askHas(v.graph.nodes.find((n) => n.id === x.node), types) === "choices");
      if (s) return (found = { run: r.run, step: s.step, label: v.graph.nodes.find((n) => n.id === s.node)?.label ?? s.node });
    }
    return undefined;
  };
  // An earlier pass answered the seed's ask: start another approval run (the seed's workflow), which asks again.
  if (!(await look())) {
    const graph = await approvalGraph();
    if (!graph) throw new Error("no run is waiting on an answer, and there's no approval workflow to start one");
    await eng.start({ workflow: "approval", graph, input: { tag: "v2.4.1" } });
    await until("the new run to ask", async () => !!(await look()));
  }
  if (!found) throw new Error("no run is waiting on an answer");
  await go("#/waiting");
  // the card of the run it found, by run and step: with two such asks waiting, a label alone can name the other one
  const mine = `.ap-ask[data-run="${found.run}"][data-step="${found.step}"]`;
  const card = q(mine);
  await card.waitFor({ timeout: 10000 });
  const label = (await card.locator(".choices .k-btn.primary").textContent())!.trim();
  // with the keyboard: Tab to the card's first choice, Enter
  await tabTo(".choices .k-btn.primary", mine);
  await page.keyboard.press("Enter");
  await until(`${found.step} to stop waiting`, async () => {
    const v = (await eng.run(found!.run)) as unknown as V;
    return v.steps.find((x) => x.step === found!.step)?.status !== "waiting";
  });
  const events = (await eng.events(found.run)) as unknown as Array<{ type: string; signal?: { name: string; payload?: Record<string, unknown> } }>;
  const sent = events.find((e) => e.type === "signal_received" && e.signal?.name === "answer")?.signal?.payload;
  if (!sent || typeof sent.choice !== "string" || sent.choice.toLowerCase() !== label.toLowerCase() || "port" in sent) {
    throw new Error(`sent ${JSON.stringify(sent)} for "${label}"`);
  }
});

await check("an approval is titled with what it will change, not its node id, and Yes answers it as {answer: \"yes\"}", async () => {
  type V = { graph: { nodes: AskNode[] }; steps: Array<{ step: string; node: string; status: string; waitingOn?: { on: string } }> };
  const types = LIB ? ((await eng.nodeTypes().catch(() => undefined)) ?? []) : [];
  let found: { run: string; step: string; node: string } | undefined;
  for (const r of await eng.runs({ status: ["waiting"], limit: 200 })) {
    const v = (await eng.run(r.run)) as unknown as V;
    const s = v.steps.find((x) => x.status === "waiting" && x.waitingOn?.on === "answer" && askHas(v.graph.nodes.find((n) => n.id === x.node), types) === "approval");
    if (s) {
      found = { run: r.run, step: s.step, node: s.node };
      break;
    }
  }
  if (!found) {
    if (mock) throw new Error("no run is waiting on an approval");
    console.log("  (no run here waits on an approval: nothing to answer)");
    return;
  }
  await go("#/waiting");
  const card = q(".ap-ask").filter({ hasText: "Yes lets this change go ahead" }).first();
  await card.waitFor({ timeout: 10000 });
  const heading = (await card.locator("h2").innerText()).trim();
  if (heading === found.node || !heading.includes(" · ")) throw new Error(`the heading is "${heading}", not what it will change`);
  const labels = await card.locator(".choices .k-btn").allInnerTexts();
  if (labels.join("/") !== "Yes/No") throw new Error(`its buttons are ${labels.join(", ")}, not Yes and No`);
  await card.getByRole("button", { name: "Yes", exact: true }).click();
  await until(`${found.step} to stop waiting`, async () => {
    const v = (await eng.run(found!.run)) as unknown as V;
    return v.steps.find((x) => x.step === found!.step)?.status !== "waiting";
  });
});

await check("an ask with no choices is answered in its text box, keyboard only, as {answer}", async () => {
  type V = { graph: { nodes: AskNode[] }; steps: Array<{ step: string; node: string; status: string; waitingOn?: { on: string; match?: { where?: Record<string, unknown> } } }> };
  const types = LIB ? ((await eng.nodeTypes().catch(() => undefined)) ?? []) : [];
  let found: { run: string; step: string; label: string } | undefined;
  for (const r of (await eng.runs({ status: ["waiting"], limit: 200 }))) {
    const v = (await eng.run(r.run)) as unknown as V;
    const s = v.steps.find((x) => x.status === "waiting" && x.waitingOn?.on === "answer" && x.waitingOn.match?.where?.step !== x.step && askHas(v.graph.nodes.find((n) => n.id === x.node), types) === "text");
    if (s) {
      found = { run: r.run, step: s.step, label: v.graph.nodes.find((n) => n.id === s.node)?.label ?? s.node };
      break;
    }
  }
  if (!found) {
    // the mock always has one (spacesheep.ask); a real engine's built-in ask has yes/no, so its seed may have none
    if (mock) throw new Error("no run is waiting on an ask without choices");
    console.log("  (no run here waits on an ask without choices: nothing to answer)");
    return;
  }
  await go("#/waiting");
  // the card of the run it found, by run and step: with two such asks waiting, a label alone can name the other one
  const mine = `.ap-ask[data-run="${found.run}"][data-step="${found.step}"]`;
  const card = q(mine);
  await card.waitFor({ timeout: 10000 });
  if ((await card.locator(".choices .k-btn").count()) !== 1) throw new Error("the card shows buttons beside Send");
  await tabTo(".ap-answer textarea", mine);
  await page.keyboard.type("Yes, post it");
  await page.keyboard.press("Tab");
  if (!(await focusIs(".ap-answer .k-btn.primary", mine))) throw new Error("Tab from the text box doesn't reach Send");
  await page.keyboard.press("Enter");
  // the card says it went at once (Answered, nothing left on "Sending…"), then leaves the list once the run moves on
  await until("the card to say Answered, or leave", async () => (await card.count()) === 0 || ((await card.locator(".pill-done", { hasText: "Answered" }).count()) === 1 && (await card.locator("button", { hasText: "Sending" }).count()) === 0), 3000);
  // the toast says the answer, as the card does, in the foot strip's own space: over no card
  await until("the toast to say the answer", async () => (await toastShown()) === "Answered “Yes, post it”", 3000);
  if ((await count(".foot .foot-toast:not(:empty)")) !== 1) throw new Error("the toast isn't in the page's foot strip");
  const t = (await q(".foot .foot-toast").boundingBox())!;
  // a card as seen: clipped to the page's scrolling body, which ends where the foot begins
  const body = (await q("main.pbody").boundingBox())!;
  for (const c of await q(".ap-ask").all()) {
    const b = await c.boundingBox();
    if (!b) continue;
    const top = Math.max(b.y, body.y), bottom = Math.min(b.y + b.height, body.y + body.height);
    if (bottom > top && t.x < b.x + b.width && b.x < t.x + t.width && t.y < bottom && top < t.y + t.height) throw new Error("the toast covers a card");
  }
  await until("the card to leave the list", async () => (await card.count()) === 0, 6000);
  await until(`${found.step} to stop waiting`, async () => {
    const v = (await eng.run(found!.run)) as unknown as V;
    return v.steps.find((x) => x.step === found!.step)?.status !== "waiting";
  });
  const events = (await eng.events(found.run)) as unknown as Array<{ type: string; signal?: { name: string; payload?: Record<string, unknown> } }>;
  const sent = events.find((e) => e.type === "signal_received" && e.signal?.name === "answer")?.signal?.payload;
  if (sent?.answer !== "Yes, post it" || "choice" in sent) throw new Error(`sent ${JSON.stringify(sent)}`);
});

await libCheck("Archive takes a workflow out of the list and under Archived; Restore, from its page, brings it back", async () => {
  // not the workflow the other checks use
  const target = ((await eng.workflows()) ?? []).map((w) => w.name || w.id).find((n) => n !== wf);
  if (!target) throw new Error("no second workflow to archive");
  await go("#/workflows");
  const card = (n: string) => q(".ap-wf").filter({ has: page.locator("h2", { hasText: n }) });
  await card(target).first().waitFor({ timeout: 10000 });
  // Archive is a button beside the title's link, not inside it: the topmost thing at its centre, and pressing it
  // doesn't open the workflow (the link's ::after stretches over the card, under the button)
  const act = card(target).locator(".ap-wf-act");
  if (await act.evaluate((b) => !!b.closest("a"))) throw new Error("the Archive button is inside a link");
  const topmost = await act.evaluate((b) => {
    const r = b.getBoundingClientRect();
    const root = b.getRootNode() as ShadowRoot | Document;
    return root.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
  });
  if (!topmost) throw new Error("something lies over the Archive button");
  const before = page.url();
  await act.click();
  await until(`${target} to leave the list`, async () => (await card(target).count()) === 0, 5000);
  const chip = q(".k-chip").filter({ hasText: "Archived" });
  await chip.waitFor({ timeout: 5000 });
  await chip.click();
  await until(`${target} under Archived`, async () => (await card(target).count()) === 1, 5000);
  if (page.url() !== before) throw new Error(`Archive opened ${page.url()}`);
  if (!/^\d+ archived$/.test((await text(".ap-head .k-meta")).trim())) throw new Error(`the Archived view's count says "${await text(".ap-head .k-meta")}"`);
  if (!/Archived/.test(await card(target).locator(".ap-last").innerText())) throw new Error("the archived card doesn't say when it was archived");
  await card(target).locator("h2 a").click();
  const banner = q(".ed-archived");
  await banner.waitFor({ timeout: 10000 });
  await banner.getByRole("button", { name: "Restore" }).click();
  await until("the banner to go", async () => (await count(".ed-archived")) === 0, 5000);
  await go("#/workflows");
  await until(`${target} back in the list`, async () => (await card(target).count()) === 1, 10000);
});

await libCheck("Node types lists the engine's catalogue, flow types included", async () => {
  // one row per type; the section rows (an integration, a kind) are .ty-sec
  const types = LIB ? ((await eng.nodeTypes().catch(() => undefined)) ?? []) : [];
  await go("#/node-types");
  await until(`${types.length} rows`, async () => (await count(".ty-list tbody tr:not(.ty-sec)")) === types.length);
  if (!(await text(".ty-list")).includes("flow.for_each")) throw new Error("no flow.for_each");
});

await libCheck("Settings shows the limits and telemetry, and no secret", async () => {
  await go("#/settings");
  await until("the sections", async () => (await count(".se-sec")) >= 2);
  const all = await text(".pbody");
  if (/OTEL_EXPORTER_OTLP_HEADERS=|authorization|api[-_]?key/i.test(all)) throw new Error("a secret is on the page");
});

await check("1 to 5 move between sections", async () => {
  await go(LIB ? "#/workflows" : "#/runs");
  await page.keyboard.press(LIB ? "4" : "3");
  await until(LIB ? "Node types" : "Waiting", async () => page.url().endsWith(LIB ? "#/node-types" : "#/waiting"));
  await page.keyboard.press("1");
  await until("Runs", async () => /#\/runs/.test(page.url()));
});

if (!LIB) {
  await check("with no library, Workflows, Node types and Settings leave the nav, and their links open Runs", async () => {
    await go("#/runs");
    const items = await page.evaluate(() => [...document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll(".ap-rail a > span:not(.ap-badge)")].map((e) => e.textContent));
    if (items.join(",") !== "Runs,Waiting") throw new Error(`the nav shows ${items.join(", ")}`);
    for (const hash of ["#/workflows", `#/workflows/${encodeURIComponent(wf)}/start`, "#/node-types", "#/settings"]) {
      await page.goto(`${base}/?theme=light${hash}`);
      await until(`${hash} to open Runs`, async () => /#\/runs(\/|$)/.test(page.url()));
    }
    await page.keyboard.press("2");
    await page.waitForTimeout(300);
    if (!/#\/runs(\/|$)/.test(page.url())) throw new Error(`2 opened ${page.url()}`);
  });
}

await libCheck("embedded (chrome=none, routing=attr): no own nav, links move the route attribute not the hash, events and tokens reach the host", async () => {
  await go("#/runs");
  const hash = await page.evaluate(() => location.hash);
  await page.evaluate(() => {
    const el = document.querySelector("buffaflow-app")! as HTMLElement & { seen?: string[] };
    el.seen = [];
    for (const n of ["navigate", "waiting", "title"]) el.addEventListener(`buffaflow-${n}`, (e) => el.seen!.push(`${n}:${JSON.stringify((e as CustomEvent).detail)}`));
    el.style.setProperty("--brand-accent", "rgb(1, 2, 3)");
    el.setAttribute("chrome", "none");
    el.setAttribute("route", "/workflows");
    el.setAttribute("routing", "attr");
  });
  await until("Workflows, embedded", async () => (await count(".ap-link")) > 0);
  if ((await count(".ap-rail")) + (await count(".bf-bar"))) throw new Error("its own nav or bar still shows");
  await q(".ap-link").first().click();
  await until("the workflow, by its route", async () => (await page.evaluate(() => document.querySelector("buffaflow-app")!.getAttribute("route")))?.startsWith("/workflows/") ?? false);
  const out = await page.evaluate(() => {
    const el = document.querySelector("buffaflow-app")! as HTMLElement & { seen?: string[] };
    return { hash: location.hash, seen: el.seen!, accent: getComputedStyle(el.shadowRoot!.querySelector(".ge")!).getPropertyValue("--brand-accent").trim() };
  });
  if (out.hash !== hash) throw new Error(`the page's hash moved to ${out.hash}`);
  for (const want of ["navigate:{\"route\":\"/workflows/", "title:", "waiting:{\"count\":"]) if (!out.seen.some((e) => e.startsWith(want))) throw new Error(`no ${want} event: ${out.seen.join(" | ")}`);
  if (out.accent !== "rgb(1, 2, 3)") throw new Error(`the host's --brand-accent didn't reach the screens (${out.accent})`);
});

await libCheck("embedded: screen titles are h2 under the host's h1; New workflow opens the editor on one trigger, titled with the typed name, and the first save makes it with that name", async () => {
  // still embedded from the check above
  await page.evaluate(() => document.querySelector("buffaflow-app")!.setAttribute("route", "/workflows"));
  await until("Workflows, embedded", async () => (await count(".ap-head h2.ap-title")) > 0);
  if (await count("h1")) throw new Error("an h1 inside the host");
  // the host's tabs name the section: its own title is for screen readers only, and the foot has no Updated line
  const titleBox = await q(".ap-head h2.ap-title").first().boundingBox();
  if (!titleBox || titleBox.width > 1 || titleBox.height > 1) throw new Error(`the section's title shows inside the host (${JSON.stringify(titleBox)})`);
  if (!(await q(".ap-head h2.ap-title").first().textContent())?.trim()) throw new Error("the section's hidden title is empty");
  if (await count(".foot .live")) throw new Error("the foot shows Updated inside the host");
  await q(".ap-head .k-btn").filter({ hasText: "New workflow" }).click();
  await until("the New workflow dialog", async () => (await count("dialog[open] .dialog")) > 0);
  // a top-layer modal: it covers the whole window (a host's header and rail too), not only the element's box
  const modal = await page.evaluate(() => {
    const d = document.querySelector("buffaflow-app")!.shadowRoot!.querySelector("dialog")!;
    const r = d.getBoundingClientRect();
    return { modal: d.matches(":modal"), w: r.width, h: r.height, vw: innerWidth, vh: innerHeight };
  });
  if (!modal.modal || modal.w < modal.vw || modal.h < modal.vh) throw new Error(`the dialog isn't a window-wide modal: ${JSON.stringify(modal)}`);
  // Esc closes it and gives focus back to New workflow; open it again for the rest
  await page.keyboard.press("Escape");
  await until("Esc closes the dialog", async () => !(await count("dialog[open]")));
  const back = await page.evaluate(() => document.querySelector("buffaflow-app")!.shadowRoot!.activeElement?.textContent?.trim());
  if (back !== "New workflow") throw new Error(`focus went to ${back ?? "nothing"} after Esc, not New workflow`);
  await q(".ap-head .k-btn").filter({ hasText: "New workflow" }).click();
  await until("the New workflow dialog again", async () => (await count("dialog[open] .dialog")) > 0);
  const v = await axe(page);
  if (v.length) throw new Error(`axe on the dialog: ${describeFindings(v).join("; ")}`);
  // the library refuses a name past 200 characters, so the field stops there
  const max = await q(".dialog input").first().getAttribute("maxlength");
  if (max !== "200") throw new Error(`the name field's maxlength is ${max}, not 200`);
  const id = `smoke-${Date.now().toString(36)}`;
  const typed = `Smoke ${id.slice(6)}`;
  await q(".dialog input").fill(typed);
  await q(".dialog .k-btn.primary").click();
  const route = () => page.evaluate(() => document.querySelector("buffaflow-app")!.getAttribute("route"));
  await until("the editor on the new workflow", async () => (await route()) === `/workflows/${id}?new&name=${encodeURIComponent(typed)}` && (await count(".ed-canvas")) > 0);
  const title = () => q(".ap-head h2.ap-title").first().textContent();
  if ((await title())?.trim() !== typed) throw new Error(`the new workflow's title is “${await title()}”, not the typed “${typed}”`);
  await until("one trigger on the graph", async () => (await count(".ed-canvas [data-node]")) === 1);
  if (!(await q(".ed-canvas button.btn.primary").isEnabled())) throw new Error("Save is off on a workflow that was never saved");
  await q(".ed-canvas button.btn.primary").click();
  await until("saved: the route drops ?new", async () => (await route()) === `/workflows/${id}`);
  await until("its page, not 'No workflow'", async () => (await count(".ap-head h2.ap-title")) > 0 && !(await count(".k-empty")));
  // a workflow's own title isn't a section's: it stays on screen
  if (!(await q(".ap-head h2.ap-title").first().isVisible()) || ((await q(".ap-head h2.ap-title").first().boundingBox())?.height ?? 0) < 10) throw new Error("the workflow's title is hidden inside the host");
  await until(`the saved workflow titled “${typed}”`, async () => (await title())?.trim() === typed);
  const saved = await eng.workflow(id);
  if (!saved) throw new Error(`${id} isn't in the library after the save`);
  // saved with no version: the meta lines leave the version out rather than print "Version ·" or "· v ·"
  if (!saved.graph.version) {
    const meta = (await q(".ed-head .k-meta").first().textContent()) ?? "";
    if (/Version\s*(·|$)/.test(meta)) throw new Error(`the editor shows an empty version: ${meta}`);
    await page.evaluate(() => document.querySelector("buffaflow-app")!.setAttribute("route", "/workflows"));
    await until("Workflows again", async () => (await count(".ap-wf")) > 0);
    const cards = await page.evaluate(() => [...document.querySelector("buffaflow-app")!.shadowRoot!.querySelectorAll(".ap-wf")].map((e) => e.textContent ?? ""));
    const bad = cards.find((t) => /· v ·/.test(t));
    if (bad) throw new Error(`a card shows an empty version: ${bad.slice(0, 80)}`);
  }
  if (saved.graph.nodes.length !== 1) throw new Error(`saved with ${saved.graph.nodes.length} nodes`);
  if (saved.name !== typed) throw new Error(`saved with the name “${saved.name}”, not “${typed}”`);
});

await check("every call goes over Connect (EngineService, LibraryService), never the HTTP routes", async () => {
  const want = { library: LIB ? ["ListWorkflows", "GetWorkflow", "ListAllNodeTypes", "GetSettings"] : ["ListWorkflows"], engine: ["ListRuns", "GetRun", "ListRunEvents", "WatchRun"] };
  const missing = [...want.library.filter((m) => !calls.library.has(m)), ...want.engine.filter((m) => !calls.engine.has(m))];
  if (missing.length) throw new Error(`no ${missing.join(", ")} call`);
  if (calls.http.size) throw new Error(`HTTP calls: ${[...calls.http].slice(0, 3).join(", ")}`);
});

if (traceFile) await page.context().tracing.stop(failures.length ? { path: traceFile } : undefined);
await browser.close();
mock?.kill();
console.log(`\n${passed} of ${passed + failures.length} passed${skipped ? ` (${skipped} skipped: no library)` : ""}${failures.length ? `; failed: ${failures.join(", ")}` : ""}`);
if (errors.length) console.log("page errors:\n" + errors.join("\n"));
process.exit(failures.length ? 1 : 0);
