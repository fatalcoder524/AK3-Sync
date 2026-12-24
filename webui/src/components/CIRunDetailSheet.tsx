import { useMemo } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import type {
  ActiveDownload,
  CIArtifact,
  CIRun,
  DownloadedPackage,
  InstallRecord,
  RepoFilters,
} from "../types";
import { getCIRunArtifacts } from "../data/mockData";
import { FileBrowserSheet, type BrowsableFile } from "./FileBrowserSheet";
import { useTranslate } from "../i18n/context";

interface CIRunDetailSheetProps {
  run: CIRun | null;
  filters: RepoFilters;
  activeDownload: ActiveDownload | null;
  downloadedByAsset: Record<string, DownloadedPackage>;
  latestInstallByAsset: Record<string, InstallRecord>;
  onClose: () => void;
  onStartDownload: (run: CIRun, artifact: CIArtifact) => void;
  onCancelDownload: () => void;
  onInstall: (pkg: DownloadedPackage) => void;
  onViewLog: (record: InstallRecord) => void;
  onCopy: (text: string, label: string) => void;
  onRefreshRun: (runId: string) => void;
  refreshing: boolean;
}

export function CIRunDetailSheet({
  run,
  filters,
  activeDownload,
  downloadedByAsset,
  latestInstallByAsset,
  onClose,
  onStartDownload,
  onCancelDownload,
  onInstall,
  onViewLog,
  onCopy,
  onRefreshRun,
  refreshing,
}: CIRunDetailSheetProps) {
  const t = useTranslate();
  const artifacts = useMemo(() => (run ? getCIRunArtifacts(run) : []), [run]);

  const files = useMemo<BrowsableFile[]>(
    () =>
      artifacts.map((a) => ({
        id: a.id,
        name: a.fileName,
        sizeLabel: a.sizeLabel,
        extKind: a.extKind,
        hasAnyKernelSh: a.hasAnyKernelSh,
      })),
    [artifacts]
  );

  return (
    <FileBrowserSheet
      open={Boolean(run)}
      entityKey={run?.id ?? null}
      title={run ? `${run.workflowName} #${run.runNumber}` : ""}
      subtitle={run ? `${run.repoSlug} · ${run.createdRelative}` : ""}
      files={files}
      filters={filters}
      sourceKind="ci"
      rightCaption={
        run ? (
          <span className="inline-flex items-center gap-1">
            <Clock className="w-3 h-3" />
            {run.duration}
          </span>
        ) : undefined
      }
      activeDownload={activeDownload}
      downloadedByAsset={downloadedByAsset}
      latestInstallByAsset={latestInstallByAsset}
      onClose={onClose}
      onStartDownload={(fileId) => {
        if (!run) return;
        const art = artifacts.find((a) => a.id === fileId);
        if (art) onStartDownload(run, art);
      }}
      onCancelDownload={onCancelDownload}
      onInstall={onInstall}
      onViewLog={onViewLog}
      headerSlot={
        run && (
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-canvas border border-line px-3 py-2 flex items-center gap-1.5 min-w-0">
              {run.status === "success" && (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              )}
              {run.status === "in_progress" && (
                <Loader2 className="w-3.5 h-3.5 text-accent animate-spin shrink-0" />
              )}
              {run.status === "failure" && (
                <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
              )}
              {run.status === "cancelled" && (
                <AlertCircle className="w-3.5 h-3.5 text-ink-3 shrink-0" />
              )}
              <GitBranch className="w-3 h-3 text-ink-3 shrink-0" />
              <span className="font-mono text-[12px] font-semibold text-ink truncate">
                {run.branch}
              </span>
            </div>

            <button
              type="button"
              onClick={() => onCopy(run.commitSha, t("common.commitHash"))}
              className="rounded-xl bg-canvas border border-line px-3 py-2 flex items-center justify-between gap-1.5 hover:border-line-strong active:scale-[0.98] transition min-w-0"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <GitCommitHorizontal className="w-3.5 h-3.5 text-ink-2 shrink-0" />
                <span className="font-mono text-[12.5px] font-semibold text-ink truncate">
                  {run.commitSha}
                </span>
              </span>
              <Copy className="w-3 h-3 text-ink-3 shrink-0" />
            </button>

            <button
              type="button"
              disabled={refreshing}
              onClick={() => onRefreshRun(run.id)}
              className="col-span-2 h-8 rounded-xl bg-surface-raised border border-line text-[11.5px] font-medium text-ink-2 hover:text-accent hover:border-accent/40 disabled:opacity-50 active:scale-[0.99] transition inline-flex items-center justify-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin text-accent" : ""}`} />
              {refreshing ? t("ci.refreshingRun") : t("ci.refreshRun")}
            </button>
          </div>
        )
      }
      emptyState={
        run && (
          <div className="px-4 py-7 text-center space-y-1">
            <p className="text-[13.5px] font-medium text-ink">
              {!run.artifactsLoaded
                ? t("ci.artifactsLoading")
                : run.status === "in_progress"
                ? t("ci.artifactsEmptyHint")
                : t("ci.artifactsEmpty")}
            </p>
            <p className="text-[12px] text-ink-2">
              {!run.artifactsLoaded
                ? t("ci.artifactsLoadingHint")
                : run.status === "in_progress"
                ? `Running for ${run.duration}. Refresh once complete.`
                : run.status === "cancelled"
                ? `Cancelled after ${run.duration} - no artifacts were uploaded.`
                : `Failed after ${run.duration} before uploading artifacts.`}
            </p>
          </div>
        )
      }
    />
  );
}
