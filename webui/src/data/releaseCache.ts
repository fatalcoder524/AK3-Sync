/**
 * On-disk shape of `cache/releases/<owner__repo>.json`.
 *
 * The cache used to store the rendered `ReleaseItem` objects verbatim: every
 * asset carried its own size label, extension kind, AnyKernel3 flag, both URLs
 * and a download count. Measured on a 90-asset release that is ~530 B per
 * asset, of which ~240 B is two URLs whose text differs from the next asset's
 * only in the file name - ninety copies of the same 78-character prefix.
 *
 * Only facts are stored now:
 *
 *   file     version, fetchedAt, shape, repoId, repo, apiBase?
 *   release  id, tag, commitSha, publishedOrder, uploadedOrder?, isPrerelease,
 *            downloadBase?
 *   asset    id, name, size, sha256?, url?, api?
 *
 * `downloadBase` is the whole release download prefix - tag included, because
 * the tag is part of the path (`/releases/download/<tag>/`) - so it is stored
 * once per release rather than once per asset. `apiBase` has no tag in it
 * (`/repos/<repo>/releases/assets/<id>`), so it is stored once per file.
 *
 * Both prefixes are **taken from a URL GitHub returned**, never rebuilt from
 * owner/repo/tag strings, so a tag containing `/` or `+` keeps whatever
 * encoding GitHub chose. `url` / `api` are written per asset only when that
 * asset's URL is not exactly `base + name` / `base + id`, which happens when
 * the file name itself needs percent-encoding.
 *
 * Everything else is derived on read by the same helpers `mapRelease` uses, so
 * a loaded cache and a fresh fetch agree field for field. `isLatest` is derived
 * with the same rule `fetchReleasesForRepo` applies after sorting.
 */

import type { ReleaseAsset, ReleaseItem } from "../types";
import {
  dateLabel,
  formatBytes,
  getFileExtKind,
  looksLikeAk3,
  relativeFromNow,
} from "./mockData";

/**
 * Marker for the trimmed layout. A cache file without it holds the old full
 * shape and is read as-is - that is what makes the upgrade free: no refetch,
 * no empty state, the file is rewritten in the new shape on its next save.
 */
export const RELEASE_CACHE_SHAPE = 2;

export interface StoredAsset {
  id: string;
  name: string;
  size: number;
  sha256?: string;
  /** Written only when this asset's URL is not `downloadBase + name`. */
  url?: string;
  /** Written only when this asset's URL is not `apiBase + id`. */
  api?: string;
}

export interface StoredRelease {
  id: string;
  tag: string;
  commitSha: string;
  publishedOrder: number;
  uploadedOrder?: number;
  isPrerelease: boolean;
  /**
   * `https://github.com/<repo>/releases/download/<tag>/` as GitHub wrote it -
   * the tag is in the path, so this is per release, not per file.
   */
  downloadBase?: string;
  assets: StoredAsset[];
}

export interface StoredReleasesFile {
  version: number;
  fetchedAt: number;
  shape: typeof RELEASE_CACHE_SHAPE;
  repoId: string;
  repo: string;
  /** `https://api.github.com/repos/<repo>/releases/assets/` */
  apiBase?: string;
  items: StoredRelease[];
}

/** True for a file written by `trimReleasesFile`. */
export function isStoredReleasesFile(value: unknown): value is StoredReleasesFile {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.shape === RELEASE_CACHE_SHAPE && Array.isArray(v.items);
}

/**
 * Render one repository's releases into the stored shape.
 *
 * The two URL prefixes are located by stripping the one part that must differ
 * per asset (`name` / `id`) from a real URL. If no asset matches - a cache
 * written by something that never had these URLs, say - the prefixes stay
 * undefined and every asset keeps its own URL, i.e. the old weight comes back
 * rather than a URL being guessed.
 */
export function trimReleasesFile(
  items: ReleaseItem[],
  fetchedAt: number,
  version: number
): StoredReleasesFile {
  const head = items[0];
  let apiBase: string | undefined;

  // `/repos/<repo>/releases/assets/` has no tag in it: one prefix per file.
  for (const item of items) {
    for (const a of item.assets) {
      if (a.apiDownloadUrl && a.apiDownloadUrl.endsWith(`/${a.id}`)) {
        apiBase = a.apiDownloadUrl.slice(0, a.apiDownloadUrl.length - a.id.length);
        break;
      }
    }
    if (apiBase) break;
  }

  // `/releases/download/<tag>/` does carry the tag: one prefix per release.
  const downloadBases = new Map<string, string | undefined>();
  for (const item of items) {
    let base: string | undefined;
    for (const a of item.assets) {
      if (a.downloadUrl && a.downloadUrl.endsWith(`/${a.name}`)) {
        base = a.downloadUrl.slice(0, a.downloadUrl.length - a.name.length);
        break;
      }
    }
    downloadBases.set(item.id, base);
  }

  const stored: StoredRelease[] = items.map((item) => {
    const downloadBase = downloadBases.get(item.id);
    const assets: StoredAsset[] = item.assets.map((a) => {
      const asset: StoredAsset = { id: a.id, name: a.name, size: a.sizeBytes };
      if (a.sha256) asset.sha256 = a.sha256;
      // Only assets whose URL is not reproducible from the shared prefix carry
      // their own copy. A plain file name - letters, digits, `.`, `_`, `-` -
      // never needs one.
      if (a.downloadUrl && (!downloadBase || a.downloadUrl !== downloadBase + a.name)) {
        asset.url = a.downloadUrl;
      }
      if (a.apiDownloadUrl && (!apiBase || a.apiDownloadUrl !== apiBase + a.id)) {
        asset.api = a.apiDownloadUrl;
      }
      return asset;
    });

    const release: StoredRelease = {
      id: item.id,
      tag: item.tag,
      commitSha: item.commitSha,
      publishedOrder: item.publishedOrder,
      isPrerelease: item.isPrerelease,
      assets,
    };
    if (downloadBase) release.downloadBase = downloadBase;
    // `uploadedOrder` is the timestamp `uploadedAt`/`uploadedRelative` used to
    // be frozen from; keeping the number instead of the two labels means the
    // text is recomputed at load and stops going stale.
    const uploadedOrder = item.uploadedOrder ?? uploadedTimestamp(item);
    if (uploadedOrder > 0) release.uploadedOrder = uploadedOrder;
    return release;
  });

  const file: StoredReleasesFile = {
    version,
    fetchedAt,
    shape: RELEASE_CACHE_SHAPE,
    repoId: head?.repoId ?? "unknown",
    repo: head?.repoSlug ?? "",
    items: stored,
  };
  if (apiBase) file.apiBase = apiBase;
  return file;
}

/**
 * Recover the timestamp behind `uploadedAt` / `uploadedRelative` for items that
 * predate `ReleaseItem.uploadedOrder` (an old in-memory item restored by the
 * delete-undo path, say). New items always carry the number already. It is a
 * display-only field: if the label cannot be parsed the release keeps no upload
 * date, exactly as a release GitHub reported without one.
 */
function uploadedTimestamp(item: ReleaseItem): number {
  if (!item.uploadedAt) return 0;
  const t = Date.parse(item.uploadedAt);
  return Number.isFinite(t) ? t : 0;
}

/** Expand a stored file back into the in-memory `ReleaseItem` shape. */
export function hydrateReleasesFile(file: StoredReleasesFile): ReleaseItem[] {
  const repoId = file.repoId ?? "";
  const repoSlug = file.repo ?? "";
  const apiBase = file.apiBase ?? null;

  const items: ReleaseItem[] = file.items.map((r) => {
    const downloadBase = r.downloadBase ?? null;
    const rawAssets = Array.isArray(r.assets) ? r.assets : [];
    const assets: ReleaseAsset[] = rawAssets.map((a) => {
      const extKind = getFileExtKind(a.name);
      const asset: ReleaseAsset = {
        id: a.id,
        name: a.name,
        sizeBytes: a.size,
        sizeLabel: formatBytes(a.size),
        extKind,
        hasAnyKernelSh: extKind === "zip" && looksLikeAk3(a.name),
      };
      if (a.sha256) asset.sha256 = a.sha256;
      const downloadUrl = a.url ?? (downloadBase ? downloadBase + a.name : undefined);
      if (downloadUrl) asset.downloadUrl = downloadUrl;
      const apiDownloadUrl = a.api ?? (apiBase ? apiBase + a.id : undefined);
      if (apiDownloadUrl) asset.apiDownloadUrl = apiDownloadUrl;
      return asset;
    });

    let zipCount = 0;
    let apkCount = 0;
    for (const a of assets) {
      if (a.extKind === "zip") zipCount++;
      else if (a.extKind === "apk") apkCount++;
    }

    const order = typeof r.publishedOrder === "number" ? r.publishedOrder : 0;
    const uploaded = typeof r.uploadedOrder === "number" ? r.uploadedOrder : 0;

    return {
      id: r.id,
      repoId,
      repoSlug,
      tag: r.tag,
      commitSha: r.commitSha ?? "",
      publishedAt: order ? dateLabel(order) : "",
      publishedRelative: order ? relativeFromNow(order) : "",
      publishedOrder: order,
      uploadedAt: uploaded ? dateLabel(uploaded) : undefined,
      uploadedRelative: uploaded ? relativeFromNow(uploaded) : undefined,
      uploadedOrder: uploaded || undefined,
      isLatest: false,
      isPrerelease: Boolean(r.isPrerelease),
      zipCount,
      apkCount,
      fileCount: zipCount + apkCount,
      assets,
    };
  });

  // Same rule as the fetch path (`fetchReleasesForRepo`): the newest release by
  // tag date that is not a prerelease carries the "Latest" badge. Repeated here
  // so a cache load cannot disagree with a refresh.
  let latest: ReleaseItem | undefined;
  for (const item of items) {
    if (item.isPrerelease) continue;
    if (!latest || item.publishedOrder > latest.publishedOrder) latest = item;
  }
  if (latest) latest.isLatest = true;

  return items;
}

/** The items of one cache file, expanded if it is the trimmed layout. */
export function releasesFileItems<T>(file: {
  items: T[] | StoredRelease[];
}): T[] {
  if (isStoredReleasesFile(file)) {
    return hydrateReleasesFile(file) as unknown as T[];
  }
  return file.items as T[];
}
