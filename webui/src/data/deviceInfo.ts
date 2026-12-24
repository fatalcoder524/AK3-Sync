import type { TargetSlot } from "../types";
import { hasKernelSuShell, runKsuExec } from "./ksuExec";
import { hasKernelSuIO, hasKernelSuNextIO } from "./ksuIOStore";

export interface DeviceSlotInfo {
  /** True only when the device reports an A/B slot suffix. */
  hasAb: boolean;
  /** Slot containing the running system; `"_a"` when unknown/single-slot. */
  activeSlot: TargetSlot;
  /** Raw `ro.boot.slot_suffix` value, e.g. `"_a"`. */
  rawSuffix: string | null;
  /** Where the answer came from. */
  source: "getprop" | "assumed" | "override";
  /** True when any KernelSU/KSU-Next bridge is present (dev tools hidden). */
  ksuAvailable: boolean;
  /** Human label for the header chip. */
  label: string;
}

export const DEFAULT_SLOT_INFO: DeviceSlotInfo = {
  hasAb: false,
  activeSlot: "_a",
  rawSuffix: null,
  source: "assumed",
  label: "Single slot",
  ksuAvailable: false,
};

const PROBE_TIMEOUT_MS = 5_000;

function shellAvailable(): boolean {
  return hasKernelSuShell() || hasKernelSuIO() || hasKernelSuNextIO();
}

function normalizeSuffix(raw: string): TargetSlot | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value === "_a" || value === "a") return "_a";
  if (value === "_b" || value === "b") return "_b";
  return null;
}

/**
 * Detect the device's slot layout.
 *
 * `/data/adb` access needs root, so this only asks the shell when a KernelSU
 * bridge exists:
 *
 *   getprop ro.boot.slot_suffix   ->  "_a"   (A/B device)
 *
 * With no bridge - or an empty/odd value - the device is treated as a
 * single-slot one (target `/dev/block/by-name/boot`, no `_a` suffix), which is
 * what non-A/B hardware expects.
 */
export async function detectDeviceSlots(): Promise<DeviceSlotInfo> {
  if (!shellAvailable()) return DEFAULT_SLOT_INFO;

  const probe = async (prop: string): Promise<string> => {
    try {
      const res = await runKsuExec(`getprop ${prop}`, PROBE_TIMEOUT_MS);
      if (res.errno !== 0) return "";
      return res.stdout.trim();
    } catch {
      return "";
    }
  };

  let raw = await probe("ro.boot.slot_suffix");
  let slot = normalizeSuffix(raw);

  // Some devices expose `ro.boot.slot` ("a"/"b") instead of the suffix form.
  if (!slot) {
    const alt = await probe("ro.boot.slot");
    const altSlot = normalizeSuffix(alt);
    if (altSlot) {
      slot = altSlot;
      raw = alt.trim();
    }
  }

  if (!slot) return { ...DEFAULT_SLOT_INFO, ksuAvailable: true };

  return {
    hasAb: true,
    activeSlot: slot,
    rawSuffix: raw || slot,
    source: "getprop",
    label: slot === "_a" ? "Slot A" : "Slot B",
    ksuAvailable: true,
  };
}

export type SlotOverride = "auto" | "_a" | "_b" | "single";

export const SLOT_OVERRIDE_OPTIONS: ReadonlyArray<{
  id: SlotOverride;
  label: string;
}> = [
  { id: "auto", label: "Auto" },
  { id: "_a", label: "A" },
  { id: "_b", label: "B" },
  { id: "single", label: "Single" },
];

/**
 * Merge the detected layout with the user's override.
 * `"auto"` keeps the `getprop` result untouched (default behaviour).
 */
export function applySlotOverride(
  detected: DeviceSlotInfo,
  override: SlotOverride | undefined
): DeviceSlotInfo {
  if (!override || override === "auto") return detected;

  if (override === "single") {
    return {
      ...detected,
      hasAb: false,
      activeSlot: "_a",
      label: "Single slot",
      source: "override",
    };
  }

  return {
    ...detected,
    hasAb: true,
    activeSlot: override,
    label: override === "_a" ? "Slot A" : "Slot B",
    source: "override",
  };
}
