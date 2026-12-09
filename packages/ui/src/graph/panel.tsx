// Edit mode's side panel: the selected node's inputs, outputs and settings, or the selected wire's ends.
// Every field writes on change (leaving the field, or Enter), so one edit is one undo step.
import { FLOW_PORTS, type Graph, type GraphProblem, type GraphStateField, type Json, type PortChoice, type PortSpec } from "@buffaflow/core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { EffectMark, effectSays } from "./effect.tsx";
import { NodeMark } from "./marks.tsx";
import { ago, choicesFor, emptySays, insertRef, jsonSpot, knownValues, marked, matchChoices, matchRefs, refTail, openRef, pickOnly, parseValue, patchNode, patchWire, refChoices, removeNode, removeWire, renameNode, setValue, showValue, usesDefault, type RefChoice, type Seen } from "./edit.ts";
import { shortType, STATE, typeClass, typeTitle, type TypeLookup, type View, type VNode, type VPort } from "./model.ts";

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

/**
 * Whether focus has gone from `i` to something else: in i's own root (the app's shadow DOM), or, when nothing there has
 * it, anywhere on the page other than its body. Focus on nothing at all (the list it picked from went away) isn't moving on.
 */
export function focusMovedOn(i: HTMLElement): boolean {
  const here = (i.getRootNode() as Document | ShadowRoot).activeElement;
  if (here && here !== i.ownerDocument.body) return here !== i;
  const page = i.ownerDocument.activeElement;
  return !!page && page !== i.ownerDocument.body;
}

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
 * A typed-in value that suggests: after {{ it lists what this node may read (refChoices), narrowing as you type; on a
 * port whose type offers choices (a host's sessions, say) it lists those too, narrowed by the text, with when each was
 * last active. Arrows move, Enter or Tab picks, Escape closes; ArrowDown opens the choices. A ref goes in with its }}
 * and its ref input and wire; a choice puts its value in. A pick writes at once; otherwise the field writes on Enter
 * and when it loses focus. Not on change: preact/compat (loaded for memo) makes onChange fire on every key, and a
 * write mid-typing can drop the next key. It still takes any typed text, and a wire takes its place.
 *
 * An object or list value (`json`, a port that isn't text) is JSON: {{ lists the refs in a value at any depth, never in
 * a key, and a ref where a value goes is put in as a string; JSON not yet whole is written on Enter or blur, not by a pick.
 *
 * An object or list port (`multi`) edits in a box that grows with its lines, up to 8, then scrolls. Its JSON is laid
 * out on lines only when the box is left (and at rest), never while it's typed in; Shift+Enter starts a new line, and
 * the list opens under the caret's line.
 */
function RefField({ id, value, placeholder, choices, picks, only, json, multi, commit }: { id: string; value: string; placeholder: string; choices: () => RefChoice[]; picks?: PortChoice[]; only?: boolean; json?: boolean; multi?: boolean; commit: (text: string) => void }) {
  const [open, setOpen] = useState<{ start: number; query: string } | undefined>();
  const [listing, setListing] = useState(false);
  // a port with choices shows the picked one's label, never its value (a session's id); typing its label picks it too
  // (a thing's port, `only`, shows nothing for a value that's no longer on offer: it never shows an id)
  // a {{ ref }} is how a thing comes from a record's field (a wire takes a whole port), so a thing's port takes one too
  const isRef = (t: string) => /\{\{\s*[^{}\s]+\s*\}\}/.test(t);
  const label = (v: string) => (multi ? pretty(v) : (picks?.find((c) => c.value === v)?.label ?? (only && !isRef(v) ? "" : v)));
  const valueOf = (t: string) => picks?.find((c) => (!only && c.value === t) || c.label.toLowerCase() === t.trim().toLowerCase())?.value ?? t;
  const [text, setText] = useState(label(value));
  const [active, setActive] = useState(0);
  const el = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const Box = (multi ? "textarea" : "input") as "input";
  // The text is the field's own while it's typed in (a controlled value would be put back between two quick keys):
  // the graph's value is written into it only when that changes.
  useLayoutEffect(() => {
    // a box being typed in keeps its own layout of the same JSON (a pick writes it): it's laid out when it's left
    const i = el.current;
    if (multi && i && document.activeElement === i && sameJson(i.value, value)) return;
    if (i && i.value !== label(value)) i.value = label(value);
    setText(label(value));
    // (on the value and the labels on offer, not the list itself: a new list each render would put the text back as you type)
  }, [value, picks?.map((c) => `${c.value}\u0000${c.label}`).join("\u0001")]);
  const refs = open ? matchRefs(choices(), open.query) : [];
  const tail = (ref: string) => refTail(ref, open?.query ?? "");
  const offers = !open && listing && picks?.length ? matchChoices(picks, text) : [];
  const count = refs.length || offers.length;
  const shown = count > 0;
  const on = Math.min(active, count - 1);
  // the row the arrows reach stays in sight as the list scrolls
  useEffect(() => {
    if (shown) el.current?.parentElement?.querySelector(`[id="${id}-${on}"]`)?.scrollIntoView({ block: "nearest" });
  }, [shown, on]);
  const spot = (t: string, at: number) => (json ? jsonSpot(t, at) : undefined);
  const look = (i: HTMLInputElement | HTMLTextAreaElement) => {
    const o = openRef(i.value, i.selectionStart ?? i.value.length);
    setOpen(o && spot(i.value, o.start)?.at === "key" ? undefined : o);
  };
  const whole = (t: string) => {
    if (!spot(t, t.length)) return true;
    try {
      JSON.parse(t);
      return true;
    } catch {
      return false;
    }
  };
  const write = (t: string) => {
    // a thing's port takes a pick (or nothing); other text puts back what it held
    if (only && t.trim() && !isRef(t) && !picks?.some((c) => c.label.toLowerCase() === t.trim().toLowerCase())) {
      if (el.current) el.current.value = label(value);
      setText(label(value));
      return;
    }
    const v = only && !t.trim() ? "" : valueOf(t);
    if (v !== value && !(multi && sameJson(v, value))) commit(v);
  };
  const close = () => (setOpen(undefined), setListing(false));
  const put = (t: string, caret: number) => {
    const i = el.current!;
    i.value = t;
    i.setSelectionRange(caret, caret);
    setText(t);
    close();
    if (whole(t)) write(t);
    // back to the box for more typing, unless focus has moved on by then (a click or Tab to the next field): taking it
    // back would put that field's first keys in this box
    requestAnimationFrame(() => {
      if (focusMovedOn(i)) return;
      i.focus();
      i.setSelectionRange(caret, caret);
    });
  };
  const pickRef = (c: RefChoice) => {
    const i = el.current!;
    const r = insertRef(i.value, i.selectionStart ?? i.value.length, open!.start, c.ref, spot(i.value, open!.start));
    put(r.text, r.caret);
  };
  const pickChoice = (c: PortChoice) => put(c.label, c.label.length);
  const pickAt = (n: number) => (refs.length ? pickRef(refs[n]!) : pickChoice(offers[n]!));
  const known = picks?.find((c) => c.value === value);
  const now = Date.now();
  const row = (n: number) => ({
    id: `${id}-${n}`,
    role: "option" as const,
    "aria-selected": n === on,
    onPointerDown: (e: PointerEvent) => {
      e.preventDefault();
      pickAt(n);
    },
    onPointerEnter: () => setActive(n),
  });
  return (
    <div class={`gc-ref${picks?.length ? " picks" : ""}${multi ? " multi" : ""}`}>
      <Box
        ref={el}
        {...(multi ? { rows: Math.min(MULTI_LINES, text.split("\n").length), wrap: "off", spellcheck: false } : { type: "text", role: "combobox", "aria-expanded": shown })}
        class={picks?.length && !isRef(text) ? undefined : "mono"}
        placeholder={only && value && !known && !isRef(value) ? "picked before: pick to change" : only && !usesDefault(placeholder) ? `pick one${placeholder.startsWith("needs") ? "" : " (optional)"}, or wire one` : placeholder}
        aria-autocomplete="list"
        // a combobox may name its list while closed; a plain box only while the list is there
        aria-controls={multi && !shown ? undefined : `${id}-list`}
        aria-activedescendant={shown ? `${id}-${on}` : undefined}
        onInput={(e) => {
          const i = e.currentTarget as HTMLInputElement;
          setActive(0);
          setText(i.value);
          if (picks?.length) setListing(true);
          look(i);
        }}
        onClick={(e) => {
          if (picks?.length) setListing(true);
          look(e.currentTarget as HTMLInputElement);
        }}
        onKeyUp={(e) => ["ArrowLeft", "ArrowRight", "Home", "End", ...(multi && !shown ? ["ArrowUp", "ArrowDown"] : [])].includes(e.key) && look(e.currentTarget as HTMLInputElement)}
        onKeyDown={(e) => {
          if (!shown) {
            if (e.key === "Enter" && multi && e.shiftKey) return; // a new line
            if (e.key === "Enter") {
              if (multi) e.preventDefault();
              write((e.currentTarget as HTMLInputElement).value);
            }
            else if (e.key === "ArrowDown" && picks?.length) {
              setActive(0);
              setListing(true);
              e.preventDefault();
            }
            return;
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") setActive((on + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
          else if (e.key === "Enter" || e.key === "Tab") pickAt(on);
          else if (e.key === "Escape") close();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onBlur={(e) => {
          const i = e.currentTarget as HTMLInputElement;
          close();
          write(i.value);
          // laid out on lines once it's left, whether or not that changed the value
          if (multi && whole(i.value) && pretty(i.value) !== i.value) {
            i.value = pretty(i.value);
            setText(i.value);
          }
        }}
      />
      {known?.detail && !shown && <span class="gc-pick-is">{known.detail}</span>}
      {shown && (
        <ul class="gc-refs" style={multi ? { top: `${underCaret(el.current)}px` } : undefined} role="listbox" id={`${id}-list`} aria-label={refs.length ? "Outputs this node can read" : "Choices"}>
          {refs.map((c, n) => (
            <li key={c.ref} {...row(n)} class={`${typeClass(c.type)}${n === on ? " on" : ""}`} title={c.seen ? `${c.from}: seen in the last run's output` : c.from}>
              <i />
              <span class="ref" key={open!.query}>
                {hl(tail(c.ref), tail(open!.query))}
              </span>
              <em class="type">{c.type ?? ""}</em>
            </li>
          ))}
          {offers.map((c, n) => (
            <li key={c.value} {...row(n)} class={`pick${n === on ? " on" : ""}${c.value === value ? " is" : ""}`} title={c.value}>
              <span class="lbl">
                {/* a fresh <b> per query: Chrome kept the old layout of a nowrap label whose text Preact split, and drew no <mark> */}
                <b key={text}>{hl(c.label, text.trim() === label(value) ? "" : text.trim())}</b>
                {c.detail && <small>{c.detail}</small>}
              </span>
              {c.at !== undefined && <em>{ago(c.at, now)}</em>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const MULTI_LINES = 8;

/** An object or list port: its value is JSON with room for lines. A port with choices keeps its picker, and a thing's port (a record) is never a JSON box. */
const isMulti = (type: string | undefined) => ["object", "list", "array", "map"].includes((type ?? "").split("<")[0]!.trim().toLowerCase());

/** A text that is a non-empty object or list, laid out on lines; any other text as it is. */
function pretty(t: string): string {
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === "object" && Object.keys(v).length ? JSON.stringify(v, null, 2) : t;
  } catch {
    return t;
  }
}

/** Whether two texts are the same JSON however they're laid out (or, not JSON, the same text). */
function sameJson(a: string, b: string): boolean {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return a === b;
  }
}

/** Where a list under a multi-line box goes: just under the caret's line, as the box is scrolled, kept inside the box. */
function underCaret(i: HTMLTextAreaElement | null): number | undefined {
  if (!i) return undefined;
  const cs = getComputedStyle(i);
  const px = (v: string) => parseFloat(v) || 0;
  const lh = px(cs.lineHeight) || px(cs.fontSize) * 1.45;
  const line = i.value.slice(0, i.selectionStart ?? i.value.length).split("\n").length;
  const top = px(cs.borderTopWidth) + px(cs.paddingTop) + line * lh - i.scrollTop;
  return i.offsetTop + Math.max(lh, Math.min(top, i.offsetHeight)) + 4;
}

/** The text with the part that matches the query in bold. */
function hl(text: string, query: string) {
  const [a, m, b] = marked(text, query);
  // no empty text nodes: Chrome drops the <mark> after one inside a nowrap, ellipsis box
  return m ? (
    <>
      {a || null}
      <mark>{m}</mark>
      {b || null}
    </>
  ) : (
    text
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

/** What a port is, under it, and a message's fields, each `name type` and what it is; a message field opens in turn. */
function About({ p }: { p: { description?: string | undefined; fields?: PortSpec[] | undefined } }) {
  return (
    <>
      {p.description && <span class="gc-desc">{p.description}</span>}
      {p.fields && (
        <details class="gc-fields">
          <summary>{p.fields.length === 1 ? "1 field" : `${p.fields.length} fields`}</summary>
          {p.fields.map((f) => (
            <div key={f.name} class="gc-io">
              <i />
              <b>{f.name}</b>
              <span class="gc-ty">{shortType(f.type) ?? "any"}</span>
              <About p={f} />
            </div>
          ))}
        </details>
      )}
    </>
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
  // what a picker's `for` reads: an input wired from a Space node holds that node's space
  const known = knownValues(graph, node.id, lookup);
  // A ref input ({{ node.port }} in a text) is drawn on the node, but here it's the text that says it.
  const refNames = new Set((node.refInputs ?? []).map((r) => r.name));
  const inputs = v.ins.filter((p) => !p.exec && !p.add && !refNames.has(p.name));
  const sources = (port: VPort) => view.wires.filter((w) => w.to.id === v.id && w.toPort === port).map((w) => `${w.from.title} · ${w.fromPort.name}`);
  const targets = (port: VPort) => view.wires.filter((w) => w.from.id === v.id && w.fromPort === port).map((w) => w.to.title);
  const after = [...new Set(view.wires.filter((w) => w.exec && w.to.id === v.id).map((w) => w.from.title))];
  const outputs = v.outs.filter((p) => !p.exec && !p.add);
  const freeInputs = v.ins.some((p) => p.add && !p.exec);
  const routes = Array.isArray(values.routes) ? (values.routes as Json[]) : [];
  const setRoutes = (next: Json[]) => apply(setValue(graph, node.id, "routes", next.length ? next : undefined));
  const route = (r: Json): { port: string; when?: Json } => (r && typeof r === "object" && !Array.isArray(r) ? (r as { port: string; when?: Json }) : { port: "" });

  return (
    <>
      <h2>
        <NodeMark n={v} />
        {v.title}
        <button class="btn ghost" onClick={close} aria-label="Close panel">
          ✕
        </button>
      </h2>
      <div class="gc-sub">
        {node.type}
        {v.known ? "" : " · unknown type"}
        {after.length ? ` · runs after ${after.join(", ")}` : ""}
      </div>
      {info?.contained && v.kind === "event" && <p class="fx-line">Other people can start this, so its runs can't use your account tools, and pages it publishes stay private.</p>}
      {info?.effect && v.kind !== "flow" && (
        <p class={`fx-line${info.effect === "changes" ? " changes" : ""}`}>
          {info.effect === "changes" ? <EffectMark t={info} words={effectSays(info)} /> : effectSays(info)}
        </p>
      )}
      <Problems list={mine} />
      {(inputs.length > 0 || v.settings.length > 0 || freeInputs) && <h3 class="gc-ph">Inputs</h3>}
      {v.settings.map((p) => (
        // the node's own setting: a value to pick or type, never a wire, so it has no port mark
        <label key={p.name} class="gc-io gc-set">
          <span />
          <b>
            {p.name}
            {p.required && <span class="req">*</span>}
          </b>
          <span class="gc-ty">{shortType(p.type) ?? "any"}</span>
          <About p={p} />
          <RefField
            id={`ref-${node.id}-${p.name}`}
            value={showValue(values[p.name], p.type)}
            placeholder={emptySays(p, "needs a value")}
            choices={() => refChoices(view, node.id, seen, (n) => knownValues(graph, n, lookup))}
            picks={choicesFor(p.choices, known)}
            only={pickOnly(p.type, p.choices)}
            json={p.type !== "string" && p.type !== "text"}
            multi={isMulti(p.type) && !p.choices?.length}
            commit={(t) => apply(setValue(graph, node.id, p.name, parseValue(t, p.type)))}
          />
        </label>
      ))}
      {inputs.map((p) => {
        const from = sources(p);
        return (
          <label key={p.name} class="gc-io">
            <i class={from.length ? "w" : undefined} />
            <b>
              {p.name}
              {p.required && <span class="req">*</span>}
            </b>
            <span class="gc-ty">{shortType(p.type) ?? "any"}</span>
            <About p={p} />
            {from.length ? (
              <span class="gc-src">← {from.join(", ")}</span>
            ) : (
              <RefField
                id={`ref-${node.id}-${p.name}`}
                value={showValue(values[p.name], p.type)}
                placeholder={emptySays(p, "needs a value or a wire")}
                choices={() => refChoices(view, node.id, seen, (n) => knownValues(graph, n, lookup))}
                picks={choicesFor(p.choices, known)}
                only={pickOnly(p.type, p.choices)}
                json={p.type !== "string" && p.type !== "text"}
                multi={isMulti(p.type) && !p.choices?.length}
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
            if (!name || inputs.some((p) => p.name === name) || v.settings.some((p) => p.name === name)) return;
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
      {(inputs.length > 0 || v.settings.length > 0) && <span class="hint">Type {"{{"} to put in another node's output, or {"{{ input }}"} for one of this node's inputs.</span>}
      {outputs.length > 0 && <h3 class="gc-ph">Outputs</h3>}
      {outputs.map((p) => {
        const to = targets(p);
        return (
          <div key={p.name} class="gc-io">
            <i class={to.length ? "w" : undefined} />
            <b>{p.name}</b>
            <span class="gc-ty">{shortType(p.type) ?? "any"}</span>
            <About p={p} />
            {to.length > 0 && <span class="gc-src">→ {to.join(", ")}</span>}
          </div>
        );
      })}
      <h3 class="gc-ph">Settings</h3>
      <label>
        Name
        <input type="text" value={node.label ?? ""} placeholder={(flow ? undefined : info?.title) ?? typeTitle(node.type)} onChange={(e) => apply(patchNode(graph, node.id, { label: text(e) || undefined }))} />
      </label>
      <div class="two">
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
        {!flow && v.kind !== "event" && (
          <>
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
          </>
        )}
      </div>
      {idError && <span class="hint">An id is a small letter, then up to 31 small letters, digits or _, and no other node may have it.</span>}

      {flow === "router" && (
        <>
          <span class="gc-f">Routes, tried in order</span>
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
