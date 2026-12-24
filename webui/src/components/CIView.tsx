import { useEffect, useMemo, useRef, useState } from "react";
import { reportViewReady } from "../data/perf";
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  KeyRound,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Search,
  Workflow,
  X,
  XCircle,
} from "lucide-react";
import type {
  ActiveDownload,
  ApiKeyConfig,
  CIRun,
  RepoConfig,
  RepoFilterValue,
  RepoFilters,
} from "../types";
import {
  EMPTY_REPO_FILTERS,
  PAGE_SIZE,
  countCIFilterMatches,
  hasAnyFilter,
} from "../data/mockData";
import { Pagination } from "./Pagination";
import { useTranslate } from "../i18n/context";

interface CIViewProps {
  runs: CIRun[];
  repos: RepoConfig[];
  repoFilter: RepoFilterValue;
  apiKey: ApiKeyConfig;
  isRefreshing: boolean;
  refreshKey: number;
  activeDownload: ActiveDownload | null;
  downloadedCountByParent: Record<string, number>;
  onSelectRun: (run: CIRun) => void;
  onConfigureApiKey: () => void;
  onOpenPatHelp: () => void;
  onManageRepos: () => void;
  onNeedArtifacts: (runIds: string[]) => void;
  onRefreshRun: (runId: string) => void;
  refreshingRunIds: string[];
  onScrollTop: () => void;
  /** True while the cached data is still being read off the device. */
  cacheLoading?: boolean;
}

export function CIView({
  cacheLoading = false,
  runs,
  repos,
  repoFilter,
  apiKey,
  isRefreshing,
  refreshKey,
  activeDownload,
  downloadedCountByParent,
  onSelectRun,
  onConfigureApiKey,
  onOpenPatHelp,
  onManageRepos,
  onNeedArtifacts,
  onRefreshRun,
  refreshingRunIds,
  onScrollTop,
}: CIViewProps) {
  // How long this tab takes to reach the screen after it is requested.
  useEffect(() => {
    reportViewReady("ci");
  }, []);

  const t = useTranslate();
  const [branchFilter, setBranchFilter] = useState<string>("all");
  const [branchesExpanded, setBranchesExpanded] = useState(false);
  const [onlyArtifacts, setOnlyArtifacts] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);

  const filtersByRepoId = useMemo(() => {
    const map: Record<string, RepoFilters> = {};
    for (const r of repos) map[r.id] = r.filters;
    return map;
  }, [repos]);

  useEffect(() => {
    setBranchFilter("all");
    setBranchesExpanded(false);
  }, [repoFilter]);

  useEffect(() => {
    setPage(1);
  }, [repoFilter, branchFilter, onlyArtifacts, query, refreshKey]);

  const repoScopedRuns = useMemo(
    () => (repoFilter === "all" ? runs : runs.filter((r) => r.repoId === repoFilter)),
    [runs, repoFilter]
  );

  const branches = useMemo(() => {
    const set = new Set<string>();
    repoScopedRuns.forEach((r) => set.add(r.branch));
    return Array.from(set);
  }, [repoScopedRuns]);

  const MAX_VISIBLE_BRANCHES = 8;
  const visibleBranches = useMemo(() => {
    if (branchesExpanded || branches.length <= MAX_VISIBLE_BRANCHES) return branches;
    const slice = branches.slice(0, MAX_VISIBLE_BRANCHES);
    if (
      branchFilter !== "all" &&
      !slice.includes(branchFilter) &&
      branches.includes(branchFilter)
    ) {
      return [...slice.slice(0, MAX_VISIBLE_BRANCHES - 1), branchFilter];
    }
    return slice;
  }, [branches, branchesExpanded, branchFilter]);
  const hiddenBranchCount = branches.length - visibleBranches.length;

  const filteredRuns = useMemo(() => {
    const q = query.trim().toLowerCase();
    return repoScopedRuns.filter((r) => {
      if (branchFilter !== "all" && r.branch !== branchFilter) return false;
      if (onlyArtifacts && r.artifactsLoaded && r.fileCount === 0) return false;
      if (!q) return true;
      return (
        r.commitSha.toLowerCase().includes(q) ||
        `#${r.runNumber}`.includes(q) ||
        r.workflowName.toLowerCase().includes(q) ||
        r.branch.toLowerCase().includes(q) ||
        r.repoSlug.toLowerCase().includes(q)
      );
    });
  }, [repoScopedRuns, branchFilter, onlyArtifacts, query]);

  const totalPages = Math.max(1, Math.ceil(filteredRuns.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredRuns.slice(start, start + PAGE_SIZE);
  }, [filteredRuns, safePage]);

  const handlePageChange = (next: number) => {
    setPage(next);
    onScrollTop();
  };

  // Fetch real Actions artifacts (once per run). When t("ci.hasFiles") is active we
  // need counts for the whole list, not just the visible page. Runs of any
  // status are checked - failed/cancelled runs can contain files too.
  const requestedArtifacts = useRef<Set<string>>(new Set());
  useEffect(() => {
    const source = onlyArtifacts ? filteredRuns : pageItems;
    const cap = onlyArtifacts ? 80 : 12;
    const ids = source
      .map((r) => r.id)
      .filter((id) => !requestedArtifacts.current.has(id))
      .slice(0, cap);
    if (ids.length === 0) return;
    for (const id of ids) requestedArtifacts.current.add(id);
    onNeedArtifacts(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageItems, filteredRuns, onlyArtifacts]);

  const uncheckedRunCount = repoScopedRuns.filter((r) => !r.artifactsLoaded).length;

  if (!apiKey.saved) {
    return (
      <div className="px-4 py-12">
        <div className="rounded-2xl bg-surface border border-amber-400/25 px-5 py-9 text-center space-y-3.5">
          <div className="w-11 h-11 rounded-2xl bg-amber-400/12 border border-amber-400/20 text-amber-300 flex items-center justify-center mx-auto">
            <KeyRound className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{t("ci.keyRequired")}</h2>
            <p className="text-[12.5px] text-ink-2 mt-1 max-w-[260px] mx-auto leading-relaxed">
              {t("ci.keyRequiredBody")}
            </p>
          </div>
          <button
            type="button"
            onClick={onConfigureApiKey}
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition"
          >
            <KeyRound className="w-3.5 h-3.5" />{t("ci.addKeyInSettings")}</button>
          <div>
            <button
              type="button"
              onClick={onOpenPatHelp}
              className="text-[12.5px] font-medium text-accent hover:underline active:scale-95 transition"
            >{t("ci.howDoIGetKey")}</button>
          </div>
        </div>
      </div>
    );
  }

  if (repos.length === 0) {
    return (
      <div className="px-4 py-12">
        <div className="rounded-2xl bg-surface border border-line px-5 py-10 text-center space-y-3">
          <div className="w-11 h-11 rounded-2xl bg-surface-raised border border-line flex items-center justify-center mx-auto text-ink-3">
            <FolderGit2 className="w-5 h-5" />
          </div>
          <div>
            <p className="text-[14.5px] font-semibold text-ink">{t("app.noReposFollowed")}</p>
            <p className="text-[12.5px] text-ink-2 mt-1 max-w-[240px] mx-auto leading-relaxed">{t("ci.addRepoBody")}</p>
          </div>
          <button
            type="button"
            onClick={onManageRepos}
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition"
          >
            <Plus className="w-4 h-4" />{t("settings.repoAdd")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 pt-3 pb-6 space-y-3">
      {/* Run / Branch Filters + Search */}
      <div className="space-y-2">
        {/* Row 1: All / Has files + count + search */}
        <div className="flex items-start justify-between gap-2">
          <div
            className="flex items-center flex-wrap gap-1.5 min-w-0"
            role="group"
            aria-label={t("ci.filterAria")}
          >
            <button
              type="button"
              aria-pressed={!onlyArtifacts}
              onClick={() => setOnlyArtifacts(false)}
              className={`px-3 py-1.5 rounded-full text-[12px] font-medium whitespace-nowrap transition active:scale-95 ${
                !onlyArtifacts
                  ? "bg-ink text-[#0B0D11]"
                  : "bg-surface text-ink-2 border border-line hover:text-ink"
              }`}
            >
              {t("ci.allRuns")}
            </button>
            <button
              type="button"
              aria-pressed={onlyArtifacts}
              onClick={() => setOnlyArtifacts((v) => !v)}
              className={`px-3 py-1.5 rounded-full text-[12px] font-medium whitespace-nowrap transition active:scale-95 ${
                onlyArtifacts
                  ? "bg-emerald-400/15 text-emerald-300 border border-emerald-400/35"
                  : "bg-surface text-ink-2 border border-line hover:text-ink"
              }`}
            >{t("ci.hasFiles")}</button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[11px] font-mono text-ink-3 tabular-nums">
              {filteredRuns.length}
            </span>
            <button
              type="button"
              aria-label={searchOpen ? t("common.closeSearch") : t("ci.searchAria")}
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

        {/* Row 2: Branch filter pills (wraps cleanly, never clipped) */}
        {branches.length > 0 && (
          <div
            className="flex items-center flex-wrap gap-1.5"
            role="group"
            aria-label={t("ci.branchFilter")}
          >
            <button
              type="button"
              aria-pressed={branchFilter === "all"}
              onClick={() => setBranchFilter("all")}
              className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium whitespace-nowrap transition active:scale-95 border ${
                branchFilter === "all"
                  ? "bg-surface-active text-ink border-line-strong"
                  : "bg-surface text-ink-3 border-line hover:text-ink-2"
              }`}
            >{t("ci.allBranches")}</button>
            {visibleBranches.map((branch) => {
              const active = branchFilter === branch;
              return (
                <button
                  key={branch}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setBranchFilter(active ? "all" : branch)}
                  className={`inline-flex items-center gap-1 max-w-full px-2.5 py-1 rounded-full text-[11.5px] font-mono whitespace-nowrap transition active:scale-95 border ${
                    active
                      ? "bg-accent-soft text-accent border-accent/40"
                      : "bg-surface text-ink-2 border-line hover:text-ink"
                  }`}
                >
                  <GitBranch className="w-3 h-3 shrink-0" />
                  <span className="truncate">{branch}</span>
                </button>
              );
            })}
            {hiddenBranchCount > 0 && (
              <button
                type="button"
                onClick={() => setBranchesExpanded(true)}
                className="px-2.5 py-1 rounded-full text-[11.5px] font-mono text-accent bg-surface border border-line hover:border-accent/40 active:scale-95 transition whitespace-nowrap"
              >
                {t("ci.moreBranches", { count: hiddenBranchCount })}
              </button>
            )}
            {branchesExpanded && branches.length > MAX_VISIBLE_BRANCHES && (
              <button
                type="button"
                onClick={() => setBranchesExpanded(false)}
                className="px-2.5 py-1 rounded-full text-[11.5px] font-medium text-ink-3 bg-surface border border-line hover:text-ink-2 active:scale-95 transition whitespace-nowrap"
              >{t("ci.showLess")}</button>
            )}
          </div>
        )}

        {onlyArtifacts && uncheckedRunCount > 0 && (
          <p className="text-[10.5px] font-mono text-ink-3 px-0.5 animate-fade-in">
            {t("ci.checkingArtifacts", { count: uncheckedRunCount })}
          </p>
        )}

        {searchOpen && (
          <div className="relative animate-fade-in">
            <Search className="w-3.5 h-3.5 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("ci.searchPlaceholder")}
              autoFocus
              className="w-full h-9 pl-8.5 pr-8 rounded-xl bg-surface border border-line-strong text-[13px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent/60"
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

      {/* CI Runs List */}
      <div
        className={`space-y-2 transition-opacity ${
          isRefreshing ? "opacity-50 pointer-events-none" : "opacity-100"
        }`}
      >
        {pageItems.length === 0 ? (
          <div className="rounded-2xl bg-surface border border-line px-5 py-10 text-center">
            <Workflow className="w-6 h-6 text-ink-3 mx-auto mb-2.5" />
            <p className="text-[14px] font-medium text-ink">
              {repoScopedRuns.length === 0
                ? cacheLoading
                  ? t("app.readingCache")
                  : isRefreshing
                  ? t("ci.loading")
                  : t("ci.empty")
                : t("ci.noMatch")}
            </p>
            <p className="text-[12px] text-ink-2 mt-1">
              {repoScopedRuns.length === 0
                ? cacheLoading || isRefreshing
                  ? t("ci.loadingHint")
                  : t("ci.emptyHint")
                : t("ci.noMatchHint")}
            </p>
          </div>
        ) : (
          pageItems.map((run) => {
            const filters = filtersByRepoId[run.repoId] ?? EMPTY_REPO_FILTERS;
            const counts =
              run.artifactsLoaded && run.fileCount > 0 ? countCIFilterMatches(run, filters) : null;
            const filtering = hasAnyFilter(filters);
            const countSummary = (() => {
              if (!counts || counts.total === 0) return null;
              if (!filtering) {
                return `${counts.totalZip} zip${counts.totalApk > 0 ? ` · ${counts.totalApk} apk` : ""}`;
              }
              const parts: string[] = [];
              if (counts.ak3 > 0) parts.push(`${counts.ak3} AK3`);
              if (counts.apk > 0) parts.push(`${counts.apk} APK`);
              if (counts.module > 0) parts.push(`${counts.module} mod`);
              if (parts.length === 0) return `0/${counts.total} files`;
              return parts.join(" · ");
            })();
            const dlCount = downloadedCountByParent[run.id] ?? 0;
            const downloadingThis =
              activeDownload?.sourceKind === "ci" && activeDownload.parentId === run.id
                ? activeDownload
                : null;

            return (
              <button
                key={run.id}
                type="button"
                onClick={() => onSelectRun(run)}
                className="w-full text-left rounded-2xl bg-surface border border-line hover:bg-surface-raised active:scale-[0.985] transition overflow-hidden"
              >
                <div className="px-3.5 py-3 flex items-center justify-between gap-2.5">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {repoFilter === "all" && (
                      <p className="text-[10.5px] font-mono text-ink-3 truncate leading-none">
                        {run.repoSlug}
                      </p>
                    )}

                    {/* Status + Workflow + Run # */}
                    <div className="flex items-center gap-2 min-w-0">
                      {run.status === "success" && (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      )}
                      {run.status === "in_progress" && (
                        <Loader2 className="w-4 h-4 text-accent animate-spin shrink-0" />
                      )}
                      {run.status === "failure" && (
                        <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
                      )}
                      {run.status === "cancelled" && (
                        <AlertCircle className="w-4 h-4 text-ink-3 shrink-0" />
                      )}
                      <span className="text-[13.5px] font-semibold text-ink truncate">
                        {run.workflowName}
                      </span>
                      <span className="text-[12px] font-mono text-ink-3 shrink-0">
                        #{run.runNumber}
                      </span>
                      {dlCount > 0 && !downloadingThis && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-emerald-400/12 text-emerald-300 text-[10px] font-medium leading-none">
                          {dlCount > 1 ? `Ready (${dlCount})` : t("ci.ready")}
                        </span>
                      )}
                      <span className="text-[11px] font-mono text-ink-3 ml-auto shrink-0 tabular-nums">
                        {run.createdRelative}
                      </span>
                    </div>

                    {/* Commit Hash + Branch + Artifacts */}
                    <div className="flex items-center gap-2.5 text-[11.5px] font-mono text-ink-2 min-w-0 flex-wrap pl-6">
                      <span className="inline-flex items-center gap-1 shrink-0">
                        <GitCommitHorizontal className="w-3.5 h-3.5 text-ink-3" />
                        {run.commitSha}
                      </span>
                      <span className="inline-flex items-center gap-1 text-ink-3 truncate">
                        <GitBranch className="w-3 h-3 shrink-0" />
                        <span className="truncate">{run.branch}</span>
                      </span>
                      <span className="ml-auto shrink-0 tabular-nums">
                        {countSummary ? (
                          <span className="inline-flex items-center gap-1 text-ink-2">
                            <Package className="w-3 h-3 text-ink-3" />
                            {countSummary}
                          </span>
                        ) : run.status === "in_progress" ? (
                          <span className="text-accent">{t("ci.building")}</span>
                        ) : run.artifactsLoaded ? (
                          <span className="text-ink-3">{t("ci.noFiles")}</span>
                        ) : (
                          <span className="text-ink-3">{t("ci.fetchingFiles")}</span>
                        )}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    aria-label={`Refresh run ${run.runNumber}`}
                    title={t("ci.refreshRun")}
                    disabled={refreshingRunIds.includes(run.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRefreshRun(run.id);
                    }}
                    className="shrink-0 w-7 h-7 rounded-lg border border-line text-ink-3 hover:text-accent hover:border-accent/40 active:scale-90 transition inline-flex items-center justify-center disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        refreshingRunIds.includes(run.id) ? "animate-spin text-accent" : ""
                      }`}
                    />
                  </button>
                  <ChevronRight className="w-4 h-4 text-ink-3 shrink-0" />
                </div>

                {downloadingThis && (
                  <div className="px-3.5 pb-2.5 pt-0.5 space-y-1">
                    <div className="h-1.5 rounded-full bg-surface-active overflow-hidden">
                      <div
                        className="h-full bg-accent rounded-full transition-[width] duration-150"
                        style={{ width: `${downloadingThis.progress}%` }}
                      />
                    </div>
                    <p className="text-[10.5px] font-mono text-accent tabular-nums flex items-center justify-between">
                      <span>{t("app.downloading")}</span>
                      <span>
                        {Math.round(downloadingThis.progress)}% · {downloadingThis.speedLabel}
                      </span>
                    </p>
                  </div>
                )}
              </button>
            );
          })
        )}
      </div>

      {/* Pagination (10 per page) */}
      <Pagination
        page={safePage}
        totalItems={filteredRuns.length}
        pageSize={PAGE_SIZE}
        onPageChange={handlePageChange}
      />
    </div>
  );
}
