/**
 * Installing an APK or a module for real.
 *
 * These used to be a canned log typed out by a timer, always ending in
 * "success" - the package was never handed to the device at all. That is
 * plainly wrong for the root manager itself: a KernelSU update that silently
 * pretends to install is the worst possible lie to tell on a rooted phone.
 *
 * So the file is copied into `/data/local/tmp`, handed to `pm install` (APK) or
 * `ksud module install` (module), and the command's own output is what fills
 * the log. Exit status decides success; nothing is invented.
 *
 * Note on the log: the installers are chatty only on failure. `pm install`
 * prints a single `Success` line on success, and `ksud` prints its own
 * progress. Sparse logs here are the installers' behaviour, not ours.
 */
import type { FileStore } from "./fileStore";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";
import { classifyFlashLine, type FlashLogLevel } from "./flashAk3";
import { manifestRelPath } from "./recoverRuns";

const LOG_PREFIX = "[ak3-sync/install]";
const POLL_INTERVAL_MS = 200;
const INSTALL_TIMEOUT_MS = 180_000;

export interface PkgInstallOptions {
  /** Store-relative path of the .apk / .zip. */
  relPath: string;
  packageKind: "apk" | "module";
  fileName: string;
  store: FileStore;
  /**
   * What the history record needs, written to disk before the installer runs.
   * Installing the root manager kills this page, so the record has to be
   * rebuildable from the files the device left behind.
   */
  record?: Record<string, unknown>;
  debug?: boolean;
  signal?: AbortSignal;
  onLog?: (line: string, level?: FlashLogLevel) => void;
  onProgress?: (pct: number) => void;
}

export interface PkgInstallResult {
  ok: boolean;
  rc: number;
  cancelled: boolean;
  reason?: string;
  logText: string;
  durationMs: number;
  /** Store-relative folder holding this run's log. */
  runRel: string;
}

function absPath(store: FileStore, relPath: string): string {
  const root = store.rootPath.replace(/\/+$/, "");
  return `${root}/${relPath.replace(/^\/+/, "")}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

/**
 * The install script.
 *
 * `pm install` run from a root shell can fail at the binder level with
 * "Failure calling service package: Failed transaction" - the package service
 * refuses the call from that context, which has nothing to do with the APK.
 * So the same file is offered three ways, each one tried only if the previous
 * one failed, and every attempt is written to the log:
 *
 *   1. `su -c "pm install ..."`          - through the su binary, whose context
 *                                        transition some builds require;
 *   2. `pm install` directly           - when we are already where we need to be;
 *   3. `pm install` as the shell user  - the context the platform expects;
 *   4. the streaming session API       - `install-create` / `install-write` /
 *                                        `install-commit`, a different code path
 *                                        that does not hand the whole file to
 *                                        the service in one transaction.
 */
export function buildInstallScript(
  kind: "apk" | "module",
  srcAbs: string,
  tmpAbs: string,
  logAbs: string
): string {
  const q = shQuote;
  if (kind === "module") {
    return [
      "PATH=/data/adb/ksu/bin:/data/adb/finasu/bin:/data/adb/ap/bin:/data/adb/magisk:$PATH",
      `: > ${q(logAbs)}`,
      `exec >> ${q(logAbs)} 2>&1`,
      `echo "[ak3sync] $SOURCE_LABEL"`,
      `echo "[ak3sync] package: ${srcAbs}"`,
      `cp -f ${q(srcAbs)} ${q(tmpAbs)}`,
      "if [ $? -ne 0 ]; then echo '[ak3sync] ERROR: could not copy the package'; echo __AK3SYNC_RC__1; exit 1; fi",
      `echo "[ak3sync] running ksud module install"`,
      `ksud module install ${q(tmpAbs)} 2>&1`,
      "RC=$?",
      `rm -f ${q(tmpAbs)}`,
      'echo "[ak3sync] exit code: $RC"',
      'echo "__AK3SYNC_RC__$RC"',
    ].join("\n");
  }

  // Where the file is staged matters more than how it is installed.
  //
  // /data/adb/* carries the `adb_data_file` SELinux label, and system_server
  // (which is what actually opens the APK) is not allowed to read it:
  //
  //   System server has no access to read file context
  //   u:object_r:adb_data_file:s0 ... Consider using a file under /data/local/tmp/
  //
  // So the package is copied to /data/local/tmp and *relabelled* there -
  // a plain `cp` from our `u:r:ksu:s0` domain can leave it with a label of our
  // own, which system_server also cannot read.
  // `pm` is a shell script that runs `cmd`, and both are looked up on PATH.
  // Our PATH starts with /data/adb/ksu/bin and friends, so a shim of either
  // name there silently replaces the real one. Install through absolute paths
  // and a PATH that cannot be shadowed - and print what was used, so it is
  // visible in the log rather than guessed at.
  const attempts: Array<[string, string]> = [
    [
      "pm install --user 0 (su, /data/local/tmp)",
      `su -c "PATH=/system/bin:/system/xbin $PM install --user 0 ${q(tmpAbs)}"`,
    ],
    ["pm install --user 0 (/data/local/tmp)", `"$PM" install --user 0 ${q(tmpAbs)}`],
    ["pm install -r --user 0 (/data/local/tmp)", `"$PM" install -r --user 0 ${q(tmpAbs)}`],
    // A completely bare environment with only what app_process needs.
    [
      "pm install --user 0 (clean env)",
      `env -i ANDROID_ROOT=/system ANDROID_DATA=/data ANDROID_STORAGE=/storage ` +
        `PATH=/system/bin:/system/xbin HOME=/data/local/tmp TMPDIR=/data/local/tmp ` +
        `"$PM" install --user 0 ${q(tmpAbs)}`,
    ],
    [
      "pm install --user 0 (shell user)",
      `setpriv --reuid 2000 --regid 2000 --clear-groups "$PM" install --user 0 ${q(tmpAbs)}`,
    ],
  ];

  const chain: string[] = ["RC=1"];
  attempts.forEach(([label, cmd], index) => {
    const guard = index === 0 ? "" : 'if [ "$RC" -ne 0 ]; then';
    if (index > 0) chain.push(guard);
    const indent = index === 0 ? "" : "  ";
    // setpriv is only useful if the binary is there.
    if (label.includes("shell user")) {
      chain.push(`${indent}if command -v setpriv >/dev/null 2>&1; then`);
      chain.push(`${indent}  if try ${q(label)} ${cmd}; then RC=0; fi`);
      chain.push(`${indent}fi`);
    } else {
      chain.push(`${indent}if try ${q(label)} ${cmd}; then RC=0; fi`);
    }
    if (index > 0) chain.push("fi");
  });

  return [
    "PATH=/data/adb/ksu/bin:/data/adb/finasu/bin:/data/adb/ap/bin:/data/adb/magisk:$PATH",
    `: > ${q(logAbs)}`,
    `exec >> ${q(logAbs)} 2>&1`,
    `echo "[ak3sync] $SOURCE_LABEL"`,
    `echo "[ak3sync] package: ${srcAbs}"`,
    // Readable by whatever ends up installing it, and by the service reading
    // the file handle it is given.
    `cp -f ${q(srcAbs)} ${q(tmpAbs)}`,
    "if [ $? -ne 0 ]; then echo '[ak3sync] ERROR: could not copy the package to /data/local/tmp'; echo __AK3SYNC_RC__1; exit 1; fi",
    `chmod 644 ${q(tmpAbs)} 2>/dev/null`,
    // Relabel: system_server may only read shell_data_file (and media_data_file)
    // out of /data/local/tmp.
    `restorecon ${q(tmpAbs)} 2>/dev/null || true`,
    `case "$(ls -Z ${q(tmpAbs)} 2>/dev/null)" in`,
    "  *shell_data_file*) : ;;",
    `  *) chcon u:object_r:shell_data_file:s0 ${q(tmpAbs)} 2>/dev/null || true ;;`,
    "esac",
    `echo "[ak3sync] staged: $(ls -Z ${q(tmpAbs)} 2>/dev/null)"`,
    `TMP=${q(tmpAbs)}`,
    // Absolute binaries + a PATH that /data/adb cannot shadow.
    "PM=/system/bin/pm",
    'if [ ! -x "$PM" ]; then PM=pm; fi',
    "CMD=/system/bin/cmd",
    'if [ ! -x "$CMD" ]; then CMD=cmd; fi',
    'echo "[ak3sync] context: $(id -Z 2>/dev/null) · uid $(id -u 2>/dev/null)"',
    // The environment a shell started by an app inherits is not the one a
    // terminal has. `cmd` runs as an app_process and looks at these.
    "export ANDROID_ROOT=/system",
    "export ANDROID_DATA=/data",
    "export ANDROID_STORAGE=/storage",
    "export EXTERNAL_STORAGE=/sdcard",
    "export TMPDIR=/data/local/tmp",
    "export HOME=/data/local/tmp",
    'echo "[ak3sync] env: ANDROID_DATA=$ANDROID_DATA ANDROID_ROOT=$ANDROID_ROOT TMPDIR=$TMPDIR"',
    'echo "[ak3sync] pm binary: $PM"',
    // Does the package service answer *anything* through this route? A failure
    // here means no install command can work, and the log says so plainly.
    'echo "[ak3sync] pm check: $("$PM" list packages --user 0 2>&1 | head -n 1)"',
    'echo "[ak3sync] PATH for install: /system/bin:/system/xbin"',
    // System dirs first so nothing in /data/adb can shadow `cmd`/`pm`; the
    // inherited PATH stays behind them for toybox/busybox applets.
    'PATH=/system/bin:/system/xbin:$PATH',
    "export PATH",
    "# One attempt: run it, replay its own words, report its exit code.",
    "#",
    "# Output is captured through command substitution, i.e. a *pipe*, not a",
    "# file. `cmd` hands its stdout to system_server so the command can write",
    "# its answer back; a regular file on the app's own storage is not the same",
    "# thing as the terminal it gets interactively, and the service answers",
    '# "Failed transaction" instead. With a pipe it behaves like Termux.',
    "try() {",
    '  label=$1; shift',
    '  echo "[ak3sync] attempt: $label"',
    '  attempt_out=$("$@" 2>&1)',
    "  rc=$?",
    '  if [ -n "$attempt_out" ]; then',
    '    printf "%s\\n" "$attempt_out" | while IFS= read -r line; do echo "   $line"; done',
    "  fi",
    '  echo "[ak3sync] $label exit code: $rc"',
    "  return $rc",
    "}",
    ...chain,
    'if [ "$RC" -ne 0 ]; then',
    '  SIZE=$(wc -c < "$TMP" 2>/dev/null)',
    '  SESSION=$("$CMD" package install-create --user 0 -r -d -g -S "$SIZE" 2>&1 | sed -n "s/.*\\[\\([0-9][0-9]*\\)\\].*/\\1/p")',
    '  echo "[ak3sync] session: ${SESSION:-none}"',
    '  if [ -n "$SESSION" ]; then',
    // Streamed from stdin: the service never opens the path itself, so
    // neither SELinux nor fd-passing can get in the way.
    '    if try "install-write (stdin)" sh -c "cat $TMP | $CMD package install-write -S $SIZE $SESSION base -"; then',
    '      if try "install-commit (stdin)" "$CMD" package install-commit "$SESSION"; then RC=0; else RC=1; fi',
    "    else",
    '      try "install-write (path)" "$CMD" package install-write -S "$SIZE" "$SESSION" base "$TMP"',
    '      if try "install-commit" "$CMD" package install-commit "$SESSION"; then RC=0; else RC=1; fi',
    "    fi",
    '    if [ "$RC" -ne 0 ]; then "$CMD" package install-abandon "$SESSION" >/dev/null 2>&1; fi',
    "  fi",
    "fi",
    // When every route failed, ask the system why: the package service's own
    // last words are in logcat, and they name the difference between a
    // permission refusal and a crash.
    'if [ "$RC" -ne 0 ] && command -v logcat >/dev/null 2>&1; then',
    '  echo "[ak3sync] logcat (PackageManager / AndroidRuntime, last 25 lines):"',
    '  logcat -d -t 200 -s PackageManager:E PackageInstaller:E AndroidRuntime:E 2>/dev/null | tail -n 25 | while IFS= read -r l; do echo "   $l"; done',
    "fi",
    `rm -f ${q(tmpAbs)}`,
    'echo "[ak3sync] exit code: $RC"',
    // Written separately from the log: installing the root manager kills the
    // app mid-run, and a half-written log must not be able to pass itself off
    // as a clean success.
    `printf 'rc=%s\\nlines=%s\\n' "$RC" "$(grep -c . ${q(logAbs)} 2>/dev/null)" > ${q(`${logAbs}.status`)} 2>/dev/null || true`,
    'echo "__AK3SYNC_RC__$RC"',
  ].join("\n");
}

function parseTail(chunk: string): { lines: string[]; rc: number | null } {
  const lines = chunk.split("\n");
  let rc: number | null = null;
  const out: string[] = [];
  for (const line of lines) {
    const match = /^__AK3SYNC_RC__(\d+)$/.exec(line.trim());
    if (match) {
      rc = Number(match[1]);
      continue;
    }
    out.push(line);
  }
  return { lines: out, rc };
}

export async function runPackageInstall(opts: PkgInstallOptions): Promise<PkgInstallResult> {
  const started = Date.now();
  const emit = (line: string, level?: FlashLogLevel) => opts.onLog?.(line, level ?? classifyFlashLine(line));
  const fail = (reason: string): PkgInstallResult => ({
    ok: false,
    rc: 1,
    cancelled: false,
    reason,
    logText: `[ak3sync] ERROR: ${reason}`,
    durationMs: Date.now() - started,
    runRel: "",
  });

  if (!hasKernelSuShell()) {
    emit("[ak3sync] ERROR: no root shell - cannot install packages", "error");
    return fail("Installing packages needs a KernelSU WebView (window.ksu.exec).");
  }
  if (!opts.relPath) return fail("The package is missing on disk.");

  const store = opts.store;
  const srcAbs = absPath(store, opts.relPath);
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runRel = `flash/logs/${runStamp}`;
  const runAbs = absPath(store, runRel);
  const logAbs = `${runAbs}/install.log`;
  const ext = opts.packageKind === "apk" ? "apk" : "zip";
  const tmpAbs = `/data/local/tmp/ak3sync-${runStamp}.${ext}`;
  const q = shQuote;

  // Manifest first: if this page dies mid-install, the next launch adopts the
  // folder and builds the history record from it.
  if (opts.record) {
    try {
      await store.writeText(
        manifestRelPath(runRel),
        JSON.stringify({ ...opts.record, fileName: opts.fileName, packageKind: opts.packageKind })
      );
    } catch (err) {
      console.error(LOG_PREFIX, "could not write the install manifest", err);
    }
  }

  const script = buildInstallScript(opts.packageKind, srcAbs, tmpAbs, logAbs)
    .replace("$SOURCE_LABEL", `installing ${opts.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}`);

  emit(`[ak3sync] ${opts.packageKind === "apk" ? "Installing APK" : "Installing module"}: ${opts.fileName}`, "stage");
  opts.onProgress?.(10);

  const launch = await runKsuExec(
    [
      `mkdir -p ${q(runAbs)}`,
      `if command -v setsid >/dev/null 2>&1; then`,
      `  setsid sh -c ${q(script)} >/dev/null 2>&1 &`,
      `else`,
      `  sh -c ${q(script)} >/dev/null 2>&1 &`,
      `fi`,
      "echo __LAUNCHED__",
    ].join("\n"),
    20_000
  ).catch(() => null);

  if (!launch || !`${launch.stdout ?? ""}`.includes("__LAUNCHED__")) {
    emit("[ak3sync] ERROR: could not start the installer on device", "error");
    return fail("Could not start the installer on device.");
  }
  opts.onProgress?.(25);

  const deadline = Date.now() + INSTALL_TIMEOUT_MS;
  let rc: number | null = null;
  let raw = "";
  let emitted = 0;
  let pollMisses = 0;

  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS, opts.signal);
    if (opts.signal?.aborted) {
      await runKsuExec(`rm -f ${q(tmpAbs)} 2>/dev/null; true`).catch(() => undefined);
      return {
        ok: false,
        rc: 130,
        cancelled: true,
        reason: "Cancelled.",
        logText: raw.trim(),
        durationMs: Date.now() - started,
        runRel,
      };
    }

    const poll = await runKsuExec(`cat ${q(logAbs)} 2>/dev/null`, 15_000).catch(() => null);
    if (!poll || poll.errno !== 0) {
      pollMisses += 1;
      if (pollMisses >= 10) break;
      continue;
    }
    pollMisses = 0;
    raw = `${poll.stdout ?? ""}`;

    const { lines, rc: found } = parseTail(raw);
    // Only the new lines, so the log grows instead of being re-printed.
    for (const line of lines.slice(emitted)) {
      if (line.trim().length > 0) emit(line, classifyFlashLine(line));
    }
    // Only complete lines count: a chunk that ends with a newline finishes its
    // last line, and the empty string after it must not swallow the next one.
    emitted = raw.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;

    if (found !== null) {
      rc = found;
      break;
    }
  }

  const logText = raw.replace(/__AK3SYNC_RC__\d+/g, "").trim();

  if (rc === null) {
    emit("[ak3sync] ERROR: the installer did not finish in time", "error");
    await runKsuExec(`rm -f ${q(tmpAbs)} 2>/dev/null; true`).catch(() => undefined);
    return {
      ok: false,
      rc: 124,
      cancelled: false,
      reason: "The installer did not finish in time.",
      logText,
      durationMs: Date.now() - started,
      runRel,
    };
  }

  opts.onProgress?.(100);
  const ok = rc === 0;
  if (ok) {
    emit(`[ak3sync] ${opts.packageKind === "apk" ? "APK installed" : "Module installed"}`, "ok");
  } else {
    emit(`[ak3sync] ERROR: installer exited with code ${rc}`, "error");
    const hint =
      opts.packageKind === "module"
        ? "ksud must be present (KernelSU 1.x)."
        : /no access to read file context|adb_data_file/i.test(logText)
          ? "system_server cannot read the file where it sits (adb_data_file). It was staged into /data/local/tmp - if this still appears, the relabel failed on this ROM."
          : /Failed transaction|Failure calling service/i.test(logText)
          ? "The package service refused the call from this context - root, the shell user and the session API were all tried. Rebooting clears a stuck package service."
          : /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(logText)
            ? "The installed copy is signed with a different key - uninstall the app first, then install this one."
            : /INSTALL_FAILED_VERSION_DOWNGRADE/i.test(logText)
              ? "The installed version is newer; this build was refused as a downgrade."
              : "pm install needs a booted device; a locked or still-booting system refuses installs.";
    emit(`[ak3sync] ${hint}`, "dim");
  }

  console.info(LOG_PREFIX, `${opts.packageKind} install ${ok ? "ok" : `failed (${rc})`}`, {
    fileName: opts.fileName,
    srcAbs,
    logAbs,
    durationMs: Date.now() - started,
  });

  return {
    ok,
    rc,
    cancelled: false,
    reason: ok ? undefined : `Installer exited with code ${rc}.`,
    logText,
    durationMs: Date.now() - started,
    runRel,
  };
}
