// A dialog in the top layer: a native <dialog> opened with showModal(). It covers the whole window, not just this
// element's box, so inside a host (chrome="none") the host's header, rail and tabs are dimmed and inert too. The
// rest of the page can't be clicked or tabbed to while it's open; focus goes back where it was when it closes.
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { deepActive } from "./focus.ts";

export function Modal({ labelledBy, onClose, onKeyDown, children }: { labelledBy: string; onClose: () => void; onKeyDown?: (e: KeyboardEvent) => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d) return;
    const before = deepActive();
    if (!d.open) d.showModal();
    return () => {
      if (d.open) d.close();
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      class="scrim"
      ref={ref}
      aria-labelledby={labelledBy}
      // Esc: each dialog's own key handler closes it (and may ask first), so the browser's own close is held back
      onCancel={(e) => e.preventDefault()}
      // a click on the dim around the box, not in it
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </dialog>
  );
}
