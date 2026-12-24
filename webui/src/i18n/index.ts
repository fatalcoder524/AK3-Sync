/**
 * Translation plumbing.
 *
 * A locale is a plain object of keys; `en` is the source of truth and every
 * other locale is typed against it, so a typo is a compile error. Anything a
 * locale leaves out falls back to English rather than to a blank label.
 *
 * The chosen language lives in `settings.language` beside the other settings,
 * so it is stored with the rest of the config and survives a reload.
 */
import { gunzipSync } from "fflate";
import { en, type Dictionary, type MessageKey } from "./locales/en";
import { localePayload } from "../data/payload";

export type LocaleCode =
  | "en"
  | "it"
  | "zh-Hans"
  | "zh-Hant"
  | "ru"
  | "vi"
  | "es"
  | "pt-BR"
  | "id"
  | "tr"
  | "pl"
  | "ja"
  | "uk"
  | "fr"
  | "hi";
/** What is stored: a concrete locale, or "system" to follow the phone. */
export type LanguageSetting = LocaleCode | "system";

export interface LocaleMeta {
  code: LocaleCode;
  /** Always written in the language itself - nobody looks for "Chinese". */
  nativeName: string;
  englishName: string;
}

export const LOCALES: LocaleMeta[] = [
  { code: "en", nativeName: "English", englishName: "English" },
  { code: "it", nativeName: "Italiano", englishName: "Italian" },
  { code: "zh-Hans", nativeName: "简体中文", englishName: "Chinese (Simplified)" },
  { code: "zh-Hant", nativeName: "繁體中文", englishName: "Chinese (Traditional)" },
  { code: "ru", nativeName: "Русский", englishName: "Russian" },
  { code: "vi", nativeName: "Tiếng Việt", englishName: "Vietnamese" },
  { code: "es", nativeName: "Español", englishName: "Spanish" },
  { code: "pt-BR", nativeName: "Português (Brasil)", englishName: "Portuguese (Brazil)" },
  { code: "fr", nativeName: "Français", englishName: "French" },
  { code: "id", nativeName: "Bahasa Indonesia", englishName: "Indonesian" },
  { code: "tr", nativeName: "Türkçe", englishName: "Turkish" },
  { code: "pl", nativeName: "Polski", englishName: "Polish" },
  { code: "ja", nativeName: "日本語", englishName: "Japanese" },
  { code: "uk", nativeName: "Українська", englishName: "Ukrainian" },
  { code: "hi", nativeName: "हिन्दी", englishName: "Hindi" },
];

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/[\r\n\s]+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const inflated = new Map<LocaleCode, Dictionary>();

/**
 * The dictionary for a locale, inflated on first use.
 *
 * Fourteen locales of strings were most of the shipped JavaScript for a reader
 * who uses one of them, so they travel gzipped and become objects here. `en` is
 * a real module: the first painted frame must not wait on a decode, and it is
 * the fallback for every missing key.
 *
 * A corrupt or missing payload falls back to English rather than throwing -
 * a broken language pack must never leave the UI with blank labels, and the
 * island is inert text until this runs, so English pays nothing for it.
 */
function dictionaryFor(locale: LocaleCode): Dictionary {
  if (locale === "en") return en;
  const cached = inflated.get(locale);
  if (cached) return cached;
  const payload = localePayload()[locale];
  if (!payload) return en;
  try {
    const json = new TextDecoder().decode(gunzipSync(base64ToBytes(payload)));
    const dict = JSON.parse(json) as Dictionary;
    inflated.set(locale, dict);
    return dict;
  } catch (err) {
    console.error(`[ak3-sync/i18n] could not unpack "${locale}"; using English:`, err);
    return en;
  }
}

export const DEFAULT_LANGUAGE: LanguageSetting = "system";

/** `zh-Hans`, `zh-CN`, `zh_TW` → what we actually ship. */
export function normalizeTag(tag: string): LocaleCode | null {
  const clean = tag.trim().toLowerCase().replace(/_/g, "-");
  if (!clean) return null;
  if (clean === "zh" || clean.startsWith("zh-hans") || clean.startsWith("zh-cn") || clean.startsWith("zh-sg")) {
    return "zh-Hans";
  }
  // Traditional: Taiwan, Hong Kong and Macau all read zh-Hant.
  if (
    clean.startsWith("zh-hant") ||
    clean.startsWith("zh-tw") ||
    clean.startsWith("zh-hk") ||
    clean.startsWith("zh-mo")
  ) {
    return "zh-Hant";
  }
  // Any other zh tag we do not know stays on the mainland default.
  if (clean.startsWith("zh")) return "zh-Hans";
  if (clean.startsWith("it")) return "it";
  // Portuguese: we only ship Brazil, and pt-PT speakers read it more easily than English.
  if (clean === "pt" || clean.startsWith("pt-")) return "pt-BR";
  const base = clean.split("-")[0];
  for (const meta of LOCALES) {
    if (meta.code.toLowerCase() === clean) return meta.code;
    if (meta.code.toLowerCase().split("-")[0] === base) return meta.code;
  }
  return null;
}

/**
 * Which language to actually use.
 *
 * `system` asks the phone; if the phone speaks something we do not ship, the
 * app stays in English rather than machine-translating or picking at random.
 */
export function resolveLocale(
  setting: LanguageSetting | undefined,
  systemLanguages: readonly string[] = systemLanguageTags()
): LocaleCode {
  if (setting && setting !== "system") {
    return (LOCALES.find((meta) => meta.code === setting)?.code ?? "en") as LocaleCode;
  }
  for (const tag of systemLanguages) {
    const match = normalizeTag(tag);
    if (match) return match;
  }
  return "en";
}

export function systemLanguageTags(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  const nav = navigator as Navigator & { languages?: readonly string[] };
  const list = nav.languages?.length ? nav.languages : nav.language ? [nav.language] : [];
  return list;
}

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
  );
}

export function createTranslator(locale: LocaleCode): Translate {
  const dictionary = dictionaryFor(locale);
  return (key, vars) => interpolate(dictionary[key] ?? en[key] ?? key, vars);
}

/** Language to use when a saved setting names something we no longer ship. */
export function coerceLanguageSetting(value: unknown): LanguageSetting {
  if (value === "system") return "system";
  if (typeof value === "string" && LOCALES.some((meta) => meta.code === value)) {
    return value as LocaleCode;
  }
  return DEFAULT_LANGUAGE;
}

export { en as englishDictionary };
export type { Dictionary, MessageKey };
export { LOCALES as locales };
