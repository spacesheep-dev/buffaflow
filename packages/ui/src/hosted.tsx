// Inside a host's own chrome (chrome="none"), the host's page owns the one h1 ("Workflows · <space>"): each screen's
// title is then an h2 under it. Standalone, the screen's title is the page's h1.
import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";

export const Hosted = createContext(false);

/** A screen's title: h1 standalone, h2 inside a host. Styled the same either way (.ap-title). */
export function ScreenTitle({ children }: { children: ComponentChildren }) {
  const Tag = useContext(Hosted) ? "h2" : "h1";
  return <Tag class="ap-title">{children}</Tag>;
}
