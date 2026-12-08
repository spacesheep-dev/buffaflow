// The brand, in one place: the mark (the buffalo), the word and the favicon. The final icon and brand kit replace the
// files in assets/ and the --bf-brand-* tokens in focus.css; no screen draws a logo or a brand colour of its own.
import buffaloSvg from "./assets/buffalo-icon.svg?raw";
import faviconSvg from "./assets/buffalo-favicon.svg?raw";

export const BRAND_NAME = "Buffaflow";
const dataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;
export const BRAND_ICON = dataUrl(buffaloSvg);
export const BRAND_FAVICON = dataUrl(faviconSvg);

/** The mark, with the word beside it unless `word` is false. Decorative: the word (or the page) names it. */
export function BrandMark({ word = true }: { word?: boolean }) {
  return (
    <span class="bf-mark">
      <img src={BRAND_ICON} alt="" />
      {word && <span class="bf-word">{BRAND_NAME}</span>}
    </span>
  );
}

/** Puts the favicon on the page, once (the standalone app; a host page keeps its own). */
export function useFavicon(): void {
  if (typeof document === "undefined" || document.querySelector("link[rel=icon][data-bf]")) return;
  const link = document.createElement("link");
  link.rel = "icon";
  link.type = "image/svg+xml";
  link.href = BRAND_FAVICON;
  link.dataset.bf = "";
  document.head.append(link);
}
