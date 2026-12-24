/**
 * Localized label builders.
 *
 * These used to live in `mockData.ts` as English string templates, which meant
 * every button that said "Install AK3" stayed English in all six languages.
 * They now take the translator so the verb and the noun both come from the
 * dictionary; the technical nouns (AK3, APK) stay verbatim.
 */
import type { Translate } from "./index";
import type { PackageKind } from "../types";

/** "Install AK3" / "Reinstall module" - the verb and the noun are both translated. */
export function installActionLabel(
  t: Translate,
  kind: PackageKind,
  isReinstall: boolean
): string {
  const verb = isReinstall ? t("install.reinstall") : t("common.install");
  const target =
    kind === "ak3" ? "AK3" : kind === "apk" ? "APK" : t("common.module");
  return t("install.actionNamed", { verb, target });
}

/** "AK3" / "APK" / translated "Module". */
export function packageKindLabel(t: Translate, kind: PackageKind): string {
  return kind === "module" ? t("common.module") : kind === "ak3" ? "AK3" : "APK";
}

/** "Installing module... 42%" - used by the live install page. */
export function installingLabel(
  t: Translate,
  kind: PackageKind,
  progress?: number
): string {
  const target = packageKindLabel(t, kind);
  return typeof progress === "number"
    ? t("install.installingProgress", { target, progress })
    : t("install.installing", { target });
}
