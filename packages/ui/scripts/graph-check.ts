// The canvas in a real browser, doing what a person does: pan, zoom, add a node, drag wires, type values, use the
// keys, save. Each line is one check; any failure exits 1. Writes graph-check.txt beside the stills.
//   node scripts/graph-check.ts [outDir]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import { graphToProto, nodeTypeToProto, type Graph, type NodeTypeInfo } from "@buffaflow/core";
import { GetWorkflowResponseSchema, ListAllNodeTypesResponseSchema } from "@buffaflow/proto";
import type { Page } from "playwright-core";
import { CHECK_AFTER_MS } from "../src/graph/check.ts";
import { demoGraph, demoTypes } from "../src/graph/fixtures.ts";
import { typeLookup } from "../src/graph/model.ts";
import { engineCheck } from "../test/engine-check.ts";
import { OUT, startPage } from "./graph-page.ts";

const out = process.argv[2] ?? OUT;
mkdirSync(out, { recursive: true });
const { base, browser, close } = await startPage();
const lines: string[] = [];
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  lines.push(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
}
const MOD = "Meta";

/** Pages that have `geCheck` already: a page is opened more than once, and a name can be given only once. */
const checked = new WeakSet<Page>();
/** The page has no engine, so a local graph's problems are asked here: the Rust core as wasm (`pnpm wasm` first), as the app asks CheckGraph. */
async function open(page: Page, query: string): Promise<void> {
  if (!checked.has(page)) {
    checked.add(page);
    await page.exposeFunction("geCheck", (graph: Graph, types: NodeTypeInfo[]) => engineCheck(graph, typeLookup(types)));
  }
  await page.goto(`${base}?${query}`);
  await page.waitForSelector(".gc .gn");
  await page.waitForTimeout(200);
}
/** An engine at http://engine.test: its LibraryService gives this workflow ("notes") and these node types; any other call is `other`'s. */
async function engineAt(page: Page, graph: Graph, types: NodeTypeInfo[], other: (call: string, body: unknown) => { status?: number; body: unknown }): Promise<void> {
  await page.route("http://engine.test/**", (route) => {
    const req = route.request();
    const call = new URL(req.url()).pathname.replace("/buffaflow.v1.LibraryService/", "");
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "*" } });
    if (call === "ListAllNodeTypes") return json(toJson(ListAllNodeTypesResponseSchema, create(ListAllNodeTypesResponseSchema, { types: types.map(nodeTypeToProto) })));
    if (call === "CheckGraph") return json({});
    if (call === "GetWorkflow") return json(toJson(GetWorkflowResponseSchema, create(GetWorkflowResponseSchema, { id: "notes", graph: graphToProto(graph) })));
    const answer = other(call, req.postDataJSON());
    return json(answer.body, answer.status);
  });
}
/** The check is asked 300 ms after a change (CHECK_AFTER_MS): long enough for that and its answer. */
const asked = (page: Page) => page.waitForTimeout(CHECK_AFTER_MS + 200);
const count = (page: Page, sel: string) => page.locator(sel).count();
const tf = (page: Page) => page.evaluate(() => (document.querySelector(".gc-world") as HTMLElement).style.transform);
const pin = async (page: Page, node: string, port: string) => {
  const b = (await page.locator(`.gn[data-node="${node}"] .gp[data-port="${port}"] .pin`).boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
async function dragWire(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2 + 20, { steps: 4 });
  await page.mouse.move(to.x - 3, to.y + 4, { steps: 4 });
  await page.waitForTimeout(60);
  await page.mouse.up();
  await page.waitForTimeout(60);
}
/** Is every node inside the canvas? */
const allInView = (page: Page) =>
  page.evaluate(() => {
    const r = document.querySelector(".gc")!.getBoundingClientRect();
    return [...document.querySelectorAll(".gn")].every((n) => {
      const b = n.getBoundingClientRect();
      return b.left >= r.left && b.right <= r.right && b.top >= r.top && b.bottom <= r.bottom;
    });
  });
/** How a graph opens: the size of its port labels, whether the start node is in view, and the zoom. */
/** The nodes under the zoom bar, the legend or the map, when those show. */
async function covered(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const over = [...document.querySelectorAll(".gc-zoom,.gc-legend,.gc-mini")].filter((e) => getComputedStyle(e).visibility === "visible" && getComputedStyle(e).display !== "none").map((e) => e.getBoundingClientRect());
    return [...document.querySelectorAll(".gn")].filter((n) => {
      const b = n.getBoundingClientRect();
      return over.some((o) => b.right > o.left && b.left < o.right && b.bottom > o.top && b.top < o.bottom);
    }).map((n) => (n as HTMLElement).dataset.node ?? "?");
  });
}

const opened = (page: Page) =>
  page.evaluate(() => {
    const r = document.querySelector(".gc")!.getBoundingClientRect();
    const label = document.querySelector(".gp span")!.getBoundingClientRect().height / 1.45; // line-height
    const e = (document.querySelector(".gn.k-event") ?? document.querySelector(".gn"))!.getBoundingClientRect();
    const font = parseFloat(getComputedStyle(document.querySelector(".gp")!).fontSize) * (document.querySelector(".gn")!.getBoundingClientRect().width / (document.querySelector(".gn") as HTMLElement).offsetWidth);
    return { label, font: Math.round(font * 10) / 10, start: e.left >= r.left && e.right <= r.right && e.top >= r.top && e.bottom <= r.bottom, zoom: (document.querySelector(".gc-zoom .pct") as HTMLElement).innerText };
  });
const graphNow = (page: Page) => page.evaluate(() => window.geDemo.graph);
const problemsText = (page: Page) => page.locator(".gc-bar .btn", { hasText: /problem/i }).innerText();

// ---------- view ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await open(page, "graph=demo&mode=view&theme=light");
  const g = demoGraph();
  check("view: every node and the state node is drawn", (await count(page, ".gn")) === g.nodes.length + 1, `${await count(page, ".gn")} of ${g.nodes.length + 1}`);
  check("view: every wire is drawn", (await count(page, ".gc-world path.gw")) === g.wires.length);
  // the graph design's wires: run order thick and ink, data thinner and blue (its own colour, not the accent), both solid
  const wires = await page.evaluate(() => {
    const css = getComputedStyle(document.querySelector(".gc")!);
    const probe = document.createElement("i");
    document.querySelector(".gc")!.append(probe);
    const rgb = (name: string) => ((probe.style.color = css.getPropertyValue(name)), getComputedStyle(probe).color);
    const ws = [...document.querySelectorAll(".gc-world path.gw:not(.side)")].map((p) => {
      const s = getComputedStyle(p);
      return { exec: p.classList.contains("exec"), stroke: s.stroke, dashed: s.strokeDasharray !== "none", width: parseFloat(s.strokeWidth) };
    });
    return { ws, ink: rgb("--brand-ink"), data: rgb("--bf-data") };
  });
  const ex = wires.ws.filter((w) => w.exec);
  const val = wires.ws.filter((w) => !w.exec);
  check("view: every wire is solid, execution and value alike", wires.ws.every((w) => !w.dashed));
  // a data wire is a curve that may pass behind a box: it paints under every node and every run-order wire
  const paint = await page.evaluate(() => {
    const svg = document.querySelector(".gc-world .gc-wires")!;
    const paths = [...svg.querySelectorAll("path.gw")];
    const lastData = paths.findLastIndex((p) => p.classList.contains("data"));
    const firstExec = paths.findIndex((p) => p.classList.contains("exec"));
    const nodesAfter = [...document.querySelectorAll(".gn")].every((n) => svg.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { order: lastData < firstExec, nodesAfter, z: getComputedStyle(svg).zIndex };
  });
  check("view: data wires paint under the run-order wires and under every node", paint.order && paint.nodesAfter && paint.z === "auto", JSON.stringify(paint));
  check(
    "view: execution wires are ink and thicker, value wires the data blue",
    ex.length > 0 && val.length > 0 && ex.every((w) => w.stroke === wires.ink) && val.every((w) => w.stroke === wires.data) && Math.min(...ex.map((w) => w.width)) > Math.max(...val.map((w) => w.width)),
    `${wires.ink} ${wires.data} · ${[...new Set(wires.ws.map((w) => w.stroke))].join(" ")}`,
  );
  check("view: no edit controls", (await count(page, ".gc-bar")) === 0 && (await count(page, ".gp.add")) === 0);

  const o = await opened(page);
  const cols = await page.evaluate(() => new Set([...document.querySelectorAll(".gn:not(.k-state)")].map((n) => (n as HTMLElement).style.left)).size);
  check("open: port labels are at least 11 px, the start is in view, and the demo is wrapped onto rows (8 columns unwrapped)", o.font >= 11 && o.start && cols < 8 && cols >= 2, `${JSON.stringify(o)} ${cols} columns`);
  await open(page, "graph=big&n=500&mode=view&theme=light");
  const big = await opened(page);
  check("open: 500 nodes open readable at their start, to be panned, not shrunk", big.font >= 11 && big.start && !(await allInView(page)), JSON.stringify(big));
  await page.keyboard.press("Tab");
  await page.locator(".gc").focus();
  await page.keyboard.press("f");
  check("open: Fit still shows all 500", await allInView(page), await page.locator(".gc-zoom .pct").innerText());
  await open(page, "graph=linear&mode=view&theme=light");
  const small = await opened(page);
  check("open: a small graph is not wrapped and not blown up past 115%", small.font >= 11 && small.font <= 12.5 * 1.15 + 0.1 && (await allInView(page)) && (await page.evaluate(() => new Set([...document.querySelectorAll(".gn")].map((n) => (n as HTMLElement).style.top)).size)) <= 2, JSON.stringify(small));
  // names people write: a node grows to fit its name up to 280 px, past that it takes two lines, then is cut with the name on hover; its
  // pins move with its edge, so every wire still ends on one
  for (const mode of ["view", "edit"]) {
    await open(page, `graph=long&mode=${mode}&theme=light`);
    const long = await page.evaluate(() => {
      const pins = [...document.querySelectorAll(".gp .pin")].map((p) => {
        const b = p.getBoundingClientRect();
        return [b.left + b.width / 2, b.top + b.height / 2] as const;
      });
      let off = 0;
      for (const w of document.querySelectorAll<SVGPathElement>(".gc-world path.gw:not(.temp)")) {
        const m = w.getScreenCTM()!;
        for (const at of [0, w.getTotalLength()]) {
          const p = w.getPointAtLength(at);
          const x = m.a * p.x + m.c * p.y + m.e;
          const y = m.b * p.x + m.d * p.y + m.f;
          off = Math.max(off, Math.min(...pins.map(([px, py]) => Math.hypot(px - x, py - y))));
        }
      }
      const nodes = Object.fromEntries(
        [...document.querySelectorAll<HTMLElement>(".gn")].map((el) => {
          const b = el.querySelector<HTMLElement>(".gn-h b")!;
          return [el.dataset.node!, { w: el.offsetWidth, cut: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1, hover: b.title, name: b.textContent }];
        }),
      );
      return { off: Math.round(off * 10) / 10, nodes };
    });
    const n = long.nodes;
    const fits = ["merged", "summary", "review", "flag"].filter((id) => !n[id]?.cut && n[id]!.w > 188 && n[id]!.w <= 280);
    check(`long names (${mode}): a node grows to fit its name, short ones stay 188 px (a flow's hexagon 150)`, fits.length === 4 && n.notes?.w === 150, JSON.stringify(Object.fromEntries(Object.entries(n).map(([k, v]) => [k, `${v.w}${v.cut ? " cut" : ""}`]))));
    check(`long names (${mode}): past 280 px a name is cut, the whole of it on hover`, n.ok?.w === 280 && n.ok.cut && n.ok.hover === n.ok.name, JSON.stringify(n.ok));
    check(`long names (${mode}): every wire ends on a pin`, long.off <= 2, `${long.off} px off at worst`);
  }
  // a data wire back to the left stays between its two nodes: its box reaches no further past them than the stub (14 px)
  for (const graph of ["long", "demo"]) {
    await open(page, `graph=${graph}&mode=view&theme=light`);
    const loops = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll<HTMLElement>(".gn")].map((el) => ({ id: el.dataset.node!, x: el.offsetLeft, y: el.offsetTop, r: el.offsetLeft + el.offsetWidth, b: el.offsetTop + el.offsetHeight }));
      const at = (x: number, y: number) => boxes.find((n) => x >= n.x - 2 && x <= n.r + 2 && y >= n.y - 2 && y <= n.b + 2)!;
      return [...document.querySelectorAll<SVGPathElement>(".gc-wires path.gw.data")].flatMap((w) => {
        const xy = w.getAttribute("d")!.match(/-?[\d.]+/g)!.map(Number);
        const [a, z] = [at(xy[0]!, xy[1]!), at(xy.at(-2)!, xy.at(-1)!)];
        const g = w.getBBox();
        const past = Math.max(Math.min(a.x, z.x) - g.x, g.x + g.width - Math.max(a.r, z.r), Math.min(a.y, z.y) - g.y, g.y + g.height - Math.max(a.b, z.b));
        return past > 14 + 0.5 ? [`${a.id}->${z.id} ${Math.round(past)} px`] : [];
      });
    });
    check(`${graph}: no data wire loops out past its two nodes`, loops.length === 0, loops.join(", "));
  }
  // data flow is quiet at rest and comes forward on a hovered node's wires
  const strength = () => page.evaluate(() => [...document.querySelectorAll(".gc-wires path.gw.data")].map((p) => `${p.classList.contains("hot") ? "hot" : "rest"}:${getComputedStyle(p).opacity}`));
  const rest = await strength();
  await page.hover('.gn[data-node="review"]');
  const hovered = await strength();
  check("view: data wires are at 40% at rest, full on a hovered node's wires", rest.every((o) => o === "rest:0.4") && hovered.some((o) => o === "hot:1") && hovered.every((o) => o === "hot:1" || o === "rest:0.4"), `${rest} / ${hovered}`);
  await open(page, "graph=demo&mode=view&theme=light");
  const t0 = await tf(page);
  await page.mouse.move(700, 250);
  await page.mouse.down();
  await page.mouse.move(820, 330, { steps: 5 });
  await page.mouse.up();
  const t1 = await tf(page);
  const xy = (t: string) => /translate3d\(([-\d.]+)px, ?([-\d.]+)px/.exec(t)!.slice(1).map(Number);
  check("pan: dragging the background moves the graph by the drag", Math.abs(xy(t1)[0]! - xy(t0)[0]! - 120) < 1 && Math.abs(xy(t1)[1]! - xy(t0)[1]! - 80) < 1, `${t0} -> ${t1}`);
  const z0 = await page.locator(".gc-zoom .pct").innerText();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -60);
  await page.keyboard.up("Control");
  const z1 = await page.locator(".gc-zoom .pct").innerText();
  check("zoom: ctrl-wheel zooms in", parseInt(z1) > parseInt(z0), `${z0} -> ${z1}`);
  const under = await page.evaluate(() => {
    // the point under the pointer stayed put: world x of (700,250) before and after is the same by construction; check the + button too
    (document.querySelector('.gc-zoom [aria-label="Zoom in"]') as HTMLElement).click();
    return (document.querySelector(".gc-zoom .pct") as HTMLElement).innerText;
  });
  check("zoom: the + button zooms in", parseInt(under) > parseInt(z1), `${z1} -> ${under}`);
  await page.locator(".gc-zoom .btn", { hasText: "Fit" }).click();
  check("fit: the whole graph is in view again", await allInView(page));
  check("fit: the zoom bar and legend cover no node", (await covered(page)).length === 0, (await covered(page)).join(", "));
  const mapShown = () => page.evaluate(() => getComputedStyle(document.querySelector(".gc-mini")!).visibility === "visible");
  check("minimap: hidden while the whole graph is in view", !(await mapShown()));
  await page.locator('.gc-zoom [aria-label="Zoom in"]').click({ clickCount: 3, delay: 40 });
  await page.waitForTimeout(250);
  const t2 = await tf(page);
  const mm = await page.locator(".gc-mini").boundingBox();
  // on a desktop too it waits behind the Map button whenever it would cover a node or a wire (a data wire's curve runs anywhere)
  const underMap = () =>
    page.evaluate(() => {
      const o = document.querySelector(".gc-mini")!.getBoundingClientRect();
      return [...document.querySelectorAll(".gn, .gc-world path.gw")].some((n) => {
        const b = n.getBoundingClientRect();
        return b.right > o.left && b.left < o.right && b.bottom > o.top && b.top < o.bottom;
      });
    });
  const pressed = () => page.locator(".gc-zoom .map").getAttribute("aria-pressed");
  const hid = await underMap();
  check("minimap: closed while it would cover a node or a wire, open while it wouldn't", (await mapShown()) === !hid && (await pressed()) === String(!hid), `under it: ${hid}, shown: ${await mapShown()}, pressed: ${await pressed()}`);
  if (!hid) {
    // bring a node under it
    const box = await page.locator(".gn").first().boundingBox();
    await page.mouse.move(700, 120);
    await page.mouse.down();
    await page.mouse.move(700 + mm!.x + 40 - box!.x, 120 + mm!.y + 30 - box!.y, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(250);
  }
  const closed = (await underMap()) && !(await mapShown()) && (await pressed()) === "false";
  await page.locator(".gc-zoom .map").click();
  check("minimap: the Map button opens it over a node", closed && (await mapShown()) && (await pressed()) === "true", `closed first: ${closed}, shown: ${await mapShown()}`);
  const mv = await page.locator(".gc-mini-v").boundingBox();
  check("minimap: shows where the view is, once there is more than fits", (await mapShown()) && !!mv && !!mm && mv.width > 10 && mv.height > 10);
  await page.mouse.click(mm!.x + 20, mm!.y + mm!.height / 2);
  check("minimap: a click moves the view there", (await tf(page)) !== t2);
  await page.keyboard.press("f");
  check("keys: F fits", await allInView(page));
  await page.locator('.gn[data-node="merged"]').click();
  await page.keyboard.press("ArrowRight");
  check("keys: in view mode the arrows step from node to node", (await page.locator(".gn.sel").getAttribute("data-node")) === "summary");
  check("view: no errors in the console", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// ---------- run ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await open(page, "graph=demo&mode=run&theme=light");
  const got = await page.evaluate(() => {
    const css = getComputedStyle(document.querySelector(".ge")!);
    const probe = document.createElement("i");
    document.querySelector(".ge")!.append(probe);
    const rgb = (name: string) => ((probe.style.color = css.getPropertyValue(name)), getComputedStyle(probe).color);
    const border = (id: string) => getComputedStyle(document.querySelector(`.gn[data-node="${id}"]`)!).borderTopColor;
    const dot = (id: string) => getComputedStyle(document.querySelector(`.gn[data-node="${id}"] .dot`)!).backgroundColor;
    const idle = getComputedStyle(document.querySelector('.gn[data-node="post"]')!);
    const idleTitle = getComputedStyle(document.querySelector('.gn[data-node="post"] .gn-h b')!).color;
    return {
      failed: [border("flag"), dot("flag"), rgb("--bad")],
      waiting: [border("ok"), dot("ok"), rgb("--warn")],
      done: [dot("summary"), rgb("--ok")],
      // the page's not-run (fp-f-notrun): a dashed ink border, no shadow, its words grey
      idle: [idle.borderTopStyle, idle.boxShadow, idleTitle, rgb("--idle")],
    };
  });
  check("run: a failed node is the timeline's red", got.failed[0] === got.failed[2] && got.failed[1] === got.failed[2], got.failed.join(" "));
  check("run: a waiting node is the timeline's amber", got.waiting[0] === got.waiting[2] && got.waiting[1] === got.waiting[2], got.waiting.join(" "));
  check("run: a done node has the timeline's green dot", got.done[0] === got.done[1]);
  check("run: a node that didn't run is dashed, with no shadow and grey words (fp-f-notrun)", got.idle[0] === "dashed" && got.idle[1] === "none" && got.idle[2] === got.idle[3], got.idle.join(" · "));
  check("run: wires that were taken are green", (await count(page, "path.gw.ran")) >= 6);
  check("run: nothing can be edited", (await count(page, ".gc-bar")) === 0);
  await ctx.close();
}

// ---------- edit ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page, "graph=demo&mode=edit&theme=light");
  await asked(page);
  check("edit: problems show once the check answers", /^1 problem$/.test(await problemsText(page)), await problemsText(page));
  check("edit: the node with a problem carries a badge", (await page.locator('.gn[data-node="owner"] .gn-b').innerText()) === "1");

  // add a node from the list
  await page.locator(".gc").focus();
  await page.keyboard.press("n");
  await page.locator(".gc-pop input").fill("join");
  check("add: the list filters as you type", (await count(page, ".gc-pop button.it")) === 1);
  await page.locator(".gc-pop button.it").click();
  check("add: the node is in the graph, selected, with its panel", (await count(page, '.gn[data-node="join"].sel')) === 1 && (await count(page, ".gc-side")) === 1);
  check("add: it has a place", !!(await graphNow(page))!.nodes.find((n) => n.id === "join")?.at);
  await asked(page);
  check("add: a node nothing reaches is a warning on it", /^2 problems$/.test(await problemsText(page)) && (await count(page, '.gn[data-node="join"].warn')) === 1);

  // drag wires
  const before = (await graphNow(page))!.wires.length;
  await dragWire(page, await pin(page, "post", "out|then"), await pin(page, "join", "in|+add"));
  let g = (await graphNow(page))!;
  check("wire: dragging an execution output onto a Join's + adds a wire to a new port", g.wires.length === before + 1 && JSON.stringify(g.wires.at(-1)) === '{"from":{"node":"post","port":"then"},"to":{"node":"join","port":"a"}}', JSON.stringify(g.wires.at(-1)));
  await asked(page);
  check("wire: the warning on the Join is gone", /^1 problem$/.test(await problemsText(page)));
  await dragWire(page, await pin(page, "summary", "out|summary"), await pin(page, "post", "in|run"));
  check("wire: a value dropped on an execution input doesn't land", (await graphNow(page))!.wires.length === before + 1);
  await dragWire(page, await pin(page, "join", "out|then"), await pin(page, "summary", "in|run"));
  check("wire: a wire that would make a loop doesn't land", (await graphNow(page))!.wires.length === before + 1);
  await dragWire(page, await pin(page, "review", "out|risk"), await pin(page, "flag", "in|text"));
  check("wire: a number doesn't land on a string input", (await graphNow(page))!.wires.length === before + 1);
  // while dragging, only the ports it may land on are bright
  const from = await pin(page, "owner", "out|record");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 40, { steps: 3 });
  await page.waitForTimeout(60);
  const can = await page.evaluate(() => [...document.querySelectorAll(".gp.can")].map((e) => `${(e.closest(".gn") as HTMLElement).dataset.node}.${(e as HTMLElement).dataset.port}`));
  check("wire: mid-drag, the ports it may land on are marked: object and untyped inputs only", can.includes("ok.in|who") && can.includes("review.in|file") && !can.some((c) => /run|text|channel|query/.test(c)), can.join(" "));
  const who = await pin(page, "ok", "in|who");
  await page.mouse.move(who.x - 8, who.y + 4, { steps: 5 });
  await page.waitForTimeout(60);
  check("wire: near a port it snaps to it", (await count(page, '.gn[data-node="ok"] .gp.snap[data-port="in|who"]')) === 1);
  await page.mouse.up();
  await page.waitForTimeout(60);
  g = (await graphNow(page))!;
  await asked(page);
  check("wire: dropped there, the value wire is added and 'nothing reads owner' is gone", g.wires.some((w) => w.from.node === "owner" && w.to.node === "ok" && w.to.port === "who") && (await problemsText(page)) === "No problems", await problemsText(page));

  // the side panel: settings and input values, and problems on the port
  await page.keyboard.press("Escape");
  await page.locator('.gn[data-node="flag"] .gn-h').click();
  const channel = page.locator(".gc-side label", { hasText: "channel" }).locator("input");
  // channel offers choices in the demo: the field shows the picked one's label, with its detail under it
  check("panel: a typed value shows (a picked one by its label)", (await channel.inputValue()) === "reviews" && /38 members/.test(await page.locator(".gc-side .gc-pick-is").first().innerText()), await channel.inputValue());
  await channel.fill("");
  await channel.blur();
  await page.waitForTimeout(60);
  await asked(page);
  check("panel: clearing a required input is a problem on the node and on its port", (await count(page, '.gn[data-node="flag"].warn .gp.warnp[data-port="in|channel"]')) === 1 && /needs a value or a wire for channel/.test(await page.locator(".gc-side .probs").innerText()));
  await channel.fill("#alerts");
  await channel.blur();
  await page.waitForTimeout(60);
  await asked(page);
  check("panel: typing it back clears the problem and is in the graph", (await count(page, '.gn[data-node="flag"].warn')) === 0 && (await graphNow(page))!.nodes.find((n) => n.id === "flag")!.values!.channel === "#alerts");
  const timeout = page.locator(".gc-side label", { hasText: "Timeout" }).locator("input");
  await timeout.fill("soon");
  await timeout.blur();
  await page.waitForTimeout(60);
  await asked(page);
  check("panel: a bad timeout is an error on the node", (await count(page, '.gn[data-node="flag"].bad')) === 1 && /bad timeout/.test(await page.locator(".gc-side .probs").innerText()));
  await page.locator(".gc").focus();
  await page.keyboard.press(`${MOD}+z`);
  await page.waitForTimeout(60);
  await asked(page);
  check("undo: ⌘Z takes the bad timeout back", (await count(page, '.gn[data-node="flag"].bad')) === 0 && (await graphNow(page))!.nodes.find((n) => n.id === "flag")!.timeout === undefined);
  await page.locator('.gn[data-node="risky"] .gn-h').click();
  await page.locator(".gc-side .btn", { hasText: "Add route" }).click();
  await page.waitForTimeout(60);
  check("panel: a Router's new route is a new port on the node", (await count(page, '.gn[data-node="risky"] .gp[data-port="out|route_2"]')) === 1);

  // keys
  const at0 = (await graphNow(page))!.nodes.find((n) => n.id === "risky")!.at!;
  await page.locator(".gc").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  const at1 = (await graphNow(page))!.nodes.find((n) => n.id === "risky")!.at!;
  check("keys: arrows move the selected node a grid step", at1.x === at0.x + 20 && at1.y === at0.y + 20, `${JSON.stringify(at0)} -> ${JSON.stringify(at1)}`);
  // drag a node
  const head = (await page.locator('.gn[data-node="risky"] .gn-h').boundingBox())!;
  const k = parseInt(await page.locator(".gc-zoom .pct").innerText()) / 100;
  await page.mouse.move(head.x + 40, head.y + 10);
  await page.mouse.down();
  await page.mouse.move(head.x + 40 + 50, head.y + 10 + 30, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(60);
  const at2 = (await graphNow(page))!.nodes.find((n) => n.id === "risky")!.at!;
  check("drag: a node follows the pointer, at any zoom", Math.abs(at2.x - at1.x - 50 / k) <= 2 && Math.abs(at2.y - at1.y - 30 / k) <= 2, `${JSON.stringify(at1)} -> ${JSON.stringify(at2)} at ${k}`);
  const n0 = (await graphNow(page))!;
  await page.keyboard.press("Delete");
  await page.waitForTimeout(60);
  const n1 = (await graphNow(page))!;
  check("keys: Delete removes the selected node and its wires", !n1.nodes.some((n) => n.id === "risky") && !n1.wires.some((w) => w.from.node === "risky" || w.to.node === "risky") && n1.wires.length === n0.wires.length - 5);
  await page.keyboard.press(`${MOD}+z`);
  await page.waitForTimeout(60);
  check("undo: ⌘Z brings it back, wires and all", JSON.stringify(await graphNow(page)) === JSON.stringify(n0));
  await page.keyboard.press(`${MOD}+Shift+z`);
  await page.waitForTimeout(60);
  check("undo: ⇧⌘Z removes it again", JSON.stringify(await graphNow(page)) === JSON.stringify(n1));
  await page.keyboard.press(`${MOD}+z`);
  await page.waitForTimeout(80); // the panel closes and the view settles before the wire is looked up
  // select and delete a wire
  // a point on wire 0 that no other wire crosses
  const mid = await page.evaluate(() => {
    const path = document.querySelector('.gw-hit[data-wire="0"]') as SVGPathElement;
    for (let f = 0.1; f < 0.95; f += 0.05) {
      const p = path.getPointAtLength(path.getTotalLength() * f).matrixTransform(path.getScreenCTM()!);
      if (document.elementFromPoint(p.x, p.y) === path) return { x: p.x, y: p.y };
    }
    return { x: 0, y: 0 };
  });
  await page.mouse.click(mid.x, mid.y);
  await page.waitForTimeout(60);
  check("wire: a click selects it and opens its panel", (await count(page, "path.gw.sel")) === 1 && /merged\.then → summary\.run/.test(await page.locator(".gc-side").innerText().catch(() => "")), JSON.stringify(mid));
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(60);
  await asked(page);
  check("wire: Delete removes it, and what it started is now unreached", !(await graphNow(page))!.wires.some((w) => w.from.node === "merged" && w.from.port === "then") && /problems/.test(await problemsText(page)));
  await page.keyboard.press(`${MOD}+z`);

  // save
  check("save: there are unsaved changes", (await page.locator(".gc-bar .note").innerText()) === "Unsaved changes");
  await page.keyboard.press(`${MOD}+s`);
  await page.waitForTimeout(100);
  const saved = await page.evaluate(() => [window.geDemo.saved.length, JSON.stringify(window.geDemo.saved.at(-1)) === JSON.stringify(window.geDemo.graph)] as const);
  check("save: ⌘S hands over the graph as it is, once per press", saved[0] === 2 && saved[1] && (await page.locator(".gc-bar .note").innerText()) === "Saved", String(saved));
  check("save: every node it saved has a place", (await page.evaluate(() => window.geDemo.saved.at(-1)!.nodes.every((n) => n.at && Number.isInteger(n.at.x)))) === true);
  check("edit: no errors in the page", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// ---------- the {{ list and a port's picker ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await open(page, "graph=demo&mode=edit&theme=light");
  await page.locator('.gn[data-node="ok"] .gn-h').click();
  const field = (port: string) => page.locator(".gc-side label", { hasText: port }).locator("input");
  const drawn = () => page.locator(".gc-refs li mark").evaluateAll((ms) => ms.every((m) => m.getClientRects().length > 0) && ms.length > 0);
  const ok = async () => (await page.evaluate(() => window.geDemo.graph))?.nodes.find((n) => n.id === "ok");

  const q = field("question");
  await q.click();
  await q.press("End");
  await q.pressSequentially(" {{auth");
  const refs = await page.locator(".gc-refs li .ref").allInnerTexts();
  check("refs: {{ lists what the node reads, narrowed as typed, each row drawn whole with its match in bold", refs[0] === "merged.author" && refs.every((r) => r.includes("auth")) && (await drawn()), refs.join(", "));
  await q.press("Enter");
  check("refs: Enter puts the ref in with its }}, its ref input and wire, keeping every quick key", (await q.inputValue()) === "Post these notes? {{ merged.author }}" && !!(await ok())?.refInputs?.some((r) => r.name === "merged.author"), await q.inputValue());

  const s = field("reply_in");
  await s.click();
  await s.pressSequentially("lou");
  const rows = await page.locator(".gc-refs li b").allInnerTexts();
  check("picker: a filtered row shows its whole label, the match drawn in bold", rows[0] === "loupe" && (await drawn()), rows.join(", "));
  await s.press("Enter");
  await page.waitForTimeout(50);
  check("picker: a pick shows the label and keeps the value", (await s.inputValue()) === "loupe" && (await ok())?.values?.reply_in === "ses_01J8Y1", `${await s.inputValue()} ${(await ok())?.values?.reply_in}`);
  await s.fill("ses_01J8Z4");
  await s.press("Escape");
  await s.press("Enter");
  await page.waitForTimeout(50);
  check("picker: a session port doesn't take a typed id", (await s.inputValue()) === "loupe" && (await ok())?.values?.reply_in === "ses_01J8Y1", `${await s.inputValue()} ${(await ok())?.values?.reply_in}`);
  check("refs and picker: no errors in the page", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// ---------- the {{ list in an object or list value's JSON ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // the demo with Ask's `who` (an object) unwired, so it takes a typed value
  const g = demoGraph();
  g.wires = g.wires.filter((w) => !(w.to.node === "ok" && w.to.port === "who"));
  // and a `record` port and an `object` port with choices: a port with choices keeps its picker, never a JSON box
  const types = demoTypes.map((t) => {
    const choices = t.inputs.find((p) => p.name === "reply_in")?.choices;
    return t.name === "people.ask" ? { ...t, inputs: [...t.inputs, { name: "hold", type: "record", choices }, { name: "shape", type: "object", choices }] } : t;
  });
  await engineAt(page, g, types, () => ({ body: {} }));
  await open(page, "base=http://engine.test&workflow=notes&mode=edit&theme=light");
  await page.locator('.gn[data-node="ok"] .gn-h').click();
  const who = page.locator(".gc-side label", { hasText: "who" }).locator("textarea");
  const ok = async () => (await page.evaluate(() => window.geDemo.graph))?.nodes.find((n) => n.id === "ok");
  const type = async (t: string) => {
    await who.fill("");
    await who.click();
    await who.pressSequentially(t);
    return page.locator(".gc-refs li .ref").allInnerTexts();
  };

  let refs = await type('{"name": {{own');
  await who.press("ArrowDown");
  await who.press("ArrowUp");
  await who.press("Enter");
  await page.waitForTimeout(50);
  let o = await ok();
  check("json refs: {{ where an object's value goes lists the refs; the pick goes in as a string and the JSON is closed", refs[0] === "owner.record" && JSON.stringify(o?.values?.who) === '{"name":"{{ owner.record }}"}' && !!o?.refInputs?.some((r) => r.name === "owner.record"), `${refs.join(", ")} -> ${JSON.stringify(o?.values?.who)}`);
  await who.press("Escape");

  refs = await type('{"a": {"b": [1, "x {{own');
  await who.press("Tab");
  await page.waitForTimeout(50);
  o = await ok();
  check("json refs: at any depth, inside a string too", refs[0] === "owner.record" && JSON.stringify(o?.values?.who) === '{"a":{"b":[1,"x {{ owner.record }}"]}}', JSON.stringify(o?.values?.who));

  refs = await type('{"{{own');
  check("json refs: never in a key (the engine doesn't fill keys)", refs.length === 0 && !(await page.locator(".gc-refs").isVisible()), refs.join(", "));
  await who.press("Escape");

  // the box grows with its lines up to 8, then scrolls; it's laid out on lines when left, never while typed in
  const rows = () => who.evaluate((t) => ({ rows: (t as HTMLTextAreaElement).rows, h: (t as HTMLElement).clientHeight, sh: (t as HTMLElement).scrollHeight }));
  await who.fill("");
  await who.click();
  await who.pressSequentially('{"a": 1, "b": {"c": 2}}');
  const typed = await who.inputValue();
  check("json box: one line while typed on one line", typed === '{"a": 1, "b": {"c": 2}}' && (await rows()).rows === 1, `${typed} rows ${(await rows()).rows}`);
  await page.locator('.gc-side label', { hasText: "question" }).locator("input").click();
  await page.waitForTimeout(50);
  const laid = await who.inputValue();
  check("json box: laid out on lines once left, and the value is the same JSON", laid === JSON.stringify({ a: 1, b: { c: 2 } }, null, 2) && JSON.stringify((await ok())?.values?.who) === '{"a":1,"b":{"c":2}}', laid);
  check("json box: grows to its lines (6 here)", laid.split("\n").length === 6 && (await rows()).rows === 6, `rows ${(await rows()).rows} for ${laid.split("\n").length} lines`);
  await who.fill(JSON.stringify(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]))));
  await who.blur();
  await page.waitForTimeout(50);
  const big = await rows();
  check("json box: past 8 lines it stays at 8 and scrolls", big.rows === 8 && big.sh > big.h, JSON.stringify(big));

  // Shift+Enter is a new line; the list opens under the caret's line (line 3 here), not under the box
  await who.fill("");
  await who.click();
  await who.pressSequentially("{");
  await who.press("Shift+Enter");
  await who.pressSequentially('  "a": 1,');
  await who.press("Shift+Enter");
  await who.pressSequentially('  "b": {{own');
  const at = await page.evaluate(() => {
    const t = document.querySelector(".gc-side .gc-ref.multi textarea") as HTMLTextAreaElement;
    const l = document.querySelector(".gc-refs") as HTMLElement | null;
    const lh = parseFloat(getComputedStyle(t).lineHeight);
    return { lines: t.value.split("\n").length, list: l ? l.getBoundingClientRect().top - t.getBoundingClientRect().top : -1, line3: parseFloat(getComputedStyle(t).paddingTop) + parseFloat(getComputedStyle(t).borderTopWidth) + 3 * lh, lh };
  });
  check("json box: Shift+Enter starts a line, and the list opens under the caret's line 3", at.lines === 3 && Math.abs(at.list - at.line3 - 4) <= 2, JSON.stringify(at));
  check("json box: names its list while it's open", (await who.getAttribute("aria-controls")) === "ref-ok-who-list" && (await page.locator("#ref-ok-who-list").count()) === 1, String(await who.getAttribute("aria-controls")));
  await who.press("Enter");
  await page.waitForTimeout(50);
  check("json box: a pick on line 3 closes the JSON and writes it", JSON.stringify((await ok())?.values?.who) === '{"a":1,"b":"{{ owner.record }}"}', JSON.stringify((await ok())?.values?.who));
  check("json box: not laid out again while still in it", (await who.inputValue()).startsWith('{\n  "a": 1,\n  "b": "{{ owner.record }}"'), await who.inputValue());
  await who.press("Escape");
  check("json box: closed, it names no list (axe aria-valid-attr-value)", (await who.getAttribute("aria-controls")) === null && (await page.locator("#ref-ok-who-list").count()) === 0, String(await who.getAttribute("aria-controls")));
  for (const [name, type] of [["hold", "record"], ["shape", "object"]]) {
    const f = page.locator(".gc-side label", { hasText: name });
    await f.locator("input, textarea").first().click();
    const rows = await page.locator(".gc-side .gc-refs li").count();
    check(`choices: a ${type} port with choices is a picker, not a JSON box`, (await f.locator("textarea").count()) === 0 && (await f.locator('input[role="combobox"]').count()) === 1 && rows > 0, `${await f.locator("textarea").count()} textarea, ${rows} rows`);
    await page.keyboard.press("Escape");
  }
  check("json refs: no errors in the page", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

// ---------- save to an engine: LibraryService over Connect ----------
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const saves: { call: string; body: { id: string; graph: { nodes: unknown[] } } }[] = [];
  let fail = true;
  await engineAt(page, demoGraph(), demoTypes, (call, body) => {
    saves.push({ call, body: body as { id: string; graph: { nodes: unknown[] } } });
    return fail ? { status: 500, body: { code: "internal", message: "the disk is full" } } : { body: {} };
  });
  await open(page, "base=http://engine.test&workflow=notes&mode=edit&theme=light");
  await page.locator('.gn[data-node="owner"] .gn-h').click();
  await page.keyboard.press("Delete");
  await page.locator(".gc-bar .btn.primary").click();
  await page.waitForTimeout(150);
  check("save: a save the server refuses says why and stays unsaved", /Not saved: the disk is full/.test(await page.locator(".gc-bar .note").innerText()) && (await page.locator(".gc-bar .btn.primary").isEnabled()));
  fail = false;
  await page.locator(".gc-bar .btn.primary").click();
  await page.waitForTimeout(150);
  check("save: Save sends the graph to SaveWorkflow", saves.length === 2 && saves[1]!.call === "SaveWorkflow" && saves[1]!.body.id === "notes" && saves[1]!.body.graph.nodes.length === demoGraph().nodes.length - 1, saves.map((p) => p.call).join(", "));
  check("save: then it says Saved and Save is off", (await page.locator(".gc-bar .note").innerText()) === "Saved" && !(await page.locator(".gc-bar .btn.primary").isEnabled()));
  await ctx.close();
}

// ---------- phone: look, don't edit ----------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await open(page, "graph=demo&mode=edit&theme=light");
  check("phone: asked to edit, it only shows", (await count(page, ".gc.view")) === 1 && (await count(page, ".gc-bar")) === 0 && (await count(page, ".gp.add")) === 0);
  const o = await opened(page);
  check("phone: opened readable, it asks for no height", (await page.evaluate(() => document.documentElement.dataset.whole)) === "");
  check("phone: opens readable, one column, at its start", o.font >= 11 && o.start && (await page.evaluate(() => new Set([...document.querySelectorAll(".gn:not(.k-state)")].map((n) => (n as HTMLElement).style.left)).size)) === 1, JSON.stringify(o));
  // a box too short for the first step at a third of the way in: its title is still in the box, under the usual pad
  {
    const short = await browser.newContext({ viewport: { width: 390, height: 200 }, hasTouch: true, isMobile: true });
    const sp = await short.newPage();
    await open(sp, "graph=demo&mode=edit&theme=light");
    const at = await sp.evaluate(() => {
      const r = document.querySelector(".gc")!.getBoundingClientRect();
      const e = (document.querySelector(".gn.k-event") ?? document.querySelector(".gn"))!;
      const head = (e.firstElementChild ?? e).getBoundingClientRect();
      return { top: Math.round(e.getBoundingClientRect().top - r.top), title: head.top >= r.top && head.bottom <= r.bottom };
    });
    check("phone: opened readable, the first step's title is in the box, its top 30 px under the box's", at.title && at.top === 30, JSON.stringify(at));
    await short.close();
  }
  await page.locator(".gc-zoom .btn", { hasText: "Fit" }).tap();
  check("phone: Fit shows the whole graph", await allInView(page));
  check("phone: after Fit the zoom bar covers no node", (await covered(page)).length === 0, (await covered(page)).join(", "));
  // a workflow placed on a wider screen: opened readable its steps are cut at the side, so it opens whole
  await open(page, "graph=demo&placed=1&mode=edit&theme=light");
  check("phone: a graph placed on a wide screen opens whole, with no tap on Fit", await allInView(page), await page.locator(".gc-zoom .pct").innerText());
  check("phone: opened whole, the zoom bar covers no node", (await covered(page)).length === 0, (await covered(page)).join(", "));
  {
    // the height it asks its box for: the graph at the size shown, the margins and the zoom strip, and no more
    const said = Number(await page.evaluate(() => document.documentElement.dataset.whole));
    const tall = await page.evaluate(() => {
      const bs = [...document.querySelectorAll(".gn")].map((n) => n.getBoundingClientRect());
      return Math.max(...bs.map((b) => b.bottom)) - Math.min(...bs.map((b) => b.top));
    });
    check("phone: opened whole, it says how tall its box need be", said >= tall + 100 && said <= tall + 160, `graph ${Math.round(tall)} px, asked ${said}`);
  }
  for (let i = 0; i < 6; i++) await page.locator('.gc-zoom .btn[aria-label="Zoom in"]').tap();
  const zoomedIn = !(await allInView(page));
  await page.setViewportSize({ width: 700, height: 390 });
  await page.waitForTimeout(400);
  check("phone: turned, it is whole again, wherever it had been moved to", zoomedIn && (await allInView(page)), `zoomed in first: ${zoomedIn}, ${await page.locator(".gc-zoom .pct").innerText()}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "graph=demo&mode=edit&theme=light");
  const t0 = await tf(page);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", pts: { x: number; y: number; id: number }[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
  await touch("touchStart", [{ x: 200, y: 300, id: 1 }]);
  await touch("touchMove", [{ x: 240, y: 340, id: 1 }]);
  await touch("touchMove", [{ x: 260, y: 380, id: 1 }]);
  await touch("touchEnd", []);
  await page.waitForTimeout(60);
  const t1 = await tf(page);
  check("phone: a finger pans", t1 !== t0, `${t0} -> ${t1}`);
  const z0 = parseInt(await page.locator(".gc-zoom .pct").innerText());
  await touch("touchStart", [{ x: 150, y: 400, id: 1 }, { x: 250, y: 400, id: 2 }]);
  await touch("touchMove", [{ x: 120, y: 400, id: 1 }, { x: 280, y: 400, id: 2 }]);
  await touch("touchMove", [{ x: 80, y: 400, id: 1 }, { x: 320, y: 400, id: 2 }]);
  await touch("touchEnd", []);
  await page.waitForTimeout(60);
  const z1 = parseInt(await page.locator(".gc-zoom .pct").innerText());
  check("phone: two fingers zoom", z1 > z0 * 1.5, `${z0}% -> ${z1}%`);
  // a node the zoom left on screen: .gc clips, so the browser can't scroll one into view (and drag the toolbar along)
  const seen = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".gn")]
      .find((e) => {
        const r = e.getBoundingClientRect();
        const [x, y] = [r.x + r.width / 2, r.y + 20];
        return x > 0 && y > 0 && x < innerWidth && y < innerHeight && document.elementFromPoint(x, y)?.closest(".gn") === e;
      })
      ?.getAttribute("data-node"),
  );
  await page.locator(`.gn[data-node="${seen}"]`).tap();
  check("phone: a tap selects a node", !!seen && (await count(page, `.gn[data-node="${seen}"].sel`)) === 1, String(seen));
  const gcScroll = await page.evaluate(() => {
    const gc = document.querySelector<HTMLElement>(".gc")!;
    gc.querySelector<HTMLElement>('.gn[data-node="post"]')?.scrollIntoView();
    return gc.scrollTop + gc.scrollLeft;
  });
  check("phone: the canvas never scrolls, even for a node out of view (overflow: clip)", gcScroll === 0, String(gcScroll));
  const z2 = parseInt(await page.locator(".gc-zoom .pct").innerText());
  check("phone: opens at 100%, so node text is 11 px or more and two nodes show", o.font >= 11 && parseInt(o.zoom) === 100, JSON.stringify(o));
  const mapOn = () => page.evaluate(() => getComputedStyle(document.querySelector(".gc-mini")!).visibility === "visible");
  const wasOff = !(await mapOn());
  await page.locator(".gc-zoom .map").tap();
  const nowOn = await mapOn();
  await page.locator(".gc-zoom .map").tap();
  check("phone: the map starts closed behind its button", wasOff && nowOn && !(await mapOn()), `${wasOff} ${nowOn} at ${z2}%`);
  const tap = await page.evaluate(() => [...document.querySelectorAll(".gc-zoom .btn")].every((b) => b.getBoundingClientRect().height >= 44 && b.getBoundingClientRect().width >= 44));
  check("phone: the zoom buttons are 44 px", tap);
  await ctx.close();
}

await close();
const text = `${lines.join("\n")}\n\n${lines.length - failed} of ${lines.length} checks passed\n`;
writeFileSync(join(out, "graph-check.txt"), text);
console.log(text);
process.exit(failed ? 1 : 0);
