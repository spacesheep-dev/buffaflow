// The runs screens (the every-view design's 1 Runs and 2 Run): every run in a table, newest first with the ones that
// need you on top; one run on its graph (or timeline) with the step that needs you brought forward, its step panel,
// the actions, and the four states.
import type { JournalEntry, Json, NodeTypeInfo, RunIndexRow, RunView, StepView } from "@buffaflow/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { deepActive, trapTab, useFocusTrap } from "./focus.ts";
import { ApiError, errorText, OfflineError, type Client, type RunDetail } from "./api.ts";
import {
  buildRows,
  buildSegments,
  chipCounts,
  defaultRow,
  filterRuns,
  fmtClock,
  fmtClockS,
  fmtDur,
  fmtStarted,
  isAsking,
  nodeLabel,
  nowAt,
  runPill,
  runTook,
  shortRun,
  sortRuns,
  STATUS_LABEL,
  stateClass,
  statusWord,
  stepTitle,
  workflowLabel,
  type Chip,
  type ListFilter,
  type WorkflowNames,
} from "./model.ts";
import { GraphCanvas, nodeStates } from "./graph-view.ts";
import { Panel } from "./panel.tsx";
import { Legend, Timeline, type Selection } from "./timeline.tsx";
import { choicesFor, type Choice } from "./waiting.tsx";
import { ScreenTitle } from "./hosted.tsx";
import { Modal } from "./modal.tsx";
import { FootToast } from "./toast.tsx";

export interface AppProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
  run?: string; // open this run first, and follow it when it changes
  /** Show only this workflow's runs at first. */
  workflow?: string;
  /** The host's node types, for the graph tab; loaded on first use when not given. */
  types?: NodeTypeInfo[];
  /** Inside <buffaflow-app>: its nav has the logo. */
  inShell?: boolean;
  onRoute?: (run: string | undefined) => void;
  /** Workflows' names by id, from the library's list: a run shows its workflow's name. Without one, its id. */
  names?: WorkflowNames;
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

export function App({ client, theme, phone, run: initialRun, workflow: initialWorkflow, types: givenTypes, inShell, onRoute, names }: AppProps) {
  const now = useNow();
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const [offline, setOffline] = useState<OfflineError | undefined>();
  const [filter, setFilter] = useState<ListFilter>({ chip: "all", workflow: initialWorkflow ?? "", query: "" });
  // the design's Run is the graph; the timeline is a tab away (G)
  const [tab, setTab] = useState<RunTab>("graph");
  const [loadedTypes, setLoadedTypes] = useState<NodeTypeInfo[] | undefined>(() => client.cached<NodeTypeInfo[]>("node-types")?.data);
  const types = givenTypes ?? loadedTypes;
  useEffect(() => {
    if (tab === "graph" && !givenTypes) client.nodeTypes().then(setLoadedTypes, () => {});
  }, [tab === "graph", !!givenTypes]);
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
  // Runs and Run are two screens: a run open is the Run screen, none is the list
  const mode: Mode = runId ? "run" : "list";
  const [cursor, setCursor] = useState<string | undefined>(initialRun); // the list's row the keys are on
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
  // The list is ListRuns alone. Its reads, and the open run's, are cancelled when this screen is left.
  const reads = useRef(new Set<AbortController>());
  const reading = (): AbortController => {
    const ac = new AbortController();
    reads.current.add(ac);
    return ac;
  };
  useEffect(
    () => () => {
      for (const ac of reads.current) ac.abort();
    },
    [],
  );
  const loadList = useCallback(() => {
    const ac = reading();
    setList((l) => ({ ...l, loading: true }));
    guard(client.listRuns(ac.signal))
      .then(
        (data) => !ac.signal.aborted && setList({ data, at: Date.now(), loading: false }),
        (error: Error) => !ac.signal.aborted && setList((l) => ({ ...l, loading: false, error })),
      )
      .finally(() => reads.current.delete(ac));
  }, [client]);
  useEffect(loadList, [loadList]);
  useEffect(() => {
    globalThis.addEventListener?.("online", loadList); // the browser says the network is back (or changed): look now
    return () => globalThis.removeEventListener?.("online", loadList);
  }, [loadList]);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && loadList(), 15_000);
    return () => clearInterval(t);
  }, [loadList]);

  const all = useMemo(() => sortRuns(list.data ?? []), [list.data]);
  const shown = useMemo(() => filterRuns(all, filter, names), [all, filter, names]);
  const counts = useMemo(() => chipCounts(all, filter, names), [all, filter, names]);
  const label = useCallback((id: string) => workflowLabel(id, names) || "(no workflow)", [names]);
  const workflows = useMemo(() => [...new Set(all.map((r) => r.workflow))].sort((a, b) => label(a).localeCompare(label(b))), [all, label]);

  // follow the URL: back and forward, or a link to another run (not a run this screen opened itself)
  useEffect(() => {
    if (initialRun === asked.current) return;
    asked.current = initialRun;
    if (!urlDriven) setOwnRun(initialRun);
    if (initialRun) setCursor(initialRun);
  }, [initialRun]);

  // ---------- the open run ----------

  const [detail, setDetail] = useState<Loadable<RunDetail>>({ loading: false });
  const openRun = useRef<string | undefined>(undefined); // answers for any other run are late: drop them
  const runRead = useRef<AbortController | undefined>(undefined);
  const loadRun = useCallback(
    (id: string) => {
      if (openRun.current !== id) runRead.current?.abort(); // another run was open: its pages of entries stop here
      openRun.current = id;
      const ac = (runRead.current = reading());
      const c = client.cached<RunDetail>(`run:${id}`);
      setDetail({ data: c?.data, at: c?.at, loading: true });
      guard(client.getRun(id, ac.signal))
        .then(
          (data) => !ac.signal.aborted && openRun.current === id && setDetail({ data, at: Date.now(), loading: false }),
          (error: Error) => !ac.signal.aborted && openRun.current === id && setDetail((d) => ({ ...d, loading: false, error })),
        )
        .finally(() => reads.current.delete(ac));
    },
    [client],
  );
  useEffect(() => {
    if (!runId) {
      runRead.current?.abort();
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
    if (was.run === run && was.status && was.status !== status) setSaid(`${view.index.workflow ? label(view.index.workflow) : shortRun(run)} is now ${statusWord(status).toLowerCase()}`);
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
    const views = viewReads(() =>
      client.getView(runId).then((v: RunView) => {
        setDetail((d) => (d.data && d.data.view.index.run === runId ? { ...d, at: Date.now(), data: { ...d.data, view: v } } : d));
        setList((l) => (l.data ? { ...l, data: l.data.map((r) => (r.run === v.index.run ? v.index : r)) } : l));
      }),
    );
    const stop = client.watch(
      runId,
      lastSeq,
      (e: JournalEntry) => {
        setDetail((d) => {
          if (!d.data || d.data.view.index.run !== runId || d.data.events.some((x) => x.seq === e.seq)) return d;
          return { ...d, at: Date.now(), data: { ...d.data, events: [...d.data.events, e] } };
        });
        views.entry(e.type === "run_ended");
      },
      setLive,
    );
    return () => {
      stop();
      views.stop();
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
      (e: Error) => say(errorText(e), true),
    );

  const canRetry = !!step && (step.status === "failed" || step.status === "timed_out" || isAsking(step));
  const canReset = !!step && step.status !== "not_run" && !!view;
  const canCancel = !!view && !ended;
  const canEvent = !!view && !ended;

  // each takes the step it acts on, else the selected one (the run's callout names its own step)
  const retryable = (s?: StepView) => !!s && (s.status === "failed" || s.status === "timed_out" || isAsking(s));
  const retry = (s = step) => retryable(s) && view && s && act(`Retrying ${stepTitle(view, s)}`, client.retry(view.index.run, s.step));
  const openReset = (s = step) => !!s && s.status !== "not_run" && !!view && setDialog({ kind: "reset", step: s });
  const openEvent = (s = step) => canEvent && setDialog({ kind: "event", step: s?.status === "waiting" ? s : view?.steps.find((x) => x.status === "waiting") });
  const openCancel = () => canCancel && setDialog({ kind: "cancel" });

  // ---------- keys ----------

  /** On the list: move the keys' row and focus its link. On a run: open the next or last run in the list. */
  const moveRun = (d: number) => {
    if (!shown.length) return;
    const at = mode === "run" ? runId : cursor;
    const i = shown.findIndex((r) => r.run === at);
    const next = shown[Math.min(Math.max((i < 0 ? -1 : i) + d, 0), shown.length - 1)]!;
    setCursor(next.run);
    if (mode === "run") setRunId(next.run);
    else focusRow(next.run);
  };
  const focusRow = (id: string) => requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>(`[data-run="${CSS.escape(id)}"]`)?.focus());
  const open = (id: string) => {
    setCursor(id);
    setRunId(id);
  };
  const moveRow = (d: number) => rows.length && setSel((s) => ({ row: Math.min(Math.max(s.row + d, 0), rows.length - 1), member: 0 }));
  const back = () => {
    if (expanded) return setExpanded(false);
    if (mode === "run") {
      const was = runId;
      setRunId(undefined);
      if (!urlDriven) onRoute?.(undefined);
      if (was) focusRow(was);
      return;
    }
    if (filter.query) setFilter((f) => ({ ...f, query: "" }));
  };
  const [findNext, setFindNext] = useState(false); // "/" on a run: back to the list, then into its search
  useEffect(() => {
    if (findNext && mode === "list") {
      searchRef.current?.focus();
      setFindNext(false);
    }
  }, [findNext, mode]);

  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || dialog) return;
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
    const k = e.key;
    let handled = true;
    if (k === "/") {
      if (mode === "run") {
        back();
        setFindNext(true);
      } else searchRef.current?.focus();
    }
    else if (k === "Escape") back();
    else if (k === "j") moveRun(1);
    else if (k === "k") moveRun(-1);
    else if (k === "ArrowDown") mode === "list" ? moveRun(1) : moveRow(1);
    else if (k === "ArrowUp") mode === "list" ? moveRun(-1) : moveRow(-1);
    else if (k === "Enter" && t && (t.tagName === "A" || t.tagName === "BUTTON")) handled = false; // the control's own Enter
    else if (k === "Enter") {
      if (mode === "list") {
        if (cursor) open(cursor);
      } else setExpanded((x) => !x);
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
      const to = shown.find((r) => r.run === cursor) ?? shown[0];
      if (!to) return;
      (e.target as HTMLInputElement).blur();
      rootRef.current?.focus();
      open(to.run);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  // A screen change (a link, Back, the URL) can drop focus with the control that had it: give it to the screen, so its
  // keys still work. Not when something on it has focus already (the row Esc came back to, the search).
  useLayoutEffect(() => {
    const at = deepActive();
    if (rootRef.current && (!at || !rootRef.current.contains(at))) rootRef.current.focus({ preventScroll: true });
  }, [mode, runId]);

  // ---------- render ----------

  const refreshing = list.loading || detail.loading;
  const lastAt = Math.min(list.at ?? Infinity, detail.at ?? Infinity);

  return (
    <div class={`ge fr${phone ? " phone" : ""}`} data-theme={theme} tabIndex={-1} ref={rootRef} onKeyDown={onKey}>
      {offline && (
        <div class="banner" role="status">
          <span class="dot" style={{ background: "var(--wait)" }} />
          <span>
            <b>{globalThis.navigator?.onLine === false ? "You're offline." : "Can't reach the engine."}</b>{" "}
            {Number.isFinite(lastAt) ? `Showing what was loaded at ${fmtClockS(lastAt)}. ` : "Nothing loaded yet. "}Trying again every 10 s.
          </span>
          <button
            class="k-btn line"
            onClick={() => {
              loadList();
              if (runId) loadRun(runId);
            }}
          >
            Retry now
          </button>
        </div>
      )}
      <div class="sr" role="status" aria-live="polite">
        {said}
      </div>

      <main class="fr-main" aria-label={mode === "list" ? "Runs" : "The open run"}>
      {/* in the main landmark (axe's region), still drawn along the top of the whole screen: main isn't positioned */}
      {refreshing && <div class="progress" role="progressbar" aria-label="Refreshing" />}
      {mode === "list" ? (
        <RunsList
          list={list}
          shown={shown}
          counts={counts}
          workflows={workflows}
          label={label}
          filter={filter}
          setFilter={setFilter}
          cursor={cursor}
          now={now}
          offline={!!offline}
          status={<Status live={false} ended={false} offline={!!offline} refreshing={refreshing} at={list.at} now={now} />}
          search={
            <input
              ref={searchRef}
              class="ap-search"
              type="search"
              aria-label="Search runs"
              aria-keyshortcuts="/"
              value={filter.query}
              placeholder="Search runs, workflows or run ids"
              onInput={(e) => setFilter((f) => ({ ...f, query: (e.target as HTMLInputElement).value }))}
              onKeyDown={onSearchKey}
            />
          }
          onOpen={(id, e) => {
            setCursor(id);
            // in the app, the link moves the URL itself (a history entry, so Back comes back here)
            if (urlDriven) asked.current = id;
            else {
              e.preventDefault();
              open(id);
            }
          }}
          onFocusRow={setCursor}
          onRetry={loadList}
        />
      ) : (
        <section class="fr-run" style={expanded ? { "--drawer-h": "62%" } : undefined}>
          <RunScreen
            client={client}
            label={label}
            detail={detail}
            runId={runId}
            rows={rows}
            segs={segs}
            sel={sel}
            setSel={setSel}
            zoom={zoom}
            now={now}
            phone={phone}
            offline={!!offline}
            actions={{ canRetry, canReset, canCancel, canEvent, retry, openReset, openEvent, openCancel }}
            tab={tab}
            setTab={setTab}
            types={types}
            onBack={(e) => {
              if (urlDriven) {
                // the link goes back to the list: keep the row this run was on
                asked.current = undefined;
                if (runId) focusRow(runId);
                return;
              }
              e.preventDefault();
              back();
            }}
            onRetry={() => runId && loadRun(runId)}
            onAnswer={(step, c) =>
              view &&
              act(`Answered “${c.label}” on ${stepTitle(view, step)}`, client.signal(view.index.run, { id: `ui_${Date.now().toString(36)}`, name: "answer", payload: c.payload }))
            }
            status={<Status live={live && !ended} ended={!!ended} offline={!!offline} refreshing={refreshing} at={detail.at} now={now} />}
          />
        </section>
      )}
      </main>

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

// ---------- 1 · Runs ----------

interface ListProps {
  list: Loadable<RunIndexRow[]>;
  shown: RunIndexRow[];
  counts: Record<Chip, number>;
  workflows: string[];
  /** A workflow's name, else its id. */
  label: (workflow: string) => string;
  filter: ListFilter;
  setFilter: (f: (f: ListFilter) => ListFilter) => void;
  cursor?: string;
  now: number;
  offline: boolean;
  status: preact.JSX.Element;
  search: preact.JSX.Element;
  onOpen: (id: string, e: MouseEvent) => void;
  onFocusRow: (id: string) => void;
  onRetry: () => void;
}

/** The chips, in the design's order: All and Needs you, then each status that has runs. */
const CHIPS: Array<{ chip: Chip; label: string }> = [
  { chip: "all", label: "All" },
  { chip: "look", label: "Needs you" },
  { chip: "failed", label: "Failed" },
  { chip: "waiting", label: "Waiting" },
  { chip: "running", label: "Running" },
  { chip: "done", label: "Done" },
  { chip: "cancelled", label: "Cancelled" },
];

const runHref = (id: string) => `#/runs/${encodeURIComponent(id)}`;

function RunsList({ list, shown, counts, workflows, label, filter, setFilter, cursor, now, offline, status, search, onOpen, onFocusRow, onRetry }: ListProps) {
  const filtered = !!(filter.query || filter.workflow || (filter.chip !== "all" && counts.all > 0));
  const day = list.data?.filter((r) => now - r.startedAt < 24 * 3600e3).length ?? 0;

  let body: preact.JSX.Element;
  if (!list.data && list.error && !offline) {
    body = <ErrorState title="Couldn't load the runs" error={list.error} onRetry={onRetry} />;
  } else if (!list.data && offline) {
    body = (
      <div class="k-empty">
        <h2>Offline</h2>
        <p>No runs saved on this device yet. They show as soon as the engine answers.</p>
      </div>
    );
  } else if (!list.data) {
    body = (
      <div class="ink" aria-label="Loading the runs">
        <table class="k-table ap-table fr-table">
          <tbody>
            {Array.from({ length: 7 }, (_, i) => (
              <tr key={i}>
                {[48, 18, 16, 10, 30].map((w, j) => (
                  <td key={j}>
                    <div class="skel" style={{ width: `${w + ((i * 37 + j * 11) % 30)}%` }} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  } else if (!shown.length) {
    body = (
      <div class="k-empty">
        <h2>{filtered ? "No runs match" : "No runs yet"}</h2>
        <p>
          {filtered
            ? filter.chip === "look" && !filter.query && !filter.workflow
              ? "Nothing needs you: no failed or waiting runs."
              : "Nothing matches these filters."
            : "A run shows here as soon as a workflow starts, from its trigger or by hand."}
        </p>
        {filtered && (
          <button class="k-btn" onClick={() => setFilter(() => ({ chip: "all", workflow: "", query: "" }))}>
            Show all runs
          </button>
        )}
      </div>
    );
  } else {
    body = (
      <div class="ink">
        <table class="k-table ap-table fr-table">
          <thead>
            <tr>
              <th>Run</th>
              <th>Status</th>
              <th class="num">Started</th>
              <th class="num">Took</th>
              <th>Now at</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const pill = runPill(r.status);
              return (
                <tr key={r.run} class={r.run === cursor ? "cur" : undefined}>
                  <td data-label="Run">
                    <a class="ap-link" href={runHref(r.run)} data-run={r.run} onClick={(e) => onOpen(r.run, e)} onFocus={() => onFocusRow(r.run)}>
                      <b>{label(r.workflow)}</b> · <span class="mono">{shortRun(r.run)}</span>
                    </a>
                  </td>
                  <td data-label="Status">
                    <span class={pill.cls}>{pill.label}</span>
                  </td>
                  <td data-label="Started" class="num">
                    {fmtStarted(r.startedAt, now)}
                  </td>
                  <td data-label="Took" class="num">
                    {runTook(r, now)}
                  </td>
                  <td data-label="Now at" class="fr-now">
                    {nowAt(r)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div class="fr-list">
      <div class="ap-head">
        <ScreenTitle section>Runs</ScreenTitle>
        {list.data && (
          <p class="k-meta">
            {day} since yesterday · {status}
          </p>
        )}
      </div>
      <div class="ap-tools">
        <ul class="k-chips" aria-label="Show">
          {CHIPS.filter((c) => c.chip === "all" || c.chip === "look" || counts[c.chip] > 0 || filter.chip === c.chip).map((c) => (
            <li key={c.chip}>
              <button type="button" class="k-chip" aria-pressed={filter.chip === c.chip} onClick={() => setFilter((f) => ({ ...f, chip: c.chip }))}>
                {c.label}
                {list.data && <span class="ap-n">{counts[c.chip]}</span>}
              </button>
            </li>
          ))}
          {workflows.length > 1 && (
            <li>
              <select
                class={`k-chip fr-sel${filter.workflow ? " on" : ""}`}
                value={filter.workflow}
                onChange={(e) => setFilter((f) => ({ ...f, workflow: (e.target as HTMLSelectElement).value }))}
                aria-label="Workflow"
              >
                <option value="">Every workflow</option>
                {workflows.map((w) => (
                  <option key={w} value={w}>
                    {w ? label(w) : "(none)"}
                  </option>
                ))}
              </select>
            </li>
          )}
        </ul>
        {search}
      </div>
      {list.data && list.error && !offline && (
        <div class="fr-stale">
          <InlineError error={list.error} onRetry={onRetry} />
        </div>
      )}
      <div class="ap-full">{body}</div>
    </div>
  );
}

// ---------- 2 · Run ----------

interface RunScreenProps {
  client: Client;
  label: (workflow: string) => string;
  detail: Loadable<RunDetail>;
  runId?: string;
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
    retry: (s?: StepView) => void;
    openReset: (s?: StepView) => void;
    openEvent: (s?: StepView) => void;
    openCancel: () => void;
  };
  onBack: (e: MouseEvent) => void;
  onRetry: () => void;
  onAnswer: (step: StepView, c: Choice) => void;
  tab: RunTab;
  setTab: (t: RunTab) => void;
  types?: NodeTypeInfo[];
  status: preact.JSX.Element;
}

/** The step the screen brings forward: the selected one if it needs you, else the first that failed or waits. */
function callStep(view: RunView, picked?: StepView): StepView | undefined {
  const needs = (s: StepView) => s.status === "failed" || s.status === "timed_out" || s.status === "waiting";
  if (picked && needs(picked)) return picked;
  return view.steps.find((s) => s.status === "failed" || s.status === "timed_out") ?? view.steps.find((s) => s.status === "waiting");
}

function RunScreen(p: RunScreenProps) {
  const { detail, runId } = p;
  const d = detail.data && detail.data.view.index.run === runId ? detail.data : undefined;
  const backLink = (
    <a class="fr-back" href="#/runs" onClick={p.onBack} aria-keyshortcuts="Escape">
      ‹ Runs
    </a>
  );

  if (!d) {
    if (detail.error && !p.offline) {
      return (
        <>
          <div class="fo-head">{backLink}</div>
          <div class="fr-pad">
            <ErrorState title="Couldn't load this run" error={detail.error} onRetry={p.onRetry} />
          </div>
        </>
      );
    }
    if (p.offline) {
      return (
        <>
          <div class="fo-head">{backLink}</div>
          <div class="fr-pad">
            <div class="k-empty">
              <h2>Offline</h2>
              <p>This run isn't saved on this device. It loads as soon as the engine answers.</p>
            </div>
          </div>
        </>
      );
    }
    return (
      <>
        <div class="fo-head" aria-label="Loading the run">
          {backLink}
          <div class="skel" style={{ width: "220px", height: "22px" }} />
          <div class="skel" style={{ width: "80px", height: "22px", borderRadius: "999px" }} />
        </div>
        <div class="fo-stage">
          <div class="skel" style={{ width: "100%", height: "100%", minHeight: "240px", borderRadius: "10px" }} />
        </div>
      </>
    );
  }

  const { view } = d;
  const ix = view.index;
  const pill = runPill(ix.status);
  const step = p.rows[p.sel.row]?.steps[p.sel.member] ?? p.rows[p.sel.row]?.steps[0];
  const trigger = view.steps[0] ? nodeLabel(view.graph.nodes, view.steps[0].node) : undefined;
  const a = p.actions;
  const took = fmtDur((ix.endedAt ?? p.now) - ix.startedAt);
  const how =
    ix.status === "failed" ? `failed after ${took}` : ix.status === "waiting" ? `waiting ${fmtDur(p.now - ix.updatedAt)}` : ix.status === "running" ? `running ${took}` : ix.status === "done" ? `took ${took}` : `stopped after ${took}`;
  const call = callStep(view, step);
  // One primary action: a failed step's callout has Retry and Reset, so the bar doesn't repeat them for that step
  const callFailed = !!call && (call.status === "failed" || call.status === "timed_out");
  const showRetry = !callFailed && (a.canRetry || !p.phone);
  const showReset = !(callFailed && call === step) && (a.canReset || !p.phone);
  // on a phone the step that needs you comes first, and the bar shows only what works now
  const callCard = call && <Call view={view} step={call} types={p.types ?? []} actions={a} onAnswer={p.onAnswer} onPick={(node) => selectNode(p, node)} />;
  const first = d.events[0];
  const lastE = d.events.at(-1);

  return (
    <>
      <div class="fo-head">
        {backLink}
        <ScreenTitle>
          {p.label(ix.workflow)} · <span class="mono">{shortRun(ix.run)}</span>
        </ScreenTitle>
        <span class={pill.cls}>{pill.label}</span>
        <p class="k-meta">
          Started {fmtClockS(ix.startedAt)}
          {trigger ? ` by ${trigger}` : ""} · {how} ·{" "}
          {ix.workflow && p.label(ix.workflow) !== ix.workflow && (
            <>
              <span class="mono" title="The workflow's id">
                {ix.workflow}
              </span>
              {" · "}
            </>
          )}
          <span class="mono" title={ix.run}>
            {ix.run.length > 14 ? `${ix.run.slice(0, 12)}…` : ix.run}
          </span>
        </p>
      </div>
      {p.phone && callCard && <div class="fr-callfirst">{callCard}</div>}
      <div class="fr-bar">
        <div class="k-chips" role="tablist" aria-label="Show the run as">
          {(["graph", "timeline"] as const).map((t) => (
            <button key={t} type="button" role="tab" class="k-chip" aria-selected={p.tab === t} onClick={() => p.setTab(t)}>
              {t === "timeline" ? "Timeline" : "Graph"}
            </button>
          ))}
        </div>
        <div class="btn-row fr-actions">
          {showRetry && (
            <button class={`k-btn${a.canRetry ? "" : " line"}`} disabled={!a.canRetry} onClick={() => a.retry()} title="Run the selected failed step again (R)" aria-keyshortcuts="r">
              Retry step
            </button>
          )}
          {showReset && (
            <button class="k-btn line" disabled={!a.canReset} onClick={() => a.openReset()} title="Run again from the selected step's node (⇧R)" aria-keyshortcuts="Shift+R">
              Reset from here
            </button>
          )}
          {(a.canEvent || !p.phone) && (
            <button class="k-btn line" disabled={!a.canEvent} onClick={() => a.openEvent()} title="Send the run an event (E)" aria-keyshortcuts="e">
              Send event
            </button>
          )}
          {a.canCancel && (
            <button class="k-btn danger" onClick={a.openCancel} title="Cancel the run (C)" aria-keyshortcuts="c">
              Cancel run
            </button>
          )}
        </div>
      </div>
      {d.truncated && (
        <p class="fr-note" role="status">
          This run has {view.lastSeq.toLocaleString("en-GB")} entries: the timeline shows the first {d.events.length.toLocaleString("en-GB")}. Export its journal for the rest.
        </p>
      )}
      {detail.error && !p.offline && (
        <div class="fr-stale">
          <InlineError error={detail.error} onRetry={p.onRetry} />
        </div>
      )}
      <div class={`fo-stage${call && !p.phone ? " has-call" : ""}`}>
        {!p.phone && callCard}
        {p.tab === "graph" ? (
          <div class="fr-graph run-graph">
            {/* the graph's colours in words, for screen readers */}
            <ul class="sr" aria-label="Each node and how it went">
              {view.graph.nodes.map((n) => (
                <li key={n.id}>
                  {n.label ?? n.id}: {statusWord(nodeStates(view.steps)[n.id] ?? "not_run")}
                </li>
              ))}
            </ul>
            <GraphCanvas graph={view.graph} types={p.types ?? []} mode="run" phone={p.phone} states={nodeStates(view.steps)} selected={step?.node} onSelect={(node) => node && selectNode(p, node)} />
          </div>
        ) : view.steps.length === 0 ? (
          <div class="k-empty fr-tl">
            <h2>No steps yet</h2>
            <p>This run has started; its first step shows here as soon as it runs.</p>
          </div>
        ) : (
          <div class="fr-tl">
            <Timeline view={view} rows={p.rows} segs={p.segs} sel={p.sel} onSel={p.setSel} zoom={p.zoom} now={p.now} phone={p.phone} />
            <Legend />
          </div>
        )}
      </div>
      <Panel client={p.client} view={view} events={d.events} step={step} segs={step ? (p.segs.get(step.step) ?? []) : []} items={p.rows[p.sel.row]?.items} />
      <p class="fo-foot">
        <span>
          {view.lastSeq.toLocaleString("en-GB")} journal entries
          {first ? ` · ${ix.endedAt && lastE ? `${fmtClockS(first.at)} to ${fmtClockS(lastE.at)}` : `since ${fmtClockS(first.at)}`}` : ""}
        </span>
        <FootToast />
        <span>{p.status}</span>
      </p>
    </>
  );
}

function selectNode(p: RunScreenProps, node: string) {
  const i = p.rows.findIndex((r) => r.steps.some((s) => s.node === node));
  if (i >= 0) p.setSel({ row: i, member: 0 });
}

/** The step that needs you, brought forward: a failure with Retry and Reset, or a question with its answers. */
function Call({ view, step, types, actions: a, onAnswer, onPick }: { view: RunView; step: StepView; types: NodeTypeInfo[]; actions: RunScreenProps["actions"]; onAnswer: (s: StepView, c: Choice) => void; onPick: (node: string) => void }) {
  const title = stepTitle(view, step);
  const failed = step.status === "failed" || step.status === "timed_out";
  if (failed) {
    const after = view.steps.filter((s) => s.status === "not_run").map((s) => nodeLabel(view.graph.nodes, s.node));
    const names = [...new Set(after)];
    return (
      <div class="fo-call ink is-bad" role="group" aria-label="The failed step">
        <h2>
          <button type="button" class="fr-pick" onClick={() => onPick(step.node)}>
            {title}
          </button>
        </h2>
        <p class="fo-err">
          {step.error ?? (step.status === "timed_out" ? "Timed out" : "Failed")}
          {step.attempts > 1 ? `, ${step.attempts} tries` : ""}
        </p>
        {names.length > 0 && <p>{names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ").replace(/, ([^,]*)$/, " and $1")} didn't run.</p>}
        <div class="btn-row">
          <button type="button" class="k-btn" onClick={() => (onPick(step.node), a.retry(step))}>
            Retry step
          </button>
          <button type="button" class="k-btn line" onClick={() => (onPick(step.node), a.openReset(step))}>
            Reset from here
          </button>
        </div>
      </div>
    );
  }
  const wait = step.waitingOn;
  const node = view.graph.nodes.find((n) => n.id === step.node);
  const choices = choicesFor({ view, step, node }, types);
  const left = step.deadline ? step.deadline - Date.now() : undefined;
  const what =
    wait?.on === "time"
      ? wait.until
        ? `Sleeps until ${new Date(wait.until).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.`
        : "Sleeps on a timer."
      : wait?.on === "job"
        ? `Handed off as job ${wait.job ?? ""}: it wakes when the job reports back.`
        : wait?.on === "event"
          ? `Wakes on an event named “${wait.match?.name ?? "?"}”.`
          : isAsking(step)
            ? "Its last try may or may not have worked. Retry it, skip it, or fail the run."
            : "Waiting on your answer.";
  return (
    <div class="fo-call ink is-wait" role="group" aria-label={wait?.on === "answer" ? "Waiting on you" : "Waiting"}>
      <h2>
        <button type="button" class="fr-pick" onClick={() => onPick(step.node)}>
          {title}
        </button>
      </h2>
      <p>
        {what}
        {left !== undefined && wait?.on !== "time" ? (left > 0 ? ` Times out in ${fmtDur(left)}.` : " Timed out: it wakes on its next check.") : ""}
      </p>
      <div class="btn-row">
        {choices.map((c, i) => (
          <button key={c.label} type="button" class={`k-btn${/^(fail|reject|decline)$/i.test(c.label) ? " danger" : i === 0 ? "" : " line"}`} onClick={() => onAnswer(step, c)}>
            {c.label}
          </button>
        ))}
        {wait?.on !== "time" && (
          <button type="button" class={`k-btn ${choices.length ? "quiet" : "line"}`} onClick={() => (onPick(step.node), a.openEvent(step))}>
            {choices.length ? "Send JSON…" : wait?.on === "job" ? "Send its result…" : "Send the event…"}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------- states ----------

/**
 * When the open run's view is read again as its entries come. A view is the whole run (3 MB for a For each of 10,000),
 * made by the run's own object, so: 250 ms after the last entry, as before; never while a read is in flight (an entry
 * that comes meanwhile gets one more read after it); and no sooner than 4 × the last read's time after it ended, so a
 * view that takes 180 ms is read at most about once a second. The run's end doesn't wait that long (the page's status
 * comes from the view): `last` reads 250 ms on, or straight after the read in flight.
 */
export function viewReads(read: () => Promise<unknown>): { entry(last?: boolean): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let dirty = false;
  let stopped = false;
  let ended = false; // the run's end is waiting for its read
  let next = 0; // no read before this
  const entry = (last = false) => {
    if (stopped) return;
    ended ||= last;
    if (busy) return void (dirty = true);
    clearTimeout(timer);
    timer = setTimeout(go, ended ? 250 : Math.max(250, next - performance.now()));
  };
  const go = () => {
    busy = true;
    ended = false;
    const began = performance.now();
    const done = () => {
      busy = false;
      next = performance.now() + 4 * (performance.now() - began);
      if (dirty && ended && !stopped) go();
      else if (dirty) entry();
      dirty = false;
    };
    read().then(done, done);
  };
  return {
    entry,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

export function describe(e: Error): string {
  return errorText(e);
}

export function ErrorState({ title, error, onRetry }: { title: string; error: Error; onRetry: () => void }) {
  return (
    <div class="state">
      <div class="errbox">
        <b>{title}</b>
        <span class="mono">{describe(error)}</span>
        <div>
          <button class="k-btn line" onClick={onRetry}>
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

/** Where the data stands: live, refreshing, ended, offline, and when it was loaded. */
function Status({ live, ended, offline, refreshing, at, now }: { live: boolean; ended: boolean; offline: boolean; refreshing: boolean; at?: number; now: number }) {
  const ago = !at ? "" : now - at < 5000 ? "just now" : `${fmtDur(now - at)} ago`;
  const text = offline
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
    <span class="fr-live">
      <span class={`fr-dot${offline ? " off" : live ? " on" : ""}`} aria-hidden="true" />
      {text}
    </span>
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
    <Modal labelledBy="dlg-title" onClose={onClose} onKeyDown={onKey}>
      <div class="dialog ink fr-dialog" ref={box}>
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
          <button class="k-btn line" onClick={onClose}>
            Keep
          </button>
          <button class={`k-btn primary${dialog.kind === "cancel" ? " danger" : ""}`} onClick={submit}>
            {dialog.kind === "cancel" ? "Cancel run" : dialog.kind === "reset" ? "Reset" : "Send"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
