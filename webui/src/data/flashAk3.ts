/**
 * Real AK3 flashing for the KernelSU WebView.
 *
 * The heavy lifting is done by AnyKernel3 itself: we stage the zip's own
 * `update-binary` and run it with recovery semantics (`3 <OUTFD> <zip>`), which
 * honours `anykernel.sh` exactly like a recovery flash - device check, KMI,
 * patch level, slot selection, repack and write.
 *
 * Nothing is snapshotted first: an AK3 zip may write boot, init_boot, dtbo,
 * vendor_dlkm, ... (whatever `anykernel.sh` targets), so a boot-only backup would
 * promise coverage it cannot deliver. What we own is the live log - the runner
 * appends everything to one file, we drain it with `tail -c +N` on a timer
 * (ksu.exec cannot stream) and turn it into UI events.
 *
 * `flash_ak3.sh` mirrors KernelFlasher's battle-tested runner, plus the
 * boot-mode guard and the debugging-archive hand-off.
 */
import flashScript from "./flash_ak3.sh?raw";
import type { FileStore } from "./fileStore";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";
import { getDownloadStore } from "./storage";

export const FLASH_RUN_REL = "flash/run";
export const FLASH_LOG_REL = "flash/logs";

export type FlashStage =
  | "probe"
  | "verify"
  | "tools"
  | "install"
  | "debug"
  | "cleanup"
  | "done";

export type FlashLogLevel = "info" | "dim" | "stage" | "ok" | "error";

export interface FlashResult {
  ok: boolean;
  rc: number;
  cancelled: boolean;
  reason?: string;
  debugName?: string;
  /** Store-relative path of the run's debugging archive, when one was kept. */
  debugRelPath?: string;
  /** Slot the device was running when the flash started. */
  activeSlot?: string;
  /** Slot AK3 actually wrote (`"_a"`/`"_b"`), empty when no slot suffix is used. */
  slotTarget?: string;
  /** `true` when the picked slot was actually enforced. */
  slotForced?: boolean;

  /** `true` when nothing was really written (no KSU shell in this browser). */
  simulated?: boolean;
  logText: string;
  logRelPath?: string;
  durationMs: number;
}

export interface FlashOptions {
  zipRelPath: string;
  fileName: string;
  /** `"_a"` / `"_b"` on A/B devices, `""` on single-slot. */
  slotSuffix: string;
  /** Ask AK3 for its debugging archive. */
  debug?: boolean;
  /**
   * Dry runs / the test harness only: exported as `AK3SYNC_BLOCK`, which the
   * fixture `update-binary` writes to. Real AK3 ignores it - it resolves the
   * target from `block=` in `anykernel.sh`.
   */
  blockOverride?: string;
  /** Where AK3 writes its debugging archive (default `/sdcard`; tests override). */
  debugDir?: string;
  /** Size GitHub listed for this file, so a truncated download is caught here. */
  expectedBytes?: number;
  /** Explicit store (tests / callers that already resolved one). */
  store?: FileStore;
  signal?: AbortSignal;
  onLog?: (line: string, level: FlashLogLevel) => void;
  onStage?: (stage: FlashStage) => void;
  onProgress?: (pct: number) => void;
}

const STAGE_PCT: Record<FlashStage, number> = {
  probe: 6,
  verify: 14,
  tools: 30,
  install: 40,
  debug: 92,
  cleanup: 96,
  done: 100,
};

const POLL_INTERVAL_MS = 350;
const FLASH_TIMEOUT_MS = 15 * 60 * 1000;

/* ------------------------------------------------------------------ pure -- */

/** `ui_print foo` / `progress 1.34 25` are AK3's channel markers. */
export function stripAk3Prefix(raw: string): string {
  const line = raw.replace(/\r$/, "");
  if (line.startsWith("ui_print ")) return line.slice(9);
  return line;
}

/**
 * AK3's ui_print protocol writes two lines per call: `ui_print <text>` and a
 * bare ` ui_print` terminator. Only the terminator (and genuinely empty
 * captures) is noise - `ui_print " "` is a deliberate blank separator in most
 * anykernel.sh banners and must survive as an empty line.
 */
export function isAk3Noise(line: string): boolean {
  if (line.trim() === "") return true;
  return line.trim() === "ui_print" && !line.startsWith("ui_print ");
}

export function classifyFlashLine(line: string): FlashLogLevel {
  const t = line.trim();
  if (!t) return "dim";
  if (/^\[ak3sync\] stage:/.test(t)) return "stage";
  if (/^\[ak3sync\] (ERROR:|result rc=|cancelled)/.test(t)) return "error";
  if (/^\[ak3sync\]/.test(t)) return "dim";
  if (/\b(aborting|unable to|unsupported|invalid|failed|no space)\b/i.test(t)) return "error";
  if (/^(Done!|Success)\b/.test(t) || /\bDone!$/.test(t)) return "ok";
  return "info";
}

/**
 * AK3 can print `Done!` and still exit 127 (a stray `sched_setattr: not found`
 * from the shell). KernelFlasher treats that quartet as success, and so do we.
 *
 * `Done!` arrives on AK3's ui_print stream while the stray line comes from its
 * stdout, which the runner only surfaces as a tail on failure - so both are
 * searched across the whole visible output rather than a fixed window.
 */
export function isFakeFailure(rc: number, seen: string[]): boolean {
  if (rc === 0) return false;
  const joined = seen.join("\n");
  return /Done!/.test(joined) && /sched_setattr: not found/.test(joined);
}

/** Text → stage/progress hints when AK3 is doing the talking. */
export function progressHintFor(line: string): number | null {
  const t = line.toLowerCase();
  if (t.includes("done!")) return 95;
  if (t.includes("flashing") || t.includes("writing boot") || t.includes("dd if=")) return 82;
  if (t.includes("repacking") || t.includes("creating boot image") || t.includes("ramdisk"))
    return 68;
  if (t.includes("unpacking") || t.includes("dumping") || t.includes("splitting")) return 52;
  if (t.includes("installing")) return 45;
  return null;
}

/** First line that explains *why* a flash stopped. */
export function failureReason(lines: string[], rc: number): string {
  const interesting = lines
    .map((l) => stripAk3Prefix(l).trim())
    .filter((l) => l && !l.startsWith("[ak3sync] stage:") && l !== "ui_print");
  for (let i = interesting.length - 1; i >= 0; i -= 1) {
    if (/aborting/i.test(interesting[i])) {
      return interesting[i].replace(/^\[ak3sync\] ERROR:\s*/, "");
    }
  }
  const err = interesting.filter((l) => /^(ERROR:|\[ak3sync\] ERROR:)/i.test(l)).pop();
  if (err) return err.replace(/^(\[ak3sync\] )?ERROR:\s*/, "");
  return `AK3 exited with code ${rc}.`;
}

/* ------------------------------------------------------------ environment -- */

export interface FlashSupport {
  ok: boolean;
  reason?: string;
  store?: FileStore;
}

/**
 * Flashing needs (a) the KernelSU shell bridge - ksu.exec is the only way to
 * run a script - and (b) the zip on a filesystem root can reach, i.e. the
 * KernelSU storage backend under `/data/adb/<module>`.
 */
export async function resolveFlashSupport(): Promise<FlashSupport> {
  if (!hasKernelSuShell()) {
    return {
      ok: false,
      reason:
        "Flashing needs the KernelSU WebView shell (window.ksu.exec). Open this WebUI from the KernelSU / KSU-Next manager.",
    };
  }
  const store = await getDownloadStore();
  if (!store) return { ok: false, reason: "No storage backend is available." };
  if (store.backend !== "kernelsu") {
    return {
      ok: false,
      reason: `Flashing needs files on disk, but the storage backend is "${store.backend}". Switch Storage back to KernelSU and download the zip again.`,
      store,
    };
  }
  return { ok: true, store };
}

function absPath(store: FileStore, relPath: string): string {
  const root = store.rootPath.replace(/\/+$/, "");
  return `${root}/${relPath.replace(/^\/+/, "")}`;
}

/* --------------------------------------------------------------- runtime -- */

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

const MARKER = "@@AK3ST@@";

/** One round-trip: new log bytes + runner state (0 running, 1 done, 2 dead). */
function pollCommand(workAbs: string, logAbs: string, offset: number): string {
  const q = shQuote;
  // Newline-joined: mixing `;`-terminated fragments and `if/elif` breaks parsing.
  return [
    `A=${q(workAbs)}`,
    `L=${q(logAbs)}`,
    `tail -c +${offset + 1} "$L" 2>/dev/null`,
    `printf '\\n${MARKER}'`,
    `if [ -f "$A/.done" ]`,
    `then printf 1; cat "$A/.rc" 2>/dev/null`,
    `elif [ -f "$A/.pid" ]`,
    `then printf 0`,
    `else printf 2`,
    `fi`,
  ].join("\n");
}

export interface SlotIntent {
  /** `"_a"` / `"_b"` on A/B hardware, `""` otherwise. */
  activeSlot: string;
  /** `[ak3sync] is_slot_device`: `0`, `1`, `auto` or undefined when unset. */
  isSlotDevice?: string;
  /** `[ak3sync] slot_select`: `active`, `inactive` or undefined when unset. */
  slotSelect?: string;
  /** Where AK3 will write: flips the active slot only for `slot_select=inactive`. */
  targetSlot: string;
}

/**
 * Ask the zip what AK3 is going to do with slots, before flashing anything.
 *
 * Mirrors `setup_ak()` in ak3-core.sh: the active slot comes from
 * `ro.boot.slot_suffix`; `slot_select=inactive` flips it; `is_slot_device=0`
 * means no suffix at all. Boot mode is what we run in, so AK3 never overrides
 * the user's choice - and neither can we.
 */
export async function probeAk3Slot(
  zipRelPath: string,
  store?: FileStore
): Promise<SlotIntent | null> {
  const support = store ? { ok: true as const, store } : await resolveFlashSupport();
  if (!support.ok || !support.store) return null;
  const q = shQuote;
  const zipAbs = absPath(support.store, zipRelPath);
  const cmd = [
    `echo @@AK@@`,
    `unzip -p ${q(zipAbs)} anykernel.sh 2>/dev/null | grep -iE '^[[:space:]]*(IS_SLOT_DEVICE|is_slot_device|SLOT_SELECT|slot_select)[[:space:]]*=' | tr -d '\\r;'`,
    `echo @@SLOT@@`,
    `getprop ro.boot.slot_suffix 2>/dev/null`,
    `printf '\\n'`,
  ].join("\n");

  let res;
  try {
    res = await runKsuExec(cmd, 10_000);
  } catch {
    return null;
  }
  if (res.errno !== 0) return null;

  const zipMark = res.stdout.indexOf("@@AK@@");
  const slotMark = res.stdout.indexOf("@@SLOT@@");
  if (zipMark < 0 || slotMark < zipMark) return null;
  const zipPart = res.stdout.slice(zipMark + "@@AK@@".length, slotMark);
  const activeSlot = res.stdout.slice(slotMark + "@@SLOT@@".length).trim().split("\n")[0].trim();

  let isSlotDevice: string | undefined;
  let slotSelect: string | undefined;
  for (const raw of zipPart.split("\n")) {
    const line = raw.replace(/\r/g, "").trim();
    if (!line.includes("=")) continue;
    const [key, ...rest] = line.split("=");
    const value = rest.join("=").trim();
    const k = key.trim().toLowerCase();
    if (k === "is_slot_device") isSlotDevice = value;
    if (k === "slot_select") slotSelect = value;
  }

  let targetSlot = activeSlot;
  if (isSlotDevice === "0") targetSlot = "";
  if (slotSelect === "inactive") {
    if (activeSlot === "_a") targetSlot = "_b";
    else if (activeSlot === "_b") targetSlot = "_a";
  }
  return { activeSlot, isSlotDevice, slotSelect, targetSlot };
}

/** Where a usable `bootctl` might live. Stock Android does not ship one. */
export const BOOTCTL_CANDIDATES = [
  "/data/adb/modules/ak3-sync/bin/bootctl",
  "/data/adb/ak3-sync/bin/bootctl",
  "/data/adb/bootctl",
  "/data/adb/magisk/bootctl",
  "/data/adb/ksu/bin/bootctl",
  "/data/adb/ap/bin/bootctl",
  "/system/bin/bootctl",
  "/system_ext/bin/bootctl",
];

export interface BootctlInfo {
  /** Absolute path of a usable bootctl, or null when the device has none. */
  path: string | null;
  tried: string[];
}

/**
 * AOSP's `bootctl` is not built into stock Android - it comes from Magisk's
 * install-to-inactive-slot, a Magisk module, TWRP, or our own module folder.
 */
export async function resolveBootctl(): Promise<BootctlInfo> {
  if (!hasKernelSuShell()) return { path: null, tried: BOOTCTL_CANDIDATES };
  const q = shQuote;
  const cmd = [
    `for p in ${BOOTCTL_CANDIDATES.map(q).join(" ")} "$(command -v bootctl 2>/dev/null)"; do`,
    `  [ -n "$p" ] && [ -x "$p" ] && { echo "@@P@@$p"; exit 0; }`,
    `done`,
    `echo "@@P@@"`,
    `exit 0`,
  ].join("\n");
  try {
    const res = await runKsuExec(cmd, 8_000);
    const m = /@@P@@(.*)/.exec(res.stdout);
    const found = m?.[1]?.trim() ?? "";
    return { path: found || null, tried: BOOTCTL_CANDIDATES };
  } catch {
    return { path: null, tried: BOOTCTL_CANDIDATES };
  }
}

export interface SlotSwitchResult {
  ok: boolean;
  /** Slot index bootctl reports as next-boot target (`"0"` / `"1"`), if known. */
  activeNext?: string;
  output: string;
  error?: string;
}

/**
 * `bootctl set-active-boot-slot <0|1>` - the bootloader-side half of an A/B
 * flash. Writing the inactive slot is inert until this runs (or the equivalent
 * `fastboot set_active`). Retries under `hal_bootctl_default` because the boot
 * HAL is not reachable from a plain su domain on some ROMs.
 */
export async function switchBootSlot(slot: string): Promise<SlotSwitchResult> {
  const info = await resolveBootctl();
  if (!info.path) {
    return {
      ok: false,
      output: "",
      error: "No bootctl on this device - use fastboot set_active, or drop a bootctl binary in /data/adb/ak3-sync/bin/.",
    };
  }
  const index = slot === "_b" ? 1 : 0;
  const q = shQuote;
  const cmd = [
    `B=${q(info.path)}`,
    `out=$("$B" set-active-boot-slot ${index} 2>&1); rc=$?`,
    `if [ "$rc" -ne 0 ] && command -v runcon >/dev/null 2>&1; then`,
    `  out2=$(runcon u:r:hal_bootctl_default:s0 "$B" set-active-boot-slot ${index} 2>&1); rc2=$?`,
    `  [ -n "$out2" ] && out="$out | runcon: $out2"`,
    `  rc=$rc2`,
    `fi`,
    `now=$("$B" get-active-boot-slot 2>/dev/null)`,
    `echo "@@RC@@$rc"`,
    `echo "@@OUT@@$out"`,
    `echo "@@NOW@@$now"`,
  ].join("\n");
  try {
    const res = await runKsuExec(cmd, 15_000);
    const rc = Number(/@@RC@@(-?\d+)/.exec(res.stdout)?.[1] ?? res.errno);
    const output = (/@@OUT@@([\s\S]*?)(?=\n@@NOW@@|$)/.exec(res.stdout)?.[1] ?? "").trim();
    const activeNext = (/@@NOW@@(\S*)/.exec(res.stdout)?.[1] ?? "").trim() || undefined;
    return {
      ok: rc === 0,
      activeNext,
      output: output || res.stderr.trim(),
      error: rc === 0 ? undefined : `bootctl exited rc=${rc}`,
    };
  } catch (e) {
    return { ok: false, output: "", error: e instanceof Error ? e.message : String(e) };
  }
}

interface PollResult {
  chunk: string;
  state: 0 | 1 | 2;
  rc: number;
}

function parsePoll(out: string): PollResult {
  const idx = out.lastIndexOf(MARKER);
  if (idx < 0) return { chunk: out, state: 0, rc: 0 };
  // The printf before the marker added a newline that is not file content.
  let chunk = out.slice(0, idx);
  if (chunk.endsWith("\n")) chunk = chunk.slice(0, -1);
  const tail = out.slice(idx + MARKER.length).trim();
  const state = (Number(tail[0]) || 0) as 0 | 1 | 2;
  const rc = state === 1 ? Number(tail.slice(1).trim()) || 0 : 0;
  return { chunk, state, rc };
}

export async function runAk3Flash(opts: FlashOptions): Promise<FlashResult> {
  const started = Date.now();
  const emit = (line: string, level?: FlashLogLevel) =>
    opts.onLog?.(line, level ?? classifyFlashLine(line));

  const support = opts.store
    ? { ok: true as const, store: opts.store }
    : await resolveFlashSupport();
  if (!support.ok || !support.store) {
    emit(`ERROR: ${support.reason ?? "Flashing is unavailable."}`, "error");
    return {
      ok: false,
      rc: 1,
      cancelled: false,
      reason: support.reason ?? "Flashing is unavailable.",
      logText: `ERROR: ${support.reason ?? "Flashing is unavailable."}`,
      durationMs: Date.now() - started,
    };
  }

  const store = support.store;
  const workAbs = absPath(store, FLASH_RUN_REL);
  const logAbs = `${workAbs}/flash.log`;
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runRel = `${FLASH_LOG_REL}/${runStamp}`;
  const artAbs = absPath(store, runRel);
  const zipAbs = absPath(store, opts.zipRelPath);
  const q = shQuote;

  const lines: string[] = [];
  const raw: string[] = [];
  let pending = "";
  let offset = 0;
  let stage: FlashStage = "probe";
  let lastPct = 0;

  const pushStage = (next: FlashStage) => {
    if (next === stage) return;
    stage = next;
    opts.onStage?.(next);
    const pct = STAGE_PCT[next];
    if (pct > lastPct) {
      lastPct = pct;
      opts.onProgress?.(pct);
    }
  };

  const consume = (chunk: string) => {
    if (!chunk) return;
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    for (const part of parts) handleRaw(part);
  };

  const handleRaw = (line: string) => {
    raw.push(line);
    if (isAk3Noise(line)) return;
    const stripped = stripAk3Prefix(line);
    const text = stripped.trim() === "" ? "" : stripped;
    lines.push(text);
    emit(text);
    const stageMatch = /^\[ak3sync\] stage: (\w+)/.exec(text);
    if (stageMatch) {
      pushStage(stageMatch[1] as FlashStage);
      return;
    }
    const hint = progressHintFor(text);
    if (hint !== null && hint > lastPct && stage === "install") {
      lastPct = hint;
      opts.onProgress?.(hint);
    }
  };

  opts.onStage?.(stage);
  opts.onProgress?.(STAGE_PCT.probe);

  // Clean the work dir, stage the runner, then start it detached so ksu.exec
  // can return immediately and we can poll the log.
  const scriptAbs = `${workAbs}/flash_ak3.sh`;
  const clean = await runKsuExec(
    [
      `W=${q(workAbs)}`,
      `mkdir -p "$W"`,
      `rm -f "$W/.done" "$W/.rc" "$W/.pid" "$W/flash.log"`,
      `rm -rf "$W/tmp" "$W/backups"`,
      `printf ok`,
    ].join("; ")
  );
  if (clean.errno !== 0) {
    const reason = clean.stderr.trim() || "Could not prepare the flash work dir.";
    emit(`ERROR: ${reason}`, "error");
    return { ok: false, rc: 1, cancelled: false, reason, logText: reason, durationMs: 0 };
  }

  const staged = await store.writeText(`${FLASH_RUN_REL}/flash_ak3.sh`, flashScript);
  if (staged && staged.ok === false) {
    const reason = `Could not write the flash runner to ${workAbs}/flash_ak3.sh (storage not writable).`;
    emit(`ERROR: ${reason}`, "error");
    return { ok: false, rc: 1, cancelled: false, reason, logText: reason, durationMs: 0 };
  }

  const exports: string[] = [];
  if (opts.debug) exports.push("export AK3SYNC_DEBUG=1");
  if (opts.blockOverride) exports.push(`export AK3SYNC_BLOCK=${q(opts.blockOverride)}`);
  if (opts.debugDir) exports.push(`export AK3SYNC_DEBUG_DIR=${q(opts.debugDir)}`);
  // The size GitHub listed for the file. The runner compares it with what is on
  // disk, which is how a truncated download stops being reported as "not an AK3
  // zip".
  if (opts.expectedBytes && opts.expectedBytes > 0) {
    exports.push(`export AK3SYNC_EXPECTED_BYTES=${q(String(opts.expectedBytes))}`);
  }
  exports.push(`export AK3SYNC_ART_DIR=${q(artAbs)}`);
  const run = `sh ${q(scriptAbs)} ${q(workAbs)} ${q(zipAbs)} ${q(logAbs)} ${q(opts.slotSuffix)}`;

  // Newline-joined: `&` cannot be followed by `;` in sh.
  const launch = await runKsuExec(
    [
      `cd ${q(workAbs)} || exit 1`,
      ...exports,
      `if command -v setsid >/dev/null 2>&1`,
      `then setsid ${run} >/dev/null 2>&1 &`,
      `else nohup ${run} >/dev/null 2>&1 &`,
      `fi`,
      `printf started`,
    ].join("\n"),
    10_000
  );
  if (launch.errno !== 0) {
    const reason =
      launch.stderr.trim() || "Could not start the flash runner (setsid/sh unavailable?).";
    emit(`ERROR: ${reason}`, "error");
    return { ok: false, rc: 1, cancelled: false, reason, logText: reason, durationMs: 0 };
  }

  let rc = 0;
  let dead = 0;
  let pollFailures = 0;
  let finished = false;

  while (!finished) {
    if (opts.signal?.aborted) {
      await cancelFlash(workAbs);
      finished = true;
      break;
    }
    if (Date.now() - started > FLASH_TIMEOUT_MS) {
      await cancelFlash(workAbs);
      const reason = "Flash timed out after 15 minutes and was cancelled.";
      emit(`ERROR: ${reason}`, "error");
      rc = 124;
      finished = true;
      break;
    }

    await sleep(POLL_INTERVAL_MS, opts.signal);
    if (opts.signal?.aborted) continue;

    let poll: PollResult;
    try {
      const res = await runKsuExec(pollCommand(workAbs, logAbs, offset), 10_000);
      poll = parsePoll(res.stdout);
      pollFailures = 0;
    } catch {
      pollFailures += 1;
      if (pollFailures >= 8) {
        const reason = "Lost contact with the flash runner (ksu.exec stopped responding).";
        emit(`ERROR: ${reason}`, "error");
        rc = 1;
        finished = true;
      }
      continue;
    }

    if (poll.chunk) {
      offset += new TextEncoder().encode(poll.chunk).length;
      consume(poll.chunk);
      dead = 0;
    }

    if (poll.state === 1) {
      rc = poll.rc;
      finished = true;
    } else if (poll.state === 2) {
      dead += 1;
      // Give the runner a moment to create its pid file before calling it dead.
      if (dead >= 4 && Date.now() - started > 1500) {
        emit("ERROR: the flash runner exited without reporting a result.", "error");
        rc = 1;
        finished = true;
      }
    }
  }

  if (pending) handleRaw(pending);

  // Only AK3's own output counts - our `[ak3sync]` trailer lines would
  // otherwise push `Done!` out of the window.
  const ak3Tail = raw.filter((l) => !l.startsWith("[ak3sync]"));
  const fakeFail = isFakeFailure(rc, ak3Tail);
  const cancelled = opts.signal?.aborted === true;
  const ok = (rc === 0 || fakeFail) && !cancelled;

  let debugName: string | undefined;
  let slotTarget: string | undefined;
  let activeSlot: string | undefined;
  let slotForced: boolean | undefined;

  for (const line of lines) {
    const d = /\[ak3sync\] debug archive: (\S+)/.exec(line);
    if (d) debugName = d[1];
    const s = /\[ak3sync\] slot: .* → target (\S+)/.exec(line);
    if (s) slotTarget = s[1] === "none" ? "" : s[1];
    const act = /\[ak3sync\] slot: active (\S+)/.exec(line);
    if (act) activeSlot = act[1] === "none" ? "" : act[1];
    const eff = /\[ak3sync\] slot: effective target (\S+)/.exec(line);
    if (eff) slotTarget = eff[1].replace(/^boot/, "");
    const verified = /\[ak3sync\] slot: verified - .*effective target boot(\S+)/.exec(line);
    if (verified) {
      slotTarget = verified[1];
      slotForced = true;
    }
    if (
      /\[ak3sync\] warning: .*(cannot rewrite|cannot be rewritten|not applied|not rewritten|could not verify SLOT_SELECT|SLOT_SELECT did not change)/.test(
        line
      )
    ) {
      slotForced = false;
    }
  }

  if (cancelled) emit("Cancelled by user.", "error");
  else if (ok) emit(fakeFail ? "Done! (AK3 exit code ignored - known shell quirk)" : "Done!", "ok");
  else emit(`ERROR: ${failureReason(lines, rc)}`, "error");

  pushStage("done");
  opts.onProgress?.(100);

  const logText = lines.join("\n");
  // One folder per run, holding everything that belongs to it:
  //   flash/logs/<stamp>/install.log
  //   flash/logs/<stamp>/ak3-stdout.log            (debug runs)
  //   flash/logs/<stamp>/anykernel3-...-debug.tgz    (debug runs)
  let logRelPath: string | undefined;
  try {
    logRelPath = `${runRel}/install.log`;
    await store.writeText(logRelPath, logText);
  } catch {
    logRelPath = undefined;
  }
  const debugRelPath = debugName ? `${runRel}/${debugName}` : undefined;

  return {
    ok,
    rc,
    cancelled,
    reason: ok ? undefined : cancelled ? "Cancelled." : failureReason(lines, rc),
    debugName,
    debugRelPath,
    activeSlot,
    slotTarget,
    slotForced,
    logText,
    logRelPath,
    durationMs: Date.now() - started,
  };
}

/** SIGTERM the runner; it traps, logs the cancellation and writes `.rc`. */
export async function cancelFlash(workAbs?: string): Promise<void> {
  const q = shQuote;
  const pidFile = workAbs ? `${workAbs}/.pid` : "";
  const byPid = pidFile
    ? `P=$(cat ${q(pidFile)} 2>/dev/null); ` +
      `if [ -n "$P" ]; then pkill -TERM -P "$P" 2>/dev/null; kill -TERM "$P" 2>/dev/null; fi; `
    : "";
  await runKsuExec(
    `${byPid}pkill -TERM -f flash_ak3.sh 2>/dev/null; printf ok`,
    10_000
  ).catch(() => undefined);
}

/* ------------------------------------------------------------ simulation -- */

/**
 * Browser / dev-mode fallback. Same event stream as the real runner so the UI
 * can be exercised on a PC - clearly labelled as simulated in the log.
 */
export async function runSimulatedFlash(
  opts: FlashOptions & { deviceLabel?: string; kernelLabel?: string }
): Promise<FlashResult> {
  const started = Date.now();
  const out: string[] = [];
  const emit = (line: string, level?: FlashLogLevel) => {
    out.push(line);
    opts.onLog?.(line, level ?? classifyFlashLine(line));
  };
  const stage = (name: FlashStage) => {
    opts.onStage?.(name);
    opts.onProgress?.(STAGE_PCT[name]);
    emit(`[ak3sync] stage: ${name}`, "stage");
  };
  const wait = async (ms: number) => {
    await sleep(ms, opts.signal);
    if (opts.signal?.aborted) throw new Error("cancelled");
  };

  try {
    stage("probe");
    emit(`[ak3sync] SIMULATED - no KernelSU shell in this browser.`, "error");
    emit(`[ak3sync] device: ${opts.deviceLabel ?? "simulated device"}`, "dim");
    emit(`[ak3sync] kernel: ${opts.kernelLabel ?? "5.10.101-android13"}`, "dim");
    await wait(650);

    // Modelled A/B device: active _a, anykernel.sh asks for the inactive slot,
    // so the native target is _b. Same order the runner produces: the decision
    // is logged in verify, the rewrite is pinned in tools and applied inside
    // AK3's update-binary before anykernel.sh runs - never after the flash.
    const simActive = "_a";
    const simNative = "_b";
    const simTarget =
      !opts.slotSuffix || opts.slotSuffix === simActive ? simActive : opts.slotSuffix;
    const simSelect = simTarget === simActive ? "active" : "inactive";
    const simPatched = Boolean(opts.slotSuffix);

    stage("verify");
    emit(`[ak3sync] zip: ${opts.fileName}`, "dim");
    emit(
      `[ak3sync] slot: active ${simActive} · anykernel.sh is_slot_device=auto slot_select=inactive → target ${simNative}`,
      "dim"
    );
    await wait(550);
    emit("Checking device compatibility...");
    await wait(450);

    stage("tools");
    await wait(400);
    emit("[ak3sync] busybox: tools/busybox (simulated)", "dim");
    if (simPatched) {
      emit(`[ak3sync] pinned into $AKHOME/tools before setup_bb: SLOT_SELECT=${simSelect}`, "dim");
    }
    await wait(300);

    stage("install");
    await wait(400);
    emit("AnyKernel3 by osm0sis @ xda-developers");
    await wait(400);
    emit("Installing...");
    await wait(400);
    if (simPatched) {
      emit(`[ak3sync] slot: requested boot${simTarget} → rewriting SLOT_SELECT=${simSelect} in the extracted anykernel.sh`, "dim");
      emit(`[ak3sync] slot: patched the extracted anykernel.sh → SLOT_SELECT=${simSelect} (simulated)`, "dim");
      await wait(400);
    }
    emit("Unpacking ramdisk (simulated)...");
    await wait(600);
    emit("Repacking boot image...");
    await wait(600);
    emit(`Writing boot${simTarget} (simulated, nothing was flashed)...`);
    await wait(600);
    emit(
      `[ak3sync] slot: verified - anykernel.sh SLOT_SELECT=${simSelect} · effective target boot${simTarget}`,
      "dim"
    );
    emit("Done!", "ok");

    stage("cleanup");
    await wait(300);
  } catch {
    emit("Cancelled by user.", "error");
    return {
      ok: false,
      rc: 130,
      cancelled: true,
      reason: "Cancelled.",
      logText: out.join("\n"),
      durationMs: Date.now() - started,
    };
  }

  opts.onProgress?.(100);
  opts.onStage?.("done");
  return {
    ok: true,
    rc: 0,
    cancelled: false,
    simulated: true,
    activeSlot: "_a",
    slotTarget: !opts.slotSuffix || opts.slotSuffix === "_a" ? "_a" : opts.slotSuffix,
    logText: out.join("\n"),
    durationMs: Date.now() - started,
  };
}
