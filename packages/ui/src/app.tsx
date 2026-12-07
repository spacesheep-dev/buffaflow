// The runs inspector: the runs list (rail), a run's timeline and its step panel, the actions, and the four states.
import type { JournalEntry, Json, NodeTypeInfo, RunIndexRow, RunView, StepView } from "@graph-engine/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { trapTab, useFocusTrap } from "./focus.ts";
import { ApiError, OfflineError, type Client, type RunDetail } from "./api.ts";
import {
  buildRows,
  buildSegments,
  chipCounts,
  defaultRow,
  filterRuns,
  fmtClock,
  fmtClockS,
  fmtDur,
  isAsking,
  nodeLabel,
  prettySummary,
  railTime,
  shortRun,
  sortRuns,
  STATUS_LABEL,
  stateClass,
  statusWord,
  stepTitle,
  type Chip,
  type ListFilter,
} from "./model.ts";
import { GraphCanvas, nodeStates } from "./graph-view.ts";
import { Panel } from "./panel.tsx";
import { Legend, Timeline, type Selection } from "./timeline.tsx";

export interface AppProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
  run?: string; // open this run first, and follow it when it changes
  /** Show only this workflow's runs at first. */
  workflow?: string;
  /** The host's node types, for the graph tab; loaded on first use when not given. */
  types?: NodeTypeInfo[];
  /** Inside <graph-engine-app>: its nav has the logo. */
  inShell?: boolean;
  onRoute?: (run: string | undefined) => void;
}

export type RunTab = "timeline" | "graph";

interface Loadable<T> {
  data?: T;
  at?: number; // when `data` was fetched
  loading: boolean;
  error?: ApiError | Error;
}

type Mode = "list" | "run";
type Dialog = { kind: "cancel" } | { kind: "reset"; step: StepView } | { kind: "event"; step?: StepView };

const ZOOMS = [1, 2, 4, 8, 16];

function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function App({ client, theme, phone, run: initialRun, workflow: initialWorkflow, types: givenTypes, inShell, onRoute }: AppProps) {
  const now = useNow();
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const [offline, setOffline] = useState<OfflineError | undefined>();
  const [filter, setFilter] = useState<ListFilter>({ chip: initialWorkflow ? "all" : "look", workflow: initialWorkflow ?? "", query: "" });
  const [tab, setTab] = useState<RunTab>("timeline");
  const [loadedTypes, setLoadedTypes] = useState<NodeTypeInfo[] | undefined>(() => client.cached<NodeTypeInfo[]>("node-types")?.data);
  const types = givenTypes ?? loadedTypes;
  useEffect(() => {
    if (tab === "graph" && !givenTypes) client.nodeTypes().then(setLoadedTypes, () => {});
  }, [tab === "graph", !!givenTypes]);
  const [mode, setMode] = useState<Mode>(initialRun ? "run" : "list");
  // In the shell the URL is the one place the open run lives: runId is read from it and opening a run changes it.
  // Kept in two places (state and URL) synced both ways, a late write from one could pull the other back, and the
  // screen then swung between two runs, fetching each thousands of times. The standalone element keeps its own.
  const urlDriven = !!inShell && !!onRoute;
  const [ownRun, setOwnRun] = useState<string | undefined>(initialRun);
  const runId = urlDriven ? initialRun : ownRun;
  const asked = useRef<string | undefined>(initialRun); // the run this screen itself last opened
  const setRunId = (id: string | undefined) => {
    asked.current = id;
    if (urlDriven) onRoute!(id);
    else setOwnRun(id);
  };
  const [sel, setSel] = useState<Selection>({ row: -1, member: 0 });
  const [zoom, setZoom] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const [dialog, setDialog] = useState<Dialog | undefined>();
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | undefined>();
  const [live, setLive] = useState(false);

  /** Every request goes through here: an answer clears offline, no answer sets it. */
  const guard = useCallback(<T,>(p: Promise<T>): Promise<T> => {
    return p.then(
      (v) => {
        setOffline(undefined);
        return v;
      },
      (e: unknown) => {
        if (e instanceof OfflineError) setOffline(e);
        throw e;
      },
    );
  }, []);

  // ---------- the runs list ----------

  const [list, setList] = useState<Loadable<RunIndexRow[]>>(() => {
    const c = client.cached<RunIndexRow[]>("runs");
    return { data: c?.data, at: c?.at, loading: true };
  });
  const loadList = useCallback(() => {
    setList((l) => ({ ...l, loading: true }));
    guard(client.listRuns()).then(
      (data) => setList({ data, at: Date.now(), loading: false }),
      (error: Error) => setList((l) => ({ ...l, loading: false, error })),
    );
  }, [client]);
  useEffect(loadList, [loadList]);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && loadList(), 15_000);
    return () => clearInterval(t);
  }, [loadList]);

  const all = useMemo(() => sortRuns(list.data ?? []), [list.data]);
  const shown = useMemo(() => filterRuns(all, filter), [all, filter]);
  const counts = useMemo(() => chipCounts(all, filter), [all, filter]);
  const workflows = useMemo(() => [...new Set(all.map((r) => r.workflow))].sort(), [all]);

  // open the first run on a wide screen, once the list is in
  useEffect(() => {
    if (!runId && !phone && shown[0]) setRunId(shown[0].run);
  }, [shown, phone]);

  // follow the URL: back and forward, or a link to another run (not a run this screen opened itself)
  useEffect(() => {
    if (!initialRun || initialRun === asked.current) return;
    asked.current = initialRun;
    if (!urlDriven) setOwnRun(initialRun);
    setMode("run");
  }, [initialRun]);

  // ---------- the open run ----------

  const [detail, setDetail] = useState<Loadable<RunDetail>>({ loading: false });
  const openRun = useRef<string | undefined>(undefined); // answers for any other run are late: drop them
  const loadRun = useCallback(
    (id: string) => {
      openRun.current = id;
      const c = client.cached<RunDetail>(`run:${id}`);
      setDetail({ data: c?.data, at: c?.at, loading: true });
      guard(client.getRun(id)).then(
        (data) => openRun.current === id && setDetail({ data, at: Date.now(), loading: false }),
        (error: Error) => openRun.current === id && setDetail((d) => ({ ...d, loading: false, error })),
      );
    },
    [client],
  );
  useEffect(() => {
    if (!runId) {
      openRun.current = undefined;
      return void setDetail({ loading: false });
    }
    setSel({ row: -1, member: 0 });
    setZoom(1);
    loadRun(runId);
    if (!urlDriven) onRoute?.(runId);
  }, [runId]);

  // live: follow the journal, refetch the view (debounced) as entries come
  const view = detail.data?.view;

  // A screen reader hears the open run's status change (Running → Done), not only sees a dot change colour.
  const [said, setSaid] = useState("");
  const heard = useRef<{ run?: string; status?: string }>({});
  useEffect(() => {
    const run = view?.index.run;
    const status = view?.index.status;
    if (!run || !status) return;
    const was = heard.current;
    if (was.run === run && was.status && was.status !== status) setSaid(`${view.index.workflow || shortRun(run)} is now ${statusWord(status).toLowerCase()}`);
    heard.current = { run, status };
  }, [view?.index.run, view?.index.status]);
  // a run cut short at MAX_EVENTS follows from its end, so the watch doesn't stream the rest in
  const lastSeq = detail.data?.truncated ? detail.data.view.lastSeq : detail.data?.events.at(-1)?.seq;
  const ended = view && ["done", "failed", "cancelled"].includes(view.index.status);
  useEffect(() => {
    if (!runId || lastSeq === undefined || offline) {
      setLive(false);
      return;
    }
    let refetch: ReturnType<typeof setTimeout> | undefined;
    const stop = client.watch(
      runId,
      lastSeq,
      (e: JournalEntry) => {
        setDetail((d) => {
          if (!d.data || d.data.view.index.run !== runId || d.data.events.some((x) => x.seq === e.seq)) return d;
          return { ...d, at: Date.now(), data: { ...d.data, events: [...d.data.events, e] } };
        });
        clearTimeout(refetch);
        refetch = setTimeout(() => {
          client.getView(runId).then((v: RunView) => {
            setDetail((d) => (d.data && d.data.view.index.run === runId ? { ...d, at: Date.now(), data: { ...d.data, view: v } } : d));
            setList((l) => (l.data ? { ...l, data: l.data.map((r) => (r.run === v.index.run ? v.index : r)) } : l));
          }, () => {});
        }, 250);
      },
      setLive,
    );
    return () => {
      stop();
      clearTimeout(refetch);
    };
    // reconnect only when the run changes or we come back online, not on every entry
  }, [runId, lastSeq === undefined, !!offline]);

  // keep the cache's copy of the open run current, for the next visit
  useEffect(() => {
    if (detail.data && !detail.loading) client.cache.set(`run:${detail.data.view.index.run}`, detail.data, detail.data.events.length < 3000);
  }, [detail.data?.events.length, detail.data?.view.lastSeq]);

  // offline: try again when the browser says it's back, and every 10 s
  useEffect(() => {
    if (!offline) return;
    const retry = () => {
      loadList();
      if (runId) loadRun(runId);
    };
    const t = setInterval(retry, 10_000);
    globalThis.addEventListener?.("online", retry);
    return () => {
      clearInterval(t);
      globalThis.removeEventListener?.("online", retry);
    };
  }, [!!offline, runId]);

  const segs = useMemo(() => (detail.data ? buildSegments(detail.data.events, now) : new Map()), [detail.data, now]);
  const rows = useMemo(() => (view ? buildRows(view, segs) : []), [view, segs]);
  useEffect(() => {
    if (sel.row < 0 && rows.length) setSel({ row: defaultRow(rows), member: 0 });
  }, [rows, sel.row]);
  const row = rows[Math.min(Math.max(sel.row, 0), rows.length - 1)];
  const step = row?.steps[Math.min(sel.member, row.steps.length - 1)];

  // ---------- actions ----------

  const say = (text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast((t) => (t?.text === text ? undefined : t)), 3500);
  };
  const act = (what: string, p: Promise<unknown>) =>
    guard(p).then(
      () => say(what),
      (e: Error) => say(e instanceof ApiError ? `${e.where} → ${e.status} ${e.code}: ${e.message}` : e.message, true),
    );

  const canRetry = !!step && (step.status === "failed" || step.status === "timed_out" || isAsking(step));
  const canReset = !!step && step.status !== "not_run" && !!view;
  const canCancel = !!view && !ended;
  const canEvent = !!view && !ended;

  const retry = () => canRetry && view && step && act(`Retrying ${stepTitle(view, step)}`, client.retry(view.index.run, step.step));
  const openReset = () => canReset && step && setDialog({ kind: "reset", step });
  const openEvent = () => canEvent && setDialog({ kind: "event", step: step?.status === "waiting" ? step : view?.steps.find((s) => s.status === "waiting") });
  const openCancel = () => canCancel && setDialog({ kind: "cancel" });

  // ---------- keys ----------

  const moveRun = (d: number) => {
    if (!shown.length) return;
    const i = shown.findIndex((r) => r.run === runId);
    const next = shown[Math.min(Math.max((i < 0 ? -1 : i) + d, 0), shown.length - 1)]!;
    setRunId(next.run);
  };
  const moveRow = (d: number) => rows.length && setSel((s) => ({ row: Math.min(Math.max(s.row + d, 0), rows.length - 1), member: 0 }));
  const back = () => {
    if (expanded) return setExpanded(false);
    if (mode === "run") {
      setMode("list");
      if (phone) {
        setRunId(undefined);
        onRoute?.(undefined);
      }
      return;
    }
    if (filter.query) setFilter((f) => ({ ...f, query: "" }));
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || dialog) return;
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
    const k = e.key;
    let handled = true;
    if (k === "/") searchRef.current?.focus();
    else if (k === "Escape") back();
    else if (k === "j") moveRun(1);
    else if (k === "k") moveRun(-1);
    else if (k === "ArrowDown") mode === "list" ? moveRun(1) : moveRow(1);
    else if (k === "ArrowUp") mode === "list" ? moveRun(-1) : moveRow(-1);
    else if (k === "Enter") {
      if (mode === "list") runId && setMode("run");
      else setExpanded((x) => !x);
    } else if (mode === "run" && k === "ArrowRight") setZoom((z) => ZOOMS[Math.min(ZOOMS.indexOf(z) + 1, ZOOMS.length - 1)]!);
    else if (mode === "run" && k === "ArrowLeft") setZoom((z) => ZOOMS[Math.max(ZOOMS.indexOf(z) - 1, 0)]!);
    else if (k === "g" && runId) setTab((t) => (t === "graph" ? "timeline" : "graph"));
    else if (k === "r") retry();
    else if (k === "R") openReset();
    else if (k === "e") openEvent();
    else if (k === "c") openCancel();
    else handled = false;
    if (handled) e.preventDefault();
  };

  const onSearchKey = (e: KeyboardEvent) => {
    const k = e.key;
    if (k === "Escape") {
      setFilter((f) => ({ ...f, query: "" }));
      (e.target as HTMLInputElement).blur();
      rootRef.current?.focus();
    } else if (k === "ArrowDown") moveRun(1);
    else if (k === "ArrowUp") moveRun(-1);
    else if (k === "Enter") {
      if (!shown.some((r) => r.run === runId) && shown[0]) setRunId(shown[0].run);
      (e.target as HTMLInputElement).blur();
      rootRef.current?.focus();
      setMode("run");
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  // ---------- render ----------

  const refreshing = list.loading || detail.loading;
  const showRail = !phone || mode === "list" || !runId;
  const showMain = !phone || (mode === "run" && !!runId);
  const lastAt = Math.min(list.at ?? Infinity, detail.at ?? Infinity);

  return (
    <div class={`ge${phone ? " phone" : ""}`} data-theme={theme} tabIndex={-1} ref={rootRef} onKeyDown={onKey}>
      <header class="top">
        {!inShell && <div class="logo">S</div>}
        <nav class="crumbs" aria-label="Where you are">
          <span class="ws">aurelio</span>
          <span class="sep">/</span>
          <span>{inShell ? "Runs" : "Workflow runs"}</span>
        </nav>
        <label class="search">
          ⌕
          <input
            ref={searchRef}
            aria-label="Find a run"
            value={filter.query}
            placeholder="Find a run, workflow or run id"
            onInput={(e) => setFilter((f) => ({ ...f, query: (e.target as HTMLInputElement).value }))}
            onKeyDown={onSearchKey}
            onFocus={() => setMode("list")}
          />
          <kbd>/</kbd>
        </label>
        {!inShell && <div class="avatar">JB</div>}
        {refreshing && <div class="progress" aria-label="Refreshing" />}
      </header>

      {offline ? (
        <div class="banner" role="status">
          <span class="dot" style={{ background: "var(--warn)" }} />
          <span>
            <b>{globalThis.navigator?.onLine === false ? "You're offline." : "Can't reach the engine."}</b>{" "}
            {Number.isFinite(lastAt) ? `Showing what was loaded at ${fmtClockS(lastAt)}. ` : "Nothing loaded yet. "}Trying again every 10 s.
          </span>
          <button
            class="btn"
            onClick={() => {
              loadList();
              if (runId) loadRun(runId);
            }}
          >
            Retry now
          </button>
        </div>
      ) : (
        <div />
      )}

      <main class="app">
        {!showMain && <h1 class="sr">Runs</h1>}
        <div class="sr" role="status" aria-live="polite">
          {said}
        </div>
        {showRail && (
          <Rail
            list={list}
            shown={shown}
            counts={counts}
            workflows={workflows}
            filter={filter}
            setFilter={setFilter}
            runId={runId}
            now={now}
            offline={!!offline}
            onOpen={(id) => {
              setRunId(id);
              setMode("run");
            }}
            onRetry={loadList}
          />
        )}
        {showMain && (
          <section class="main" aria-label="The open run" style={{ "--drawer-h": expanded ? "62%" : "300px" }}>
            <RunScreen
              client={client}
              detail={detail}
              runId={runId}
              listEmpty={!!list.data && shown.length === 0}
              rows={rows}
              segs={segs}
              sel={sel}
              setSel={(s) => {
                setSel(s);
                setMode("run");
              }}
              zoom={zoom}
              now={now}
              phone={phone}
              offline={!!offline}
              actions={{ canRetry, canReset, canCancel, canEvent, retry, openReset, openEvent, openCancel }}
              tab={tab}
              setTab={setTab}
              types={types}
              onBack={back}
              onRetry={() => runId && loadRun(runId)}
            />
          </section>
        )}
      </main>

      <Foot mode={mode} live={live && !ended} ended={!!ended} offline={!!offline} refreshing={refreshing} at={detail.at ?? list.at} now={now} />

      {dialog && view && (
        <DialogView
          dialog={dialog}
          view={view}
          onClose={() => {
            setDialog(undefined);
            rootRef.current?.focus();
          }}
          onCancel={(reason) => act("Cancelled the run", client.cancel(view.index.run, reason))}
          onReset={(s) => act(`Reset to ${nodeLabel(view.graph.nodes, s.node)}`, client.reset(view.index.run, s.node))}
          onEvent={(name, payload) => act(`Sent “${name}”`, client.signal(view.index.run, { id: `ui_${Date.now().toString(36)}`, name, ...(payload !== undefined ? { payload: payload as Json } : {}) }))}
        />
      )}
      <div role="status" aria-live="polite">
        {toast && <div class={`toast${toast.bad ? " bad" : ""}`}>{toast.text}</div>}
      </div>
    </div>
  );
}

// ---------- the rail ----------

interface RailProps {
  list: Loadable<RunIndexRow[]>;
  shown: RunIndexRow[];
  counts: Record<Chip, number>;
  workflows: string[];
  filter: ListFilter;
  setFilter: (f: (f: ListFilter) => ListFilter) => void;
  runId?: string;
  now: number;
  offline: boolean;
  onOpen: (id: string) => void;
  onRetry: () => void;
}

function Rail({ list, shown, counts, workflows, filter, setFilter, runId, now, offline, onOpen, onRetry }: RailProps) {
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    listRef.current?.querySelector(".r.sel")?.scrollIntoView({ block: "nearest" });
  }, [runId]);
  const statuses: Array<Exclude<Chip, "look" | "all">> = ["failed", "waiting", "running", "done", "cancelled"];

  let body: preact.JSX.Element;
  if (!list.data && list.error && !offline) {
    body = <ErrorState title="Couldn't load the runs" error={list.error} onRetry={onRetry} />;
  } else if (!list.data && offline) {
    body = (
      <div class="state">
        <h3>Offline</h3>
        <p>No runs saved on this device yet. They'll show as soon as the engine answers.</p>
      </div>
    );
  } else if (!list.data) {
    body = (
      <>
        {Array.from({ length: 9 }, (_, i) => (
          <div class="r skel-row" key={i}>
            <span class="dot s-idle" />
            <span class="n">
              <div class="skel" style={{ width: `${45 + ((i * 37) % 40)}%` }} />
            </span>
            <span class="w">
              <div class="skel" style={{ width: "28px" }} />
            </span>
          </div>
        ))}
      </>
    );
  } else if (!shown.length) {
    const filtered = filter.query || filter.workflow || (filter.chip !== "all" && counts.all > 0);
    body = (
      <div class="state">
        <h3>{filtered ? "No runs match" : "No runs yet"}</h3>
        <p>
          {filtered
            ? filter.chip === "look" && !filter.query && !filter.workflow
              ? "Nothing needs a look: no failed or waiting runs."
              : "Nothing matches these filters."
            : "Runs show here as soon as a workflow starts one."}
        </p>
        {filtered && (
          <button class="btn" onClick={() => setFilter(() => ({ chip: "all", workflow: "", query: "" }))}>
            Show all runs
          </button>
        )}
      </div>
    );
  } else {
    body = (
      <>
        {shown.map((r) => (
          <button key={r.run} class={`r ${stateClass(r.status)}${r.run === runId ? " sel" : ""}`} aria-current={r.run === runId ? "true" : undefined} onClick={() => onOpen(r.run)} title={r.summary ? prettySummary(r.summary) : r.run}>
            <span class="dot" />
            <span class="sr">{STATUS_LABEL[r.status]}: </span>
            <span class="n">{r.workflow || r.run}</span>
            <span class="w">{railTime(r, now)}</span>
            <span class="sum">{r.summary ? prettySummary(r.summary) : `${STATUS_LABEL[r.status]} · ${r.steps} steps`}</span>
          </button>
        ))}
      </>
    );
  }

  return (
    <aside class="rail">
      <div class="chips">
        <button class={`chip${filter.chip === "look" ? " on" : ""}`} aria-pressed={filter.chip === "look"} onClick={() => setFilter((f) => ({ ...f, chip: "look" }))}>
          Needs a look {list.data && <b>{counts.look}</b>}
        </button>
        <button class={`chip${filter.chip === "all" ? " on" : ""}`} aria-pressed={filter.chip === "all"} onClick={() => setFilter((f) => ({ ...f, chip: "all" }))}>
          All {list.data && <b>{counts.all}</b>}
        </button>
        <select
          class={`chip${statuses.includes(filter.chip as never) ? " on" : ""}`}
          value={statuses.includes(filter.chip as never) ? filter.chip : ""}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value as Chip;
            setFilter((f) => ({ ...f, chip: v || "all" }));
          }}
          aria-label="Status"
        >
          <option value="">Status</option>
          {statuses.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]} · {counts[s]}
            </option>
          ))}
        </select>
        <select
          class={`chip${filter.workflow ? " on" : ""}`}
          value={filter.workflow}
          onChange={(e) => setFilter((f) => ({ ...f, workflow: (e.target as HTMLSelectElement).value }))}
          aria-label="Workflow"
        >
          <option value="">Workflow</option>
          {workflows.map((w) => (
            <option key={w} value={w}>
              {w || "(none)"}
            </option>
          ))}
        </select>
      </div>
      {list.data && list.error && !offline && (
        <div style={{ padding: "0 12px 10px" }}>
          <InlineError error={list.error} onRetry={onRetry} />
        </div>
      )}
      <div class="list" ref={listRef}>
        {body}
      </div>
    </aside>
  );
}

// ---------- the run ----------

interface RunScreenProps {
  client: Client;
  detail: Loadable<RunDetail>;
  runId?: string;
  listEmpty: boolean;
  rows: ReturnType<typeof buildRows>;
  segs: Map<string, ReturnType<typeof buildSegments> extends Map<string, infer V> ? V : never>;
  sel: Selection;
  setSel: (s: Selection) => void;
  zoom: number;
  now: number;
  phone: boolean;
  offline: boolean;
  actions: {
    canRetry: boolean;
    canReset: boolean;
    canCancel: boolean;
    canEvent: boolean;
    retry: () => void;
    openReset: () => void;
    openEvent: () => void;
    openCancel: () => void;
  };
  onBack: () => void;
  onRetry: () => void;
  tab: RunTab;
  setTab: (t: RunTab) => void;
  types?: NodeTypeInfo[];
}

function RunScreen(p: RunScreenProps) {
  const { detail, runId } = p;
  const d = detail.data && detail.data.view.index.run === runId ? detail.data : undefined;

  if (!runId) {
    return (
      <div class="state center" style={{ gridRow: "1 / -1" }}>
        <h3>{p.listEmpty ? "Nothing to show" : "Pick a run"}</h3>
        <p>{p.listEmpty ? "When a workflow runs, its steps show here on a timeline." : "Choose a run on the left, or press ↑ ↓ and Return."}</p>
      </div>
    );
  }
  if (!d) {
    const back = p.phone && (
      <button class="btn ghost" style={{ margin: "10px 0 0 8px" }} onClick={p.onBack}>
        ‹ Runs
      </button>
    );
    if (detail.error && !p.offline) {
      return (
        <div style={{ gridRow: "1 / -1" }}>
          {back}
          <ErrorState title="Couldn't load this run" error={detail.error} onRetry={p.onRetry} />
        </div>
      );
    }
    if (p.offline) {
      return (
        <div style={{ gridRow: "1 / -1", display: "flex", flexDirection: "column" }}>
          {back}
          <div class="state center">
            <h3>Offline</h3>
            <p>This run isn't saved on this device. It loads as soon as the engine answers.</p>
          </div>
        </div>
      );
    }
    return <RunSkeleton />;
  }

  const { view } = d;
  const ix = view.index;
  const step = p.rows[p.sel.row]?.steps[p.sel.member] ?? p.rows[p.sel.row]?.steps[0];
  const trigger = view.steps[0] ? nodeLabel(view.graph.nodes, view.steps[0].node) : undefined;
  const a = p.actions;

  return (
    <>
      <div class="head">
        <button class="btn ghost back" onClick={p.onBack} aria-label="Back to runs">
          ‹ Runs
        </button>
        <h1>{ix.workflow || shortRun(ix.run)}</h1>
        <span class={`pill ${stateClass(ix.status)}`}>
          <span class="dot" />
          {STATUS_LABEL[ix.status]}
        </span>
        <span class="meta">
          {trigger && <b>{trigger}</b>} · {fmtClockS(ix.startedAt)} · <b>{fmtDur((ix.endedAt ?? p.now) - ix.startedAt)}</b> ·{" "}
          <span class="mono" title={ix.run}>
            {shortRun(ix.run)}
          </span>
        </span>
        <div class="actions">
          <button class="btn primary" disabled={!a.canRetry} onClick={a.retry} title="Run the selected failed step again">
            Retry step <kbd>R</kbd>
          </button>
          <button class="btn" disabled={!a.canReset} onClick={a.openReset} title="Run again from the selected step's node">
            Reset <kbd>⇧R</kbd>
          </button>
          <button class="btn" disabled={!a.canEvent} onClick={a.openEvent} title="Send the run an event">
            Event <kbd>E</kbd>
          </button>
          {a.canCancel && (
            <button class="btn ghost danger" onClick={a.openCancel} title="Cancel the run">
              Cancel run <kbd>C</kbd>
            </button>
          )}
        </div>
      </div>
      <div>
        {d.truncated && (
          <div class="truncnote" role="status">
            This run has {view.lastSeq.toLocaleString("en-GB")} entries: the timeline shows the first {d.events.length.toLocaleString("en-GB")}. Export its journal for the rest.
          </div>
        )}
        <div class="tabs" role="tablist" aria-label="Show the run as">
          {(["timeline", "graph"] as const).map((t) => (
            <button key={t} role="tab" class={`tab${p.tab === t ? " on" : ""}`} aria-selected={p.tab === t} onClick={() => p.setTab(t)}>
              {t === "timeline" ? "Timeline" : "Graph"}
            </button>
          ))}
          <span class="tabs-hint">
            <kbd>G</kbd> switch
          </span>
        </div>
        {detail.error && !p.offline && (
          <div style={{ padding: "10px 20px", background: "var(--bg)" }}>
            <InlineError error={detail.error} onRetry={p.onRetry} />
          </div>
        )}
      </div>
      {p.tab === "graph" ? (
        <div class="canvas-wrap run-graph">
          {/* the graph's colours in words, for screen readers */}
          <ul class="sr" aria-label="Each node and how it went">
            {view.graph.nodes.map((n) => (
              <li key={n.id}>
                {n.label ?? n.id}: {statusWord(nodeStates(view.steps)[n.id] ?? "not_run")}
              </li>
            ))}
          </ul>
          <GraphCanvas
            graph={view.graph}
            types={p.types ?? []}
            mode="run"
            phone={p.phone}
            states={nodeStates(view.steps)}
            selected={step?.node}
            onSelect={(node) => {
              if (!node) return;
              const i = p.rows.findIndex((r) => r.steps.some((s) => s.node === node));
              if (i >= 0) p.setSel({ row: i, member: 0 });
            }}
          />
        </div>
      ) : view.steps.length === 0 ? (
        <div class="state">
          <h3>No steps yet</h3>
          <p>This run has started; its first step shows here as soon as it runs.</p>
        </div>
      ) : (
        <>
          <Timeline view={view} rows={p.rows} segs={p.segs} sel={p.sel} onSel={p.setSel} zoom={p.zoom} now={p.now} phone={p.phone} />
          {!p.phone && <Legend />}
        </>
      )}
      <Panel client={p.client} view={view} events={d.events} step={step} segs={step ? (p.segs.get(step.step) ?? []) : []} items={p.rows[p.sel.row]?.items} />
      {p.phone && <Legend />}
    </>
  );
}

function RunSkeleton() {
  return (
    <>
      <div class="head">
        <div class="skel" style={{ width: "160px", height: "18px" }} />
        <div class="skel" style={{ width: "70px", height: "22px", borderRadius: "999px" }} />
        <div class="skel" style={{ width: "220px" }} />
      </div>
      <div />
      <div class="wf">
        <div class="axis">
          <span class="corner">Step</span>
          <div />
        </div>
        {Array.from({ length: 8 }, (_, i) => (
          <div class="lane" key={i}>
            <div class="lbl">
              <span class="dot s-idle" />
              <div class="skel" style={{ width: "80px" + ((i * 29) % 70) }} />
            </div>
            <div class="track">
              <div class="b skel" style={{ left: `${2 + i * 9}%`, width: `${6 + ((i * 13) % 20)}%` }} />
            </div>
          </div>
        ))}
      </div>
      <div class="drawer">
        <div>
          <div class="section-label">Selected step</div>
          <div class="skel" style={{ width: "60%", height: "14px" }} />
        </div>
        <div>
          <div class="section-label">Input</div>
        </div>
        <div>
          <div class="section-label">Output</div>
        </div>
      </div>
    </>
  );
}

// ---------- states ----------

export function describe(e: Error): string {
  return e instanceof ApiError ? `${e.where} → ${e.status} ${e.code}: ${e.message}` : e instanceof OfflineError ? `${e.where}: no answer` : e.message;
}

export function ErrorState({ title, error, onRetry }: { title: string; error: Error; onRetry: () => void }) {
  return (
    <div class="state">
      <div class="errbox">
        <b>{title}</b>
        <span class="mono">{describe(error)}</span>
        <div>
          <button class="btn" onClick={onRetry}>
            Retry
          </button>
        </div>
      </div>
    </div>
  );
}

export function InlineError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return (
    <div class="errbox" style={{ display: "flex", gap: "10px", alignItems: "center", padding: "6px 10px" }}>
      <span style={{ flex: 1, minWidth: 0 }}>
        <b style={{ display: "inline" }}>Couldn't refresh.</b> <span class="mono">{describe(error)}</span>
      </span>
      <button class="btn" style={{ marginTop: "0", height: "24px" }} onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function Foot({ mode, live, ended, offline, refreshing, at, now }: { mode: Mode; live: boolean; ended: boolean; offline: boolean; refreshing: boolean; at?: number; now: number }) {
  const ago = !at ? "" : now - at < 5000 ? "just now" : `${fmtDur(now - at)} ago`;
  const status = offline
    ? `Offline · last data ${at ? fmtClock(at) : "none"}`
    : refreshing
      ? at
        ? `Refreshing · showing ${fmtClockS(at)}`
        : "Loading…"
    : live
      ? `Live · updated ${ago}`
      : ended
        ? `Ended · loaded ${at ? fmtClock(at) : ""}`
        : at
          ? `Updated ${ago}`
          : "Loading…";
  return (
    <footer class="foot">
      {mode === "list" ? (
        <>
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> runs
          </span>
          <span>
            <kbd>⏎</kbd> open
          </span>
          <span>
            <kbd>/</kbd> search
          </span>
          <span>
            <kbd>Esc</kbd> clear
          </span>
        </>
      ) : (
        <>
          <span>
            <kbd>J</kbd>
            <kbd>K</kbd> runs
          </span>
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> steps
          </span>
          <span>
            <kbd>⏎</kbd> open step
          </span>
          <span>
            <kbd>Esc</kbd> back
          </span>
        </>
      )}
      <span class="live">
        <span class="dot" style={{ background: offline ? "var(--warn)" : refreshing ? "var(--brand)" : live ? "var(--ok)" : "var(--idle)" }} />
        {status}
      </span>
    </footer>
  );
}

// ---------- dialogs ----------

function DialogView({
  dialog,
  view,
  onClose,
  onCancel,
  onReset,
  onEvent,
}: {
  dialog: Dialog;
  view: RunView;
  onClose: () => void;
  onCancel: (reason: string) => void;
  onReset: (s: StepView) => void;
  onEvent: (name: string, payload: unknown) => void;
}) {
  const first = useRef<HTMLInputElement>(null);
  const wait = dialog.kind === "event" ? dialog.step?.waitingOn : undefined;
  const [text, setText] = useState(dialog.kind === "event" ? (wait?.match?.name ?? (wait?.on === "job" ? "job.done" : "answer")) : "");
  const asking = dialog.kind === "event" && dialog.step && isAsking(dialog.step);
  const [payload, setPayload] = useState(
    dialog.kind === "event" ? JSON.stringify(asking ? { ...wait?.match?.where, decision: "retry" } : (wait?.match?.where ?? {}), null, 2) : "",
  );
  const [bad, setBad] = useState<string | undefined>();
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box, first);

  const submit = () => {
    if (dialog.kind === "cancel") onCancel(text.trim() || "Cancelled from the runs view");
    else if (dialog.kind === "reset") onReset(dialog.step);
    else {
      if (!text.trim()) return setBad("A signal needs a name.");
      let p: unknown;
      try {
        p = payload.trim() ? JSON.parse(payload) : undefined;
      } catch (e) {
        return setBad(`Payload isn't JSON: ${(e as Error).message}`);
      }
      onEvent(text.trim(), p);
    }
    onClose();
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

  const later = dialog.kind === "reset" ? view.steps.filter((s) => s.status !== "not_run" && view.graph.nodes.findIndex((n) => n.id === s.node) >= view.graph.nodes.findIndex((n) => n.id === dialog.step.node)).length : 0;

  return (
    <div class="scrim" onClick={onClose} onKeyDown={onKey}>
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title" ref={box} onClick={(e) => e.stopPropagation()}>
        {dialog.kind === "cancel" && (
          <>
            <h2 id="dlg-title">Cancel this run?</h2>
            <p>Steps still running or waiting stop; jobs it handed off are asked to stop. It can't be resumed.</p>
            <label>
              Reason
              <input ref={first} value={text} placeholder="Why, for the run's history" onInput={(e) => setText((e.target as HTMLInputElement).value)} />
            </label>
          </>
        )}
        {dialog.kind === "reset" && (
          <>
            <h2 id="dlg-title">Reset to {nodeLabel(view.graph.nodes, dialog.step.node)}?</h2>
            <p>
              The run goes back to this node and runs from there. {later} step{later === 1 ? "" : "s"} from here on are cleared and run again; their
              earlier tries stay in the history.
            </p>
            <input ref={first} style={{ position: "absolute", opacity: 0, pointerEvents: "none" }} aria-hidden="true" />
          </>
        )}
        {dialog.kind === "event" && (
          <>
            <h2 id="dlg-title">Send an event</h2>
            <p>{dialog.step ? `${stepTitle(view, dialog.step)} waits on ${dialog.step.waitingOn?.on ?? "a signal"}: a matching name and payload wake it.` : "A signal goes into the run's journal; a step waiting on its name wakes."}</p>
            <label>
              Name
              <input ref={first} value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)} />
            </label>
            <label>
              Payload (JSON)
              <textarea value={payload} onInput={(e) => setPayload((e.target as HTMLTextAreaElement).value)} />
            </label>
          </>
        )}
        {bad && <div class="errbox">{bad}</div>}
        <div class="row">
          <span class="hint">
            <kbd>{dialog.kind === "event" ? "⌘⏎" : "⏎"}</kbd> {dialog.kind === "event" ? "send" : "confirm"} · <kbd>Esc</kbd> close
          </span>
          <button class="btn" onClick={onClose}>
            Keep
          </button>
          <button class={`btn ${dialog.kind === "cancel" ? "danger" : "primary"}`} onClick={submit}>
            {dialog.kind === "cancel" ? "Cancel run" : dialog.kind === "reset" ? "Reset" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}
