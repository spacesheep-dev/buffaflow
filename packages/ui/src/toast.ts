import { useCallback, useEffect, useRef, useState } from "preact/hooks";

/** How long a toast stays. */
export const TOAST_MS = 4000;
/** A move this soon after a toast is the action's own (Start opens the run it started): the toast goes with it. */
const OWN_MOVE_MS = 800;

export type Toast = { text: string; bad?: boolean; at: number };

/**
 * The shell's one toast: gone after TOAST_MS, or at the next move to another screen, so it never covers the next
 * page's fields or carries into another editor. `where` is the screen (any string that changes when it does).
 */
export function useToast(where: string): [Toast | undefined, (text: string, bad?: boolean) => void] {
  const [toast, setToast] = useState<Toast | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const say = useCallback((text: string, bad = false) => {
    clearTimeout(timer.current);
    setToast({ text, bad, at: Date.now() });
    timer.current = setTimeout(() => setToast(undefined), TOAST_MS);
  }, []);
  const seen = useRef(where);
  useEffect(() => {
    if (seen.current === where) return;
    seen.current = where;
    setToast((t) => (t && Date.now() - t.at > OWN_MOVE_MS ? undefined : t));
  }, [where]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [toast, say];
}
