/**
 * Error-message translation.
 *
 * The data layer (`github.ts`, `downloads.ts`, `ksuDownload.ts`, ...) throws with
 * English text because it has no access to the translator, and that text ends
 * up in a toast. Rather than thread `t` through every fetch call, we map the
 * known messages back to dictionary keys at the UI boundary.
 *
 * Anything unrecognised is passed through untouched: raw shell output, errno
 * numbers and IndexedDB internals are diagnostic, and inventing a translation
 * for them would hide what actually happened.
 */
import type { MessageKey } from "./locales/en";
import type { Translate } from "./index";

const EXACT: Record<string, MessageKey> = {
  "Network error - check your connection and retry.": "error.network",
  "Bad credentials (401) - check the GitHub API key.": "error.badCredentials",
  "GitHub rate limit reached (60/hr without an API key). Add a key in Settings or retry later.":
    "error.rateLimited",
  "Forbidden (403) - the token can't read this. Private repos need the `repo` scope (CI also needs Actions: read).":
    "error.forbiddenToken",
  "Forbidden (403) - add a GitHub API key to read this repository.": "error.forbiddenNoToken",
  "Not found (404) - check owner/repo, or this private repo isn't visible to the token (needs `repo` scope).":
    "error.notFoundToken",
  "Not found (404) - check owner/repo, or it may be private (add an API key with `repo` scope).":
    "error.notFoundNoToken",
  "Gone (410) - this artifact has expired.": "error.gone",
  "No download URL for this file.": "error.noDownloadUrl",
  "Downloaded, but saving to storage failed (quota or permissions).": "error.saveFailed",
  "Download timed out.": "error.downloadTimedOut",
  "Download failed on device.": "error.downloadDevice",
  "Simulated download could not be saved (storage quota or permissions).":
    "error.simulatedSaveFailed",
  "Shell downloads require a KernelSU WebView (window.ksu.exec).": "error.requiresKsuWebView",
  "Requires Chrome / Android WebView 109+.": "error.requiresNewWebView",
  "Storage is not available.": "install.storageUnavailable",
  "Download cancelled": "toast.downloadCancelled",
  "Download cancelled.": "toast.downloadCancelled",
  "Blocked by the WebView (CORS): github.com does not allow cross-origin downloads. Switch the storage backend to KernelSU (native I/O) - it downloads via shell curl/wget instead.":
    "error.corsBlocked",
  "Unknown download error.": "error.unknownDownload",
};

const PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => [MessageKey, Record<string, string | number>]]> = [
  [/^GitHub API error \((\d+)\)\.$/, (m) => ["error.apiStatus", { status: m[1] }]],
  [
    /^Incomplete download \((\d+) of (\d+) bytes\)\.$/,
    (m) => ["error.incompleteDownload", { got: m[1], expected: m[2] }],
  ],
];

/** Translate a message thrown by the data layer when we recognise it. */
export function translateError(t: Translate, message: string): string {
  const raw = (message ?? "").trim();
  const exact = EXACT[raw];
  if (exact) return t(exact);
  for (const [re, build] of PATTERNS) {
    const m = raw.match(re);
    if (m) {
      const [key, vars] = build(m);
      return t(key, vars);
    }
  }
  return raw;
}

/** Same, but for an `unknown` thrown value. */
export function translateUnknown(t: Translate, err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!message) return fallback;
  const translated = translateError(t, message);
  return translated === message && !EXACT[message] ? fallback : translated;
}
