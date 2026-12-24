import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FolderGit2, RefreshCw, Settings2 } from "lucide-react";
import type { RepoConfig, RepoFilterValue } from "../types";
import { formatFilterSummary } from "../data/mockData";
import { useTranslate } from "../i18n/context";

interface RepoFilterBarProps {
  repos: RepoConfig[];
  value: RepoFilterValue;
  countsByRepo: Record<string, number>;
  totalCount: number;
  isRefreshing: boolean;
  hasCache: boolean;
  cachedLabel: string;
  onChange: (next: RepoFilterValue) => void;
  onRefresh: () => void;
  onManageRepos: () => void;
}

export function RepoFilterBar({
  repos,
  value,
  countsByRepo,
  totalCount,
  isRefreshing,
  hasCache,
  cachedLabel,
  onChange,
  onRefresh,
  onManageRepos,
}: RepoFilterBarProps) {
  const t = useTranslate();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const handlePointer = (e: PointerEvent) => handlePointerDown(e);
    window.addEventListener("pointerdown", handlePointer);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointer);
      window.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const selectedRepo = value === "all" ? null : repos.find((r) => r.id === value) ?? null;
  const label =
    repos.length === 0
      ? t("filter.noRepos")
      : selectedRepo
      ? `${selectedRepo.owner}/${selectedRepo.name}`
      : `All repositories (${repos.length})`;

  return (
    <div
      ref={containerRef}
      className="relative px-4 pt-2.5 pb-2 bg-canvas border-b border-line flex flex-col gap-1.5 z-20 shrink-0"
    >
      <div className="relative flex items-center gap-2">
        {/* Owner/repo_name Dropdown */}
        <button
          type="button"
          disabled={repos.length === 0}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={t("filter.repo")}
          onClick={() => setOpen((v) => !v)}
          className={`flex-1 min-w-0 h-10 px-3 rounded-xl bg-surface border text-left flex items-center justify-between gap-2 transition active:scale-[0.99] disabled:opacity-50 ${
            open ? "border-accent/60 bg-surface-raised" : "border-line-strong hover:bg-surface-raised"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <FolderGit2 className="w-4 h-4 text-accent shrink-0" />
            <span
              className={`truncate text-[12.5px] ${
                selectedRepo ? "font-mono text-ink" : "font-medium text-ink"
              }`}
            >
              {label}
            </span>
          </div>
          <ChevronDown
            className={`w-4 h-4 text-ink-3 shrink-0 transition-transform duration-150 ${
              open ? "rotate-180 text-ink" : ""
            }`}
          />
        </button>

        {/* Refresh Button */}
        <button
          type="button"
          disabled={isRefreshing || repos.length === 0}
          onClick={onRefresh}
          aria-label={t("common.refreshList")}
          title={t("common.refreshList")}
          className="w-10 h-10 rounded-xl bg-surface border border-line-strong text-ink-2 hover:text-ink hover:bg-surface-raised active:scale-95 transition flex items-center justify-center shrink-0 disabled:opacity-45"
        >
          <RefreshCw className={`w-4 h-4 ${isRefreshing ? "animate-spin text-accent" : ""}`} />
        </button>

        {/* Dropdown Popover */}
        {open && (
          <div
            role="listbox"
            aria-label={t("settings.repos.section")}
            className="absolute left-0 right-0 top-full mt-1.5 rounded-2xl bg-surface-raised border border-line-strong shadow-[0_18px_44px_rgba(0,0,0,0.72)] overflow-hidden z-30 animate-fade-in"
          >
          <div className="max-h-64 overflow-y-auto thin-scrollbar py-1">
            {repos.length > 1 && (
              <button
                type="button"
                role="option"
                aria-selected={value === "all"}
                onClick={() => {
                  onChange("all");
                  setOpen(false);
                }}
                className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left transition ${
                  value === "all" ? "bg-accent-soft text-ink" : "hover:bg-white/[0.04] text-ink-2"
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-4 flex items-center justify-center shrink-0">
                    {value === "all" && <Check className="w-3.5 h-3.5 text-accent" />}
                  </span>
                  <span className="text-[13px] font-medium truncate">{t("settings.token.allRepositories")}</span>
                </div>
                <span className="text-[11px] font-mono text-ink-3 tabular-nums shrink-0">
                  {totalCount}
                </span>
              </button>
            )}

            {repos.map((repo) => {
              const active = value === repo.id;
              const slug = `${repo.owner}/${repo.name}`;
              return (
                <button
                  key={repo.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    onChange(repo.id);
                    setOpen(false);
                  }}
                  className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left transition ${
                    active ? "bg-accent-soft text-ink" : "hover:bg-white/[0.04] text-ink"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-4 flex items-center justify-center shrink-0">
                      {active && <Check className="w-3.5 h-3.5 text-accent" />}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-mono truncate leading-tight">{slug}</p>
                      <p className="text-[10px] font-mono text-ink-3 truncate mt-0.5 leading-tight">
                        {formatFilterSummary(repo.filters)}
                      </p>
                    </div>
                  </div>
                  <span className="text-[11px] font-mono text-ink-3 tabular-nums shrink-0">
                    {countsByRepo[repo.id] ?? 0}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onManageRepos();
            }}
            className="w-full px-3.5 py-2.5 border-t border-line bg-surface/70 flex items-center gap-2 text-[12px] font-medium text-accent hover:bg-surface active:bg-surface-active transition"
          >
            <Settings2 className="w-3.5 h-3.5" />{t("filter.manageInSettings")}</button>
          </div>
        )}
      </div>

      {/* Cache status caption (pinned inside the fixed header bar, above the border) */}
      <div className="flex items-center gap-1.5 px-0.5 min-w-0">
        <span
          aria-hidden="true"
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            isRefreshing
              ? "bg-accent animate-pulse"
              : hasCache
              ? "bg-emerald-400/75"
              : "bg-ink-3/50"
          }`}
        />
        <p className="text-[10.5px] font-mono text-ink-3 leading-tight truncate">
          {isRefreshing ? t("common.refreshingFromGithub") : cachedLabel}
        </p>
      </div>
    </div>
  );
}
