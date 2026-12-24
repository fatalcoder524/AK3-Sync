/**
 * Font faces loaded only when a language needs them.
 *
 * Every `@font-face` in a stylesheet is parsed and matched at first paint, even
 * the ones no glyph on the page can use. Six inlined subsets meant ~295 KB of
 * base64 in the stylesheet for a page that renders Latin text - Lighthouse
 * calls that "unused CSS" and it is right: the work is real, the bytes are
 * real, and only the Cyrillic and Vietnamese half is conditional.
 *
 * So the Latin faces live in `src/fonts.css` (always needed) and the rest ship
 * as inert JSON in the `ak3-faces` island, injected as one `<style>` the first
 * time a language that can use them is selected. Still zero network requests -
 * the data ships in the file either way - but first paint only pays for Latin,
 * and the cyrillic/vietnamese bytes are not treated as JavaScript at all.
 */
import { facePayload, type FacePayload } from "./payload";

/** Subsets beyond Latin that a locale can actually display. */
const LOCALE_SUBSETS: Record<string, readonly string[]> = {
  // ł ą ę ś ż ź ć ń · ğ ş ı İ · ǎ ơ ư đ
  pl: ["latin-ext"],
  tr: ["latin-ext"],
  vi: ["latin-ext", "vietnamese"],
  // Cyrillic proper; cyrillic-ext is historic-script only and is not shipped.
  ru: ["cyrillic"],
  uk: ["cyrillic"],
};

const STYLE_ID = "ak3sync-fonts";
const injected = new Set<string>();

/** Which extra subsets `locale` needs, ignoring the ones already injected. */
export function subsetsForLocale(locale: string): string[] {
  const base = String(locale ?? "")
    .toLowerCase()
    .split("-")[0];
  return [...(LOCALE_SUBSETS[base] ?? [])];
}

/** Exposed for tests and for the storage report. */
export function injectedSubsets(): string[] {
  return [...injected];
}

function ruleFor(face: FacePayload): string {
  return [
    "@font-face {",
    `  font-family: "${face.family}";`,
    "  font-style: normal;",
    `  font-weight: ${face.weight};`,
    "  font-display: swap;",
    `  src: url(data:font/woff2;base64,${face.data}) format("woff2");`,
    `  unicode-range: ${face.range};`,
    "}",
  ].join("\n");
}

/**
 * Add the faces this language needs. Safe to call on every language change and
 * with no DOM at all (tests, SSR): nothing throws, nothing is injected twice.
 */
export function ensureFontFaces(locale: string): void {
  const needed = subsetsForLocale(locale).filter((subset) => !injected.has(subset));
  if (needed.length === 0) return;
  if (typeof document === "undefined" || !document.head) return;

  const rules: string[] = [];
  for (const subset of needed) {
    const face = facePayload()[`Inter:${subset}`];
    if (!face) continue;
    injected.add(subset);
    rules.push(ruleFor(face));
  }
  if (rules.length === 0) return;

  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = `${style.textContent ?? ""}\n${rules.join("\n")}`;
  console.info(`[ak3-sync/fonts] added ${needed.join(", ")} for "${locale}"`);
}
