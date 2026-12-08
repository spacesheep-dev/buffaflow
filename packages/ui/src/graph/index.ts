// The graph canvas, for the pages that mount it. It must sit inside `.ge` (it uses the tokens in styles.css and
// focus.css) in a parent that has a height, with `graphCss` in the same shadow root, after both.
import type { Graph, GraphProblem } from "@buffaflow/core";
import css from "./graph.css?inline";

export { GraphCanvas, NODE_TYPE_DRAG, type GraphCanvasProps, type GraphMode } from "./canvas.tsx";
export { autoLayout } from "./layout.ts";
export { seenPaths, type Seen } from "./edit.ts";

/** The canvas's styles: append to the shadow root's <style>, after styles.css and focus.css. */
export const graphCss: string = css;

/** An `onSave` that does PUT /v1/workflows/:id and gives back the problems the server found. Throws when it isn't saved. */
export function putWorkflow(baseUrl: string, id: string): (graph: Graph) => Promise<GraphProblem[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/v1/workflows/${encodeURIComponent(id)}`;
  return async (graph) => {
    let res: Response;
    try {
      res = await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ graph }) });
    } catch {
      throw new Error("no answer from the server");
    }
    const json = (await res.json().catch(() => null)) as { problems?: GraphProblem[]; error?: { message?: string } } | null;
    if (!res.ok) throw new Error(json?.error?.message ?? `the server said ${res.status}`);
    return json?.problems ?? [];
  };
}
