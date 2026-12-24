import type {
  ApiKeyConfig,
  AppSettings,
  CIRun,
  DownloadedPackage,
  InstallRecord,
  ReleaseItem,
  RepoConfig,
} from "../types";
import { migrateLegacyStorage } from "./migrate";
import { deleteRelPath, purgeModuleStorage, type DeleteResult } from "./deletion";
import { runKsuExec, shQuote } from "./ksuExec";
import { timeAsync } from "./perf";
import { gunzipSync, gzipSync } from "fflate";
import { INITIAL_API_KEY, INITIAL_SETTINGS } from "./mockData";
import {
  releasesFileItems,
  trimReleasesFile,
  type StoredReleasesFile,
} from "./releaseCache";
import {
  BACKEND_META,
  KSU_STORAGE_DIR,
  STORAGE_DIR,
  activateFileStore,
  clearAllBrowserStores,
  createOpfsStore,
  createStoreForBackend,
  getFileStore,
  hasKernelSuIO,
  hasKernelSuNextIO,
  hasKernelSuShell,
  readBackendPreference,
  removePrefixedLocalStorageKeys,
  resetFileStore,
  resolveAutoBackend,
  utf8ByteLength,
  writeBackendPreference,
  type BackendPreference,
  type FileStore,
  type FileStoreBackend,
  type KernelSuMethod,
  type StoredFileEntry,
  type WriteResult,
} from "./fileStore";

export const STORAGE_VERSION = 2;

/** Subfolder inside the active storage backend root where downloaded binaries live. */
export const DOWNLOADS_ROOT = "downloads";

export const DATA_FILES = {
  config: "config.json",
  history: "history.json",
  releases: "cache/releases.json",
  runs: "cache/runs.json",
} as const;

export type DataFilePath = (typeof DATA_FILES)[keyof typeof DATA_FILES];

/**
 * `cache/releases.json` and `cache/runs.json` were one file each, so every boot
 * read and parsed the entire cache in a single unbroken `JSON.parse`, and every
 * refresh of one repository rewrote all four repositories' data.
 *
 * The cache is now one file per repository:
 *
 *     cache/releases/<owner__repo>.json
 *     cache/runs/<owner__repo>.json
 *
 * Same bytes, same items, four smaller parses instead of one big one, and a
 * refresh only rewrites the repository that changed. The old single files are
 * still read once and split on first boot, then removed.
 */
export const CACHE_KIND_DIR = {
  releases: "cache/releases",
  runs: "cache/runs",
} as const;

export type CacheKind = keyof typeof CACHE_KIND_DIR;

/**
 * The on-disk name for a repository: `owner__repo`.
 *
 * GitHub owner names are limited to alphanumerics and hyphens - they can never
 * contain `_` - so the first `__` is always the separator and the name can be
 * read back. A repository *name* may contain `__` (it stays after the
 * separator) and `/` cannot appear in either part. Nothing parses these names
 * back today; they are purely the bucket a file sits in, and the `repoId`
 * inside each item remains the identity.
 */
export function repoKeyFor(repoSlugOrId: string): string {
  return sanitizePathSegment(String(repoSlugOrId).replace("/", "__"));
}

/** Path of one repository's cache file. */
export function cacheFilePath(kind: CacheKind, repoSlugOrId: string): string {
  return `${CACHE_KIND_DIR[kind]}/${repoKeyFor(repoSlugOrId)}.json`;
}

/** True for anything that holds cached GitHub data - either layout. */
export function isCachePath(path: string): boolean {
  return (
    path === DATA_FILES.releases ||
    path === DATA_FILES.runs ||
    path.startsWith(`${CACHE_KIND_DIR.releases}/`) ||
    path.startsWith(`${CACHE_KIND_DIR.runs}/`)
  );
}

/** The legacy single-file path for a cache kind. */
function legacyCachePath(kind: CacheKind): DataFilePath {
  return kind === "releases" ? DATA_FILES.releases : DATA_FILES.runs;
}

export interface CacheWriteResult extends WriteResult {
  trimmed?: boolean;
}

export const KNOWN_DATA_FILE_ORDER: ReadonlyArray<DataFilePath> = [
  DATA_FILES.config,
  DATA_FILES.history,
  DATA_FILES.releases,
  DATA_FILES.runs,
];

/** Old single-blob `localStorage` key - read once for migration, never written. */
const LEGACY_LOCAL_STORAGE_KEY = "ak3flash.cache.v1";

const MAX_RELEASES_PER_REPO = 200;
const MAX_RUNS_PER_REPO = 150;
const MAX_HISTORY_ITEMS = 500;

export interface ConfigFile {
  version: typeof STORAGE_VERSION;
  updatedAt: number;
  repos: RepoConfig[];
  apiKey: ApiKeyConfig;
  settings: AppSettings;
}

export interface HistoryFile {
  version: typeof STORAGE_VERSION;
  updatedAt: number;
  downloads: DownloadedPackage[];
  installs: InstallRecord[];
}

export interface ReleasesCacheFile {
  version: typeof STORAGE_VERSION;
  fetchedAt: number;
  items: ReleaseItem[];
}

export interface RunsCacheFile {
  version: typeof STORAGE_VERSION;
  fetchedAt: number;
  items: CIRun[];
}

export interface StorageStats {
  backend: FileStoreBackend;
  preference: BackendPreference;
  method?: KernelSuMethod;
  label: string;
  rootPath: string;
  persistent: boolean;
  unavailableReason?: string;
  files: StoredFileEntry[];
  totalBytes: number;
  cacheBytes: number;
  hasCacheFiles: boolean;
}

export const INITIAL_STORAGE_STATS: StorageStats = {
  backend: "opfs",
  preference: "auto",
  label: BACKEND_META.opfs.label,
  rootPath: `${STORAGE_DIR}/`,
  persistent: true,
  files: [],
  totalBytes: 0,
  cacheBytes: 0,
  hasCacheFiles: false,
};

export interface LoadedAppData {
  config: ConfigFile | null;
  history: HistoryFile | null;
  releases: ReleasesCacheFile | null;
  runs: RunsCacheFile | null;
  stats: StorageStats;
  migratedFromLegacy: boolean;
}

function trimRepoScoped<T extends { repoId: string }>(items: T[], max: number): T[] {
  const counts: Record<string, number> = {};
  const out: T[] = [];
  for (const item of items) {
    const n = counts[item.repoId] ?? 0;
    if (n >= max) continue;
    counts[item.repoId] = n + 1;
    out.push(item);
  }
  return out;
}

async function readJson<T>(
  store: FileStore,
  relPath: string,
  validate: (value: unknown) => value is T
): Promise<T | null> {
  try {
    const raw = await timeAsync(`read ${relPath}`, () => store.readText(relPath));
    if (!raw) return null;
    // Parsing 12 MB of JSON is one unbroken task; name it so a freeze has a
    // suspect instead of a shrug.
    const parsed = await timeAsync(`parse ${relPath} (${utf8ByteLength(raw)} B)`, async () =>
      JSON.parse(raw) as unknown
    );
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJson(store: FileStore, relPath: string, payload: unknown): Promise<WriteResult> {
  // Named and timed: a silent `JSON.stringify` of the 12 MB release cache is
  // exactly the kind of two-second block that looks like "the app is slow".
  const json = await timeAsync(`stringify ${relPath}`, async () => JSON.stringify(payload));
  try {
    return await timeAsync(`write ${relPath} (${utf8ByteLength(json)} B)`, () =>
      store.writeText(relPath, json)
    );
  } catch {
    return { ok: false, bytes: utf8ByteLength(json) };
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isConfigFile(v: unknown): v is ConfigFile {
  return isObject(v) && v.version === STORAGE_VERSION && Array.isArray(v.repos);
}

function isHistoryFile(v: unknown): v is HistoryFile {
  return (
    isObject(v) &&
    v.version === STORAGE_VERSION &&
    Array.isArray(v.downloads) &&
    Array.isArray(v.installs)
  );
}

function isReleasesCacheFile(v: unknown): v is ReleasesCacheFile {
  return isObject(v) && v.version === STORAGE_VERSION && Array.isArray(v.items);
}

function isRunsCacheFile(v: unknown): v is RunsCacheFile {
  return isObject(v) && v.version === STORAGE_VERSION && Array.isArray(v.items);
}

interface LegacyCacheV1 {
  version: 1;
  savedAt?: number;
  repos: RepoConfig[];
  apiKey?: ApiKeyConfig;
  settings?: AppSettings;
  releases?: ReleaseItem[];
  runs?: CIRun[];
  downloads?: DownloadedPackage[];
  installs?: InstallRecord[];
}

function readLegacyLocalStorage(): LegacyCacheV1 | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.repos)) return null;
    return parsed as unknown as LegacyCacheV1;
  } catch {
    return null;
  }
}

function removeLegacyLocalStorage(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

function readPrefixedLocalStorageJson<T>(
  relPath: DataFilePath,
  validate: (value: unknown) => value is T
): T | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(`${STORAGE_DIR}/${relPath}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The same shape as `computeStats`, minus the directory walk. */
function statsWithoutListing(store: FileStore): StorageStats {
  return {
    backend: store.backend,
    preference: readBackendPreference(),
    method: store.method,
    label: store.label,
    rootPath: store.rootPath,
    persistent: store.persistent,
    unavailableReason: store.unavailableReason,
    files: [],
    totalBytes: 0,
    cacheBytes: 0,
    hasCacheFiles: false,
  };
}

async function computeStats(store: FileStore): Promise<StorageStats> {
  let files: StoredFileEntry[] = [];
  try {
    files = await timeAsync("computeStats walk", () => store.list());
  } catch {
    files = [];
  }

  const orderIndex = (path: string) => {
    const idx = (KNOWN_DATA_FILE_ORDER as ReadonlyArray<string>).indexOf(path);
    return idx === -1 ? KNOWN_DATA_FILE_ORDER.length : idx;
  };
  files.sort((a, b) => orderIndex(a.path) - orderIndex(b.path) || a.path.localeCompare(b.path));

  // `secrets/` holds the encrypted PAT - not part of the JSON cache.
  files = files.filter((f) => f.path !== SECRET_FILES.githubToken && !f.path.startsWith("secrets/"));

  let totalBytes = 0;
  let cacheBytes = 0;
  let hasCacheFiles = false;
  for (const f of files) {
    totalBytes += f.bytes;
    if (isCachePath(f.path)) {
      cacheBytes += f.bytes;
      hasCacheFiles = true;
    }
  }

  return {
    backend: store.backend,
    preference: readBackendPreference(),
    method: store.method,
    label: store.label,
    rootPath: store.rootPath,
    persistent: store.persistent,
    unavailableReason: store.unavailableReason,
    files,
    totalBytes,
    cacheBytes,
    hasCacheFiles,
  };
}

export async function getStorageStats(): Promise<StorageStats> {
  const store = await getFileStore();
  return computeStats(store);
}

export interface StoreFilesData {
  config: ConfigFile | null;
  history: HistoryFile | null;
  releases: ReleasesCacheFile | null;
  runs: RunsCacheFile | null;
}

/* ------------------------------------------------------------------ */
/* Has the old single-file layout been migrated?                       */
/* ------------------------------------------------------------------ */

const CACHE_LAYOUT_KEY = "ak3sync.cache.layout";
const CACHE_LAYOUT_VERSION = "2";

function cacheLayoutMigrated(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(CACHE_LAYOUT_KEY) === CACHE_LAYOUT_VERSION;
  } catch {
    return false;
  }
}

function markCacheLayoutMigrated(): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CACHE_LAYOUT_KEY, CACHE_LAYOUT_VERSION);
  } catch {
    // Blocked storage only costs one wasted probe on the next boot.
  }
}

/**
 * Read one cache kind: every per-repository file, plus the old single file.
 *
 * The old file is split here the first time it is seen - its items go into
 * `cache/<kind>/<repo>.json` and the file is removed, so a device upgrading
 * from the single-file layout keeps its cache instead of looking empty, and
 * pays the big parse exactly once.
 */
async function readRepoScopedCache<T extends { repoId: string }>(
  store: FileStore,
  kind: CacheKind,
  validate: (value: unknown) => value is { version: typeof STORAGE_VERSION; fetchedAt: number; items: T[] },
  repoIds?: readonly string[]
): Promise<{ version: typeof STORAGE_VERSION; fetchedAt: number; items: T[] } | null> {
  const dir = CACHE_KIND_DIR[kind];
  const legacyPath = legacyCachePath(kind);

  // With the repository list known, the file names are known too - no directory
  // walk, and `skipStats` keeps that promise on the boot path. Below, without a
  // config, the tree has to be listed (first boot after a reset, or an orphan).
  let paths: string[] = [];
  if (repoIds && repoIds.length > 0) {
    paths = repoIds.map((repoId) => cacheFilePath(kind, repoId));
  } else {
    try {
      const entries = await timeAsync(`list ${dir}`, () => store.list());
      paths = entries
        .map((entry) => entry.path)
        .filter((path) => path.startsWith(`${dir}/`) && path.endsWith(".json"))
        .sort();
    } catch {
      paths = [];
    }
  }

  const files = await Promise.all(paths.map((path) => readCacheFile(store, path, validate)));

  let items: T[] = [];
  let fetchedAt = 0;
  let sawFile = false;
  for (const file of files) {
    if (!file) continue;
    sawFile = true;
    // A releases file may hold the trimmed layout, whose fields are derived on
    // read; runs files are stored as-is.
    items.push(...(kind === "releases" ? releasesFileItems<T>(file) : file.items));
    fetchedAt = Math.max(fetchedAt, file.fetchedAt || 0);
  }

  // The old single file is read only when the new layout has nothing to offer.
  //
  // Asking "does `cache/releases.json` exist?" costs a full shell round-trip
  // even when it does not - 870 ms for releases.json and 472 ms for runs.json
  // on FinaSU. The first version of this skipped the probe once a flag had been
  // written to localStorage, but the KSUN WebView did not keep that flag, so
  // both probes ran on every single boot. The per-repository files are the
  // evidence that the split already happened, and they cost nothing extra to
  // look at: they were being read anyway.
  const probeLegacy = !sawFile && !cacheLayoutMigrated();
  const legacy = probeLegacy ? await readCacheFile(store, legacyPath, validate) : null;

  if (legacy && (legacy.items.length > 0 || (legacy.fetchedAt ?? 0) > 0)) {
    if (!sawFile) {
      // First boot after the change: keep everything, in the new layout.
      const split = await writeRepoScopedCacheWithQuotaRetry(
        store,
        kind,
        legacy.items,
        legacy.fetchedAt ?? Date.now(),
        kind === "releases" ? MAX_RELEASES_PER_REPO : MAX_RUNS_PER_REPO
      ).catch(() => null);
      if (split?.ok !== false) {
        items =
          kind === "releases"
            ? releasesFileItems<T>(legacy)
            : (legacy.items as T[]);
        fetchedAt = Math.max(fetchedAt, legacy.fetchedAt || 0);
        sawFile = true;
        console.info(
          `[ak3-sync/storage] split ${legacyPath} into ${dir}/ (${legacy.items.length} items)`
        );
      }
    } else {
      // Per-repository files already exist: the old file is stale.
      await store.remove(legacyPath).catch(() => undefined);
    }
  }

  // Remember the outcome so the next boot does not pay for the probe again. A
  // failed split leaves the marker alone on purpose: a lost cache would then be
  // retried next time instead of abandoned.
  // Nothing to migrate, or the migration worked: either way the probe is done.
  // A failed split deliberately does not mark, so the cache is retried.
  if (probeLegacy && (!legacy || sawFile)) markCacheLayoutMigrated();

  if (!sawFile) return null;
  return { version: STORAGE_VERSION, fetchedAt, items };
}

/* ------------------------------------------------------------------ */
/* Large cache files, stored compressed                                */
/* ------------------------------------------------------------------ */

/**
 * Files at or above this size are stored compressed; smaller ones stay plain.
 *
 * This was raised to 6 MiB when the trimmed cache cut the big file from 11 MB
 * to 3.6 MB, on the theory that the remaining bytes were no longer worth
 * compressing. A boot on FinaSU disproved it, and the comparison was clean:
 * the same file, same device, one variable -
 *
 *   compressed (1.37 MB on disk): read 822 ms + decompress 60 ms  =  882 ms
 *   plain      (3.6 MB on disk):  read 1142 ms                    = 1142 ms
 *
 * Reading over the shell bridge costs roughly 145 ms per MB on that device,
 * while decompressing 3.6 MB costs 60 ms. Moving the bytes is the expensive
 * part, so compression pays for its ~196 ms encode after about one boot.
 * Writes are a different story (~257 ms fixed + ~23 ms per MB) - a write barely
 * notices the bytes, a read very much does.
 *
 * Small files stay plain: they are readable in the inspector, greppable on
 * disk, and never make a 392 B file pay for an encode.
 */
const CACHE_COMPRESS_THRESHOLD = 1_048_576;
const CACHE_COMPRESSION = "gzip+base64";

interface CompressedCacheFile {
  version: typeof STORAGE_VERSION;
  compression: typeof CACHE_COMPRESSION;
  fetchedAt: number;
  /** Size of the JSON before compression, so the report can show both. */
  jsonBytes: number;
  /** gzip of the JSON, base64. */
  payload: string;
}

function isCompressedCacheFile(value: unknown): value is CompressedCacheFile {
  return (
    isObject(value) &&
    value.compression === CACHE_COMPRESSION &&
    typeof value.payload === "string"
  );
}

/**
 * gzip to base64, preferring the browser's own `CompressionStream`.
 *
 * That path runs in native code, so 11 MB does not become a main-thread block
 * the way a synchronous JS encoder would. `fflate` is the fallback for WebViews
 * without it - slower, still correct, and it is already in the bundle.
 */
async function gzipToBase64(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === "function") {
    try {
      const stream = new Blob([bytes.slice().buffer as ArrayBuffer])
        .stream()
        .pipeThrough(new CompressionStream("gzip"));
      const packed = await new Response(stream).arrayBuffer();
      return bytesToBase64(new Uint8Array(packed));
    } catch {
      /* fall back below */
    }
  }
  return bytesToBase64(gzipSync(bytes, { level: 1 }));
}

async function gunzipFromBase64(base64: string): Promise<string> {
  const bytes = base64ToBytes(base64);
  if (bytes.length === 0) throw new Error("empty payload");
  if (typeof DecompressionStream === "function") {
    try {
      const stream = new Blob([bytes.slice().buffer as ArrayBuffer])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"));
      return await new Response(stream).text();
    } catch {
      /* fall back below */
    }
  }
  return new TextDecoder().decode(gunzipSync(bytes));
}

/**
 * Write a cache file, compressed when it is large enough to be worth it.
 *
 * The file keeps its `.json` name: what changes is the JSON inside - a small
 * envelope holding the compressed payload. Readers go through `readCacheFile`,
 * which puts the original JSON back before anything validates or displays it.
 */
async function writeCacheFile(
  store: FileStore,
  relPath: string,
  payload: CacheFilePayload
): Promise<WriteResult> {
  const json = await timeAsync(`stringify ${relPath}`, async () => JSON.stringify(payload));
  const jsonBytes = utf8ByteLength(json);
  try {
    if (jsonBytes >= CACHE_COMPRESS_THRESHOLD) {
      const packed = await timeAsync(`compress ${relPath} (${jsonBytes} B)`, () =>
        gzipToBase64(json)
      );
      const envelope: CompressedCacheFile = {
        version: STORAGE_VERSION,
        compression: CACHE_COMPRESSION,
        fetchedAt: payload.fetchedAt ?? 0,
        jsonBytes,
        payload: packed,
      };
      const encoded = JSON.stringify(envelope);
      return await timeAsync(`write ${relPath} (${utf8ByteLength(encoded)} B)`, () =>
        store.writeText(relPath, encoded)
      );
    }
    return await timeAsync(`write ${relPath} (${jsonBytes} B)`, () =>
      store.writeText(relPath, json)
    );
  } catch (err) {
    return {
      ok: false,
      bytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Read a cache file written by `writeCacheFile`, plain or compressed. */
async function readCacheFile<T>(
  store: FileStore,
  relPath: string,
  validate: (value: unknown) => value is T
): Promise<T | null> {
  try {
    const raw = await timeAsync(`read ${relPath}`, () => store.readText(relPath));
    if (!raw) return null;
    const outer: unknown = JSON.parse(raw);
    if (isCompressedCacheFile(outer)) {
      const json = await timeAsync(`decompress ${relPath}`, () =>
        gunzipFromBase64(outer.payload)
      );
      const inner: unknown = JSON.parse(json);
      return validate(inner) ? inner : null;
    }
    return validate(outer) ? outer : null;
  } catch (err) {
    // A damaged payload reads as "no cache" - the app then refetches instead of
    // failing to boot. It says so, because a silent fallback is how a broken
    // file stays invisible.
    console.error(`[ak3-sync/storage] ${relPath} could not be read:`, err);
    return null;
  }
}

/**
 * The JSON a cache file holds, with the compression envelope removed.
 *
 * The inspector and the "download this file" action both mean "show me the
 * data", not "show me how it is stored" - so a compressed file is expanded
 * before it is displayed or exported. The size shown stays the size on disk,
 * because that is what the storage report is about.
 */
async function expandCacheEnvelope(raw: string): Promise<string> {
  try {
    const outer: unknown = JSON.parse(raw);
    if (!isCompressedCacheFile(outer)) return raw;
    return await gunzipFromBase64(outer.payload);
  } catch {
    return raw;
  }
}

/** Remove every file of one cache kind, including the old single file. */
async function removeCacheFiles(store: FileStore, kind: CacheKind): Promise<string[]> {
  const dir = CACHE_KIND_DIR[kind];
  const removed: string[] = [];
  let paths: string[] = [];
  try {
    paths = (await store.list()).map((entry) => entry.path);
  } catch {
    paths = [];
  }
  for (const path of paths.filter((p) => p.startsWith(`${dir}/`))) {
    try {
      await store.remove(path);
      removed.push(path);
    } catch {
      /* best effort, as everywhere else */
    }
  }
  await store.remove(legacyCachePath(kind)).catch(() => undefined);
  return removed;
}

async function readStoreFiles(
  store: FileStore,
  skipConfig = false,
  repoIds?: readonly string[]
): Promise<StoreFilesData> {
  const [config, history, releases, runs] = await Promise.all([
    skipConfig ? Promise.resolve(null) : readJson(store, DATA_FILES.config, isConfigFile),
    readJson(store, DATA_FILES.history, isHistoryFile),
    readRepoScopedCache(store, "releases", isReleasesCacheFile, repoIds),
    readRepoScopedCache(store, "runs", isRunsCacheFile, repoIds),
  ]);
  return { config, history, releases, runs };
}

/**
 * Load all JSON data files on startup.
 * When preference is `"auto"` and no v2 files exist yet, migrates any legacy
 * `localStorage` entry once (deleting the old key only on persistent storage).
 */
/**
 * Read `config.json` and nothing else.
 *
 * The caches can be hundreds of KB and, on a shell-backed store, each file
 * costs a `ksu.exec`. Waiting for all of them before showing a single pixel is
 * what made the app feel frozen on a slow manager. Layout, language, theme and
 * the repository list all come from this one file.
 */
export async function loadConfigOnly(): Promise<{ config: ConfigFile | null }> {
  await migrateLegacyStorage();
  const store = await getFileStore();
  const config = await readJson(store, DATA_FILES.config, isConfigFile).catch(() => null);
  return { config };
}

/**
 * Read only the two caches.
 *
 * Used after one file is deleted: a per-repository file is one of several, so
 * the truthful state is "whatever is left on disk" - not a guess about which
 * items in memory belonged to the file that just went.
 */
export async function loadCachesOnly(repoIds?: readonly string[]): Promise<{
  releases: ReleasesCacheFile | null;
  runs: RunsCacheFile | null;
}> {
  const store = await getFileStore();
  const [releases, runs] = await Promise.all([
    readRepoScopedCache(store, "releases", isReleasesCacheFile, repoIds),
    readRepoScopedCache(store, "runs", isRunsCacheFile, repoIds),
  ]);
  return { releases, runs };
}

export async function loadAllData(
  options: { config?: ConfigFile | null; skipStats?: boolean } = {}
): Promise<LoadedAppData> {
  // Rename migration (`kernel_flasher_webui` -> `ak3sync`) must finish before
  // the store is opened, or the first boot after the rename looks empty.
  await migrateLegacyStorage();

  const store = await getFileStore();
  const isAuto = readBackendPreference() === "auto";

  const prefetchedConfig = options.config !== undefined;
  // The repository list decides which cache files to open, so read the config
  // first - one small file, and it removes a directory walk from boot.
  const bootConfig =
    options.config ?? (await readJson(store, DATA_FILES.config, isConfigFile).catch(() => null));
  const repoIds = (bootConfig?.repos ?? []).map((repo) => `${repo.owner}/${repo.name}`);

  let { config, history, releases, runs } = await readStoreFiles(
    store,
    prefetchedConfig,
    repoIds
  );
  if (prefetchedConfig) config = options.config ?? null;
  let migratedFromLegacy = false;

  if (isAuto && !config && !history && !releases && !runs && store.backend !== "localStorage") {
    // If OPFS or KernelSU FS became available on the same origin after running
    // on the per-file localStorage fallback, migrate those v2 files over once.
    const lsConfig = readPrefixedLocalStorageJson(DATA_FILES.config, isConfigFile);
    const lsHistory = readPrefixedLocalStorageJson(DATA_FILES.history, isHistoryFile);
    const lsReleases = readPrefixedLocalStorageJson(DATA_FILES.releases, isReleasesCacheFile);
    const lsRuns = readPrefixedLocalStorageJson(DATA_FILES.runs, isRunsCacheFile);

    if (lsConfig || lsHistory || lsReleases || lsRuns) {
      const writes: Array<Promise<WriteResult>> = [];
      if (lsConfig) {
        writes.push(writeJson(store, DATA_FILES.config, lsConfig));
        config = lsConfig;
      }
      if (lsHistory) {
        writes.push(writeJson(store, DATA_FILES.history, lsHistory));
        history = lsHistory;
      }
      if (lsReleases) {
        writes.push(
          writeRepoScopedCacheWithQuotaRetry(
            store,
            "releases",
            lsReleases.items,
            lsReleases.fetchedAt ?? Date.now(),
            MAX_RELEASES_PER_REPO
          )
        );
        releases = lsReleases;
      }
      if (lsRuns) {
        writes.push(
          writeRepoScopedCacheWithQuotaRetry(
            store,
            "runs",
            lsRuns.items,
            lsRuns.fetchedAt ?? Date.now(),
            MAX_RUNS_PER_REPO
          )
        );
        runs = lsRuns;
      }
      const results = await Promise.all(writes);
      migratedFromLegacy = true;
      if (store.persistent && results.every((r) => r.ok)) {
        removePrefixedLocalStorageKeys(STORAGE_DIR);
      }
    }
  }

  if (isAuto && !config && !history && !releases && !runs) {
    const legacy = readLegacyLocalStorage();
    if (legacy) {
      const now = Date.now();
      const legacyReleases = Array.isArray(legacy.releases) ? legacy.releases : [];
      const legacyRuns = Array.isArray(legacy.runs) ? legacy.runs : [];
      const hasFetched = legacyReleases.length > 0 || legacyRuns.length > 0;
      const fetchedAt = hasFetched ? legacy.savedAt ?? now : 0;

      const nextConfig: ConfigFile = {
        version: STORAGE_VERSION,
        updatedAt: now,
        repos: legacy.repos,
        apiKey: legacy.apiKey ?? INITIAL_API_KEY,
        settings: legacy.settings ?? INITIAL_SETTINGS,
      };
      const nextHistory: HistoryFile = {
        version: STORAGE_VERSION,
        updatedAt: now,
        downloads: Array.isArray(legacy.downloads) ? legacy.downloads.slice(0, MAX_HISTORY_ITEMS) : [],
        installs: Array.isArray(legacy.installs) ? legacy.installs.slice(0, MAX_HISTORY_ITEMS) : [],
      };

      const writes: Array<Promise<WriteResult>> = [
        writeJson(store, DATA_FILES.config, nextConfig),
      ];
      if (nextHistory.downloads.length > 0 || nextHistory.installs.length > 0) {
        writes.push(writeJson(store, DATA_FILES.history, nextHistory));
        history = nextHistory;
      }
      if (legacyReleases.length > 0) {
        const nextReleases: ReleasesCacheFile = {
          version: STORAGE_VERSION,
          fetchedAt,
          items: trimRepoScoped(legacyReleases, MAX_RELEASES_PER_REPO),
        };
        writes.push(
          writeRepoScopedCacheWithQuotaRetry(
            store,
            "releases",
            nextReleases.items,
            fetchedAt,
            MAX_RELEASES_PER_REPO
          )
        );
        releases = nextReleases;
      }
      if (legacyRuns.length > 0) {
        const nextRuns: RunsCacheFile = {
          version: STORAGE_VERSION,
          fetchedAt,
          items: trimRepoScoped(legacyRuns, MAX_RUNS_PER_REPO),
        };
        writes.push(
          writeRepoScopedCacheWithQuotaRetry(
            store,
            "runs",
            nextRuns.items,
            fetchedAt,
            MAX_RUNS_PER_REPO
          )
        );
        runs = nextRuns;
      }

      const results = await Promise.all(writes);
      config = nextConfig;
      migratedFromLegacy = true;

      if (store.persistent && results.every((r) => r.ok)) {
        removeLegacyLocalStorage();
      }
    }
  }

  const stats = options.skipStats ? statsWithoutListing(store) : await computeStats(store);
  return { config, history, releases, runs, stats, migratedFromLegacy };
}

export async function saveConfigFile(
  data: Pick<ConfigFile, "repos" | "apiKey" | "settings">
): Promise<WriteResult> {
  const store = await getFileStore();
  const payload: ConfigFile = {
    version: STORAGE_VERSION,
    updatedAt: Date.now(),
    repos: data.repos,
    // The PAT is kept in the secret store (secrets/github_token), never here.
    apiKey: { ...data.apiKey, token: "" },
    settings: data.settings,
  };
  return writeJson(store, DATA_FILES.config, payload);
}

export async function saveHistoryFile(
  data: Pick<HistoryFile, "downloads" | "installs">
): Promise<WriteResult> {
  const store = await getFileStore();
  if (data.downloads.length === 0 && data.installs.length === 0) {
    await store.remove(DATA_FILES.history);
    return { ok: true, bytes: 0 };
  }
  const payload: HistoryFile = {
    version: STORAGE_VERSION,
    updatedAt: Date.now(),
    downloads: data.downloads.slice(0, MAX_HISTORY_ITEMS),
    installs: data.installs.slice(0, MAX_HISTORY_ITEMS),
  };
  return writeJson(store, DATA_FILES.history, payload);
}

/** Anything a cache file can be: `version` + `fetchedAt` are all the writer reads. */
type CacheFilePayload = StoredReleasesFile | { version: number; fetchedAt: number; items: unknown[] };

/**
 * What one cache file holds.
 *
 * Releases are rendered on disk into the trimmed shape (`releaseCache.ts`):
 * only facts, with the shared URL prefixes hoisted to the file header. Runs
 * have no derived fields and are written as they are.
 */
function cacheFilePayload<T extends { repoId: string }>(
  kind: CacheKind,
  items: T[],
  fetchedAt: number
): CacheFilePayload {
  if (kind === "releases") {
    return trimReleasesFile(items as unknown as ReleaseItem[], fetchedAt, STORAGE_VERSION);
  }
  return { version: STORAGE_VERSION, fetchedAt, items };
}

async function writeRepoScopedCacheWithQuotaRetry<T extends { repoId: string }>(
  store: FileStore,
  kind: CacheKind,
  items: T[],
  fetchedAt: number,
  defaultMax: number,
  changedRepoIds?: readonly string[]
): Promise<CacheWriteResult> {
  const byRepo = new Map<string, T[]>();
  for (const item of items) {
    const repoId = item.repoId || "unknown";
    const bucket = byRepo.get(repoId);
    if (bucket) bucket.push(item);
    else byRepo.set(repoId, [item]);
  }

  let ok = true;
  let bytes = 0;
  let trimmed = false;
  let error: string | undefined;

  // Only the repositories whose data actually changed are written. A full
  // refresh fetches one repository at a time and saves after each, and before
  // this every one of those saves rewrote all of them: four repositories meant
  // sixteen writes of the same bytes, and - with large files compressed - four
  // compressions of the same 11 MB file.
  const groups = Array.from(byRepo);
  const targets =
    changedRepoIds && changedRepoIds.length > 0
      ? groups.filter(([repoId]) => changedRepoIds.includes(repoId))
      : groups;

  await Promise.all(
    targets.map(async ([repoId, repoItems]) => {
      const relPath = cacheFilePath(kind, repoId);
      const primary = trimRepoScoped(repoItems, defaultMax);
      let result = await writeCacheFile(
        store,
        relPath,
        cacheFilePayload(kind, primary, fetchedAt)
      );

      // Browser localStorage shares a ~5 MB origin cap: keep fewer newest
      // entries for this repository instead of losing the file entirely.
      if (!result.ok && store.backend === "localStorage") {
        let previous = primary.length;
        for (const cap of [60, 30, 15, 8].filter((n) => n < defaultMax)) {
          const fewer = trimRepoScoped(repoItems, cap);
          if (fewer.length >= previous) continue;
          previous = fewer.length;
          result = await writeCacheFile(
            store,
            relPath,
            cacheFilePayload(kind, fewer, fetchedAt)
          );
          trimmed = true;
          if (result.ok) break;
        }
      }

      ok = ok && result.ok;
      bytes += result.bytes ?? 0;
      if (!result.ok && result.error) error = result.error;
    })
  );

  // The single file is redundant once every repository has its own; leaving it
  // would make the next boot read the whole cache twice.
  if (ok) await store.remove(legacyCachePath(kind)).catch(() => undefined);
  return { ok, bytes, trimmed, error };
}

/**
 * Set while the user has cleared the GitHub cache. A refresh that was already
 * in flight would otherwise write `cache/*.json` back immediately, which looks
 * like the delete silently failing. Tapping refresh lifts it.
 */
let cacheWritesSuspended = false;

export function suspendCacheWrites(): void {
  cacheWritesSuspended = true;
}

export function resumeCacheWrites(): void {
  cacheWritesSuspended = false;
}

export function areCacheWritesSuspended(): boolean {
  return cacheWritesSuspended;
}

export async function saveReleasesCacheFile(
  items: ReleaseItem[],
  fetchedAt: number,
  /** Repositories whose data changed. Omitted = write every repository. */
  changedRepoIds?: readonly string[]
): Promise<CacheWriteResult> {
  const store = await getFileStore();
  if (cacheWritesSuspended) return { ok: true, bytes: 0 };
  if (items.length === 0 && !fetchedAt) {
    await removeCacheFiles(store, "releases");
    return { ok: true, bytes: 0 };
  }
  return writeRepoScopedCacheWithQuotaRetry(
    store,
    "releases",
    items,
    fetchedAt,
    MAX_RELEASES_PER_REPO,
    changedRepoIds
  );
}

export async function saveRunsCacheFile(
  items: CIRun[],
  fetchedAt: number,
  /** Repositories whose data changed. Omitted = write every repository. */
  changedRepoIds?: readonly string[]
): Promise<CacheWriteResult> {
  const store = await getFileStore();
  if (cacheWritesSuspended) return { ok: true, bytes: 0 };
  if (items.length === 0 && !fetchedAt) {
    await removeCacheFiles(store, "runs");
    return { ok: true, bytes: 0 };
  }
  return writeRepoScopedCacheWithQuotaRetry(
    store,
    "runs",
    items,
    fetchedAt,
    MAX_RUNS_PER_REPO,
    changedRepoIds
  );
}

/** Delete a single stored JSON file (e.g. `cache/releases.json` or `cache/runs.json`). */
/**
 * Deletes a data file and proves it happened.
 *
 * `FileStore.remove()` is best-effort: the KernelSU bridge swallows its own
 * errors, and a silently refused delete looked exactly like a success. Every
 * removal is verified, with a root `rm -f` fallback for real paths.
 */
/** Races a promise against a timeout so a stuck store queue cannot hang the UI. */
export async function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Deletes a data file and proves it happened.
 *
 * Two failure modes made "delete" look like a no-op on device:
 *   - `FileStore.remove()` is best-effort (the KernelSU bridge swallows its own
 *     errors), so a refused delete reported success;
 *   - the per-path write queue can sit on a path forever, in which case the
 *     await never returns and the UI never gets as far as a toast.
 *
 * For a real path under /data/adb the root shell deletes it outright, which
 * needs neither the bridge nor the queue. Everything else goes through the
 * store, with a timeout, and the result is checked either way.
 */
export async function removeFileVerified(store: FileStore, relPath: string): Promise<boolean> {
  const res = await deleteRelPath(store, relPath);
  return res.deleted;
}

export async function removeDataFile(relPath: DataFilePath): Promise<boolean> {
  return (await removeDataFileDetailed(relPath)).deleted;
}

/** Same delete, with the reason it failed attached - for the toast. */
export async function removeDataFileDetailed(relPath: string): Promise<DeleteResult> {
  const store = await getFileStore();
  return deleteRelPath(store, relPath);
}

const MAX_SEGMENT = 96;
// GitHub asset names routinely run past 120 chars; keep the extension intact.
const MAX_FILE_NAME = 200;

function cleanSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
}

function sanitizePathSegment(value: string): string {
  return cleanSegment(value).slice(0, MAX_SEGMENT) || "x";
}

/**
 * Sanitize a file name WITHOUT losing its extension. A naive `.slice(0, 64)`
 * chopped long asset names into `..._v2.4.0.` and the downloaded file ended up
 * with no extension, so flash tools could not pick it up.
 */
export function sanitizeFileName(value: string, max: number = MAX_FILE_NAME): string {
  const cleaned = cleanSegment(value) || "download";

  const dot = cleaned.lastIndexOf(".");
  const hasExt = dot > 0 && dot < cleaned.length - 1;
  const ext = hasExt ? cleaned.slice(dot) : "";
  const base = hasExt ? cleaned.slice(0, dot) : cleaned;

  // Extensions are kept intact; only the base name is trimmed to fit.
  const room = Math.max(8, max - ext.length);
  const trimmedBase = base.slice(0, room).replace(/[._-]+$/, "") || "download";

  // A trailing dot with empty extension is never valid on disk.
  return `${trimmedBase}${ext}`.replace(/\.$/, "");
}

/** True when the path is a file whose name carries a real extension. */
export function hasFileExtension(fileName: string): boolean {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 && dot < fileName.length - 1;
}

export interface DownloadPathParams {
  repoSlug: string;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  commitSha?: string;
  fileName: string;
}

/**
 * Build the on-disk path for a downloaded file:
 * `downloads/<owner__repo>/<releases|ci>/<tag | run-sha>/<fileName>`
 */
export function buildDownloadRelPath(params: DownloadPathParams): string {
  const repo = repoKeyFor(params.repoSlug);
  const kind = params.sourceKind === "ci" ? "ci" : "releases";
  const label = sanitizePathSegment(
    params.sourceKind === "ci"
      ? `${params.sourceLabel}-${params.commitSha ?? "x"}`
      : params.sourceLabel
  );
  const file = sanitizeFileName(params.fileName);
  return `${DOWNLOADS_ROOT}/${repo}/${kind}/${label}/${file}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const step = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(""));
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/[\r\n\s]+/g, "");
  if (!clean) return new Uint8Array(0);
  // `atob` throws on anything that is not base64. A key file left half-written
  // by a backend that failed mid-write must read as "no key", not as an
  // exception that aborts the whole save.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return new Uint8Array(0);
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Binary downloads ALWAYS go to the KernelSU store under
 * `/data/adb/<module_id>/downloads/` whenever any KSU bridge exists - even if
 * the selected cache backend is OPFS. Only when no KernelSU bridge exists do
 * we fall back to an OPFS store. IndexedDB / localStorage / Memory are
 * metadata-only backends and never hold binaries.
 */
let downloadStorePromise: Promise<FileStore | null> | null = null;

export async function getDownloadStore(): Promise<FileStore | null> {
  if (downloadStorePromise) return downloadStorePromise;

  downloadStorePromise = (async () => {
    if (hasKernelSuIO() || hasKernelSuNextIO() || hasKernelSuShell()) {
      try {
        const store = await createStoreForBackend("kernelsu");
        console.info(
          "[ak3-sync/storage] Binary downloads target KernelSU store:",
          store.method,
          KSU_STORAGE_DIR
        );
        return store;
      } catch (err) {
        console.error("[ak3-sync/storage] KernelSU download store init failed:", err);
      }
    }
    try {
      return await createOpfsStore(STORAGE_DIR);
    } catch {
      return null;
    }
  })();

  return downloadStorePromise;
}

/** Drop the cached download store (called on full reset). */
export function resetDownloadStore(): void {
  downloadStorePromise = null;
  invalidateDownloadIndex();
}

/** Whether binary downloads are possible in this environment at all. */
export async function canDownloadBinaries(): Promise<boolean> {
  return (await getDownloadStore()) !== null;
}

/** Existence check for a downloaded file in the DOWNLOAD store (not cache backend). */
export async function downloadStoreFileExists(relPath: string): Promise<boolean> {
  const store = await getDownloadStore();
  if (!store) return false;
  if (typeof store.exists === "function") {
    try {
      return await store.exists(relPath);
    } catch {
      // fall through
    }
  }
  return (await store.readText(relPath).catch(() => null)) !== null;
}

/** Cheap existence check against the active cache backend. */
export async function storeFileExists(relPath: string): Promise<boolean> {
  const store = await getFileStore();
  if (typeof store.exists === "function") {
    try {
      return await store.exists(relPath);
    } catch {
      // fall through to read probe
    }
  }
  const raw = await store.readText(relPath).catch(() => null);
  return raw !== null;
}

/** Store binary file data in a specific store (defaults to the active backend). */
export async function writeBinaryFile(
  relPath: string,
  bytes: Uint8Array,
  store?: FileStore | null
): Promise<WriteResult> {
  const target = store ?? (await getFileStore());
  if (relPath.startsWith(`${DOWNLOADS_ROOT}/`)) invalidateDownloadIndex();
  return target.writeText(relPath, bytesToBase64(bytes));
}

/** Read binary file data back from a specific store (defaults to active backend). */
export async function readBinaryFile(
  relPath: string,
  store?: FileStore | null
): Promise<Uint8Array | null> {
  const target = store ?? (await getFileStore());
  const raw = await target.readText(relPath).catch(() => null);
  if (raw === null) return null;
  return base64ToBytes(raw);
}

/** Remove a downloaded binary file from the download store. */
export async function removeBinaryFile(relPath: string): Promise<void> {
  const store = await getDownloadStore();
  if (!store) return;
  invalidateDownloadIndex();
  await store.remove(relPath);
}

/**
 * Sidecar files the shell downloader writes next to the target:
 * `<file>.part` (bytes in flight) and `<file>.status` (exit code).
 * They used to be left behind after a successful download.
 */
export function downloadArtifactPaths(relPath: string): string[] {
  return [relPath, `${relPath}.part`, `${relPath}.status`, `${relPath}.b64`];
}

/** Remove a downloaded file plus any leftover `.part` / `.status` siblings. */
export async function removeDownloadArtifacts(relPath: string): Promise<void> {
  const store = await getDownloadStore();
  if (!store) return;
  invalidateDownloadIndex();
  for (const path of downloadArtifactPaths(relPath)) {
    try {
      await store.remove(path);
    } catch {
      // best effort
    }
  }
}

/**
 * Remove stray `.status` / `.part` sidecars left in `downloads/` by older
 * builds (or by a download that died mid-flight).
 */
export async function sweepDownloadSidecars(): Promise<number> {
  const store = await getDownloadStore();
  if (!store) return 0;

  let entries: StoredFileEntry[] = [];
  try {
    entries = await store.list();
  } catch {
    return 0;
  }

  invalidateDownloadIndex();

  const orphans = entries.filter(
    (f) =>
      f.path.startsWith(`${DOWNLOADS_ROOT}/`) &&
      (f.path.endsWith(".status") || f.path.endsWith(".part") || f.path.endsWith(".b64"))
  );

  let removed = 0;
  for (const file of orphans) {
    try {
      await store.remove(file.path);
      removed += 1;
    } catch {
      // best effort
    }
  }
  return removed;
}

/**
 * Delete one repository's cache files, both kinds.
 *
 * A repository that leaves the config would otherwise leave its files behind:
 * until now every save rewrote the whole cache, so a removed repository's file
 * was simply never written again. With saves scoped to what changed, removal
 * has to delete.
 */
export async function removeRepoCacheFiles(repoSlugOrId: string): Promise<string[]> {
  const store = await getFileStore();
  const removed: string[] = [];
  for (const kind of ["releases", "runs"] as const) {
    const relPath = cacheFilePath(kind, repoSlugOrId);
    try {
      await store.remove(relPath);
      removed.push(relPath);
    } catch {
      /* best effort, as everywhere else */
    }
  }
  return removed;
}

/** Delete only cached GitHub data (`cache/releases.json` & `cache/runs.json`). */
export interface ClearCacheResult {
  /** Paths that are gone. */
  removed: string[];
  /** Paths still on disk after every attempt. */
  failed: string[];
  /** What the shell said when it refused, for the toast. */
  detail?: string;
}

/**
 * Deletes the GitHub cache files.
 *
 * `FileStore.remove()` is best-effort by design - the KernelSU bridge swallows
 * its own errors - so a "clear cache" that did nothing looked identical to one
 * that worked. Each file is verified afterwards, and a root `rm -f` is used as
 * a fallback for stores that live under /data/adb.
 */
export async function clearCacheFiles(): Promise<ClearCacheResult> {
  const store = await getFileStore();
  suspendCacheWrites();

  const removed: string[] = [];
  const failed: string[] = [];
  const targets: string[] = [DATA_FILES.releases, DATA_FILES.runs];

  // Remove the whole cache/ subtree through the shell: the directory goes
  // whether or not the store can delete individual files.
  const purge = await purgeModuleStorage(store, ["cache"]).catch(() => ({
    removed: [],
    leftovers: [],
  }));

  // Anything else parked under cache/ (older layouts, stray writes).
  try {
    const extra = (await withTimeout(store.list(), 4_000, [] as StoredFileEntry[]))
      .map((e) => e.path)
      .filter((p) => p.startsWith("cache/") && !targets.includes(p));
    targets.push(...extra);
  } catch {
    /* listing is optional */
  }

  const reasons: string[] = [];
  for (const rel of targets) {
    const res = await deleteRelPath(store, rel);
    if (res.deleted) removed.push(rel);
    else {
      failed.push(rel);
      if (res.detail) reasons.push(`${rel}: ${res.detail}`);
    }
  }

  // A file the shell could not remove but whose directory is gone is gone.
  // Only meaningful for a store that actually lives at that absolute path.
  const fsBacked = store.rootPath.replace(/\/+$/, "").startsWith("/");
  if (fsBacked && purge.removed.length > 0) {
    const cacheGone = !purge.leftovers.some((p) => p.includes("/cache"));
    if (cacheGone) {
      for (const rel of targets) {
        const index = failed.indexOf(rel);
        if (index >= 0) {
          failed.splice(index, 1);
          removed.push(rel);
        }
      }
    }
  }

  return { removed, failed, detail: reasons.join("; ") || undefined };
}


/* ------------------------------------------------------------------ */
/* Download-file accounting (separate from the JSON cache)             */
/* ------------------------------------------------------------------ */

export interface DownloadStoreStats {
  /** True when a binary-capable store exists (KernelSU or OPFS). */
  available: boolean;
  /** Number of files under `downloads/`. */
  count: number;
  /** Total bytes of files under `downloads/`. */
  bytes: number;
  /** Files under `downloads/`, largest first. */
  files: StoredFileEntry[];
  /** Root path of the download store (`/data/adb/<module>/` or `opfs://<module>/`). */
  rootPath: string;
}

export const INITIAL_DOWNLOAD_STATS: DownloadStoreStats = {
  available: false,
  count: 0,
  bytes: 0,
  files: [],
  rootPath: `${KSU_STORAGE_DIR}/`,
};

/* ------------------------------------------------------------------ */
/* Download-store index (cached)                                       */
/* ------------------------------------------------------------------ */

/**
 * `store.list()` is genuinely expensive: for KernelSU it shells out to
 * `find` + `wc -c` per file, and for OPFS it walks the whole tree. Calling it
 * on every save / tab switch / focus made the UI crawl, so the result is
 * cached briefly and invalidated whenever we write or delete a binary.
 */
interface DownloadIndex {
  available: boolean;
  files: StoredFileEntry[];
  count: number;
  bytes: number;
  rootPath: string;
  paths: Set<string>;
  at: number;
}

const DOWNLOAD_INDEX_TTL_MS = 5_000;

let downloadIndexCache: DownloadIndex | null = null;
let downloadIndexInFlight: Promise<DownloadIndex> | null = null;

/** Drop the cached listing (call after writing/removing binaries). */
export function invalidateDownloadIndex(): void {
  downloadIndexCache = null;
  downloadIndexInFlight = null;
}

async function buildDownloadIndex(): Promise<DownloadIndex> {
  const store = await getDownloadStore();
  if (!store) {
    return {
      available: false,
      files: [],
      count: 0,
      bytes: 0,
      rootPath: INITIAL_DOWNLOAD_STATS.rootPath,
      paths: new Set<string>(),
      at: Date.now(),
    };
  }

  let entries: StoredFileEntry[] = [];
  try {
    entries = await store.list();
  } catch {
    entries = [];
  }

  const files = entries
    .filter((f) => f.path.startsWith(`${DOWNLOADS_ROOT}/`) && f.path !== DOWNLOADS_ROOT)
    .map((f) => ({ path: f.path, bytes: f.bytes }))
    .sort((a, b) => b.bytes - a.bytes);

  return {
    available: true,
    files,
    count: files.length,
    bytes: files.reduce((acc, f) => acc + f.bytes, 0),
    rootPath: store.rootPath,
    paths: new Set(files.map((f) => f.path)),
    at: Date.now(),
  };
}

/** Cached download listing. Pass `force` to bypass the cache. */
export async function getDownloadIndex(force = false): Promise<DownloadIndex> {
  if (!force && downloadIndexCache && Date.now() - downloadIndexCache.at < DOWNLOAD_INDEX_TTL_MS) {
    return downloadIndexCache;
  }
  if (downloadIndexInFlight) return downloadIndexInFlight;

  downloadIndexInFlight = buildDownloadIndex()
    .then((index) => {
      downloadIndexCache = index;
      downloadIndexInFlight = null;
      return index;
    })
    .catch(() => {
      downloadIndexInFlight = null;
      return {
        available: false,
        files: [],
        count: 0,
        bytes: 0,
        rootPath: INITIAL_DOWNLOAD_STATS.rootPath,
        paths: new Set<string>(),
        at: Date.now(),
      };
    });

  return downloadIndexInFlight;
}

/**
 * One listing answers both questions: which of these files are still on disk,
 * and how much space `downloads/` takes.
 */
export async function getDownloadPresence(
  relPaths: Array<string | undefined>,
  force = false
): Promise<{ present: Record<string, boolean>; stats: DownloadStoreStats }> {
  const index = await getDownloadIndex(force);
  const present: Record<string, boolean> = {};
  for (const path of relPaths) {
    if (!path) continue;
    present[path] = index.paths.has(path);
  }
  return {
    present,
    stats: {
      available: index.available,
      count: index.count,
      bytes: index.bytes,
      files: index.files,
      rootPath: index.rootPath,
    },
  };
}

/**
 * List the binary files the app actually wrote under `downloads/`.
 * Works for both KernelSU and OPFS stores; metadata-only backends report
 * `available: false` with zero files.
 */
export async function getDownloadStoreStats(): Promise<DownloadStoreStats> {
  const index = await getDownloadIndex();
  return {
    available: index.available,
    count: index.count,
    bytes: index.bytes,
    files: index.files,
    rootPath: index.rootPath,
  };
}

/**
 * Delete every binary under `downloads/` (keeps cache JSON, repos, API key and
 * install logs). Returns how many files were removed.
 */
export async function clearDownloadFiles(): Promise<number> {
  const store = await getDownloadStore();
  if (!store) return 0;

  invalidateDownloadIndex();
  const stats = await getDownloadStoreStats();
  let removed = 0;
  for (const file of stats.files) {
    try {
      await store.remove(file.path);
      removed += 1;
    } catch {
      // keep going; a partial clean is better than aborting midway
    }
  }
  return removed;
}

/* ------------------------------------------------------------------ */
/* GitHub token: secret store (never written to config.json)          */
/* ------------------------------------------------------------------ */

/**
 * The PAT lives in its own file, outside `config.json`, so it is never in the
 * exported bundle, never in a config backup, and never rendered in the JSON
 * inspector.
 *
 * Two layers of protection, and one rule that matters more than both:
 *
 *  1. `chmod 600` on the KernelSU backends. Anything under `secrets/` is
 *     written owner-only, so no other app on the device can read it.
 *  2. AES-GCM at rest, so the file is not a token in plain sight if it is
 *     copied somewhere by accident.
 *
 * The wrapping key MUST travel with the secret: a module WebUI can be opened by
 * several hosts (KernelSU Next's built-in WebUI, a standalone KSUWebUI app, a
 * desktop browser), and each of them gets its own IndexedDB. A key parked in
 * one host's IndexedDB makes the token unreadable everywhere else - which is
 * exactly what used to happen. So the key is a file next to the token
 * (`secrets/.wrap`, also 600), and any host that can read one can use the
 * other. The honest threat model: whoever can read the module's data dir can
 * read the token. That is the same trust boundary as the module itself.
 */
export const SECRET_FILES = {
  githubToken: "secrets/github_token",
  /** 32 raw bytes, base64. Owner-only, like the token it wraps. */
  wrapKey: "secrets/.wrap",
} as const;

export type SecretStorageMethod = "encrypted" | "restricted";
/**
 * How the stored token is protected - or `locked`, meaning the file is there
 * but this WebUI host cannot decrypt it (sealed by another host, or that
 * host's storage was cleared). `locked` is never reported as "saved".
 */
export type SecretStorageState = SecretStorageMethod | "locked";

interface TokenEnvelope {
  v: 1;
  enc: "aes-gcm" | "none";
  /** Which key sealed it. Absent = the pre-portable IndexedDB key. */
  key?: "file";
  iv?: string;
  data: string;
}

const WRAP_KEY_BYTES = 32;

const SECRET_DB_NAME = `${STORAGE_DIR}.__secrets`;
const SECRET_KEY_STORE = "keys";
const SECRET_KEY_ID = "github_token_wrap";

function openSecretDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(SECRET_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SECRET_KEY_STORE)) {
          db.createObjectStore(SECRET_KEY_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGet(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SECRET_KEY_STORE, "readonly");
      const req = tx.objectStore(SECRET_KEY_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbDelete(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SECRET_KEY_STORE, "readwrite");
      tx.objectStore(SECRET_KEY_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * The old wrapping key: non-extractable, created in the IndexedDB of whichever
 * WebUI host saved the token. Still read once, so a token saved by an older
 * build migrates itself instead of dying - but never used for new writes.
 */
async function getLegacyWrapKey(): Promise<CryptoKey | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  const db = await openSecretDb();
  if (!db) return null;
  try {
    const existing = await idbGet(db, SECRET_KEY_ID);
    // `instanceof CryptoKey` is unreliable across WebView realms; duck-type it.
    if (
      existing &&
      typeof existing === "object" &&
      "algorithm" in existing &&
      "usages" in existing
    ) {
      return existing as CryptoKey;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/** Import a raw key held in a file. Non-extractable again once imported. */
async function importWrapKey(bytes: Uint8Array): Promise<CryptoKey | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  try {
    return await crypto.subtle.importKey(
      "raw",
      bytes as unknown as BufferSource,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"]
    );
  } catch {
    return null;
  }
}

/** The portable wrapping key, if this host can read it. */
async function readFileWrapKey(store: FileStore): Promise<CryptoKey | null> {
  try {
    const raw = await readSecretText(store, SECRET_FILES.wrapKey);
    if (!raw) return null;
    const bytes = base64ToBytes(raw.trim());
    if (!bytes || bytes.byteLength !== WRAP_KEY_BYTES) return null;
    return await importWrapKey(bytes);
  } catch {
    return null;
  }
}

/**
 * Read the wrapping key, creating it beside the token when missing. The
 * read-back is deliberate: it proves the key landed on disk exactly as written,
 * because a key that only exists in memory would silently poison the token.
 */
async function ensureFileWrapKey(store: FileStore): Promise<CryptoKey | null> {
  const existing = await readFileWrapKey(store);
  if (existing) return existing;
  if (typeof crypto === "undefined" || !crypto.subtle || !crypto.getRandomValues) return null;
  const bytes = crypto.getRandomValues(new Uint8Array(WRAP_KEY_BYTES));
  // `secrets/` is written owner-only by the KernelSU backends, so the key gets
  // the same 600 protection as the token.
  const written = await store
    .writeText(SECRET_FILES.wrapKey, bytesToBase64(bytes))
    .catch(() => null);
  if (!written?.ok) return null;
  return readFileWrapKey(store);
}

async function tryDecrypt(key: CryptoKey, envelope: TokenEnvelope): Promise<string | null> {
  if (!envelope.iv) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.iv) as unknown as BufferSource },
      key,
      base64ToBytes(envelope.data) as unknown as BufferSource
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

async function sealToken(store: FileStore, token: string): Promise<TokenEnvelope> {
  const plaintext: TokenEnvelope = {
    v: 1,
    enc: "none",
    data: bytesToBase64(new TextEncoder().encode(token)),
  };
  const key = await ensureFileWrapKey(store);
  if (!key) return plaintext;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as unknown as BufferSource },
      key,
      new TextEncoder().encode(token)
    );
    return {
      v: 1,
      enc: "aes-gcm",
      key: "file",
      iv: bytesToBase64(iv),
      data: bytesToBase64(new Uint8Array(cipher)),
    };
  } catch {
    return plaintext;
  }
}

async function unsealToken(store: FileStore, envelope: TokenEnvelope): Promise<string | null> {
  if (envelope.enc === "none") {
    return new TextDecoder().decode(base64ToBytes(envelope.data));
  }
  if (envelope.enc !== "aes-gcm" || !envelope.iv) return null;

  // The portable key first: this is what new envelopes use, and what makes the
  // token readable from another WebUI host.
  const fileKey = await readFileWrapKey(store);
  if (fileKey) {
    const plain = await tryDecrypt(fileKey, envelope);
    if (plain !== null) return plain;
  }

  // Legacy envelope: sealed with a key that never left one host's IndexedDB.
  // If we are that host, decrypt it and re-seal with the portable key so the
  // token stops being host-bound.
  if (envelope.key !== "file") {
    const legacy = await getLegacyWrapKey();
    if (legacy) {
      const plain = await tryDecrypt(legacy, envelope);
      if (plain !== null) {
        void (async () => {
          const resealed = await sealToken(store, plain).catch(() => null);
          if (resealed && resealed.enc === "aes-gcm") {
            await store
              .writeText(SECRET_FILES.githubToken, JSON.stringify(resealed))
              .catch(() => null);
          }
        })();
        return plain;
      }
    }
  }

  return null;
}

function parseEnvelope(raw: string): TokenEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const env = parsed as TokenEnvelope;
    if (env.v !== 1 || typeof env.data !== "string") return null;
    if (env.enc !== "aes-gcm" && env.enc !== "none") return null;
    return env;
  } catch {
    // Legacy: the file itself was the bare token.
    return raw.trim() ? { v: 1, enc: "none", data: bytesToBase64(new TextEncoder().encode(raw.trim())) } : null;
  }
}

export interface SaveSecretResult {
  /** How it is protected on disk (meaningful only when `persisted`). */
  method: SecretStorageMethod;
  /** `false` = the write failed; the caller keeps the token in memory instead. */
  persisted: boolean;
  /** Why it failed, when the backend could say. */
  detail?: string;
}

/**
 * Persist the GitHub PAT into the secret store.
 *
 * This deliberately does not throw when the write fails. Some KernelSU forks
 * cannot create `secrets/` or refuse the owner-only `chmod`, and telling the
 * user "could not save the key securely" left them with no key at all. A
 * failed write now reports `persisted: false` so the UI can keep the token in
 * memory for the session and say exactly that.
 */
export async function saveGithubToken(token: string): Promise<SaveSecretResult> {
  const failures: string[] = [];

  /** Write one envelope and prove it reads back as the same token. */
  const attempt = async (envelope: TokenEnvelope): Promise<boolean> => {
    const written = await store()
      .then((s) => s.writeText(SECRET_FILES.githubToken, JSON.stringify(envelope)))
      .catch((err: unknown) => ({
        ok: false,
        bytes: 0,
        error: err instanceof Error ? err.message : String(err),
      }));
    if (!written?.ok) {
      failures.push(written?.error ?? "write failed");
      return false;
    }
    // "Written" is not the same as "usable": some backends accept the bytes and
    // hand back something else. Only a round-trip counts as saved.
    const back = await loadGithubToken().catch(() => null);
    if (back !== token) {
      failures.push("read-back mismatch");
      return false;
    }
    return true;
  };

  const store = () => getFileStore();

  // 1. Sealed with the portable key file: the shape we want when the backend
  //    plays along.
  let sealed: TokenEnvelope | null = null;
  try {
    sealed = await sealToken(await getFileStore(), token);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }
  if (sealed && (await attempt(sealed))) {
    return { method: sealed.enc === "aes-gcm" ? "encrypted" : "restricted", persisted: true };
  }

  // 2. Plaintext, still owner-only. This is the path a KernelSU fork takes when
  //    it refuses the key file or the AEAD round-trip - a token behind
  //    `chmod 600` beats no token, and it cannot be lost to a cleared WebView.
  const plaintext: TokenEnvelope = {
    v: 1,
    enc: "none",
    data: bytesToBase64(new TextEncoder().encode(token)),
  };
  if (await attempt(plaintext)) {
    return { method: "restricted", persisted: true };
  }

  console.warn(
    `[ak3-sync] could not write ${SECRET_FILES.githubToken}:`,
    failures.join("; ") || "unknown error"
  );
  return { method: "restricted", persisted: false, detail: failures.join("; ") || "write failed" };
}

/**
 * What the secret files look like from both sides - the store's own reader and
 * the root shell - for the storage report. Sizes and envelope headers only:
 * never the token itself.
 *
 * When a token "disappears" this is the line that says whether the file is
 * missing, present but empty to one reader, or present and undecryptable.
 */
export async function describeSecretStorage(store: FileStore): Promise<string[]> {
  const root = (store.rootPath ?? "").replace(/\/+$/, "");
  const absBase = root.startsWith("/") ? root : KSU_STORAGE_DIR;
  const lines: string[] = [];

  for (const rel of [SECRET_FILES.githubToken, SECRET_FILES.wrapKey]) {
    const viaStore = await store.readText(rel).catch(() => null);
    const storeDesc =
      viaStore === null ? "unreadable" : viaStore.length === 0 ? "empty" : `${viaStore.length} B`;

    let shellDesc = "no shell";
    let viaShell: string | null = null;
    if (hasKernelSuShell()) {
      // One `cat`, not a `wc` and a `cat`: these files are a few hundred bytes,
      // and the text is what tells us whether the envelope is intact.
      const res = await runKsuExec(`cat ${shQuote(`${absBase}/${rel}`)} 2>/dev/null`, 8_000).catch(
        () => null
      );
      const text = `${res?.stdout ?? ""}`.replace(/\r?\n$/, "");
      viaShell = text || null;
      shellDesc = viaShell ? `${utf8ByteLength(viaShell)} B` : "unreadable";
    }

    // Judge the best copy either reader managed to produce, and say which one.
    const effective = viaStore || viaShell;
    let extra = "";
    if (rel === SECRET_FILES.githubToken && effective) {
      const envelope = parseEnvelope(effective);
      const seenVia = viaStore ? "store" : "shell";
      if (!envelope) {
        extra = `, not a token envelope (read via ${seenVia})`;
      } else {
        const plain = await unsealToken(store, envelope).catch(() => null);
        extra = `, enc=${envelope.enc}${envelope.key ? ` key=${envelope.key}` : ""}, decryptable=${
          plain ? "yes" : "NO"
        } (via ${seenVia})`;
      }
    }
    lines.push(`  ${rel}: store ${storeDesc}, shell ${shellDesc}${extra}`);
  }
  return lines;
}

/**
 * Read a secret file, with the root shell as a second pair of eyes.
 *
 * A fork with its own mount layer (FinaSU's NoMount / Folk-Mount) can answer a
 * native read with an empty string while the file sits right there for root -
 * the same 600-mode file, two different views of `/data/adb`. Treating that
 * empty answer as "no key" is how a saved PAT came to look missing. So: if the
 * store hands back nothing, ask `cat` before believing it.
 */
async function readSecretText(store: FileStore, relPath: string): Promise<string | null> {
  const direct = await store.readText(relPath).catch(() => null);
  if (direct) return direct;

  if (!hasKernelSuShell()) return direct;
  const root = (store.rootPath ?? "").replace(/\/+$/, "");
  const abs = `${root.startsWith("/") ? root : KSU_STORAGE_DIR}/${relPath}`;
  const res = await runKsuExec(`cat ${shQuote(abs)} 2>/dev/null`, 8_000).catch(() => null);
  const text = `${res?.stdout ?? ""}`.replace(/\r?\n$/, "");
  if (text) {
    console.info(
      `[ak3-sync/secret] ${relPath}: the store returned nothing, read ${text.length} B through the shell (${abs})`
    );
    return text;
  }
  return direct;
}

/** Read the PAT back. Returns null when absent, locked, or undecryptable. */
export async function loadGithubToken(): Promise<string | null> {
  const store = await getFileStore();
  const raw = await readSecretText(store, SECRET_FILES.githubToken);
  if (!raw) return null;
  const envelope = parseEnvelope(raw);
  if (!envelope) return null;
  return unsealToken(store, envelope);
}

/**
 * How the stored token is protected (for display); never returns the token.
 *
 * This decrypts for real. It used to answer from the envelope's header alone,
 * so a token saved by a different host was announced as "saved" while every
 * request went out unauthenticated - the badge said fine, GitHub said 404.
 */
export async function getGithubTokenStatus(): Promise<{
  present: boolean;
  method: SecretStorageState | null;
}> {
  const store = await getFileStore();
  const raw = await readSecretText(store, SECRET_FILES.githubToken);
  if (!raw) return { present: false, method: null };
  const envelope = parseEnvelope(raw);
  if (!envelope) return { present: true, method: null };
  const token = await unsealToken(store, envelope);
  if (!token) return { present: true, method: "locked" };
  return {
    present: true,
    method: envelope.enc === "aes-gcm" ? "encrypted" : "restricted",
  };
}

/** Delete the stored PAT and destroy the wrapping key. */
export async function clearGithubToken(): Promise<void> {
  const store = await getFileStore();
  await store.remove(SECRET_FILES.githubToken).catch(() => undefined);
  await store.remove(SECRET_FILES.wrapKey).catch(() => undefined);
  const db = await openSecretDb();
  if (db) {
    await idbDelete(db, SECRET_KEY_ID);
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/** Delete every stored data file and reset backend preference to `"auto"`. */
export async function clearAllDataFiles(): Promise<void> {
  const store = await getFileStore();

  // Reset has to work even when the active store cannot delete: remove the
  // module's data with the root shell first, then wipe every browser store.
  const purge = await purgeModuleStorage(store, [
    "cache",
    "flash",
    "downloads",
    "exports",
    "config.json",
    "history.json",
    DATA_FILES.releases,
    DATA_FILES.runs,
  ]).catch(() => ({ removed: [], leftovers: [] }));

  await store.clearAll().catch(() => undefined);
  writeBackendPreference("auto");
  const db = await openSecretDb();
  if (db) {
    await idbDelete(db, SECRET_KEY_ID);
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  resetFileStore();
  await clearAllBrowserStores(STORAGE_DIR);
  removeLegacyLocalStorage();
  if (purge.leftovers.length > 0) {
    console.error("[ak3-sync/storage] reset left files behind:", purge.leftovers);
  }
}

export interface DataSnapshot {
  repos: RepoConfig[];
  apiKey: ApiKeyConfig;
  settings: AppSettings;
  downloads: DownloadedPackage[];
  installs: InstallRecord[];
  releases: ReleaseItem[];
  runs: CIRun[];
  releasesFetchedAt: number | null;
  runsFetchedAt: number | null;
  hasConfigFile: boolean;
}

export interface SwitchBackendResult {
  changed: boolean;
  stats: StorageStats;
  /** Non-null when `copyData` is false and the active backend changed. */
  loaded: StoreFilesData | null;
  trimmed: boolean;
  writeFailed: boolean;
}

/**
 * Switch the active storage backend (or update `"auto"` preference).
 * Validates the target backend before swapping so failures leave the current
 * store untouched. Previous backend files are never deleted automatically.
 */
export async function switchStorageBackend(params: {
  target: BackendPreference;
  copyData: boolean;
  snapshot: DataSnapshot;
}): Promise<SwitchBackendResult> {
  const { target, copyData, snapshot } = params;
  const currentStore = await getFileStore();
  const targetBackend: FileStoreBackend =
    target === "auto" ? await resolveAutoBackend() : target;

  if (targetBackend === currentStore.backend) {
    writeBackendPreference(target);
    let active = currentStore;
    let methodChanged = false;
    // If native IO (ksu.io or KSU-Next) became available after a shell fallback, upgrade in place.
    if (targetBackend === "kernelsu" && currentStore.method === "shell") {
      try {
        const native = await createStoreForBackend("kernelsu");
        if (native.method === "io" || native.method === "next-io") {
          activateFileStore(native);
          active = native;
          methodChanged = true;
        }
      } catch {
        // Keep current shell store.
      }
    }
    // Clear any stale fallback warning if the user explicitly locked this backend.
    if (target !== "auto" && currentStore.unavailableReason && targetBackend !== "memory" && !methodChanged) {
      try {
        const clean = await createStoreForBackend(targetBackend);
        activateFileStore(clean);
        active = clean;
      } catch {
        // keep currentStore
      }
    }
    return {
      changed: methodChanged,
      stats: await computeStats(active),
      loaded: null,
      trimmed: false,
      writeFailed: false,
    };
  }

  const nextStore = await createStoreForBackend(targetBackend);

  try {
    let trimmed = false;
    let writeFailed = false;

    if (copyData) {
      // Write small user files first so they fit before any large cache trims
      const shouldWriteConfig =
        snapshot.hasConfigFile ||
        snapshot.apiKey.saved ||
        (await currentStore.readText(DATA_FILES.config).catch(() => null)) !== null;

      if (shouldWriteConfig) {
        const cfgRes = await writeJson(nextStore, DATA_FILES.config, {
          version: STORAGE_VERSION,
          updatedAt: Date.now(),
          repos: snapshot.repos,
          apiKey: snapshot.apiKey,
          settings: snapshot.settings,
        } satisfies ConfigFile);
        if (!cfgRes.ok) writeFailed = true;
      }

      if (snapshot.downloads.length > 0 || snapshot.installs.length > 0) {
        const histRes = await writeJson(nextStore, DATA_FILES.history, {
          version: STORAGE_VERSION,
          updatedAt: Date.now(),
          downloads: snapshot.downloads.slice(0, MAX_HISTORY_ITEMS),
          installs: snapshot.installs.slice(0, MAX_HISTORY_ITEMS),
        } satisfies HistoryFile);
        if (!histRes.ok) writeFailed = true;
      }

      if (snapshot.releases.length > 0 || (snapshot.releasesFetchedAt ?? 0) > 0) {
        const relRes = await writeRepoScopedCacheWithQuotaRetry(
          nextStore,
          "releases",
          snapshot.releases,
          snapshot.releasesFetchedAt ?? Date.now(),
          MAX_RELEASES_PER_REPO
        );
        if (relRes.trimmed) trimmed = true;
        if (!relRes.ok) writeFailed = true;
      }

      if (snapshot.runs.length > 0 || (snapshot.runsFetchedAt ?? 0) > 0) {
        const runRes = await writeRepoScopedCacheWithQuotaRetry(
          nextStore,
          "runs",
          snapshot.runs,
          snapshot.runsFetchedAt ?? Date.now(),
          MAX_RUNS_PER_REPO
        );
        if (runRes.trimmed) trimmed = true;
        if (!runRes.ok) writeFailed = true;
      }

      activateFileStore(nextStore);
      writeBackendPreference(target);
      return {
        changed: true,
        stats: await computeStats(nextStore),
        loaded: null,
        trimmed,
        writeFailed,
      };
    }

    activateFileStore(nextStore);
    writeBackendPreference(target);
    const loaded = await readStoreFiles(nextStore);
    return {
      changed: true,
      stats: await computeStats(nextStore),
      loaded,
      trimmed: false,
      writeFailed: false,
    };
  } catch (err) {
    nextStore.dispose?.();
    throw err;
  }
}

const PREVIEW_CHAR_LIMIT = 18_000;

/**
 * Indent a raw JSON string up to `maxChars` without allocating a full
 * pretty-printed copy of multi-MB cache files.
 */
function formatJsonSlice(raw: string, maxChars: number): { text: string; truncated: boolean } {
  let out = "";
  let indent = 0;
  let inString = false;
  let escaped = false;
  const n = raw.length;

  for (let i = 0; i < n; i++) {
    if (out.length >= maxChars) {
      return { text: out.trimEnd(), truncated: true };
    }
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") continue;
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "{" || ch === "[") {
      // Collapse empty `{}` / `[]`
      let j = i + 1;
      while (j < n && (raw[j] === " " || raw[j] === "\n" || raw[j] === "\r" || raw[j] === "\t")) j++;
      if ((ch === "{" && raw[j] === "}") || (ch === "[" && raw[j] === "]")) {
        out += ch + raw[j];
        i = j;
      } else {
        indent++;
        out += `${ch}\n${"  ".repeat(indent)}`;
      }
    } else if (ch === "}" || ch === "]") {
      indent = Math.max(0, indent - 1);
      out += `\n${"  ".repeat(indent)}${ch}`;
    } else if (ch === ",") {
      out += `,\n${"  ".repeat(indent)}`;
    } else if (ch === ":") {
      out += ": ";
    } else {
      out += ch;
    }
  }

  return { text: out, truncated: false };
}

function sanitizeConfigRaw(raw: string, mode: "mask" | "strip"): {
  json: string;
  hadToken: boolean;
  timestamp: number | null;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isConfigFile(parsed)) {
      const hadToken = Boolean(parsed.apiKey?.saved && parsed.apiKey.token);
      const safe: ConfigFile = {
        ...parsed,
        apiKey:
          mode === "strip"
            ? INITIAL_API_KEY
            : hadToken
            ? { ...parsed.apiKey, token: "•••••••• (redacted)" }
            : parsed.apiKey,
      };
      return {
        json: JSON.stringify(safe),
        hadToken,
        timestamp: parsed.updatedAt || null,
      };
    }
  } catch {
    // fall through
  }
  return { json: "{}", hadToken: false, timestamp: null };
}

function readEnvelopeTimestamp(raw: string): number | null {
  const head = raw.slice(0, 200);
  const m = head.match(/"(?:fetchedAt|updatedAt)"\s*:\s*(\d+)/);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

export interface InspectedFile {
  path: string;
  fullPath: string;
  backendLabel: string;
  bytes: number;
  timestamp: number | null;
  timestampKind: "fetched" | "updated";
  preview: string;
  truncated: boolean;
  tokenRedacted: boolean;
}

/** Read a stored JSON file for on-screen inspection (bounded & token-masked). */
export async function readFileForInspect(relPath: string): Promise<InspectedFile | null> {
  const store = await getFileStore();
  const stored = await store.readText(relPath);
  if (stored === null) return null;

  // On-disk size is what the storage report is about; the preview shows the data.
  const bytes = utf8ByteLength(stored);
  const raw = isCachePath(relPath) ? await expandCacheEnvelope(stored) : stored;
  const timestampKind = isCachePath(relPath) ? "fetched" : "updated";

  if (relPath === DATA_FILES.config) {
    const { json, hadToken, timestamp } = sanitizeConfigRaw(raw, "mask");
    const { text, truncated } = formatJsonSlice(json, PREVIEW_CHAR_LIMIT);
    return {
      path: relPath,
      fullPath: `${store.rootPath}${relPath}`,
      backendLabel: store.label,
      bytes,
      timestamp,
      timestampKind,
      preview: text,
      truncated,
      tokenRedacted: hadToken,
    };
  }

  const { text, truncated } = formatJsonSlice(raw, PREVIEW_CHAR_LIMIT);
  return {
    path: relPath,
    fullPath: `${store.rootPath}${relPath}`,
    backendLabel: store.label,
    bytes,
    timestamp: readEnvelopeTimestamp(raw),
    timestampKind,
    preview: text,
    truncated,
    tokenRedacted: false,
  };
}

/** Read a single stored JSON file for download (strips raw API token from `config.json`). */
export async function readFileForDownload(
  relPath: string
): Promise<{ fileName: string; content: string; tokenRedacted: boolean } | null> {
  const store = await getFileStore();
  const stored = await store.readText(relPath);
  if (stored === null) return null;

  // Export the data, not the envelope it is stored in.
  const raw = isCachePath(relPath) ? await expandCacheEnvelope(stored) : stored;
  const fileName = relPath.split("/").pop() ?? "data.json";
  if (relPath === DATA_FILES.config) {
    const { json, hadToken } = sanitizeConfigRaw(raw, "strip");
    return { fileName, content: json, tokenRedacted: hadToken };
  }
  return { fileName, content: raw, tokenRedacted: false };
}

/**
 * Build a single JSON export snapshot from the stored files.
 * The raw GitHub API token is always omitted so the file is safe to share.
 */
export async function buildExportJson(fallback: {
  repos: RepoConfig[];
  settings: AppSettings;
  downloads: DownloadedPackage[];
  installs: InstallRecord[];
  releases: ReleaseItem[];
  runs: CIRun[];
  fetchedAt: number | null;
}): Promise<string> {
  const store = await getFileStore();
  const [config, history, releases, runs] = await Promise.all([
    readJson(store, DATA_FILES.config, isConfigFile),
    readJson(store, DATA_FILES.history, isHistoryFile),
    readJson(store, DATA_FILES.releases, isReleasesCacheFile),
    readJson(store, DATA_FILES.runs, isRunsCacheFile),
  ]);

  const safeConfig = {
    version: STORAGE_VERSION,
    updatedAt: config?.updatedAt ?? Date.now(),
    repos: config?.repos ?? fallback.repos,
    apiKey: INITIAL_API_KEY,
    settings: config?.settings ?? fallback.settings,
  };

  const bundle = {
    version: STORAGE_VERSION,
    exportedAt: new Date().toISOString(),
    backend: store.backend,
    files: {
      [DATA_FILES.config]: safeConfig,
      [DATA_FILES.history]: history ?? {
        version: STORAGE_VERSION,
        updatedAt: Date.now(),
        downloads: fallback.downloads,
        installs: fallback.installs,
      },
      [DATA_FILES.releases]: releases ?? {
        version: STORAGE_VERSION,
        fetchedAt: fallback.fetchedAt ?? 0,
        items: fallback.releases,
      },
      [DATA_FILES.runs]: runs ?? {
        version: STORAGE_VERSION,
        fetchedAt: fallback.fetchedAt ?? 0,
        items: fallback.runs,
      },
    },
  };

  return JSON.stringify(bundle);
}
