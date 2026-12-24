import type { FileStore } from "./fileStore";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";

/**
 * Exporting an install log to shared storage.
 *
 * The log is already durable - the flash runner keeps it under the store
 * (`/data/adb/ak3-sync/flash/...`), which is root-only. A browser download
 * (`<a download>` + Blob) is a no-op inside the KernelSU WebView, so the only
 * genuinely useful thing here is copying the file somewhere a normal app can
 * read.
 *
 * The copy is done by the root shell: `cp <store>/<log> /sdcard/Downloads/...`.
 * The log is never pasted into a heredoc - that is what failed with a bare
 * `rc=1`, because shared storage is a FUSE mount that can refuse a root shell
 * and a heredoc leaves no diagnostic. Text that only exists in memory (a
 * history entry) is written to the store first, then copied the same way.
 */
export const EXPORT_DIR = "/sdcard/Download/AK3-Sync";

/** Tried in order; the first one that can be created and written wins. */
export const EXPORT_CANDIDATES = [
  "/sdcard/Download/AK3-Sync",
  "/storage/emulated/0/Download/AK3-Sync",
  "/sdcard/Downloads/AK3-Sync",
  "/data/local/tmp/AK3-Sync",
];

/** Where the log body is staged before copying out. */
export const EXPORT_STAGE_REL = "exports";

/** Every flash run gets its own folder here, holding the log + its archive. */
export const RUN_ARTIFACT_ROOT_REL = "flash/logs";

export interface ExportResult {
  ok: boolean;
  /** Absolute directory the files were written to. */
  dir: string;
  /** Basenames actually created. */
  files: string[];
  error?: string;
}

/** Strips the `@@F@@` / `@@OK@@` / `@@ERR@@` protocol tokens from anything user-facing. */
function stripMarkers(text: string): string {
  return text
    .replace(/@@[A-Z]+@@\S*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Newest `flash/logs/<stamp>/` folder that still has an `install.log`.
 * Resolved through the store rather than the shell so the export can copy the
 * log that is already on disk instead of writing its own copy.
 */
export async function latestRunArtifacts(
  store: FileStore
): Promise<{ logRel: string; runRel: string } | undefined> {
  let entries: Array<{ path: string }> = [];
  try {
    entries = await store.list();
  } catch {
    return undefined;
  }
  const runs = entries
    .map((e) => /^flash\/logs\/([^/]+)\/install\.log$/.exec(e.path))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => m[1])
    .sort();
  const newest = runs[runs.length - 1];
  return newest
    ? { logRel: `flash/logs/${newest}/install.log`, runRel: `flash/logs/${newest}` }
    : undefined;
}

function absPath(store: FileStore, relPath: string): string {
  const root = store.rootPath.replace(/\/+$/, "");
  return `${root}/${relPath.replace(/^\/+/, "")}`;
}

/**
 * Writes `text` as `fileName` into the first writable export directory, and
 * copies any `*.tgz` from the given store directories alongside it.
 */
export async function exportInstallArtifacts(opts: {
  /** Log body to write. */
  text: string;
  /** Name for the written log file, e.g. `ak3-install-foo-20261217.log`. */
  fileName: string;
  /** Store-relative files to copy next to the log (missing ones are skipped). */
  extraRelPaths?: string[];
  /**
   * Store-relative directory holding the run's `*.tgz` archives, or
   * `"latest-run"` to use the newest folder under `flash/logs/`.
   */
  archiveDirRel?: string | "latest-run";
  /**
   * Store-relative path of the log already on disk (the flash runner writes
   * `flash/logs/<stamp>.log`). When present the export is a plain root `cp`;
   * otherwise `text` is staged into the store first and then copied.
   */
  sourceRelPath?: string;
  store: FileStore;
  /** Overrides EXPORT_CANDIDATES; the first entry is normally used. */
  destDirs?: string[];
  /** Skip the /sdcard candidates and only use `destDirs`. */
  stageOnly?: boolean;
  /**
   * Per-run folder created inside the export directory, so runs never
   * overwrite each other: `<base>/AK3-Sync/<subdir>/`.
   */
  subdir?: string;
  /**
   * Derive the folder name from the run's own artifact folder
   * (`2026-12-22T12-26-59-985Z` → `20261222_122659`), so the export folder
   * always matches the run it came from.
   */
  subdirFromRun?: boolean;
}): Promise<ExportResult> {
  const safeSubdir = opts.subdir?.replace(/[^A-Za-z0-9._-]+/g, "_");
  // Each run gets its own folder: two flashes on the same day would otherwise
  // land on top of each other.
  const candidates = (opts.destDirs ?? EXPORT_CANDIDATES).map((base) =>
    safeSubdir && !opts.subdirFromRun ? `${base.replace(/\/+$/, "")}/${safeSubdir}` : base
  );
  const q = shQuote;

  if (!hasKernelSuShell()) {
    return {
      ok: false,
      dir: candidates[0] ?? EXPORT_DIR,
      files: [],
      error: "No root shell - cannot write to shared storage.",
    };
  }

  const safeName = opts.fileName.replace(/[^A-Za-z0-9._-]+/g, "_");

  // Prefer the log the runner already wrote - then the export is only a `cp`.
  let srcRel = opts.sourceRelPath;
  if (!srcRel && opts.archiveDirRel) {
    const run = await latestRunArtifacts(opts.store);
    if (run) srcRel = run.logRel;
  }
  if (srcRel && (await opts.store.readText(srcRel)) === null) srcRel = undefined;
  let staged = false;
  if (!srcRel) {
    staged = true;
    srcRel = `${EXPORT_STAGE_REL}/${safeName}`;
    const writeRes = await opts.store.writeText(srcRel, opts.text);
    if (!writeRes.ok) {
      return {
        ok: false,
        dir: candidates[0] ?? EXPORT_DIR,
        files: [],
        error: "Could not stage the log.",
      };
    }
  }
  const stageAbs = absPath(opts.store, srcRel);
  const extras = (opts.extraRelPaths ?? []).map((rel) => absPath(opts.store, rel));

  const script = [
    `SRC=${q(stageAbs)}`,
    `[ -f "$SRC" ] || { echo "@@ERR@@log missing: $SRC"; exit 4; }`,
    ...(opts.archiveDirRel
      ? [
          opts.archiveDirRel === "latest-run"
            ? `ADIR=$(for d in "${absPath(opts.store, RUN_ARTIFACT_ROOT_REL)}"/*/; do [ -d "$d" ] && ADIR="$d"; done; echo "$ADIR")`
            : `ADIR=${q(absPath(opts.store, opts.archiveDirRel))}`,
        ]
      : []),
    // 2026-12-22T12-26-59-985Z → 20261222_122659
    `if [ ! -n "$ADIR" ]; then SUB=${q(safeSubdir ?? "")}; else SUB=$(basename "$ADIR" | cut -c1-19 | tr -cd 0-9); SUB=$(echo "$SUB" | cut -c1-8)_$(echo "$SUB" | cut -c9-14); fi`,
    `D=""`,
    // Unquoted here on purpose: each entry is wrapped in double quotes below,
    // so quoting it again would create a directory named `'/sdcard/...'`.
    ...candidates.map((dir) => {
      const literal = opts.subdirFromRun ? `${dir}/$SUB` : dir;
      return `[ -n "$D" ] || { mkdir -p "${literal}" 2>/dev/null && [ -d "${literal}" ] && D="${literal}"; }`;
    }),
    `[ -n "$D" ] || { echo "@@ERR@@could not create ${candidates.join(" or ")} (shared storage refused)"; exit 3; }`,
    `cp -f "$SRC" "$D/${safeName}" 2>/dev/null || { echo "@@ERR@@write failed: $D/${safeName}"; exit 5; }`,
    `echo "@@F@@${safeName}"`,
    ...extras.map(
      (abs) => `[ -f ${q(abs)} ] && cp -f ${q(abs)} "$D/" 2>/dev/null && echo "@@F@@${abs.split("/").pop() ?? ""}"`
    ),
    ...(opts.archiveDirRel
      ? [`for f in "$ADIR"/*.tgz; do [ -f "$f" ] && cp -f "$f" "$D/" 2>/dev/null && echo "@@F@@$(basename "$f")"; done`]
      : []),
    `N=$(ls -1 "$D" 2>/dev/null | wc -l | tr -d " ")`,
    `[ "$N" -gt 0 ] || { echo "@@ERR@@nothing landed in $D"; exit 6; }`,
    // A staged copy was only ever a means to get text to the shell; once the
    // file is in Downloads it is litter, so remove it (and its folder).
    ...(staged ? [`rm -f "$SRC" 2>/dev/null; rmdir "$(dirname "$SRC")" 2>/dev/null`] : []),
    `echo "@@OK@@$D"`,
    `exit 0`,
  ].join("\n");

  try {
    const res = await runKsuExec(script, 25_000);
    const failed = /@@ERR@@(.*)/.exec(res.stdout);
    if (failed) {
      return { ok: false, dir: candidates[0] ?? EXPORT_DIR, files: [], error: failed[1].trim() };
    }
    const files = Array.from(res.stdout.matchAll(/@@F@@(\S.*)/g)).map((m) => m[1].trim());
    const dir = /@@OK@@(\S+)/.exec(res.stdout)?.[1] ?? candidates[0] ?? EXPORT_DIR;

    // The marker is the source of truth: some KernelSU builds report a
    // non-zero `errno` even when the script ran to completion, and gating on
    // it surfaced the raw protocol instead of a result.
    if (/@@OK@@/.test(res.stdout) && files.length > 0) {
      return { ok: true, dir, files };
    }
    if (/@@OK@@/.test(res.stdout)) {
      return { ok: false, dir, files, error: `No files were written to ${dir}.` };
    }
    const detail = stripMarkers((res.stderr || res.stdout).trim().split("\n").slice(-2).join(" "));
    return {
      ok: false,
      dir,
      files,
      error: detail || `Export failed (rc=${res.errno}).`,
    };
  } catch (e) {
    return {
      ok: false,
      dir: candidates[0] ?? EXPORT_DIR,
      files: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
