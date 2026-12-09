// The canvas on a page of its own: `vite` then /graph.html. For building it, for stills and for the speed test.
//   ?graph=<name in testdata/graphs | demo | big | long | values>  &mode=view|edit|run  &theme=light|dark  &n=500 (big)
//   &base=<engine url>&workflow=<id>: load the workflow and the node types from its LibraryService, and Save there
import { testNodeTypes, type Graph, type GraphProblem, type NodeTypeInfo, type StepView } from "@buffaflow/core";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import focusCss from "../focus.css?inline";
import styles from "../styles.css?inline";
import type { Seen } from "./edit.ts";
import { demoGraph, demoSeen, demoStates, demoTypes, gridGraph, longNamesGraph, valuesGraph, valueTypes } from "./fixtures.ts";
import { libraryOverConnect } from "../library-client.ts";
import { GraphCanvas, graphCss, type GraphMode } from "./index.ts";

const q = new URLSearchParams(location.search);
const name = q.get("graph") ?? "demo";
const theme = q.get("theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
const base = q.get("base");
const workflow = q.get("workflow");
const lib = base && workflow ? libraryOverConnect(base.replace(/\/+$/, "")) : undefined;
const golden = import.meta.glob("../../../../testdata/graphs/*.json", { eager: true, import: "default" }) as Record<string, unknown>;
const file = (n: string) => golden[`../../../../testdata/graphs/${n}.json`];

interface Loaded {
  graph: Graph;
  types: NodeTypeInfo[];
  states?: Record<string, StepView["status"]>;
  seen?: Seen;
}

function local(): Loaded {
  if (name === "big") return { graph: gridGraph(Number(q.get("n") ?? 500)), types: demoTypes };
  if (name === "demo") return { graph: demoGraph(q.get("placed") === "1"), types: demoTypes, states: demoStates, seen: demoSeen() };
  if (name === "long") return { graph: longNamesGraph(), types: demoTypes, states: demoStates };
  if (name === "values") return { graph: valuesGraph(), types: valueTypes };
  const graph = file(name) as Graph | undefined;
  if (!graph) throw new Error(`no graph called ${name}`);
  const host = (file(`${name}.host`) ?? {}) as { nodeTypes?: Record<string, Partial<NodeTypeInfo>> };
  const lookup = testNodeTypes(host.nodeTypes);
  const types = [...new Set(graph.nodes.map((n) => n.type))].map((t) => lookup(t)).filter((t): t is NodeTypeInfo => !!t);
  for (const t of ["test.event", "test.action", "test.approval", "test.value"]) if (!types.some((x) => x.name === t)) types.push(lookup(t)!);
  return { graph, types };
}

declare global {
  interface Window {
    /** What the page last saved or changed, for the smoke test. */
    geDemo: { graph?: Graph; saved: Graph[]; changes: number };
    /** The engine's check, when whoever opened the page gives one (scripts/graph-check.ts does, from the wasm module): the page itself has no engine. */
    geCheck?: (graph: Graph, types: NodeTypeInfo[]) => Promise<GraphProblem[]>;
  }
}
window.geDemo = { saved: [], changes: 0 };

function Demo() {
  const [data, setData] = useState<Loaded | undefined>(base && workflow ? undefined : local);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<GraphMode>((q.get("mode") as GraphMode) ?? "view");
  const [sel, setSel] = useState<string | undefined>(q.get("select") ?? undefined);
  const phone = innerWidth <= 720;
  useEffect(() => {
    if (!lib || !workflow) return;
    Promise.all([lib.getWorkflow(workflow), lib.nodeTypes()])
      .then(([w, types]) => setData({ graph: w.graph, types: types ?? [] }))
      .catch((e: Error) => setError(e.message));
  }, []);
  const save = lib && workflow ? async (g: Graph) => (await lib.saveWorkflow(workflow, g)).problems : async (g: Graph): Promise<GraphProblem[]> => (window.geDemo.saved.push(g), []);
  // An engine's own check when the page has one behind it; a local graph is checked only if the opener gave `geCheck`.
  const check = lib ? (g: Graph) => lib.checkGraph(g) : window.geCheck && data ? (g: Graph) => window.geCheck!(g, data.types) : undefined;
  return (
    <div class={`ge${phone ? " phone" : ""}`} data-theme={theme} style={{ gridTemplateRows: "48px 1fr" }}>
      <div class="top">
        <span class="logo">G</span>
        <span class="crumbs">
          <span class="ws">Graph canvas</span>
          <span class="sep">/</span>
          <span>{workflow ?? name}</span>
        </span>
        <span class="chips" style={{ marginLeft: "auto" }}>
          {(["view", "edit", "run"] as const).map((m) => (
            <button key={m} class={`chip${mode === m ? " on" : ""}`} onClick={() => setMode(m)}>
              {m}
            </button>
          ))}
        </span>
      </div>
      <div style={{ minHeight: 0, position: "relative" }}>
        {error ? (
          <div class="state">{error}</div>
        ) : data ? (
          <GraphCanvas
            graph={data.graph}
            types={data.types}
            mode={mode}
            states={mode === "run" ? data.states : undefined}
            seen={data.seen}
            check={check}
            onWhole={(h) => (document.documentElement.dataset.whole = h === undefined ? "" : String(h))}
            selected={sel}
            onSelect={setSel}
            phone={phone}
            onChange={(g) => ((window.geDemo.graph = g), window.geDemo.changes++)}
            onSave={async (g) => {
              const problems = await save(g);
              window.geDemo.saved.push(g);
              return problems;
            }}
          />
        ) : (
          <div class="state">Loading…</div>
        )}
      </div>
    </div>
  );
}

const style = document.createElement("style");
// as the app has them: styles.css, then the Focus tokens, then the canvas
// a page, not a shadow root: :host (the tokens) is #app, which carries the theme as the elements do
const host = (css: string) => css.replace(/:host\(([^)]*)\)/g, "#app$1").replaceAll(":host", "#app");
style.textContent = host(styles) + host(focusCss) + graphCss;
document.getElementById("app")!.dataset.theme = theme;
document.head.append(style);
if (theme === "dark") document.body.style.background = "#1c2028";
render(<Demo />, document.getElementById("app")!);
