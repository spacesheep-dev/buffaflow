// <buffaflow-app base-url="https://engine.example" theme="auto|light|dark">
// The library's whole UI as one element: runs, workflows, waiting steps, node types and settings, routed by the
// page's hash (#/runs/<run>, #/workflows/<id>, #/waiting, #/node-types, #/settings). Styles live in its shadow root.
import { render } from "preact";
import { Client } from "./api.ts";
import { PHONE_MAX } from "./element.tsx";
import { graphCss } from "./graph-view.ts";
import { Shell } from "./shell.tsx";
import css from "./styles.css?inline";
import focusCss from "./focus.css?inline";
import focusRuns from "./focus-runs.css?inline";
import focusLibrary from "./focus-library.css?inline";
import focusCatalogue from "./focus-catalogue.css?inline";

export class BuffaflowApp extends HTMLElement {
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
      style.textContent = css + focusCss + focusRuns + focusLibrary + focusCatalogue + graphCss;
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
    this.update();
  }

  disconnectedCallback(): void {
    this.ro?.disconnect();
    this.mq?.removeEventListener("change", this.onChange);
    if (this.root) render(null, this.root);
  }

  attributeChangedCallback(name: string): void {
    if (name === "base-url") this.client = undefined;
    if (this.root) this.update();
  }

  private update(): void {
    if (!this.root) return;
    const base = this.getAttribute("base-url") ?? location.origin;
    this.client ??= new Client(new URL(base, location.href).href);
    const t = this.getAttribute("theme") ?? "auto";
    const theme = t === "dark" || (t === "auto" && this.mq?.matches) ? "dark" : "light";
    // The shell follows the hash itself: this renders only when the theme, the width or an attribute changes.
    render(<Shell key={this.client.base} client={this.client} theme={theme} phone={this.phone} />, this.root);
  }
}

if (!customElements.get("buffaflow-app")) customElements.define("buffaflow-app", BuffaflowApp);
