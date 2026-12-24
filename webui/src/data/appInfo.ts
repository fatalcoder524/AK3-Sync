/**
 * Central module & WebUI metadata.
 * Runtime title, version, versionCode, and module ID are resolved from
 * `module.prop` (via KSU WebAPI -> shell commands) and fall back to these
 * defaults when unavailable.
 */
export const APP_INFO = {
  name: "AK3-Sync",
  version: "v0.0.0",
  versionCode: "000",
  moduleId: "ak3-sync",
  tagline: "AK3 zips · GitHub → boot slot",
  description:
    "Sync AnyKernel3 builds straight from GitHub Releases and Actions CI to your boot slot. Browse, cache, download and install AK3 zips, manager APKs and modules from a KernelSU WebUI.",
  compatibility: "KernelSU & forks",
  license: "GPL-3.0",
  developer: {
    name: "fatalcoder524",
    handle: "@fatalcoder524",
    role: "Developer & maintainer",
    githubUrl: "https://github.com/fatalcoder524",
  },
  repo: {
    slug: "fatalcoder524/AK3-Sync",
    url: "https://github.com/fatalcoder524/AK3-Sync",
    issuesUrl: "https://github.com/fatalcoder524/AK3-Sync/issues",
  },
} as const;

export type ModuleMetadataSource = "webapi" | "shell" | "default";

export interface ModuleMetadata {
  name: string;
  version: string;
  versionCode: string;
  moduleId: string;
  moduleDir?: string;
  source: ModuleMetadataSource;
}

export const DEFAULT_MODULE_METADATA: ModuleMetadata = {
  name: APP_INFO.name,
  version: APP_INFO.version,
  versionCode: APP_INFO.versionCode,
  moduleId: APP_INFO.moduleId,
  source: "default",
};

export function formatVersionDisplay(version: string, versionCode: string): string {
  const v = version.trim();
  const c = versionCode.trim();
  if (!c) return v;
  if (v.includes(`(${c})`)) return v;
  return `${v} (${c})`;
}

/**
 * A new-issue form on the project repository, with the report scaffold and the
 * running version already in the body.
 *
 * Only what the About sheet already displays goes in - module name, version,
 * module ID and the two links. No device, slot, repository list or token ever
 * reaches this URL, so the reporter can paste it in a public issue as it is.
 */
export function buildIssueUrl(info: ModuleMetadata = DEFAULT_MODULE_METADATA): string {
  const body = [
    "### What happened",
    "",
    "",
    "### Steps to reproduce",
    "1. ",
    "",
    "### Expected",
    "",
    "",
    "---",
    buildDebugInfoText(info),
  ].join("\n");
  return `${APP_INFO.repo.issuesUrl}/new?body=${encodeURIComponent(body)}`;
}

export function buildDebugInfoText(info: ModuleMetadata = DEFAULT_MODULE_METADATA): string {
  return [
    `${info.name} ${formatVersionDisplay(info.version, info.versionCode)}`,
    `Module ID: ${info.moduleId}`,
    `Developer: ${APP_INFO.developer.githubUrl}`,
    `Support: ${APP_INFO.repo.issuesUrl}`,
  ].join("\n");
}
