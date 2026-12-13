// The whole app: a left nav (a tab bar on a phone) with Runs, Workflows, Waiting on you, Node types and Settings,
// routed by the URL's hash so every screen has a link.
import { lazy, Suspense } from "preact/compat";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { WorkflowSummary } from "@buffaflow/core";
import type { Client } from "./api.ts";
import { App } from "./app.tsx";
import { useLoad } from "./library.tsx";
import { BrandMark, useFavicon } from "./brand.tsx";
import { Hosted } from "./hosted.tsx";
import { workflowNames } from "./model.ts";
import { ToastSlot, useToast } from "./toast.tsx";
import { WaitingPage } from "./waiting.tsx";

// The runs screen is the landing page: the library's screens (the workflow list and editor, the node catalogue,
// settings) are their own chunks, fetched on first visit.
const WorkflowsPage = lazy(() => import("./workflows.tsx").then((m) => m.WorkflowsPage));
const WorkflowPage = lazy(() => import("./workflows.tsx").then((m) => m.WorkflowPage));
const NodeTypesPage = lazy(() => import("./catalogue.tsx").then((m) => m.NodeTypesPage));
const SettingsPage = lazy(() => import("./catalogue.tsx").then((m) => m.SettingsPage));

export type Route =
  | { page: "runs"; run?: string; workflow?: string }
  | { page: "workflows" }
  | { page: "workflow"; id: string; start: boolean; fresh?: boolean; name?: string }
  | { page: "waiting" }
  | { page: "node-types" }
  | { page: "settings" };

/** "#/workflows/release/start" -> {page: "workflow", id: "release", start: true}; "#/workflows/x?new&name=X" is a new
 *  one, not saved yet (fresh), with the name typed for it. Unknown: the runs. */
export function parseRoute(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(query);
  switch (parts[0]) {
    case "workflows":
      return parts[1]
        ? { page: "workflow", id: parts[1], start: parts[2] === "start", ...(q.has("new") ? { fresh: true, ...(q.get("name") ? { name: q.get("name")! } : {}) } : {}) }
        : { page: "workflows" };
    case "waiting":
      return { page: "waiting" };
    case "node-types":
      return { page: "node-types" };
    case "settings":
      return { page: "settings" };
    default:
      return { page: "runs", ...(parts[1] ? { run: parts[1] } : {}), ...(q.get("workflow") ? { workflow: q.get("workflow")! } : {}) };
  }
}

/** The sections a host with no library (the Worker, behind Spacesheep) has nothing for. */
const LIBRARY_PAGES = new Set<Route["page"]>(["workflows", "workflow", "node-types", "settings"]);

/** The rail's icons, drawn as on the every-view page: 24-unit strokes in currentColor. */
const RAIL_ICONS = {
  runs: <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M10 8.5l5 3.5-5 3.5z" /></svg>,
  workflows: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="7" height="6" rx="1.5" /><rect x="14" y="14" width="7" height="6" rx="1.5" /><path d="M10 7h3a2 2 0 0 1 2 2v5" /></svg>,
  waiting: <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8" /><path d="M12 9v4l3 2M9 2h6" /></svg>,
  types: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="8" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /><path d="M17 13v8M13 17h8" /></svg>,
  settings: <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" /></svg>,
};

const NAV: Array<{ page: Route["page"]; href: string; label: string; icon: preact.JSX.Element; key: string }> = [
  { page: "runs", href: "#/runs", label: "Runs", icon: RAIL_ICONS.runs, key: "1" },
  { page: "workflows", href: "#/workflows", label: "Workflows", icon: RAIL_ICONS.workflows, key: "2" },
  { page: "waiting", href: "#/waiting", label: "Waiting", icon: RAIL_ICONS.waiting, key: "3" },
  { page: "node-types", href: "#/node-types", label: "Types", icon: RAIL_ICONS.types, key: "4" },
  { page: "settings", href: "#/settings", label: "Settings", icon: RAIL_ICONS.settings, key: "5" },
];

export interface ShellProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
  /** The standalone app's bar (the buffalo and the word). Off inside a host with its own chrome. */
  bar?: boolean;
  /** The left nav (a tab bar on a phone) and the 1-5 keys. Off inside a host that has its own nav. */
  rail?: boolean;
  /** Routing by the host: the route ("/workflows/release") comes from here, and a move goes to navigate(), never
   *  to location. Unset: the page's hash. */
  route?: string;
  navigate?: (route: string, replace: boolean) => void;
  /** Tells the host what it may show in its own chrome: the waiting count, and the screen's title. */
  emit?: (name: "waiting" | "title", detail: object) => void;
}

/**
 * The route lives here, in state, following the hash: a page changes it with go() (replace: no new history entry),
 * the back button with hashchange. Not a top-level render() per change: one started from inside a page's effect,
 * during Preact's commit, mounted a second runs screen, and the two then pulled the URL between their two runs.
 */
export function Shell({ client, theme, phone, bar = true, rail = true, route: hostRoute, navigate, emit }: ShellProps) {
  const [hashRoute, setRoute] = useState<Route>(() => parseRoute(location.hash));
  const route = useMemo(() => (navigate ? parseRoute(hostRoute ?? "") : hashRoute), [navigate, hostRoute, hashRoute]);
  useEffect(() => {
    if (navigate) return;
    const follow = () => setRoute(parseRoute(location.hash));
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);
  const go = useCallback((hash: string, replace = false) => {
    if (navigate) return navigate(hash.replace(/^#/, ""), replace);
    if (location.hash === hash) return;
    if (replace) {
      history.replaceState(null, "", hash);
      setRoute(parseRoute(hash));
    } else location.hash = hash;
  }, [navigate]);
  const { toast, say, slot, slots } = useToast(JSON.stringify(route));
  // a foot strip on screen shows it (phones hide the foot); else the pill at the bottom centre
  const inFoot = slots > 0 && !phone;
  // shared by the workflow page, the run's graph tab, Waiting on you and the catalogue
  const types = useLoad(client, "node-types", () => client.nodeTypes(), 120_000);
  // no library (LibraryService unimplemented): Workflows, Node types and Settings go, and so does Start a run with them
  const library = useLoad(client, "has-library", () => client.hasLibrary(), 120_000);
  const noLibrary = library.data === false;
  // Runs, Run and Waiting on you call a workflow by its name: the library's list, as last loaded (hasLibrary loads it,
  // and so does the Workflows page), read again on each move. No library, or no name: the id, as before.
  const names = useMemo(
    () => (noLibrary ? undefined : workflowNames(client.cached<WorkflowSummary[]>("workflows")?.data)),
    [client, noLibrary, library.at, JSON.stringify(route)],
  );
  const nav = useMemo(() => (noLibrary ? NAV.filter((n) => !LIBRARY_PAGES.has(n.page)) : NAV), [noLibrary]);
  useEffect(() => {
    if (noLibrary && LIBRARY_PAGES.has(route.page)) go("#/runs", true);
  }, [noLibrary, route.page]);
  // the nav's count: one small read, every 20 s
  const waiting = useLoad(client, "waiting-count", () => client.waitingCount(), 20_000);

  const section = route.page === "workflow" ? "workflows" : route.page;
  const props = { client, theme, phone, go, say };

  // 1-5 jump between sections, when no field has the keys
  useEffect(() => {
    if (!rail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.composedPath()[0] as HTMLElement | undefined;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (t?.closest?.(".dialog")) return;
      const n = nav.find((x) => x.key === e.key);
      if (n) {
        go(n.href);
        e.preventDefault();
      }
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [go, nav, rail]);

  const page = useMemo(() => {
    switch (route.page) {
      case "workflows":
        return <WorkflowsPage {...props} hosted={!rail} />;
      case "workflow":
        return <WorkflowPage key={route.id} {...props} id={route.id} start={route.start} fresh={route.fresh} freshName={route.name} types={types} />;
      case "waiting":
        return <WaitingPage {...props} types={types} names={names} />;
      case "node-types":
        return <NodeTypesPage {...props} types={types} />;
      case "settings":
        return <SettingsPage {...props} />;
      default:
        return (
          <App
            key={route.workflow ?? ""}
            client={client}
            theme={theme}
            phone={phone}
            run={route.run}
            workflow={route.workflow}
            types={types.data}
            names={names}
            inShell
            onRoute={(id) => go(id ? `#/runs/${encodeURIComponent(id)}` : "#/runs", true)}
          />
        );
    }
    // the runs screen keeps its state as the run changes (it follows `run`): only a new workflow filter remounts it
  }, [JSON.stringify(route), theme, phone, client, types.data, rail, names]);

  if (bar) useFavicon();
  const label = nav.find((n) => n.page === section)?.label ?? "Runs";
  useEffect(() => emit?.("waiting", { count: waiting.data ?? 0 }), [emit, waiting.data]);
  const title = route.page === "workflow" ? route.id : route.page === "runs" && route.run ? route.run : label;
  useEffect(() => emit?.("title", { title, section: label }), [emit, title, label]);
  // routed by the host: the screens' own links ("#/workflows/x") go to navigate() too, unless a link's handler took it
  const onLink = (e: MouseEvent) => {
    const a = (e.composedPath() as HTMLElement[]).find((t) => t.tagName === "A") as HTMLAnchorElement | undefined;
    const href = a?.getAttribute("href");
    if (!navigate || !href?.startsWith("#/") || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    go(href);
  };
  return (
    <ToastSlot.Provider value={slot}>
    <div class={`ge shell bf${phone ? " phone" : ""}${rail ? "" : " no-rail"}`} data-theme={theme} onClick={onLink}>
      {bar && (
        <header class="bf-bar">
          <BrandMark />
          <span class="bf-crumb">{label}</span>
        </header>
      )}
      <div class="ap">
        {rail && (
          <nav class="ap-rail" aria-label="Buffaflow">
            {nav.map((n) => (
              <a key={n.page} href={n.href} aria-current={section === n.page ? "page" : undefined} aria-keyshortcuts={n.key}>
                {n.icon}
                <span>{n.label}</span>
                {n.page === "waiting" && !!waiting.data && (
                  <span class="ap-badge" aria-label={`${waiting.data} waiting`}>
                    {waiting.data}
                  </span>
              )}
            </a>
          ))}
        </nav>
        )}
        <div class="ap-main ap-fill shell-main">
          <Hosted.Provider value={!rail}>
            <Suspense fallback={<div class="ap-fill" aria-busy="true" />}>{page}</Suspense>
          </Hosted.Provider>
        </div>
      </div>
      {/* always there, so what lands in it is spoken: "Answered “Yes”", "Started a run" */}
      <div role="status" aria-live="polite">
        {toast && (inFoot ? <span class="sr">{toast.text}</span> : <div class={`toast${toast.bad ? " bad" : ""}`}>{toast.text}</div>)}
      </div>
    </div>
    </ToastSlot.Provider>
  );
}
