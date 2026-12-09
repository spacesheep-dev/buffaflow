// Workflows (every-view screens 4, 5, 6): the list as cards, one workflow in the editor, and the screen that starts a run of it.
import { FLOW_NODE_TYPES, type Graph, type GraphNode, type GraphProblem, type Json, type NodeTypeInfo, type PortSpec, type RunIndexRow, type RunStatus, type WorkflowSummary } from "@buffaflow/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiError, errorText, type Client, type WorkflowDetail } from "./api.ts";
import { GraphCanvas, NODE_TYPE_DRAG, seenPaths } from "./graph-view.ts";
import { EffectMark } from "./graph/effect.tsx";
import { typeTitle } from "./graph/model.ts";
import { Page, Pending, SkelRows, Stale, useLoad, useNow, type Loaded } from "./library.tsx";
import { fmtWhen } from "./model.ts";
import { trapTab, useFocusTrap } from "./focus.ts";
import { ScreenTitle } from "./hosted.tsx";
import { Modal } from "./modal.tsx";

export interface PageProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
  go: (hash: string, replace?: boolean) => void;
  say: (text: string, bad?: boolean) => void;
}

const nameOf = (w: { id: string; name?: string }) => w.name || w.id;
/** The longest name a workflow may have: the dev library refuses a longer one (400), so the field stops there. */
const NAME_MAX = 200;

// ---------- the list ----------

/** A run's status as the design's pills say it. */
const PILL: Record<RunStatus, [string, string]> = {
  done: ["pill-done", "Done"],
  failed: ["pill-bad", "Failed"],
  waiting: ["pill-wait", "Waiting on you"],
  running: ["pill-run", "Running"],
  cancelled: ["pill-cancel", "Cancelled"],
};

/** "v3" and 3 both read v3; after "Version", just 3. */
const verName = (v: unknown, bare = false) => { const t = String(v ?? "").replace(/^v/i, ""); return bare ? t : `v${t}`; };
/** A workflow saved without a version has none to show: leave the version part out rather than print "v" or "Version ". */
const hasVer = (v: unknown) => verName(v, true).trim() !== "";
/** Parts of a meta line, the empty ones left out, joined by " · ", the first word capitalised. */
const metaLine = (parts: Array<string | false | null | undefined>) => {
  const t = parts.filter(Boolean).join(" · ");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const stepName = (n: GraphNode) => n.label || typeTitle(n.type);

/**
 * The card's line for its trigger, read as a sentence: "Starts every morning", "Starts Monday 08:00", and for an
 * event "Starts on PR merged".
 */
export const startsLine = (n: GraphNode): string => {
  const s = stepName(n);
  if (/^(every|each|daily|hourly|weekly|nightly|monthly)\b/i.test(s)) return `Starts ${s[0]!.toLowerCase()}${s.slice(1)}`;
  if (/^((mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\b|\d)/i.test(s)) return `Starts ${s}`;
  return `Starts on ${s}`;
};

/**
 * A graph's steps in the order a run meets them: from its event (or whatever nothing leads to), along its wires,
 * then any left over. The list's strip, and the trigger's name.
 */
export function stepOrder(graph: Graph, types: NodeTypeInfo[]): { trigger?: GraphNode; steps: GraphNode[] } {
  const kind = new Map(types.map((t) => [t.name, t.kind]));
  const nodes = graph.nodes.filter((n) => n.id !== "state");
  const into = new Set(graph.wires.map((w) => w.to?.node));
  const next = new Map<string, string[]>();
  for (const w of graph.wires) next.set(w.from?.node, [...(next.get(w.from?.node) ?? []), w.to?.node]);
  const trigger = nodes.find((n) => kind.get(n.type) === "event") ?? nodes.find((n) => !into.has(n.id));
  const seen = new Set<string>();
  const queue = trigger ? [trigger.id] : [];
  for (let i = 0; i < queue.length; i++) for (const t of next.get(queue[i]!) ?? []) if (!queue.includes(t)) queue.push(t);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const steps = [...queue, ...nodes.map((n) => n.id)].filter((id) => byId.has(id) && !seen.has(id) && seen.add(id)).map((id) => byId.get(id)!);
  return { ...(trigger ? { trigger } : {}), steps };
}

/** A workflow's id from the name typed for it: "Release notes!" -> "release-notes", as the library's ids allow. */
export function idFromName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

/**
 * What a new workflow starts as: one trigger, the host's `automation.manual` when it has one (started by hand), else
 * its first event type; no trigger when the host lists none. Nothing is saved until the editor's first save.
 */
export function starterGraph(types: NodeTypeInfo[]): Graph {
  const trigger = types.find((t) => t.name === "automation.manual") ?? types.find((t) => t.kind === "event");
  return { version: "", nodes: trigger ? [{ id: "start", type: trigger.name }] : [], wires: [] };
}

/** Name a new workflow; Create opens the editor on it (#/workflows/<id>?new&name=<name>), still unsaved. */
function NewWorkflowDialog({ taken, onClose, onCreate }: { taken: Set<string>; onClose: () => void; onCreate: (id: string, name: string) => void }) {
  const [name, setName] = useState("");
  const [tried, setTried] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box, first);
  const id = idFromName(name);
  const bad = !id ? "Give it a name with a letter or a number in it." : taken.has(id) ? `There's a workflow called “${id}” already.` : "";
  const submit = () => {
    setTried(true);
    if (!bad) onCreate(id, name.trim());
  };
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    trapTab(e, box.current);
    if (e.key === "Escape") onClose();
    else if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  };
  return (
    <Modal labelledBy="new-wf-title" onClose={onClose} onKeyDown={onKey}>
      <div class="dialog ink fr-dialog" ref={box}>
        <h2 id="new-wf-title">New workflow</h2>
        <p>It opens on one trigger. Nothing is saved until you save it.</p>
        <label>
          Name
          <input ref={first} value={name} maxLength={NAME_MAX} placeholder="Release notes" aria-describedby="new-wf-id" aria-invalid={tried && !!bad} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
        <p id="new-wf-id" class={tried && bad ? "bad" : "k-meta"}>
          {tried && bad ? bad : id ? <>Saved as <code>{id}</code></> : "Lower case letters, numbers and dashes make its id."}
        </p>
        <div class="row">
          <span class="hint">
            <kbd>⏎</kbd> create · <kbd>Esc</kbd> close
          </span>
          <button class="k-btn line" onClick={onClose}>
            Cancel
          </button>
          <button class="k-btn primary" onClick={submit}>
            Create
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function WorkflowsPage(p: PageProps & { types?: Loaded<NodeTypeInfo[]>; hosted?: boolean }) {
  const { client } = p;
  const now = useNow(30_000);
  const list = useLoad(client, "workflows", () => client.listWorkflows());
  // each workflow's graph, for its trigger and its strip of steps: the first 24, once a minute
  const ids = (list.data ?? []).slice(0, 24).map((w) => w.id).join("|");
  const graphs = useLoad(client, `workflow-graphs:${ids}`, async () => {
    const all = await Promise.all(ids.split("|").filter(Boolean).map((id) => client.getWorkflow(id).catch(() => undefined)));
    return Object.fromEntries(all.filter((w): w is WorkflowDetail => !!w).map((w) => [w.id, w.graph]));
  }, 60_000);
  const types = client.cached<NodeTypeInfo[]>("node-types")?.data ?? p.types?.data ?? [];
  // the archived ones: their own list (ListWorkflows with includeArchived), for the Archived filter and its count
  const [shelf, setShelf] = useState<"live" | "archived">("live");
  const every = useLoad(client, "workflows:all", () => client.listWorkflows(true), shelf === "archived" ? 15_000 : 60_000);
  const archived = useMemo(() => (every.data ?? []).filter((w) => w.archivedAt), [every.data]);
  const [moving, setMoving] = useState<string | undefined>();
  const archive = (w: WorkflowSummary, on: boolean) => {
    setMoving(w.id);
    client.archiveWorkflow(w.id, on).then(
      () => {
        p.say(on ? `Archived “${nameOf(w)}”` : `Restored “${nameOf(w)}”`);
        list.reload();
        every.reload();
      },
      (e: Error) => p.say(e.message, true),
    ).finally(() => setMoving(undefined));
  };
  const [q, setQ] = useState("");
  const [making, setMaking] = useState(false);
  // inside a host the list is where workflows are made (standalone they're JSON files in the workflows folder); not on
  // a phone, whose editor is only to look at
  const newButton = p.hosted && !p.phone && (
    <button class="k-btn" onClick={() => setMaking(true)}>
      New workflow
    </button>
  );
  const source = shelf === "archived" ? (every.data ? archived : undefined) : list.data;
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase();
    return [...(source ?? [])]
      .filter((w) => !words || `${w.name ?? ""} ${w.id}`.toLowerCase().includes(words))
      .sort((a, b) => (shelf === "archived" ? (b.archivedAt ?? 0) - (a.archivedAt ?? 0) : b.updatedAt - a.updatedAt));
  }, [source, q, shelf]);

  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Workflows" }]} loads={[list as Loaded<unknown>]} keys={[["⇥", "workflows"], ["⏎", "open"]]}>
      <div class="ap-head">
        <ScreenTitle section>Workflows</ScreenTitle>
        {/* the count follows the view: the live list's, or how many are archived */}
        {source && <p class="k-meta">{shelf === "archived" ? `${source.length} archived` : `${source.length} ${source.length === 1 ? "workflow" : "workflows"}`}</p>}
        {newButton}
      </div>
      {((list.data?.length ?? 0) > 3 || archived.length > 0 || shelf === "archived") && (
        <div class="ap-tools">
          {(archived.length > 0 || shelf === "archived") && (
            <ul class="k-chips" aria-label="Show">
              <li>
                <button type="button" class="k-chip" aria-pressed={shelf === "live"} onClick={() => setShelf("live")}>
                  Workflows<span class="ap-n">{list.data?.length ?? ""}</span>
                </button>
              </li>
              <li>
                <button type="button" class="k-chip" aria-pressed={shelf === "archived"} onClick={() => setShelf("archived")}>
                  Archived<span class="ap-n">{archived.length}</span>
                </button>
              </li>
            </ul>
          )}
          {(source?.length ?? 0) > 3 && <input class="ap-search" type="search" value={q} placeholder="Find a workflow" aria-label="Find a workflow" onInput={(e) => setQ((e.target as HTMLInputElement).value)} />}
        </div>
      )}
      <Stale load={shelf === "archived" ? every : list} />
      <Pending load={shelf === "archived" ? every : list} what="workflows" skeleton={<SkelRows cols={3} />} />
      {source &&
        (shown.length === 0 && shelf === "archived" && !q ? (
          <div class="k-empty">
            <h2>Nothing is archived</h2>
            <p>Archive a workflow to take it out of the list. Its runs stay, and Restore brings it back.</p>
            <button class="k-btn line" onClick={() => setShelf("live")}>
              Show workflows
            </button>
          </div>
        ) : shown.length === 0 ? (
          <div class="k-empty">
            <h2>{q ? "No workflows match" : "No workflows yet"}</h2>
            <p>
              {q
                ? `Nothing is called “${q}”.`
                : p.hosted
                  ? "A workflow is a graph of steps that runs by itself when its trigger fires. Make one and it shows here."
                  : "A workflow is a graph of steps that runs by itself when its trigger fires. Save one as JSON in the workflows folder (buffaflow dev --workflows <dir>) and it shows here."}
            </p>
            {!q && newButton}
            {q && (
              <button class="k-btn line" onClick={() => setQ("")}>
                Show all
              </button>
            )}
          </div>
        ) : (
          <ol class="ap-wfs" aria-label={shelf === "archived" ? "Archived workflows" : "Workflows"}>
            {shown.map((w) => (
              <WorkflowCard key={w.id} w={w} graph={graphs.data?.[w.id]} types={types} now={now} busy={moving === w.id} onArchive={(on) => archive(w, on)} />
            ))}
          </ol>
        ))}
      {making && (
        <NewWorkflowDialog
          taken={new Set((list.data ?? []).map((w) => w.id))}
          onClose={() => setMaking(false)}
          onCreate={(id, name) => {
            setMaking(false);
            p.go(`#/workflows/${encodeURIComponent(id)}?new&name=${encodeURIComponent(name)}`);
          }}
        />
      )}
    </Page>
  );
}

function WorkflowCard({ w, graph, types, now, busy, onArchive }: { w: WorkflowSummary; graph?: Graph; types: NodeTypeInfo[]; now: number; busy?: boolean; onArchive?: (archived: boolean) => void }) {
  const order = useMemo(() => (graph ? stepOrder(graph, types) : undefined), [graph, types]);
  const MAX = 7;
  const strip = order?.steps.slice(0, order.steps.length > MAX ? MAX - 1 : MAX) ?? [];
  const more = (order?.steps.length ?? 0) - strip.length;
  return (
    <li class="ink ap-wf">
      <div class="ap-wf-top">
        <h2>
          <a class="ap-link" href={`#/workflows/${encodeURIComponent(w.id)}`}>
            {nameOf(w)}
          </a>
        </h2>
        {/* the id only when it says something the name doesn't: a catalog that names each workflow by its id shows it once */}
        {w.name && w.name !== w.id && <span class="mono k-meta" title={w.id}>{w.id}</span>}
      </div>
      {order?.trigger && <p class="ap-trig">{startsLine(order.trigger)}</p>}
      {strip.length > 0 && (
        <ol class="ap-strip" aria-label="Steps">
          {strip.map((n) => (
            <li key={n.id}>{stepName(n)}</li>
          ))}
          {more > 0 && <li class="more">+{more} more</li>}
        </ol>
      )}
      <p class="k-meta">
        {w.nodes} {w.nodes === 1 ? "step" : "steps"}
        {graph && hasVer(graph.version) && <> · {verName(graph.version)}</>} · updated {fmtWhen(w.updatedAt, now)}
        {w.runsAs && <> · runs as {w.runsAs}</>}
      </p>
      <div class="ap-wf-foot">
        <p class="k-meta ap-last">
          {w.archivedAt ? (
            <>Archived {fmtWhen(w.archivedAt, now)}</>
          ) : w.lastRun ? (
            <>
              Last run {fmtWhen(w.lastRun.startedAt, now)} <span class={`pill ${PILL[w.lastRun.status][0]}`}>{PILL[w.lastRun.status][1]}</span>
            </>
          ) : (
            "Never run"
          )}
        </p>
        {onArchive && (
          <button type="button" class="k-btn line ap-wf-act" disabled={busy} aria-label={`${w.archivedAt ? "Restore" : "Archive"} ${nameOf(w)}`} onClick={() => onArchive(!w.archivedAt)}>
            {busy ? (w.archivedAt ? "Restoring…" : "Archiving…") : w.archivedAt ? "Restore" : "Archive"}
          </button>
        )}
      </div>
    </li>
  );
}

// ---------- one workflow: the editor ----------

/** One folder of the add-node list: a group's types. */
export type PaletteFolder = { group: string; types: NodeTypeInfo[] };
/** One section of the add-node list ("Core", "Integrations", "Flow"): a folder per group. "" is no section (the host
 * names none): its folders are the list's top level. */
export type PaletteSection = { section: string; folders: PaletteFolder[] };

/**
 * The add-node list as the host arranges it: sections (NodeTypeInfo.section), each a folder per group, both in the order
 * the host lists its types. Buffaflow sorts nothing: the host decides. A type with no group goes in its kind's
 * (Triggers, Actions, Flow), and one with no section in the top level.
 */
export function paletteTree(all: NodeTypeInfo[]): PaletteSection[] {
  const sections = new Map<string, Map<string, NodeTypeInfo[]>>();
  for (const t of all) {
    const section = t.section ?? "", group = t.group || (t.kind === "event" ? "Triggers" : t.kind === "flow" ? "Flow" : "Actions");
    const folders = sections.get(section) ?? sections.set(section, new Map()).get(section)!;
    folders.set(group, [...(folders.get(group) ?? []), t]);
  }
  return [...sections].map(([section, folders]) => ({ section, folders: [...folders].map(([group, types]) => ({ group, types })) }));
}

/** The tree with only the types a search finds (by title, name, group or section), empty folders and sections gone. */
export function paletteFind(tree: PaletteSection[], query: string): PaletteSection[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return tree;
  const hits = (t: NodeTypeInfo, f: PaletteFolder, s: PaletteSection) => {
    const text = `${t.title ?? ""} ${typeTitle(t.name)} ${t.name} ${f.group} ${s.section}`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  return tree
    .map((s) => ({ ...s, folders: s.folders.map((f) => ({ ...f, types: f.types.filter((t) => hits(t, f, s)) })).filter((f) => f.types.length) }))
    .filter((s) => s.folders.length);
}

/** A section with this many folders or fewer opens them all; one with more (an app each) starts them closed. */
const OPEN_FOLDERS = 6;

export function WorkflowPage(p: PageProps & { id: string; start: boolean; fresh?: boolean; freshName?: string; types: Loaded<NodeTypeInfo[]> }) {
  const { client, id } = p;
  const now = useNow(30_000);
  const wf = useLoad(client, `workflow:${id}`, () => client.getWorkflow(id), 30_000);
  const [restoring, setRestoring] = useState(false);
  const runs = useLoad(client, `workflow-runs:${id}`, () => client.listRunsOf(id), 15_000);
  // the newest run's outputs: the {{ list offers the keys they had where a port's type names no fields
  const last = runs.data?.reduce<RunIndexRow | undefined>((a, r) => (!a || r.startedAt > a.startedAt ? r : a), undefined)?.run;
  const lastRun = useLoad(client, last ? `run:${last}` : "run:none", (signal) => (last ? client.getRun(last, signal) : Promise.resolve(undefined)), 300_000);
  const seen = useMemo(() => lastRun.data && seenPaths(lastRun.data.events), [lastRun.data]);
  const types = p.types.data ?? [];
  // a new workflow (#/workflows/<id>?new) isn't on the server until its first save: it starts from one trigger
  const fresh = !!p.fresh && wf.error instanceof ApiError && wf.error.status === 404;
  const [saved, setSaved] = useState<{ at: number; graph?: Graph } | undefined>();
  const missing = !fresh && !saved && wf.error instanceof ApiError && wf.error.status === 404;
  // its own name, else the list's, else (a new one) the name typed for it in New workflow
  const name = nameOf({ id, name: wf.data?.name || client.cached<WorkflowSummary[]>("workflows")?.data.find((w) => w.id === id)?.name || (p.fresh ? p.freshName : undefined) });

  // The canvas keeps its own history: it gets the graph once, and again only when the server's changes and ours
  // hasn't (a refresh must never throw away an edit).
  const [graph, setGraph] = useState<Graph | undefined>(wf.data?.graph);
  const [unsaved, setUnsaved] = useState(false);
  useEffect(() => {
    if (fresh && !graph && p.types.data) {
      setGraph(starterGraph(p.types.data));
      setUnsaved(true);
    }
  }, [fresh, p.types.data]);
  const [edited, setEdited] = useState<Graph | undefined>();
  const dirty = !!edited && edited !== (saved?.graph ?? graph);
  useEffect(() => {
    if (wf.data && !dirty && wf.data.graph !== graph && (!saved || wf.data.updatedAt > saved.at)) setGraph(wf.data.graph);
  }, [wf.data]);
  const now_ = edited ?? graph;
  // The canvas asks the engine (CheckGraph) as the graph changes, and says what it answered.
  const [problems, setProblems] = useState<GraphProblem[]>([]);
  const check = useCallback((g: Graph) => client.checkGraph(g), [client]);
  const [said, setSaid] = useState("");
  const [whole, setWhole] = useState<number | undefined>();
  // On a phone the graph's box ends above the fold as the page opens, so its zoom bar is in view without a scroll:
  // the room is the screen less where the box starts (the page not scrolled) and the page's 16 px under it.
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<number | undefined>();
  useLayoutEffect(() => {
    if (!p.phone) return setRoom(undefined);
    const measure = () => {
      const el = box.current;
      if (!el) return;
      const scrolled = (el.closest(".pbody") as HTMLElement | null)?.scrollTop ?? 0;
      setRoom(Math.round(window.innerHeight - (el.getBoundingClientRect().top + scrolled) - 16));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  });

  const save = async (g: Graph) => {
    // a new one's first save gives it its name; after that, no name keeps it
    const back = await client.saveWorkflow(id, g, p.fresh ? p.freshName : undefined);
    setSaved({ at: Date.now(), graph: g });
    wf.reload();
    if (p.fresh) {
      // made: from here on it's the workflow's own page, and the list has it
      setUnsaved(false);
      p.go(`#/workflows/${encodeURIComponent(id)}`, true);
    }
    setSaid(back.length ? `Saved, with ${back.length} ${back.length === 1 ? "problem" : "problems"} to fix` : "Saved");
    return back;
  };

  const onKey = (e: KeyboardEvent) => {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if ((t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) || p.start) return;
    if (e.key === "s" && !e.metaKey && !e.ctrlKey && now_ && !unsaved) p.go(`#/workflows/${encodeURIComponent(id)}/start`);
    else if (e.key === "Escape" && (t?.tagName !== "DIV" || !t.closest?.(".gc"))) p.go("#/workflows");
    else return;
    e.preventDefault();
  };

  if (p.start && !missing)
    return (
      <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Workflows", href: "#/workflows" }, { label: name, href: `#/workflows/${encodeURIComponent(id)}` }, { label: "Start a run" }]} loads={[wf as Loaded<unknown>, p.types as Loaded<unknown>]} keys={[["⏎", "start"], ["Esc", "back"]]}>
        {!wf.data ? (
          <Pending load={wf} what="workflow" skeleton={<SkelRows n={3} cols={1} />} />
        ) : (
          <StartScreen
            client={client}
            wf={saved?.graph && saved.at > wf.data.updatedAt ? { ...wf.data, graph: saved.graph } : wf.data}
            name={name}
            types={types}
            runs={runs.data}
            now={now}
            onClose={() => p.go(`#/workflows/${encodeURIComponent(id)}`)}
            onStarted={(run, existing) => {
              p.say(existing ? "That start key already started a run: opening it" : "Started a run");
              p.go(`#/runs/${encodeURIComponent(run)}`);
            }}
          />
        )}
      </Page>
    );

  const wires = now_?.wires.length ?? 0;
  const steps = now_?.nodes.length ?? 0;
  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Workflows", href: "#/workflows" }, { label: name }]} loads={[wf as Loaded<unknown>, p.types as Loaded<unknown>]} keys={unsaved ? [["⌘S", "save"], ["Esc", "back"]] : [["S", "start a run"], ["⌘S", "save"], ["Esc", "back"]]} onKey={onKey}>
      {missing ? (
        <div class="k-empty">
          <h2>No workflow “{id}”</h2>
          <p>It may have been renamed or removed from the workflows folder.</p>
          <a class="k-btn line" href="#/workflows">
            All workflows
          </a>
        </div>
      ) : !now_ ? (
        <Pending load={wf} what="workflow" skeleton={<GraphSkeleton />} />
      ) : (
        <>
          <div class="ap-head ed-head">
            <ScreenTitle>{name}</ScreenTitle>
            <p class="k-meta">
              {unsaved ? "New · not saved yet" : metaLine([hasVer(now_.version) && `Version ${verName(now_.version, true)}`, dirty ? "unsaved changes" : `saved ${fmtWhen(saved?.at ?? wf.data?.updatedAt ?? 0, now)}`])} · {steps} {steps === 1 ? "step" : "steps"}, {wires} {wires === 1 ? "wire" : "wires"}
              {wf.data?.runsAs && <> · Runs as {wf.data.runsAs}</>}
            </p>
            <div class="btn-row">
              {/* a workflow that isn't saved yet has no runs, and can't start one */}
              {!unsaved && (
                <>
                  <a class="k-btn line" href={`#/runs?workflow=${encodeURIComponent(id)}`}>
                    Runs{runs.data?.length ? <span class="ap-n">{runs.data.length}</span> : null}
                  </a>
                  <a class="k-btn" href={`#/workflows/${encodeURIComponent(id)}/start`}>
                    Start a run
                  </a>
                </>
              )}
              <p class="said" role="status">
                {said}
              </p>
            </div>
          </div>
          {wf.data?.archivedAt && (
            <div class="banner ed-archived" role="note">
              <span>
                <b>Archived {fmtWhen(wf.data.archivedAt, now)}.</b> It's left out of the workflow list; its runs stay.
              </span>
              <button
                type="button"
                class="k-btn line"
                disabled={restoring}
                onClick={() => {
                  setRestoring(true);
                  client.archiveWorkflow(id, false).then(
                    () => (p.say(`Restored “${name}”`), wf.reload()),
                    (e: Error) => p.say(e.message, true),
                  ).finally(() => setRestoring(false));
                }}
              >
                {restoring ? "Restoring…" : "Restore"}
              </button>
            </div>
          )}
          <Stale load={wf} />
          <div class={`ed${p.phone ? " ed-phone" : ""}`}>
            <div class="ed-left">
              {/* a plain line: the toolbar's problems button is the one that counts them and jumps to the first */}
              <p class="ed-check">
                Checked {steps} {steps === 1 ? "step" : "steps"} and {wires} {wires === 1 ? "wire" : "wires"}:{" "}
                {problems.length ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"}` : "no problems"}
              </p>
              {p.phone ? (
                <p class="ed-hint">Editing needs a wider screen: here the graph is to look at.</p>
              ) : (
                <Palette types={types} />
              )}
            </div>
            {/* a graph shown whole on a phone is a short strip: the box is as tall as it, not a tall box around it */}
            <div ref={box} class={whole ? "ed-canvas ed-whole" : "ed-canvas"} style={{ ...(whole ? { "--whole": `${whole}px` } : {}), ...(room ? { "--room": `${room}px` } : {}) }}>
              <GraphCanvas graph={graph!} types={types} mode="edit" phone={p.phone} onWhole={setWhole} onChange={setEdited} onSave={save} unsaved={unsaved} seen={seen} check={check} onProblems={setProblems} />
            </div>
          </div>
          {!p.phone && <p class="ed-hint ed-foot">Click a step to open it · Drag from a port to wire it · Delete removes the picked step</p>}
        </>
      )}
    </Page>
  );
}

/** The node types, to drag onto the graph, in the host's sections and folders. Enter or a click says how; the canvas's
 * + Node adds one from the keyboard. A search opens every folder that holds a match. */
/** A type id that may break only after a dot (`automation.record.` / `changed`), never mid-word. */
const dotBreaks = (name: string) => name.split(/(?<=\.)/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

function Palette({ types }: { types: NodeTypeInfo[] }) {
  const [said, setSaid] = useState("");
  const [query, setQuery] = useState("");
  const tree = useMemo(() => {
    const seen = new Set<string>();
    return paletteTree([...types, ...FLOW_NODE_TYPES].filter((t) => !seen.has(t.name) && seen.add(t.name)));
  }, [types]);
  const shown = useMemo(() => paletteFind(tree, query), [tree, query]);
  const found = !!query.trim();
  const list = (ts: NodeTypeInfo[]) => (
    <ul class="ed-types">
      {ts.map((t) => (
        <li key={t.name}>
          <button
            type="button"
            class={t.title ? "ed-type titled" : "ed-type"}
            draggable
            title={`${t.name}: drag onto the graph`}
            onDragStart={(e) => {
              e.dataTransfer!.setData(NODE_TYPE_DRAG, t.name);
              e.dataTransfer!.setData("text/plain", t.name);
              e.dataTransfer!.effectAllowed = "copy";
            }}
            onClick={() => setSaid(`Drag ${t.title ?? t.name} onto the graph to add it, or use + Node on the graph (N)`)}
          >
            <EffectMark t={t} />
            {t.title ? (
              <>
                <span class="ed-tt">{t.title}</span>
                <span class="ed-tn">{t.name}</span>
              </>
            ) : (
              dotBreaks(t.name)
            )}
          </button>
        </li>
      ))}
    </ul>
  );
  // a folder: open while a search finds something in it, else as its section starts them
  const folder = (f: PaletteFolder, open: boolean) => (
    <li key={f.group}>
      <details class="ed-fold" open={found || open}>
        <summary>
          {f.group} <span class="ed-n">{f.types.length}</span>
        </summary>
        {list(f.types)}
      </details>
    </li>
  );
  return (
    <div class="ed-pal-wrap">
      <label class="ed-find">
        <span class="k-label">Find a node</span>
        <input type="search" value={query} placeholder="Search nodes" autocomplete="off" onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
      </label>
      <ol class="ed-pal" aria-label="Node types: drag one onto the graph">
        {shown.map((s) =>
          s.section ? (
            <li key={`s:${s.section}`}>
              <section class="ed-sec" aria-label={s.section}>
                <h3 class="ed-sec-h">{s.section}</h3>
                <ol class="ed-folds">
                  {s.folders.map((f) =>
                    // a folder named as its section (Flow in Flow) is the section's own list
                    f.group === s.section ? <li key={f.group}>{list(f.types)}</li> : folder(f, s.folders.length <= OPEN_FOLDERS),
                  )}
                </ol>
              </section>
            </li>
          ) : (
            s.folders.map((f) => (
              <li key={f.group}>
                <span class="k-label">{f.group}</span>
                {list(f.types)}
              </li>
            ))
          ),
        )}
      </ol>
      {found && !shown.length && <p class="ed-hint">No node type matches “{query.trim()}”.</p>}
      <p class="said" role="status">
        {said}
      </p>
    </div>
  );
}

function GraphSkeleton() {
  return (
    <div class="ed" aria-label="Loading">
      <div class="ed-left">
        <div class="skel" style={{ width: "140px", height: "18px" }} />
      </div>
      <div class="ed-canvas">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} class="skel" style={{ left: `${24 + i * 230}px`, top: `${24 + (i % 2) * 40}px`, width: "188px", height: "96px", position: "absolute" }} />
        ))}
      </div>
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

function StartScreen({ client, wf, name, types, runs, now, onClose, onStarted }: { client: Client; wf: WorkflowDetail; name: string; types: NodeTypeInfo[]; runs?: RunIndexRow[]; now: number; onClose: () => void; onStarted: (run: string, existing: boolean) => void }) {
  const { event, fields } = useMemo(() => startFields(wf, types), [wf, types]);
  const [vals, setVals] = useState<Record<string, string>>(() =>
    Object.fromEntries((fields ?? []).map((f) => [f.port.name, toText(event?.values?.[f.port.name], f.kind)])),
  );
  // node types that come after the screen opened swap its JSON box for fields: fill the new ones from the event
  useEffect(() => setVals((v) => ({ ...Object.fromEntries((fields ?? []).map((f) => [f.port.name, toText(event?.values?.[f.port.name], f.kind)])), ...v })), [fields]);
  const [raw, setRaw] = useState("{}");
  const [key, setKey] = useState(newKey);
  const [bad, setBad] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useLayoutEffect(() => first.current?.focus({ preventScroll: true }), [!!fields]);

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

  const submit = (e?: Event) => {
    e?.preventDefault();
    if (busy) return;
    let body: Json;
    try {
      body = input();
    } catch (err) {
      return setBad((err as Error).message);
    }
    setBad(undefined);
    setBusy(true);
    client.startRun({ workflow: wf.id, graph: wf.graph, input: body, ...(key.trim() ? { startKey: key.trim() } : {}) }).then(
      (r) => onStarted(r.run, r.existing),
      (err: Error) => {
        setBusy(false);
        setBad(errorText(err));
      },
    );
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    } else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "TEXTAREA" && (e.metaKey || e.ctrlKey)) submit(e);
  };

  let cliInput: Json = null;
  try {
    cliInput = input();
  } catch {
    cliInput = null;
  }
  const last = runs?.[0];
  const steps = wf.graph.nodes.length;
  return (
    <>
      <div class="ap-head">
        <ScreenTitle>Start {name}</ScreenTitle>
        <p class="k-meta">
          {metaLine([
            hasVer(wf.graph.version) && `Version ${verName(wf.graph.version, true)}`,
            event && `starts at ${event.label || typeTitle(event.type)}`,
            `${steps} ${steps === 1 ? "step" : "steps"}`,
            last && `last started ${fmtWhen(last.startedAt, now)}`,
          ])}
        </p>
      </div>
      <form class="ink st-form" onSubmit={submit} onKeyDown={onKey} aria-labelledby="start-inputs">
        <h2 id="start-inputs">Inputs</h2>
        {!event && <p class="st-pin">The host doesn't describe this graph's event node, so the input is JSON.</p>}
        {fields ? (
          fields.length === 0 ? (
            <p class="st-pin">This workflow takes no input.</p>
          ) : (
            fields.map((f, i) => (
              <label key={f.port.name} class="ed-field">
                <span class="k-label">
                  <span class="mono">{f.port.name}</span> · {f.port.type ?? "text"}
                  {f.port.required && " · Required"}
                </span>
                {f.kind === "bool" ? (
                  <select value={vals[f.port.name] || "false"} onChange={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLSelectElement).value }))}>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : f.kind === "json" ? (
                  <textarea ref={i === 0 ? first : undefined} value={vals[f.port.name]} placeholder="JSON" onInput={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLTextAreaElement).value }))} />
                ) : (
                  <input
                    ref={i === 0 ? first : undefined}
                    inputMode={f.kind === "number" ? "decimal" : undefined}
                    required={f.port.required}
                    value={vals[f.port.name]}
                    onInput={(e) => setVals((v) => ({ ...v, [f.port.name]: (e.target as HTMLInputElement).value }))}
                  />
                )}
              </label>
            ))
          )
        ) : (
          <label class="ed-field">
            <span class="k-label">Input · JSON</span>
            <textarea ref={first} value={raw} onInput={(e) => setRaw((e.target as HTMLTextAreaElement).value)} />
          </label>
        )}
        <h2>Start key</h2>
        <label class="ed-field">
          <span class="k-label">Optional · the same key twice opens the first run</span>
          <span class="st-key">
            <input class="mono" name="key" value={key} onInput={(e) => setKey((e.target as HTMLInputElement).value)} />
            <button class="k-btn quiet" type="button" onClick={() => setKey(newKey())}>
              New key
            </button>
          </span>
        </label>
        <p class="st-pin">The run keeps {hasVer(wf.graph.version) ? `version ${verName(wf.graph.version, true)}` : "this version"} of the graph and its node types, even if you edit the workflow while it runs.</p>
        {bad && (
          <p class="st-bad" role="alert">
            {bad}
          </p>
        )}
        <div class="btn-row">
          <button type="submit" class="k-btn" disabled={busy}>
            {busy ? "Starting…" : "Start run"}
          </button>
          <a class="k-btn line" href={`#/workflows/${encodeURIComponent(wf.id)}`}>
            Back to the editor
          </a>
        </div>
      </form>
      <p class="st-cli">
        From a terminal:{" "}
        <code>
          buffaflow run {wf.id}.json --workflow {wf.id}
          {cliInput && typeof cliInput === "object" && Object.keys(cliInput).length ? ` --input '${JSON.stringify(cliInput)}'` : ""}
          {key.trim() ? ` --start-key ${key.trim()}` : ""}
        </code>
      </p>
    </>
  );
}
