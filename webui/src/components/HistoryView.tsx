import { useEffect, useMemo, useState } from "react";
import { reportViewReady } from "../data/perf";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileText,
  FolderArchive,
  GitBranch,
  GitCommitHorizontal,
  HelpCircle,
  Search,
  Tag,
  Trash2,
  Workflow,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useTranslate } from "../i18n/context";
import { markTap } from "../data/perf";
import type {
  ActiveDownload,
  DownloadedPackage,
  InstallRecord,
  PackageKind,
} from "../types";
import { PAGE_SIZE, formatBytes } from "../data/mockData";
import { installActionLabel } from "../i18n/labels";
import { DownloadProgressBox } from "./DownloadProgressBox";
import { PackageBadge } from "./PackageBadge";
import { Pagination } from "./Pagination";
import type { ConfirmRequest } from "./ConfirmModal";

type SourceFilter = "all" | "release" | "ci";
type KindFilter = "all" | PackageKind;

interface MergedHistoryEntry {
  assetId: string;
  fileName: string;
  sizeLabel: string;
  packageKind: PackageKind;
  sourceKind: "release" | "ci";
  sourceLabel: string;
  workflowName?: string;
  branch?: string;
  commitSha: string;
  repoSlug: string;
  download?: DownloadedPackage;
  /** False when the binary is gone from disk (deleted outside the app). */
  present: boolean;
  installs: InstallRecord[]; // sorted newest-first
  sortOrder: number;
}

interface HistoryViewProps {
  downloads: DownloadedPackage[];
  installs: InstallRecord[];
  installsByAsset: Record<string, InstallRecord[]>;
  expandedAssets: Record<string, boolean>;
  onToggleExpandAsset: (assetId: string) => void;
  activeDownload: ActiveDownload | null;
  onCancelDownload: () => void;
  onInstall: (pkg: DownloadedPackage) => void;
  onDeleteDownload: (assetId: string) => void;
  onDeleteAssetInstalls: (assetId: string) => void;
  onViewLog: (record: InstallRecord) => void;
  onDeleteInstall: (recordId: string) => void;
  onScrollTop: () => void;
  requestConfirm: (req: ConfirmRequest) => void;
  /** True while the cached data is still being read off the device. */
  cacheLoading?: boolean;
}

export function HistoryView({
  cacheLoading = false,
  downloads,
  installs,
  installsByAsset,
  expandedAssets,
  onToggleExpandAsset,
  activeDownload,
  onCancelDownload,
  onInstall,
  onDeleteDownload,
  onDeleteAssetInstalls,
  onViewLog,
  onDeleteInstall,
  onScrollTop,
}: HistoryViewProps) {
  // How long this tab takes to reach the screen after it is requested.
  useEffect(() => {
    reportViewReady("history");
  }, []);

  const t = useTranslate();

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    setPage(1);
  }, [sourceFilter, kindFilter, query]);

  // Only files that still exist on disk count toward the stored total.
  const totalDownloadedBytes = useMemo(
    () => downloads.reduce((acc, d) => acc + (d.present === false ? 0 : d.sizeBytes), 0),
    [downloads]
  );

  const mergedEntries = useMemo<MergedHistoryEntry[]>(() => {
    const map = new Map<string, MergedHistoryEntry>();

    for (const pkg of downloads) {
      const assetInstalls = installsByAsset[pkg.assetId] ?? [];
      const latestOrder = assetInstalls[0]?.installedOrder ?? 0;
      map.set(pkg.assetId, {
        assetId: pkg.assetId,
        fileName: pkg.fileName,
        sizeLabel: pkg.sizeLabel,
        packageKind: pkg.packageKind,
        sourceKind: pkg.sourceKind,
        sourceLabel: pkg.sourceLabel,
        workflowName: pkg.workflowName,
        branch: pkg.branch,
        commitSha: pkg.commitSha,
        repoSlug: pkg.repoSlug,
        download: pkg,
        present: pkg.present !== false,
        installs: assetInstalls,
        sortOrder: Math.max(pkg.downloadedOrder, latestOrder),
      });
    }

    for (const [assetId, assetInstalls] of Object.entries(installsByAsset)) {
      if (map.has(assetId) || assetInstalls.length === 0) continue;
      const latest = assetInstalls[0];
      map.set(assetId, {
        assetId,
        fileName: latest.fileName,
        sizeLabel: latest.sizeLabel,
        packageKind: latest.packageKind,
        sourceKind: latest.sourceKind,
        sourceLabel: latest.sourceLabel,
        workflowName: latest.workflowName,
        branch: latest.branch,
        commitSha: latest.commitSha,
        repoSlug: latest.repoSlug,
        download: undefined,
        present: false,
        installs: assetInstalls,
        sortOrder: latest.installedOrder,
      });
    }

    return Array.from(map.values()).sort((a, b) => b.sortOrder - a.sortOrder);
  }, [downloads, installsByAsset]);

  const filteredEntries = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return mergedEntries.filter((entry) => {
      if (sourceFilter !== "all" && entry.sourceKind !== sourceFilter) return false;
      if (kindFilter !== "all" && entry.packageKind !== kindFilter) return false;
      if (tokens.length === 0) return true;
      const statusText = entry.installs
        .map((r) => `${r.status === "success" ? "success" : "fail failed"} ${r.slot === "_a" ? "slot a slot_a" : r.slot === "_b" ? "slot b slot_b" : ""}`)
        .join(" ");
      const fileState = !entry.download
        ? "file deleted"
        : entry.present
        ? "downloaded present"
        : "missing file missing";
      const hay = `${entry.fileName} ${entry.repoSlug} ${entry.sourceLabel} ${entry.commitSha} ${entry.branch ?? ""} ${entry.workflowName ?? ""} ${entry.packageKind} ${statusText} ${fileState}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [mergedEntries, sourceFilter, kindFilter, query]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  const pageEntries = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredEntries.slice(start, start + PAGE_SIZE);
  }, [filteredEntries, safePage]);

  const handlePageChange = (next: number) => {
    setPage(next);
    onScrollTop();
  };

  const isEmptyOverall = downloads.length === 0 && installs.length === 0;

  return (
    <div className="px-4 pt-3 pb-6 space-y-3.5">
      {/* Active Download */}
      {activeDownload && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-mono text-ink-2 truncate px-0.5">
            {activeDownload.fileName}
          </p>
          <DownloadProgressBox download={activeDownload} onCancel={onCancelDownload} />
        </div>
      )}

      {/* Filter Pills (Source + Package Kind) & Search */}
      <div className="space-y-2">
        {/* Row 1: Source filter + total size + search */}
        <div className="flex items-start justify-between gap-2">
          <div
            className="flex items-center flex-wrap gap-1.5 min-w-0"
            role="group"
            aria-label={t("history.filterSource")}
          >
            {(
              [
                { id: "all", label: "All" },
                { id: "release", label: t("nav.releases") },
                { id: "ci", label: "CI" },
              ] as const
            ).map((pill) => {
              const active = sourceFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSourceFilter(active ? "all" : pill.id)}
                  className={`px-3 py-1.5 rounded-full text-[12px] font-medium whitespace-nowrap transition active:scale-95 ${
                    active
                      ? "bg-ink text-[#0B0D11]"
                      : "bg-surface text-ink-2 border border-line hover:text-ink"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {downloads.length > 0 && (
              <span className="text-[10px] font-mono text-ink-3 tabular-nums">
                {formatBytes(totalDownloadedBytes)}
              </span>
            )}
            <button
              type="button"
              aria-label={searchOpen ? t("common.closeSearch") : t("history.searchAria")}
              onClick={() => {
                setSearchOpen((v) => !v);
                if (searchOpen) setQuery("");
              }}
              className={`w-8 h-8 rounded-full flex items-center justify-center border transition active:scale-95 ${
                searchOpen || query
                  ? "bg-accent-soft border-accent/35 text-accent"
                  : "bg-surface border-line text-ink-2 hover:text-ink"
              }`}
            >
              {searchOpen ? <X className="w-3.5 h-3.5" /> : <Search className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Row 2: Package category filter (wraps cleanly, never clipped) */}
        <div
          className="flex items-center flex-wrap gap-1.5"
          role="group"
          aria-label={t("history.filterKind")}
        >
          <button
            type="button"
            aria-pressed={kindFilter === "all"}
            onClick={() => setKindFilter("all")}
            className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 border ${
              kindFilter === "all"
                ? "bg-surface-active text-ink border-line-strong"
                : "bg-surface text-ink-3 border-line hover:text-ink-2"
            }`}
          >{t("history.allTypes")}</button>

          {(
            [
              {
                id: "ak3",
                label: "AK3",
                activeCls: "bg-accent text-[#0B0D11] border-accent font-semibold",
                idleCls: "bg-surface text-accent/90 border-accent/25 hover:border-accent/45",
              },
              {
                id: "apk",
                label: "APK",
                activeCls: "bg-sky-300 text-[#07111A] border-sky-300 font-semibold",
                idleCls: "bg-surface text-sky-300/90 border-sky-400/25 hover:border-sky-400/45",
              },
              {
                id: "module",
                label: t("settings.repos.filters.modules"),
                activeCls: "bg-amber-300 text-[#1A1205] border-amber-300 font-semibold",
                idleCls: "bg-surface text-amber-300/90 border-amber-400/25 hover:border-amber-400/45",
              },
            ] as const
          ).map((pill) => {
            const active = kindFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => setKindFilter(active ? "all" : pill.id)}
                className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 border ${
                  active ? pill.activeCls : pill.idleCls
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        {searchOpen && (
          <div className="relative animate-fade-in">
            <Search className="w-3.5 h-3.5 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("history.searchPlaceholder")}
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="w-full h-9 pl-8.5 pr-8 rounded-xl bg-surface border border-line-strong text-[12.5px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent"
            />
            {query && (
              <button
                type="button"
                aria-label={t("history.clearSearch")}
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-3 hover:text-ink"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Unified Merged History List */}
      <div className="space-y-2.5">
        {pageEntries.length === 0 ? (
          <div className="rounded-2xl bg-surface border border-line px-5 py-10 text-center">
            <FolderArchive className="w-6 h-6 text-ink-3 mx-auto mb-2.5" />
            <p className="text-[14px] font-medium text-ink">
              {cacheLoading
                ? t("app.readingCache")
                : isEmptyOverall
                ? t("history.noHistory")
                : t("history.noMatch")}
            </p>
            <p className="text-[12px] text-ink-2 mt-1 max-w-[240px] mx-auto leading-relaxed">
              {cacheLoading
                ? t("history.empty")
                : isEmptyOverall
                ? t("history.empty")
                : t("history.noMatchHint")}
            </p>

          </div>
        ) : (
          pageEntries.map((entry) => {
            const latest = entry.installs[0];
            const installCount = entry.installs.length;
            const isExpanded = Boolean(expandedAssets[entry.assetId]) && installCount > 0;
            const panelId = `install-history-${entry.assetId}`;

            return (
              <article
                key={entry.assetId}
                className="rounded-2xl bg-surface border border-line overflow-hidden"
              >
                <div className="p-3.5 space-y-2.5">
                  {/* Repo + Source + Commit */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10.5px] font-mono text-ink-3 truncate">
                        {entry.repoSlug}
                      </p>
                      <span className="text-[10.5px] font-mono text-ink-3 shrink-0 tabular-nums">
                        {entry.sizeLabel}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <PackageBadge kind={entry.packageKind} />
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10.5px] font-mono font-medium leading-none ${
                          entry.sourceKind === "release"
                            ? "bg-surface-raised border border-line text-ink-2"
                            : "bg-purple-400/12 text-purple-300"
                        }`}
                      >
                        {entry.sourceKind === "release" ? (
                          <Tag className="w-2.5 h-2.5" />
                        ) : (
                          <Workflow className="w-2.5 h-2.5" />
                        )}
                        {entry.sourceLabel}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[11px] font-mono text-ink-2">
                        <GitCommitHorizontal className="w-3 h-3 text-ink-3" />
                        {entry.commitSha}
                      </span>
                      {entry.branch && (
                        <span className="inline-flex items-center gap-0.5 text-[10.5px] font-mono text-ink-3 truncate">
                          <GitBranch className="w-2.5 h-2.5 shrink-0" />
                          {entry.branch}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Filename */}
                  <p className="text-[12px] font-mono text-ink break-all leading-[1.4]">
                    {entry.fileName}
                  </p>

                  {/* Download & Install Summary */}
                  <div className="space-y-1 text-[11px] font-mono">
                    {entry.download && entry.present ? (
                      <p className="text-ink-3 flex items-center gap-1.5 flex-wrap">
                        <Clock className="w-3 h-3 shrink-0" />
                        <span>{t("history.downloadedAt", { when: entry.download.downloadedAt })}</span>
                        {entry.packageKind === "module" && (
                          <span className="text-amber-300/85">· {t("history.noAnykernel")}</span>
                        )}
                      </p>
                    ) : entry.download ? (
                      <p className="text-rose-300/90 flex items-center gap-1.5 flex-wrap">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>{t("history.fileMissingOnDisk")}</span>
                        <span className="text-ink-3">{t("history.wasSize", { size: entry.sizeLabel })}</span>
                      </p>
                    ) : (
                      <p className="text-ink-3 flex items-center gap-1.5 flex-wrap">
                        <FolderArchive className="w-3 h-3 shrink-0" />
                        <span>{t("history.fileDeleted")}</span>
                        {entry.packageKind === "module" && (
                          <span className="text-amber-300/85">· {t("history.noAnykernel")}</span>
                        )}
                      </p>
                    )}

                    {latest ? (
                      <p
                        className={`flex items-center gap-1.5 ${
                          latest.status === "success"
                            ? "text-emerald-300/90"
                            : "text-rose-300/90"
                        }`}
                      >
                        {latest.status === "success" ? (
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                        ) : (
                          <XCircle className="w-3 h-3 shrink-0" />
                        )}
                        <span className="truncate">
                          {latest.status === "success" ? t("history.installed") : t("history.installFailed")}{" "}
                          {latest.installedAt}
                          {latest.slot
                            ? ` · Slot ${latest.slot === "_a" ? "A" : "B"}`
                            : ""}
                        </span>
                      </p>
                    ) : (
                      <p className="text-ink-3 pl-4.5">{t("history.notInstalled")}</p>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1.5 pt-2 border-t border-line/70">
                    {entry.download && (
                      <button
                        type="button"
                        disabled={!entry.present}
                        title={
                          entry.present
                            ? undefined
                            : t("history.fileMissingWhy")
                        }
                        onClick={() => onInstall(entry.download!)}
                        className="flex-1 min-w-0 h-9 px-2.5 rounded-xl bg-accent text-[#0B0D11] text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 active:scale-[0.98] transition whitespace-nowrap disabled:opacity-45 disabled:pointer-events-none disabled:bg-surface-raised disabled:text-ink-2 disabled:border disabled:border-line-strong disabled:active:scale-100"
                      >
                        {entry.present ? (
                          <Zap className="w-3.5 h-3.5 fill-current shrink-0" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="truncate">
                          {entry.present
                            ? installActionLabel(t, entry.packageKind, installCount > 0)
                            : t("history.fileMissing")}
                        </span>
                      </button>
                    )}

                    {installCount > 0 && (
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-controls={panelId}
                        onClick={() => onToggleExpandAsset(entry.assetId)}
                        className={`h-9 px-2.5 rounded-xl border text-[12px] font-medium inline-flex items-center justify-center gap-1 active:scale-95 transition whitespace-nowrap ${
                          entry.download ? "shrink-0" : "flex-1 min-w-0"
                        } ${
                          isExpanded
                            ? "bg-accent-soft/80 border-accent/50 text-accent"
                            : "bg-surface-raised border-line-strong text-ink hover:bg-surface-active"
                        }`}
                      >
                        <span>{t("history.logsCount", { count: installCount })}</span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                            isExpanded ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                    )}

                    <button
                      type="button"
                      aria-label={
                        entry.download
                          ? t("history.deleteFileAria", { name: entry.fileName })
                          : t("history.removeHistoryAria", { name: entry.fileName })
                      }
                      title={entry.download ? t("history.deleteFile") : t("history.removeFromHistory")}
                      onPointerDown={(e) => markTap(e.timeStamp)}
                      onClick={() =>
                        entry.download
                          ? onDeleteDownload(entry.assetId)
                          : onDeleteAssetInstalls(entry.assetId)
                      }
                      className="w-9 h-9 rounded-xl bg-surface-raised border border-line text-ink-3 hover:text-rose-300 hover:border-rose-400/30 active:scale-95 transition flex items-center justify-center shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Expandable Install History Dropdown */}
                {isExpanded && (
                  <div
                    id={panelId}
                    className="border-t border-line bg-canvas/75 animate-fade-in"
                  >
                    <div className="px-3.5 py-2 border-b border-line/70 flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-ink-2">
                        {t("history.installHistoryCount", { count: installCount })}
                      </span>
                    </div>

                    <ul className="divide-y divide-line/60">
                      {entry.installs.map((rec, idx) => {
                        const isLatest = idx === 0;
                        const isSuccess = rec.status === "success";
                        const isUnknown = rec.status === "unknown";
                        return (
                          <li
                            key={rec.id}
                            className="px-3.5 py-2.5 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="text-[11.5px] font-mono text-ink truncate tabular-nums">
                                {rec.installedAt}
                              </p>
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium leading-none ${
                                    isSuccess
                                      ? "bg-emerald-400/12 text-emerald-300"
                                      : isUnknown
                                        ? "bg-amber-400/12 text-amber-300"
                                        : "bg-rose-400/12 text-rose-300"
                                  }`}
                                >
                                  {isSuccess ? (
                                    <CheckCircle2 className="w-2.5 h-2.5" />
                                  ) : isUnknown ? (
                                    <HelpCircle className="w-2.5 h-2.5" />
                                  ) : (
                                    <XCircle className="w-2.5 h-2.5" />
                                  )}
                                  {isSuccess ? t("history.success") : isUnknown ? t("history.unlogged") : t("history.fail")}
                                </span>
                                {isLatest && (
                                  <span className="px-1.5 py-0.5 rounded bg-accent-soft text-accent border border-accent/25 text-[10px] font-medium leading-none">
                                    {t("history.latest")}
                                  </span>
                                )}
                                {rec.slot && (
                                  <span className="text-[10.5px] font-mono text-ink-3">
                                    {t("history.slotShort", { slot: rec.slot === "_a" ? "A" : "B" })}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => onViewLog(rec)}
                                className="h-8 px-2.5 rounded-lg bg-surface-raised border border-line-strong text-[11.5px] font-semibold text-ink hover:bg-surface-active active:scale-95 transition inline-flex items-center gap-1"
                              >
                                <FileText className="w-3 h-3 text-accent shrink-0" />
                                {t("history.logs")}
                              </button>
                              <button
                                type="button"
                                aria-label={`Delete install log from ${rec.installedAt}`}
                                onPointerDown={(e) => markTap(e.timeStamp)}
                                onClick={() => onDeleteInstall(rec.id)}
                                className="w-7 h-7 rounded-lg text-ink-3/75 hover:text-rose-300 hover:bg-rose-400/10 active:scale-95 transition flex items-center justify-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>

      {/* Pagination (10 per page) */}
      <Pagination
        page={safePage}
        totalItems={filteredEntries.length}
        pageSize={PAGE_SIZE}
        onPageChange={handlePageChange}
      />
    </div>
  );
}
