import { useEffect, useRef, useState } from "react";
import { reportViewReady } from "../data/perf";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Eye,
  EyeOff,
  FileJson,
  FolderArchive,
  FolderGit2,
  Info,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { ApiKeyConfig, AppSettings, RepoConfig, RepoFilters } from "../types";
import { DEFAULT_MODULE_METADATA, type ModuleMetadata } from "../data/appInfo";
import type { DeviceSlotInfo } from "../data/deviceInfo";
import type { DevOptions, DevSlotOverride } from "../data/devMode";
import { useI18n } from "../i18n/context";
import {
  DEFAULT_REPO_FILTERS,
  formatBytes,
  hasAnyFilter,
  normalizeRepoFilters,
  relativeFromNow,
} from "../data/mockData";
import {
  DATA_FILES,
  CACHE_KIND_DIR,
  type DownloadStoreStats,
  type SecretStorageState,
  type StorageStats,
} from "../data/storage";
import { PackageBadge } from "./PackageBadge";
import { Switch } from "./Switch";
import type { ConfirmRequest } from "./ConfirmModal";

interface SettingsViewProps {
  repos: RepoConfig[];
  releaseCountsByRepo: Record<string, number>;
  ciCountsByRepo: Record<string, number>;
  apiKey: ApiKeyConfig;
  settings: AppSettings;
  focusApiKeySeq: number;
  focusRepoSeq: number;
  moduleInfo?: ModuleMetadata;
  cacheInfo: StorageStats & {
    fetchedAt: number | null;
    /** Independent stamps - each page caches and refreshes on its own. */
    releasesFetchedAt?: number | null;
    runsFetchedAt?: number | null;
  };
  downloadInfo: DownloadStoreStats;
  /** How the stored PAT is protected: encrypted, owner-only file, or absent. */
  keyStorage: SecretStorageState | null;
  /** Effective slot layout (detected + developer override). */
  slotInfo: DeviceSlotInfo;
  /** Raw detection result, for the "detected via getprop" hint. */
  detectedSlots: DeviceSlotInfo;
  /** Developer switches (localStorage-only). */
  devOptions: DevOptions;
  /** True when simulate is on or the slot is not Auto - drives the DEV badge. */
  isDevActive: boolean;
  /** Render the Developer section at all (no KernelSU bridge). */
  showDevSection: boolean;
  /** Write `[ak3-sync/perf]` lines and measure long tasks. */
  perfLogging: boolean;
  onUpdatePerfLogging: (on: boolean) => void;
  onUpdateDevOptions: (patch: Partial<DevOptions>) => void;
  storageBusy: boolean;
  onAddRepo: (owner: string, name: string, filters: RepoFilters) => Promise<string | null>;
  onUpdateRepoFilters: (repoId: string, filters: RepoFilters) => void;
  onDeleteRepo: (repoId: string) => void;
  onSaveApiKey: (rawToken: string) => void;
  onRemoveApiKey: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onClearCache: () => void;
  onClearDownloads: () => void;
  onExportCache: () => void;
  /** Copies a shell-level report of what the storage layer can actually see. */
  onCopyStorageReport: () => void;
  onInspectFile: (filePath: string) => void;
  onOpenBackendPicker: () => void;
  onOpenAbout: () => void;
  onOpenPatHelp: () => void;
  onResetDemo: () => void;
  requestConfirm: (req: ConfirmRequest) => void;
}

export function SettingsView({
  repos,
  releaseCountsByRepo,
  ciCountsByRepo,
  apiKey,
  settings,
  focusApiKeySeq,
  focusRepoSeq,
  moduleInfo = DEFAULT_MODULE_METADATA,
  cacheInfo,
  downloadInfo,
  keyStorage,
  slotInfo,
  detectedSlots,
  devOptions,
  isDevActive,
  showDevSection,
  perfLogging,
  onUpdatePerfLogging,
  onUpdateDevOptions,
  storageBusy,
  onAddRepo,
  onUpdateRepoFilters,
  onDeleteRepo,
  onSaveApiKey,
  onRemoveApiKey,
  onUpdateSettings,
  onClearCache,
  onClearDownloads,
  onExportCache,
  onCopyStorageReport,
  onInspectFile,
  onOpenBackendPicker,
  onOpenAbout,
  onOpenPatHelp,
  onResetDemo,
  requestConfirm,
}: SettingsViewProps) {
  // How long this tab takes to reach the screen after it is requested.
  useEffect(() => {
    reportViewReady("settings");
  }, []);

  const { t, language, languages, setLanguage } = useI18n();
  const [repoInput, setRepoInput] = useState("");
  const [newFilters, setNewFilters] = useState<RepoFilters>({ ...DEFAULT_REPO_FILTERS });
  const [repoError, setRepoError] = useState("");
  const [addingRepo, setAddingRepo] = useState(false);
  const [showRepoHelp, setShowRepoHelp] = useState(false);

  const [editingRepoId, setEditingRepoId] = useState<string | null>(null);
  const [editingFilters, setEditingFilters] = useState<RepoFilters>({
    ak3: "",
    apk: "",
    module: "",
  });

  const [editingKey, setEditingKey] = useState(!apiKey.saved);
  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [tokenError, setTokenError] = useState("");

  const repoInputRef = useRef<HTMLInputElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const apiKeySectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    setEditingKey(!apiKey.saved);
  }, [apiKey.saved]);

  useEffect(() => {
    if (focusApiKeySeq > 0) {
      setEditingKey(true);
      window.setTimeout(() => {
        apiKeySectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        apiKeyInputRef.current?.focus();
      }, 60);
    }
  }, [focusApiKeySeq]);

  useEffect(() => {
    if (focusRepoSeq > 0) {
      window.setTimeout(() => {
        repoInputRef.current?.focus();
      }, 60);
    }
  }, [focusRepoSeq]);

  const handleRepoSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingRepo) return;
    const cleaned = repoInput
      .trim()
      .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const parts = cleaned.split("/").filter(Boolean);

    // `owner/repo` or any deeper GitHub URL (`.../tree/main`, `.../releases`) -
    // only the first two segments identify the repository.
    if (parts.length < 2) {
      setRepoError(t("settings.validation.repoFormat"));
      return;
    }

    const [owner, name] = parts;
    const validPart = /^[a-zA-Z0-9._-]+$/;
    if (!validPart.test(owner) || !validPart.test(name)) {
      setRepoError(t("settings.validation.repoChars"));
      return;
    }

    const exists = repos.some(
      (r) =>
        r.owner.toLowerCase() === owner.toLowerCase() &&
        r.name.toLowerCase() === name.toLowerCase()
    );
    if (exists) {
      setRepoError(`${owner}/${name} is already in your list.`);
      return;
    }

    setAddingRepo(true);
    setRepoError("");
    const error = await onAddRepo(owner, name, normalizeRepoFilters(newFilters));
    setAddingRepo(false);
    if (error) {
      setRepoError(error);
      return;
    }
    setRepoInput("");
    setNewFilters({ ...DEFAULT_REPO_FILTERS });
    setRepoError("");
  };

  const handleStartEdit = (repo: RepoConfig) => {
    setEditingRepoId(repo.id);
    setEditingFilters({ ...repo.filters });
  };

  const handleSaveEdit = (repoId: string) => {
    onUpdateRepoFilters(repoId, normalizeRepoFilters(editingFilters));
    setEditingRepoId(null);
  };

  const handleSaveToken = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length < 10) {
      setTokenError(t("settings.validation.token"));
      return;
    }
    onSaveApiKey(trimmed);
    setTokenInput("");
    setShowToken(false);
    setTokenError("");
    setEditingKey(false);
  };

  return (
    <div className="px-4 pt-4 pb-8 space-y-6">
      {/* 1. Followed Repositories */}
      <section className="space-y-3">
        <div className="flex items-center justify-between px-0.5">
          <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3">
            {t("settings.repos.section")}
          </h2>
          <span className="px-1.5 py-0.5 rounded-md bg-surface-raised border border-line text-[10.5px] font-mono text-ink-2 tabular-nums">
            {repos.length}
          </span>
        </div>

        {/* Add Repo Form with 3 Filename Filters */}
        <form
          onSubmit={handleRepoSubmit}
          className="rounded-2xl bg-surface border border-line p-3 space-y-3"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 px-0.5">
              <label htmlFor="add-repo-slug" className="text-[11px] font-medium text-ink-2">{t("settings.repoLabel")}</label>
              <button
                type="button"
                onClick={() => setShowRepoHelp((v) => !v)}
                aria-label={t("settings.repos.formats")}
                aria-expanded={showRepoHelp}
                title={t("settings.repos.formats")}
                className="w-5 h-5 rounded-full border border-line-strong text-ink-3 hover:text-accent hover:border-accent/50 active:scale-95 transition flex items-center justify-center shrink-0"
              >
                <CircleHelp className="w-3.5 h-3.5" />
              </button>
            </div>
            <input
              id="add-repo-slug"
              ref={repoInputRef}
              type="text"
              value={repoInput}
              onChange={(e) => {
                setRepoInput(e.target.value);
                if (repoError) setRepoError("");
              }}
              placeholder={t("settings.repos.placeholder")}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="w-full h-10 px-3 rounded-xl bg-canvas border border-line-strong font-mono text-[12.5px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent"
            />

            {showRepoHelp && (
              <div className="rounded-xl bg-canvas border border-line px-2.5 py-2 space-y-0.5 animate-fade-in">
                <p className="text-[11px] text-ink-2">{t("settings.repos.eitherOne")}</p>
                <p className="text-[11px] font-mono text-ink">owner/repository</p>
                <p className="text-[11px] font-mono text-ink break-all">
                  https://github.com/owner/repository
                </p>
                <p className="text-[11px] text-ink-3 pt-1 leading-relaxed">
                  {t("settings.repoHelp")}
                </p>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-medium text-ink-2">{t("settings.repos.filenameFilters")}</span>
              <span className="text-[10px] font-mono text-ink-3">{t("settings.globHint")}</span>
            </div>

            <FilterInputRow
              id="add-filter-ak3"
              badgeKind="ak3"
              label={t("settings.repos.filters.ak3")}
              value={newFilters.ak3}
              placeholder="*AnyKernel3*.zip"
              onChange={(ak3) => setNewFilters((f) => ({ ...f, ak3 }))}
            />
            <FilterInputRow
              id="add-filter-apk"
              badgeKind="apk"
              label={t("settings.repos.filters.apk")}
              value={newFilters.apk}
              placeholder="*manager*.apk"
              onChange={(apk) => setNewFilters((f) => ({ ...f, apk }))}
            />
            <FilterInputRow
              id="add-filter-mod"
              badgeKind="module"
              label={t("settings.repos.filters.modules")}
              value={newFilters.module}
              placeholder="*module*.zip"
              onChange={(module) => setNewFilters((f) => ({ ...f, module }))}
            />
          </div>

          {repoError && <p className="text-[11.5px] text-rose-300 px-0.5">{repoError}</p>}

          <button
            type="submit"
            disabled={addingRepo}
            className="w-full h-10 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold disabled:opacity-50 active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
          >
            <Plus className="w-4 h-4 stroke-[2.5]" />
            {addingRepo ? t("settings.repoChecking") : t("settings.repoAdd")}
          </button>
        </form>

        {/* Repo List */}
        {repos.length === 0 ? (
          <div className="rounded-2xl bg-surface border border-line px-4 py-6 text-center">
            <FolderGit2 className="w-5 h-5 text-ink-3 mx-auto mb-1.5" />
            <p className="text-[12.5px] text-ink-2">{t("settings.repos.empty")}</p>
            <p className="text-[11px] text-ink-3 mt-0.5">{t("settings.addOneAbove")}<span className="font-mono">owner/repo_name</span>.
            </p>
          </div>
        ) : (
          <div className="rounded-2xl bg-surface border border-line divide-y divide-line overflow-hidden">
            {repos.map((repo) => {
              const slug = `${repo.owner}/${repo.name}`;
              const relCount = releaseCountsByRepo[repo.id] ?? 0;
              const ciCount = ciCountsByRepo[repo.id] ?? 0;
              const isEditing = editingRepoId === repo.id;
              const anyFilter = hasAnyFilter(repo.filters);

              return (
                <div key={repo.id} className="px-3.5 py-3 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <div className="w-8 h-8 rounded-xl bg-surface-raised border border-line flex items-center justify-center shrink-0 text-accent mt-0.5">
                        <FolderGit2 className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <p className="font-mono text-[12.5px] font-medium text-ink truncate">
                            {slug}
                          </p>
                          {repo.isPrivate && (
                            <span
                              title={t("settings.repos.privateTitle")}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-400/12 text-amber-300 text-[10px] font-medium leading-none shrink-0"
                            >
                              <Lock className="w-2.5 h-2.5" />
                              {t("settings.repos.private")}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] font-mono text-ink-3 mt-0.5 tabular-nums">
                          {t("settings.repos.counts", { releases: relCount, ci: ciCount })}
                        </p>

                        {!isEditing && (
                          <div className="mt-2 space-y-1">
                            {anyFilter ? (
                              <>
                                {repo.filters.ak3 && (
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <PackageBadge kind="ak3" compact />
                                    <span className="text-[10.5px] font-mono text-ink-2 truncate">
                                      {repo.filters.ak3}
                                    </span>
                                  </div>
                                )}
                                {repo.filters.apk && (
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <PackageBadge kind="apk" compact />
                                    <span className="text-[10.5px] font-mono text-ink-2 truncate">
                                      {repo.filters.apk}
                                    </span>
                                  </div>
                                )}
                                {repo.filters.module && (
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <PackageBadge kind="module" compact />
                                    <span className="text-[10.5px] font-mono text-ink-2 truncate">
                                      {repo.filters.module}
                                    </span>
                                  </div>
                                )}
                              </>
                            ) : (
                              <span className="text-[10.5px] font-mono text-ink-3">
                                {t("settings.repos.noFilters")}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        aria-label={`Edit filters for ${slug}`}
                        onClick={() =>
                          isEditing ? setEditingRepoId(null) : handleStartEdit(repo)
                        }
                        className={`w-8 h-8 rounded-lg flex items-center justify-center active:scale-95 transition ${
                          isEditing
                            ? "text-accent bg-accent-soft"
                            : "text-ink-3 hover:text-ink hover:bg-white/[0.06]"
                        }`}
                      >
                        {isEditing ? (
                          <X className="w-3.5 h-3.5" />
                        ) : (
                          <Pencil className="w-3.5 h-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${slug}`}
                        onClick={() => {
                          if (isEditing) setEditingRepoId(null);
                          requestConfirm({
                            title: t("settings.repoRemoveTitle"),
                            body: `${slug}\n\nIts cached releases, CI runs and downloads will be removed.`,
                            actionLabel: t("settings.repoRemove"),
                            onConfirm: () => onDeleteRepo(repo.id),
                          });
                        }}
                        className="w-8 h-8 rounded-lg flex items-center justify-center text-ink-3 hover:text-rose-300 hover:bg-rose-400/10 active:scale-95 transition"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {isEditing && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleSaveEdit(repo.id);
                      }}
                      className="rounded-xl bg-canvas border border-line p-2.5 space-y-2 animate-fade-in"
                    >
                      <FilterInputRow
                        id={`edit-${repo.id}-ak3`}
                        badgeKind="ak3"
                        label={t("settings.repos.filters.ak3")}
                        value={editingFilters.ak3}
                        placeholder="*AnyKernel3*.zip"
                        compact
                        onChange={(ak3) => setEditingFilters((f) => ({ ...f, ak3 }))}
                      />
                      <FilterInputRow
                        id={`edit-${repo.id}-apk`}
                        badgeKind="apk"
                        label={t("settings.repos.filters.apk")}
                        value={editingFilters.apk}
                        placeholder="*manager*.apk"
                        compact
                        onChange={(apk) => setEditingFilters((f) => ({ ...f, apk }))}
                      />
                      <FilterInputRow
                        id={`edit-${repo.id}-mod`}
                        badgeKind="module"
                        label={t("settings.repos.filters.modules")}
                        value={editingFilters.module}
                        placeholder="*module*.zip"
                        compact
                        onChange={(module) => setEditingFilters((f) => ({ ...f, module }))}
                      />
                      <div className="flex items-center justify-end gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => setEditingRepoId(null)}
                          className="h-8 px-3 rounded-lg bg-surface-raised border border-line text-[12px] font-medium text-ink-2"
                        >{t("common.cancel")}</button>
                        <button
                          type="submit"
                          className="h-8 px-3 rounded-lg bg-accent text-[#0B0D11] text-[12px] font-semibold inline-flex items-center gap-1 active:scale-95 transition"
                        >
                          <Check className="w-3.5 h-3.5 stroke-[2.5]" />{t("common.save")}</button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. GitHub API Key (CI) */}
      <section ref={apiKeySectionRef} className="space-y-2.5">
        <div className="flex items-center justify-between px-0.5">
          <div className="flex items-center gap-1.5">
            <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3">
              {t("settings.token.section")}
            </h2>
            <button
              type="button"
              onClick={onOpenPatHelp}
              aria-label={t("settings.token.helpAria")}
              title={t("settings.token.helpTitle")}
              className="w-5 h-5 rounded-full border border-line-strong text-ink-3 hover:text-accent hover:border-accent/50 active:scale-95 transition flex items-center justify-center shrink-0"
            >
              <CircleHelp className="w-3.5 h-3.5" />
            </button>
          </div>
          {apiKey.saved ? (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-400/12 text-emerald-300 text-[10.5px] font-medium leading-none">
              <CheckCircle2 className="w-3 h-3" />
              {t("settings.saved")}
            </span>
          ) : (
            <span className="px-1.5 py-0.5 rounded-md bg-amber-400/12 text-amber-300 text-[10.5px] font-medium leading-none">{t("settings.notSet")}</span>
          )}
        </div>

        <div className="rounded-2xl bg-surface border border-line p-3.5 space-y-3">
          <p className="text-[12px] text-ink-2 leading-relaxed">
            {t("settings.tokenHowTo")}
          </p>

          <div className="-mx-3.5 border-y border-line/70">
            <SettingToggleRow
              title={t("settings.token.sessionOnly")}
              description={
                settings.sessionOnlyKey
                  ? t("settings.sessionOnlyOn")
                  : t("settings.sessionOnlyOff")
              }
              checked={Boolean(settings.sessionOnlyKey)}
              onChange={(next) => onUpdateSettings({ sessionOnlyKey: next })}
            />
          </div>

          {apiKey.saved && !editingKey ? (
            <div className="space-y-2.5">
              <div className="rounded-xl bg-canvas border border-line px-3 py-2.5 flex items-center gap-2 min-w-0">
                <KeyRound className="w-4 h-4 text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <p className="font-mono text-[12.5px] text-ink truncate">
                    {apiKey.preview}
                  </p>
                  <p className="text-[10.5px] text-ink-3 capitalize">
                    {t("settings.keyTokenType", { type: apiKey.tokenType })}
                  </p>
                  <p className="text-[10px] text-ink-3 leading-tight mt-0.5">
                    {settings.sessionOnlyKey
                      ? t("settings.keySessionOnlyBadge")
                      : keyStorage === "encrypted"
                      ? t("settings.keyEncryptedBadge")
                      : keyStorage === "restricted"
                      ? t("settings.keyOwnerBadge")
                      : keyStorage === "locked"
                      ? t("settings.keyLockedBadge")
                      : "secrets/github_token"}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingKey(true);
                    window.setTimeout(() => apiKeyInputRef.current?.focus(), 40);
                  }}
                  className="flex-1 h-9 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink active:scale-[0.98] transition"
                >{t("settings.token.replace")}</button>
                <button
                  type="button"
                  onClick={() => {
                    requestConfirm({
                      title: t("settings.keyRemoveTitle"),
                      body: t("settings.keyRemoveBody"),
                      actionLabel: t("settings.keyRemove"),
                      onConfirm: onRemoveApiKey,
                    });
                  }}
                  className="h-9 px-3.5 rounded-xl bg-surface-raised border border-line text-[12.5px] font-medium text-rose-300 hover:bg-rose-400/10 hover:border-rose-400/25 active:scale-[0.98] transition"
                >{t("settings.repoRemove")}</button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveToken} className="space-y-2.5">
              <div className="relative">
                <input
                  ref={apiKeyInputRef}
                  type={showToken ? "text" : "password"}
                  value={tokenInput}
                  onChange={(e) => {
                    setTokenInput(e.target.value);
                    if (tokenError) setTokenError("");
                  }}
                  placeholder={t("settings.token.placeholder")}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full h-10 pl-3 pr-10 rounded-xl bg-canvas border border-line-strong font-mono text-[12px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent"
                />
                <button
                  type="button"
                  aria-label={showToken ? t("settings.token.hide") : t("settings.token.show")}
                  onClick={() => setShowToken((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-3 hover:text-ink"
                >
                  {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>

              {tokenError && <p className="text-[11.5px] text-rose-300">{tokenError}</p>}

              <div className="flex items-center gap-2">
                {apiKey.saved && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingKey(false);
                      setTokenInput("");
                      setTokenError("");
                    }}
                    className="h-9 px-3 rounded-xl bg-surface-raised border border-line text-[12px] font-medium text-ink-2"
                  >{t("common.cancel")}</button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setTokenInput("ghp_demoPreviewToken73kQ91vL9f2a");
                    setTokenError("");
                  }}
                  className="h-9 px-3 rounded-xl bg-surface-raised border border-line text-[12px] font-medium text-ink-2 hover:text-ink transition"
                >{t("settings.demoKey")}</button>
                <button
                  type="submit"
                  className="flex-1 h-9 rounded-xl bg-accent text-[#0B0D11] text-[12.5px] font-semibold active:scale-[0.98] transition"
                >{t("settings.token.save")}</button>
              </div>
            </form>
          )}
        </div>
      </section>

      {/* 3. Language - a native select, because it is the one control that has
          to work before the app can be read in the user's own language. */}
      <section className="space-y-2">
        <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3 px-0.5">
          {t("settings.language.section")}
        </h2>
        <div className="rounded-2xl bg-surface border border-line px-3.5 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-ink leading-tight">
                {t("settings.language.label")}
              </p>
              <p className="text-[11.5px] text-ink-2 mt-0.5 leading-snug">
                {t("settings.language.description")}
              </p>
            </div>
            <div className="relative shrink-0">
              <select
                aria-label={t("settings.language.label")}
                value={language}
                onChange={(e) => {
                  const next = e.target.value;
                  setLanguage(next as typeof language);
                  onUpdateSettings({ language: next as AppSettings["language"] });
                }}
                className="appearance-none h-9 pl-3 pr-8 rounded-xl bg-canvas border border-line-strong text-[12.5px] text-ink focus:outline-none focus:border-accent"
              >
                <option value="system">{t("settings.language.system")}</option>
                {languages.map((meta) => (
                  <option key={meta.code} value={meta.code}>
                    {meta.nativeName}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-ink-3 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>
          {language === "system" && (
            <p className="text-[10.5px] text-ink-3 mt-2 leading-snug">
              {t("settings.language.systemHint")}
            </p>
          )}
        </div>
      </section>

      {/* 4. Preferences */}
      <section className="space-y-2">
        <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3 px-0.5">
          {t("settings.prefs.section")}
        </h2>
        <div className="rounded-2xl bg-surface border border-line divide-y divide-line">
          <SettingToggleRow
            title={t("settings.prefs.prereleases")}
            description={t("settings.prefs.prereleasesDescription")}
            checked={settings.showPrereleases}
            onChange={(v) => onUpdateSettings({ showPrereleases: v })}
          />
          <SettingToggleRow
            title={t("settings.prefs.amoled")}
            description={t("settings.prefs.amoledDescription")}
            checked={settings.amoledBlack}
            onChange={(v) => onUpdateSettings({ amoledBlack: v })}
          />
          <SettingToggleRow
            title={t("settings.prefs.perfLogs")}
            description={t("settings.prefs.perfLogsDescription")}
            checked={perfLogging}
            onChange={onUpdatePerfLogging}
          />
        </div>
      </section>

      {/* 5. Developer (PC testing) - only when there is no KernelSU bridge */}
      {showDevSection && (
        <section className="space-y-2">
          <div className="flex items-center gap-1.5 px-0.5">
            <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-amber-300/80">
              {t("settings.dev.section")}
            </h2>
            {isDevActive && (
              <span className="px-1 py-[1px] rounded bg-amber-400/15 border border-amber-400/30 text-[8.5px] font-semibold tracking-wide text-amber-300 leading-none">
                DEV
              </span>
            )}
          </div>

          <div className="rounded-2xl bg-surface border border-amber-400/20 overflow-hidden divide-y divide-line/70">
            <div className="px-3.5 py-2.5">
              <p className="text-[11px] text-ink-2 leading-relaxed">
                {t("settings.dev.noBridge")}
              </p>
            </div>

            <SettingToggleRow
              title={t("settings.dev.simulate")}
              description={t("settings.dev.simulateDescription")}
              checked={devOptions.simulateDownloads}
              onChange={(v) => onUpdateDevOptions({ simulateDownloads: v })}
            />

            <div className="px-3.5 py-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-ink leading-tight">{t("settings.dev.slot")}</p>
                  <p className="text-[11px] text-ink-2 mt-0.5 leading-snug">
                    {detectedSlots.source === "getprop"
                      ? `Detected: ${detectedSlots.rawSuffix}`
                      : t("settings.slotNone")}
                    {devOptions.slot !== "auto" ? " · forced" : ""}
                  </p>
                </div>
                <span className="text-[11px] font-mono text-ink-2 shrink-0 tabular-nums mt-1">
                  {slotInfo.hasAb ? slotInfo.label : t("app.singleSlot")}
                </span>
              </div>

              <div
                className="grid grid-cols-4 gap-1.5"
                role="group"
                aria-label={t("settings.dev.slotAria")}
              >
                {(
                  [
                    { id: "auto", label: t("common.auto") },
                    { id: "_a", label: "A" },
                    { id: "_b", label: "B" },
                    { id: "single", label: t("common.single") },
                  ] as const
                ).map((opt) => {
                  const active = devOptions.slot === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() =>
                        onUpdateDevOptions({ slot: opt.id as DevSlotOverride })
                      }
                      className={`h-8 rounded-lg text-[11.5px] font-medium transition active:scale-95 border ${
                        active
                          ? "bg-ink text-[#0B0D11] border-ink"
                          : "bg-surface-raised border-line text-ink-2 hover:text-ink"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-[10px] text-ink-3 leading-snug">
                {t("settings.dev.slotHint", {
                  auto: t("common.auto"),
                  single: t("common.single"),
                })}
              </p>
            </div>
          </div>
        </section>
      )}

            {/* 4. File Storage & Cache */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3">
            {t("settings.storage.section")}
          </h2>
          {!cacheInfo.persistent && (
            <span className="px-1.5 py-0.5 rounded-md bg-amber-400/12 text-amber-300 text-[10.5px] font-mono font-medium leading-none">{t("settings.token.sessionOnly")}</span>
          )}
        </div>

        <div className="rounded-2xl bg-surface border border-line divide-y divide-line overflow-hidden">
          {/* Active storage backend (tap to switch) */}
          <button
            type="button"
            disabled={storageBusy}
            onClick={onOpenBackendPicker}
            aria-label={t("settings.storage.changeAria", { label: cacheInfo.label })}
            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-surface-raised active:bg-surface-active disabled:opacity-55 disabled:pointer-events-none transition"
          >
            <div className="flex items-center gap-1.5 shrink-0">
              <span className="text-[13px] text-ink-2">{t("settings.storage.backend")}</span>
              {cacheInfo.preference === "auto" && (
                <span className="px-1 py-0.5 rounded bg-canvas border border-line font-mono text-[9.5px] text-ink-3 leading-none">
                  {t("settings.storage.autoBadge")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  cacheInfo.backend === "opfs" ||
                  cacheInfo.backend === "indexedDb" ||
                  cacheInfo.backend === "kernelsu"
                    ? "bg-emerald-400"
                    : "bg-amber-400"
                }`}
              />
              <span className="text-[12px] font-mono text-ink truncate">{cacheInfo.label}</span>
              {cacheInfo.backend === "kernelsu" && cacheInfo.method === "shell" && (
                <span className="px-1 py-0.5 rounded bg-amber-400/12 text-[9.5px] text-amber-300 leading-none shrink-0">
                  {t("settings.storage.fallbackBadge")}
                </span>
              )}
              <ChevronRight className="w-3.5 h-3.5 text-ink-3 shrink-0" />
            </div>
          </button>

          {cacheInfo.unavailableReason && (
            <div className="px-3.5 py-2 bg-amber-400/[0.06] flex items-start gap-2 text-[11px] text-amber-200/90 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
              <span>{cacheInfo.unavailableReason}</span>
            </div>
          )}

          {/* Cache (JSON) counter */}
          <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-surface-raised border border-line flex items-center justify-center text-accent shrink-0">
                <FileJson className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-ink leading-tight">{t("settings.storage.cacheJson")}</p>
                <p className="text-[11px] font-mono text-ink-3 truncate mt-0.5 leading-tight">
                  {cacheInfo.rootPath}
                </p>
              </div>
            </div>
            <div className="text-right shrink-0">
              <p className="text-[11.5px] font-mono text-ink tabular-nums leading-tight">
                {cacheInfo.totalBytes > 0 ? formatBytes(cacheInfo.totalBytes) : t("common.empty")}
              </p>
              <p className="text-[10px] font-mono text-ink-3 tabular-nums leading-tight mt-0.5">
                {cacheInfo.files.length === 1
                  ? t("common.fileCountOne", { count: cacheInfo.files.length })
                  : t("common.fileCount", { count: cacheInfo.files.length })}
              </p>
            </div>
          </div>

          {/* Individual JSON file breakdown */}
          <div className="py-1 bg-canvas/55">
            {/*
              * One row per stored JSON file. The cache is one file per repository
              * now, so the list has to come from the files that exist rather than
              * from a fixed list of four names - a repo with no cache simply has
              * no row, and the placeholder rows say the cache has not been read yet.
              */}
            {(() => {
              const cachePaths = cacheInfo.files
                .map((f) => f.path)
                .filter((path) => path.startsWith("cache/"))
                .sort();
              const rows: string[] =
                cachePaths.length > 0
                  ? [DATA_FILES.config, DATA_FILES.history, ...cachePaths]
                  : [
                      DATA_FILES.config,
                      DATA_FILES.history,
                      `${CACHE_KIND_DIR.releases}/`,
                      `${CACHE_KIND_DIR.runs}/`,
                    ];

              return rows.map((filePath) => {
                const entry = cacheInfo.files.find((f) => f.path === filePath);
                if (!entry) {
                  return (
                    <div
                      key={filePath}
                      className="px-3.5 py-1.5 flex items-center justify-between gap-2 text-[11.5px] font-mono"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <FileJson className="w-3 h-3 shrink-0 text-ink-3/45" />
                        <span className="truncate text-ink-3/60">{filePath}</span>
                      </div>
                      <span className="shrink-0 tabular-nums text-ink-3/50 pr-4">-</span>
                    </div>
                  );
                }
                return (
                  <button
                    key={filePath}
                    type="button"
                    onClick={() => onInspectFile(filePath)}
                    aria-label={`Inspect ${filePath}`}
                    className="w-full px-3.5 py-1.5 flex items-center justify-between gap-2 text-[11.5px] font-mono text-left hover:bg-white/[0.04] active:bg-white/[0.07] transition"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <FileJson className="w-3 h-3 shrink-0 text-accent/85" />
                      <span className="truncate text-ink">{filePath}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="tabular-nums text-ink-2">{formatBytes(entry.bytes)}</span>
                      <ChevronRight className="w-3 h-3 text-ink-3" />
                    </div>
                  </button>
                );
              });
            })()}
          </div>

          <div className="px-3.5 py-2 border-t border-line/70 flex items-center justify-between gap-2">
            <p className="text-[13px] text-ink-2">{t("settings.storage.releasesFetched")}</p>
            <span className="text-[11.5px] font-mono text-ink tabular-nums">
              {cacheInfo.releasesFetchedAt
                ? relativeFromNow(cacheInfo.releasesFetchedAt)
                : "never"}
            </span>
          </div>

          <div className="px-3.5 py-2 border-t border-line/50 flex items-center justify-between gap-2">
            <p className="text-[13px] text-ink-2">{t("settings.storage.runsFetched")}</p>
            <span className="text-[11.5px] font-mono text-ink tabular-nums">
              {cacheInfo.runsFetchedAt ? relativeFromNow(cacheInfo.runsFetchedAt) : "never"}
            </span>
          </div>

          {/* Downloaded files counter (separate from cache) */}
          <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 border-t border-line">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-surface-raised border border-line flex items-center justify-center text-sky-300 shrink-0">
                <FolderArchive className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-ink leading-tight">{t("settings.storage.downloadFiles")}</p>
                <p className="text-[11px] font-mono text-ink-3 truncate mt-0.5 leading-tight">
                  {downloadInfo.available ? `${downloadInfo.rootPath}downloads/` : t("settings.backendNoBinary")}
                </p>
              </div>
            </div>
            <div className="text-right shrink-0">
              <p className="text-[11.5px] font-mono text-ink tabular-nums leading-tight">
                {downloadInfo.bytes > 0 ? formatBytes(downloadInfo.bytes) : t("common.empty")}
              </p>
              <p className="text-[10px] font-mono text-ink-3 tabular-nums leading-tight mt-0.5">
                {downloadInfo.count === 1
                  ? t("common.fileCountOne", { count: downloadInfo.count })
                  : t("common.fileCount", { count: downloadInfo.count })}
              </p>
            </div>
          </div>

          <div className="px-3 pt-2 pb-2.5 space-y-2">
            <button
              type="button"
              onClick={onCopyStorageReport}
              className="w-full h-9 rounded-xl bg-surface-raised border border-line-strong text-[12px] font-medium text-ink active:scale-[0.98] transition"
            >{t("settings.copyStorageReport")}</button>
            <button
              type="button"
              onClick={onExportCache}
              className="w-full h-9 rounded-xl bg-surface-raised border border-line-strong text-[12px] font-medium text-ink active:scale-[0.98] transition"
            >{t("settings.exportJson")}</button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                // Never disabled: the cache files can exist on disk while the
                // store's own listing misses them, and a dead button reads as
                // "clear cache does not work".
                onClick={() =>
                  requestConfirm({
                    title: t("settings.clearCacheTitle"),
                    body: t("settings.clearCacheBody"),
                    actionLabel: t("settings.storage.clearCache"),
                    onConfirm: onClearCache,
                  })
                }
                className="flex-1 h-9 rounded-xl bg-surface-raised border border-line text-[12px] font-medium text-rose-300 hover:bg-rose-400/10 hover:border-rose-400/25 disabled:opacity-40 disabled:pointer-events-none active:scale-[0.98] transition"
              >{t("settings.storage.clearCache")}</button>
              <button
                type="button"
                disabled={!downloadInfo.available || downloadInfo.count === 0}
                onClick={onClearDownloads}
                className="flex-1 h-9 rounded-xl bg-surface-raised border border-line text-[12px] font-medium text-rose-300 hover:bg-rose-400/10 hover:border-rose-400/25 disabled:opacity-40 disabled:pointer-events-none active:scale-[0.98] transition"
              >{t("settings.storage.clearDownloads")}</button>
            </div>
          </div>
        </div>
        <p className="text-[10.5px] text-ink-3 px-1 leading-snug">{t("settings.storage.wipeHint")}</p>
      </section>

      {/* 5. About */}
      <section className="space-y-2">
        <h2 className="text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-3 px-0.5">
          {t("settings.about.section")}
        </h2>
        <div className="rounded-2xl bg-surface border border-line overflow-hidden">
          <button
            type="button"
            onClick={onOpenAbout}
            className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-raised active:bg-surface-active transition"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-accent-soft border border-accent/25 text-accent flex items-center justify-center shrink-0">
                <Info className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <p className="text-[13px] font-medium text-ink truncate">
                    {t("about.aboutName", { name: moduleInfo.name })}
                  </p>
                  <span className="px-1.5 py-0.5 rounded bg-canvas border border-line font-mono text-[10px] text-ink-2 leading-none shrink-0">
                    {moduleInfo.version}
                  </span>
                </div>
                <p className="text-[11.5px] text-ink-2 truncate mt-0.5">
                  {t("settings.about.summary")}
                </p>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-ink-3 shrink-0" />
          </button>
        </div>
      </section>

      {/* Reset Preview */}
      <button
        type="button"
        onClick={() =>
          requestConfirm({
            title: t("settings.resetTitle"),
            body: t("settings.resetBody"),
            actionLabel: t("settings.resetAction"),
            onConfirm: onResetDemo,
          })
        }
        className="w-full h-10 rounded-xl bg-surface border border-line text-[12.5px] font-medium text-ink-2 hover:text-ink hover:bg-surface-raised active:scale-[0.985] transition inline-flex items-center justify-center gap-1.5"
      >
        <RotateCcw className="w-3.5 h-3.5" />{t("settings.resetAppState")}</button>
    </div>
  );
}

function FilterInputRow({
  id,
  badgeKind,
  label,
  value,
  placeholder,
  compact = false,
  onChange,
}: {
  id: string;
  badgeKind: "ak3" | "apk" | "module";
  label: string;
  value: string;
  placeholder: string;
  compact?: boolean;
  onChange: (next: string) => void;
}) {
  const dotCls =
    badgeKind === "ak3"
      ? "bg-accent"
      : badgeKind === "apk"
      ? "bg-sky-300"
      : "bg-amber-300";

  return (
    <div className="flex items-center gap-2">
      <label
        htmlFor={id}
        className="w-[96px] shrink-0 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-2 cursor-pointer"
      >
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotCls}`} aria-hidden="true" />
        <span className="truncate">{label}</span>
      </label>
      <input
        id={id}
        type="text"
        aria-label={`${label} filename filter`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={`flex-1 min-w-0 px-2.5 rounded-xl border border-line-strong font-mono text-[11.5px] text-ink placeholder:text-ink-3 focus:outline-none focus:border-accent ${
          compact ? "h-8.5 bg-surface" : "h-9 bg-canvas"
        }`}
      />
    </div>
  );
}

function SettingToggleRow({
  title,
  description,
  checked,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      onClick={() => onChange(!checked)}
      className="px-3.5 py-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-surface-raised/60 transition"
    >
      <div className="min-w-0">
        <p className="text-[13px] font-medium text-ink leading-snug">{title}</p>
        <p className="text-[11.5px] text-ink-2 mt-0.5 leading-snug">{description}</p>
      </div>
      <div onClick={(e) => e.stopPropagation()}>
        <Switch checked={checked} onChange={onChange} ariaLabel={title} />
      </div>
    </div>
  );
}
