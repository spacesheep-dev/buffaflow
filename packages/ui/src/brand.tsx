// The brand, in one place: the mark (the buffalo), the word and the favicon. The art is the mascot's own files, unchanged:
// assets/buffalo.svg (the bar), assets/buffaflow-wordmark.svg (the word, inline so it takes the text colour),
// assets/buffalo-favicon.svg, and public/buffalo-192.png and -512.png (the app icons, named
// in index.html and public/manifest.json). Brand colours are the --bf-brand-* tokens in focus.css; no screen draws a
// logo or a brand colour of its own.
import buffaloSvg from "./assets/buffalo.svg?raw";
import faviconSvg from "./assets/buffalo-favicon.svg?raw";
import wordmarkSvg from "./assets/buffaflow-wordmark.svg?raw";

export const BRAND_NAME = "Buffaflow";
const dataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;
export const BRAND_ICON = dataUrl(buffaloSvg);
export const BRAND_FAVICON = dataUrl(faviconSvg);

/** The mark, with the wordmark beside it unless `word` is false. The buffalo is decorative; the wordmark is named. */
export function BrandMark({ word = true }: { word?: boolean }) {
  return (
    <span class="bf-mark">
      <img src={BRAND_ICON} alt="" />
      {word && <span class="bf-word" role="img" aria-label={BRAND_NAME} dangerouslySetInnerHTML={{ __html: wordmarkSvg }} />}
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
