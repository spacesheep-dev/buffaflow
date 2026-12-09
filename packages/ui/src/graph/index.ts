// The graph canvas, for the pages that mount it. It must sit inside `.ge` (it uses the tokens in styles.css and
// focus.css) in a parent that has a height, with `graphCss` in the same shadow root, after both.
import css from "./graph.css?inline";

export { GraphCanvas, NODE_TYPE_DRAG, type GraphCanvasProps, type GraphMode } from "./canvas.tsx";
export { autoLayout } from "./layout.ts";
export { seenPaths, type Seen } from "./edit.ts";

/** The canvas's styles: append to the shadow root's <style>, after styles.css and focus.css. */
export const graphCss: string = css;
