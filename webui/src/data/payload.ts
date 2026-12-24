/**
 * Payloads that ship as inert text instead of as JavaScript.
 *
 * Two things in this app are base64 data that most sessions never touch: the
 * fourteen non-English dictionaries (215,008 B) and the three non-Latin font
 * subsets (152,328 B). As `export const` strings they were part of the script:
 * the JS tokenizer had to scan every byte at startup, and a coverage audit
 * counted all of it as JavaScript that loaded and never ran - which is exactly
 * what "Reduce unused JavaScript" reports.
 *
 * They now live in the document as `<script type="application/json">` islands.
 * Browsers do not parse those as code, so nothing scans them until they are
 * asked for: `src/i18n/index.ts` on a language change, `src/data/fonts.ts` when
 * a locale needs a subset. The bytes in the file are the same; the work at
 * startup is not.
 *
 * Tests and SSR run without a DOM, so a `__AK3_PAYLOAD__` global of raw JSON
 * strings is honoured first. An absent island is not an error - the callers
 * fall back to English, and every label still renders.
 */

/** One non-Latin subset, as `tools/fetch-fonts.mjs` wrote it. */
export interface FacePayload {
  family: string;
  weight: string;
  range: string;
  /** base64 woff2, no `data:` prefix. */
  data: string;
}

export const LOCALES_ISLAND = "ak3-locales";
export const FACES_ISLAND = "ak3-faces";

const parsed = new Map<string, unknown>();

/** The raw JSON text for an island: global first, then the document. */
function rawIsland(id: string): string {
  const bridge = (globalThis as Record<string, unknown>).__AK3_PAYLOAD__ as
    | Record<string, string>
    | undefined;
  const bridged = bridge?.[id];
  if (typeof bridged === "string" && bridged.length > 0) return bridged;
  if (typeof document === "undefined" || typeof document.getElementById !== "function") {
    return "";
  }
  return document.getElementById(id)?.textContent ?? "";
}

function island<T>(id: string, fallback: T, failLabel: string): T {
  const cached = parsed.get(id);
  if (cached !== undefined) return cached as T;
  const raw = rawIsland(id);
  if (raw.trim() === "") {
    parsed.set(id, fallback);
    return fallback;
  }
  try {
    const value = JSON.parse(raw) as T;
    parsed.set(id, value);
    return value;
  } catch (err) {
    // A damaged island must not take the UI down with it: say which one, then
    // carry on with the fallback.
    console.error(`[ak3-sync/i18n] the ${failLabel} payload is unreadable; using the fallback:`, err);
    parsed.set(id, fallback);
    return fallback;
  }
}

/** `{ "es": "<base64 gzip>", ... }`, or `{}` when there is no island. */
export function localePayload(): Record<string, string> {
  return island<Record<string, string>>(
    LOCALES_ISLAND,
    {},
    "translation"
  );
}

/** `{ "Inter:cyrillic": { ... }, ... }`, or `{}`. */
export function facePayload(): Record<string, FacePayload> {
  return island<Record<string, FacePayload>>(FACES_ISLAND, {}, "font");
}

/** Exposed for tests: forget what was parsed, so a later call re-reads. */
export function resetPayloadCache(): void {
  parsed.clear();
}
