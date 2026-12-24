import { useEffect, useRef, useState } from "react";
import { Copy, Download, FileJson, Loader2, ShieldCheck, Trash2, X } from "lucide-react";
import { isCachePath, readFileForInspect, type InspectedFile } from "../data/storage";
import { formatBytes, formatDateTime, relativeFromNow } from "../data/mockData";
import type { ConfirmRequest } from "./ConfirmModal";
import { useTranslate } from "../i18n/context";

interface JsonFileModalProps {
  filePath: string | null;
  summary?: string;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
  onDownload: (filePath: string) => void;
  onDeleteCacheFile: (filePath: string) => void;
  requestConfirm: (req: ConfirmRequest) => void;
}

export function JsonFileModal({
  filePath,
  summary,
  onClose,
  onCopy,
  onDownload,
  onDeleteCacheFile,
  requestConfirm,
}: JsonFileModalProps) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [inspected, setInspected] = useState<InspectedFile | null>(null);

  useEffect(() => {
    if (!filePath) {
      setInspected(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setInspected(null);
    void readFileForInspect(filePath)
      .then((res) => {
        if (!cancelled) {
          setInspected(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInspected(null);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  useEffect(() => {
    if (!filePath) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filePath, onClose]);

  if (!filePath) return null;

  // Any cached GitHub data can be re-fetched; config and history cannot.
  const isCacheFile = isCachePath(filePath);

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="json-file-modal-title"
    >
      <button
        type="button"
        aria-label={t("modal.closePreview")}
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[372px] h-[78%] max-h-[600px] flex flex-col rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] overflow-hidden animate-modal-in">
        {/* Header */}
        <div className="shrink-0 px-4 pt-3.5 pb-3 border-b border-line flex items-start justify-between gap-2.5">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-accent-soft border border-accent/25 text-accent flex items-center justify-center shrink-0 mt-0.5">
              <FileJson className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="json-file-modal-title"
                className="text-[14px] font-mono font-semibold text-ink truncate leading-tight"
              >
                {filePath}
              </h2>
              <p className="text-[10.5px] font-mono text-ink-3 truncate mt-1 leading-tight">
                {inspected
                  ? `${inspected.backendLabel} · ${formatBytes(inspected.bytes)}`
                  : t("common.loadingFile")}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label={t("common.close")}
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 active:scale-95 transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Metadata strip */}
        {inspected && (summary || inspected.timestamp || inspected.tokenRedacted) && (
          <div className="shrink-0 px-4 py-2 bg-canvas/70 border-b border-line space-y-1 text-[11px]">
            <div className="flex items-center justify-between gap-2 font-mono text-ink-2">
              <span className="truncate">{summary ?? inspected.fullPath}</span>
              {inspected.timestamp && (
                <span
                  className="text-ink-3 shrink-0 tabular-nums"
                  title={formatDateTime(new Date(inspected.timestamp))}
                >
                  {inspected.timestampKind === "fetched"
                    ? t("json.fetched", { when: relativeFromNow(inspected.timestamp) })
                    : t("json.updated", { when: relativeFromNow(inspected.timestamp) })}
                </span>
              )}
            </div>
            {inspected.tokenRedacted && (
              <p className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300/90">
                <ShieldCheck className="w-3 h-3 shrink-0" />
                {t("json.tokenRedacted")}
              </p>
            )}
          </div>
        )}

        {/* JSON Preview Body */}
        <div className="flex-1 min-h-0 overflow-auto overscroll-contain bg-[#06080B] thin-scrollbar">
          {loading ? (
            <div className="h-full flex items-center justify-center gap-2 text-[12px] text-ink-2">
              <Loader2 className="w-4 h-4 text-accent animate-spin" />
              {t("json.reading", { path: filePath })}
            </div>
          ) : !inspected ? (
            <div className="h-full flex items-center justify-center px-6 text-center text-[12.5px] text-ink-3">{t("json.notOnDisk")}</div>
          ) : (
            <div className="p-3.5 space-y-3">
              <pre className="font-mono text-[11px] leading-[1.55] text-ink/90 whitespace-pre-wrap break-all select-text m-0">
                {inspected.preview}
                {inspected.truncated ? "\n..." : ""}
              </pre>
              {inspected.truncated && (
                <p className="rounded-lg bg-surface border border-line px-2.5 py-2 text-[10.5px] font-mono text-ink-2">
                  {t("json.truncatedNote", { size: formatBytes(inspected.bytes) })}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line bg-surface flex items-center gap-2">
          <button
            type="button"
            disabled={!inspected}
            onClick={() => {
              if (!inspected) return;
              onCopy(
                inspected.preview,
                inspected.truncated ? t("common.jsonPreview") : filePath
              );
            }}
            className="h-10 px-3 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink disabled:opacity-40 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 shrink-0"
          >
            <Copy className="w-3.5 h-3.5 text-ink-2" />
            {inspected?.truncated ? t("json.previewButton") : t("common.copy")}
          </button>

          <button
            type="button"
            disabled={!inspected}
            onClick={() => onDownload(filePath)}
            className="flex-1 h-10 px-3 rounded-xl bg-accent text-[#0B0D11] text-[12.5px] font-semibold disabled:opacity-40 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            {t("common.download")}
          </button>

          {isCacheFile && (
            <button
              type="button"
              disabled={!inspected}
              aria-label={`Delete ${filePath}`}
              title={`Delete ${filePath}`}
              onClick={() => {
                requestConfirm({
                  title: `Delete ${filePath}?`,
                  body: t("modal.deleteFileBody"),
                  actionLabel: t("history.deleteFile"),
                  onConfirm: () => {
                    onDeleteCacheFile(filePath);
                    onClose();
                  },
                });
              }}
              className="w-10 h-10 rounded-xl bg-surface-raised border border-line text-rose-300 hover:bg-rose-400/10 hover:border-rose-400/25 disabled:opacity-40 active:scale-95 transition flex items-center justify-center shrink-0"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
