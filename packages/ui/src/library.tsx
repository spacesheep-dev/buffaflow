// What the library's pages share: loading with the cache under it, the page frame (top bar, offline banner, foot),
// and the four states (loading, empty, error, offline).
import { deepActive } from "./focus.ts";
import { Fragment, type ComponentChildren } from "preact";
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import { Hosted } from "./hosted.tsx";
import { FootToast } from "./toast.tsx";
import { OfflineError, type Client } from "./api.ts";
import { ErrorState, InlineError } from "./app.tsx";
import { fmtClock, fmtClockS, fmtDur } from "./model.ts";

export interface Loaded<T> {
  data?: T;
  at?: number;
  loading: boolean;
  error?: Error;
  offline?: OfflineError;
  reload: () => void;
}

/**
 * Load `fetch` now, every `every` ms while the page is visible, and every 10 s while offline. Shows the cached
 * answer under `key` at once, so a page opens with what it had. `fetch` gets a signal that is aborted when the
 * screen is left (or the key changes): a read that passes it on is cancelled then, and doesn't hold up the next
 * screen's. An answer that comes after a later load's answer is dropped.
 */
export function useLoad<T>(client: Client, key: string, fetch: (signal: AbortSignal) => Promise<T>, every = 15_000): Loaded<T> {
  const [s, set] = useState<Omit<Loaded<T>, "reload">>(() => {
    const c = client.cached<T>(key);
    return { data: c?.data, at: c?.at, loading: true };
  });
  const live = useRef(key);
  live.current = key;
  const latest = useRef(fetch); // as last rendered: a reload asks for what the screen shows now
  latest.current = fetch;
  const going = useRef(new Set<AbortController>());
  const order = useRef({ started: 0, shown: 0 });
  const reload = useCallback(() => {
    const k = key;
    const ac = new AbortController();
    const n = ++order.current.started;
    going.current.add(ac);
    const mine = () => !ac.signal.aborted && live.current === k && n > order.current.shown && ((order.current.shown = n), true);
    set((x) => ({ ...x, loading: true }));
    latest
      .current(ac.signal)
      .then(
        (data) => mine() && set({ data, at: Date.now(), loading: false }),
        (e: Error) => mine() && set((x) => ({ ...x, loading: false, error: e instanceof OfflineError ? x.error : e, offline: e instanceof OfflineError ? e : undefined })),
      )
      .finally(() => going.current.delete(ac));
  }, [client, key]);
  useEffect(() => {
    const c = client.cached<T>(key);
    set({ data: c?.data, at: c?.at, loading: true });
    reload();
    return () => {
      for (const ac of going.current) ac.abort();
      going.current.clear();
    };
  }, [reload]);
  const offline = !!s.offline;
  useEffect(() => {
    const t = setInterval(() => (offline || document.visibilityState === "visible") && reload(), offline ? 10_000 : every);
    globalThis.addEventListener?.("online", reload);
    return () => {
      clearInterval(t);
      globalThis.removeEventListener?.("online", reload);
    };
  }, [reload, offline, every]);
  return { ...s, reload };
}

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export interface Crumb {
  label: string;
  href?: string;
}

/** A library page: the top bar with its crumbs, the offline banner, the body, and the foot's status and keys. */
export function Page(p: {
  theme: "light" | "dark";
  phone: boolean;
  crumbs: Crumb[];
  loads: Array<Loaded<unknown>>;
  keys?: Array<[string, string]>;
  /** @deprecated Focus has no top bar: put search and filters in the screen's own .ap-tools row. Ignored. */
  tools?: ComponentChildren;
  children: ComponentChildren;
  onKey?: (e: KeyboardEvent) => void;
}) {
  const now = useNow(5000);
  // Inside a host the foot isn't a bar at the window's bottom but a line straight under the content: keep only the
  // key hints, quietly, with no rule and no "Updated" (the host shows its own chrome; offline still has its banner).
  const hosted = useContext(Hosted);
  const offline = p.loads.find((l) => l.offline)?.offline;
  const loading = p.loads.some((l) => l.loading);
  const ats = p.loads.map((l) => l.at).filter((x): x is number => !!x);
  const at = ats.length ? Math.min(...ats) : undefined;
  const ago = !at ? "" : now - at < 5000 ? "just now" : `${fmtDur(now - at)} ago`;
  const status = offline ? `Offline · last data ${at ? fmtClock(at) : "none"}` : loading ? (at ? `Refreshing · showing ${fmtClockS(at)}` : "Loading…") : at ? `Updated ${ago}` : "";
  const retry = () => p.loads.forEach((l) => l.reload());
  // The page's body takes focus on arrival, so the arrow keys scroll it and Tab starts from it.
  // (Not when something in it already has focus: a dialog the page opened with, like Start on #/…/start.)
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLElement>(null);
  useEffect(() => {
    const at = deepActive();
    const el = body.current;
    if (!el || (at && root.current?.contains(at))) return;
    // no ring for focus the page gave itself: it shows when Tab brings focus here
    el.dataset.quiet = "";
    el.addEventListener("blur", () => delete el.dataset.quiet, { once: true });
    el.focus({ preventScroll: true });
  }, []);
  // The back row stays put above the body: once the body has scrolled, a line under the row says what it slides under.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const look = () => setScrolled(el.scrollTop > 0);
    el.addEventListener("scroll", look, { passive: true });
    look();
    return () => el.removeEventListener("scroll", look);
  }, []);
  return (
    <div class={`ge page${p.phone ? " phone" : ""}`} data-theme={p.theme} ref={root} onKeyDown={p.onKey}>
      {/* Focus: no top bar. The shell's rail says the section; a nested page (a workflow, its start) gets a back
          row; each screen draws its own .ap-head (h1, meta, primary action) and .ap-tools (chips, search). */}
      {p.crumbs.length > 1 && (
        <nav class={scrolled ? "ap-crumbs scrolled" : "ap-crumbs"} aria-label="Where you are">
          {p.crumbs.map((c, i) => (
            <Fragment key={i}>
              {i > 0 && <span class="sep">/</span>}
              {c.href && i < p.crumbs.length - 1 ? (
                <a class="ap-link" href={c.href}>
                  {c.label}
                </a>
              ) : (
                <span aria-current="page">{c.label}</span>
              )}
            </Fragment>
          ))}
        </nav>
      )}
      {offline ? (
        <div class="banner" role="status">
          <span class="dot" style={{ background: "var(--warn)" }} />
          <span>
            <b>{globalThis.navigator?.onLine === false ? "You're offline." : "Can't reach the engine."}</b>{" "}
            {at ? `Showing what was loaded at ${fmtClockS(at)}. ` : "Nothing loaded yet. "}Trying again every 10 s.
          </span>
          <button class="btn" onClick={retry}>
            Retry now
          </button>
        </div>
      ) : (
        <div />
      )}
      <main class="pbody" tabIndex={0} ref={body} aria-label={p.crumbs.at(-1)?.label}>
        {/* in the main landmark (axe's region), held at the top of the body as it scrolls */}
        {loading && <div class="progress" role="progressbar" aria-label="Refreshing" />}
        {p.children}
      </main>
      {!(hosted && !p.keys?.length) && (
        <footer class={hosted ? "foot foot-hosted" : "foot"}>
          {(p.keys ?? []).map(([k, what]) => (
            <span key={what}>
              <kbd>{k}</kbd> {what}
            </span>
          ))}
          <FootToast />
          {!hosted && (
            <span class="live">
              <span class="dot" style={{ background: offline ? "var(--warn)" : loading ? "var(--brand)" : "var(--idle)" }} />
              {status}
            </span>
          )}
        </footer>
      )}
    </div>
  );
}

/**
 * The loading, error and offline states for a page whose data hasn't come yet. Returns undefined once there's data,
 * so the page draws it (with an inline error over it when a refresh failed).
 */
export function Pending<T>({ load, what, skeleton }: { load: Loaded<T>; what: string; skeleton: ComponentChildren }) {
  if (load.data !== undefined) return null;
  if (load.offline) {
    return (
      <div class="state">
        <h2>Offline</h2>
        <p>No {what} saved on this device yet. They show as soon as the engine answers.</p>
      </div>
    );
  }
  if (load.error) return <ErrorState title={`Couldn't load the ${what}`} error={load.error} onRetry={load.reload} />;
  return <>{skeleton}</>;
}

/** A refresh that failed while older data shows. */
export function Stale<T>({ load }: { load: Loaded<T> }) {
  if (load.data === undefined || !load.error || load.offline) return null;
  return (
    <div class="stale">
      <InlineError error={load.error} onRetry={load.reload} />
    </div>
  );
}

export function SkelRows({ n = 6, cols = 4 }: { n?: number; cols?: number }) {
  return (
    <div class="tbl skel-tbl" aria-label="Loading">
      {Array.from({ length: n }, (_, i) => (
        <div class="tr" key={i}>
          {Array.from({ length: cols }, (_, j) => (
            <span key={j}>
              <div class="skel" style={{ width: `${j === 0 ? 50 + ((i * 37) % 35) : 30 + ((i * 13 + j * 7) % 40)}%` }} />
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------- icons: 16 px strokes in currentColor ----------

const I = (d: ComponentChildren) => (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {d}
  </svg>
);
export const icons = {
  runs: I(
    <>
      <path d="M3 4.5h7M3 9h12M3 13.5h5" />
      <circle cx="13" cy="4.5" r="1.5" />
      <circle cx="11" cy="13.5" r="1.5" />
    </>,
  ),
  workflows: I(
    <>
      <rect x="2" y="3" width="5" height="4" rx="1" />
      <rect x="11" y="11" width="5" height="4" rx="1" />
      <path d="M7 5h2.5a1.5 1.5 0 0 1 1.5 1.5v6.5" />
    </>,
  ),
  waiting: I(
    <>
      <circle cx="9" cy="9" r="6.5" />
      <path d="M9 5.5V9l2.5 1.5" />
    </>,
  ),
  types: I(
    <>
      <rect x="2.5" y="2.5" width="5.5" height="5.5" rx="1" />
      <rect x="10" y="2.5" width="5.5" height="5.5" rx="1" />
      <rect x="2.5" y="10" width="5.5" height="5.5" rx="1" />
      <rect x="10" y="10" width="5.5" height="5.5" rx="1" />
    </>,
  ),
  settings: I(
    <>
      <path d="M3 5h7M13 5h2M3 13h2M8 13h7" />
      <circle cx="11.5" cy="5" r="1.5" />
      <circle cx="6.5" cy="13" r="1.5" />
    </>,
  ),
};
