// Inside a host's own chrome (chrome="none"), the host's page owns the one h1 ("Workflows · <space>"): each screen's
// title is then an h2 under it. Standalone, the screen's title is the page's h1.
//
// A section's own screen (Runs, Waiting on you, Workflows, Node types, Settings) is what the host's tabs already name,
// so inside a host its title is there for screen readers only. A run's or a workflow's title stays on screen.
import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";

export const Hosted = createContext(false);

/** A screen's title: h1 standalone, h2 inside a host. Styled the same either way (.ap-title). */
export function ScreenTitle({ children, section }: { children: ComponentChildren; section?: boolean }) {
  const hosted = useContext(Hosted);
  const Tag = hosted ? "h2" : "h1";
  return <Tag class={hosted && section ? "ap-title ap-title-hidden" : "ap-title"}>{children}</Tag>;
}
