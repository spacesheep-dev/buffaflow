// The engine's check of the graph being edited (CheckGraph in proto/buffaflow/v1/library.proto). It is asked about
// 300 ms after the last change, and the last answer stays on screen while the next is out, so the problems neither
// flicker nor wait behind a spinner. A failed ask (offline, the host down) keeps the last answer and says so, with Retry.
import type { Graph, GraphProblem } from "@buffaflow/core";
import { useEffect, useRef, useState } from "preact/hooks";

export const CHECK_AFTER_MS = 300;

export type CheckGraph = (graph: Graph) => Promise<GraphProblem[]>;

export interface GraphCheck {
  problems: GraphProblem[];
  /** The last ask failed: `problems` are from the answer before it. */
  failed: boolean;
  retry(): void;
}

// One list for "no check": a new [] each render would be a new answer each render to whoever listens (onProblems),
// and a listener that keeps it in state would render again, for ever.
const NONE: GraphProblem[] = [];

/** `check` unset: nothing is asked and there are no problems (a canvas with no engine behind it). */
export function useGraphCheck(graph: Graph, check: CheckGraph | undefined): GraphCheck {
  const [problems, setProblems] = useState<GraphProblem[]>([]);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  // A ref, so a caller's new function each render doesn't restart the wait.
  const ask = useRef(check);
  ask.current = check;
  useEffect(() => {
    if (!ask.current) return;
    let live = true; // an answer for a graph that has changed since is dropped: a newer ask is coming
    const t = setTimeout(() => {
      ask.current?.(graph).then(
        (p) => live && (setProblems(p), setFailed(false)),
        () => live && setFailed(true),
      );
    }, CHECK_AFTER_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [graph, !!check, tries]);
  return { problems: check ? problems : NONE, failed: !!check && failed, retry: () => setTries((n) => n + 1) };
}
