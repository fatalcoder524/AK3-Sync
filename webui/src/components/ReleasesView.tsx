import { useEffect, useMemo, useState } from "react";
import { reportViewReady } from "../data/perf";
import {
  CheckCircle2,
  ChevronRight,
  FolderGit2,
  GitCommitHorizontal,
  Package,
  Plus,
  Search,
  Tag,
  X,
} from "lucide-react";
import type {
  ActiveDownload,
  ReleaseItem,
  RepoConfig,
  RepoFilterValue,
  RepoFilters,
} from "../types";
import {
  EMPTY_REPO_FILTERS,
  PAGE_SIZE,
  countReleaseFilterMatches,
  hasAnyFilter,
} from "../data/mockData";
import { Pagination } from "./Pagination";
import { useTranslate } from "../i18n/context";

type ReleaseFilter = "all" | "stable" | "prerelease";

interface ReleasesViewProps {
  releases: ReleaseItem[];
  repos: RepoConfig[];
  repoFilter: RepoFilterValue;
  showPrereleases: boolean;
  /** True while the cached data is still being read off the device. */
  cacheLoading?: boolean;
  isRefreshing: boolean;
  refreshKey: number;
  activeDownload: ActiveDownload | null;
  downloadedCountByParent: Record<string, number>;
  onSelectRelease: (release: ReleaseItem) => void;
  onManageRepos: () => void;
  onScrollTop: () => void;
}

export function ReleasesView({
  cacheLoading = false,
  releases,
  repos,
  repoFilter,
  showPrereleases,
  isRefreshing,
  refreshKey,
  activeDownload,
  downloadedCountByParent,
  onSelectRelease,
  onManageRepos,
  onScrollTop,
}: ReleasesViewProps) {
  // How long this tab takes to reach the screen after it is requested.
  useEffect(() => {
    reportViewReady("releases");
  }, []);

  const t = useTranslate();
  const [filter, setFilter] = useState<ReleaseFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);

  const filtersByRepoId = useMemo(() => {
    const map: Record<string, RepoFilters> = {};
    for (const r of repos) map[r.id] = r.filters;
    return map;
  }, [repos]);

  useEffect(() => {
    setPage(1);
  }, [repoFilter, filter, query, showPrereleases, refreshKey]);

  useEffect(() => {
    if (!showPrereleases && filter === "prerelease") {
      setFilter("all");
    }
  }, [showPrereleases, filter]);

  const filteredReleases = useMemo(() => {
    const q = query.trim().toLowerCase();
    return releases.filter((r) => {
      if (repoFilter !== "all" && r.repoId !== repoFilter) return false;
      if (!showPrereleases && r.isPrerelease) return false;
      if (filter === "stable" && r.isPrerelease) return false;
      if (filter === "prerelease" && !r.isPrerelease) return false;
      if (!q) return true;
      return (
        r.tag.toLowerCase().includes(q) ||
        r.commitSha.toLowerCase().includes(q) ||
        r.repoSlug.toLowerCase().includes(q)
      );
    });
  }, [releases, repoFilter, showPrereleases, filter, query]);

  const totalPages = Math.max(1, Math.ceil(filteredReleases.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredReleases.slice(start, start + PAGE_SIZE);
  }, [filteredReleases, safePage]);

  const handlePageChange = (next: number) => {
    setPage(next);
    onScrollTop();
  };

  if (repos.length === 0) {
    return (
      <div className="px-4 py-12">
        <div className="rounded-2xl bg-surface border border-line px-5 py-10 text-center space-y-3">
          <div className="w-11 h-11 rounded-2xl bg-surface-raised border border-line flex items-center justify-center mx-auto text-ink-3">
            <FolderGit2 className="w-5 h-5" />
          </div>
          <div>
            <p className="text-[14.5px] font-semibold text-ink">{t("app.noReposFollowed")}</p>
            <p className="text-[12.5px] text-ink-2 mt-1 max-w-[240px] mx-auto leading-relaxed">{t("releases.addRepos")}</p>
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
      {/* Filter Pills + Search */}
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div
            className="flex items-center flex-wrap gap-1.5 min-w-0"
            role="tablist"
            aria-label={t("releases.filterAria")}
          >
            {(
              [
                { id: "all", label: "All" },
                { id: "stable", label: t("releases.stable") },
                ...(showPrereleases ? [{ id: "prerelease" as const, label: t("releases.prerelease") }] : []),
              ] as const
            ).map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(pill.id)}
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

          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[11px] font-mono text-ink-3 tabular-nums">
              {filteredReleases.length}
            </span>
            <button
              type="button"
              aria-label={searchOpen ? t("common.closeSearch") : t("releases.searchAria")}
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

        {searchOpen && (
          <div className="relative animate-fade-in">
            <Search className="w-3.5 h-3.5 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("releases.searchPlaceholder")}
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

      {/* Release Cards (Tag + Commit Hash only - no changelog) */}
      <div
        className={`space-y-2 transition-opacity ${
          isRefreshing ? "opacity-50 pointer-events-none" : "opacity-100"
        }`}
      >
        {pageItems.length === 0 ? (
            <div className="rounded-2xl bg-surface border border-line px-5 py-10 text-center">
              <Tag className="w-6 h-6 text-ink-3 mx-auto mb-2.5" />
              <p className="text-[14px] font-medium text-ink">
                {query
                  ? t("releases.noMatch")
                  : cacheLoading
                  ? t("app.readingCache")
                  : isRefreshing
                  ? t("releases.loading")
                  : t("releases.empty")}
              </p>
              <p className="text-[12px] text-ink-2 mt-1">
                {query
                  ? t("releases.nothingMatched", { query })
                  : cacheLoading || isRefreshing
                  ? t("releases.loadingHint")
                  : t("releases.emptyHint")}
              </p>
            </div>
        ) : (
          pageItems.map((release) => {
            const filters = filtersByRepoId[release.repoId] ?? EMPTY_REPO_FILTERS;
            const counts = countReleaseFilterMatches(release, filters);
            const filtering = hasAnyFilter(filters);
            const countSummary = (() => {
              if (counts.total === 0) {
                return `${release.assets.length} files · none downloadable`;
              }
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
            const dlCount = downloadedCountByParent[release.id] ?? 0;
            const downloadingThis =
              activeDownload?.sourceKind === "release" &&
              activeDownload.parentId === release.id
                ? activeDownload
                : null;

            return (
              <button
                key={release.id}
                type="button"
                onClick={() => onSelectRelease(release)}
                className="w-full text-left rounded-2xl bg-surface border border-line hover:bg-surface-raised active:scale-[0.985] transition overflow-hidden"
              >
                <div className="px-3.5 py-3 flex items-center justify-between gap-2.5">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {repoFilter === "all" && (
                      <p className="text-[10.5px] font-mono text-ink-3 truncate leading-none">
                        {release.repoSlug}
                      </p>
                    )}

                    {/* Release Tag + Badges */}
                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <Tag className="w-3.5 h-3.5 text-accent shrink-0" />
                      <span className="font-mono text-[14px] font-semibold text-ink truncate">
                        {release.tag}
                      </span>
                      {release.isLatest && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-emerald-400/12 text-emerald-300 text-[10px] font-medium leading-none">
                          {t("releases.latest")}
                        </span>
                      )}
                      {release.isPrerelease && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-amber-400/12 text-amber-300 text-[10px] font-medium leading-none">{t("releases.prerelease")}</span>
                      )}
                      {dlCount > 0 && !downloadingThis && (
                        <span className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-400/12 text-emerald-300 text-[10px] font-medium leading-none">
                          <CheckCircle2 className="w-2.5 h-2.5" />
                          {dlCount > 1 ? `Ready (${dlCount})` : t("ci.ready")}
                        </span>
                      )}
                    </div>

                    {/* Commit Hash + Zip Count + Date */}
                    <div className="flex items-center gap-2.5 text-[11.5px] font-mono text-ink-2 min-w-0 flex-wrap">
                      <span className="inline-flex items-center gap-1 shrink-0">
                        <GitCommitHorizontal className="w-3.5 h-3.5 text-ink-3" />
                        {release.commitSha}
                      </span>
                      <span className="inline-flex items-center gap-1 text-ink-3 shrink-0 tabular-nums">
                        <Package className="w-3 h-3" />
                        {countSummary}
                      </span>
                      <span className="text-ink-3 ml-auto tabular-nums">
                        {release.publishedRelative}
                      </span>
                    </div>
                  </div>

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
        totalItems={filteredReleases.length}
        pageSize={PAGE_SIZE}
        onPageChange={handlePageChange}
      />
    </div>
  );
}
