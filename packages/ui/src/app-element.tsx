// <graph-engine-app base-url="https://engine.example" theme="auto|light|dark">
// The library's whole UI as one element: runs, workflows, waiting steps, node types and settings, routed by the
// page's hash (#/runs/<run>, #/workflows/<id>, #/waiting, #/node-types, #/settings). Styles live in its shadow root.
import { render } from "preact";
import { Client } from "./api.ts";
import { PHONE_MAX } from "./element.tsx";
import { graphCss } from "./graph-view.ts";
import { parseRoute, Shell } from "./shell.tsx";
import css from "./styles.css?inline";

export class GraphEngineApp extends HTMLElement {
  static observedAttributes = ["base-url", "theme"];
  private root?: ShadowRoot;
  private client?: Client;
  private phone = false;
  private ro?: ResizeObserver;
  private mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  private onChange = () => this.update();

  connectedCallback(): void {
    if (!this.root) {
      this.root = this.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = css + graphCss;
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
    this.mq?.addEventListener("change", this.onChange);
    addEventListener("hashchange", this.onChange);
    this.update();
  }

  disconnectedCallback(): void {
    this.ro?.disconnect();
    this.mq?.removeEventListener("change", this.onChange);
    removeEventListener("hashchange", this.onChange);
    if (this.root) render(null, this.root);
  }

  attributeChangedCallback(name: string): void {
    if (name === "base-url") this.client = undefined;
    if (this.root) this.update();
  }

  private go = (hash: string, replace = false): void => {
    if (location.hash === hash) return;
    if (replace) {
      history.replaceState(null, "", hash);
      // Not now: this comes from a page's effect, mid-commit, and a top-level render() inside Preact's commit mounted
      // a second copy of the runs screen.
      queueMicrotask(() => this.update());
    } else location.hash = hash;
  };

  private update(): void {
    if (!this.root) return;
    const base = this.getAttribute("base-url") ?? location.origin;
    this.client ??= new Client(new URL(base, location.href).href);
    const t = this.getAttribute("theme") ?? "auto";
    const theme = t === "dark" || (t === "auto" && this.mq?.matches) ? "dark" : "light";
    render(<Shell key={this.client.base} client={this.client} theme={theme} phone={this.phone} route={parseRoute(location.hash)} go={this.go} />, this.root);
  }
}

if (!customElements.get("graph-engine-app")) customElements.define("graph-engine-app", GraphEngineApp);
