// A node's icon: its integration's own mark (NodeTypeInfo.group), else one for its kind. GitHub and Slack are Simple
// Icons (CC0); Spacesheep's is its pixel sheep face (Spacesheep's assets/brand/sheep-face.ts), in its own colours on a
// light plate (graph.css .gn-ic.br.spacesheep); Sessionpipe's is its published mark, unmodified, the light or the dark
// file by theme (github.com/micmmakarov/sessionpipe, website/public/brand at 55a3d53). The kind icons are the design's.
import type { JSX } from "preact";
import type { VNode } from "./model.ts";

const line = (d: string) => <path d={d} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />;
const KIND: Record<string, JSX.Element> = {
  bolt: <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" fill="currentColor" />,
  ai: <path d="M8 1.5c.6 3.4 2.1 4.9 5.5 5.5-3.4.6-4.9 2.1-5.5 5.5-.6-3.4-2.1-4.9-5.5-5.5C5.9 6.4 7.4 4.9 8 1.5z" fill="currentColor" />,
  person: line("M10.6 5a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 1 1 5.2 0M2.8 14c.6-2.8 2.7-4.3 5.2-4.3s4.6 1.5 5.2 4.3"),
  step: line("M6 2 4.5 14M11.5 2 10 14M2.5 5.5h11M2 10.5h11"),
  for_each: line("M3 8a5 5 0 0 1 8.5-3.5M13 8a5 5 0 0 1-8.5 3.5M11.5 1.8v2.9H8.6M4.5 14.2v-2.9h2.9"),
  router: line("M2 8h4l3-4.5h5M6 8l3 4.5h5"),
  parallel: line("M2 8h4l3-4.5h5M6 8l3 4.5h5M6 8h8"),
  collect: line("M2.5 5.5 8 2.5l5.5 3L8 8.5zM2.5 8.5 8 11.5l5.5-3M2.5 11.5 8 14.5l5.5-3"),
  join: line("M2 3.5h5l3 4.5h4M2 12.5h5l3-4.5"),
  wait: line("M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 1 0 0-11M8 5.5V8l2 1.5"),
  text: line("M3 3.5h10M8 3.5v9.5"),
  box: line("M4.5 3.5h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z"),
};
const BRAND: Record<string, JSX.Element> = {
  github: (
    <svg viewBox="0 0 24 24">
      <path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  ),
  slack: (
    <svg viewBox="0 0 24 24">
      <path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z" />
      <path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z" />
      <path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z" />
      <path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" />
    </svg>
  ),
  sessionpipe: (
    <>
      {(["light", "dark"] as const).map((t) => (
        <svg key={t} class={`sp-${t}`} viewBox="0 0 64 64">
          <g fill="none" stroke-linecap="round" stroke-width="7">
            {["M9 47C20 47 19 32 29 32", "M9 32H29", "M9 17C20 17 19 32 29 32"].map((d) => <path key={d} d={d} stroke={t === "light" ? "#C4C4C0" : "#454545"} />)}
            <path d="M29 32H36" stroke={t === "light" ? "#141414" : "#DADADA"} />
          </g>
          <circle cx="51" cy="32" r="7.5" fill="#FF5A1F" />
        </svg>
      ))}
    </>
  ),
  spacesheep: (
    <svg viewBox="13.26 13.26 133.48 133.48">
      <path fill="#43434b" d="M28.48 42.52H71.98V27.89H86.61V42.52H131.52V71.77H116.89V117.48H101.24V146.74H57.35V117.48H43.11V71.77H28.48Z" />
      <path fill="#d58e9e" d="M57.35 13.26h14.63v29.26H57.35zM86.61 13.26h14.63v29.26H86.61zM71.98 117.48h14.63v14.63H71.98z" />
      <path fill="#ebeae6" d="M57.35 71.77h14.63v14.63H57.35zM86.61 71.77h14.63v14.63H86.61z" />
    </svg>
  ),
};

/** The integration a node's type belongs to, when its mark is one we draw. */
const brandOf = (n: Pick<VNode, "group">): string | undefined => {
  const b = n.group?.toLowerCase();
  return b && BRAND[b] ? b : undefined;
};

/** A node's icon in its tile (graph.css .gn-ic): `br` and the integration's name when it's a brand mark. */
export function NodeMark({ n }: { n: Pick<VNode, "kind" | "flow" | "type" | "group"> }) {
  const brand = brandOf(n);
  if (brand) return <span class={`gn-ic br ${brand}`}>{BRAND[brand]}</span>;
  const fam = n.type.split(".")[0];
  const kind = n.flow ?? (n.kind === "event" ? "bolt" : n.kind === "value" || n.kind === "state" ? (fam === "text" ? "text" : "box") : fam === "ai" ? "ai" : fam === "people" ? "person" : "step");
  return (
    <span class="gn-ic">
      <svg viewBox="0 0 16 16">{KIND[kind] ?? KIND.step}</svg>
    </span>
  );
}
