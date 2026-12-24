/**
 * Developer / PC-testing mode.
 *
 * Desktop browsers have no KernelSU bridge and github.com release downloads
 * are blocked by CORS, so nothing can be downloaded, installed or tested.
 * These switches let the full flow run on a PC:
 *
 *  - simulateDownloads: build a small synthetic AK3 / module zip locally
 *    (with real progress) instead of fetching github.com.
 *  - slot: force the slot layout instead of `getprop ro.boot.slot_suffix`.
 *
 * Stored in its own localStorage key - never in config.json or exports.
 */
import { APP_INFO } from "./appInfo";
import type { ActiveDownload, TargetSlot } from "../types";
import type { FileStore } from "./fileStore";
import { buildDownloadRelPath, writeBinaryFile } from "./storage";
import type { DownloadProgress, DownloadResult } from "./downloads";
import { sha256Hex } from "./downloads";

export type DevSlotOverride = "auto" | "_a" | "_b" | "single";

export interface DevOptions {
  simulateDownloads: boolean;
  slot: DevSlotOverride;
}

export const DEFAULT_DEV_OPTIONS: DevOptions = {
  simulateDownloads: false,
  slot: "auto",
};

const DEV_KEY = `${APP_INFO.moduleId}.dev`;
/** Pre-rename keys, newest first - read so existing dev settings survive. */
const LEGACY_DEV_KEYS = ["ak3sync.dev", "kernel_flasher_webui.dev"] as const;

export function loadDevOptions(): DevOptions {
  try {
    const raw =
      localStorage.getItem(DEV_KEY) ??
      LEGACY_DEV_KEYS.map((k) => localStorage.getItem(k)).find((v) => v !== null) ??
      null;
    if (!raw) return DEFAULT_DEV_OPTIONS;
    const parsed = JSON.parse(raw) as Partial<DevOptions>;
    const slot: DevSlotOverride =
      parsed.slot === "_a" || parsed.slot === "_b" || parsed.slot === "single"
        ? parsed.slot
        : "auto";
    return { simulateDownloads: Boolean(parsed.simulateDownloads), slot };
  } catch {
    return DEFAULT_DEV_OPTIONS;
  }
}

export function saveDevOptions(opts: DevOptions): void {
  try {
    if (!opts.simulateDownloads && opts.slot === "auto") {
      localStorage.removeItem(DEV_KEY);
    } else {
      localStorage.setItem(DEV_KEY, JSON.stringify(opts));
    }
  } catch {
    // ignore (private mode etc.)
  }
}

export function isDevActive(opts: DevOptions): boolean {
  return opts.simulateDownloads || opts.slot !== "auto";
}

export function slotOverrideToTarget(slot: DevSlotOverride): TargetSlot | null {
  return slot === "_a" || slot === "_b" ? slot : null;
}

/* ------------------------------------------------------------------ */
/* Minimal STORE-only zip writer (no compression) - enough to produce a  */
/* real, openable archive with anykernel.sh / module.prop inside.       */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    const local = new Uint8Array(30 + name.length + size);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 10, true); // version needed
    lv.setUint16(6, 0, true); // flags
    lv.setUint16(8, 0, true); // method: store
    lv.setUint16(10, 0, true); // time
    lv.setUint16(12, 0x21, true); // date (1980-01-01)
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(f.data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 10, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + end.length);
  let p = 0;
  for (const l of locals) {
    out.set(l, p);
    p += l.length;
  }
  for (const c of centrals) {
    out.set(c, p);
    p += c.length;
  }
  out.set(end, p);
  return out;
}

function buildSyntheticPackage(
  meta: Omit<ActiveDownload, "progress" | "speedLabel" | "etaLabel">
): Uint8Array {
  const enc = new TextEncoder();
  const lower = meta.fileName.toLowerCase();
  const stamp = new Date().toISOString();
  const note = enc.encode(
    [
      "SIMULATED DOWNLOAD - AK3 Sync developer mode.",
      "This is NOT the real file. Do not flash it.",
      "",
      `file:   ${meta.fileName}`,
      `repo:   ${meta.repoSlug}`,
      `source: ${meta.sourceKind} ${meta.sourceLabel}`,
      `url:    ${meta.downloadUrl ?? "-"}`,
      `made:   ${stamp}`,
      "",
    ].join("\n")
  );

  if (lower.endsWith(".apk")) {
    return buildZip([
      { name: "AndroidManifest.xml", data: enc.encode("<!-- simulated -->\n") },
      { name: "SIMULATED.txt", data: note },
    ]);
  }

  const looksModule =
    !meta.hasAnyKernelSh &&
    /module|ksu|susfs|magisk/i.test(meta.fileName) &&
    !/ak3|anykernel/i.test(meta.fileName);

  if (looksModule) {
    return buildZip([
      {
        name: "module.prop",
        data: enc.encode(
          `id=simulated_module\nname=Simulated module\nversion=dev\nversionCode=1\nauthor=webui-dev\ndescription=Simulated download (${meta.fileName})\n`
        ),
      },
      { name: "customize.sh", data: enc.encode('ui_print "- simulated module"\n') },
      { name: "SIMULATED.txt", data: note },
    ]);
  }

  return buildZip([
    {
      name: "anykernel.sh",
      data: enc.encode(
        "### AnyKernel3 Ramdisk Mod Script (SIMULATED)\nproperties() { '\nkernel.string=Simulated kernel\ndo.devicecheck=0\n'; }\nblock=boot;\nis_slot_device=auto;\n"
      ),
    },
    {
      name: "META-INF/com/google/android/update-binary",
      data: enc.encode("#!/sbin/sh\n# simulated\n"),
    },
    { name: "Image", data: new Uint8Array(4096) },
    { name: "SIMULATED.txt", data: note },
  ]);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const t = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Pretend to download: animates progress against the real asset size
 * (~2.5 s), then writes a small but valid zip to the downloads store at the
 * exact same path a real download would use.
 */
export async function simulateDownloadToStore(
  meta: Omit<ActiveDownload, "progress" | "speedLabel" | "etaLabel">,
  options: {
    signal: AbortSignal;
    store?: FileStore | null;
    onProgress?: (p: DownloadProgress) => void;
  }
): Promise<DownloadResult> {
  const relPath = buildDownloadRelPath({
    repoSlug: meta.repoSlug,
    sourceKind: meta.sourceKind,
    sourceLabel: meta.sourceLabel,
    commitSha: meta.commitSha,
    fileName: meta.fileName,
  });

  const total = meta.sizeBytes && meta.sizeBytes > 0 ? meta.sizeBytes : 24 * 1024 * 1024;
  const steps = 20;
  const durationMs = 2400;
  const bps = total / (durationMs / 1000);
  const speed =
    bps >= 1024 * 1024
      ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
      : `${(bps / 1024).toFixed(1)} KB/s`;

  for (let i = 1; i <= steps; i++) {
    await sleep(durationMs / steps, options.signal);
    const remainingSec = ((steps - i) * durationMs) / steps / 1000;
    options.onProgress?.({
      progress: Math.min(99.5, (i / steps) * 100),
      speedLabel: `${speed} · sim`,
      etaLabel: remainingSec < 0.8 ? "<1s" : `~${Math.ceil(remainingSec)}s`,
    });
  }

  const bytes = buildSyntheticPackage(meta);
  const sha = await sha256Hex(bytes);
  const write = await writeBinaryFile(relPath, bytes, options.store ?? undefined);
  if (!write.ok) {
    throw new Error("Simulated download could not be saved (storage quota or permissions).");
  }

  return { relPath, bytes: bytes.byteLength, sha256: sha, verified: true };
}
