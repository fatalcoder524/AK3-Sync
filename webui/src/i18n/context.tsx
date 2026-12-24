import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { ensureFontFaces } from "../data/fonts";
import {
  LOCALES,
  coerceLanguageSetting,
  createTranslator,
  resolveLocale,
  type LanguageSetting,
  type LocaleCode,
  type LocaleMeta,
  type Translate,
} from "./index";

interface I18nValue {
  locale: LocaleCode;
  t: Translate;
  languages: LocaleMeta[];
  language: LanguageSetting;
  setLanguage: (language: LanguageSetting) => void;
}

/**
 * The default keeps `t()` working when a screen is rendered on its own - tests
 * and the SSR harness mount components without the app shell around them.
 */
const fallback: I18nValue = {
  locale: "en",
  t: createTranslator("en"),
  languages: LOCALES,
  language: "en",
  setLanguage: () => {},
};

const I18nContext = createContext<I18nValue>(fallback);

export function I18nProvider({
  language,
  onChange,
  children,
}: {
  language: LanguageSetting | undefined;
  onChange?: (language: LanguageSetting) => void;
  children: ReactNode;
}) {
  const setting = coerceLanguageSetting(language ?? "system");
  const value = useMemo<I18nValue>(() => {
    const locale = resolveLocale(setting);
    return {
      locale,
      t: createTranslator(locale),
      languages: LOCALES,
      language: setting,
      setLanguage: (next) => onChange?.(next),
    };
  }, [setting, onChange]);

  // Cyrillic, Vietnamese and Latin-extended faces ship in the bundle but are
  // only turned into `@font-face` rules when the chosen language can use them.
  useEffect(() => {
    ensureFontFaces(value.locale);
  }, [value.locale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}

/** Shorthand for the common case. */
export function useTranslate(): Translate {
  return useContext(I18nContext).t;
}
