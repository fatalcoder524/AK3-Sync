export type TabId = "releases" | "ci" | "history" | "settings";

export type RepoFilterValue = "all" | string;

export type TargetSlot = "_a" | "_b";

export type PackageKind = "ak3" | "apk" | "module";

export type FileExtensionKind = "zip" | "apk" | "other";

export interface RepoFilters {
  ak3: string;
  apk: string;
  module: string;
}

export interface RepoConfig {
  id: string;
  owner: string;
  name: string;
  filters: RepoFilters;
  /** Set when GitHub reports the repo as private (needs a token with `repo` scope). */
  isPrivate?: boolean;
}

export interface ReleaseAsset {
  id: string;
  name: string;
  sizeBytes: number;
  sizeLabel: string;
  extKind: FileExtensionKind;
  hasAnyKernelSh: boolean;
  downloadUrl?: string;
  /**
   * `api.github.com` asset endpoint. Required for private repos - the public
   * `browser_download_url` ignores the token and 404s when unauthenticated.
   */
  apiDownloadUrl?: string;
  sha256?: string;
}

export interface ReleaseItem {
  id: string;
  repoId: string;
  repoSlug: string;
  tag: string;
  commitSha: string;
  /** Tag (commit) date - used for display + sorting */
  publishedAt: string;
  publishedRelative: string;
  publishedOrder: number;
  /** Latest release-asset upload date (may differ a lot from the tag date) */
  uploadedAt?: string;
  uploadedRelative?: string;
  /**
   * The timestamp behind `uploadedAt` / `uploadedRelative`.
   *
   * The cache stores numbers, not rendered labels, so this is what the trimmed
   * cache file keeps; the two labels above are recomputed from it on load.
   */
  uploadedOrder?: number;
  isLatest: boolean;
  isPrerelease: boolean;
  zipCount: number;
  apkCount: number;
  fileCount: number;
  assets: ReleaseAsset[];
}

export type CIRunStatus = "success" | "in_progress" | "failure" | "cancelled";

export interface CIArtifact {
  id: string;
  name: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  expiresIn: string;
  nestedZip: boolean;
  extKind: FileExtensionKind;
  hasAnyKernelSh: boolean;
  downloadUrl?: string;
}

export interface CIRun {
  id: string;
  repoId: string;
  repoSlug: string;
  runNumber: number;
  workflowName: string;
  status: CIRunStatus;
  commitSha: string;
  branch: string;
  duration: string;
  createdRelative: string;
  createdOrder: number;
  zipCount: number;
  apkCount: number;
  fileCount: number;
  expiresIn: string;
  artifacts: CIArtifact[];
  artifactsLoaded: boolean;
}

export interface ApiKeyConfig {
  saved: boolean;
  token: string;
  preview: string;
  tokenType: "fine-grained" | "classic";
}

export interface DownloadedPackage {
  assetId: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  packageKind: PackageKind;
  hasAnyKernelSh: boolean;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  workflowName?: string;
  branch?: string;
  commitSha: string;
  repoId: string;
  repoSlug: string;
  parentId: string;
  nestedZip: boolean;
  downloadUrl?: string;
  sha256?: string;
  /** Path relative to the active storage backend root, e.g. `downloads/.../file.zip`. */
  relPath?: string;
  /** Whether the file currently exists on disk in the active backend. */
  present?: boolean;
  downloadedAt: string;
  downloadedAtIso: string;
  downloadedOrder: number;
}

export interface ActiveDownload {
  assetId: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  hasAnyKernelSh: boolean;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  workflowName?: string;
  branch?: string;
  commitSha: string;
  repoId: string;
  repoSlug: string;
  parentId: string;
  nestedZip: boolean;
  downloadUrl?: string;
  sha256?: string;
  relPath?: string;
  error?: string;
  progress: number;
  speedLabel: string;
  etaLabel: string;
}

export interface InstallRecord {
  id: string;
  assetId: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  packageKind: PackageKind;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  workflowName?: string;
  branch?: string;
  commitSha: string;
  repoId: string;
  repoSlug: string;
  parentId: string;
  slot?: TargetSlot;
  /**
   * `unknown` is for a run whose log never reached us - typically the root
   * manager updating itself, which kills the app doing the installing. Saying
   * "success" there would be a guess.
   */
  status: "success" | "failure" | "unknown";
  installedAt: string;
  installedAtIso: string;
  installedOrder: number;
  duration: string;
  log: string;
  /** Store-relative flash run folder, e.g. `flash/logs/2026-12-22T12-26-59-985Z`. */
  runRel?: string;
}

export interface InstallJob {
  id: string;
  pkg: DownloadedPackage;
  slot?: TargetSlot;
  returnTab: TabId;
}

export type LogScreenState =
  | { mode: "live"; job: InstallJob }
  | { mode: "history"; record: InstallRecord; returnTab: TabId };

export interface AppSettings {
  showPrereleases: boolean;
  amoledBlack: boolean;
  /**
   * UI language: a shipped locale code, or "system" to follow the phone.
   * Unset on configs written before i18n existed - treated as "system".
   */
  language?:
    | "en"
    | "it"
    | "zh-Hans"
    | "zh-Hant"
    | "ru"
    | "vi"
    | "es"
    | "pt-BR"
    | "fr"
    | "id"
    | "tr"
    | "pl"
    | "ja"
    | "uk"
    | "hi"
    | "system";
  /** Keep the GitHub PAT in memory only - never written to disk. */
  sessionOnlyKey?: boolean;
}

export interface ToastMessage {
  id: number;
  text: string;
  tone?: "default" | "success" | "warning" | "error";
  actionLabel?: string;
  onAction?: () => void;
}
