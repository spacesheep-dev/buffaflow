// Focus for dialogs and sheets: in on open, kept in while open (Tab and ⇧Tab go round), back where it was on close.
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect } from "preact/hooks";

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
 * Traps focus in `box` while it's mounted: `first` (or the first control) takes focus, Tab past the last control
 * comes back to the first and ⇧Tab before the first goes to the last. On unmount, focus goes back to what had it.
 * Esc is left to the dialog's own key handler, which closes it.
 */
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
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const list = focusables(el);
      if (!list.length) return void e.preventDefault();
      const at = deepActive();
      const i = at ? list.indexOf(at) : -1;
      if (e.shiftKey && (i <= 0 || !el.contains(at))) {
        e.preventDefault();
        list.at(-1)!.focus();
      } else if (!e.shiftKey && (i === list.length - 1 || i < 0)) {
        e.preventDefault();
        list[0]!.focus();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);
}
