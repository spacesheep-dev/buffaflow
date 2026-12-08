// Whether a node type only reads or changes something outside the run (NodeTypeInfo.effect), as the canvas, its
// side panel, the editor's list of types and Node types show it. Only "changes" gets a mark: most types read, and a
// mark on every node would say nothing. "reads" is words alone, where there's room for them; unset says nothing.
import type { NodeTypeInfo } from "@buffaflow/core";

/** "Changes things in GitHub when it runs"; "" when it doesn't say it changes anything. */
export function effectSays(t: Pick<NodeTypeInfo, "effect" | "group"> | undefined): string {
  if (t?.effect === "changes") return `Changes things ${t.group ? `in ${t.group}` : "outside the run"} when it runs`;
  if (t?.effect === "reads") return `Only reads${t.group ? ` from ${t.group}` : ""}: changes nothing when it runs`;
  return "";
}

/** The mark for a type that changes things: a pencil on ink (graph.css .fx). Words beside it, or its label alone. */
export function EffectMark({ t, words }: { t: Pick<NodeTypeInfo, "effect" | "group"> | undefined; words?: string }) {
  if (t?.effect !== "changes") return null;
  const says = effectSays(t);
  const mark = (
    <svg class="fx-i" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M8.2 1.8l2 2L4.4 9.6l-2.7.7.7-2.7z" />
    </svg>
  );
  return words ? (
    <span class="fx-w" title={says}>
      <span class="fx">{mark}</span>
      {words}
    </span>
  ) : (
    <span class="fx" role="img" aria-label={says} title={says}>
      {mark}
    </span>
  );
}
