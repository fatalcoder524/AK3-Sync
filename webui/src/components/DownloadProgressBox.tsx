import { X } from "lucide-react";
import type { ActiveDownload } from "../types";
import { formatBytes } from "../data/mockData";
import { useTranslate } from "../i18n/context";

interface DownloadProgressBoxProps {
  download: ActiveDownload;
  onCancel: () => void;
}

export function DownloadProgressBox({ download, onCancel }: DownloadProgressBoxProps) {
  const t = useTranslate();
  const downloadedBytes = (download.sizeBytes * download.progress) / 100;
  const failed = Boolean(download.error);

  if (failed) {
    return (
      <div className="rounded-xl bg-canvas border border-rose-400/40 p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-rose-300 truncate">{t("app.downloadFailed")}</span>
          <button
            type="button"
            aria-label={t("app.dismissDownloadError")}
            onClick={onCancel}
            className="w-6 h-6 rounded-full flex items-center justify-center text-ink-3 hover:text-ink hover:bg-white/8 transition"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
        <p className="text-[11.5px] text-ink-2 leading-relaxed break-words">{download.error}</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-canvas border border-accent/35 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-ink truncate">{t("app.downloading")}<span className="text-ink-3 font-mono text-[10.5px]">({download.speedLabel})</span>
        </span>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[12px] font-mono font-semibold text-accent tabular-nums">
            {Math.round(download.progress)}%
          </span>
          <button
            type="button"
            aria-label={t("app.cancelDownload")}
            onClick={onCancel}
            className="w-6 h-6 rounded-full flex items-center justify-center text-ink-3 hover:text-ink hover:bg-white/8 transition"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="h-2 rounded-full bg-surface-active overflow-hidden">
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-150"
          style={{ width: `${download.progress}%` }}
        />
      </div>

      <div className="flex items-center justify-between text-[11px] font-mono text-ink-2 tabular-nums">
        <span>
          {formatBytes(downloadedBytes)} / {download.sizeLabel}
        </span>
        <span>
          {download.speedLabel} · {download.etaLabel}
        </span>
      </div>
    </div>
  );
}
