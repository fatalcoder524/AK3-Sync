import type { PackageKind } from "../types";
import { useTranslate } from "../i18n/context";

export const PACKAGE_KIND_STYLES: Record<PackageKind, string> = {
  ak3: "bg-accent-soft text-accent border-accent/25",
  apk: "bg-sky-400/12 text-sky-300 border-sky-400/25",
  module: "bg-amber-400/12 text-amber-300 border-amber-400/25",
};

export function PackageBadge({
  kind,
  compact = false,
}: {
  kind: PackageKind;
  compact?: boolean;
}) {
  const t = useTranslate();
  const label =
    kind === "ak3" ? "AK3" : kind === "apk" ? "APK" : compact ? "MOD" : t("common.module");

  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded border font-mono text-[10px] font-semibold leading-none shrink-0 ${PACKAGE_KIND_STYLES[kind]}`}
    >
      {label}
    </span>
  );
}
