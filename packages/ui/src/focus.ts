// Focus for dialogs and sheets: in on open, kept in while open (Tab and ⇧Tab go round), back where it was on close.
import type { RefObject } from "preact";
import { useLayoutEffect } from "preact/hooks";

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** What has focus now, inside shadow roots too. */
export function deepActive(root: Document | ShadowRoot = document): HTMLElement | null {
  let el = root.activeElement as HTMLElement | null;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
  return el;
}

/** The controls Tab can reach inside `box`, in order. */
export function focusables(box: HTMLElement): HTMLElement[] {
  return [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((e) => e.offsetParent !== null || e === deepActive());
}

/**
 * Keeps Tab inside `box`: past the last control comes back to the first, ⇧Tab before the first goes to the last.
 * Call it from the dialog's own key handler, so it runs on whatever element the dialog is now.
 */
export function trapTab(e: KeyboardEvent, box: HTMLElement | null): void {
  if (e.key !== "Tab" || !box) return;
  const list = focusables(box);
  if (!list.length) return void e.preventDefault();
  const at = deepActive();
  const i = at ? list.indexOf(at) : -1;
  if (e.shiftKey ? i <= 0 : i === list.length - 1 || i < 0) {
    e.preventDefault();
    (e.shiftKey ? list.at(-1)! : list[0]!).focus();
  }
}

/** Focus `first` (or the first control) when the dialog opens, and give it back to what had it when it closes. */
export function useFocusTrap(box: RefObject<HTMLElement | null>, first?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const before = deepActive();
    (first?.current ?? focusables(el)[0] ?? el).focus();
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
}
