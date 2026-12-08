import { createContext } from "preact";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";

/** How long a toast stays. */
export const TOAST_MS = 4000;
/** A move this soon after a toast is the action's own (Start opens the run it started): the toast goes with it. */
const OWN_MOVE_MS = 800;

export type Toast = { text: string; bad?: boolean; at: number };

/**
 * Where a toast shows. A screen's foot strip (FootToast) takes it while that strip is on screen: space kept for it, so
 * it never covers a card or a panel. With none, the shell shows it as a pill at the bottom centre of the viewport.
 */
export const ToastSlot = createContext<{ toast?: Toast; claim: () => () => void }>({ claim: () => () => {} });

/**
 * The shell's one toast: gone after TOAST_MS, or at the next move to another screen, so it never carries into the next
 * page or another editor. `where` is the screen (any string that changes when it does). `slots`: how many feet are
 * showing it.
 */
export function useToast(where: string): { toast: Toast | undefined; say: (text: string, bad?: boolean) => void; slot: { toast?: Toast; claim: () => () => void }; slots: number } {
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
  const [slots, setSlots] = useState(0);
  const claim = useCallback(() => {
    setSlots((n) => n + 1);
    return () => setSlots((n) => n - 1);
  }, []);
  const slot = useMemo(() => ({ ...(toast ? { toast } : {}), claim }), [toast, claim]);
  return { toast, say, slot, slots };
}

/** The toast in a screen's foot strip, while the strip is on screen. Hidden from screen readers: the shell's live region says it. */
export function FootToast() {
  const { toast, claim } = useContext(ToastSlot);
  const at = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = at.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let free: (() => void) | undefined;
    const io = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting && !free) free = claim();
      else if (!e?.isIntersecting && free) (free(), (free = undefined));
    });
    io.observe(el);
    return () => (io.disconnect(), free?.());
  }, [claim]);
  return (
    <span ref={at} class={`foot-toast${toast?.bad ? " bad" : ""}`} aria-hidden="true">
      {toast?.text ?? ""}
    </span>
  );
}
