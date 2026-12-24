import {
  DEFAULT_MODULE_METADATA,
  type ModuleMetadata,
} from "./appInfo";
import { hasKernelSuShell, runKsuExec, shQuote } from "./ksuExec";
import {
  hasKernelSuIO,
  hasKernelSuNextIO,
  readTextWithNativeKsu,
} from "./ksuIOStore";

interface KsuModuleBridge {
  moduleInfo?: () => unknown;
  exec?: unknown;
  io?: unknown;
}

export interface ParsedModuleProp {
  moduleId?: string;
  name?: string;
  version?: string;
  versionCode?: string;
  moduleDir?: string;
}

export interface SyncModuleResolution {
  metadata: ModuleMetadata;
  partial: ParsedModuleProp;
  hintModuleDir?: string;
  complete: boolean;
}

const DEFAULT_MODULE_PATH = `/data/adb/modules/${DEFAULT_MODULE_METADATA.moduleId}/module.prop`;
const WEBUI_SCAN_MARKER = DEFAULT_MODULE_METADATA.moduleId;

function cleanString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanModuleDir(value: unknown): string | undefined {
  const dir = cleanString(value);
  if (!dir || dir.includes("\0")) return undefined;
  return dir.replace(/\/+$/, "") || undefined;
}

function isComplete(fields: ParsedModuleProp): boolean {
  return Boolean(fields.name && fields.version && fields.versionCode && fields.moduleId);
}

function hasAnyField(fields: ParsedModuleProp): boolean {
  return Boolean(fields.name || fields.version || fields.versionCode || fields.moduleId);
}

function mergeParsed(primary: ParsedModuleProp, secondary: ParsedModuleProp): ParsedModuleProp {
  return {
    moduleId: primary.moduleId ?? secondary.moduleId,
    name: primary.name ?? secondary.name,
    version: primary.version ?? secondary.version,
    versionCode: primary.versionCode ?? secondary.versionCode,
    moduleDir: primary.moduleDir ?? secondary.moduleDir,
  };
}

function toMetadata(
  fields: ParsedModuleProp,
  source: ModuleMetadata["source"]
): ModuleMetadata {
  return {
    name: fields.name ?? DEFAULT_MODULE_METADATA.name,
    version: fields.version ?? DEFAULT_MODULE_METADATA.version,
    versionCode: fields.versionCode ?? DEFAULT_MODULE_METADATA.versionCode,
    moduleId: fields.moduleId ?? DEFAULT_MODULE_METADATA.moduleId,
    moduleDir: fields.moduleDir,
    source: hasAnyField(fields) ? source : "default",
  };
}

/** True when running inside a KernelSU (or compatible fork) WebView bridge. */
export function hasKsuWebApi(): boolean {
  if (typeof window === "undefined") return false;
  const ksu = (window as unknown as { ksu?: KsuModuleBridge }).ksu;
  return Boolean(ksu && typeof ksu === "object");
}

/**
 * Parse `key=value` lines from a KernelSU / Magisk `module.prop` file.
 * Handles UTF-8 BOM, CRLF endings, comments, and `=` inside values.
 */
export function parseModuleProp(raw: string): ParsedModuleProp {
  const result: ParsedModuleProp = {};
  const cleaned = raw.replace(/^\uFEFF/, "");

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    const val = cleanString(line.slice(eq + 1));
    if (!val) continue;

    if (key === "id" && !result.moduleId) result.moduleId = val;
    else if (key === "name" && !result.name) result.name = val;
    else if (key === "version" && !result.version) result.version = val;
    else if (key === "versionCode" && !result.versionCode) result.versionCode = val;
    else if (key === "moduleDir" && !result.moduleDir) result.moduleDir = cleanModuleDir(val);
  }

  return result;
}

function readKsuWebApiModuleInfo(): ParsedModuleProp | null {
  if (typeof window === "undefined") return null;
  const winKsu = (window as unknown as { ksu?: KsuModuleBridge }).ksu;
  if (!winKsu || typeof winKsu.moduleInfo !== "function") return null;

  let raw: unknown;
  try {
    raw = winKsu.moduleInfo();
  } catch (err) {
    console.warn("[ak3-sync/moduleProp] ksu.moduleInfo() threw:", err);
    return null;
  }

  if (!raw) return null;

  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // Some custom WebViews might return raw module.prop text directly.
      const asProp = parseModuleProp(trimmed);
      return hasAnyField(asProp) || asProp.moduleDir ? asProp : null;
    }
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  if (!obj) return null;

  const parsed: ParsedModuleProp = {
    moduleDir: cleanModuleDir(obj.moduleDir ?? obj.dir),
    moduleId: cleanString(obj.id),
    name: cleanString(obj.name),
    version: cleanString(obj.version),
    versionCode: cleanString(obj.versionCode),
  };

  return hasAnyField(parsed) || parsed.moduleDir ? parsed : null;
}

/**
 * Tier 1 (synchronous): read module metadata from KSU WebAPIs (`ksu.moduleInfo()`
 * and, if `moduleDir` is known or shell is absent, `ksu.io` on `module.prop`).
 */
export function resolveModuleMetadataSync(): SyncModuleResolution {
  if (!hasKsuWebApi()) {
    return {
      metadata: DEFAULT_MODULE_METADATA,
      partial: {},
      complete: true,
    };
  }

  let fields: ParsedModuleProp = readKsuWebApiModuleInfo() ?? {};
  const hintModuleDir = fields.moduleDir;

  if (!isComplete(fields) && (hasKernelSuIO() || hasKernelSuNextIO())) {
    const candidatePath = hintModuleDir
      ? `${hintModuleDir}/module.prop`
      : !hasKernelSuShell()
      ? DEFAULT_MODULE_PATH
      : null;

    if (candidatePath) {
      const propText = readTextWithNativeKsu(candidatePath);
      if (propText) {
        fields = mergeParsed(fields, parseModuleProp(propText));
      }
    }
  }

  const complete = isComplete(fields);
  return {
    metadata: toMetadata(fields, "webapi"),
    partial: fields,
    hintModuleDir: fields.moduleDir ?? hintModuleDir,
    complete,
  };
}

/**
 * Build a POSIX shell command to locate this module's `module.prop` and parse
 * `id`, `name`, `version`, and `versionCode` without requiring `ksu.moduleInfo()`.
 */
export function buildModulePropShellCommand(
  hintModuleDir?: string,
  modulesBaseDir: string = "/data/adb/modules"
): string {
  const qBase = shQuote(modulesBaseDir.replace(/\/+$/, ""));
  const qDefaultProp = shQuote(
    `${modulesBaseDir.replace(/\/+$/, "")}/${DEFAULT_MODULE_METADATA.moduleId}/module.prop`
  );
  const qMarker = shQuote(WEBUI_SCAN_MARKER);

  const checks: string[] = [];
  if (hintModuleDir) {
    const qHintProp = shQuote(`${hintModuleDir.replace(/\/+$/, "")}/module.prop`);
    checks.push(`if [ -f ${qHintProp} ]; then prop=${qHintProp}`);
  }
  const cwdBranch =
    `[ -f "./module.prop" ] && [ -d "./webroot" ]; then prop="./module.prop"` +
    `; elif [ -f "../module.prop" ] && [ -f "./index.html" ]; then prop="../module.prop"` +
    `; elif [ -f ${qDefaultProp} ]; then prop=${qDefaultProp}`;

  const head =
    checks.length > 0 ? `${checks[0]}; elif ${cwdBranch}` : `if ${cwdBranch}`;

  return [
    `prop=""`,
    `${head}`,
    `else`,
    `  for d in ${qBase}/*; do`,
    `    [ -f "$d/module.prop" ] && [ -f "$d/webroot/index.html" ] || continue`,
    `    if grep -Fq ${qMarker} "$d/webroot/index.html" 2>/dev/null; then`,
    `      prop="$d/module.prop"`,
    `      break`,
    `    fi`,
    `  done`,
    `fi`,
    `[ -n "$prop" ] || exit 44`,
    `dir=$(cd "\${prop%/module.prop}" 2>/dev/null && pwd || printf '%s' "\${prop%/module.prop}")`,
    `printf 'moduleDir=%s\\n' "$dir"`,
    `(sed '1s/^\uFEFF//' "$prop" 2>/dev/null || cat "$prop") | tr -d '\\r' | grep -E '^[[:space:]]*(id|name|version|versionCode)=' || true`,
  ].join("\n");
}

/**
 * Resolve module title, version, versionCode, and module ID:
 *   1. KSU WebAPI (`ksu.moduleInfo()`, plus `ksu.io` if `moduleDir` is known)
 *   2. Shell commands via `ksu.exec` to locate & parse `module.prop`
 *   3. Default fallback (`AK3 Sync`, `v0.0.0 (000)`, `ak3sync`)
 */
export async function resolveModuleMetadata(
  modulesBaseDir: string = "/data/adb/modules"
): Promise<ModuleMetadata> {
  const sync = resolveModuleMetadataSync();
  if (!hasKsuWebApi() || sync.complete) {
    return sync.metadata;
  }

  let fields: ParsedModuleProp = sync.partial;
  let usedShell = false;

  if (hasKernelSuShell()) {
    try {
      const cmd = buildModulePropShellCommand(sync.hintModuleDir, modulesBaseDir);
      const res = await runKsuExec(cmd, 5_000);
      if (res.errno === 0 && res.stdout) {
        const parsed = parseModuleProp(res.stdout);
        if (hasAnyField(parsed)) {
          fields = mergeParsed(fields, parsed);
          usedShell = true;
        }
      }
    } catch {
      // Fall through to partial WebAPI values or defaults
    }
  }

  if (usedShell) {
    return toMetadata(fields, "shell");
  }
  return toMetadata(fields, hasAnyField(fields) ? "webapi" : "default");
}
