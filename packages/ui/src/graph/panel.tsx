// Edit mode's side panel: the selected node's settings and input values, or the selected wire's ends.
// Every field writes on change (leaving the field, or Enter), so one edit is one undo step.
import { FLOW_PORTS, type Graph, type GraphProblem, type GraphStateField, type Json } from "@buffaflow/core";
import { useEffect, useRef, useState } from "preact/hooks";
import { EffectMark, effectSays } from "./effect.tsx";
import { insertRef, matchRefs, openRef, parseValue, patchNode, patchWire, refChoices, removeNode, removeWire, renameNode, setValue, showValue, type RefChoice, type Seen } from "./edit.ts";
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
  /** The keys the last run's nodes gave, for the {{ list. */
  seen?: Seen;
  apply: (graph: Graph, sel?: Selected) => void;
  close: () => void;
}

const text = (e: Event) => (e.currentTarget as HTMLInputElement).value;

export function Inspector({ graph, view, sel, lookup, problems, seen, apply, close }: Props) {
  const wire = sel.wire === undefined ? undefined : view.wires.find((w) => w.index === sel.wire);
  const node = sel.node === undefined ? undefined : view.byId.get(sel.node);
  if (!wire && !node) return null;
  return (
    <div class="gc-side" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()} onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
      {wire ? <WirePanel key={wire.index} graph={graph} view={view} index={wire.index} problems={problems} apply={apply} close={close} /> : node!.kind === "state" ? <StatePanel graph={graph} apply={apply} close={close} /> : <NodePanel key={node!.id} graph={graph} v={node!} view={view} lookup={lookup} problems={problems} seen={seen} apply={apply} close={close} />}
    </div>
  );
}

/**
 * A typed-in value that suggests refs: after {{ it lists what this node may read (refChoices), narrowing as you type.
 * Arrows move, Enter or Tab puts the ref in with its }}, Escape closes the list. A pick writes at once, so the ref
 * input and its wire come with it; otherwise the field writes on Enter and when it loses focus. Not on change:
 * preact/compat (loaded for memo) makes onChange fire on every key, and a write mid-typing can drop the next key.
 */
function RefField({ id, value, placeholder, choices, commit }: { id: string; value: string; placeholder: string; choices: () => RefChoice[]; commit: (text: string) => void }) {
  const [open, setOpen] = useState<{ start: number; query: string } | undefined>();
  const [active, setActive] = useState(0);
  const el = useRef<HTMLInputElement>(null);
  // The text is the field's own while it's typed in (a controlled value would be put back between two quick keys):
  // the graph's value is written into it only when that changes.
  useEffect(() => {
    if (el.current && el.current.value !== value) el.current.value = value;
  }, [value]);
  const list = open ? matchRefs(choices(), open.query) : [];
  const shown = list.length > 0;
  const on = Math.min(active, list.length - 1);
  // the row the arrows reach stays in sight as the list scrolls
  useEffect(() => {
    if (shown) el.current?.parentElement?.querySelector(`[id="${id}-${on}"]`)?.scrollIntoView({ block: "nearest" });
  }, [shown, on]);
  const look = (i: HTMLInputElement) => setOpen(openRef(i.value, i.selectionStart ?? i.value.length));
  const write = (t: string) => t !== value && commit(t);
  const pick = (c: RefChoice) => {
    const i = el.current!;
    const r = insertRef(i.value, i.selectionStart ?? i.value.length, open!.start, c.ref);
    i.value = r.text;
    i.setSelectionRange(r.caret, r.caret);
    setOpen(undefined);
    write(r.text);
    requestAnimationFrame(() => {
      i.focus();
      i.setSelectionRange(r.caret, r.caret);
    });
  };
  return (
    <div class="gc-ref">
      <input
        ref={el}
        type="text"
        class="mono"
        defaultValue={value}
        placeholder={placeholder}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-activedescendant={shown ? `${id}-${on}` : undefined}
        onInput={(e) => {
          setActive(0);
          look(e.currentTarget as HTMLInputElement);
        }}
        onClick={(e) => look(e.currentTarget as HTMLInputElement)}
        onKeyUp={(e) => ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && look(e.currentTarget as HTMLInputElement)}
        onKeyDown={(e) => {
          if (!shown) {
            if (e.key === "Enter") write((e.currentTarget as HTMLInputElement).value);
            return;
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") setActive((on + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
          else if (e.key === "Enter" || e.key === "Tab") pick(list[on]!);
          else if (e.key === "Escape") setOpen(undefined);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onBlur={(e) => {
          setOpen(undefined);
          write((e.currentTarget as HTMLInputElement).value);
        }}
      />
      {shown && (
        <ul class="gc-refs" role="listbox" id={`${id}-list`} aria-label="Outputs this node can read">
          {list.map((c, i) => (
            <li
              key={c.ref}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === on}
              class={`${typeClass(c.type)}${i === on ? " on" : ""}`}
              title={c.seen ? `${c.from}: seen in the last run's output` : c.from}
              onPointerDown={(e) => {
                e.preventDefault();
                pick(c);
              }}
              onPointerEnter={() => setActive(i)}
            >
              <i />
              <span class="ref">{c.ref}</span>
              {c.type && <em>{c.type}</em>}
              {c.seen && <em class="seen">last run</em>}
            </li>
          ))}
        </ul>
      )}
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

function NodePanel({ graph, v, view, lookup, problems, seen, apply, close }: { graph: Graph; v: VNode; view: View; lookup: TypeLookup; problems: GraphProblem[]; seen?: Seen; apply: Props["apply"]; close: () => void }) {
  const node = v.node!;
  const [newInput, setNewInput] = useState("");
  const [idError, setIdError] = useState(false);
  const flow = FLOW_PORTS[node.type]?.kind;
  const info = lookup(node.type);
  const mine = problems.filter((p) => p.node === node.id);
  const values = node.values ?? {};
  // A ref input ({{ node.port }} in a text) is drawn on the node, but here it's the text that says it.
  const refNames = new Set((node.refInputs ?? []).map((r) => r.name));
  const inputs = v.ins.filter((p) => !p.exec && !p.add && !refNames.has(p.name));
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
              <RefField
                id={`ref-${node.id}-${p.name}`}
                value={showValue(values[p.name], p.type)}
                placeholder={p.required ? "needs a value or a wire" : "no value"}
                choices={() => refChoices(view, node.id, seen)}
                commit={(t) => apply(setValue(graph, node.id, p.name, parseValue(t, p.type)))}
              />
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
      <span class="hint">Type {"{{"} to put in another node's output, or {"{{ input }}"} for one of this node's inputs.</span>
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
