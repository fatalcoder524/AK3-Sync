import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Check,
  Cpu,
  Database,
  HardDrive,
  Loader2,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import {
  BACKEND_META,
  hasKernelSuIO,
  hasKernelSuNextIO,
  hasKernelSuShell,
  probeBackends,
  type BackendOption,
  type BackendPreference,
  type FileStoreBackend,
  type KernelSuMethod,
} from "../data/fileStore";

const hasKsuBridge = hasKernelSuIO() || hasKernelSuNextIO() || hasKernelSuShell();

/**
 * Binary downloads always go to /data/adb/<module_id>/downloads/ when any
 * KernelSU bridge exists (even if this backend is selected for cache).
 * OPFS can download only when no KernelSU bridge exists; other backends are
 * metadata-only.
 */
function downloadNote(id: FileStoreBackend): string | null {
  const t = useTranslate();
  if (id === "kernelsu") {
    return t("backend.downloadsAlwaysAdb");
  }
  if (id === "opfs") {
    return t("backend.downloadsWhy");
  }
  return null;
}

/**
 * The backend blurbs live in `fileStore.ts` as English defaults; the picker shows
 * a translated version when the dictionary has one and falls back otherwise.
 */
function backendDescription(
  id: FileStoreBackend,
  fallback: string,
  t: Translate
): string {
  const KEY_BY_ID: Partial<Record<FileStoreBackend, MessageKey>> = {
    opfs: "backend.descOpfs",
    indexedDb: "backend.descIndexedDb",
    localStorage: "backend.descLocalStorage",
    kernelsu: "backend.descKernelsu",
    memory: "backend.descMemory",
  };
  const key = KEY_BY_ID[id];
  return key ? t(key) : fallback;
}

import { formatBytes } from "../data/mockData";
import { Switch } from "./Switch";
import { useTranslate } from "../i18n/context";
import type { Translate } from "../i18n";
import type { MessageKey } from "../i18n/locales/en";

interface BackendPickerModalProps {
  open: boolean;
  activeBackend: FileStoreBackend;
  activeMethod?: KernelSuMethod;
  currentPreference: BackendPreference;
  hasCurrentData: boolean;
  onClose: () => void;
  onSelect: (target: BackendPreference, copyData: boolean) => Promise<void>;
}

function backendIcon(id: FileStoreBackend, method?: KernelSuMethod) {
  switch (id) {
    case "opfs":
      return HardDrive;
    case "indexedDb":
      return Database;
    case "localStorage":
      return Archive;
    case "kernelsu":
      return method === "shell" ? Terminal : HardDrive;
    case "memory":
      return Cpu;
  }
}

export function BackendPickerModal({
  open,
  activeBackend,
  activeMethod,
  currentPreference,
  hasCurrentData,
  onClose,
  onSelect,
}: BackendPickerModalProps) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(open);
  const [switching, setSwitching] = useState(false);
  const [options, setOptions] = useState<BackendOption[]>([]);
  const [autoResolved, setAutoResolved] = useState<FileStoreBackend>(activeBackend);
  const [selected, setSelected] = useState<BackendPreference>(currentPreference);
  const [copyData, setCopyData] = useState(true);

  useEffect(() => {
    if (!open) {
      setSwitching(false);
      return;
    }
    let cancelled = false;
    setSelected(currentPreference);
    setCopyData(true);
    setLoading(true);
    void probeBackends()
      .then((res) => {
        if (cancelled) return;
        setOptions(res.options);
        setAutoResolved(res.autoResolved);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, currentPreference]);

  useEffect(() => {
    if (!open || switching) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, switching, onClose]);

  if (!open) return null;

  const resolvedTarget: FileStoreBackend =
    selected === "auto" ? autoResolved : selected;
  const selectedOption =
    selected === "auto" ? undefined : options.find((o) => o.id === selected);
  const isBackendChange = resolvedTarget !== activeBackend;
  const methodUpgrade =
    resolvedTarget === "kernelsu" &&
    activeBackend === "kernelsu" &&
    activeMethod === "shell" &&
    (selectedOption?.method === "io" || selectedOption?.method === "next-io");
  const changesActiveBackend = isBackendChange || methodUpgrade;
  const unchanged = selected === currentPreference && !changesActiveBackend;
  const selectionUnavailable = Boolean(selectedOption && !selectedOption.available);

  const handleConfirm = async () => {
    if (switching || unchanged || selectionUnavailable) return;
    setSwitching(true);
    try {
      await onSelect(selected, isBackendChange && hasCurrentData ? copyData : false);
      onClose();
    } catch {
      // Error toast is handled by the caller; keep modal open so user can pick another backend
      setSwitching(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backend-picker-title"
    >
      <button
        type="button"
        aria-label={t("backend.closeAria")}
        disabled={switching}
        onClick={() => !switching && onClose()}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[364px] max-h-[88%] flex flex-col rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] overflow-hidden animate-modal-in">
        {/* Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-line flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="backend-picker-title"
              className="text-[16px] font-semibold tracking-[-0.015em] text-ink leading-tight"
            >{t("backend.title")}</h2>
            <p className="text-[11.5px] text-ink-2 mt-0.5 leading-tight">{t("backend.subtitle")}</p>
          </div>
          <button
            type="button"
            aria-label={t("common.close")}
            disabled={switching}
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 disabled:opacity-35 active:scale-95 transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain thin-scrollbar px-4 py-3.5 space-y-2.5">
          {loading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-[12.5px] text-ink-2">
              <Loader2 className="w-4 h-4 text-accent animate-spin" />{t("backend.checking")}</div>
          ) : (
            <>
              {/* Auto option */}
              <button
                type="button"
                disabled={switching}
                aria-pressed={selected === "auto"}
                onClick={() => setSelected("auto")}
                className={`w-full text-left rounded-2xl p-3 border transition flex items-start gap-2.5 disabled:opacity-60 ${
                  selected === "auto"
                    ? "bg-accent-soft/80 border-accent/60"
                    : "bg-canvas/70 border-line hover:border-line-strong"
                }`}
              >
                <div
                  className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
                    selected === "auto"
                      ? "bg-accent text-[#0B0D11]"
                      : "bg-surface-raised border border-line text-accent"
                  }`}
                >
                  <Sparkles className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[13px] font-semibold text-ink leading-tight">{t("common.auto")}</span>
                    <span className="px-1.5 py-0.5 rounded bg-accent-soft border border-accent/25 text-[9.5px] font-medium text-accent leading-none">{t("help.recommended")}</span>
                  </div>
                  <p className="text-[11px] text-ink-2 mt-1 leading-snug">
                    {t("backend.autoCaption", { label: BACKEND_META[autoResolved].label })}
                  </p>
                </div>
                <span
                  className={`mt-1 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                    selected === "auto"
                      ? "border-accent bg-accent text-[#0B0D11]"
                      : "border-ink-3"
                  }`}
                >
                  {selected === "auto" && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
              </button>

              <div className="pt-0.5 space-y-2">
                {options.map((opt) => {
                  const Icon = backendIcon(opt.id, opt.method);
                  const isSelected = selected === opt.id;
                  const isActive = opt.id === activeBackend;
                  const disabled = !opt.available || switching;

                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={disabled}
                      aria-pressed={isSelected}
                      onClick={() => opt.available && setSelected(opt.id)}
                      className={`w-full text-left rounded-2xl p-3 border transition flex items-start gap-2.5 ${
                        !opt.available
                          ? "bg-canvas/35 border-line/60 opacity-55 cursor-not-allowed"
                          : isSelected
                          ? "bg-accent-soft/80 border-accent/60"
                          : "bg-surface-raised/55 border-line hover:border-line-strong"
                      }`}
                    >
                      <div
                        className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
                          !opt.available
                            ? "bg-canvas border border-line text-ink-3"
                            : isSelected
                            ? "bg-accent text-[#0B0D11]"
                            : "bg-canvas border border-line text-ink-2"
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[13px] font-semibold text-ink leading-tight">
                            {opt.pickerTitle}
                          </span>
                          {isActive && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-400/12 text-emerald-300 text-[9.5px] font-medium leading-none">{t("common.active")}</span>
                          )}
                          {opt.id === "kernelsu" && opt.method === "shell" && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-400/12 text-amber-300 text-[9.5px] font-medium leading-none">{t("backend.shellFallback")}</span>
                          )}
                          {opt.id === "kernelsu" && opt.method === "io" && (
                            <span className="px-1.5 py-0.5 rounded bg-accent-soft border border-accent/25 text-accent text-[9.5px] font-medium leading-none">{t("backend.nativeIo")}</span>
                          )}
                          {opt.id === "kernelsu" && opt.method === "next-io" && (
                            <span className="px-1.5 py-0.5 rounded bg-accent-soft border border-accent/25 text-accent text-[9.5px] font-medium leading-none">{t("backend.ksuNextIo")}</span>
                          )}
                          {!opt.available && (
                            <span className="px-1.5 py-0.5 rounded bg-canvas border border-line text-ink-3 text-[9.5px] font-medium leading-none">
                              {t("backend.unavailable")}
                            </span>
                          )}
                          {opt.available && !opt.persistent && !isActive && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-400/12 text-amber-300 text-[9.5px] font-medium leading-none">
                              {t("backend.sessionBadge")}
                            </span>
                          )}
                        </div>

                        <p className="text-[11px] text-ink-2 mt-1 leading-snug">
                          {backendDescription(opt.id, opt.shortDesc, t)}
                        </p>

                        {opt.available && !hasKsuBridge && opt.id !== "opfs" && (
                          <p className="text-[10.5px] font-mono text-rose-300/80 mt-1 leading-snug">{t("backend.metadataOnly")}</p>
                        )}

                        {opt.available && downloadNote(opt.id) && (
                          <p className="text-[10.5px] font-mono text-accent/80 mt-1 leading-snug">
                            {downloadNote(opt.id)}
                          </p>
                        )}

                        {(!opt.available || opt.method === "shell") && opt.reason && (
                          <p className="text-[10.5px] font-mono text-amber-300/85 mt-1 leading-snug break-words">
                            {opt.reason}
                          </p>
                        )}

                        {opt.available && opt.fileCount > 0 && (
                          <p className="text-[10.5px] font-mono text-ink-3 mt-1 tabular-nums">
                            {t("backend.filesStored", {
                              count: opt.fileCount,
                              size: formatBytes(opt.totalBytes),
                            })}
                          </p>
                        )}
                      </div>

                      <span
                        className={`mt-1 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                          isSelected
                            ? "border-accent bg-accent text-[#0B0D11]"
                            : "border-ink-3"
                        }`}
                      >
                        {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Copy data toggle when changing the active backend */}
              {isBackendChange && hasCurrentData && !selectionUnavailable && (
                <div
                  onClick={() => !switching && setCopyData((v) => !v)}
                  className="rounded-2xl bg-canvas border border-line p-3 flex items-start justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-medium text-ink leading-snug">{t("backend.copyCurrent")}</p>
                    <p className="text-[11px] text-ink-2 mt-0.5 leading-snug">
                      {copyData
                        ? resolvedTarget === "kernelsu"
                          ? t("backend.copiesAdb")
                          : t("backend.copiesNew")
                        : t("backend.loadsExisting")}
                    </p>
                  </div>
                  <div onClick={(e) => e.stopPropagation()} className="pt-0.5">
                    <Switch
                      checked={copyData}
                      disabled={switching}
                      onChange={setCopyData}
                      ariaLabel={t("backend.copyToNew")}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line bg-surface flex items-center gap-2">
          <button
            type="button"
            disabled={switching}
            onClick={onClose}
            className="h-10 px-4 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink disabled:opacity-40 active:scale-[0.98] transition"
          >{t("common.cancel")}</button>
          <button
            type="button"
            disabled={loading || switching || unchanged || selectionUnavailable}
            onClick={() => void handleConfirm()}
            className="flex-1 h-10 px-3 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold disabled:opacity-40 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
          >
            {switching ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {copyData && changesActiveBackend && hasCurrentData
                  ? t("backend.copying")
                  : t("backend.switching")}
              </>
            ) : unchanged ? (
              t("common.selected")
            ) : methodUpgrade ? (
              t("backend.useNative")
            ) : changesActiveBackend ? (
              t("backend.choose")
            ) : (
              t("backend.savePreference")
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
