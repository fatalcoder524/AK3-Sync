import { useMemo } from "react";
import { Copy, GitCommitHorizontal, Tag } from "lucide-react";
import type {
  ActiveDownload,
  DownloadedPackage,
  InstallRecord,
  ReleaseAsset,
  ReleaseItem,
  RepoFilters,
} from "../types";
import { getReleaseAssets } from "../data/mockData";
import { FileBrowserSheet, type BrowsableFile } from "./FileBrowserSheet";
import { useTranslate } from "../i18n/context";

interface ReleaseDetailSheetProps {
  release: ReleaseItem | null;
  filters: RepoFilters;
  onClose: () => void;
  activeDownload: ActiveDownload | null;
  downloadedByAsset: Record<string, DownloadedPackage>;
  latestInstallByAsset: Record<string, InstallRecord>;
  onStartDownload: (release: ReleaseItem, asset: ReleaseAsset) => void;
  onCancelDownload: () => void;
  onInstall: (pkg: DownloadedPackage) => void;
  onViewLog: (record: InstallRecord) => void;
  onCopy: (text: string, label: string) => void;
}

export function ReleaseDetailSheet({
  release,
  filters,
  onClose,
  activeDownload,
  downloadedByAsset,
  latestInstallByAsset,
  onStartDownload,
  onCancelDownload,
  onInstall,
  onViewLog,
  onCopy,
}: ReleaseDetailSheetProps) {
  const t = useTranslate();
  const assets = useMemo(() => (release ? getReleaseAssets(release) : []), [release]);

  const files = useMemo<BrowsableFile[]>(
    () =>
      assets.map((a) => ({
        id: a.id,
        name: a.name,
        sizeLabel: a.sizeLabel,
        extKind: a.extKind,
        hasAnyKernelSh: a.hasAnyKernelSh,
      })),
    [assets]
  );

  return (
    <FileBrowserSheet
      open={Boolean(release)}
      entityKey={release?.id ?? null}
      title={release ? release.tag : ""}
      subtitle={release ? `${release.repoSlug} · ${release.publishedAt}` : ""}
      files={files}
      filters={filters}
      sourceKind="release"
      activeDownload={activeDownload}
      downloadedByAsset={downloadedByAsset}
      latestInstallByAsset={latestInstallByAsset}
      onClose={onClose}
      onStartDownload={(fileId) => {
        if (!release) return;
        const asset = assets.find((a) => a.id === fileId);
        if (asset) onStartDownload(release, asset);
      }}
      onCancelDownload={onCancelDownload}
      onInstall={onInstall}
      onViewLog={onViewLog}
      headerSlot={
        release && (
          <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-canvas border border-line px-3 py-2 flex items-center gap-1.5 min-w-0">
              <Tag className="w-3.5 h-3.5 text-accent shrink-0" />
              <span className="font-mono text-[12.5px] font-semibold text-ink truncate">
                {release.tag}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onCopy(release.commitSha, t("common.commitHash"))}
              className="rounded-xl bg-canvas border border-line px-3 py-2 flex items-center justify-between gap-1.5 hover:border-line-strong active:scale-[0.98] transition min-w-0"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <GitCommitHorizontal className="w-3.5 h-3.5 text-ink-2 shrink-0" />
                <span className="font-mono text-[12.5px] font-semibold text-ink truncate">
                  {release.commitSha}
                </span>
              </span>
              <Copy className="w-3 h-3 text-ink-3 shrink-0" />
            </button>
          </div>

          {/* Tag date is authoritative; upload date kept for reference */}
          <p className="text-[10.5px] font-mono text-ink-3 px-0.5 truncate">
            {t("release.tagged", { date: release.publishedAt })}
            {release.uploadedAt ? t("release.uploadedSuffix", { when: release.uploadedRelative ?? "" }) : ""}
          </p>
          </div>
        )
      }
    />
  );
}
