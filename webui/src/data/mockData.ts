import type {
  ApiKeyConfig,
  AppSettings,
  CIArtifact,
  CIRun,
  DownloadedPackage,
  FileExtensionKind,
  InstallRecord,
  PackageKind,
  ReleaseAsset,
  ReleaseItem,
  RepoConfig,
  RepoFilters,
  TargetSlot,
} from "../types";

export const PAGE_SIZE = 10;
export const ASSET_PAGE_SIZE = 10;

/**
 * Real-world default filters. WildKernels AK3 zips are named like
 * `AK3_OP-ACE-2-PRO_A15_android13-5.15.149_KSUN_33497_SuSFS_v2.4.0.zip`,
 * other kernel repos ship `AnyKernel3-*.zip` / `*ak3*.zip`.
 */
export const DEFAULT_REPO_FILTERS: RepoFilters = {
  ak3: "AK3_*.zip, *AnyKernel3*.zip, *ak3*.zip",
  apk: "*.apk",
  module: "*module*.zip",
};

export const EMPTY_REPO_FILTERS: RepoFilters = {
  ak3: "",
  apk: "",
  module: "",
};

/**
 * The repos a fresh install starts with - one per device family, so the very
 * first screen already has something to flash. `AnyKernel3` is matched
 * case-insensitively (`matchesGlob`), so these cover `AnyKernel3.zip`,
 * `anykernel3-...zip` and the `...-AnyKernel3.zip` variants.
 */
export const INITIAL_REPOS: RepoConfig[] = [
  {
    id: "WildKernels__OnePlus_KernelSU_SUSFS",
    owner: "WildKernels",
    name: "OnePlus_KernelSU_SUSFS",
    // OnePlus assets are named `AK3_<device>...zip`; the broader default pattern
    // also pulled in every other zip in that repo.
    filters: { ak3: "AK3_*.zip", apk: "*.apk", module: "*module*.zip" },
  },
  {
    id: "WildKernels__Samsung_KernelSU_SUSFS",
    owner: "WildKernels",
    name: "Samsung_KernelSU_SUSFS",
    filters: { ak3: "*AnyKernel3*.zip", apk: "*.apk", module: "*module*.zip" },
  },
  {
    id: "WildKernels__GKI_KernelSU_SUSFS",
    owner: "WildKernels",
    name: "GKI_KernelSU_SUSFS",
    filters: { ak3: "*AnyKernel3*.zip", apk: "*.apk", module: "*module*.zip" },
  },
  {
    id: "WildKernels__Sultan_KernelSU_SUSFS",
    owner: "WildKernels",
    name: "Sultan_KernelSU_SUSFS",
    filters: { ak3: "*anykernel3*.zip", apk: "*.apk", module: "*module*.zip" },
  },
];

/**
 * An install that still has the *old* single default repo - untouched, same
 * filters - is upgraded to today's list. Anything the user edited is left
 * exactly as it is.
 */
export function upgradeDefaultRepos(repos: RepoConfig[]): RepoConfig[] {
  if (repos.length !== 1) return repos;
  const only = repos[0];
  if (only.owner !== "WildKernels" || only.name !== "OnePlus_KernelSU_SUSFS") return repos;
  if (only.filters.ak3 !== DEFAULT_REPO_FILTERS.ak3) return repos;
  if (only.filters.apk !== DEFAULT_REPO_FILTERS.apk) return repos;
  if (only.filters.module !== DEFAULT_REPO_FILTERS.module) return repos;
  return INITIAL_REPOS.map((repo) => ({ ...repo, filters: { ...repo.filters } }));
}

export const INITIAL_API_KEY: ApiKeyConfig = {
  saved: false,
  token: "",
  preview: "",
  tokenType: "fine-grained",
};

export const INITIAL_SETTINGS: AppSettings = {
  showPrereleases: true,
  amoledBlack: false,
  // Follow the phone until the user picks something in Settings.
  language: "system",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDateTime(date: Date): string {
  const mon = MONTHS[date.getMonth()];
  const day = date.getDate();
  const year = date.getFullYear();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${mon} ${day}, ${year} · ${hh}:${mm}`;
}

export function dateLabel(ts: number | string): string {
  const d = new Date(typeof ts === "number" ? ts : Date.parse(ts));
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

export function relativeFromNow(ts: number | string): string {
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) return "";
  const diff = Date.now() - t;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? " ago" : "";
  const prefix = diff < 0 ? "in " : "";
  if (abs < 60_000) return `${prefix}${Math.max(1, Math.round(abs / 1000))}s${suffix}`;
  if (abs < 3_600_000) return `${prefix}${Math.round(abs / 60_000)}m${suffix}`;
  if (abs < 86_400_000) return `${prefix}${Math.round(abs / 3_600_000)}h${suffix}`;
  const days = Math.round(abs / 86_400_000);
  if (days < 14) return `${prefix}${days}d${suffix}`;
  if (days < 60) return `${prefix}${Math.round(days / 7)}w${suffix}`;
  if (days < 365) return `${prefix}${Math.round(days / 30)}mo${suffix}`;
  const years = Math.floor(days / 365);
  return `${prefix}${years}y${suffix}`;
}

export function expiryLabel(expiresAtIso: string): string {
  const t = Date.parse(expiresAtIso);
  if (!Number.isFinite(t)) return "";
  const diff = t - Date.now();
  if (diff <= 0) return "expired";
  const days = Math.ceil(diff / 86_400_000);
  return days <= 1 ? "<1d left" : `${days}d left`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

export function getFileExtKind(fileName: string): FileExtensionKind {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".apk")) return "apk";
  return "other";
}

export function isDownloadableFile(fileName: string): boolean {
  const ext = getFileExtKind(fileName);
  return ext === "zip" || ext === "apk";
}

/** AK3 archives are recognized by their name (we can't read into a remote zip). */
export function looksLikeAk3(fileName: string): boolean {
  return /anykernel|(^|[^a-z])ak3([^a-z]|$)/i.test(fileName);
}

export function detectPackageKind(fileName: string, hasAnyKernelSh: boolean): PackageKind {
  if (getFileExtKind(fileName) === "apk") return "apk";
  return hasAnyKernelSh ? "ak3" : "module";
}

export function getInstallButtonLabel(kind: PackageKind, isReinstall: boolean): string {
  const verb = isReinstall ? "Reinstall" : "Install";
  if (kind === "ak3") return `${verb} AK3`;
  if (kind === "apk") return `${verb} APK`;
  return `${verb} module`;
}

export function getPackageKindLabel(kind: PackageKind): string {
  if (kind === "ak3") return "AK3";
  if (kind === "apk") return "APK";
  return "Module";
}

export function normalizeRepoFilters(filters: RepoFilters): RepoFilters {
  return {
    ak3: filters.ak3.trim(),
    apk: filters.apk.trim(),
    module: filters.module.trim(),
  };
}

export function hasAnyFilter(filters: RepoFilters): boolean {
  return Boolean(filters.ak3.trim() || filters.apk.trim() || filters.module.trim());
}

export function formatFilterSummary(filters: RepoFilters): string {
  const parts: string[] = [];
  if (filters.ak3.trim()) parts.push(`AK3: ${filters.ak3.trim()}`);
  if (filters.apk.trim()) parts.push(`APK: ${filters.apk.trim()}`);
  if (filters.module.trim()) parts.push(`MOD: ${filters.module.trim()}`);
  return parts.length > 0 ? parts.join(" · ") : "No filters (all .zip & .apk)";
}

function globToRegex(single: string): RegExp {
  const escaped = single.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const converted = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${converted}$`, "i");
}

const regexCache = new Map<string, RegExp[]>();

export function matchesGlob(fileName: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  let compiled = regexCache.get(trimmed);
  if (!compiled) {
    compiled = trimmed
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map(globToRegex);
    regexCache.set(trimmed, compiled);
  }
  if (compiled.length === 0) return false;
  return compiled.some((rx) => rx.test(fileName));
}

export function matchesFilterCategory(
  fileName: string,
  extKind: FileExtensionKind,
  category: PackageKind,
  filters: RepoFilters
): boolean {
  if (category === "apk") {
    if (extKind !== "apk") return false;
    const p = filters.apk.trim();
    return p ? matchesGlob(fileName, p) : false;
  }
  if (extKind !== "zip") return false;
  const p = (category === "ak3" ? filters.ak3 : filters.module).trim();
  return p ? matchesGlob(fileName, p) : false;
}

export function getMatchedFilterBadge(
  fileName: string,
  extKind: FileExtensionKind,
  filters: RepoFilters
): PackageKind | null {
  if (extKind === "apk") {
    return matchesFilterCategory(fileName, extKind, "apk", filters) ? "apk" : null;
  }
  if (extKind === "zip") {
    if (matchesFilterCategory(fileName, extKind, "ak3", filters)) return "ak3";
    if (matchesFilterCategory(fileName, extKind, "module", filters)) return "module";
  }
  return null;
}

export interface FilterMatchCounts {
  ak3: number;
  apk: number;
  module: number;
  matched: number;
  total: number;
  totalApk: number;
  totalZip: number;
}

export function computeFilterCounts(
  files: ReadonlyArray<{ name: string; extKind: FileExtensionKind }>,
  filters: RepoFilters
): FilterMatchCounts {
  let ak3 = 0;
  let apk = 0;
  let module = 0;
  let matched = 0;
  let totalApk = 0;
  let totalZip = 0;

  for (const f of files) {
    if (f.extKind === "other") continue;
    if (f.extKind === "apk") totalApk++;
    else totalZip++;

    const mAk3 = matchesFilterCategory(f.name, f.extKind, "ak3", filters);
    const mApk = matchesFilterCategory(f.name, f.extKind, "apk", filters);
    const mMod = matchesFilterCategory(f.name, f.extKind, "module", filters);
    if (mAk3) ak3++;
    if (mApk) apk++;
    if (mMod) module++;
    if (mAk3 || mApk || mMod) matched++;
  }

  return { ak3, apk, module, matched, total: totalApk + totalZip, totalApk, totalZip };
}

/** Real data is stored on the item; these helpers keep the view API stable. */
export function getReleaseAssets(release: ReleaseItem): ReleaseAsset[] {
  return release.assets;
}

export function getCIRunArtifacts(run: CIRun): CIArtifact[] {
  return run.artifacts;
}

export function countReleaseFilterMatches(
  release: ReleaseItem,
  filters: RepoFilters
): FilterMatchCounts {
  return computeFilterCounts(release.assets, filters);
}

export function countCIFilterMatches(run: CIRun, filters: RepoFilters): FilterMatchCounts {
  return computeFilterCounts(
    run.artifacts.map((a) => ({ name: a.fileName, extKind: a.extKind })),
    filters
  );
}

export function buildInstallLogText(params: {
  stampUtc: string;
  fileName: string;
  repoSlug: string;
  sourceLabel: string;
  commitSha: string;
  sizeLabel: string;
  packageKind: PackageKind;
  slot?: TargetSlot;
  nestedZip?: boolean;
  failed?: boolean;
}): string {
  const { packageKind, failed = false } = params;

  if (packageKind === "apk") {
    const lines = [
      `[apk] ${params.stampUtc}`,
      `[apk] package: ${params.fileName}`,
      `[apk] source:  ${params.repoSlug} (${params.sourceLabel} @ ${params.commitSha})`,
      `[apk] type:    Manager / Android APK`,
      "- Checking downloaded APK archive...",
      `- File verified (${params.sizeLabel})`,
      "- Reading AndroidManifest & signing scheme (v2/v3)...",
      "- Running package installer (pm install -r)...",
    ];
    if (failed) {
      lines.push(
        "ERROR: INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match previously installed version.",
        "- Cleaning temporary staging directory...",
        "FAILED! APK installation aborted."
      );
      return lines.join("\n");
    }
    lines.push(
      "- Staging APK session...",
      "- Committing session...",
      "- Cleaning temporary staging directory...",
      "Success",
      "Done! APK installed."
    );
    return lines.join("\n");
  }

  if (packageKind === "module") {
    const modId = params.fileName
      .replace(/\.zip$/i, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .slice(0, 32);
    const lines = [
      `[mod] ${params.stampUtc}`,
      `[mod] package: ${params.fileName}`,
      `[mod] source:  ${params.repoSlug} (${params.sourceLabel} @ ${params.commitSha})`,
      `- Checking downloaded archive (${params.sizeLabel})...`,
    ];
    if (params.nestedZip) {
      lines.push("- Unwrapping outer CI artifact zip...");
    }
    lines.push(
      "- Checking archive for anykernel.sh... not found",
      "[mod] type:    Module zip (no anykernel.sh)",
      "- Checking module.prop & archive layout..."
    );
    if (failed) {
      lines.push(
        "ERROR: customize.sh exited with status 1 (unsupported kernel version).",
        `- Removing partial directory /data/adb/modules_update/${modId}...`,
        "FAILED! Module installation aborted."
      );
      return lines.join("\n");
    }
    lines.push(
      `- Extracting to /data/adb/modules_update/${modId}...`,
      "- Running customize.sh...",
      "- Applying permissions & SELinux contexts...",
      "- Cleaning temporary workspace...",
      "Done! Module installed. Reboot to activate."
    );
    return lines.join("\n");
  }

  // `undefined` means a single-slot (non-A/B) device: target plain `boot`.
  const slot = params.slot;
  const slotSuffix = slot ?? "";
  const slotTitle = slot ? (slot === "_a" ? "Slot A" : "Slot B") : "single slot";
  const lines = [
    `[ak3] ${params.stampUtc}`,
    `[ak3] package: ${params.fileName}`,
    `[ak3] source:  ${params.repoSlug} (${params.sourceLabel} @ ${params.commitSha})`,
    `[ak3] target:  /dev/block/by-name/boot${slotSuffix} (${slotTitle})`,
    `- Checking downloaded archive (${params.sizeLabel})...`,
  ];
  if (params.nestedZip) {
    lines.push("- Unwrapping outer CI artifact zip...");
  }
  lines.push(
    "- Checking archive for anykernel.sh... found",
    "- Extracting AnyKernel3 files to /data/local/tmp/ak3...",
    "  AnyKernel3 by osm0sis @ xda-developers",
    "- Running anykernel.sh pre-checks...",
    `- Backing up current boot${slotSuffix} image... OK`,
    `- Unpacking boot${slotSuffix}.img (magiskboot)...`
  );
  if (failed) {
    lines.push(
      `ERROR: Failed to unpack boot${slotSuffix}.img (unexpected header / busy block device).`,
      `- Restoring boot${slotSuffix} state (no blocks written)... OK`,
      "- Cleaning temporary workspace...",
      `FAILED! Installation to ${slotTitle} aborted.`
    );
    return lines.join("\n");
  }
  lines.push(
    "- Replacing kernel Image...",
    "- Preserving ramdisk hooks...",
    `- Repacking boot${slotSuffix}.img...`,
    `- Writing image to /dev/block/by-name/boot${slotSuffix}...`,
    "- Syncing & cleaning temporary files...",
    `Done! Installed to ${slotTitle} (boot${slotSuffix}). Reboot to apply.`
  );
  return lines.join("\n");
}

export function maskToken(raw: string): {
  preview: string;
  tokenType: "fine-grained" | "classic";
} {
  const trimmed = raw.trim();
  const isFine = trimmed.startsWith("github_pat_");
  const prefix = isFine ? "github_pat_" : trimmed.slice(0, 4);
  const suffix = trimmed.slice(-4);
  return {
    preview: `${prefix}••••${suffix}`,
    tokenType: isFine ? "fine-grained" : "classic",
  };
}

export type { DownloadedPackage, InstallRecord };
