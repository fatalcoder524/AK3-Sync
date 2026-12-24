import type {
  CIArtifact,
  CIRun,
  ReleaseAsset,
  ReleaseItem,
  RepoConfig,
} from "../types";
import {
  dateLabel,
  expiryLabel,
  formatBytes,
  formatDurationMs,
  getFileExtKind,
  looksLikeAk3,
  relativeFromNow,
} from "./mockData";
import { timeSync } from "./perf";

/* ------------------------------------------------------------------ */
/* GitHub REST API                                                     */
/* ------------------------------------------------------------------ */

const API_BASE = "https://api.github.com";

export class GitHubRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "GitHubRequestError";
  }
}

async function gh<T>(path: string, token?: string | null): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { headers });
  } catch {
    throw new GitHubRequestError(0, "Network error - check your connection and retry.");
  }

  const remaining = res.headers.get("x-ratelimit-remaining");

  if (!res.ok) {
    if (res.status === 401) {
      throw new GitHubRequestError(401, "Bad credentials (401) - check the GitHub API key.");
    }
    if (res.status === 403 && remaining === "0") {
      throw new GitHubRequestError(
        403,
        "GitHub rate limit reached (60/hr without an API key). Add a key in Settings or retry later."
      );
    }
    if (res.status === 403) {
      throw new GitHubRequestError(
        403,
        token
          ? "Forbidden (403) - the token can't read this. Private repos need the `repo` scope (CI also needs Actions: read)."
          : "Forbidden (403) - add a GitHub API key to read this repository."
      );
    }
    if (res.status === 404) {
      throw new GitHubRequestError(
        404,
        token
          ? "Not found (404) - check owner/repo, or this private repo isn't visible to the token (needs `repo` scope)."
          : "Not found (404) - check owner/repo, or it may be private (add an API key with `repo` scope)."
      );
    }
    if (res.status === 410) {
      throw new GitHubRequestError(410, "Gone (410) - this artifact has expired.");
    }
    throw new GitHubRequestError(res.status, `GitHub API error (${res.status}).`);
  }

  // Everything in this module used to be untimed, so a long task caused by
  // parsing GitHub's release payload could only be reported as an anonymous
  // "main thread blocked 179ms". The body is read first so the label can carry
  // its size when GitHub sends `content-length`.
  const body = await res.text();
  const declared = res.headers.get("content-length");
  const size = declared && /^\d+$/.test(declared) ? ` (${declared} B)` : "";
  const label = path.split("?")[0].replace(/^\/repos\//, "");
  return timeSync(`parse gh ${label}${size}`, () => JSON.parse(body) as T);
}

interface GhAsset {
  id: number;
  name: string;
  size: number;
  browser_download_url: string;
  download_count: number;
  digest?: string | null;
  updated_at?: string | null;
}

interface GhRelease {
  id: number;
  tag_name: string;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string | null;
  published_at: string | null;
  assets: GhAsset[];
}

function toMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

interface GhTag {
  name: string;
  commit: { sha: string };
}

interface GhRun {
  id: number;
  run_number: number;
  name: string | null;
  display_title: string;
  head_branch: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
}

interface GhArtifact {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  expires_at: string | null;
}

function mapAsset(a: GhAsset, repoSlug: string): ReleaseAsset {
  const extKind = getFileExtKind(a.name);
  return {
    id: String(a.id),
    name: a.name,
    sizeBytes: a.size,
    sizeLabel: formatBytes(a.size),
    extKind,
    hasAnyKernelSh: extKind === "zip" && looksLikeAk3(a.name),
    downloadUrl: a.browser_download_url,
    apiDownloadUrl: `https://api.github.com/repos/${repoSlug}/releases/assets/${a.id}`,
    sha256: a.digest?.startsWith("sha256:") ? a.digest.slice(7) : undefined,
  };
}

function mapRelease(
  repoId: string,
  repoSlug: string,
  r: GhRelease,
  tagShas: Record<string, string>,
  commitDates: Record<string, number>
): ReleaseItem {
  const assets = r.assets.map((a) => mapAsset(a, repoSlug));
  const zipCount = assets.filter((a) => a.extKind === "zip").length;
  const apkCount = assets.filter((a) => a.extKind === "apk").length;
  const sha = tagShas[r.tag_name] ?? r.target_commitish ?? "";

  // TAG date drives display + sorting (fall back to release created_at, then
  // published_at when the tagged commit can't be resolved).
  const tagSha = tagShas[r.tag_name] ?? "";
  const tagDateMs =
    (tagSha ? commitDates[tagSha] ?? 0 : 0) ||
    toMs(r.created_at) ||
    toMs(r.published_at);

  // "Upload" date = the most recent asset upload on this release.
  let uploadedMs = toMs(r.published_at);
  for (const a of r.assets) {
    const t = toMs(a.updated_at);
    if (t > uploadedMs) uploadedMs = t;
  }

  return {
    id: String(r.id),
    repoId,
    repoSlug,
    tag: r.tag_name,
    commitSha: sha.length > 7 ? sha.slice(0, 7) : sha,
    publishedAt: tagDateMs ? dateLabel(tagDateMs) : "",
    publishedRelative: tagDateMs ? relativeFromNow(tagDateMs) : "",
    publishedOrder: tagDateMs,
    uploadedAt: uploadedMs ? dateLabel(uploadedMs) : undefined,
    uploadedRelative: uploadedMs ? relativeFromNow(uploadedMs) : undefined,
    uploadedOrder: uploadedMs || undefined,
    isLatest: false,
    isPrerelease: r.prerelease,
    zipCount,
    apkCount,
    fileCount: zipCount + apkCount,
    assets,
  };
}

export async function fetchRepoInfo(
  owner: string,
  name: string,
  token: string | null
): Promise<{ private: boolean }> {
  const info = await gh<{ private: boolean }>(`/repos/${owner}/${name}`, token);
  return { private: Boolean(info.private) };
}

async function fetchTagShas(
  owner: string,
  name: string,
  token: string | null
): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  try {
    for (let page = 1; page <= 3; page++) {
      const tags = await gh<GhTag[]>(`/repos/${owner}/${name}/tags?per_page=100&page=${page}`, token);
      for (const t of tags) map[t.name] = t.commit.sha;
      if (tags.length < 100) break;
    }
  } catch {
    // Tag lookup is best-effort (release cards fall back to target_commitish)
  }
  return map;
}

interface GhCommit {
  sha: string;
  commit?: { committer?: { date?: string } };
}

/**
 * Batch-resolve commit dates (tag dates) for recent history:
 * 2 requests cover the newest ~200 commits, then a small number of targeted
 * lookups for older tags (e.g. a `ccache-cache` tag pinned to an old commit).
 */
async function fetchCommitDates(
  owner: string,
  name: string,
  token: string | null
): Promise<Record<string, number>> {
  const dates: Record<string, number> = {};
  try {
    for (let page = 1; page <= 2; page++) {
      const raw = await gh<GhCommit[]>(
        `/repos/${owner}/${name}/commits?per_page=100&page=${page}`,
        token
      );
      for (const c of raw) {
        const iso = c.commit?.committer?.date;
        if (c.sha && iso) dates[c.sha] = toMs(iso);
      }
      if (raw.length < 100) break;
    }
  } catch {
    // Best-effort: releases fall back to created_at / published_at
  }
  return dates;
}

async function resolveMissingCommitDates(
  owner: string,
  name: string,
  token: string | null,
  shas: string[],
  dates: Record<string, number>,
  cap = 12
): Promise<void> {
  let fetched = 0;
  const seen = new Set<string>();
  for (const sha of shas) {
    if (!sha || sha in dates || seen.has(sha) || fetched >= cap) continue;
    seen.add(sha);
    try {
      const c = await gh<GhCommit>(`/repos/${owner}/${name}/commits/${sha}`, token);
      const iso = c.commit?.committer?.date;
      if (iso) dates[sha] = toMs(iso);
      fetched++;
    } catch {
      break; // rate limited / unreachable - stop targeted lookups
    }
  }
}

export async function fetchRepoReleases(
  repo: RepoConfig,
  token: string | null,
  maxPages = 3
): Promise<ReleaseItem[]> {
  const repoSlug = `${repo.owner}/${repo.name}`;
  const tagShas = await fetchTagShas(repo.owner, repo.name, token);
  const commitDates = await fetchCommitDates(repo.owner, repo.name, token);
  const rawReleases: GhRelease[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const raw = await gh<GhRelease[]>(
      `/repos/${repo.owner}/${repo.name}/releases?per_page=50&page=${page}`,
      token
    );
    for (const r of raw) {
      if (!r.draft) rawReleases.push(r);
    }
    if (raw.length < 50) break;
  }

  // Resolve tag dates for tags not covered by the batched commit lookup
  await resolveMissingCommitDates(
    repo.owner,
    repo.name,
    token,
    rawReleases.map((r) => tagShas[r.tag_name] ?? ""),
    commitDates
  );

  const out = timeSync(`map gh releases ${repoSlug} (${rawReleases.length} releases)`, () =>
    rawReleases.map((r) => mapRelease(repo.id, repoSlug, r, tagShas, commitDates))
  );

  // Newest by TAG date; badge the newest stable one as "Latest"
  out.sort((a, b) => b.publishedOrder - a.publishedOrder);
  const firstStable = out.find((r) => !r.isPrerelease);
  if (firstStable) firstStable.isLatest = true;
  return out;
}

function mapRun(repoId: string, repoSlug: string, r: GhRun): CIRun {
  const start = Date.parse(r.created_at);
  const end = Date.parse(r.updated_at);
  const status: CIRun["status"] =
    r.status !== "completed"
      ? "in_progress"
      : r.conclusion === "success"
      ? "success"
      : r.conclusion === "cancelled" || r.conclusion === "stale"
      ? "cancelled"
      : "failure";
  return {
    id: String(r.id),
    repoId,
    repoSlug,
    runNumber: r.run_number,
    workflowName: r.name ?? r.display_title ?? "Workflow",
    status,
    commitSha: r.head_sha.slice(0, 7),
    branch: r.head_branch ?? "-",
    duration: formatDurationMs(Math.max(0, end - start)),
    createdRelative: relativeFromNow(r.created_at),
    createdOrder: start,
    zipCount: 0,
    apkCount: 0,
    fileCount: 0,
    expiresIn: "",
    artifacts: [],
    artifactsLoaded: false,
  };
}

export async function fetchRepoRuns(
  repo: RepoConfig,
  token: string | null,
  maxPages = 2
): Promise<CIRun[]> {
  const repoSlug = `${repo.owner}/${repo.name}`;
  const out: CIRun[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const raw = await gh<{ workflow_runs: GhRun[] }>(
      `/repos/${repo.owner}/${repo.name}/actions/runs?per_page=50&page=${page}`,
      token
    );
    const runs = raw.workflow_runs ?? [];
    for (const r of runs) {
      out.push(mapRun(repo.id, repoSlug, r));
    }
    if (runs.length < 50) break;
  }

  return out;
}

/**
 * Fetch a SINGLE workflow run - 1 API request, vs a full refresh which costs
 * several (releases + runs pages + artifacts) per repo. Used to poll runs that
 * are still building.
 */
export async function fetchRunById(
  owner: string,
  name: string,
  runId: string,
  token: string | null
): Promise<CIRun> {
  const raw = await gh<GhRun>(`/repos/${owner}/${name}/actions/runs/${runId}`, token);
  return mapRun(`${owner}/${name}`, `${owner}/${name}`, raw);
}

export async function fetchRunArtifacts(
  owner: string,
  name: string,
  runId: string,
  token: string | null,
  maxPages = 10
): Promise<CIArtifact[]> {
  // Paginate so runs with 100+ artifacts (e.g. one zip per device) are fully
  // listed. The list endpoint already aggregates artifacts across all retry
  // attempts of the run, so every page must be fetched to show them all.
  const out: CIArtifact[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const raw = await gh<{ total_count: number; artifacts: GhArtifact[] }>(
      `/repos/${owner}/${name}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`,
      token
    );
    const batch = raw.artifacts ?? [];
    for (const a of batch) {
      const fileName = /\.[a-z0-9]+$/i.test(a.name) ? a.name : `${a.name}.zip`;
      const extKind = getFileExtKind(fileName);
      out.push({
        id: String(a.id),
        name: a.name,
        fileName,
        sizeBytes: a.size_in_bytes,
        sizeLabel: formatBytes(a.size_in_bytes),
        expiresIn: a.expired ? "expired" : a.expires_at ? expiryLabel(a.expires_at) : "",
        nestedZip: true,
        extKind,
        hasAnyKernelSh: extKind === "zip" && looksLikeAk3(fileName),
        downloadUrl: `${API_BASE}/repos/${owner}/${name}/actions/artifacts/${a.id}/zip`,
      });
    }
    if (batch.length < 100) break;
    if (typeof raw.total_count === "number" && out.length >= raw.total_count) break;
  }
  return out;
}


