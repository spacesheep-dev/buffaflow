// <graph-runs base-url="https://engine.example" theme="auto|light|dark" run="run_…" routing="hash">
// The runs inspector as a custom element, so Spacesheep (or any page) can mount it. Styles live in its shadow root.
import { render } from "preact";
import { Client } from "./api.ts";
import { App } from "./app.tsx";
import { graphCss } from "./graph-view.ts";
import css from "./styles.css?inline";
import focusCss from "./focus.css?inline";
import focusRuns from "./focus-runs.css?inline";

/** Below this width the element uses the phone layout: one screen at a time, rows stacked. */
export const PHONE_MAX = 720;

export class GraphRuns extends HTMLElement {
  static observedAttributes = ["base-url", "theme", "run"];
  private root?: ShadowRoot;
  private client?: Client;
  private phone = false;
  private ro?: ResizeObserver;
  private mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  private onScheme = () => this.update();

  connectedCallback(): void {
    if (!this.root) {
      this.root = this.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = css + focusCss + focusRuns + graphCss;
      this.root.append(style);
    }
    this.ro = new ResizeObserver(() => {
      const phone = this.clientWidth > 0 && this.clientWidth <= PHONE_MAX;
      if (phone !== this.phone) {
        this.phone = phone;
        this.update();
      }
    });
    this.ro.observe(this);
    this.phone = this.clientWidth > 0 && this.clientWidth <= PHONE_MAX;
    this.mq?.addEventListener("change", this.onScheme);
    if (this.getAttribute("routing") === "hash") addEventListener("hashchange", this.onHash);
    this.update();
  }

  disconnectedCallback(): void {
    this.ro?.disconnect();
    this.mq?.removeEventListener("change", this.onScheme);
    removeEventListener("hashchange", this.onHash);
    if (this.root) render(null, this.root);
  }

  attributeChangedCallback(name: string): void {
    if (name === "base-url") this.client = undefined;
    if (this.root) this.update();
  }

  private onHash = () => this.update(true);

  private hashRun(): string | undefined {
    const m = /^#\/runs\/([^/?#]+)/.exec(location.hash);
    return m ? decodeURIComponent(m[1]!) : undefined;
  }

  private update(remount = false): void {
    if (!this.root) return;
    const base = this.getAttribute("base-url") ?? location.origin;
    this.client ??= new Client(new URL(base, location.href).href);
    const t = this.getAttribute("theme") ?? "auto";
    const theme = t === "dark" || (t === "auto" && this.mq?.matches) ? "dark" : "light";
    this.dataset.theme = theme; // the tokens are on :host, light or dark
    const hash = this.getAttribute("routing") === "hash";
    const run = (hash ? this.hashRun() : undefined) ?? this.getAttribute("run") ?? undefined;
    const app = (
      <App
        key={`${this.client.base}|${remount ? run : ""}`}
        client={this.client}
        theme={theme}
        phone={this.phone}
        run={run}
        onRoute={(id) => {
          this.dispatchEvent(new CustomEvent("graph-runs:open", { detail: { run: id }, bubbles: true, composed: true }));
          if (!hash) return;
          const want = id ? `#/runs/${encodeURIComponent(id)}` : "#/";
          if (location.hash !== want) history.replaceState(null, "", want);
        }}
      />
    );
    render(app, this.root);
  }
}

if (!customElements.get("graph-runs")) customElements.define("graph-runs", GraphRuns);
