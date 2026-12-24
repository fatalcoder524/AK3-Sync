/**
 * One-time migration to the current module identity (`ak3-sync`).
 *
 * The storage layer derives every path from `APP_INFO.moduleId`, so a rename
 * moves the KSU directory, the backend-preference key, the localStorage file
 * prefix and both IndexedDB databases. Existing installs would otherwise look
 * empty and the saved PAT would be undecryptable (its wrapping key lives in
 * IndexedDB). This copies everything across once per legacy identity, then
 * writes a marker.
 *
 * Legacy identities, newest first:
 *   1. `ak3sync`              - intermediate slug
 *   2. `kernel_flasher_webui` - original name
 *
 * Failure policy: every step is best-effort and non-fatal - a failed migration
 * must never block boot. Nothing is deleted from a legacy location except
 * localStorage keys, which are copied first.
 */
import { APP_INFO } from "./appInfo";
import { hasKernelSuShell, runKsuExec } from "./ksuExec";

const NEW_DIR = APP_INFO.moduleId;
const LEGACY_DIRS = ["ak3sync", "kernel_flasher_webui"] as const;

const MARK_KEY = `${NEW_DIR}.__migrated`;

const IDB_FILES_STORE = "files";
const IDB_META_STORE = "meta";
const IDB_SECRET_STORE = "keys";
const IDB_VERSION = 1;
/** Token sidecar file inside the module dir (named after the module id). */
const SECRET_FILE = "__secrets";

export interface MigrationReport {
  ran: boolean;
  localStorageKeys: number;
  filesDb: boolean;
  secretDb: boolean;
  opfs: boolean;
  ksuDir: boolean;
  errors: string[];
}

const EMPTY_REPORT: MigrationReport = {
  ran: false,
  localStorageKeys: 0,
  filesDb: false,
  secretDb: false,
  opfs: false,
  ksuDir: false,
  errors: [],
};

function safeLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const probe = `${MARK_KEY}.probe`;
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

export function needsMigration(): boolean {
  const ls = safeLocalStorage();
  if (!ls) return false;
  return ls.getItem(MARK_KEY) === null;
}

/* ------------------------------------------------------------------ */
/* 1. localStorage: `<legacy>.key` and `<legacy>/path`                 */
/* ------------------------------------------------------------------ */

function migrateLocalStorage(ls: Storage, legacyDir: string): number {
  const prefixes = [`${legacyDir}.`, `${legacyDir}/`];
  const pairs: Array<{ legacy: string; next: string; value: string }> = [];
  let moved = 0;

  for (let i = 0; i < ls.length; i++) {
    const key = ls.key(i);
    if (!key) continue;
    if (!prefixes.some((p) => key.startsWith(p))) continue;
    const next = `${NEW_DIR}${key.slice(legacyDir.length)}`;
    // Never clobber a key the new identity already wrote.
    if (ls.getItem(next) !== null) continue;
    const value = ls.getItem(key);
    if (value !== null) pairs.push({ legacy: key, next, value });
  }

  // Stale duplicate: the new identity already has this key, so the legacy copy
  // is dead weight - drop it.
  for (let i = 0; i < ls.length; i++) {
    const key = ls.key(i);
    if (!key || !prefixes.some((p) => key.startsWith(p))) continue;
    const next = `${NEW_DIR}${key.slice(legacyDir.length)}`;
    if (ls.getItem(next) === null) continue;
    try {
      ls.removeItem(key);
    } catch {
      // ignore
    }
    i--;
  }

  for (const { legacy, next, value } of pairs) {
    try {
      ls.setItem(next, value);
    } catch {
      continue; // quota - keep the legacy key and retry next boot
    }
    moved++;
    try {
      ls.removeItem(legacy);
    } catch {
      // ignore
    }
  }
  return moved;
}

/* ------------------------------------------------------------------ */
/* 2. IndexedDB (file store + token wrapping key)                      */
/* ------------------------------------------------------------------ */

function openDb(
  name: string,
  version?: number,
  upgrade?: (db: IDBDatabase) => void
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      if (upgrade) upgrade(req.result);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(`open ${name} failed`));
    req.onblocked = () => reject(new Error(`open ${name} blocked`));
  });
}

interface IdbCopyPlan {
  from: string;
  to: string;
  /** Stores to copy; `keyPath` set when the store uses an in-line key. */
  stores: Array<{ name: string; keyPath?: string }>;
}

function readAll(
  db: IDBDatabase,
  storeName: string
): Promise<{ values: unknown[]; keys: IDBValidKey[] }> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const valueReq = tx.objectStore(storeName).openCursor();
    const values: unknown[] = [];
    const keys: IDBValidKey[] = [];
    valueReq.onsuccess = () => {
      const cursor = valueReq.result;
      if (cursor) {
        values.push(cursor.value);
        keys.push(cursor.primaryKey);
        cursor.continue();
      } else {
        resolve({ values, keys });
      }
    };
    valueReq.onerror = () => reject(valueReq.error ?? new Error("read failed"));
  });
}

async function copyDb(plan: IdbCopyPlan): Promise<boolean> {
  // No IndexedDB in this WebView / context - nothing to move, not an error.
  if (typeof indexedDB === "undefined") return false;
  const factory = indexedDB as IDBFactory & {
    databases?: () => Promise<Array<{ name?: string }>>;
  };
  if (typeof factory.databases !== "function") return false;

  let names: string[] = [];
  try {
    names = (await factory.databases())
      .map((d) => d.name)
      .filter((n): n is string => Boolean(n));
  } catch {
    return false;
  }
  if (!names.includes(plan.from)) return false;
  if (names.includes(plan.to)) return false; // new identity already in use

  let source: IDBDatabase | null = null;
  let target: IDBDatabase | null = null;
  try {
    source = await openDb(plan.from);
    const dump = new Map<string, { values: unknown[]; keys: IDBValidKey[] }>();
    for (const store of plan.stores) {
      if (!source.objectStoreNames.contains(store.name)) continue;
      dump.set(store.name, await readAll(source, store.name));
    }
    target = await openDb(plan.to, IDB_VERSION, (db) => {
      for (const store of plan.stores) {
        if (db.objectStoreNames.contains(store.name)) continue;
        if (store.keyPath) db.createObjectStore(store.name, { keyPath: store.keyPath });
        else db.createObjectStore(store.name);
      }
    });

    await new Promise<void>((resolve, reject) => {
      const storeNames = Array.from(dump.keys());
      if (storeNames.length === 0) return resolve();
      const tx = target!.transaction(storeNames, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("write failed"));
      tx.onabort = () => reject(tx.error ?? new Error("write aborted"));
      for (const [name, { values, keys }] of dump) {
        const hasKeyPath = plan.stores.find((s) => s.name === name)?.keyPath;
        const store = tx.objectStore(name);
        values.forEach((value, i) => {
          if (hasKeyPath) store.put(value);
          else store.put(value, keys[i]);
        });
      }
    });
    return true;
  } finally {
    source?.close();
    target?.close();
  }
}

/* ------------------------------------------------------------------ */
/* 3. OPFS (browser fallback without root)                             */
/* ------------------------------------------------------------------ */

async function copyOpfs(legacyDir: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return false;
  if (typeof FileSystemFileHandle === "undefined") return false;
  const root = await navigator.storage.getDirectory();

  let source: FileSystemDirectoryHandle;
  try {
    source = await root.getDirectoryHandle(legacyDir);
  } catch {
    return false;
  }

  let target: FileSystemDirectoryHandle;
  try {
    target = await root.getDirectoryHandle(NEW_DIR);
    // Already populated - never overwrite live data.
    const entries = (target as unknown as { entries?: () => AsyncIterable<unknown> }).entries;
    if (typeof entries === "function") {
      for await (const _ of entries.call(target)) {
        void _;
        return false;
      }
    }
  } catch {
    target = await root.getDirectoryHandle(NEW_DIR, { create: true });
  }

  async function walk(
    from: FileSystemDirectoryHandle,
    to: FileSystemDirectoryHandle
  ): Promise<void> {
    const iterable = from as unknown as {
      entries: () => AsyncIterable<[string, FileSystemHandle]>;
    };
    for await (const [name, handle] of iterable.entries()) {
      if (handle.kind === "directory") {
        const nextTo = await to.getDirectoryHandle(name, { create: true });
        await walk(handle as FileSystemDirectoryHandle, nextTo);
      } else {
        const file = await (handle as FileSystemFileHandle).getFile();
        const dest = await to.getFileHandle(name, { create: true });
        const writable = await (
          dest as unknown as { createWritable: () => Promise<FileSystemWritableFileStream> }
        ).createWritable();
        await writable.write(await file.arrayBuffer());
        await writable.close();
      }
    }
  }

  await walk(source, target);
  return true;
}

/* ------------------------------------------------------------------ */
/* 4. KernelSU module dir: /data/adb/<legacy> -> /data/adb/<new>       */
/* ------------------------------------------------------------------ */

async function migrateKsuDir(legacyDir: string): Promise<boolean> {
  if (!hasKernelSuShell()) return false;
  const old = `/data/adb/${legacyDir}`;
  const next = `/data/adb/${NEW_DIR}`;
  const script = [
    `OLD=${old}`,
    `NEW=${next}`,
    `[ -d "$OLD" ] || exit 0`,
    // Never touch a directory that already holds a config for the new name.
    `[ -f "$NEW/config.json" ] && exit 0`,
    `mkdir -p "$NEW" || exit 0`,
    `cp -a "$OLD/." "$NEW/" 2>/dev/null`,
    // Token sidecar is named after the module id; rename it in place.
    `[ -f "$NEW/${legacyDir}.${SECRET_FILE}" ] && mv -f "$NEW/${legacyDir}.${SECRET_FILE}" "$NEW/${NEW_DIR}.${SECRET_FILE}"`,
    `echo ak3sync-migrated`,
  ].join("\n");

  try {
    const res = await runKsuExec(script, 20_000);
    return res.stdout.includes("ak3sync-migrated");
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */

let inflight: Promise<MigrationReport> | null = null;

/**
 * Run the rename migration once. Safe to call on every boot: returns early
 * when the marker is present.
 */
export function migrateLegacyStorage(): Promise<MigrationReport> {
  if (inflight) return inflight;
  inflight = (async (): Promise<MigrationReport> => {
    const ls = safeLocalStorage();
    if (!ls || ls.getItem(MARK_KEY) !== null) return EMPTY_REPORT;

    const report: MigrationReport = { ...EMPTY_REPORT, ran: true };

    for (const legacyDir of LEGACY_DIRS) {
      try {
        report.localStorageKeys += migrateLocalStorage(ls, legacyDir);
      } catch (err) {
        report.errors.push(`localStorage/${legacyDir}: ${(err as Error).message}`);
      }

      try {
        if (
          await copyDb({
            from: legacyDir,
            to: NEW_DIR,
            stores: [
              { name: IDB_FILES_STORE, keyPath: "path" },
              { name: IDB_META_STORE, keyPath: "path" },
            ],
          })
        ) {
          report.filesDb = true;
        }
      } catch (err) {
        report.errors.push(`indexedDb/files/${legacyDir}: ${(err as Error).message}`);
      }

      try {
        if (
          await copyDb({
            from: `${legacyDir}.${SECRET_FILE}`,
            to: `${NEW_DIR}.${SECRET_FILE}`,
            stores: [{ name: IDB_SECRET_STORE }],
          })
        ) {
          report.secretDb = true;
        }
      } catch (err) {
        report.errors.push(`indexedDb/secrets/${legacyDir}: ${(err as Error).message}`);
      }

      try {
        if (await copyOpfs(legacyDir)) report.opfs = true;
      } catch (err) {
        report.errors.push(`opfs/${legacyDir}: ${(err as Error).message}`);
      }

      try {
        if (await migrateKsuDir(legacyDir)) report.ksuDir = true;
      } catch (err) {
        report.errors.push(`ksu/${legacyDir}: ${(err as Error).message}`);
      }
    }

    // Only mark complete when nothing failed. A failed KSU shell copy is also
    // treated as retryable, so a root shell that appears later still migrates.
    const ksuStillPending = hasKernelSuShell() && !report.ksuDir;
    if (report.errors.length === 0 && !ksuStillPending) {
      try {
        ls.setItem(MARK_KEY, String(Date.now()));
      } catch {
        // ignore
      }
    } else {
      inflight = null;
    }
    return report;
  })();
  return inflight;
}
