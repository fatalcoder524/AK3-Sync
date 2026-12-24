import { APP_INFO } from "./appInfo";
import type { FileStore, StoredFileEntry, WriteResult } from "./fileStore";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";
import { listViaShell } from "./fileStore";
import { yieldToUi } from "./perf";

const DEFAULT_KSU_DIR = `/data/adb/${APP_INFO.moduleId}`;
const LOG_PREFIX = "[ak3-sync/storage]";

/* ------------------------------------------------------------------ */
/* Shared helpers & diagnostics                                        */
/* ------------------------------------------------------------------ */

const CHUNK_BYTES = 32 * 1024; // 32 KB raw -> ~44 KB base64
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");
let tempSeq = 0;

function errorSummary(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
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
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function normalizeRelPath(relPath: string): string {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw new Error(`Invalid relative file path: "${relPath}"`);
  }
  return parts.join("/");
}

function validateBase(rawBase: string): string {
  const base = rawBase.replace(/\/+$/, "");
  if (!base.startsWith("/data/adb/") || base.length <= "/data/adb/".length) {
    throw new Error(`KernelSU storage must be inside /data/adb/ (got "${rawBase}").`);
  }
  normalizeRelPath(base.slice("/data/adb/".length));
  return base;
}

function parseNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch {
      return value.split(/\r?\n/).filter(Boolean);
    }
  }
  return [];
}

function getRawKsuObject(): Record<string, unknown> | null {
  if (typeof window !== "undefined") {
    const winKsu = (window as unknown as { ksu?: unknown }).ksu;
    if (winKsu != null && (typeof winKsu === "object" || typeof winKsu === "function")) {
      return winKsu as Record<string, unknown>;
    }
  }
  const globalKsu = (globalThis as unknown as { ksu?: unknown }).ksu;
  if (globalKsu != null && (typeof globalKsu === "object" || typeof globalKsu === "function")) {
    return globalKsu as Record<string, unknown>;
  }
  return null;
}

const KNOWN_KSU_MEMBERS = [
  "exec",
  "spawn",
  "moduleInfo",
  "io",
  "listFile",
  "readFile",
  "writeFile",
  "removeFile",
  "moveFile",
  "copyFile",
  "fileOutputStream",
] as const;

export interface KernelSuDiagnostics {
  hasKsu: boolean;
  ioVersion?: number;
  memberTypes: Record<string, string>;
  enumeratedKeys: string[];
  ioCheck: { ok: boolean; reason?: string };
  nextIoCheck: { ok: boolean; reason?: string };
}

function createPerPathQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(task);
      const marker = next.catch(() => undefined);
      tails.set(key, marker);
      void marker.finally(() => {
        if (tails.get(key) === marker) tails.delete(key);
      });
      return next;
    },
    async drain(): Promise<void> {
      while (tails.size > 0) {
        await Promise.allSettled(Array.from(tails.values()));
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 1. Upstream KernelSU native `ksu.io()` API (kernelsu@3.3.0)         */
/* ------------------------------------------------------------------ */

interface NativeFile {
  exists(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymlink?(): boolean;
  length(): number;
  mkdirs(): boolean;
  renameTo(path: string): boolean;
  delete(): boolean;
  deleteRecursive?(): boolean;
  list(): string[] | string;
  setReadable?(readable: boolean, ownerOnly: boolean): boolean;
  setWritable?(writable: boolean, ownerOnly: boolean): boolean;
  setExecutable?(executable: boolean, ownerOnly: boolean): boolean;
}

interface NativeInputStream {
  open(path: string): string;
  read(id: string, maxBytes: number): string;
  close(id: string): boolean;
}

interface NativeOutputStream {
  open(path: string, append?: boolean): string;
  write(id: string, base64: string): boolean;
  flush(id: string): boolean;
  close(id: string): boolean;
}

interface NativeIOApi {
  version?(): number;
  File(path: string): NativeFile;
  FileInputStream(): NativeInputStream;
  FileOutputStream(): NativeOutputStream;
}

function validIO(value: unknown): value is NativeIOApi {
  if (!value || typeof value !== "object") return false;
  const api = value as Partial<NativeIOApi>;
  return (
    typeof api.File === "function" &&
    typeof api.FileInputStream === "function" &&
    typeof api.FileOutputStream === "function"
  );
}

function missingIOMembers(value: unknown): string[] {
  if (!value || typeof value !== "object") return ["File", "FileInputStream", "FileOutputStream"];
  const api = value as Record<string, unknown>;
  return (["File", "FileInputStream", "FileOutputStream"] as const).filter(
    (name) => typeof api[name] !== "function"
  );
}

/**
 * Resolve upstream KernelSU's native `ksu.io()` object while preserving `this === ksu`
 * (Android WebView GinJavaBridge throws `TypeError: Illegal invocation` if a
 * `@JavascriptInterface` method is invoked detached).
 */
function resolveNativeIO(): { api: NativeIOApi | null; reason?: string } {
  const bridge = getRawKsuObject();
  if (!bridge) {
    return { api: null, reason: "window.ksu is not defined" };
  }

  let raw: unknown;
  try {
    raw = bridge.io;
  } catch (err) {
    const reason = `reading ksu.io threw: ${errorSummary(err)}`;
    console.error(LOG_PREFIX, reason, err);
    return { api: null, reason };
  }

  if (typeof raw === "function") {
    try {
      // IMPORTANT: keep `bridge` as `this` for Android WebView @JavascriptInterface!
      const api = (raw as () => unknown).call(bridge);
      if (!validIO(api)) {
        const missing = missingIOMembers(api);
        const reason = `ksu.io() missing methods: ${missing.join(", ")}`;
        console.error(LOG_PREFIX, reason, api);
        return { api: null, reason };
      }
      return { api };
    } catch (err) {
      const reason = `ksu.io() threw: ${errorSummary(err)}`;
      console.error(LOG_PREFIX, reason, err);
      return { api: null, reason };
    }
  }

  if (validIO(raw)) {
    return { api: raw };
  }

  return {
    api: null,
    reason: raw === undefined ? "ksu.io is undefined" : `ksu.io has unexpected type (${typeof raw})`,
  };
}

/**
 * One line describing what `window.ksu.io` really is, for the storage report.
 *
 * `ksu.io` is a *factory*: it is a native function, and the object that carries
 * `File` / `FileInputStream` / `FileOutputStream` only exists after calling it
 * (with `ksu` as `this` - Android's GinJavaBridge rejects a detached call).
 * So `ksu.io.File` being `undefined` on the function itself is expected, not a
 * broken bridge; what matters is the shape of the value `ksu.io()` returns.
 */
export function describeNativeIO(): string {
  const bridge = getRawKsuObject();
  let type = "window.ksu is missing";
  if (bridge) {
    try {
      type = `ksu.io is a ${typeof bridge.io}`;
    } catch (err) {
      type = `reading ksu.io threw: ${errorSummary(err)}`;
    }
  }
  const res = resolveNativeIO();
  if (!res.api) return `${type}; no usable io object (${res.reason ?? "unknown reason"})`;
  const members = (["File", "FileInputStream", "FileOutputStream"] as const).filter(
    (name) => typeof (res.api as unknown as Record<string, unknown>)[name] === "function"
  );
  let version = "";
  try {
    const v = res.api.version?.();
    if (typeof v === "number") version = `, version ${v}`;
  } catch {
    /* optional */
  }
  return `${type} (a factory - ksu.io.File is undefined by design); ksu.io() → ${members.join(
    ", "
  )}${version}`;
}

function getNativeIO(): NativeIOApi | null {
  return resolveNativeIO().api;
}

export function hasKernelSuIO(): boolean {
  try {
    return getNativeIO() !== null;
  } catch (err) {
    console.error(LOG_PREFIX, "hasKernelSuIO() threw:", err);
    return false;
  }
}

/**
 * Synchronously read a small UTF-8 file using upstream KernelSU's native `io` API.
 */
export function readTextWithKernelSuIO(
  absPath: string,
  maxBytes: number = 64 * 1024
): string | null {
  try {
    const io = getNativeIO();
    if (!io) return null;
    const file = io.File(absPath);
    if (!file.exists() || !file.isFile()) return null;

    const expected = file.length();
    if (expected === 0) return "";
    if (expected > maxBytes) return null;

    const input = io.FileInputStream();
    const id = input.open(absPath);
    if (!id) return null;

    try {
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (received < maxBytes) {
        const encoded = input.read(id, Math.min(CHUNK_BYTES, maxBytes - received));
        if (!encoded) break;
        const bytes = base64ToBytes(encoded);
        if (bytes.byteLength === 0) break;
        chunks.push(bytes);
        received += bytes.byteLength;
        if (expected > 0 && received >= expected) break;
      }
      const combined = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }
      return textDecoder.decode(combined);
    } finally {
      input.close(id);
    }
  } catch (err) {
    console.error(LOG_PREFIX, `readTextWithKernelSuIO(${absPath}) failed:`, err);
    return null;
  }
}

function isDirectory(file: NativeFile): boolean {
  return file.isDirectory() === true;
}

/**
 * Make sure `path` is a directory. Returns false instead of throwing: some
 * KernelSU forks implement `mkdirs()` differently (or not at all), and a
 * missing `secrets/` used to abort the whole write - which surfaced to the user
 * as "could not save the key securely". The caller now retries through the
 * shell, and only gives up if both routes fail.
 */
function ensureDirectory(io: NativeIOApi, path: string): boolean {
  try {
    const dir = io.File(path);
    if (dir.exists()) return isDirectory(dir);
    if (dir.mkdirs() === true) return true;
    return dir.exists() && isDirectory(dir);
  } catch (err) {
    console.error(LOG_PREFIX, `ensureDirectory(${path}) failed:`, err);
    return false;
  }
}

/**
 * Tighten a secret file to owner-only. Returns whether the native API agreed it
 * worked; it never throws, because losing write permission is not a reason to
 * lose the token. A `false` result just makes the caller try `chmod 600`.
 */
function secureConfig(io: NativeIOApi, path: string): boolean {
  try {
    const file = io.File(path);
    file.setReadable?.(false, false);
    file.setWritable?.(false, false);
    file.setExecutable?.(false, false);
    const readOk = file.setReadable?.(true, true);
    const writeOk = file.setWritable?.(true, true);
    return readOk !== false && writeOk !== false;
  } catch (err) {
    console.error(LOG_PREFIX, `secureConfig(${path}) failed:`, err);
    return false;
  }
}

function safeDelete(io: NativeIOApi, path: string): void {
  const file = io.File(path);
  if (!file.exists()) return;
  if (file.isSymlink?.()) {
    file.delete();
    return;
  }
  if (isDirectory(file)) {
    if (typeof file.deleteRecursive === "function" && file.deleteRecursive()) return;
    for (const name of parseNames(file.list())) {
      if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) continue;
      safeDelete(io, `${path}/${name}`);
    }
  }
  file.delete();
}

/** Rename temp -> target, preserving the old file if replacement fails. */
function replaceFile(io: NativeIOApi, tmp: string, target: string, backup: string): void {
  const temp = io.File(tmp);
  if (temp.renameTo(target)) return;

  const dest = io.File(target);
  if (!dest.exists()) throw new Error(`Could not rename temporary file to ${target}.`);
  if (isDirectory(dest)) throw new Error(`Storage target is a directory: ${target}`);
  if (!dest.renameTo(backup)) throw new Error(`Could not back up ${target} for replacement.`);

  if (temp.renameTo(target)) {
    io.File(backup).delete();
    return;
  }

  if (!io.File(backup).renameTo(target)) {
    throw new Error(`Replacement failed. Previous data is at ${backup}.`);
  }
  throw new Error(`Could not replace ${target}. Previous file restored.`);
}

/**
 * Upstream KernelSU native file store (`ksu.io()` from `kernelsu@3.3.0`).
 * Uses `FileInputStream` / `FileOutputStream` with base64 chunks and temp-file
 * replacement. No shell commands and no MMRL / WebUI-X APIs are used.
 */
export async function createKernelSuIOStore(
  baseDir: string = DEFAULT_KSU_DIR,
  unavailableReason?: string
): Promise<FileStore> {
  const resolved = resolveNativeIO();
  if (!resolved.api) {
    throw new Error(
      resolved.reason
        ? `KernelSU native io unavailable (${resolved.reason}).`
        : "Requires KernelSU WebView with native io support."
    );
  }
  const io = resolved.api;

  const base = validateBase(baseDir);
  io.File(base).exists();

  const queue = createPerPathQueue();
  const full = (relPath: string) => `${base}/${normalizeRelPath(relPath)}`;

  return {
    backend: "kernelsu",
    label: "KernelSU (native I/O)",
    rootPath: `${base}/`,
    persistent: true,
    method: "io",
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      const target = full(relPath);
      const file = io.File(target);
      if (!file.exists()) return null;
      if (!file.isFile()) throw new Error(`Storage target is not a file: ${target}`);

      const expected = file.length();
      if (expected === 0) return "";
      const input = io.FileInputStream();
      const id = input.open(target);
      if (!id) throw new Error(`Could not open ${relPath} for reading.`);

      try {
        const chunks: Uint8Array[] = [];
        let received = 0;
        let slices = 0;
        while (true) {
          // A 12 MB cache is ~400 reads and ~17 MB of base64 to decode. Doing
          // that in one task froze the UI for two seconds; yielding every eight
          // chunks keeps each task around a frame.
          if (++slices % 8 === 0) await yieldToUi();
          const encoded = input.read(id, CHUNK_BYTES);
          if (!encoded) break;
          const bytes = base64ToBytes(encoded);
          if (bytes.byteLength === 0) break;
          chunks.push(bytes);
          received += bytes.byteLength;
          if (expected > 0 && received >= expected) break;
        }
        if (expected > 0 && received !== expected) {
          throw new Error(`Incomplete read for ${relPath} (${received} of ${expected} bytes).`);
        }
        const combined = new Uint8Array(received);
        let offset = 0;
        for (const c of chunks) {
          combined.set(c, offset);
          offset += c.byteLength;
        }
        return textDecoder.decode(combined);
      } finally {
        input.close(id);
      }
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const normalized = normalizeRelPath(relPath);
      const target = full(normalized);
      const dir = target.slice(0, target.lastIndexOf("/"));
      const rawBytes = textEncoder.encode(content);
      const secret =
        normalized === "config.json" || normalized.startsWith("secrets/");

      return queue.run(normalized, async () => {
        const tag = `${Date.now()}_${++tempSeq}`;
        const tmp = `${target}.tmp.${tag}`;
        const backup = `${target}.bak.${tag}`;
        let output: NativeOutputStream | null = null;
        let id = "";
        let closed = false;

        try {
          let dirOk = ensureDirectory(io, dir);
          if (!dirOk && hasKernelSuShell()) {
            await runKsuExec(`mkdir -p ${shQuote(dir)}`, 5_000).catch(() => undefined);
            dirOk = ensureDirectory(io, dir);
          }
          if (!dirOk) throw new Error(`Could not create storage directory: ${dir}`);
          output = io.FileOutputStream();
          id = output.open(tmp, false);
          if (!id) throw new Error(`Could not open ${relPath} for writing.`);

          const secured = secret ? secureConfig(io, tmp) : true;
          let slices = 0;
          for (let offset = 0; offset < rawBytes.byteLength; offset += CHUNK_BYTES) {
            if (++slices % 8 === 0) await yieldToUi();
            const piece = rawBytes.subarray(offset, offset + CHUNK_BYTES);
            if (output.write(id, bytesToBase64(piece)) === false) {
              throw new Error(`Native write failed for ${relPath}.`);
            }
          }
          if (output.flush(id) === false) throw new Error(`Native flush failed for ${relPath}.`);
          if (output.close(id) === false) throw new Error(`Native close failed for ${relPath}.`);
          closed = true;

          if (secret && !secured && hasKernelSuShell()) {
            // The fork's permission helpers did not confirm; ask the shell.
            await runKsuExec(`chmod 600 ${shQuote(tmp)}`, 5_000).catch(() => undefined);
          }

          const actual = io.File(tmp).length();
          if (actual >= 0 && actual !== rawBytes.byteLength) {
            throw new Error(
              `Incomplete write for ${relPath} (${actual} of ${rawBytes.byteLength} bytes).`
            );
          }
          replaceFile(io, tmp, target, backup);
          return { ok: true, bytes: rawBytes.byteLength };
        } catch (err) {
          console.error(LOG_PREFIX, `ksu.io writeText(${normalized}) failed:`, err);
          return {
            ok: false,
            bytes: rawBytes.byteLength,
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          if (output && id && !closed) {
            try {
              output.close(id);
            } catch {
              /* ignore */
            }
          }
          try {
            safeDelete(io, tmp);
          } catch {
            /* ignore */
          }
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const key = normalizeRelPath(relPath);
      return queue.run(key, async () => safeDelete(io, full(key)));
    },

    /**
     * A real `stat` on the device, not a guess.
     *
     * Without this the store had no `exists()`, and every caller that needed a
     * yes/no answer fell back to `readText()` - which reads the whole file to
     * find out whether it is there. On a 12 MB release cache that is an absurd
     * way to ask "does this exist?". `ksu.io()`'s `File().exists()` is a
     * filesystem stat, so answer with it and keep the cost at one call.
     */
    async exists(relPath: string): Promise<boolean> {
      const target = full(relPath);
      try {
        return io.File(target).exists();
      } catch (err) {
        // A path that cannot even be probed is not a file we can vouch for.
        console.error(LOG_PREFIX, `exists(${target}) failed:`, err);
        return false;
      }
    },

    async list(): Promise<StoredFileEntry[]> {
      // One `find ... -exec stat` beats four synchronous bridge calls per entry.
      const fast = await listViaShell(base).catch(() => null);
      if (fast) return fast;

      const entries: StoredFileEntry[] = [];
      const root = io.File(base);
      if (!root.exists() || !isDirectory(root)) return entries;

      const walk = (dirPath: string, prefix: string) => {
        const dir = io.File(dirPath);
        if (!dir.exists() || !isDirectory(dir) || dir.isSymlink?.()) return;
        for (const name of parseNames(dir.list())) {
          if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) continue;
          if (name.includes(".tmp.") || name.includes(".bak.")) continue;
          const rel = prefix ? `${prefix}/${name}` : name;
          const childPath = `${dirPath}/${name}`;
          const child = io.File(childPath);
          if (child.isSymlink?.()) continue;
          if (isDirectory(child)) {
            walk(childPath, rel);
          } else if (child.isFile()) {
            const size = child.length();
            entries.push({ path: rel, bytes: Number.isFinite(size) && size >= 0 ? size : 0 });
          }
        }
      };

      walk(base, "");
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      for (const known of ["config.json", "history.json", "cache", "downloads"]) {
        safeDelete(io, `${base}/${known}`);
      }
      const root = io.File(base);
      if (root.exists() && isDirectory(root)) {
        for (const name of parseNames(root.list())) {
          if (name.includes(".tmp.") || name.includes(".bak.")) {
            safeDelete(io, `${base}/${name}`);
          }
        }
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 2. KernelSU-Next native file API (`WebViewInterface.kt`)            */
/*    Methods on `window.ksu`: listFile, readFile, writeFile,          */
/*    removeFile, moveFile, copyFile, fileOutputStream()               */
/* ------------------------------------------------------------------ */

interface KsuNextBridge {
  listFile(path: string): unknown;
  readFile(path: string): unknown;
  writeFile(path: string, content: string): unknown;
  removeFile(path: string): unknown;
  moveFile?: (src: string, dest: string) => unknown;
  fileOutputStream?: (() => NativeOutputStream) | NativeOutputStream;
}

const REQUIRED_KSU_NEXT_METHODS = ["listFile", "readFile", "writeFile", "removeFile"] as const;

function resolveKsuNextBridge(): { bridge: KsuNextBridge | null; reason?: string } {
  const ksu = getRawKsuObject();
  if (!ksu) return { bridge: null, reason: "window.ksu is not defined" };

  const missing: string[] = [];
  for (const name of REQUIRED_KSU_NEXT_METHODS) {
    if (typeof ksu[name] !== "function") missing.push(name);
  }
  if (missing.length > 0) {
    return {
      bridge: null,
      reason: `missing KSU-Next methods: ${missing.join(", ")}`,
    };
  }
  return { bridge: ksu as unknown as KsuNextBridge };
}

function getKsuNextBridge(): KsuNextBridge | null {
  return resolveKsuNextBridge().bridge;
}

/**
 * Remove a path through the KernelSU-Next bridge, emptying directories first.
 *
 * `removeFile()` is a single call with no notion of a tree, and a non-empty
 * directory is exactly what it fails on - quietly, since the caller catches and
 * logs. `listFile()` is the only way this bridge reports children, so walk the
 * tree and remove children before their parent.
 *
 * Failures are logged, not thrown: "the path is already gone" is a normal
 * outcome of a delete, and `deleteRelPath()` asks the shell afterwards anyway.
 */
function removeKsuNextTree(
  bridge: KsuNextBridge,
  absPath: string,
  relPath: string,
  knownSizes: Map<string, number>,
  depth = 0
): void {
  knownSizes.delete(relPath);
  if (depth > 32) {
    console.error(LOG_PREFIX, `removeKsuNextTree(${absPath}) is too deep; stopping`);
    return;
  }
  let children: string[] = [];
  try {
    children = parseNames(bridge.listFile(absPath)).filter(
      (name) => name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
    );
  } catch {
    // Not a directory, or the bridge will not list it: try the plain removal.
    children = [];
  }
  for (const name of children) {
    removeKsuNextTree(bridge, `${absPath}/${name}`, `${relPath}/${name}`, knownSizes, depth + 1);
  }
  try {
    bridge.removeFile(absPath);
  } catch (err) {
    console.error(LOG_PREFIX, `KSU-Next removeFile(${absPath}) failed:`, err);
  }
}

function validOutputStream(value: unknown): value is NativeOutputStream {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<NativeOutputStream>;
  return (
    typeof s.open === "function" &&
    typeof s.write === "function" &&
    typeof s.flush === "function" &&
    typeof s.close === "function"
  );
}

function getKsuNextOutputStream(bridge: KsuNextBridge): NativeOutputStream | null {
  const raw = bridge.fileOutputStream;
  if (typeof raw === "function") {
    try {
      const api = raw.call(bridge);
      if (!validOutputStream(api)) {
        console.warn(LOG_PREFIX, "ksu.fileOutputStream() returned unexpected object:", api);
        return null;
      }
      return api;
    } catch (err) {
      console.error(LOG_PREFIX, "ksu.fileOutputStream() threw:", err);
      return null;
    }
  }
  return validOutputStream(raw) ? raw : null;
}

export function hasKernelSuNextIO(): boolean {
  try {
    return getKsuNextBridge() !== null;
  } catch (err) {
    console.error(LOG_PREFIX, "hasKernelSuNextIO() threw:", err);
    return false;
  }
}

/**
 * Collect safe diagnostics for `window.ksu` (never throws) for DevTools / Eruda logs.
 */
export function diagnoseKernelSuBridge(): KernelSuDiagnostics {
  const ksu = getRawKsuObject();
  const memberTypes: Record<string, string> = {};
  let enumeratedKeys: string[] = [];

  if (ksu) {
    try {
      enumeratedKeys = Object.getOwnPropertyNames(ksu);
    } catch {
      enumeratedKeys = [];
    }
    for (const name of KNOWN_KSU_MEMBERS) {
      try {
        memberTypes[name] = typeof ksu[name];
      } catch {
        memberTypes[name] = "error";
      }
    }
  }

  const ioRes = resolveNativeIO();
  const nextRes = resolveKsuNextBridge();
  let ioVersion: number | undefined;
  if (ioRes.api && typeof ioRes.api.version === "function") {
    try {
      const v = ioRes.api.version();
      if (typeof v === "number") ioVersion = v;
    } catch {
      // optional
    }
  }

  return {
    hasKsu: ksu !== null,
    ioVersion,
    memberTypes,
    enumeratedKeys,
    ioCheck: { ok: ioRes.api !== null, reason: ioRes.reason },
    nextIoCheck: { ok: nextRes.bridge !== null, reason: nextRes.reason },
  };
}

/**
 * Synchronously read a small UTF-8 file using KernelSU-Next's `ksu.listFile` +
 * `ksu.readFile` methods. Returns `null` if the file or API is absent.
 */
export function readTextWithKernelSuNextIO(absPath: string): string | null {
  try {
    const bridge = getKsuNextBridge();
    if (!bridge) return null;
    const slash = absPath.lastIndexOf("/");
    if (slash <= 0 || slash === absPath.length - 1) return null;
    const parent = absPath.slice(0, slash);
    const name = absPath.slice(slash + 1);
    const siblings = parseNames(bridge.listFile(parent));
    if (!siblings.includes(name)) return null;
    const content = bridge.readFile(absPath);
    return typeof content === "string" ? content : null;
  } catch (err) {
    console.error(LOG_PREFIX, `readTextWithKernelSuNextIO(${absPath}) failed:`, err);
    return null;
  }
}

/**
 * Read a small UTF-8 file via whichever native KernelSU file API is present
 * (`ksu.io()` first, then KernelSU-Next `ksu.readFile()`).
 */
export function readTextWithNativeKsu(absPath: string): string | null {
  if (hasKernelSuIO()) {
    const text = readTextWithKernelSuIO(absPath);
    if (text !== null) return text;
  }
  if (hasKernelSuNextIO()) {
    return readTextWithKernelSuNextIO(absPath);
  }
  return null;
}

/**
 * KernelSU-Next native file store (`WebViewInterface.kt` direct file methods +
 * `fileOutputStream()`). Prefers `fileOutputStream()` for writes when present
 * (works reliably on both pre-PR#1439 and v3.4.2+ builds) and falls back to
 * `writeFile()` when `fileOutputStream()` is absent or fails.
 */
export async function createKernelSuNextIOStore(
  baseDir: string = DEFAULT_KSU_DIR,
  unavailableReason?: string
): Promise<FileStore> {
  const resolved = resolveKsuNextBridge();
  if (!resolved.bridge) {
    throw new Error(
      resolved.reason
        ? `KernelSU-Next native file API unavailable (${resolved.reason}).`
        : "Requires KernelSU-Next WebView file API (listFile/readFile/writeFile/removeFile)."
    );
  }
  const bridge = resolved.bridge;

  const base = validateBase(baseDir);
  bridge.listFile(base);

  const queue = createPerPathQueue();
  const knownSizes = new Map<string, number>();
  const ensuredDirs = new Set<string>();
  const full = (relPath: string) => `${base}/${normalizeRelPath(relPath)}`;

  async function ensureParentDir(dir: string): Promise<void> {
    if (ensuredDirs.has(dir)) return;
    if (parseNames(bridge.listFile(dir)).length > 0) {
      ensuredDirs.add(dir);
      return;
    }
    if (hasKernelSuShell()) {
      const res = await runKsuExec(`mkdir -p ${shQuote(dir)}`, 5_000).catch((err) => {
        console.error(LOG_PREFIX, `mkdir -p ${dir} failed:`, err);
        return null;
      });
      if (res && res.errno === 0) {
        ensuredDirs.add(dir);
      }
    }
  }

  function writeWithOutputStream(
    fos: NativeOutputStream,
    destPath: string,
    rawBytes: Uint8Array
  ): boolean {
    let id = "";
    let closed = false;
    try {
      id = fos.open(destPath, false);
      if (!id) return false;
      for (let offset = 0; offset < rawBytes.byteLength; offset += CHUNK_BYTES) {
        const piece = rawBytes.subarray(offset, offset + CHUNK_BYTES);
        if (fos.write(id, bytesToBase64(piece)) === false) return false;
      }
      if (fos.flush(id) === false) return false;
      if (fos.close(id) === false) return false;
      closed = true;
      return true;
    } catch (err) {
      console.error(LOG_PREFIX, `KSU-Next fileOutputStream(${destPath}) failed:`, err);
      return false;
    } finally {
      if (id && !closed) {
        try {
          fos.close(id);
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    backend: "kernelsu",
    label: "KernelSU-Next (native I/O)",
    rootPath: `${base}/`,
    persistent: true,
    method: "next-io",
    unavailableReason,

    async readText(relPath: string): Promise<string | null> {
      const normalized = normalizeRelPath(relPath);
      const target = `${base}/${normalized}`;
      const slash = target.lastIndexOf("/");
      const parent = target.slice(0, slash);
      const name = target.slice(slash + 1);

      const siblings = parseNames(bridge.listFile(parent));
      if (!siblings.includes(name)) return null;

      const content = bridge.readFile(target);
      if (typeof content !== "string") return null;
      knownSizes.set(normalized, textEncoder.encode(content).byteLength);
      return content;
    },

    writeText(relPath: string, content: string): Promise<WriteResult> {
      const normalized = normalizeRelPath(relPath);
      const target = `${base}/${normalized}`;
      const slash = target.lastIndexOf("/");
      const dir = target.slice(0, slash);
      const targetName = target.slice(slash + 1);
      const rawBytes = textEncoder.encode(content);
      const secret =
        normalized === "config.json" || normalized.startsWith("secrets/");
      const canMove = typeof bridge.moveFile === "function";

      return queue.run(normalized, async () => {
        const tag = `${Date.now()}_${++tempSeq}`;
        const tmpName = `${targetName}.tmp.${tag}`;
        const tmp = `${dir}/${tmpName}`;
        const writeTarget = canMove ? tmp : target;
        const writeName = canMove ? tmpName : targetName;

        try {
          await ensureParentDir(dir);

          let wrote = false;
          const fos = getKsuNextOutputStream(bridge);
          if (fos) {
            wrote = writeWithOutputStream(fos, writeTarget, rawBytes);
            if (!wrote && canMove) {
              try {
                bridge.removeFile(tmp);
              } catch {
                /* ignore */
              }
            }
          }

          if (!wrote) {
            const ret = bridge.writeFile(writeTarget, content);
            if (ret === true) {
              wrote = true;
            } else {
              // Older KernelSU-Next (pre-PR#1439) returned false on success because `cat` prints no stdout.
              const present = parseNames(bridge.listFile(dir)).includes(writeName);
              if (present) {
                wrote = true;
              }
            }
          }

          if (!wrote) {
            console.error(LOG_PREFIX, `KSU-Next writeText(${normalized}) returned false.`);
            return {
              ok: false,
              bytes: rawBytes.byteLength,
              error: "native write returned false",
            };
          }

          if (secret && hasKernelSuShell()) {
            await runKsuExec(`chmod 600 ${shQuote(writeTarget)}`, 5_000).catch(() => undefined);
          }

          if (canMove) {
            const movedRet = bridge.moveFile!(tmp, target);
            let moved = movedRet === true;
            if (!moved) {
              // Same pre-PR#1439 quirk: verify rename succeeded on disk before treating false as failure.
              const after = parseNames(bridge.listFile(dir));
              if (!after.includes(tmpName) && after.includes(targetName)) {
                moved = true;
              }
            }
            if (!moved) {
              console.error(LOG_PREFIX, `KSU-Next moveFile(${tmpName} -> ${targetName}) failed.`);
              try {
                bridge.removeFile(tmp);
              } catch {
                /* ignore */
              }
              return { ok: false, bytes: rawBytes.byteLength, error: "rename failed" };
            }
          }

          ensuredDirs.add(dir);
          knownSizes.set(normalized, rawBytes.byteLength);
          return { ok: true, bytes: rawBytes.byteLength };
        } catch (err) {
          console.error(LOG_PREFIX, `KSU-Next writeText(${normalized}) threw:`, err);
          if (canMove) {
            try {
              bridge.removeFile(tmp);
            } catch {
              /* ignore */
            }
          }
          return {
            ok: false,
            bytes: rawBytes.byteLength,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    },

    remove(relPath: string): Promise<void> {
      const normalized = normalizeRelPath(relPath);
      return queue.run(normalized, async () => {
        // Recursive: a History entry is a folder, and `removeFile()` on a
        // non-empty folder is the call that fails and says nothing.
        removeKsuNextTree(bridge, full(normalized), normalized, knownSizes);
      });
    },

    async list(): Promise<StoredFileEntry[]> {
      const fast = await listViaShell(base).catch(() => null);
      if (fast) return fast;

      const topNames = parseNames(bridge.listFile(base));
      if (topNames.length === 0) return [];

      const candidates: Array<{ rel: string; abs: string }> = [];
      const walk = (dirPath: string, prefix: string, names: string[]) => {
        for (const name of names) {
          if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) continue;
          if (name.includes(".tmp.") || name.includes(".bak.")) continue;
          const rel = prefix ? `${prefix}/${name}` : name;
          const childPath = `${dirPath}/${name}`;
          const nested = parseNames(bridge.listFile(childPath));
          if (nested.length > 0 || (prefix === "" && name === "cache")) {
            walk(childPath, rel, nested);
          } else {
            candidates.push({ rel, abs: childPath });
          }
        }
      };

      walk(base, "", topNames);
      if (candidates.length === 0) return [];

      const needSize = candidates.filter((c) => !knownSizes.has(c.rel));
      const confirmedFiles = new Set<string>(
        candidates.filter((c) => knownSizes.has(c.rel)).map((c) => c.rel)
      );

      let shellSizedOk = false;
      if (needSize.length > 0 && hasKernelSuShell()) {
        const quotedPaths = needSize.map((c) => shQuote(c.abs)).join(" ");
        const res = await runKsuExec(
          `for f in ${quotedPaths}; do [ -f "$f" ] && printf '%s\\t%s\\n' "$(wc -c < "$f" | tr -d ' \\t\\r\\n')" "$f"; done`,
          5_000
        ).catch((err) => {
          console.error(LOG_PREFIX, "KSU-Next list() size probe failed:", err);
          return null;
        });

        if (res && res.errno === 0) {
          shellSizedOk = true;
          const prefix = `${base}/`;
          for (const line of res.stdout.split(/\r?\n/)) {
            const tab = line.indexOf("\t");
            if (tab <= 0) continue;
            const size = Number(line.slice(0, tab).trim());
            const absPath = line.slice(tab + 1);
            if (!absPath.startsWith(prefix)) continue;
            const rel = absPath.slice(prefix.length);
            knownSizes.set(rel, Number.isFinite(size) && size >= 0 ? size : 0);
            confirmedFiles.add(rel);
          }
        }
      }

      const entries: StoredFileEntry[] = [];
      for (const c of candidates) {
        if (confirmedFiles.has(c.rel)) {
          entries.push({ path: c.rel, bytes: knownSizes.get(c.rel) ?? 0 });
        } else if (!shellSizedOk) {
          const raw = bridge.readFile(c.abs);
          const bytes = typeof raw === "string" ? textEncoder.encode(raw).byteLength : 0;
          knownSizes.set(c.rel, bytes);
          entries.push({ path: c.rel, bytes });
        }
      }

      entries.sort((a, b) => a.path.localeCompare(b.path));
      return entries;
    },

    async clearAll(): Promise<void> {
      await queue.drain();
      knownSizes.clear();
      ensuredDirs.clear();
      for (const known of ["config.json", "history.json", "cache"]) {
        try {
          bridge.removeFile(`${base}/${known}`);
        } catch {
          /* ignore */
        }
      }
      for (const name of parseNames(bridge.listFile(base))) {
        if (name.includes(".tmp.") || name.includes(".bak.")) {
          try {
            bridge.removeFile(`${base}/${name}`);
          } catch {
            /* ignore */
          }
        }
      }
    },

    async exists(relPath: string): Promise<boolean> {
      const target = `${base}/${normalizeRelPath(relPath)}`;
      const slash = target.lastIndexOf("/");
      if (slash <= 0) return false;
      const parent = target.slice(0, slash);
      const name = target.slice(slash + 1);
      return parseNames(bridge.listFile(parent)).includes(name);
    },
  };
}
