/**
 * Install logs that outlive the app.
 *
 * Installing the root manager from inside its own WebUI kills the process that
 * runs this page - the installer finishes on the device, but the JavaScript
 * that was supposed to turn its output into a history record is gone. The log
 * file survived; nothing pointed at it.
 *
 * So every package install writes a small manifest next to its log *before* the
 * installer starts, and on the next launch anything under `flash/logs/` with a
 * manifest and no history record is adopted: the log, its exit code, the
 * package it belongs to. Nothing is invented - the exit code comes from the log
 * the device wrote, and a run that never reached one is marked as interrupted.
 */
import type { FileStore } from "./fileStore";
import type { InstallRecord, PackageKind } from "../types";
import { formatDateTime, getPackageKindLabel } from "./mockData";
import { APP_INFO } from "./appInfo";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";

const MANIFEST = "install.meta.json";
const LOG = "install.log";

export interface InstallManifest {
  fileName: string;
  packageKind: PackageKind;
  assetId: string;
  sizeBytes: number;
  sizeLabel: string;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  workflowName?: string;
  branch?: string;
  commitSha: string;
  repoId: string;
  repoSlug: string;
  parentId: string;
  startedAtIso: string;
}

export function manifestRelPath(runRel: string): string {
  return `${runRel.replace(/\/+$/, "")}/${MANIFEST}`;
}

/** The verdict the installer wrote to `install.log.status`, when it got there. */
export function statusFromFile(text: string): { rc: number | null; lines: number | null } {
  const rc = /^rc=(\d+)$/m.exec(text);
  const lines = /^lines=(\d+)$/m.exec(text);
  return {
    rc: rc ? Number(rc[1]) : null,
    lines: lines ? Number(lines[1]) : null,
  };
}

/** Exit code the installer recorded, or null when it never got that far. */
export function exitCodeFromLog(logText: string): number | null {
  const marker = /__AK3SYNC_RC__(\d+)/.exec(logText);
  if (marker) return Number(marker[1]);
  const stated = /\[ak3sync\] exit code: (\d+)/.exec(logText);
  return stated ? Number(stated[1]) : null;
}

/** Run folders that carry a manifest, newest first. */
async function manifestFolders(
  store: FileStore
): Promise<Array<{ runRel: string; meta: InstallManifest }>> {
  let entries: { path: string }[] = [];
  try {
    entries = await store.list();
  } catch {
    return [];
  }

  const folders = new Set<string>();
  for (const entry of entries) {
    const rel = String(entry.path ?? "").replace(/^\/+/, "");
    if (!rel.startsWith("flash/logs/")) continue;
    const parts = rel.split("/");
    if (parts.length !== 4) continue;
    if (parts[3] !== MANIFEST) continue;
    folders.add(`${parts[0]}/${parts[1]}/${parts[2]}`);
  }

  const out: Array<{ runRel: string; meta: InstallManifest }> = [];
  for (const runRel of folders) {
    const raw = await store.readText(manifestRelPath(runRel)).catch(() => null);
    if (!raw) continue;
    try {
      const meta = JSON.parse(raw) as InstallManifest;
      if (!meta?.fileName) continue;
      out.push({ runRel, meta });
    } catch {
      // A half-written manifest is not worth recovering from.
    }
  }
  return out.sort((a, b) => b.runRel.localeCompare(a.runRel));
}

/**
 * The log to show for a history entry.
 *
 * The record carries whatever the page managed to capture, but the device wrote
 * the real thing to `install.log` and that file outlives the page. When the two
 * disagree the file wins - it is the only one that saw every line, including
 * the ones printed after the app had already been replaced.
 */
/**
 * Reads a run file straight off the device.
 *
 * The KernelSU bridge is what the live page itself uses to tail the log, so it
 * works on paths the storage backends disagree about: the native I/O handle can
 * refuse a file the shell created, and the browser backend cannot see /data at
 * all. This is the last and most reliable reader.
 */
async function readViaShell(relPath: string): Promise<string | null> {
  if (!hasKernelSuShell()) return null;
  const abs = `/data/adb/${APP_INFO.moduleId}/${relPath.replace(/^\/+/, "")}`;
  const res = await runKsuExec(`cat ${shQuote(abs)} 2>/dev/null || true`, 15_000).catch(
    () => null
  );
  const out = res?.stdout ?? "";
  return out.trim().length > 0 ? out : null;
}

/**
 * The contents of a run file, from whichever reader can actually see it.
 *
 * Order matters: the shell first when it is available, because the file was
 * written by the shell, then each storage backend.
 */
export async function readRunFile(
  stores: Array<FileStore | null | undefined> | FileStore | null,
  relPath: string
): Promise<string | null> {
  const candidates = (Array.isArray(stores) ? stores : [stores]).filter(
    (store): store is FileStore => Boolean(store)
  );
  for (const store of candidates) {
    const text = await store.readText(relPath).catch(() => null);
    if (text && text.length > 0) return text;
  }
  return await readViaShell(relPath);
}

export function stripSentinel(text: string): string {
  return (text ?? "").replace(/__AK3SYNC_RC__\d+/g, "").trim();
}

/**
 * The log to show for a history entry.
 *
 * The record carries whatever the page managed to capture, but the device wrote
 * the real thing to `install.log` and that file outlives the page. Several
 * stores are tried, because the file is on `/data/adb` while the active backend
 * may be the browser - reading through the wrong one silently returns nothing,
 * and an empty answer must never win over a real log.
 */
export async function resolveHistoryLog(
  stores: Array<FileStore | null | undefined> | FileStore | null,
  record: { runRel?: string; log?: string }
): Promise<string> {
  const fromRecord = stripSentinel(record.log ?? "");
  if (!record.runRel) return fromRecord;

  const candidates = (Array.isArray(stores) ? stores : [stores]).filter(
    (store): store is FileStore => Boolean(store)
  );

  let best = fromRecord;
  let bestLines = fromRecord.split("\n").length;
  const consider = (raw: string | null) => {
    const text = stripSentinel(raw ?? "");
    if (!text) return;
    const lines = text.split("\n").length;
    // A phone that produced two thousand lines beats a page that produced two.
    if (lines > bestLines) {
      best = text;
      bestLines = lines;
    }
  };

  for (const store of candidates) {
    consider(await store.readText(`${record.runRel}/${LOG}`).catch(() => null));
  }
  if (bestLines <= 1) consider(await readViaShell(`${record.runRel}/${LOG}`));
  return best;
}

export interface RecoveryResult {
  records: InstallRecord[];
  adopted: number;
}

/**
 * Turns manifests without a history record into records.
 *
 * `known` is every record the app already has; anything whose `runRel` is in
 * there is left alone, so this can run on every launch.
 */
export async function recoverInterruptedInstalls(
  store: FileStore,
  known: InstallRecord[]
): Promise<RecoveryResult> {
  const claimed = new Set(known.map((record) => record.runRel).filter(Boolean) as string[]);
  const folders = await manifestFolders(store);
  const records: InstallRecord[] = [];

  for (const { runRel, meta } of folders) {
    if (claimed.has(runRel)) continue;

    const logText = (await readRunFile(store, `${runRel}/${LOG}`)) ?? "";
    const statusText = (await readRunFile(store, `${runRel}/${LOG}.status`)) ?? "";
    const fromFile = statusFromFile(statusText);

    // The sentinel is a marker for the live page, not something to show.
    const shown = logText.replace(/__AK3SYNC_RC__\d+/g, "").trim();
    const wroteOutput = /\[ak3sync\]/.test(shown) || (fromFile.lines ?? 0) > 1;
    const rc = fromFile.rc ?? exitCodeFromLog(logText);
    const interrupted = rc === null;
    const startedAt = new Date(meta.startedAtIso || Date.now());

    let log = shown;
    let status: InstallRecord["status"];
    if (interrupted) {
      status = "unknown";
      log = `${shown}\n[ak3sync] the app was closed before the installer finished - outcome unknown`.trim();
    } else if (!wroteOutput) {
      // The installer returned a code but its output never reached the file -
      // exactly what happens when it is installing the root manager that is
      // running this page. Do not turn that into a clean "Success" row.
      status = "unknown";
      log = [
        "[ak3sync] the installer finished but left no output behind.",
        "",
        "This is what installing the root manager from its own WebUI looks like:",
        "the installer runs on the device and replaces the app that is showing",
        "this page, so the process reading the log was gone before it could save",
        "it. The package itself was installed by the device, not by this page.",
      ].join("\n");
    } else {
      status = rc === 0 ? "success" : "failure";
    }

    records.push({
      id: `rec-${runRel.replace(/[^A-Za-z0-9]+/g, "-")}`,
      assetId: meta.assetId || runRel,
      fileName: meta.fileName,
      sizeBytes: meta.sizeBytes ?? 0,
      sizeLabel: meta.sizeLabel ?? "",
      packageKind: meta.packageKind ?? "apk",
      sourceKind: meta.sourceKind ?? "release",
      sourceLabel: meta.sourceLabel ?? getPackageKindLabel(meta.packageKind ?? "apk"),
      workflowName: meta.workflowName,
      branch: meta.branch,
      commitSha: meta.commitSha ?? "",
      repoId: meta.repoId ?? "",
      repoSlug: meta.repoSlug ?? "",
      parentId: meta.parentId ?? "",
      status,
      installedAt: formatDateTime(startedAt),
      installedAtIso: startedAt.toISOString(),
      installedOrder: startedAt.getTime(),
      duration: "-",
      log,
      runRel,
    });
  }

  return { records, adopted: records.length };
}
