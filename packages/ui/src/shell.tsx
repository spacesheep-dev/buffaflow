// The whole app: a left nav (a tab bar on a phone) with Runs, Workflows, Waiting on you, Node types and Settings,
// routed by the URL's hash so every screen has a link.
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { Client } from "./api.ts";
import { App } from "./app.tsx";
import { NodeTypesPage, SettingsPage } from "./catalogue.tsx";
import { icons, useLoad } from "./library.tsx";
import { WaitingPage } from "./waiting.tsx";
import { WorkflowPage, WorkflowsPage } from "./workflows.tsx";

export type Route =
  | { page: "runs"; run?: string; workflow?: string }
  | { page: "workflows" }
  | { page: "workflow"; id: string; start: boolean }
  | { page: "waiting" }
  | { page: "node-types" }
  | { page: "settings" };

/** "#/workflows/release/start" -> {page: "workflow", id: "release", start: true}. Unknown: the runs. */
export function parseRoute(hash: string): Route {
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(query);
  switch (parts[0]) {
    case "workflows":
      return parts[1] ? { page: "workflow", id: parts[1], start: parts[2] === "start" } : { page: "workflows" };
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

const NAV: Array<{ page: Route["page"]; href: string; label: string; short?: string; icon: preact.JSX.Element; key: string }> = [
  { page: "runs", href: "#/runs", label: "Runs", icon: icons.runs, key: "1" },
  { page: "workflows", href: "#/workflows", label: "Workflows", icon: icons.workflows, key: "2" },
  { page: "waiting", href: "#/waiting", label: "Waiting on you", short: "Waiting", icon: icons.waiting, key: "3" },
  { page: "node-types", href: "#/node-types", label: "Node types", icon: icons.types, key: "4" },
  { page: "settings", href: "#/settings", label: "Settings", icon: icons.settings, key: "5" },
];

export interface ShellProps {
  client: Client;
  theme: "light" | "dark";
  phone: boolean;
}

/**
 * The route lives here, in state, following the hash: a page changes it with go() (replace: no new history entry),
 * the back button with hashchange. Not a top-level render() per change: one started from inside a page's effect,
 * during Preact's commit, mounted a second runs screen, and the two then pulled the URL between their two runs.
 */
export function Shell({ client, theme, phone }: ShellProps) {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const follow = () => setRoute(parseRoute(location.hash));
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);
  const go = useCallback((hash: string, replace = false) => {
    if (location.hash === hash) return;
    if (replace) {
      history.replaceState(null, "", hash);
      setRoute(parseRoute(hash));
    } else location.hash = hash;
  }, []);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | undefined>();
  const say = (text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast((t) => (t?.text === text ? undefined : t)), 3500);
  };
  // shared by the workflow page, the run's graph tab, Waiting on you and the catalogue
  const types = useLoad(client, "node-types", () => client.nodeTypes(), 120_000);
  // no library (LibraryService unimplemented): Workflows, Node types and Settings go, and so does Start a run with them
  const library = useLoad(client, "has-library", () => client.hasLibrary(), 120_000);
  const noLibrary = library.data === false;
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
  }, [go, nav]);

  const page = useMemo(() => {
    switch (route.page) {
      case "workflows":
        return <WorkflowsPage {...props} />;
      case "workflow":
        return <WorkflowPage key={route.id} {...props} id={route.id} start={route.start} types={types} />;
      case "waiting":
        return <WaitingPage {...props} types={types} />;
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
            inShell
            onRoute={(id) => go(id ? `#/runs/${encodeURIComponent(id)}` : "#/runs", true)}
          />
        );
    }
    // the runs screen keeps its state as the run changes (it follows `run`): only a new workflow filter remounts it
  }, [JSON.stringify(route), theme, phone, client, types.data]);

  return (
    <div class={`ge shell${phone ? " phone" : ""}`} data-theme={theme}>
      <nav class="nav" aria-label="Sections">
        <div class="nav-brand">
          <div class="logo">S</div>
          <span>Workflows</span>
        </div>
        {nav.map((n) => (
          <a key={n.page} class={`nav-i${section === n.page ? " on" : ""}`} href={n.href} aria-current={section === n.page ? "page" : undefined}>
            {n.icon}
            <span class="nl">{phone ? (n.short ?? n.label) : n.label}</span>
            {n.page === "waiting" && !!waiting.data && <b class="badge" aria-label={`${waiting.data} waiting`}>{waiting.data}</b>}
            {!phone && <kbd>{n.key}</kbd>}
          </a>
        ))}
      </nav>
      <div class="shell-main">{page}</div>
      {/* always there, so what lands in it is spoken: "Answered “Yes” on …", "Started …" */}
      <div role="status" aria-live="polite">
        {toast && <div class={`toast${toast.bad ? " bad" : ""}`}>{toast.text}</div>}
      </div>
    </div>
  );
}
