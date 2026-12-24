import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  FileText,
  Filter,
  History,
  RefreshCw,
  Search,
  X,
  Zap,
} from "lucide-react";
import type {
  ActiveDownload,
  DownloadedPackage,
  FileExtensionKind,
  InstallRecord,
  RepoFilters,
} from "../types";
import {
  ASSET_PAGE_SIZE,
  formatFilterSummary,
  getMatchedFilterBadge,
  hasAnyFilter,
  matchesFilterCategory,
} from "../data/mockData";
import { BottomSheet } from "./BottomSheet";
import { DownloadProgressBox } from "./DownloadProgressBox";
import { PackageBadge } from "./PackageBadge";
import { Pagination } from "./Pagination";
import { useTranslate } from "../i18n/context";
import { installActionLabel } from "../i18n/labels";

export interface BrowsableFile {
  id: string;
  name: string;
  sizeLabel: string;
  extKind: FileExtensionKind;
  hasAnyKernelSh: boolean;
}

type AssetScope = "matched" | "all" | "ak3" | "apk" | "module" | "saved";

interface FileBrowserSheetProps {
  open: boolean;
  entityKey: string | null;
  title: string;
  subtitle: string;
  headerSlot: React.ReactNode;
  rightCaption?: React.ReactNode;
  files: BrowsableFile[];
  filters: RepoFilters;
  sourceKind: "release" | "ci";
  emptyState?: React.ReactNode;
  activeDownload: ActiveDownload | null;
  downloadedByAsset: Record<string, DownloadedPackage>;
  latestInstallByAsset: Record<string, InstallRecord>;
  onClose: () => void;
  onStartDownload: (fileId: string) => void;
  onCancelDownload: () => void;
  onInstall: (pkg: DownloadedPackage) => void;
  onViewLog: (record: InstallRecord) => void;
}

export function FileBrowserSheet({
  open,
  entityKey,
  title,
  subtitle,
  headerSlot,
  rightCaption,
  files,
  filters,
  sourceKind,
  emptyState,
  activeDownload,
  downloadedByAsset,
  latestInstallByAsset,
  onClose,
  onStartDownload,
  onCancelDownload,
  onInstall,
  onViewLog,
}: FileBrowserSheetProps) {
  const t = useTranslate();
  const anyFilter = hasAnyFilter(filters);
  const hasAk3Filter = Boolean(filters.ak3.trim());
  const hasApkFilter = Boolean(filters.apk.trim());
  const hasModFilter = Boolean(filters.module.trim());

  const downloadableFiles = useMemo(
    () => files.filter((f) => f.extKind === "zip" || f.extKind === "apk"),
    [files]
  );

  const unsupportedFiles = useMemo(
    () => files.filter((f) => f.extKind === "other"),
    [files]
  );

  const allApks = useMemo(
    () => downloadableFiles.filter((f) => f.extKind === "apk"),
    [downloadableFiles]
  );

  const ak3Files = useMemo(() => {
    if (!hasAk3Filter) return [];
    return downloadableFiles.filter((f) =>
      matchesFilterCategory(f.name, f.extKind, "ak3", filters)
    );
  }, [downloadableFiles, hasAk3Filter, filters]);

  const apkFiles = useMemo(() => {
    if (!hasApkFilter) return allApks;
    return downloadableFiles.filter((f) =>
      matchesFilterCategory(f.name, f.extKind, "apk", filters)
    );
  }, [downloadableFiles, hasApkFilter, allApks, filters]);

  const moduleFiles = useMemo(() => {
    if (!hasModFilter) return [];
    return downloadableFiles.filter((f) =>
      matchesFilterCategory(f.name, f.extKind, "module", filters)
    );
  }, [downloadableFiles, hasModFilter, filters]);

  const matchedFiles = useMemo(() => {
    if (!anyFilter) return downloadableFiles;
    return downloadableFiles.filter(
      (f) =>
        matchesFilterCategory(f.name, f.extKind, "ak3", filters) ||
        matchesFilterCategory(f.name, f.extKind, "apk", filters) ||
        matchesFilterCategory(f.name, f.extKind, "module", filters)
    );
  }, [downloadableFiles, anyFilter, filters]);

  const savedFiles = useMemo(
    () => downloadableFiles.filter((f) => Boolean(downloadedByAsset[f.id])),
    [downloadableFiles, downloadedByAsset]
  );

  const [scope, setScope] = useState<AssetScope>("matched");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const [showUnsupported, setShowUnsupported] = useState(false);

  const listScrollRef = useRef<HTMLDivElement>(null);
  const lastEntityKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (entityKey === lastEntityKeyRef.current) return;
    lastEntityKeyRef.current = entityKey;

    if (!entityKey) {
      setSelectedId("");
      setQuery("");
      setPage(1);
      setShowUnsupported(false);
      return;
    }

    setQuery("");
    setPage(1);
    setShowUnsupported(false);

    if (
      activeDownload &&
      activeDownload.sourceKind === sourceKind &&
      activeDownload.parentId === entityKey
    ) {
      setSelectedId(activeDownload.assetId);
      const isInMatched = matchedFiles.some((f) => f.id === activeDownload.assetId);
      setScope(anyFilter && isInMatched ? "matched" : "all");
    } else if (anyFilter) {
      setScope("matched");
      setSelectedId((matchedFiles[0] ?? downloadableFiles[0])?.id ?? "");
    } else {
      setScope("all");
      setSelectedId(downloadableFiles[0]?.id ?? "");
    }
  }, [
    entityKey,
    anyFilter,
    activeDownload,
    sourceKind,
    matchedFiles,
    downloadableFiles,
  ]);

  // Keep scope valid if filters or saved count changes while open
  useEffect(() => {
    if (scope === "saved" && savedFiles.length === 0) {
      setScope(anyFilter ? "matched" : "all");
    } else if (scope === "matched" && !anyFilter) {
      setScope("all");
    } else if (scope === "ak3" && !hasAk3Filter) {
      setScope(anyFilter ? "matched" : "all");
    } else if (scope === "module" && !hasModFilter) {
      setScope(anyFilter ? "matched" : "all");
    } else if (scope === "apk" && !hasApkFilter && allApks.length === 0) {
      setScope(anyFilter ? "matched" : "all");
    }
  }, [scope, savedFiles.length, anyFilter, hasAk3Filter, hasModFilter, hasApkFilter, allApks.length]);

  useEffect(() => {
    setPage(1);
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [scope, query]);

  const scopedFiles = useMemo(() => {
    switch (scope) {
      case "matched":
        return anyFilter ? matchedFiles : downloadableFiles;
      case "ak3":
        return ak3Files;
      case "apk":
        return apkFiles;
      case "module":
        return moduleFiles;
      case "saved":
        return savedFiles;
      case "all":
      default:
        return downloadableFiles;
    }
  }, [scope, anyFilter, matchedFiles, ak3Files, apkFiles, moduleFiles, savedFiles, downloadableFiles]);

  const visibleFiles = useMemo(() => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return scopedFiles;
    return scopedFiles.filter((f) => {
      const lower = f.name.toLowerCase();
      return tokens.every((t) => lower.includes(t));
    });
  }, [scopedFiles, query]);

  const totalPages = Math.max(1, Math.ceil(visibleFiles.length / ASSET_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageFiles = useMemo(() => {
    const start = (safePage - 1) * ASSET_PAGE_SIZE;
    return visibleFiles.slice(start, start + ASSET_PAGE_SIZE);
  }, [visibleFiles, safePage]);

  const selected = useMemo(
    () => visibleFiles.find((f) => f.id === selectedId) ?? visibleFiles[0] ?? null,
    [selectedId, visibleFiles]
  );

  const downloadedPkg = selected ? downloadedByAsset[selected.id] : undefined;
  const latestInstall = selected ? latestInstallByAsset[selected.id] : undefined;
  const isDownloadingSelected = Boolean(
    selected && activeDownload?.assetId === selected.id
  );
  const isDownloadingOther = Boolean(activeDownload && !isDownloadingSelected);

  const activeCaption = (() => {
    if (scope === "ak3") return t("browser.captionAk3", { value: filters.ak3 });
    if (scope === "apk") {
      return hasApkFilter
        ? t("browser.captionApk", { value: filters.apk })
        : t("browser.captionApkNoFilter");
    }
    if (scope === "module") return t("browser.captionModule", { value: filters.module });
    if (scope === "matched" && anyFilter) return formatFilterSummary(filters);
    if (scope === "saved") return t("browser.captionSaved");
    return t("browser.captionAll");
  })();

  const hasFiles = downloadableFiles.length > 0;
  const showApkPill = hasApkFilter || allApks.length > 0;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      fullHeight={hasFiles}
      noBodyScroll={hasFiles}
      title={title}
      subtitle={subtitle}
      footer={
        selected ? (
          <div className="space-y-2.5">
            {/* Selected File Summary */}
            <div className="flex items-center justify-between gap-2 px-0.5">
              <div className="flex items-center gap-1.5 min-w-0">
                {downloadedPkg ? (
                  <PackageBadge kind={downloadedPkg.packageKind} compact />
                ) : (
                  <span className="px-1.5 py-0.5 rounded bg-canvas border border-line font-mono text-[9.5px] uppercase text-ink-3 shrink-0">
                    .{selected.extKind}
                  </span>
                )}
                <p className="text-[11px] font-mono text-ink-2 truncate">{selected.name}</p>
              </div>
              <span className="text-[11px] font-mono text-ink-3 shrink-0 tabular-nums">
                {selected.sizeLabel}
              </span>
            </div>

            {isDownloadingSelected && activeDownload ? (
              <DownloadProgressBox
                download={activeDownload}
                onCancel={onCancelDownload}
              />
            ) : downloadedPkg ? (
              <div className="flex items-center gap-2">
                {latestInstall ? (
                  <>
                    <button
                      type="button"
                      disabled={isDownloadingOther}
                      aria-label={t("browser.redownloadFile")}
                      title={t("browser.redownload")}
                      onClick={() => onStartDownload(selected.id)}
                      className="w-11 h-11 rounded-xl bg-surface-raised border border-line-strong text-ink disabled:opacity-40 active:scale-[0.97] transition flex items-center justify-center shrink-0"
                    >
                      <RefreshCw className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onViewLog(latestInstall)}
                      aria-label={t("browser.viewLatestLog")}
                      className="h-11 px-3 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink active:scale-[0.98] transition inline-flex items-center justify-center gap-1 shrink-0"
                    >
                      <History className="w-3.5 h-3.5 text-ink-2" />
                      {t("browser.log")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isDownloadingOther}
                    onClick={() => onStartDownload(selected.id)}
                    className="h-11 px-3 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink disabled:opacity-40 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />{t("browser.redownload")}</button>
                )}

                <button
                  type="button"
                  onClick={() => onInstall(downloadedPkg)}
                  className="flex-1 min-w-0 h-11 px-3 rounded-xl bg-emerald-400 text-[#07110B] text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <Zap className="w-4 h-4 fill-current shrink-0" />
                  <span className="truncate">
                    {installActionLabel(t, downloadedPkg.packageKind, Boolean(latestInstall))}
                  </span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={isDownloadingOther}
                onClick={() => onStartDownload(selected.id)}
                className="w-full h-11 rounded-xl bg-accent text-[#0B0D11] text-[13.5px] font-semibold disabled:opacity-40 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
              >
                <Download className="w-4 h-4" />
                {isDownloadingOther
                  ? t("browser.busy")
                  : `Download (${selected.sizeLabel})`}
              </button>
            )}
          </div>
        ) : undefined
      }
    >
      {/* Pinned Top Controls */}
      <div className="shrink-0 px-4 pt-3 pb-2.5 space-y-2.5 border-b border-line bg-surface">
        {headerSlot}

        {hasFiles && (
          <>
            {/* Multi-keyword search */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${scopedFiles.length} files (e.g. cheetah susfs, apk)...`}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full h-9 pl-8.5 pr-8 rounded-xl bg-canvas border border-line-strong text-[12.5px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent"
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

            {/* Category / Filter Pills */}
            <div className="flex items-center flex-wrap gap-1.5">
              {anyFilter && (
                <button
                  type="button"
                  onClick={() => setScope("matched")}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                    scope === "matched"
                      ? "bg-ink text-[#0B0D11] font-semibold"
                      : "bg-canvas text-ink-2 border border-line"
                  }`}
                >
                  <Filter className="w-3 h-3" />
                  {t("browser.pillMatched", { count: matchedFiles.length })}
                </button>
              )}

              <button
                type="button"
                onClick={() => setScope("all")}
                className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                  scope === "all" || (scope === "matched" && !anyFilter)
                    ? "bg-ink text-[#0B0D11] font-semibold"
                    : "bg-canvas text-ink-2 border border-line"
                }`}
              >
                {t("browser.pillAll", { count: downloadableFiles.length })}
              </button>

              {hasAk3Filter && (
                <button
                  type="button"
                  onClick={() => setScope("ak3")}
                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                    scope === "ak3"
                      ? "bg-accent text-[#0B0D11] font-semibold"
                      : "bg-canvas text-accent/90 border border-accent/25"
                  }`}
                >
                  {t("browser.pillAk3", { count: ak3Files.length })}
                </button>
              )}

              {showApkPill && (
                <button
                  type="button"
                  onClick={() => setScope("apk")}
                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                    scope === "apk"
                      ? "bg-sky-300 text-[#07111A] font-semibold"
                      : "bg-canvas text-sky-300/90 border border-sky-400/25"
                  }`}
                >
                  {t("browser.pillApk", { count: apkFiles.length })}
                </button>
              )}

              {hasModFilter && (
                <button
                  type="button"
                  onClick={() => setScope("module")}
                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                    scope === "module"
                      ? "bg-amber-300 text-[#1A1205] font-semibold"
                      : "bg-canvas text-amber-300/90 border border-amber-400/25"
                  }`}
                >
                  {t("browser.pillModules", { count: moduleFiles.length })}
                </button>
              )}

              {savedFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setScope("saved")}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 tabular-nums ${
                    scope === "saved"
                      ? "bg-emerald-400/20 text-emerald-300 border border-emerald-400/45"
                      : "bg-canvas text-emerald-300/90 border border-line"
                  }`}
                >
                  <CheckCircle2 className="w-3 h-3" />
                  {t("browser.pillSaved", { count: savedFiles.length })}
                </button>
              )}
            </div>

            {/* Active filter pattern caption + optional right info */}
            <div className="flex items-center justify-between gap-2 px-0.5 text-[10.5px] font-mono text-ink-3">
              <span className="truncate">{activeCaption}</span>
              {rightCaption && <span className="shrink-0">{rightCaption}</span>}
            </div>
          </>
        )}
      </div>

      {/* Body */}
      {!hasFiles ? (
        emptyState ?? (
          <div className="px-4 py-8 text-center text-[13px] text-ink-2">{t("browser.noFiles")}</div>
        )
      ) : (
        <div
          ref={listScrollRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain thin-scrollbar px-4 py-3 space-y-2"
        >
          {pageFiles.length === 0 ? (
            <div className="rounded-xl bg-canvas/70 border border-line px-4 py-8 text-center space-y-2">
              <p className="text-[13px] font-medium text-ink">{t("browser.noMatch")}</p>
              <p className="text-[11.5px] text-ink-2 font-mono break-all">
                {query ? t("browser.noMatchFor", { query }) : t("browser.noFilesMatchFilter")}
              </p>
              {scope !== "all" && (
                <button
                  type="button"
                  onClick={() => {
                    setScope("all");
                    setQuery("");
                  }}
                  className="inline-flex items-center px-3 py-1.5 rounded-lg bg-surface-raised border border-line-strong text-[12px] font-medium text-accent mt-1"
                >
                  {t("browser.showAll", { count: downloadableFiles.length })}
                </button>
              )}
            </div>
          ) : (
            pageFiles.map((file) => {
              const isSelected = selected?.id === file.id;
              const dlPkg = downloadedByAsset[file.id];
              const installedRec = latestInstallByAsset[file.id];
              const isDownloading = activeDownload?.assetId === file.id;
              const filterBadge = dlPkg
                ? dlPkg.packageKind
                : getMatchedFilterBadge(file.name, file.extKind, filters);

              return (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => setSelectedId(file.id)}
                  className={`w-full text-left rounded-xl px-3 py-2.5 border transition flex items-start gap-2.5 ${
                    isSelected
                      ? "bg-accent-soft/80 border-accent/60"
                      : "bg-surface-raised/55 border-line hover:border-line-strong"
                  }`}
                >
                  <span
                    className={`mt-0.5 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                      isSelected
                        ? "border-accent bg-accent text-[#0B0D11]"
                        : "border-ink-3"
                    }`}
                  >
                    {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                  </span>

                  <div className="min-w-0 flex-1">
                    <p className="text-[11.5px] font-mono text-ink break-all leading-[1.4]">
                      {file.name}
                    </p>
                    <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                      {filterBadge ? (
                        <PackageBadge kind={filterBadge} />
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-canvas border border-line font-mono text-[10px] uppercase text-ink-3 leading-none">
                          {file.extKind}
                        </span>
                      )}
                      <span className="text-[10.5px] font-mono text-ink-3 tabular-nums">
                        {file.sizeLabel}
                      </span>
                      {isDownloading && activeDownload && (
                        <span className="text-[10.5px] font-mono text-accent tabular-nums">
                          · {Math.round(activeDownload.progress)}% · {activeDownload.speedLabel}
                        </span>
                      )}
                      {dlPkg && !isDownloading && (
                        <span className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-emerald-300">
                          <CheckCircle2 className="w-3 h-3" />
                          {t("browser.saved")}
                        </span>
                      )}
                      {dlPkg && dlPkg.packageKind === "module" && (
                        <span className="text-[10px] font-mono text-amber-300/85">
                          {t("browser.noAnykernelDot")}
                        </span>
                      )}
                      {installedRec && (
                        <span className="text-[10.5px] font-mono text-ink-2">
                          {installedRec.slot
                            ? t("browser.installedSlot", { slot: installedRec.slot === "_a" ? "A" : "B" })
                            : t("browser.installed")}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}

          <Pagination
            page={safePage}
            totalItems={visibleFiles.length}
            pageSize={ASSET_PAGE_SIZE}
            onPageChange={(next) => {
              setPage(next);
              listScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />

          {/* Non-downloadable files (anything other than .zip and .apk) */}
          {unsupportedFiles.length > 0 && (
            <div className="pt-2 border-t border-line/70">
              <button
                type="button"
                onClick={() => setShowUnsupported((v) => !v)}
                className="w-full flex items-center justify-between py-1 text-[11.5px] text-ink-3 hover:text-ink-2 transition"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Ban className="w-3 h-3" />
                  {t("browser.unsupportedToggle", { count: unsupportedFiles.length })}
                </span>
                <ChevronDown
                  className={`w-3.5 h-3.5 shrink-0 transition-transform ${
                    showUnsupported ? "rotate-180" : ""
                  }`}
                />
              </button>
              {showUnsupported && (
                <div className="mt-1 space-y-1">
                  {unsupportedFiles.map((f) => (
                    <div
                      key={f.id}
                      aria-disabled="true"
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-canvas/50 border border-line/50 text-[11px] font-mono text-ink-3/80 select-none"
                    >
                      <span className="inline-flex items-center gap-1.5 truncate">
                        <FileText className="w-3 h-3 shrink-0" />
                        <span className="truncate">{f.name}</span>
                      </span>
                      <span className="shrink-0 tabular-nums">{f.sizeLabel}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </BottomSheet>
  );
}
