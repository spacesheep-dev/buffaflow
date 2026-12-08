// Edit mode's side panel: the selected node's settings and input values, or the selected wire's ends.
// Every field writes on change (leaving the field, or Enter), so one edit is one undo step.
import { FLOW_PORTS, type Graph, type GraphProblem, type GraphStateField, type Json } from "@buffaflow/core";
import { useState } from "preact/hooks";
import { EffectMark, effectSays } from "./effect.tsx";
import { parseValue, patchNode, patchWire, removeNode, removeWire, renameNode, setValue, showValue } from "./edit.ts";
import { STATE, typeClass, typeTitle, type TypeLookup, type View, type VNode, type VPort } from "./model.ts";

export interface Selected {
  node?: string;
  wire?: number;
}

interface Props {
  graph: Graph;
  view: View;
  sel: Selected;
  lookup: TypeLookup;
  problems: GraphProblem[];
  apply: (graph: Graph, sel?: Selected) => void;
  close: () => void;
}

const text = (e: Event) => (e.currentTarget as HTMLInputElement).value;

export function Inspector({ graph, view, sel, lookup, problems, apply, close }: Props) {
  const wire = sel.wire === undefined ? undefined : view.wires.find((w) => w.index === sel.wire);
  const node = sel.node === undefined ? undefined : view.byId.get(sel.node);
  if (!wire && !node) return null;
  return (
    <div class="gc-side" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
      {wire ? <WirePanel key={wire.index} graph={graph} view={view} index={wire.index} problems={problems} apply={apply} close={close} /> : node!.kind === "state" ? <StatePanel graph={graph} apply={apply} close={close} /> : <NodePanel key={node!.id} graph={graph} v={node!} view={view} lookup={lookup} problems={problems} apply={apply} close={close} />}
    </div>
  );
}

function Problems({ list }: { list: GraphProblem[] }) {
  if (!list.length) return null;
  return (
    <div class="probs" role="alert">
      {list.map((p) => (
        <div key={p.message + (p.port ?? "")} class={p.severity === "warning" ? "w" : ""}>
          {p.message}
        </div>
      ))}
    </div>
  );
}

function NodePanel({ graph, v, view, lookup, problems, apply, close }: { graph: Graph; v: VNode; view: View; lookup: TypeLookup; problems: GraphProblem[]; apply: Props["apply"]; close: () => void }) {
  const node = v.node!;
  const [newInput, setNewInput] = useState("");
  const [idError, setIdError] = useState(false);
  const flow = FLOW_PORTS[node.type]?.kind;
  const info = lookup(node.type);
  const mine = problems.filter((p) => p.node === node.id);
  const values = node.values ?? {};
  const inputs = v.ins.filter((p) => !p.exec && !p.add);
  const sources = (port: VPort) => view.wires.filter((w) => w.to.id === v.id && w.toPort === port).map((w) => `${w.from.id}.${w.fromPort.name}`);
  const freeInputs = v.ins.some((p) => p.add && !p.exec);
  const routes = Array.isArray(values.routes) ? (values.routes as Json[]) : [];
  const setRoutes = (next: Json[]) => apply(setValue(graph, node.id, "routes", next.length ? next : undefined));
  const route = (r: Json): { port: string; when?: Json } => (r && typeof r === "object" && !Array.isArray(r) ? (r as { port: string; when?: Json }) : { port: "" });

  return (
    <>
      <h2>
        <span class={`gn k-${v.kind}`} style={{ position: "static", border: 0, boxShadow: "none", background: "none" }}>
          <i class="gn-k" style={{ display: "block" }} />
        </span>
        {(flow ? undefined : info?.title) ?? typeTitle(node.type)}
        <button class="btn ghost" onClick={close} aria-label="Close panel">
          ✕
        </button>
      </h2>
      <div class="mono faint">{node.type}{v.known ? "" : " · unknown type"}</div>
      {info?.contained && v.kind === "event" && <p class="fx-line">Other people can start this, so its runs can't use your account tools, and pages it publishes stay private.</p>}
      {info?.effect && v.kind !== "flow" && (
        <p class={`fx-line${info.effect === "changes" ? " changes" : ""}`}>
          {info.effect === "changes" ? <EffectMark t={info} words={effectSays(info)} /> : effectSays(info)}
        </p>
      )}
      <Problems list={mine} />
      <div class="two">
        <label>
          Name
          <input type="text" value={node.label ?? ""} placeholder={(flow ? undefined : info?.title) ?? typeTitle(node.type)} onChange={(e) => apply(patchNode(graph, node.id, { label: text(e) || undefined }))} />
        </label>
        <label>
          Id
          <input
            type="text"
            class="mono"
            value={node.id}
            aria-invalid={idError}
            onChange={(e) => {
              const next = renameNode(graph, node.id, text(e).trim());
              setIdError(!next);
              if (next) apply(next, { node: text(e).trim() });
              else (e.currentTarget as HTMLInputElement).value = node.id;
            }}
          />
        </label>
      </div>
      {idError && <span class="hint">An id is a small letter, then up to 31 small letters, digits or _, and no other node may have it.</span>}

      {flow === "router" && (
        <>
          <span class="section-label">Routes, tried in order</span>
          {routes.map((r, i) => (
            <div class="field" key={i}>
              <div class="two">
                <input type="text" class="mono" aria-label={`Route ${i + 1} port`} value={route(r).port} placeholder="port" onChange={(e) => setRoutes(routes.map((x, k) => (k === i ? { ...route(x), port: text(e).trim() } : x)))} />
                <input
                  type="text"
                  class="mono"
                  aria-label={`Route ${i + 1} when`}
                  value={route(r).when === undefined ? "" : JSON.stringify(route(r).when)}
                  placeholder='when: {"equals": 1}'
                  onChange={(e) => {
                    const when = parseValue(text(e));
                    const next: { port: string; when?: Json } = { port: route(r).port };
                    if (when !== undefined) next.when = when;
                    setRoutes(routes.map((x, k) => (k === i ? next : x)));
                  }}
                />
              </div>
              <button class="x" aria-label={`Remove route ${i + 1}`} onClick={() => setRoutes(routes.filter((_, k) => k !== i))}>
                ✕
              </button>
            </div>
          ))}
          <button class="btn" onClick={() => setRoutes([...routes, { port: `route_${routes.length + 1}` }])}>
            Add route
          </button>
          <span class="hint">No route matches: the <b>else</b> port.</span>
        </>
      )}
      {flow === "join" && (
        <label>
          Goes on when
          <select value={values.mode === "any" ? "any" : "all"} onChange={(e) => apply(setValue(graph, node.id, "mode", text(e) === "any" ? "any" : undefined))}>
            <option value="all">every path has arrived</option>
            <option value="any">the first path arrives</option>
          </select>
        </label>
      )}
      {flow === "for_each" && (
        <label>
          Items at once
          <input type="number" min="1" value={typeof values.concurrency === "number" ? values.concurrency : 1} onChange={(e) => apply(setValue(graph, node.id, "concurrency", Number(text(e)) === 1 ? undefined : Number(text(e))))} />
        </label>
      )}
      {!flow && v.kind !== "event" && (
        <div class="two">
          <label>
            Timeout
            <input type="text" value={node.timeout ?? ""} placeholder={info?.timeout ?? "60s"} onChange={(e) => apply(patchNode(graph, node.id, { timeout: text(e).trim() || undefined }))} />
          </label>
          <label>
            Tries
            <input
              type="number"
              min="1"
              value={node.retry?.maxAttempts ?? 1}
              onChange={(e) => {
                const n = Math.max(1, Math.floor(Number(text(e)) || 1));
                apply(patchNode(graph, node.id, { retry: n > 1 ? { ...(node.retry ?? {}), maxAttempts: n } : undefined }));
              }}
            />
          </label>
        </div>
      )}

      {(inputs.length > 0 || freeInputs) && <span class="section-label">Inputs</span>}
      {inputs.map((p) => {
        const from = sources(p);
        return (
          <label key={p.name}>
            <span class={`fname ${typeClass(p.type)}`}>
              <i />
              {p.name}
              {p.required && <span style={{ color: "var(--bad-text)" }}>*</span>}
              {p.type && <em>{p.type}</em>}
            </span>
            {from.length ? (
              <span class="wired">← {from.join(", ")}</span>
            ) : (
              <input type="text" class="mono" value={showValue(values[p.name], p.type)} placeholder={p.required ? "needs a value or a wire" : "no value"} onChange={(e) => apply(setValue(graph, node.id, p.name, parseValue(text(e), p.type)))} />
            )}
          </label>
        );
      })}
      {freeInputs && (
        <form
          class="field"
          onSubmit={(e) => {
            e.preventDefault();
            const name = newInput.trim();
            if (!name || inputs.some((p) => p.name === name)) return;
            apply(setValue(graph, node.id, name, ""));
            setNewInput("");
          }}
        >
          <input type="text" class="mono" aria-label="New input name" placeholder="new input" value={newInput} onInput={(e) => setNewInput(text(e))} />
          <button class="btn" type="submit" disabled={!newInput.trim()}>
            Add
          </button>
        </form>
      )}
      <span class="hint">Text may use {"{{ input }}"} to put another input's value in.</span>
      <button class="btn danger" style={{ marginTop: "auto", alignSelf: "flex-start" }} onClick={() => apply(removeNode(graph, node.id), {})}>
        Delete node <kbd>⌫</kbd>
      </button>
    </>
  );
}

function WirePanel({ graph, view, index, problems, apply, close }: { graph: Graph; view: View; index: number; problems: GraphProblem[]; apply: Props["apply"]; close: () => void }) {
  const v = view.wires.find((w) => w.index === index)!;
  const w = graph.wires[index]!;
  const mine = problems.filter((p) => p.wire === v.name);
  const rename = (end: "from" | "to", port: string) => port && apply(patchWire(graph, index, { [end]: { ...w[end], port } }));
  return (
    <>
      <h2>
        {v.exec ? "Execution wire" : "Value wire"}
        <button class="btn ghost" onClick={close} aria-label="Close panel">
          ✕
        </button>
      </h2>
      <div class="mono faint">
        {w.from.node}.{w.from.port} → {w.to.node}.{w.to.port}
      </div>
      <Problems list={mine} />
      <div class="two">
        <label>
          From port
          <input type="text" class="mono" value={w.from.port} onChange={(e) => rename("from", text(e).trim())} />
        </label>
        <label>
          To port
          <input type="text" class="mono" value={w.to.port} onChange={(e) => rename("to", text(e).trim())} />
        </label>
      </div>
      {v.exec ? (
        <>
          <label class="row">
            <input type="checkbox" checked={w.side === true} onChange={(e) => apply(patchWire(graph, index, { side: (e.currentTarget as HTMLInputElement).checked }))} />
            Runs on the side
          </label>
          <span class="hint">A side step that fails doesn't fail the run, and nothing waits for it.</span>
        </>
      ) : (
        <label>
          Value when {w.from.node} didn't run
          <input type="text" class="mono" value={showValue(w.default)} placeholder="none" onChange={(e) => apply(patchWire(graph, index, { default: parseValue(text(e)) }))} />
        </label>
      )}
      <button class="btn danger" style={{ marginTop: "auto", alignSelf: "flex-start" }} onClick={() => apply(removeWire(graph, index), {})}>
        Delete wire <kbd>⌫</kbd>
      </button>
    </>
  );
}

function StatePanel({ graph, apply, close }: { graph: Graph; apply: Props["apply"]; close: () => void }) {
  const fields = graph.state ?? [];
  const set = (next: GraphStateField[]) => {
    const g: Graph = { ...graph, state: next };
    if (!next.length) delete g.state;
    apply(g);
  };
  const patch = (i: number, p: Partial<GraphStateField>) => set(fields.map((f, k) => (k === i ? { ...f, ...p } : f)));
  return (
    <>
      <h2>
        State
        <button class="btn ghost" onClick={close} aria-label="Close panel">
          ✕
        </button>
      </h2>
      <span class="hint">Values the run keeps. Wire into <b>set name</b> to write one, and from <b>name</b> to read it.</span>
      {fields.map((f, i) => (
        <div key={i} class="field">
          <div class="two">
            <input type="text" class="mono" aria-label="Field name" value={f.name} onChange={(e) => text(e).trim() && patch(i, { name: text(e).trim() })} />
            <input type="text" class="mono" aria-label="Field type" value={f.type} placeholder="type" onChange={(e) => patch(i, { type: text(e).trim() })} />
          </div>
          <button class="x" aria-label={`Remove ${f.name}`} onClick={() => set(fields.filter((_, k) => k !== i))}>
            ✕
          </button>
          <label class="row" style={{ gridColumn: "1 / -1" }}>
            <input type="checkbox" checked={f.scope === "GRAPH_STATE_SCOPE_EVERY_RUN"} onChange={(e) => patch(i, { scope: (e.currentTarget as HTMLInputElement).checked ? "GRAPH_STATE_SCOPE_EVERY_RUN" : undefined })} />
            Kept across runs
          </label>
        </div>
      ))}
      <button class="btn" style={{ alignSelf: "flex-start" }} onClick={() => set([...fields, { name: `field_${fields.length + 1}`, type: "string" }])}>
        Add field
      </button>
    </>
  );
}

export { STATE };
