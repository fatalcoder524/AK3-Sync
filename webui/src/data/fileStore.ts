import { APP_INFO } from "./appInfo";
import {
  hasKernelSuShell,
  hasKsuSpawn,
  runKsuExec,
  runKsuSpawn,
  runKsuShell,
  shQuote,
  type ExecResult,
} from "./ksuExec";
import {
  createKernelSuIOStore,
  createKernelSuNextIOStore,
  diagnoseKernelSuBridge,
  hasKernelSuIO,
  hasKernelSuNextIO,
  type KernelSuDiagnostics,
} from "./ksuIOStore";
import {
  canShellDownload,
  isNoDownloaderError,
  runShellDownload,
  shellMoveFile,
  shellSha256,
} from "./ksuDownload";

export {
  canShellDownload,
  isNoDownloaderError,
  createKernelSuIOStore,
  createKernelSuNextIOStore,
  diagnoseKernelSuBridge,
  hasKernelSuIO,
  hasKernelSuNextIO,
  hasKernelSuShell,
  hasKsuSpawn,
  runKsuExec,
  runKsuShell,
  runShellDownload,
  shellMoveFile,
  shellSha256,
  shQuote,
  type ExecResult,
  type KernelSuDiagnostics,
};

export type FileStoreBackend =
  | "opfs"
  | "indexedDb"
  | "localStorage"
  | "kernelsu"
  | "memory";

export type KernelSuMethod = "io" | "next-io" | "shell";

export type BackendPreference = "auto" | FileStoreBackend;

export interface StoredFileEntry {
  /** Forward-slash path relative to `rootPath`, e.g. `cache/releases.json`. */
  path: string;
  bytes: number;
}

export interface WriteResult {
  ok: boolean;
  bytes: number;
  /** Why it failed, when the backend knows. Shown in the storage report. */
  error?: string;
}

export interface BackendMeta {
  id: FileStoreBackend;
  label: string;
  pickerTitle: string;
  shortDesc: string;
  rootPath: string;
  persistent: boolean;
}

export interface BackendOption extends BackendMeta {
  available: boolean;
  reason?: string;
  fileCount: number;
  totalBytes: number;
  method?: KernelSuMethod;
}

/**
 * Minimal async file-storage contract used by `storage.ts`.
 *
 * Built-in backends (in picker order):
 *   - `opfs`         Origin Private File System (Chrome / Android WebView 109+, real files)
 *   - `indexedDb`    Browser IndexedDB (large quota, works over plain HTTP & older WebViews)
 *   - `localStorage` Per-file keys `<dir>/<path>` (~5 MB cap, auto-trims on quota)
 *   - `kernelsu`     Real files on `/data/adb/<dir>/`: native `kernelsu` IO API
 *                    (io.File / FileInputStream / FileOutputStream) preferred, shell fallback
 *   - `memory`       In-RAM virtual store (session only, cleared on reload)
 *
 * When preference is `"auto"`, priority is:
 *   custom store (via `setFileStore`) -> `opfs` -> `indexedDb` -> `localStorage` -> `memory`.
 */
export interface FileStore {
  readonly backend: FileStoreBackend;
  readonly label: string;
  readonly rootPath: string;
  readonly persistent: boolean;
  readonly unavailableReason?: string;
  readonly method?: KernelSuMethod;
  readText(relPath: string): Promise<string | null>;
  writeText(relPath: string, content: string): Promise<WriteResult>;
  remove(relPath: string): Promise<void>;
  list(): Promise<StoredFileEntry[]>;
  clearAll(): Promise<void>;
  /** Cheap existence check; defaults to a full `readText()` probe. */
  exists?(relPath: string): Promise<boolean>;
  /** Optional cleanup hook (e.g. closing an IndexedDB handle after probing). */
  dispose?(): void;
}

export const STORAGE_DIR = APP_INFO.moduleId;
export const KSU_STORAGE_DIR = `/data/adb/${STORAGE_DIR}`;

/**
 * Stored outside the `<STORAGE_DIR>/` prefix so `createLocalStorageStore()`
 * never lists it as a JSON data file. Removed when preference is `"auto"`.
 */
export const BACKEND_PREF_KEY = `${STORAGE_DIR}.__backend`;

export const BACKEND_ORDER: ReadonlyArray<FileStoreBackend> = [
  "opfs",
  "indexedDb",
  "localStorage",
  "kernelsu",
  "memory",
];

/**
 * Resolution order for the `"auto"` preference.
 *
 * KernelSU native I/O comes FIRST: on a rooted device it is strictly better
 * than any browser store - real files under /data/adb (visible to a file
 * manager, survives clearing WebView/site data, survives an app update),
 * owner-only permissions, and no quota. Browser stores are only the fallback
 * for people running the WebUI without root.
 */
export const AUTO_BACKEND_ORDER: ReadonlyArray<FileStoreBackend> = [
  "kernelsu",
  "opfs",
  "indexedDb",
  "localStorage",
  "memory",
];

export const BACKEND_META: Record<FileStoreBackend, BackendMeta> = {
  opfs: {
    id: "opfs",
    label: "OPFS (Chrome/WebView)",
    pickerTitle: "OPFS (Chrome / WebView)",
    shortDesc: "Real sandboxed files · large quota · HTTPS or localhost",
    rootPath: `${STORAGE_DIR}/`,
    persistent: true,
  },
  indexedDb: {
    id: "indexedDb",
    label: "IndexedDB",
    pickerTitle: "IndexedDB",
    shortDesc: "Browser database · large quota · works on HTTP & older WebViews",
    rootPath: `idb://${STORAGE_DIR}/`,
    persistent: true,
  },
  localStorage: {
    id: "localStorage",
    label: "Browser localStorage",
    pickerTitle: "Browser localStorage",
    shortDesc: "Per-file keys · ~5 MB limit · auto-trims large caches",
    rootPath: `${STORAGE_DIR}/`,
    persistent: true,
  },
  kernelsu: {
    id: "kernelsu",
    label: "KernelSU (native I/O)",
    pickerTitle: "KernelSU (native I/O)",
    shortDesc: `${KSU_STORAGE_DIR}/ · ksu.io / KSU-Next file API, kernelsu.js shell fallback`,
    rootPath: `${KSU_STORAGE_DIR}/`,
    persistent: true,
  },
  memory: {
    id: "memory",
    label: "Memory",
    pickerTitle: "Memory (session only)",
    shortDesc: "Kept in RAM only · cleared on reload",
    rootPath: `mem://${STORAGE_DIR}/`,
    persistent: false,
  },
};

const VALID_BACKENDS = new Set<string>(BACKEND_ORDER);

export function readBackendPreference(): BackendPreference {
  try {
    if (typeof localStorage === "undefined") return "auto";
    const raw = localStorage.getItem(BACKEND_PREF_KEY);
    if (!raw || raw === "auto") return "auto";
    return VALID_BACKENDS.has(raw) ? (raw as FileStoreBackend) : "auto";
  } catch {
    return "auto";
  }
}

export function writeBackendPreference(pref: BackendPreference): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (pref === "auto") {
      localStorage.removeItem(BACKEND_PREF_KEY);
    } else {
      localStorage.setItem(BACKEND_PREF_KEY, pref);
    }
  } catch {
    // ignore (e.g. blocked storage)
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function bytesToBase64(bytes: Uint8Array): string {
  const step = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(""));
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]+/g, "");
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** Split and validate a relative path so callers cannot escape `rootPath`. */
export function splitRelPath(relPath: string): string[] {
  const parts = relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid empty file path: "${relPath}"`);
  }
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new Error(`Invalid relative segment in path: "${relPath}"`);
    }
  }
  return parts;
}

function normalizeRelPath(relPath: string): string {
  return splitRelPath(relPath).join("/");
}

/**
 * Per-path async mutex + global barrier for `clearAll`, preventing overlapping
 * writes from racing or triggering `NoModificationAllowedError` in OPFS.
 */
function createWriteQueue() {
  const tails = new Map<string, Promise<unknown>>();

  function run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const marker = next.catch(() => undefined);
    tails.set(key, marker);
    void marker.finally(() => {
      if (tails.get(key) === marker) tails.delete(key);
    });
    return next;
  }

  async function drain(): Promise<void> {
    while (tails.size > 0) {
      await Promise.allSettled(Array.from(tails.values()));
    }
  }

  return { run, drain };
}

function isInsecureContext(): boolean {
  return (
    typeof window !== "undefined" &&
    "isSecureContext" in window &&
    window.isSecureContext === false
  );
}

/* ------------------------------------------------------------------ */
/* 1. OPFS (Origin Private File System)                                */
/* ------------------------------------------------------------------ */

interface IterableDirectoryHandle extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

function isNotFoundError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "NotFoundError" || err.name === "TypeMismatchError")
  );
}

export async function createOpfsStore(
  dirName: string = STORAGE_DIR,
  unavailableReason?: string
): Promise<FileStore> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
    throw new Error(
      isInsecureContext()
        ? "Requires HTTPS or localhost."
        : "Not supported in this browser / WebView."
    );
  }
  if (
    typeof FileSystemFileHandle === "undefined" ||
    typeof FileSystemFileHandle.prototype.createWritable !== "function"
  ) {
    throw new Error("Requires Chrome / Android WebView 109+.");
  }

  const originRoot = await navigator.storage.getDirectory();
  const baseDir = (await originRoot.getDirectoryHandle(dirName, {
    create: true,
  })) as IterableDirectoryHandle;
  const queue = createWriteQueue();

  async function resolveParent(
    parts: string[],
    create: boolean
  ): Promise<FileSystemDirectoryHandle | null> {
    let dir: FileSystemDirectoryHandle = baseDir;
    for (let i = 0; i < parts.length - 1; i++) {
      try {
        dir = await dir.getDirectoryHandle(parts[i], { create });
      } catch (err) {
        if (!create && isNotFoundError(err)) return null;
        throw err;
      }
    }
    return dir;
  }

  async function walk(
    dir: IterableDirectoryHandle,
    prefix: string,
    out: StoredFileEntry[]
  ): Promise<void> {
    if (typeof dir.entries !== "function") return;
    for await (const [name, handle] of dir.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "file") {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          out.push({ path, bytes: file.size });
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
      } else if (handle.kind === "directory") {
        await walk(handle as IterableDirectoryHandle, path, out);
      }
    }
  }

  return {
    backend: "opfs",
    label: BACKEND_META.opfs.label,
    rootPath: `${dirName}/`,
    persistent: true,
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      const parts = splitRelPath(relPath);
      const fileName = parts[parts.length - 1];
      const parent = await resolveParent(parts, false);
      if (!parent) return null;
      try {
        const handle = await parent.getFileHandle(fileName, { create: false });
        const file = await handle.getFile();
        return await file.text();
      } catch (err) {
        if (isNotFoundError(err)) return null;
        throw err;
      }
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const parts = splitRelPath(relPath);
      const key = parts.join("/");
      const fileName = parts[parts.length - 1];
      const bytes = utf8ByteLength(content);

      return queue.run(key, async () => {
        const parent = await resolveParent(parts, true);
        if (!parent) return { ok: false, bytes };
        const handle = await parent.getFileHandle(fileName, { create: true });
        const writable = await handle.createWritable();
        try {
          await writable.write(content);
          await writable.close();
          return { ok: true, bytes };
        } catch (err) {
          await writable.abort().catch(() => undefined);
          throw err;
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const parts = splitRelPath(relPath);
      const key = parts.join("/");
      const fileName = parts[parts.length - 1];

      return queue.run(key, async () => {
        const parent = await resolveParent(parts, false);
        if (!parent) return;
        try {
          await parent.removeEntry(fileName, { recursive: true });
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      const entries: StoredFileEntry[] = [];
      await walk(baseDir, "", entries);
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      if (typeof baseDir.entries !== "function") return;
      const names: string[] = [];
      for await (const [name] of baseDir.entries()) {
        names.push(name);
      }
      for (const name of names) {
        try {
          await baseDir.removeEntry(name, { recursive: true });
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 2. IndexedDB (standard Web API, large quota, works on plain HTTP)   */
/* ------------------------------------------------------------------ */

const IDB_VERSION = 1;
const IDB_FILES_STORE = "files";
const IDB_META_STORE = "meta";

function openIndexedDb(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined" || typeof indexedDB.open !== "function") {
      reject(new Error("IndexedDB is not available in this browser."));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(dbName, IDB_VERSION);
    } catch (err) {
      reject(err instanceof Error ? err : new Error("IndexedDB is blocked."));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_FILES_STORE)) {
        db.createObjectStore(IDB_FILES_STORE, { keyPath: "path" });
      }
      if (!db.objectStoreNames.contains(IDB_META_STORE)) {
        db.createObjectStore(IDB_META_STORE, { keyPath: "path" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      };
      resolve(db);
    };
    req.onerror = () => {
      reject(req.error ?? new Error("Failed to open IndexedDB."));
    };
    req.onblocked = () => {
      reject(new Error("IndexedDB open was blocked by another tab."));
    };
  });
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export async function createIndexedDbStore(
  dirName: string = STORAGE_DIR,
  unavailableReason?: string
): Promise<FileStore> {
  const db = await openIndexedDb(dirName);
  const queue = createWriteQueue();

  return {
    backend: "indexedDb",
    label: BACKEND_META.indexedDb.label,
    rootPath: `idb://${dirName}/`,
    persistent: true,
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      const key = normalizeRelPath(relPath);
      const tx = db.transaction(IDB_FILES_STORE, "readonly");
      const rec = await idbReq<{ path: string; content: string } | undefined>(
        tx.objectStore(IDB_FILES_STORE).get(key)
      );
      return rec ? rec.content : null;
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const key = normalizeRelPath(relPath);
      const bytes = utf8ByteLength(content);
      return queue.run(key, async () => {
        try {
          const tx = db.transaction([IDB_FILES_STORE, IDB_META_STORE], "readwrite");
          tx.objectStore(IDB_FILES_STORE).put({ path: key, content });
          tx.objectStore(IDB_META_STORE).put({ path: key, bytes });
          await idbTxDone(tx);
          return { ok: true, bytes };
        } catch {
          return { ok: false, bytes };
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const key = normalizeRelPath(relPath);
      return queue.run(key, async () => {
        const tx = db.transaction([IDB_FILES_STORE, IDB_META_STORE], "readwrite");
        tx.objectStore(IDB_FILES_STORE).delete(key);
        tx.objectStore(IDB_META_STORE).delete(key);
        await idbTxDone(tx);
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      const tx = db.transaction(IDB_META_STORE, "readonly");
      const rows = await idbReq<StoredFileEntry[]>(tx.objectStore(IDB_META_STORE).getAll());
      return rows
        .map((r) => ({ path: r.path, bytes: Number(r.bytes) || 0 }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      const tx = db.transaction([IDB_FILES_STORE, IDB_META_STORE], "readwrite");
      tx.objectStore(IDB_FILES_STORE).clear();
      tx.objectStore(IDB_META_STORE).clear();
      await idbTxDone(tx);
    },

    dispose(): void {
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 3. Browser localStorage (per-file keys `<dir>/<path>`)              */
/* ------------------------------------------------------------------ */

const LS_PROBE_SUFFIX = "__probe__";

export function createLocalStorageStore(
  dirName: string = STORAGE_DIR,
  unavailableReason?: string
): FileStore {
  if (typeof localStorage === "undefined") {
    throw new Error("localStorage is not available.");
  }

  const prefix = `${dirName}/`;
  const probeKey = `${prefix}${LS_PROBE_SUFFIX}`;
  localStorage.setItem(probeKey, "1");
  localStorage.removeItem(probeKey);

  const queue = createWriteQueue();
  const toKey = (relPath: string) => `${prefix}${normalizeRelPath(relPath)}`;

  return {
    backend: "localStorage",
    label: BACKEND_META.localStorage.label,
    rootPath: prefix,
    persistent: true,
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      try {
        return localStorage.getItem(toKey(relPath));
      } catch {
        return null;
      }
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const key = toKey(relPath);
      const bytes = utf8ByteLength(content);
      return queue.run(key, async () => {
        try {
          localStorage.setItem(key, content);
          return { ok: true, bytes };
        } catch {
          return { ok: false, bytes };
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const key = toKey(relPath);
      return queue.run(key, async () => {
        try {
          localStorage.removeItem(key);
        } catch {
          // ignore
        }
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      const entries: StoredFileEntry[] = [];
      try {
        const len = localStorage.length;
        for (let i = 0; i < len; i++) {
          const key = localStorage.key(i);
          if (!key || !key.startsWith(prefix) || key === probeKey) continue;
          const val = localStorage.getItem(key);
          if (val === null) continue;
          entries.push({ path: key.slice(prefix.length), bytes: utf8ByteLength(val) });
        }
      } catch {
        return [];
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      removePrefixedLocalStorageKeys(dirName);
    },

    async exists(relPath: string): Promise<boolean> {
      try {
        return localStorage.getItem(toKey(relPath)) !== null;
      } catch {
        return false;
      }
    },
  };
}

/** Remove all `<dirName>/*` keys from `localStorage` (best-effort). */
export function removePrefixedLocalStorageKeys(dirName: string = STORAGE_DIR): void {
  try {
    if (typeof localStorage === "undefined") return;
    const prefix = `${dirName}/`;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/* ------------------------------------------------------------------ */
/* 4. KernelSU shell fallback - old `kernelsu.js` exec + POSIX shell   */
/*    Native `ksu.io()` and KernelSU-Next file API are preferred;      */
/*    shell fallback covers older managers & compatible forks.         */
/* ------------------------------------------------------------------ */

let ksuTmpSeq = 0;

const KSU_WRITE_RAW_CHUNK = 36_864; // 36 KB raw -> 48 KB base64 (safe for ARG_MAX & Binder IPC)
/**
 * How big a chunk the bridge has accepted so far.
 *
 * The safe size is 36 KB because that is what `ksu.exec` reliably marshals. With
 * `ksu.spawn` the command is a real argv, so 128 KB raw (≈171 KB base64) is fine
 * and cuts a 100 MB write from ~2 700 shell calls to ~800 - the difference
 * between minutes and seconds when the WebView downloader has to save a file
 * itself. If a fork refuses the larger command, the write falls back to the
 * small size and stays there for the session.
 */
let bridgeWriteChunk = 0;
const KSU_READ_RAW_CHUNK = 262_144; // 256 KB raw -> ~341 KB base64 (safe for WebView loadUrl limit)

function validateKsuBaseDir(rawBase: string): string {
  const cleaned = rawBase.replace(/\/+$/, "");
  if (!cleaned.startsWith("/data/adb/") || cleaned.length <= "/data/adb/".length) {
    throw new Error(`KernelSU storage directory must be inside /data/adb/ (got "${rawBase}").`);
  }
  const rest = cleaned.slice("/data/adb/".length);
  splitRelPath(rest);
  return cleaned;
}

/**
 * Fallback for older KernelSU managers without native `io` support.
 * Persists JSON files under `/data/adb/<dirName>/` using POSIX shell commands
 * via `window.ksu.exec`. The native `kernelsu` IO backend is preferred when
 * `ksu.io` is available.
 */
export async function createKernelSuShellStore(
  baseDir: string = KSU_STORAGE_DIR,
  unavailableReason?: string
): Promise<FileStore> {
  if (!hasKernelSuShell()) {
    throw new Error("Requires KernelSU WebView (window.ksu.exec).");
  }

  const base = validateKsuBaseDir(baseDir);
  const probe = await runKsuShell("printf ok", { timeoutMs: 5_000 });
  if (probe.errno !== 0 || probe.stdout.trim() !== "ok") {
    throw new Error("KernelSU shell (ksu.exec) denied or unavailable.");
  }

  const queue = createWriteQueue();
  const full = (relPath: string) => `${base}/${normalizeRelPath(relPath)}`;

  return {
    backend: "kernelsu",
    label: "KernelSU (shell fallback)",
    rootPath: `${base}/`,
    persistent: true,
    method: "shell",
    unavailableReason: unavailableReason ?? "Native io unavailable - using shell fallback.",

    async readText(relPath: string): Promise<string | null> {
      const target = full(relPath);
      const qTarget = shQuote(target);

      // `spawn` streams the file out in one pass, so a 1 MB cache costs a single
      // command instead of a size probe plus one `exec` per 256 KB chunk. That
      // chunk loop is what kept "reading cached files" on screen for seconds.
      if (hasKsuSpawn()) {
        const streamed = await runKsuSpawn(
          `[ -f ${qTarget} ] || exit 44; base64 < ${qTarget}`,
          { timeoutMs: 60_000 }
        );
        if (streamed.errno === 44) return null;
        if (streamed.errno !== 0) {
          throw new Error(streamed.stderr.trim() || `Failed to read ${relPath}.`);
        }
        return textDecoder.decode(base64ToBytes(streamed.stdout));
      }

      // Single call handles missing, empty, and small (<= 256 KB) files.
      const res = await runKsuShell(
        `[ -f ${qTarget} ] || exit 44; s=$(wc -c < ${qTarget} | tr -d ' \\t\\r\\n'); ` +
          `if [ "$s" -eq 0 ]; then printf 'E'; ` +
          `elif [ "$s" -le ${KSU_READ_RAW_CHUNK} ]; then printf 'S:'; base64 < ${qTarget}; ` +
          `else printf 'L:%s' "$s"; fi`
      );
      if (res.errno === 44) return null;
      if (res.errno !== 0) {
        throw new Error(res.stderr.trim() || `Failed to read ${relPath} (errno ${res.errno}).`);
      }

      const out = res.stdout;
      if (out === "E") return "";
      if (out.startsWith("S:")) {
        return textDecoder.decode(base64ToBytes(out.slice(2)));
      }
      if (!out.startsWith("L:")) {
        throw new Error(`Unexpected response reading ${relPath}.`);
      }

      const totalSize = Number(out.slice(2).trim());
      if (!Number.isFinite(totalSize) || totalSize <= 0) return "";

      const chunkCount = Math.ceil(totalSize / KSU_READ_RAW_CHUNK);
      const chunks: Uint8Array[] = [];
      let received = 0;

      for (let i = 0; i < chunkCount; i++) {
        const part = await runKsuShell(
          `dd if=${qTarget} bs=${KSU_READ_RAW_CHUNK} skip=${i} count=1 2>/dev/null | base64`);
        if (part.errno !== 0) {
          throw new Error(part.stderr.trim() || `Failed to read chunk ${i} of ${relPath}.`);
        }
        const bytes = base64ToBytes(part.stdout);
        chunks.push(bytes);
        received += bytes.byteLength;
      }

      if (received !== totalSize) {
        throw new Error(
          `Incomplete read for ${relPath} (${received} of ${totalSize} bytes).`
        );
      }

      const combined = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }
      return textDecoder.decode(combined);
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const normalized = normalizeRelPath(relPath);
      const target = `${base}/${normalized}`;
      const dir = target.slice(0, target.lastIndexOf("/"));
      const rawBytes = textEncoder.encode(content);
      // config.json + anything under secrets/ (the GitHub PAT) are owner-only.
      const isSecret = normalized === "config.json" || normalized.startsWith("secrets/");

      return queue.run(normalized, async () => {
        const tag = `${Date.now()}_${++ksuTmpSeq}`;
        const tmp = `${target}.tmp.${tag}`;
        const tmpB64 = `${tmp}.b64`;
        const qDir = shQuote(dir);
        const qTarget = shQuote(target);
        const qTmp = shQuote(tmp);
        const qTmpB64 = shQuote(tmpB64);
        const chmodCmd = isSecret ? `chmod 600 ${qTmp} && ` : "";

        const cleanupTmp = async () => {
          await runKsuShell(`rm -f ${qTmp} ${qTmpB64}`).catch(() => undefined);
        };

        try {
          if (rawBytes.byteLength === 0) {
            const r = await runKsuShell(
              `mkdir -p ${qDir} && : > ${qTmp} && ${chmodCmd}mv -f ${qTmp} ${qTarget}`);
            if (r.errno !== 0) {
              await cleanupTmp();
              return { ok: false, bytes: 0 };
            }
            return { ok: true, bytes: 0 };
          }

          if (rawBytes.byteLength <= KSU_WRITE_RAW_CHUNK) {
            const b64 = bytesToBase64(rawBytes);
            const r = await runKsuShell(
              `mkdir -p ${qDir} && printf '%s' '${b64}' | base64 -d > ${qTmp} && ${chmodCmd}mv -f ${qTmp} ${qTarget}`);
            if (r.errno !== 0) {
              await cleanupTmp();
              return { ok: false, bytes: rawBytes.byteLength };
            }
            return { ok: true, bytes: rawBytes.byteLength };
          }

          const fullB64 = bytesToBase64(rawBytes);

          // Try the biggest chunk this bridge has accepted, then drop back to the
          // conservative one before giving up.
          if (bridgeWriteChunk === 0) {
            bridgeWriteChunk = hasKsuSpawn() ? 131_072 : KSU_WRITE_RAW_CHUNK;
          }
          const chunkSizes = bridgeWriteChunk > KSU_WRITE_RAW_CHUNK
            ? [bridgeWriteChunk, KSU_WRITE_RAW_CHUNK]
            : [KSU_WRITE_RAW_CHUNK];

          let wrote = false;
          for (const rawSize of chunkSizes) {
            const b64ChunkSize = (rawSize / 3) * 4;
            let failed = false;
            for (let offset = 0; offset < fullB64.length; offset += b64ChunkSize) {
              const piece = fullB64.slice(offset, offset + b64ChunkSize);
              const cmd =
                offset === 0
                  ? `mkdir -p ${qDir} && printf '%s' '${piece}' > ${qTmpB64}`
                  : `printf '%s' '${piece}' >> ${qTmpB64}`;
              const r = await runKsuShell(cmd);
              if (r.errno !== 0) {
                failed = true;
                break;
              }
            }
            if (!failed) {
              wrote = true;
              bridgeWriteChunk = rawSize;
              break;
            }
            // That size is too much for this bridge: remember the smaller one.
            bridgeWriteChunk = KSU_WRITE_RAW_CHUNK;
            await runKsuShell(`rm -f ${qTmpB64}`).catch(() => undefined);
          }

          if (!wrote) {
            await cleanupTmp();
            return { ok: false, bytes: rawBytes.byteLength };
          }

          const finalize = await runKsuShell(
            `base64 -d < ${qTmpB64} > ${qTmp} && rm -f ${qTmpB64} && ${chmodCmd}mv -f ${qTmp} ${qTarget}`);
          if (finalize.errno !== 0) {
            await cleanupTmp();
            return { ok: false, bytes: rawBytes.byteLength };
          }

          return { ok: true, bytes: rawBytes.byteLength };
        } catch {
          await cleanupTmp();
          return { ok: false, bytes: rawBytes.byteLength };
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const normalized = normalizeRelPath(relPath);
      const target = `${base}/${normalized}`;
      return queue.run(normalized, async () => {
        await runKsuShell(`rm -rf ${shQuote(target)}`).catch(() => undefined);
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      const qBase = shQuote(base);
      const res = await runKsuShell(
        `if [ -d ${qBase} ]; then find ${qBase} -type f ! -name '*.tmp.*' | ` +
          `while IFS= read -r f; do printf '%s\\t%s\\n' "$(wc -c < "$f" | tr -d ' \\t\\r\\n')" "$f"; done; fi`
      );
      if (res.errno !== 0 || !res.stdout) return [];

      const prefix = `${base}/`;
      const entries: StoredFileEntry[] = [];
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const size = Number(line.slice(0, tab).trim());
        const absPath = line.slice(tab + 1);
        if (!absPath.startsWith(prefix)) continue;
        entries.push({
          path: absPath.slice(prefix.length),
          bytes: Number.isFinite(size) && size >= 0 ? size : 0,
        });
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      const qCfg = shQuote(`${base}/config.json`);
      const qHist = shQuote(`${base}/history.json`);
      const qCache = shQuote(`${base}/cache`);
      const qDl = shQuote(`${base}/downloads`);
      const qBase = shQuote(base);
      await runKsuShell(
        `rm -rf ${qCfg} ${qHist} ${qCache} ${qDl} ${qBase}/*.tmp.* && rmdir ${qBase} 2>/dev/null || true`).catch(() => undefined);
    },

    async exists(relPath: string): Promise<boolean> {
      const normalized = normalizeRelPath(relPath);
      const res = await runKsuShell(
        `[ -f ${shQuote(`${base}/${normalized}`)} ] && printf ok || exit 44`
      );
      return res.errno === 0 && res.stdout.trim() === "ok";
    },
  };
}

/* ------------------------------------------------------------------ */
/* 5. In-memory store (session only)                                   */
/* ------------------------------------------------------------------ */

export function createMemoryStore(
  dirName: string = STORAGE_DIR,
  unavailableReason?: string
): FileStore {
  const files = new Map<string, string>();
  const queue = createWriteQueue();

  return {
    backend: "memory",
    label: BACKEND_META.memory.label,
    rootPath: `mem://${dirName}/`,
    persistent: false,
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      const key = normalizeRelPath(relPath);
      return files.has(key) ? files.get(key)! : null;
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const key = normalizeRelPath(relPath);
      return queue.run(key, async () => {
        files.set(key, content);
        return { ok: true, bytes: utf8ByteLength(content) };
      });
    },

    remove(relPath: string): Promise<void> {
      const key = normalizeRelPath(relPath);
      return queue.run(key, async () => {
        files.delete(key);
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      return Array.from(files.entries())
        .map(([path, content]) => ({ path, bytes: utf8ByteLength(content) }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      files.clear();
    },

    async exists(relPath: string): Promise<boolean> {
      return files.has(normalizeRelPath(relPath));
    },
  };
}

/* ------------------------------------------------------------------ */
/* Factory, probing & active store singleton                           */
/* ------------------------------------------------------------------ */

export async function createStoreForBackend(
  backend: FileStoreBackend,
  unavailableReason?: string
): Promise<FileStore> {
  switch (backend) {
    case "opfs":
      return createOpfsStore(STORAGE_DIR, unavailableReason);
    case "indexedDb":
      return createIndexedDbStore(STORAGE_DIR, unavailableReason);
    case "localStorage":
      return createLocalStorageStore(STORAGE_DIR, unavailableReason);
    case "kernelsu": {
      const diag = diagnoseKernelSuBridge();
      const attemptErrors: string[] = [];

      if (diag.ioCheck.ok) {
        try {
          const store = await createKernelSuIOStore(KSU_STORAGE_DIR, unavailableReason);
          console.info("[ak3-sync/storage] KernelSU backend ready:", store.label, diag);
          return store;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          attemptErrors.push(`ksu.io(): ${msg}`);
          console.error("[ak3-sync/storage] KernelSU native ksu.io() init failed:", err, diag);
        }
      }

      if (diag.nextIoCheck.ok) {
        try {
          const store = await createKernelSuNextIOStore(KSU_STORAGE_DIR, unavailableReason);
          console.info("[ak3-sync/storage] KernelSU backend ready:", store.label, diag);
          return store;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          attemptErrors.push(`KSU-Next file API: ${msg}`);
          console.error(
            "[ak3-sync/storage] KernelSU-Next native I/O init failed:",
            err,
            diag
          );
        }
      }

      const fallbackDetail =
        attemptErrors.length > 0
          ? attemptErrors.join("; ")
          : [diag.ioCheck.reason, diag.nextIoCheck.reason].filter(Boolean).join(" · ") ||
            "Native io unavailable - using shell fallback.";

      if (diag.hasKsu) {
        console.warn("[ak3-sync/storage] KernelSU native I/O unavailable; falling back to shell:", {
          reason: fallbackDetail,
          ...diag,
        });
      }

      return createKernelSuShellStore(KSU_STORAGE_DIR, unavailableReason ?? fallbackDetail);
    }
    case "memory":
      return createMemoryStore(STORAGE_DIR, unavailableReason);
  }
}

let activeStorePromise: Promise<FileStore> | null = null;
let activeStoreInstance: FileStore | null = null;
let customStoreRegistered = false;

/**
 * Register a custom `FileStore` implementation before mounting `<App />`.
 */
export function setFileStore(store: FileStore): void {
  if (activeStoreInstance && activeStoreInstance !== store) {
    activeStoreInstance.dispose?.();
  }
  activeStoreInstance = store;
  activeStorePromise = Promise.resolve(store);
  customStoreRegistered = true;
}

/** Internal swap used when switching between built-in backends at runtime. */
export function activateFileStore(store: FileStore): void {
  if (activeStoreInstance && activeStoreInstance !== store) {
    activeStoreInstance.dispose?.();
  }
  activeStoreInstance = store;
  activeStorePromise = Promise.resolve(store);
  customStoreRegistered = false;
}

/** Drop the cached singleton so the next `getFileStore()` re-resolves from preference. */
export function resetFileStore(): void {
  if (activeStoreInstance && !customStoreRegistered) {
    activeStoreInstance.dispose?.();
  }
  if (!customStoreRegistered) {
    activeStoreInstance = null;
    activeStorePromise = null;
  }
}

function formatFallbackReason(
  chosen: FileStoreBackend,
  preferred: BackendPreference
): string | undefined {
  if (preferred !== "auto") {
    if (preferred === chosen) return undefined;
    return `${BACKEND_META[preferred].pickerTitle} is unavailable here - using ${BACKEND_META[chosen].label}.`;
  }
  if (chosen === "opfs" || chosen === "kernelsu") return undefined;
  const insecure = isInsecureContext();
  if (chosen === "indexedDb") {
    return insecure
      ? "OPFS requires HTTPS or localhost - using IndexedDB instead."
      : "OPFS is unavailable here - using IndexedDB instead.";
  }
  if (chosen === "localStorage") {
    return insecure
      ? "OPFS & IndexedDB unavailable over HTTP - using localStorage (~5 MB limit)."
      : "OPFS & IndexedDB unavailable here - using localStorage (~5 MB limit).";
  }
  return insecure
    ? "Open via HTTPS or localhost to persist files (persistent storage is unavailable)."
    : "Persistent storage is blocked - files are kept in memory for this session only.";
}

/** Initialize (once) and return the active `FileStore`. */
export function getFileStore(): Promise<FileStore> {
  if (activeStorePromise) return activeStorePromise;

  activeStorePromise = (async () => {
    const preference = readBackendPreference();
    const candidates: FileStoreBackend[] =
      preference === "auto"
        ? [...AUTO_BACKEND_ORDER]
        : [preference, ...AUTO_BACKEND_ORDER.filter((b) => b !== preference)];

    for (const candidate of candidates) {
      try {
        const reason = formatFallbackReason(candidate, preference);
        const store = await createStoreForBackend(candidate, reason);
        activeStoreInstance = store;
        return store;
      } catch {
        // try next candidate
      }
    }

    const fallback = createMemoryStore(
      STORAGE_DIR,
      formatFallbackReason("memory", preference)
    );
    activeStoreInstance = fallback;
    return fallback;
  })();

  return activeStorePromise;
}

/** Resolve which concrete backend `"auto"` currently selects on this environment. */
export async function resolveAutoBackend(): Promise<FileStoreBackend> {
  for (const candidate of AUTO_BACKEND_ORDER) {
    if (activeStoreInstance && activeStoreInstance.backend === candidate) {
      return candidate;
    }
    try {
      const store = await createStoreForBackend(candidate);
      store.dispose?.();
      return candidate;
    } catch {
      // try next
    }
  }
  return "memory";
}

function simplifyProbeError(backend: FileStoreBackend, err: unknown): string {
  if (err instanceof Error && err.message) {
    if (err.name === "SecurityError") {
      return isInsecureContext() ? "Requires HTTPS or localhost." : "Blocked by browser settings.";
    }
    return err.message;
  }
  if (backend === "kernelsu") return "Requires KernelSU WebView (native io or shell bridge).";
  if (backend === "opfs" && isInsecureContext()) return "Requires HTTPS or localhost.";
  return "Unavailable in this environment.";
}

/** Probe every built-in backend for availability and existing file count/size. */
export async function probeBackends(): Promise<{
  options: BackendOption[];
  autoResolved: FileStoreBackend;
}> {
  const active = activeStoreInstance ?? (await getFileStore().catch(() => null));

  const options = await Promise.all(
    BACKEND_ORDER.map(async (id): Promise<BackendOption> => {
      const meta = BACKEND_META[id];

      const describeKsuMethod = (method?: KernelSuMethod): string => {
        if (method === "io") return `${KSU_STORAGE_DIR}/ · KernelSU native ksu.io() streams`;
        if (method === "next-io") {
          return `${KSU_STORAGE_DIR}/ · KernelSU-Next file API & FileOutputStream`;
        }
        if (method === "shell") return `${KSU_STORAGE_DIR}/ · kernelsu.js shell (ksu.exec) fallback`;
        return meta.shortDesc;
      };

      const hasNativeKsu = hasKernelSuIO() || hasKernelSuNextIO();

      if (active && active.backend === id) {
        if (
          id !== "kernelsu" ||
          active.method === "io" ||
          active.method === "next-io" ||
          !hasNativeKsu
        ) {
          const files = await active.list().catch((err) => {
            console.error(`[ak3-sync/storage] list() failed on active ${id}:`, err);
            return [];
          });
          const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
          return {
            ...meta,
            label: active.label,
            pickerTitle: active.label,
            shortDesc: id === "kernelsu" ? describeKsuMethod(active.method) : meta.shortDesc,
            reason: active.method === "shell" ? active.unavailableReason : undefined,
            method: active.method,
            rootPath: active.rootPath,
            available: true,
            fileCount: files.length,
            totalBytes,
          };
        }
        // Re-probe KernelSU if native IO (ksu.io or KSU-Next) became available after a shell fallback.
      }

      if (id === "memory") {
        return { ...meta, available: true, fileCount: 0, totalBytes: 0 };
      }

      try {
        const temp = await createStoreForBackend(id);
        try {
          const files = await temp.list().catch((err) => {
            console.error(`[ak3-sync/storage] list() failed while probing ${id}:`, err);
            return [];
          });
          const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
          return {
            ...meta,
            label: temp.label,
            pickerTitle: temp.label,
            shortDesc: id === "kernelsu" ? describeKsuMethod(temp.method) : meta.shortDesc,
            reason: temp.method === "shell" ? temp.unavailableReason : undefined,
            method: temp.method,
            rootPath: temp.rootPath,
            available: true,
            fileCount: files.length,
            totalBytes,
          };
        } finally {
          temp.dispose?.();
        }
      } catch (err) {
        return {
          ...meta,
          available: false,
          reason: simplifyProbeError(id, err),
          fileCount: 0,
          totalBytes: 0,
        };
      }
    })
  );

  const autoResolved =
    AUTO_BACKEND_ORDER.find((id) => options.find((o) => o.id === id)?.available) ?? "memory";

  return { options, autoResolved };
}

/**
 * Best-effort wipe of browser-side stores (OPFS, IndexedDB, localStorage) for
 * full reset. Does not invoke `window.ksu.exec`.
 */
/**
 * Removes one path from the browser-side stores directly.
 *
 * Going through a `FileStore` instance means going through whatever state that
 * instance is in (a queue, a handle captured at start-up, a backend that has
 * since been replaced). Deleting straight from the origin directory avoids all
 * of it - which is what a stale OPFS copy needs.
 */
export interface BrowserRemoveResult {
  removed: boolean;
  /** What the browser said when it refused - usually the whole story. */
  detail: string;
}

function errorName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) return String((err as Error).name);
  return String(err);
}

/**
 * OPFS refuses to remove a file that still has an open writable stream
 * (`NoModificationAllowedError`), and a leftover entry from another build can
 * sit under a slightly different root name. So: try the exact file, report why
 * it failed, and - only when the caller allows it, e.g. for `cache/...` - take
 * the containing directory instead.
 */
export async function removeFromBrowserStoresDetailed(
  relPath: string,
  dirName: string = STORAGE_DIR,
  opts: { dirFallback?: boolean } = {}
): Promise<BrowserRemoveResult> {
  const notes: string[] = [];
  let parts: string[];
  try {
    parts = splitRelPath(relPath);
  } catch {
    return { removed: false, detail: "bad path" };
  }
  const fileName = parts[parts.length - 1];

  let removed = false;
  const hasStorage = typeof navigator !== "undefined" && Boolean(navigator.storage);
  const hasGetDirectory = hasStorage && typeof navigator.storage.getDirectory === "function";
  notes.push(`api: storage=${hasStorage} getDirectory=${hasGetDirectory}`);

  try {
    if (hasGetDirectory) {
      const root = await navigator.storage.getDirectory();
      for (const candidate of Array.from(new Set([dirName, STORAGE_DIR, `${dirName}`.trim()]))) {
        let base: FileSystemDirectoryHandle;
        try {
          base = await root.getDirectoryHandle(candidate, { create: false });
        } catch (err) {
          notes.push(`${candidate}: ${errorName(err)}`);
          continue;
        }

        let parent = base;
        let walked = true;
        for (const segment of parts.slice(0, -1)) {
          try {
            parent = await parent.getDirectoryHandle(segment, { create: false });
          } catch (err) {
            notes.push(`${candidate}/${segment}: ${errorName(err)}`);
            walked = false;
            break;
          }
        }
        if (!walked) continue;

        try {
          await parent.removeEntry(fileName, { recursive: true });
          removed = true;
          notes.push(`${candidate}: removed entry`);
          break;
        } catch (err) {
          notes.push(`${candidate}: removeEntry(${fileName}) → ${errorName(err)}: ${
            err instanceof Error ? err.message : String(err)
          }`);
          if (opts.dirFallback && parts.length === 2) {
            try {
              await base.removeEntry(parts[0], { recursive: true });
              removed = true;
              notes.push(`removed directory ${parts[0]}/`);
              break;
            } catch (dirErr) {
              notes.push(`removeEntry(${parts[0]}): ${errorName(dirErr)}`);
            }
          }
        }
      }
    }
  } catch (err) {
    notes.push(`opfs: ${errorName(err)}`);
  }

  try {
    const keys = [`${dirName}/${parts.join("/")}`, `${dirName}:${parts.join("/")}`, parts.join("/")];
    for (const key of keys) {
      if (localStorage.getItem(key) !== null) {
        localStorage.removeItem(key);
        removed = true;
      }
    }
  } catch {
    /* no localStorage */
  }

  return { removed, detail: notes.join("; ") };
}

export async function removeFromBrowserStores(
  relPath: string,
  dirName: string = STORAGE_DIR
): Promise<boolean> {
  return (await removeFromBrowserStoresDetailed(relPath, dirName)).removed;
}

/**
 * Ground truth for a browser store: list the directory instead of asking a
 * store instance, whose `exists()` may be answering from a stale handle.
 * `null` means there is no OPFS to ask.
 */
export async function browserHasRelPath(
  relPath: string,
  dirName: string = STORAGE_DIR
): Promise<boolean | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const parts = splitRelPath(relPath);
    const root = await navigator.storage.getDirectory();
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await root.getDirectoryHandle(dirName, { create: false });
    } catch {
      return false;
    }
    for (const segment of parts.slice(0, -1)) {
      try {
        dir = await dir.getDirectoryHandle(segment, { create: false });
      } catch {
        return false;
      }
    }
    const entries = (dir as unknown as { entries?: () => AsyncIterable<[string, unknown]> }).entries;
    if (typeof entries !== "function") return null;
    const fileName = parts[parts.length - 1];
    for await (const [name] of entries.call(dir)) {
      if (name === fileName) return true;
    }
    return false;
  } catch {
    return null;
  }
}

export async function clearAllBrowserStores(dirName: string = STORAGE_DIR): Promise<void> {
  removePrefixedLocalStorageKeys(dirName);

  try {
    if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(dirName, { recursive: true }).catch(() => undefined);
    }
  } catch {
    // ignore
  }

  try {
    if (typeof indexedDB !== "undefined" && typeof indexedDB.deleteDatabase === "function") {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(dirName);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  } catch {
    // ignore
  }
}

/**
 * The browser-side tree, as the origin sees it.
 *
 * Every misleading result in this area has come from the app and the browser
 * disagreeing about what is on disk, so the report prints the directory itself:
 * names, sizes and the root it was read from.
 */
/**
 * List a filesystem-backed store with **one** shell call.
 *
 * The native walk is four bridge calls per entry (`exists`, `isDirectory`,
 * `list`, `length`), and every one of them is synchronous on the JS thread. On
 * a module tree with a few hundred files that is a main-thread block of a
 * second or more, paid again on every stats refresh. `find ... -exec stat` does
 * the same job in one `exec`.
 *
 * Returns `null` when there is no shell or the command fails, so a caller can
 * fall back to the native walk rather than lose the listing.
 */
export async function listViaShell(rootPath: string): Promise<StoredFileEntry[] | null> {
  if (!hasKernelSuShell()) return null;
  const base = rootPath.replace(/\/+$/, "");
  if (!base.startsWith("/")) return null;
  const res = await runKsuExec(
    `find ${shQuote(base)} -type f -exec stat -c '%s|%n' {} + 2>/dev/null; echo __DONE__`,
    15_000
  ).catch(() => null);
  const out = `${res?.stdout ?? ""}`;
  if (!out.includes("__DONE__")) return null;

  const entries: StoredFileEntry[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (!line || line === "__DONE__") continue;
    const bar = line.indexOf("|");
    if (bar <= 0) continue;
    const bytes = Number.parseInt(line.slice(0, bar), 10);
    const abs = line.slice(bar + 1);
    if (!Number.isFinite(bytes) || !abs.startsWith(`${base}/`)) continue;
    const rel = abs.slice(base.length + 1);
    if (!rel || rel.includes(".tmp.") || rel.includes(".bak.")) continue;
    entries.push({ path: rel, bytes });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export async function browserTree(dirNames: string[] = [STORAGE_DIR]): Promise<string> {
  const lines: string[] = [];
  const hasStorage = typeof navigator !== "undefined" && Boolean(navigator.storage);
  lines.push(`storage: ${hasStorage ? "yes" : "no"}`);
  if (!hasStorage || typeof navigator.storage.getDirectory !== "function") {
    lines.push("getDirectory: unavailable");
    return lines.join("\n");
  }
  try {
    const estimate = await navigator.storage.estimate?.();
    if (estimate) {
      lines.push(
        `usage: ${estimate.usage ?? "?"} / quota: ${estimate.quota ?? "?"} bytes`
      );
    }
  } catch {
    /* ignore */
  }

  const root = await navigator.storage.getDirectory();
  const names: string[] = [];
  const rootEntries = (root as unknown as { entries?: () => AsyncIterable<[string, unknown]> })
    .entries;
  if (typeof rootEntries === "function") {
    try {
      for await (const [name] of rootEntries.call(root)) names.push(name);
    } catch {
      /* ignore */
    }
  }
  lines.push(`origin root: ${names.join(", ") || "(empty or unlistable)"}`);

  const walk = async (dir: FileSystemDirectoryHandle, depth: number, prefix: string) => {
    const entries = (dir as unknown as { entries?: () => AsyncIterable<[string, FileSystemHandle]> })
      .entries;
    if (typeof entries !== "function" || depth > 3) {
      lines.push(`${prefix}(unlistable)`);
      return;
    }
    const items: Array<[string, FileSystemHandle]> = [];
    try {
      for await (const entry of entries.call(dir)) items.push(entry);
    } catch (err) {
      lines.push(`${prefix}(listing failed: ${errorName(err)})`);
      return;
    }
    items.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, handle] of items) {
      if (handle.kind === "directory") {
        lines.push(`${prefix}${name}/`);
        await walk(handle as FileSystemDirectoryHandle, depth + 1, `${prefix}  `);
      } else {
        let size = "?";
        try {
          size = String(((await (handle as FileSystemFileHandle).getFile()) as File).size);
        } catch {
          /* ignore */
        }
        lines.push(`${prefix}${name} (${size} bytes)`);
      }
    }
  };

  for (const name of dirNames) {
    // A kernel root (`/data/adb/...`) is not an origin-private directory;
    // asking for it here used to print a bare `TypeError`, which read like a
    // broken bridge. Say what is actually true instead.
    if (name.startsWith("/")) {
      lines.push(`## ${name}/ → on the device filesystem, not in browser storage`);
      continue;
    }
    try {
      const dir = await root.getDirectoryHandle(name, { create: false });
      lines.push(`## ${name}/`);
      await walk(dir, 0, "  ");
    } catch (err) {
      lines.push(`## ${name}/ → ${errorName(err)}`);
    }
  }
  return lines.join("\n");
}
