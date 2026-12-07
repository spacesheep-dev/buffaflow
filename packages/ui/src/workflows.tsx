// Workflows: the list, one workflow's page with its graph (read-only), and the form that starts a run of it.
import type { GraphNode, Json, NodeTypeInfo, PortSpec, RunIndexRow, WorkflowSummary } from "@graph-engine/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { deepActive, focusables, trapTab, useFocusTrap } from "./focus.ts";
import { ApiError, type Client, type WorkflowDetail } from "./api.ts";
import { GraphCanvas } from "./graph-view.ts";
import { Page, Pending, SkelRows, Stale, useLoad, useNow, type Loaded } from "./library.tsx";
import { fmtAge, fmtWhen, railTime, shortRun, STATUS_LABEL, stateClass } from "./model.ts";

export interface PageProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
  go: (hash: string) => void;
  say: (text: string, bad?: boolean) => void;
}

const nameOf = (w: { id: string; name?: string }) => w.name || w.id;

// ---------- the list ----------

export function WorkflowsPage(p: PageProps) {
  const { client } = p;
  const now = useNow(30_000);
  const list = useLoad(client, "workflows", () => client.listWorkflows());
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase();
    return [...(list.data ?? [])]
      .filter((w) => !words || `${w.name ?? ""} ${w.id}`.toLowerCase().includes(words))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [list.data, q]);
  const [sel, setSel] = useState(0);
  const onKey = (e: KeyboardEvent) => {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t?.tagName === "INPUT" && e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
    if (e.key === "ArrowDown" || e.key === "j") setSel((i) => Math.min(i + 1, shown.length - 1));
    else if (e.key === "ArrowUp" || e.key === "k") setSel((i) => Math.max(i - 1, 0));
    else if (e.key === "Enter" && shown[sel]) p.go(`#/workflows/${encodeURIComponent(shown[sel]!.id)}`);
    else return;
    e.preventDefault();
  };

  return (
    <Page
      theme={p.theme}
      phone={p.phone}
      crumbs={[{ label: "Workflows" }]}
      loads={[list as Loaded<unknown>]}
      keys={[
        ["↑↓", "workflows"],
        ["⏎", "open"],
      ]}
      onKey={onKey}
      tools={
        <label class="search">
          ⌕
          <input value={q} placeholder="Find a workflow" onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Find a workflow" />
        </label>
      }
    >
      <div class="sheet">
        <div class="sheet-head">
          <h1>Workflows</h1>
          {list.data && <span class="count">{list.data.length}</span>}
        </div>
        <Stale load={list} />
        <Pending load={list} what="workflows" skeleton={<SkelRows cols={4} />} />
        {list.data &&
          (shown.length === 0 ? (
            <div class="state">
              <h3>{q ? "No workflows match" : "No workflows yet"}</h3>
              <p>{q ? `Nothing is called “${q}”.` : "Save a graph as JSON in the workflows folder (graph-engine dev --workflows <dir>) and it shows here."}</p>
              {q && (
                <button class="btn" onClick={() => setQ("")}>
                  Show all
                </button>
              )}
            </div>
          ) : (
            <div class="tbl wf-tbl" aria-label="Workflows">
              <div class="tr th" aria-hidden="true">
                <span>Name</span>
                <span class="num">Nodes</span>
                <span>Last run</span>
                <span>Updated</span>
              </div>
              {shown.map((w, i) => (
                <a
                  key={w.id}
                  class={`tr${i === sel ? " sel" : ""}`}
                  href={`#/workflows/${encodeURIComponent(w.id)}`}
                  onFocus={() => setSel(i)}
                >
                  <span class="name">
                    <b>{nameOf(w)}</b>
                    {w.name && <span class="mono faint">{w.id}</span>}
                  </span>
                  <span class="num">
                    {w.nodes}
                    <span class="unit"> nodes</span>
                  </span>
                  <span>
                    <LastRun w={w} now={now} />
                  </span>
                  <span class="subtle">
                    <span class="unit">Updated </span>
                    {fmtWhen(w.updatedAt, now)}
                  </span>
                </a>
              ))}
            </div>
          ))}
      </div>
    </Page>
  );
}

function LastRun({ w, now }: { w: WorkflowSummary; now: number }) {
  if (!w.lastRun) return <span class="faint">Never run</span>;
  return (
    <span class={`lastrun ${stateClass(w.lastRun.status)}`}>
      <span class="dot" />
      {STATUS_LABEL[w.lastRun.status]} <span class="subtle">· {fmtAge(w.lastRun.startedAt, now) === "now" ? "just now" : `${fmtAge(w.lastRun.startedAt, now)} ago`}</span>
    </span>
  );
}

// ---------- one workflow ----------

export function WorkflowPage(p: PageProps & { id: string; start: boolean; types: Loaded<NodeTypeInfo[]> }) {
  const { client, id } = p;
  const now = useNow(30_000);
  const wf = useLoad(client, `workflow:${id}`, () => client.getWorkflow(id), 30_000);
  const runs = useLoad(client, `workflow-runs:${id}`, () => client.listRunsOf(id), 15_000);
  const [node, setNode] = useState<string | undefined>();
  const g = wf.data?.graph;
  const sel = g?.nodes.find((n) => n.id === node);
  const types = p.types.data ?? [];
  const missing = wf.error instanceof ApiError && wf.error.status === 404;
  const name = nameOf({ id, name: client.cached<WorkflowSummary[]>("workflows")?.data.find((w) => w.id === id)?.name });

  const onKey = (e: KeyboardEvent) => {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT") || p.start) return;
    if (e.key === "s" && g) p.go(`#/workflows/${encodeURIComponent(id)}/start`);
    else if (e.key === "Escape") node ? setNode(undefined) : p.go("#/workflows");
    else return;
    e.preventDefault();
  };

  return (
    <Page
      theme={p.theme}
      phone={p.phone}
      crumbs={[{ label: "Workflows", href: "#/workflows" }, { label: name }]}
      loads={[wf as Loaded<unknown>, p.types as Loaded<unknown>]}
      keys={[
        ["S", "start a run"],
        ["Esc", "back"],
      ]}
      onKey={onKey}
    >
      {missing ? (
        <div class="state center">
          <h3>No workflow “{id}”</h3>
          <p>It may have been renamed or removed from the workflows folder.</p>
          <a class="btn" href="#/workflows">
            All workflows
          </a>
        </div>
      ) : !g ? (
        <Pending load={wf} what="workflow" skeleton={<GraphSkeleton />} />
      ) : (
        <div class="wfpage">
          <div class="head">
            <a class="btn ghost back" href="#/workflows" aria-label="Back to workflows">
              ‹ Workflows
            </a>
            <h1>{name}</h1>
            <span class="meta">
              {name !== id && (
                <>
                  <span class="mono">{id}</span> ·{" "}
                </>
              )}
              <b>{g.nodes.length}</b> nodes · version <span class="mono">{g.version}</span> · updated {fmtWhen(wf.data!.updatedAt, now)}
            </span>
            <div class="actions">
              <a class="btn" href={`#/runs?workflow=${encodeURIComponent(id)}`}>
                Runs
              </a>
              <a class="btn primary" href={`#/workflows/${encodeURIComponent(id)}/start`}>
                Start a run <kbd>S</kbd>
              </a>
            </div>
          </div>
          <Stale load={wf} />
          <div class="wfbody">
            <div class="canvas-wrap">
              <GraphCanvas graph={g} types={types} mode="view" selected={node} onSelect={setNode} phone={p.phone} />
            </div>
            <aside class="side">
              {sel ? <NodeDetail node={sel} type={types.find((t) => t.name === sel.type)} onClose={() => setNode(undefined)} /> : <RecentRuns runs={runs} now={now} id={id} />}
            </aside>
          </div>
        </div>
      )}
      {p.start && g && wf.data && (
        <StartDialog
          client={client}
          wf={wf.data}
          name={name}
          types={types}
          onClose={() => p.go(`#/workflows/${encodeURIComponent(id)}`)}
          onStarted={(run, existing) => {
            p.say(existing ? "That start key already started a run: opening it" : "Started a run");
            p.go(`#/runs/${encodeURIComponent(run)}`);
          }}
        />
      )}
    </Page>
  );
}

function GraphSkeleton() {
  return (
    <div class="wfpage">
      <div class="head">
        <div class="skel" style={{ width: "180px", height: "18px" }} />
        <div class="skel" style={{ width: "240px" }} />
      </div>
      <div class="wfbody">
        <div class="canvas-wrap">
          <div class="canvas">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} class="gnode skel" style={{ left: `${24 + i * 268}px`, top: `${24 + (i % 2) * 40}px`, width: "196px", height: "96px", position: "absolute" }} />
            ))}
          </div>
        </div>
        <aside class="side" />
      </div>
    </div>
  );
}

function PortList({ ports, empty }: { ports: PortSpec[]; empty: string }) {
  if (!ports.length) return <p class="faint">{empty}</p>;
  return (
    <ul class="ports">
      {ports.map((x) => (
        <li key={x.name}>
          <span class={`pk${x.execution ? " exec" : ""}`} aria-label={x.execution ? "execution" : "data"} />
          <span class="mono">{x.name}</span>
          {x.type && <span class="ty">{x.type}</span>}
          {x.required && <span class="req">required</span>}
        </li>
      ))}
    </ul>
  );
}

function NodeDetail({ node, type, onClose }: { node: GraphNode; type?: NodeTypeInfo; onClose: () => void }) {
  return (
    <div class="detail">
      <div class="detail-head">
        <h2>{node.label ?? node.id}</h2>
        <button class="btn ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <dl class="kv">
        <dt>Id</dt>
        <dd class="mono">{node.id}</dd>
        <dt>Type</dt>
        <dd class="mono">{node.type}</dd>
        <dt>Kind</dt>
        <dd>{type?.kind ?? <span class="faint">The host doesn't say</span>}</dd>
        <dt>Timeout</dt>
        <dd>{node.timeout ?? type?.timeout ?? "60s"}{!node.timeout && <span class="faint"> (type's)</span>}</dd>
        <dt>Retries</dt>
        <dd>{node.retry ? `${node.retry.maxAttempts} attempts, from ${node.retry.initialInterval ?? "1s"}` : <span class="faint">None</span>}</dd>
      </dl>
      {type && (
        <>
          <div class="section-label">Inputs</div>
          <PortList ports={type.inputs} empty="No inputs." />
          <div class="section-label">Outputs</div>
          <PortList ports={type.outputs} empty="No outputs." />
        </>
      )}
      {node.values && Object.keys(node.values).length > 0 && (
        <>
          <div class="section-label">Values</div>
          <pre class="code">{JSON.stringify(node.values, null, 2)}</pre>
        </>
      )}
    </div>
  );
}

function RecentRuns({ runs, now, id }: { runs: Loaded<RunIndexRow[]>; now: number; id: string }) {
  return (
    <div class="detail">
      <div class="section-label">Recent runs</div>
      <Pending load={runs} what="runs" skeleton={<SkelRows n={4} cols={2} />} />
      {runs.data && runs.data.length === 0 && <p class="subtle">No runs yet. Start one to see it here.</p>}
      {runs.data && runs.data.length > 0 && (
        <div class="mini">
          {runs.data.slice(0, 8).map((r) => (
            <a key={r.run} class={`r ${stateClass(r.status)}`} href={`#/runs/${encodeURIComponent(r.run)}`}>
              <span class="dot" />
              <span class="n">{STATUS_LABEL[r.status]}</span>
              <span class="mono faint">{shortRun(r.run)}</span>
              <span class="w">{railTime(r, now)}</span>
            </a>
          ))}
          {runs.data.length > 8 && (
            <a class="more" href={`#/runs?workflow=${encodeURIComponent(id)}`}>
              All {runs.data.length} runs ›
            </a>
          )}
        </div>
      )}
      <p class="faint hint">Click a node to see its ports and settings.</p>
    </div>
  );
}

// ---------- start a run ----------

interface Field {
  port: PortSpec;
  kind: "text" | "number" | "bool" | "json";
}

const fieldKind = (t?: string): Field["kind"] => {
  const x = (t ?? "").toLowerCase();
  if (x === "string" || x === "text" || x === "url" || x === "email") return "text";
  if (x === "number" || x === "int" || x === "integer" || x === "float") return "number";
  if (x === "bool" || x === "boolean") return "bool";
  return x ? "json" : "text";
};

/** The run's input fields: the event node's data outputs, as its type lists them. */
export function startFields(wf: WorkflowDetail, types: NodeTypeInfo[]): { event?: GraphNode; fields?: Field[] } {
  const byName = new Map(types.map((t) => [t.name, t]));
  const event = wf.graph.nodes.find((n) => byName.get(n.type)?.kind === "event");
  if (!event) return {};
  const outs = byName.get(event.type)!.outputs.filter((o) => !o.execution);
  return { event, fields: outs.map((port) => ({ port, kind: fieldKind(port.type) })) };
}

const toText = (v: Json | undefined, kind: Field["kind"]): string => (v === undefined ? "" : kind === "json" ? JSON.stringify(v, null, 2) : kind === "bool" ? String(!!v) : String(v));

const newKey = () => `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

function StartDialog({ client, wf, name, types, onClose, onStarted }: { client: Client; wf: WorkflowDetail; name: string; types: NodeTypeInfo[]; onClose: () => void; onStarted: (run: string, existing: boolean) => void }) {
  const { event, fields } = useMemo(() => startFields(wf, types), [wf, types]);
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries((fields ?? []).map((f) => [f.port.name, toText(event?.values?.[f.port.name], f.kind)])),
  );
  const [raw, setRaw] = useState("{}");
  const [key, setKey] = useState(newKey);
  const [bad, setBad] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box, first);
  // Node types that come after the form opened swap its JSON box for fields: focus goes with them.
  useEffect(() => {
    const el = box.current;
    if (el && !el.contains(deepActive())) (first.current ?? focusables(el)[0])?.focus();
  }, [fields]);

  const input = (): Json => {
    if (!fields) {
      const t = raw.trim();
      return t ? (JSON.parse(t) as Json) : null;
    }
    const out: Record<string, Json> = {};
    for (const f of fields) {
      const v = vals[f.port.name] ?? "";
      if (v.trim() === "") {
        if (f.port.required) throw new Error(`${f.port.name} is required`);
        continue;
      }
      if (f.kind === "number") {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error(`${f.port.name} isn't a number`);
        out[f.port.name] = n;
      } else if (f.kind === "bool") out[f.port.name] = v === "true";
      else if (f.kind === "json") {
        try {
          out[f.port.name] = JSON.parse(v) as Json;
        } catch (e) {
          throw new Error(`${f.port.name} isn't JSON: ${(e as Error).message}`);
        }
      } else out[f.port.name] = v;
    }
    return out;
  };

  const submit = () => {
    let body: Json;
    try {
      body = input();
    } catch (e) {
      return setBad((e as Error).message);
    }
    setBad(undefined);
    setBusy(true);
    client.startRun({ workflow: wf.id, graph: wf.graph, input: body, ...(key.trim() ? { startKey: key.trim() } : {}) }).then(
      (r) => onStarted(r.run, r.existing),
      (e: Error) => {
        setBusy(false);
        setBad(e instanceof ApiError ? `${e.where} → ${e.status} ${e.code}: ${e.message}` : e.message);
      },
    );
  };
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    trapTab(e, box.current);
    if (e.key === "Escape") onClose();
    else if (e.key === "Enter" && ((e.target as HTMLElement).tagName !== "TEXTAREA" || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div class="scrim" onClick={onClose} onKeyDown={onKey}>
      <div class="dialog wide" role="dialog" aria-modal="true" aria-labelledby="start-title" ref={box} onClick={(e) => e.stopPropagation()}>
        <h2 id="start-title">Start {name}</h2>
        <p>
          {event
            ? `The run starts at ${event.label ?? event.id} with these values as its outputs.`
            : "The host doesn't describe this graph's event node, so the input is JSON."}
        </p>
        {fields ? (
          fields.length === 0 ? (
            <p class="faint">This workflow takes no input.</p>
          ) : (
            fields.map((f, i) => (
              <label key={f.port.name}>
                <span class="flabel">
                  <span class="mono">{f.port.name}</span>
                  <span class="ty">{f.port.type ?? "text"}</span>
                  {f.port.required && <span class="req">required</span>}
                </span>
                {f.kind === "bool" ? (
                  <select value={vals[f.port.name] || "false"} onChange={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLSelectElement).value }))}>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : f.kind === "json" ? (
                  <textarea
                    ref={i === 0 ? first : undefined}
                    value={vals[f.port.name]}
                    placeholder="JSON"
                    onInput={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLTextAreaElement).value }))}
                  />
                ) : (
                  <input
                    ref={i === 0 ? first : undefined}
                    inputMode={f.kind === "number" ? "decimal" : undefined}
                    value={vals[f.port.name]}
                    onInput={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLInputElement).value }))}
                  />
                )}
              </label>
            ))
          )
        ) : (
          <label>
            Input (JSON)
            <textarea ref={first} value={raw} onInput={(e) => setRaw((e.target as HTMLTextAreaElement).value)} />
          </label>
        )}
        <label>
          <span class="flabel">
            Start key <span class="faint">Starting again with the same key opens the first run.</span>
          </span>
          <span class="keyrow">
            <input class="mono" value={key} onInput={(e) => setKey((e.target as HTMLInputElement).value)} />
            <button class="btn ghost" type="button" onClick={() => setKey(newKey())}>
              New key
            </button>
          </span>
        </label>
        {bad && <div class="errbox">{bad}</div>}
        <div class="row">
          <span class="hint">
            <kbd>⏎</kbd> start · <kbd>Esc</kbd> close
          </span>
          <button class="btn" onClick={onClose}>
            Close
          </button>
          <button class="btn primary" onClick={submit} disabled={busy}>
            {busy ? "Starting…" : "Start run"}
          </button>
        </div>
      </div>
    </div>
  );
}
