/**
 * The UI language and the AMOLED flag, mirrored into localStorage.
 *
 * `config.json` is the source of truth, but it lives behind the KernelSU shell
 * bridge: reading it costs a round-trip through `ksu.spawn`/`ksu.exec`, and this
 * WebView paints before the first one comes back. Without a local copy the app
 * renders in the default language and then flips to the chosen one whenever the
 * config lands - which is exactly the "it stayed English for five seconds"
 * symptom after switching to Hindi and restarting.
 *
 * localStorage is synchronous, so the first frame can be right for free. This is
 * a cache of a *preference*, never of data: if it is missing, blocked, or stale,
 * the config corrects it a moment later.
 *
 * `perfLogging` is here for the same reason as the language: the perf monitor
 * starts once at boot, before the shell has answered anything, so the switch has
 * to be readable synchronously - from localStorage, not from the config file.
 */
import type { AppSettings } from "../types";
import { LOCALES, type LanguageSetting } from "../i18n";

const KEY = "ak3sync.boot.prefs.v1";

export type BootPrefs = Pick<AppSettings, "language" | "amoledBlack"> & {
  /** Write `[ak3-sync/perf]` lines and measure long tasks. Default on. */
  perfLogging: boolean;
};

const LANGUAGE_CODES = new Set<string>(["system", ...LOCALES.map((locale) => locale.code)]);

function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** Read the last known UI preferences. Never throws; returns `{}` if unusable. */
export function readBootPrefs(): Partial<BootPrefs> {
  const ls = storage();
  if (!ls) return {};
  try {
    const raw = ls.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const prefs: Partial<BootPrefs> = {};
    if (typeof parsed.language === "string" && LANGUAGE_CODES.has(parsed.language)) {
      prefs.language = parsed.language as LanguageSetting;
    }
    if (typeof parsed.amoledBlack === "boolean") {
      prefs.amoledBlack = parsed.amoledBlack;
    }
    if (typeof parsed.perfLogging === "boolean") {
      prefs.perfLogging = parsed.perfLogging;
    }
    return prefs;
  } catch {
    return {};
  }
}

export function writeBootPrefs(prefs: Partial<BootPrefs>): void {
  const ls = storage();
  if (!ls) return;
  try {
    const merged = { ...readBootPrefs(), ...prefs };
    ls.setItem(KEY, JSON.stringify(merged));
  } catch {
    // Storage blocked or full: the config file still has the real values.
  }
}
