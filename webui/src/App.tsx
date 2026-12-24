import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  History,
  Info,
  Settings,
  Tag,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { type ModuleMetadata } from "./data/appInfo";
import { readBootPrefs, writeBootPrefs } from "./data/bootPrefs";
import { resolveModuleMetadata, resolveModuleMetadataSync } from "./data/moduleProp";
import {
  EMPTY_REPO_FILTERS,
  INITIAL_API_KEY,
  INITIAL_REPOS,
  upgradeDefaultRepos,
  INITIAL_SETTINGS,
  detectPackageKind,
  formatBytes,
  formatDateTime,
  isDownloadableFile,
  maskToken,
  relativeFromNow,
} from "./data/mockData";
import { installActionLabel } from "./i18n/labels";
import { translateError } from "./i18n/errors";
import {
  GitHubRequestError,
  fetchRepoInfo,
  fetchRepoReleases,
  fetchRepoRuns,
  fetchRunArtifacts,
  fetchRunById,
} from "./data/github";
import {
  BACKEND_META,
  KSU_STORAGE_DIR,
  canShellDownload,
  isNoDownloaderError,
  runShellDownload,
  shellMoveFile,
  shellSha256,
  type FileStore,
} from "./data/fileStore";
import {
  DATA_FILES,
  INITIAL_STORAGE_STATS,
  buildDownloadRelPath,
  buildExportJson,
  clearAllDataFiles,
  clearCacheFiles,
  resumeCacheWrites,
  suspendCacheWrites,
  clearDownloadFiles,
  clearGithubToken,
  getDownloadPresence,
  getGithubTokenStatus,
  invalidateDownloadIndex,
  getDownloadStoreStats,
  getDownloadStore,
  getStorageStats,
  loadAllData,
  loadConfigOnly,
  withTimeout,
  loadGithubToken,
  resetDownloadStore,
  readFileForDownload,
  removeBinaryFile,
  removeDownloadArtifacts,
  loadCachesOnly,
  removeDataFileDetailed,
  removeRepoCacheFiles,
  repoKeyFor,
  saveConfigFile,
  saveGithubToken,
  saveHistoryFile,
  saveReleasesCacheFile,
  saveRunsCacheFile,
  sweepDownloadSidecars,
  switchStorageBackend,
  CACHE_KIND_DIR,
  INITIAL_DOWNLOAD_STATS,
  type SecretStorageState,
  type DownloadStoreStats,
  type StorageStats,
  type StoreFilesData,
} from "./data/storage";
import { runKsuExec, shQuote } from "./data/ksuExec";
import {
  DEFAULT_SLOT_INFO,
  applySlotOverride,
  detectDeviceSlots,
  type DeviceSlotInfo,
} from "./data/deviceInfo";
import {
  DEFAULT_DEV_OPTIONS,
  isDevActive,
  loadDevOptions,
  saveDevOptions,
  simulateDownloadToStore,
  type DevOptions,
} from "./data/devMode";
import { describeDownloadError, downloadFileToStore } from "./data/downloads";
import type { BackendPreference } from "./data/fileStore";
import { getFileStore } from "./data/fileStore";
import { deleteRunArtifacts, listRunFolders, sweepOrphanRunFolders } from "./data/runArtifacts";
import { recoverInterruptedInstalls } from "./data/recoverRuns";
import {
  markNav,
  markTap,
  reportTapHandled,
  setPerfLogging as setPerfLoggingEnabled,
  startPerfMonitor,
} from "./data/perf";
import { pushTabEntry, resetTabHistory, tabFromHistoryState, useBackToClose } from "./data/backNav";
import { I18nProvider } from "./i18n/context";
import { createTranslator, resolveLocale, type LanguageSetting } from "./i18n";
import { storageReport } from "./data/diagnostics";
import type {
  ActiveDownload,
  ApiKeyConfig,
  AppSettings,
  CIArtifact,
  CIRun,
  DownloadedPackage,
  InstallRecord,
  LogScreenState,
  ReleaseAsset,
  ReleaseItem,
  RepoConfig,
  RepoFilterValue,
  RepoFilters,
  TabId,
  TargetSlot,
  ToastMessage,
} from "./types";
import { AK3Mark } from "./components/Icons";
import { RepoFilterBar } from "./components/RepoFilterBar";
import { ReleasesView } from "./components/ReleasesView";
import { ReleaseDetailSheet } from "./components/ReleaseDetailSheet";
import { CIView } from "./components/CIView";
import { CIRunDetailSheet } from "./components/CIRunDetailSheet";
import { HistoryView } from "./components/HistoryView";
import { SettingsView } from "./components/SettingsView";
import { SlotPickerModal } from "./components/SlotPickerModal";
import { AboutModal } from "./components/AboutModal";
import { PatHelpModal } from "./components/PatHelpModal";
import { JsonFileModal } from "./components/JsonFileModal";
import { BackendPickerModal } from "./components/BackendPickerModal";
import { ConfirmModal, type ConfirmRequest } from "./components/ConfirmModal";
import { InstallLogPage } from "./components/InstallLogPage";
import { FlashPage } from "./components/FlashPage";


function triggerJsonDownload(fileName: string, content: string): void {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}


/**
 * Run `work` once the browser has painted, then get out of the way. `useEffect`
 * fires before paint, and a chain of `ksu.exec`-backed reads started there keeps
 * the first frame waiting behind them.
 */
function afterPaint(work: () => void | Promise<void>): number {
  const idle = (
    globalThis as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (typeof idle === "function") {
    return idle(() => void work(), { timeout: 1_500 });
  }
  return window.setTimeout(() => void work(), 120);
}

export /**
 * Which repository a `cache/<kind>/<key>.json` file holds.
 *
 * The file name is derived from the repoId by `repoKeyFor`, so it is matched by
 * re-deriving it. A file whose repository has since been removed matches
 * nothing, and the caller falls back to the whole list rather than claiming the
 * file is empty.
 */
function repoIdForCachePath(
  path: string,
  kind: "releases" | "runs",
  repoIds: readonly string[]
): string | null {
  const prefix = `${CACHE_KIND_DIR[kind]}/`;
  if (!path.startsWith(prefix)) return null;
  const key = path.slice(prefix.length).replace(/\.json$/, "");
  return repoIds.find((repoId) => repoKeyFor(repoId) === key) ?? null;
}

function App() {
  const [moduleMeta, setModuleMeta] = useState<ModuleMetadata>(
    () => resolveModuleMetadataSync().metadata
  );
  const [activeTab, setActiveTab] = useState<TabId>("releases");
  // Timed during render: this runs before the tab's own component renders, and
  // a child's mount effect runs before the parent's effect would.
  useMemo(() => {
    markNav(activeTab);
    return activeTab;
  }, [activeTab]);
  const [expandedHistoryAssets, setExpandedHistoryAssets] = useState<Record<string, boolean>>({});

  const [repos, setRepos] = useState<RepoConfig[]>(INITIAL_REPOS);
  const [releases, setReleases] = useState<ReleaseItem[]>([]);
  const [runs, setRuns] = useState<CIRun[]>([]);
  const [repoFilter, setRepoFilter] = useState<RepoFilterValue>(INITIAL_REPOS[0]?.id ?? "all");
  const [apiKey, setApiKey] = useState<ApiKeyConfig>(INITIAL_API_KEY);
  /**
   * Language and the AMOLED flag start from the local mirror, not from the
   * defaults: config.json is behind the shell bridge and arrives late, and the
   * first frame must not be in the wrong language while it does.
   */
  const [settings, setSettings] = useState<AppSettings>(() => ({
    ...INITIAL_SETTINGS,
    ...readBootPrefs(),
  }));
  /**
   * The perf switch is a preference of this device's console, not of the
   * module's data, so it lives in localStorage next to the language: it has to
   * be known before the shell bridge answers, because the monitor starts once
   * at boot. On unless it was turned off.
   */
  const [perfLogging, setPerfLogging] = useState<boolean>(
    () => readBootPrefs().perfLogging !== false
  );
  // The shell translates with the same dictionary the children get, so the tab
  // bar and the screens can never disagree about the language.
  const tr = useMemo(
    () => createTranslator(resolveLocale(settings.language)),
    [settings.language]
  );
  const t = tr;
  // Mirror the two boot-time preferences the moment they change, so a restart
  // never has to wait for the config file to render the right language.
  useEffect(() => {
    writeBootPrefs({ language: settings.language, amoledBlack: settings.amoledBlack });
  }, [settings.language, settings.amoledBlack]);

  const setLanguage = useCallback(
    (language: LanguageSetting) => {
      writeBootPrefs({ language });
      setSettings((prev) => ({ ...prev, language }));
    },
    []
  );

  const [hydrated, setHydrated] = useState(false);
  /**
   * Releases and CI refresh independently - both can run at the same time
   * (they write different cache files and different state slices).
   */
  const [refreshingScopes, setRefreshingScopes] = useState<Array<"releases" | "ci">>([]);
  const refreshingScopesRef = useRef<Set<"releases" | "ci">>(new Set());
  const isRefreshing = refreshingScopes.length > 0;

  const markScopeRefreshing = useCallback((scope: "releases" | "ci", active: boolean) => {
    if (active) refreshingScopesRef.current.add(scope);
    else refreshingScopesRef.current.delete(scope);
    setRefreshingScopes(Array.from(refreshingScopesRef.current));
  }, []);
  const [refreshKey, setRefreshKey] = useState(0);
  const [releasesFetchedAt, setReleasesFetchedAt] = useState<number | null>(null);
  const [runsFetchedAt, setRunsFetchedAt] = useState<number | null>(null);
  const [storageStats, setStorageStats] = useState<StorageStats>(INITIAL_STORAGE_STATS);
  const [downloadStats, setDownloadStats] =
    useState<DownloadStoreStats>(INITIAL_DOWNLOAD_STATS);
  const [keyStorage, setKeyStorage] = useState<SecretStorageState | null>(null);
  /**
   * True until the release/CI/history caches have been read. The first paint no
   * longer waits for them, so every "nothing here yet" message has to know the
   * difference between "empty" and "still loading" - otherwise it lies for the
   * two or three seconds the read takes.
   */
  const [cacheLoading, setCacheLoading] = useState(true);
  const [detectedSlots, setDetectedSlots] = useState<DeviceSlotInfo>(DEFAULT_SLOT_INFO);
  const [devOptions, setDevOptions] = useState<DevOptions>(DEFAULT_DEV_OPTIONS);

  /** Developer switches live in localStorage only - never in config.json. */
  useEffect(() => {
    setDevOptions(loadDevOptions());
  }, []);

  const updateDevOptions = useCallback((patch: Partial<DevOptions>) => {
    setDevOptions((prev) => {
      const next = { ...prev, ...patch };
      saveDevOptions(next);
      return next;
    });
  }, []);

  /* Slot layout: getprop result + optional developer override. */
  const slotInfo = useMemo(
    () => applySlotOverride(detectedSlots, devOptions.slot),
    [detectedSlots, devOptions.slot]
  );
  /** No KernelSU bridge → the Developer section is offered at all. */
  const devEnvironment = !detectedSlots.ksuAvailable;
  /** DEV badge: simulate on, or the slot no longer on Auto. */
  const showDevBadge = isDevActive(devOptions);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeDownload, setActiveDownload] = useState<ActiveDownload | null>(null);
  const [downloads, setDownloads] = useState<DownloadedPackage[]>([]);
  const [installs, setInstalls] = useState<InstallRecord[]>([]);
  const [readyBannerPkg, setReadyBannerPkg] = useState<DownloadedPackage | null>(null);

  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [slotPickerPkg, setSlotPickerPkg] = useState<DownloadedPackage | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [patHelpOpen, setPatHelpOpen] = useState(false);
  const [inspectFilePath, setInspectFilePath] = useState<string | null>(null);
  const [backendPickerOpen, setBackendPickerOpen] = useState(false);
  const [logScreen, setLogScreen] = useState<LogScreenState | null>(null);
  const [, setClockTick] = useState(0);

  // Main-thread blocks and slow events, straight from the browser. Turning the
  // switch off disconnects the observers; turning it back on reconnects them.
  useEffect(() => {
    setPerfLoggingEnabled(perfLogging);
    startPerfMonitor();
  }, [perfLogging]);

  const updatePerfLogging = useCallback((on: boolean) => {
    setPerfLogging(on);
    writeBootPrefs({ perfLogging: on });
  }, []);

  const [focusApiKeySeq, setFocusApiKeySeq] = useState(0);
  const [focusRepoSeq, setFocusRepoSeq] = useState(0);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);

  const tabTappedRef = useRef<string>(activeTab);
  if (tabTappedRef.current !== activeTab) {
    tabTappedRef.current = activeTab;
    reportTapHandled(`tab → ${activeTab}`);
  }

  const requestConfirm = useCallback((req: ConfirmRequest) => {
    // How long the tap waited for the main thread before this ran. -1 (and no
    // log line) when the confirmation was requested programmatically.
    reportTapHandled("confirm");
    setConfirmRequest(req);
  }, []);

  const scrollRef = useRef<HTMLDivElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const downloadTimerRef = useRef<number | null>(null);
  const downloadFinishRef = useRef<number | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const saveTimersRef = useRef<{
    config: number | null;
    history: number | null;
    releases: number | null;
    runs: number | null;
  }>({ config: null, history: null, releases: null, runs: null });
  const toastIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const downloadsRef = useRef<DownloadedPackage[]>([]);
  const activeDownloadRef = useRef<ActiveDownload | null>(null);
  const sheetOpenRef = useRef(false);
  const activeTabRef = useRef<TabId>("releases");
  const latestInstallRef = useRef<Record<string, InstallRecord>>({});
  const artifactsBusyRef = useRef<Set<string>>(new Set());
  const releasesRef = useRef<ReleaseItem[]>([]);
  const runsRef = useRef<CIRun[]>([]);
  const releasesFetchedAtRef = useRef<number | null>(null);
  const runsFetchedAtRef = useRef<number | null>(null);
  const lastFetchedAt = Math.max(releasesFetchedAt ?? 0, runsFetchedAt ?? 0) || null;
  const showToastRef = useRef<
    (
      text: string,
      options?: {
        tone?: ToastMessage["tone"];
        actionLabel?: string;
        onAction?: () => void;
      }
    ) => void
  >(() => {});
  const savedRefs = useRef({
    repos: INITIAL_REPOS,
    apiKey: INITIAL_API_KEY,
    settings: INITIAL_SETTINGS,
    downloads: [] as DownloadedPackage[],
    installs: [] as InstallRecord[],
    releases: [] as ReleaseItem[],
    runs: [] as CIRun[],
  });

  const selectedRelease = useMemo(
    () => (selectedReleaseId ? releases.find((r) => r.id === selectedReleaseId) ?? null : null),
    [releases, selectedReleaseId]
  );

  const selectedRun = useMemo(
    () => (selectedRunId ? runs.find((r) => r.id === selectedRunId) ?? null : null),
    [runs, selectedRunId]
  );

  const repoById = useMemo(() => {
    const map: Record<string, RepoConfig> = {};
    for (const r of repos) map[r.id] = r;
    return map;
  }, [repos]);

  const downloadedByAsset = useMemo(() => {
    const map: Record<string, DownloadedPackage> = {};
    for (const d of downloads) map[d.assetId] = d;
    return map;
  }, [downloads]);

  const downloadedCountByParent = useMemo(() => {
    const map: Record<string, number> = {};
    for (const d of downloads) map[d.parentId] = (map[d.parentId] ?? 0) + 1;
    return map;
  }, [downloads]);

  const { latestInstallByAsset, installsByAsset } = useMemo(() => {
    const grouped: Record<string, InstallRecord[]> = {};
    for (const rec of installs) {
      (grouped[rec.assetId] ??= []).push(rec);
    }
    const latest: Record<string, InstallRecord> = {};
    for (const [assetId, list] of Object.entries(grouped)) {
      list.sort((a, b) => b.installedOrder - a.installedOrder);
      latest[assetId] = list[0];
    }
    return { latestInstallByAsset: latest, installsByAsset: grouped };
  }, [installs]);

  /**
   * Savings used to trigger two full store listings on every debounced write.
   * Bursts are now coalesced and a second refresh can't start while one runs.
   */
  const statsRefreshTimer = useRef<number | null>(null);
  const statsRefreshBusy = useRef(false);

  const refreshStorageStats = useCallback(() => {
    if (statsRefreshTimer.current !== null) return; // already queued
    statsRefreshTimer.current = window.setTimeout(() => {
      statsRefreshTimer.current = null;
      if (statsRefreshBusy.current) return;
      statsRefreshBusy.current = true;
      void Promise.all([getStorageStats(), getDownloadStoreStats()])
        .then(([storage, downloads]) => {
          setStorageStats(storage);
          setDownloadStats(downloads);
        })
        .catch(() => undefined)
        .finally(() => {
          statsRefreshBusy.current = false;
        });
    }, 350);
  }, []);

  const cancelPendingSaves = useCallback(() => {
    const timers = saveTimersRef.current;
    (Object.keys(timers) as Array<keyof typeof timers>).forEach((key) => {
      const id = timers[key];
      if (id !== null) {
        window.clearTimeout(id);
        timers[key] = null;
      }
    });
  }, []);

  const applyStoreFiles = useCallback((data: StoreFilesData) => {
    const nextRepos = data.config
      ? upgradeDefaultRepos(data.config.repos)
      : INITIAL_REPOS.map((repo) => ({ ...repo, filters: { ...repo.filters } }));
    const nextApiKey = data.config?.apiKey ?? INITIAL_API_KEY;
    const nextSettings = data.config?.settings ?? { ...INITIAL_SETTINGS, ...readBootPrefs() };
    const nextDownloads = data.history?.downloads ?? [];
    const nextInstalls = data.history?.installs ?? [];
    const nextReleases = data.releases?.items ?? [];
    const nextRuns = data.runs?.items ?? [];
    const nextRelFetched = data.releases?.fetchedAt || null;
    const nextRunsFetched = data.runs?.fetchedAt || null;

    savedRefs.current = {
      repos: nextRepos,
      apiKey: nextApiKey,
      settings: nextSettings,
      downloads: nextDownloads,
      installs: nextInstalls,
      releases: nextReleases,
      runs: nextRuns,
    };
    releasesRef.current = nextReleases;
    runsRef.current = nextRuns;
    releasesFetchedAtRef.current = nextRelFetched;
    runsFetchedAtRef.current = nextRunsFetched;

    setRepos(nextRepos);
    setApiKey(nextApiKey);
    setSettings(nextSettings);
    setDownloads(nextDownloads);
    setInstalls(nextInstalls);
    setReleases(nextReleases);
    setRuns(nextRuns);
    setRepoFilter(nextRepos[0]?.id ?? "all");
    setReleasesFetchedAt(nextRelFetched);
    setRunsFetchedAt(nextRunsFetched);
  }, []);

  /**
   * Installing the root manager from inside its own WebUI kills this page
   * before the history record is written. The installer finishes on the device
   * and leaves its log and manifest behind, so on the next launch those are
   * adopted as history entries instead of being orphaned files on disk.
   */
  useEffect(() => {
    // The caches have to be in first: `known` is what tells the recovery which
    // log folders are already recorded, and before the load it is empty.
    if (!hydrated || cacheLoading) return;
    let cancelled = false;
    void (async () => {
      const store = await getFileStore().catch(() => null);
      if (!store || cancelled) return;
      const known = savedRefs.current.installs;
      const { records } = await recoverInterruptedInstalls(store, known).catch(() => ({
        records: [] as InstallRecord[],
        adopted: 0,
      }));
      if (cancelled || records.length === 0) return;
      setInstalls((prev) => {
        const have = new Set(prev.map((r) => r.runRel).filter(Boolean) as string[]);
        const fresh = records.filter((r) => !have.has(r.runRel as string));
        return fresh.length > 0 ? [...fresh, ...prev] : prev;
      });
      refreshStorageStats();
      showToast(
        records.length === 1
          ? t("toast.recoveredOne")
          : t("toast.recoveredMany", { count: records.length }),
        { tone: "success" }
      );
    })();
    return () => {
      cancelled = true;
    };
    // Runs once, after the stored history is loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, cacheLoading]);

  /* ---------------------------------------------------------- */
  /* Hydrate from JSON files on open (no network fetch)          */
  /* ---------------------------------------------------------- */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Config first: it carries the language, the theme, the repositories and
      // the key flag, so the first frame is already correct. Everything big -
      // the release and CI caches - lands behind that paint.
      const bootAt = Date.now();
      type EarlyConfig = Parameters<typeof applyStoreFiles>[0]["config"];
      let early: { config: EarlyConfig } = { config: null };
      try {
        // The shell bridge can take seconds on a cold WebView. Painting must not
        // be hostage to it: the language and the dark flag already came from the
        // local mirror, and whatever is still missing arrives below.
        early = await withTimeout<{ config: EarlyConfig }>(
          loadConfigOnly(),
          900,
          { config: null }
        );
      } catch {
        early = { config: null };
      }
      if (cancelled) return;
      applyStoreFiles({ config: early.config, history: null, releases: null, runs: null });
      setHydrated(true);
      const paintMs = Date.now() - bootAt;
      console.info(`[ak3-sync] boot: first paint after ${paintMs}ms`);

      const data = await loadAllData({
        ...(early.config ? { config: early.config } : {}),
        skipStats: true,
      }).catch(() => null);
      if (!data || cancelled) {
        if (!cancelled) setCacheLoading(false);
        return;
      }
      {
        applyStoreFiles(data);
        // Only now: the recovery pass below compares against the installs that
        // were just loaded, and a flag flipped earlier would make it re-adopt
        // rows that are already in history.
        setCacheLoading(false);
        console.info(`[ak3-sync] boot: caches loaded after ${Date.now() - bootAt}ms`);
        void getDownloadStoreStats().then(setDownloadStats);

        // Migrate a legacy plaintext token out of config.json, then load the PAT
        // from the secret store (never from the JSON config again).
        const legacyToken = data.config?.apiKey?.saved ? data.config.apiKey.token : "";
        void (async () => {
          if (legacyToken) {
            const moved = await saveGithubToken(legacyToken).catch(() => null);
            if (moved?.persisted) {
              await saveConfigFile({
                repos: data.config!.repos,
                apiKey: { ...data.config!.apiKey, token: "" },
                settings: data.config!.settings,
              }).catch(() => undefined);
            }
          }
          if (data.config?.settings?.sessionOnlyKey) {
            if (cancelled) return;
            // Session-only: nothing persisted, so the key must be re-entered.
            setApiKey((prev) => ({ ...prev, saved: false, token: "" }));
            setKeyStorage(null);
            return;
          }
          if (data.config?.apiKey?.saved) {
            const token = await loadGithubToken().catch(() => null);
            if (cancelled) return;
            if (token) {
              setApiKey((prev) =>
                prev.saved && prev.token ? prev : { ...data.config!.apiKey, token }
              );
            } else {
              // `saved` flag without a recoverable token → force re-entry
              setApiKey((prev) => ({ ...prev, saved: false, token: "" }));
            }
          }
          const status = await getGithubTokenStatus().catch(() => null);
          if (cancelled) return;
          setKeyStorage(status?.present ? status.method : null);
          if (status?.method === "locked") {
            // The file is there but was sealed by another WebUI host (or that
            // host's storage was cleared). Say so instead of pretending.
            showToastRef.current(t("toast.keyLocked"), { tone: "error" });
          }
        })();

        if (data.migratedFromLegacy) {
          showToastRef.current(t("toast.migrated"), { tone: "success" });
        }

        // Everything below costs a shell round-trip and nobody is looking at it
        // yet: the storage sizes, the download index, the slot probe and the
        // sidecar sweep all run after the frame, one at a time, so they cannot
        // queue in front of the cache reads on a serialised bridge.
        void afterPaint(async () => {
          if (cancelled) return;
          const info = await detectDeviceSlots().catch(() => null);
          if (!cancelled && info) setDetectedSlots(info);

          await new Promise((resolve) => window.setTimeout(resolve, 0));
          if (cancelled) return;
          const swept = await sweepDownloadSidecars().catch(() => 0);
          if (swept > 0) {
            console.info(`[ak3-sync] removed ${swept} stray download sidecar(s)`);
            void getDownloadStoreStats().then(setDownloadStats);
          }

          await new Promise((resolve) => window.setTimeout(resolve, 0));
          if (cancelled) return;
          const stats = await getStorageStats().catch(() => null);
          if (!cancelled && stats) setStorageStats(stats);
        });
      }
    })().catch(() => {
      if (!cancelled) {
        setHydrated(true);
        setCacheLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyStoreFiles]);

  /* Persist each logical JSON file only when its slice changes */
  useEffect(() => {
    if (!hydrated) return;
    const prev = savedRefs.current;
    if (prev.repos === repos && prev.apiKey === apiKey && prev.settings === settings) return;
    const t = window.setTimeout(() => {
      saveTimersRef.current.config = null;
      savedRefs.current.repos = repos;
      savedRefs.current.apiKey = apiKey;
      savedRefs.current.settings = settings;
      void saveConfigFile({ repos, apiKey, settings }).then(refreshStorageStats);
    }, 250);
    saveTimersRef.current.config = t;
    return () => {
      window.clearTimeout(t);
      if (saveTimersRef.current.config === t) saveTimersRef.current.config = null;
    };
  }, [hydrated, repos, apiKey, settings, refreshStorageStats]);

  useEffect(() => {
    if (!hydrated) return;
    const prev = savedRefs.current;
    if (prev.downloads === downloads && prev.installs === installs) return;
    const t = window.setTimeout(() => {
      saveTimersRef.current.history = null;
      savedRefs.current.downloads = downloads;
      savedRefs.current.installs = installs;
      void saveHistoryFile({ downloads, installs }).then(refreshStorageStats);
    }, 250);
    saveTimersRef.current.history = t;
    return () => {
      window.clearTimeout(t);
      if (saveTimersRef.current.history === t) saveTimersRef.current.history = null;
    };
  }, [hydrated, downloads, installs, refreshStorageStats]);

  useEffect(() => {
    if (!hydrated) return;
    if (savedRefs.current.releases === releases) return;
    const t = window.setTimeout(() => {
      saveTimersRef.current.releases = null;
      savedRefs.current.releases = releases;
      const fetchedAt = releases.length === 0 ? 0 : releasesFetchedAtRef.current ?? 0;
      if (releases.length === 0 && releasesFetchedAtRef.current !== null) {
        releasesFetchedAtRef.current = null;
        setReleasesFetchedAt(null);
      }
      void saveReleasesCacheFile(releases, fetchedAt).then(refreshStorageStats);
    }, 350);
    saveTimersRef.current.releases = t;
    return () => {
      window.clearTimeout(t);
      if (saveTimersRef.current.releases === t) saveTimersRef.current.releases = null;
    };
  }, [hydrated, releases, refreshStorageStats]);

  useEffect(() => {
    if (!hydrated) return;
    if (savedRefs.current.runs === runs) return;
    const t = window.setTimeout(() => {
      saveTimersRef.current.runs = null;
      savedRefs.current.runs = runs;
      const fetchedAt = runs.length === 0 ? 0 : runsFetchedAtRef.current ?? 0;
      if (runs.length === 0 && runsFetchedAtRef.current !== null) {
        runsFetchedAtRef.current = null;
        setRunsFetchedAt(null);
      }
      void saveRunsCacheFile(runs, fetchedAt).then(refreshStorageStats);
    }, 450);
    saveTimersRef.current.runs = t;
    return () => {
      window.clearTimeout(t);
      if (saveTimersRef.current.runs === t) saveTimersRef.current.runs = null;
    };
  }, [hydrated, runs, refreshStorageStats]);

  useEffect(() => {
    sheetOpenRef.current = Boolean(selectedRelease || selectedRun);
  }, [selectedRelease, selectedRun]);

  useEffect(() => {
    downloadsRef.current = downloads;
  }, [downloads]);

  useEffect(() => {
    activeDownloadRef.current = activeDownload;
  }, [activeDownload]);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    latestInstallRef.current = latestInstallByAsset;
  }, [latestInstallByAsset]);

  useEffect(() => {
    releasesRef.current = releases;
  }, [releases]);

  useEffect(() => {
    releasesFetchedAtRef.current = releasesFetchedAt;
  }, [releasesFetchedAt]);

  useEffect(() => {
    runsFetchedAtRef.current = runsFetchedAt;
  }, [runsFetchedAt]);

  const clearDownloadTimers = useCallback(() => {
    if (downloadTimerRef.current) {
      window.clearInterval(downloadTimerRef.current);
      downloadTimerRef.current = null;
    }
    if (downloadFinishRef.current) {
      window.clearTimeout(downloadFinishRef.current);
      downloadFinishRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      clearDownloadTimers();
      cancelPendingSaves();
    };
  }, [clearDownloadTimers, cancelPendingSaves]);

  useEffect(() => {
    if (repos.length === 0) {
      setRepoFilter("all");
    } else if (repos.length === 1) {
      setRepoFilter(repos[0].id);
    } else if (repoFilter !== "all" && !repos.some((r) => r.id === repoFilter)) {
      setRepoFilter("all");
    }
  }, [repos, repoFilter]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [activeTab]);

  useEffect(() => {
    let cancelled = false;
    void resolveModuleMetadata()
      .then((resolved) => {
        if (!cancelled) setModuleMeta(resolved);
      })
      .catch(() => {
        // Keep fallback metadata
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.title = `${moduleMeta.name} ${moduleMeta.version} - WebUI`;
  }, [moduleMeta.name, moduleMeta.version]);

  useEffect(() => {
    if (!lastFetchedAt) return;
    const id = window.setInterval(() => setClockTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, [lastFetchedAt]);

  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", settings.amoledBlack ? "#000000" : "#0B0D11");
  }, [settings.amoledBlack]);

  const showToast = useCallback(
    (
      text: string,
      options?: {
        tone?: ToastMessage["tone"];
        actionLabel?: string;
        onAction?: () => void;
      }
    ) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      const id = ++toastIdRef.current;
      setToast({
        id,
        text,
        tone: options?.tone ?? "default",
        actionLabel: options?.actionLabel,
        onAction: options?.onAction,
      });
      toastTimerRef.current = window.setTimeout(() => {
        setToast((curr) => (curr?.id === id ? null : curr));
      }, 3400);
    },
    []
  );
  showToastRef.current = showToast;

  const handleCopy = useCallback(
    (text: string, label: string) => {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      }
      showToast(t("toast.copied", { label }), { tone: "success" });
    },
    [showToast]
  );

  /**
   * Still a foreign link, still nothing that can open it: copy it so the tap
   * does something, and say why in the toast rather than a silent no-op.
   */
  const handleLinkFallback = useCallback(
    (url: string) => {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(url).catch(() => {});
      }
      showToast(t("toast.linkFallback"), { tone: "warning" });
    },
    [showToast, t]
  );

  const scrollToTop = useCallback(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const releaseCountsByRepo = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of releases) {
      if (!settings.showPrereleases && r.isPrerelease) continue;
      counts[r.repoId] = (counts[r.repoId] ?? 0) + 1;
    }
    return counts;
  }, [releases, settings.showPrereleases]);

  const ciCountsByRepo = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const run of runs) counts[run.repoId] = (counts[run.repoId] ?? 0) + 1;
    return counts;
  }, [runs]);

  const totalReleaseCount = useMemo(
    () => Object.values(releaseCountsByRepo).reduce((a, b) => a + b, 0),
    [releaseCountsByRepo]
  );

  /* ---------------------------------------------------------- */
  /* Real GitHub fetch (then cache is rewritten)                 */
  /* ---------------------------------------------------------- */
  const token = apiKey.saved ? apiKey.token : null;

  useEffect(() => {
    runsRef.current = runs;
  }, [runs]);

  /** Merge a real artifact list into a run and recompute its file counts. */
  const mergeRunArtifacts = useCallback((runId: string, artifacts: CIArtifact[]) => {
    const zipCount = artifacts.filter((a) => a.extKind === "zip").length;
    const apkCount = artifacts.filter((a) => a.extKind === "apk").length;
    setRuns((prev) => {
      if (!prev.some((r) => r.id === runId)) return prev;
      return prev.map((r) =>
        r.id === runId
          ? {
              ...r,
              artifacts,
              artifactsLoaded: true,
              zipCount,
              apkCount,
              fileCount: zipCount + apkCount,
            }
          : r
      );
    });
  }, []);

  /**
   * Fetch Actions artifacts in small concurrent batches. Runs of ANY status are
   * included - failed and cancelled runs can still contain uploaded files.
   */
  const loadArtifactsForRuns = useCallback(
    async (
      entries: Array<{ id: string; repoSlug: string }>,
      tokenArg: string | null,
      opts?: { force?: boolean }
    ) => {
      const counts: Record<string, number> = {};
      if (!tokenArg || entries.length === 0) return counts;
      const pending = entries.filter((e) => {
        if (artifactsBusyRef.current.has(e.id)) return false;
        // `force` re-reads runs we already have artifacts for (a building run
        // can gain files between polls).
        if (opts?.force) return true;
        const run = runsRef.current.find((r) => r.id === e.id);
        return !run || !run.artifactsLoaded;
      });
      if (pending.length === 0) return counts;

      for (const e of pending) artifactsBusyRef.current.add(e.id);
      for (let i = 0; i < pending.length; i += 6) {
        const chunk = pending.slice(i, i + 6);
        await Promise.allSettled(
          chunk.map(async (e) => {
            const [owner, name] = e.repoSlug.split("/");
            const artifacts = await fetchRunArtifacts(owner, name, e.id, tokenArg);
            mergeRunArtifacts(e.id, artifacts);
            counts[e.id] = artifacts.filter((a) => a.extKind === "zip" || a.extKind === "apk").length;
          })
        );
      }
      for (const e of pending) artifactsBusyRef.current.delete(e.id);
      return counts;
    },
    [mergeRunArtifacts]
  );

  /* -------------------- page-scoped fetchers -------------------- */

  /** Releases only - writes `cache/releases.json`, updates `releasesFetchedAt`. */
  const fetchReleasesForRepo = useCallback(
    async (
      repo: RepoConfig,
      tokenArg: string | null,
      fetchedAt: number
    ): Promise<{ count: number; trimmed: boolean; writeFailed: boolean }> => {
      const rels = await fetchRepoReleases(repo, tokenArg);
      const nextReleases = [
        ...rels,
        ...releasesRef.current.filter((r) => r.repoId !== repo.id),
      ].sort((a, b) => b.publishedOrder - a.publishedOrder);

      // Write this repository's cache file before updating the UI - only this
      // one: the other repositories did not change, and rewriting them meant a
      // full refresh wrote the whole 13 MB cache once per repository.
      const relWrite = await saveReleasesCacheFile(nextReleases, fetchedAt, [repo.id]);
      releasesRef.current = nextReleases;
      savedRefs.current.releases = nextReleases;
      releasesFetchedAtRef.current = fetchedAt;
      setReleases(nextReleases);
      setReleasesFetchedAt(fetchedAt);

      return {
        count: rels.length,
        trimmed: Boolean(relWrite.trimmed),
        writeFailed: !relWrite.ok,
      };
    },
    []
  );

  /** CI runs only - writes `cache/runs.json`, updates `runsFetchedAt`. */
  const fetchRunsForRepo = useCallback(
    async (
      repo: RepoConfig,
      tokenArg: string | null,
      fetchedAt: number
    ): Promise<{ count: number; trimmed: boolean; writeFailed: boolean }> => {
      const runList = await fetchRepoRuns(repo, tokenArg);
      const nextRuns = [
        ...runList,
        ...runsRef.current.filter((r) => r.repoId !== repo.id),
      ].sort((a, b) => b.createdOrder - a.createdOrder);

      // Only this repository's run cache changed.
      const runWrite = await saveRunsCacheFile(nextRuns, fetchedAt, [repo.id]);
      runsRef.current = nextRuns;
      savedRefs.current.runs = nextRuns;
      runsFetchedAtRef.current = fetchedAt;
      setRuns(nextRuns);
      setRunsFetchedAt(fetchedAt);

      // Warm the artifact cache for the newest runs (any status), so file
      // counts and the t("ci.hasFiles") filter are correct without tapping.
      void loadArtifactsForRuns(
        runList.slice(0, 24).map((r) => ({ id: r.id, repoSlug: r.repoSlug })),
        tokenArg
      );

      return {
        count: runList.length,
        trimmed: Boolean(runWrite.trimmed),
        writeFailed: !runWrite.ok,
      };
    },
    [loadArtifactsForRuns]
  );

  const fetchRepoData = useCallback(
    async (
      repo: RepoConfig,
      tokenArg: string | null,
      scope: { withReleases: boolean; withRuns: boolean },
      fetchedAt: number
    ): Promise<{ releases: number; runs: number; trimmed: boolean; writeFailed: boolean }> => {
      const { withReleases, withRuns } = scope;
      let relTotal = 0;
      let runTotal = 0;
      let trimmed = false;
      let writeFailed = false;

      if (withReleases) {
        const res = await fetchReleasesForRepo(repo, tokenArg, fetchedAt);
        relTotal = res.count;
        trimmed = res.trimmed;
        writeFailed = res.writeFailed;
      }

      if (withRuns) {
        const res = await fetchRunsForRepo(repo, tokenArg, fetchedAt);
        runTotal = res.count;
        trimmed = trimmed || res.trimmed;
        writeFailed = writeFailed || res.writeFailed;
      }

      refreshStorageStats();
      return { releases: relTotal, runs: runTotal, trimmed, writeFailed };
    },
    [fetchReleasesForRepo, fetchRunsForRepo, refreshStorageStats]
  );

  /* ---------------------------------------------------------- */
  /* Cheap CI polling: refresh only the runs that are building   */
  /* ---------------------------------------------------------- */
  const [refreshingRunIds, setRefreshingRunIds] = useState<string[]>([]);
  const refreshingRunIdsRef = useRef<Set<string>>(new Set());


  /**
   * Re-fetch the state of runs that are still building (one request each)
   * and merge the result into the cache, instead of paying for a full refresh
   * (releases + runs pages + artifacts across every repo).
   */
  const handleRefreshRunningRuns = useCallback(
    async (runIds?: string[]) => {
      const requested = runIds && runIds.length > 0
        ? runsRef.current.filter((r) => runIds.includes(r.id))
        : runsRef.current.filter((r) => r.status === "in_progress");

      // A ref, not state: two quick taps in the same render used to be
      // swallowed because the state copy was stale.
      const targets = requested.filter((r) => !refreshingRunIdsRef.current.has(r.id));

      if (requested.length === 0) {
        showToast(runIds?.length ? t("toast.runNotFound") : t("toast.noRunsBuilding"));
        return;
      }
      if (targets.length === 0) return; // already polling these
      if (refreshingScopesRef.current.has("ci")) {
        showToast(t("toast.ciFullRefreshRunning"), { tone: "warning" });
        return;
      }

      for (const t of targets) refreshingRunIdsRef.current.add(t.id);
      setRefreshingRunIds((prev) => Array.from(new Set([...prev, ...targets.map((r) => r.id)])));
      const token = apiKey.saved ? apiKey.token : null;

      const results = await Promise.allSettled(
        targets.map((run) => {
          const [owner, name] = run.repoSlug.split("/");
          return fetchRunById(owner, name, run.id, token).then((updated) => ({
            run,
            updated: { ...updated, repoId: run.repoId },
          }));
        })
      );

      const updates = new Map<string, { run: CIRun; updated: CIRun }>();
      let failed = 0;
      results.forEach((res) => {
        if (res.status === "fulfilled") updates.set(res.value.run.id, res.value);
        else failed += 1;
      });

      if (updates.size > 0) {
        setRuns((prev) =>
          prev.map((run) => {
            const hit = updates.get(run.id);
            if (!hit) return run;
            const { updated } = hit;
            const finished = run.status === "in_progress" && updated.status !== "in_progress";
            return {
              ...run,
              ...updated,
              // Keep the already-fetched artifact list unless the run just ended
              // (then it has to be re-read anyway).
              artifacts: finished ? [] : run.artifacts,
              artifactsLoaded: finished ? false : run.artifactsLoaded,
              zipCount: finished ? 0 : run.zipCount,
              apkCount: finished ? 0 : run.apkCount,
              fileCount: finished ? 0 : run.fileCount,
              expiresIn: finished ? "" : run.expiresIn,
            };
          })
        );

        const justFinished = Array.from(updates.values()).filter(
          (u) => u.run.status === "in_progress" && u.updated.status !== "in_progress"
        );

        // File lists grow while a run is building, so always re-read artifacts
        // for the runs we just polled (1 extra request each) - otherwise the
        // file count keeps showing the old value.
        const refreshed = Array.from(updates.values()).map((u) => ({
          id: u.updated.id,
          repoSlug: u.updated.repoSlug,
        }));
        // Awaited so the toast can report the NEW file count instead of a vague
        // t("app.stillBuilding") every time.
        const counts = token
          ? await loadArtifactsForRuns(refreshed, token, { force: true })
          : {};

        const files = Object.values(counts).reduce((n, c) => n + c, 0);
        const single = updates.size === 1 ? Array.from(updates.values())[0] : null;

        if (single) {
          const state =
            single.updated.status === "in_progress"
              ? t("app.stillBuilding")
              : single.updated.status === "success"
              ? "finished"
              : single.updated.status === "cancelled"
              ? "cancelled"
              : "failed";
          showToast(
            token
              ? `Run #${single.updated.runNumber} updated - ${files} file${
                  files === 1 ? "" : "s"
                } · ${state}`
              : `Run #${single.updated.runNumber} state updated (${state}) - add an API key to read files`,
            { tone: token ? "success" : "warning" }
          );
        } else {
          const done = updates.size - justFinished.length;
          const parts: string[] = [];
          if (done > 0) parts.push(`${done} still building`);
          if (justFinished.length > 0) parts.push(`${justFinished.length} finished`);
          showToast(
            token
              ? `Updated ${updates.size} runs - ${files} file${files === 1 ? "" : "s"} · ${parts.join(", ")}`
              : `Updated ${updates.size} run states (${parts.join(", ")}) - add an API key to read files`,
            { tone: token ? "success" : "warning" }
          );
        }
      }

      if (failed > 0) {
        showToast(t("toast.couldNotRefreshRuns", { count: failed }), { tone: "error" });
      }

      for (const t of targets) refreshingRunIdsRef.current.delete(t.id);
      setRefreshingRunIds((prev) => prev.filter((id) => !targets.some((t) => t.id === id)));
    },
    [apiKey.saved, apiKey.token, loadArtifactsForRuns, showToast]
  );

  const handleRefresh = useCallback(async () => {
    resumeCacheWrites();
    if (repos.length === 0) return;

    const onCiPage = activeTab === "ci";
    const pageScope: "releases" | "ci" = onCiPage && apiKey.saved ? "ci" : "releases";

    // Already fetching THIS page? Ignore. The other page may still be running.
    if (refreshingScopesRef.current.has(pageScope)) {
      showToast(
        pageScope === "ci" ? t("toast.ciRefreshRunning") : t("toast.releasesRefreshRunning"),
        { tone: "warning" }
      );
      return;
    }

    markScopeRefreshing(pageScope, true);
    setLoadError(null);

    const scopeRepos =
      repoFilter === "all" ? repos : repos.filter((r) => r.id === repoFilter);
    const fetchedAt = Date.now();

    // Only refresh what the current page shows - Releases and CI keep
    // independent caches and independent "updated N ago" stamps, so a refresh
    // no longer pays for the other page's requests.
    const wantRuns = pageScope === "ci";
    const wantReleases = !wantRuns;
    const scope = { withReleases: wantReleases, withRuns: wantRuns };

    try {
      let relTotal = 0;
      let runTotal = 0;
      let trimmed = false;
      let writeFailed = false;
      for (const repo of scopeRepos) {
        const res = await fetchRepoData(repo, token, scope, fetchedAt);
        relTotal += res.releases;
        runTotal += res.runs;
        if (res.trimmed) trimmed = true;
        if (res.writeFailed) writeFailed = true;
      }
      setRefreshKey((k) => k + 1);
      const summary = wantRuns
        ? t("toast.runsCount", { count: runTotal })
        : t("toast.releasesCount", { count: relTotal });
      if (writeFailed) {
        showToast(t("toast.fetchedStorageFull", { summary }), { tone: "warning" });
      } else if (trimmed) {
        showToast(t("toast.savedTrimmed", { summary }), { tone: "warning" });
      } else {
        showToast(t("toast.savedToCache", { summary }));
      }
    } catch (e) {
      const msg =
        e instanceof GitHubRequestError
          ? translateError(t, e.message)
          : t("toast.fetchFailed");
      setLoadError(msg);
      showToast(msg, { tone: "error" });
    } finally {
      markScopeRefreshing(pageScope, false);
    }
  }, [
    repos,
    repoFilter,
    token,
    apiKey.saved,
    activeTab,
    fetchRepoData,
    markScopeRefreshing,
    showToast,
  ]);

  // No auto-fetch on open: the UI renders cached data only.
  // Every network load requires an explicit refresh tap - even on first use.

  /* CI artifact fetching (per page, or bulk when t("ci.hasFiles") needs full accuracy) */
  const handleNeedArtifacts = useCallback(
    (runIds: string[]) => {
      const entries = runIds
        .map((id) => {
          const run = runsRef.current.find((r) => r.id === id);
          return run ? { id: run.id, repoSlug: run.repoSlug } : null;
        })
        .filter((e): e is { id: string; repoSlug: string } => e !== null);
      void loadArtifactsForRuns(entries, token);
    },
    [loadArtifactsForRuns, token]
  );

  /* ---------------------------------------------------------- */
  /* Real downloads via fetch() streamed into the active       */
  /* storage backend under `downloads/...`                        */
  /* ---------------------------------------------------------- */
  /**
   * Re-probe the download store so files removed outside the app (file manager,
   * shell `rm`, kernel flash wiping /data/adb) stop showing as t("app.downloaded") and
   * their install buttons get disabled.
   */
  const refreshDownloadPresence = useCallback(async (force = false) => {
    const list = downloadsRef.current;
    if (list.length === 0) {
      void getDownloadStoreStats().then(setDownloadStats);
      return;
    }

    // A single cached listing answers presence for every file - the previous
    // implementation ran one KernelSU exec per entry on each tab switch.
    const result = await getDownloadPresence(
      list.map((d) => d.relPath),
      force
    ).catch(() => null);
    if (!result) return;
    const { present, stats } = result;

    setDownloads((prev) => {
      let changed = false;
      const next = prev.map((d) => {
        const found = d.relPath ? Boolean(present[d.relPath]) : false;
        if (found === d.present) return d;
        changed = true;
        return { ...d, present: found };
      });
      return changed ? next : prev;
    });
    setDownloadStats((prev) =>
      prev.count === stats.count && prev.bytes === stats.bytes && prev.available === stats.available
        ? prev
        : stats
    );
  }, []);

  useEffect(() => {
    if (hydrated && (activeTab === "history" || storageStats.backend)) {
      void refreshDownloadPresence();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, activeTab, storageStats.backend]);

  // Files can be deleted outside the app, so re-verify whenever the WebView
  // becomes visible again (returning from a file manager / shell).
  useEffect(() => {
    if (!hydrated) return;

    const recheck = () => {
      if (document.visibilityState === "hidden") return;
      void refreshDownloadPresence(true);
      refreshStorageStats();
    };

    const onFocus = () => recheck();
    const onVisible = () => recheck();
    const onPageShow = () => recheck();

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [hydrated, refreshDownloadPresence, refreshStorageStats]);

  const startDownload = useCallback(
    (meta: Omit<ActiveDownload, "progress" | "speedLabel" | "etaLabel" | "error">) => {
      if (!isDownloadableFile(meta.fileName)) {
        showToast(t("toast.onlyZipApk"), { tone: "warning" });
        return;
      }
      if (activeDownload) {
        showToast(t("toast.downloadRunning"), { tone: "warning" });
        return;
      }
      if (!meta.downloadUrl && !devOptions.simulateDownloads) {
        showToast(t("toast.noDownloadUrl"), { tone: "error" });
        return;
      }

      // Binary downloads ALWAYS target /data/adb/<module_id>/downloads/ when any
      // KernelSU bridge exists (even if the selected cache backend is OPFS).
      // Without KernelSU, only an OPFS-backed fetch can work; IndexedDB /
      // localStorage / Memory are metadata-only and stay blocked.
      void getDownloadStore().then((dlStore) => {
        if (!dlStore) {
          showToast(
            `Binary downloads are unavailable - ${BACKEND_META[storageStats.backend].label} is metadata-only (needs KernelSU or OPFS).`,
            { tone: "warning" }
          );
          return;
        }
        beginDownload(meta, dlStore);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeDownload, showToast, storageStats.backend, devOptions.simulateDownloads]
  );

  const beginDownload = useCallback(
    (
      meta: Omit<ActiveDownload, "progress" | "speedLabel" | "etaLabel" | "error">,
      dlStore: FileStore
    ) => {
      const useKsu = dlStore.backend === "kernelsu";
      if (useKsu && !canShellDownload()) {
        showToast(t("toast.shellNeedsKsu"), {
          tone: "warning",
        });
        return;
      }

      clearDownloadTimers();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const initial: ActiveDownload = {
        ...meta,
        progress: 0,
        speedLabel: useKsu ? "shell" : "...",
        etaLabel: useKsu ? "curl/wget" : "...",
        error: undefined,
      };
      setActiveDownload(initial);
      setReadyBannerPkg((prev) => (prev?.assetId === meta.assetId ? null : prev));

      const setLive = (patch: Partial<ActiveDownload>) =>
        setActiveDownload((prev) => (prev && prev.assetId === meta.assetId ? { ...prev, ...patch } : prev));

      const finishWith = (saved: {
        bytes: number;
        relPath: string;
        sha256?: string;
        verified: boolean;
      }) => {
        const now = new Date();
        const packageKind = detectPackageKind(meta.fileName, meta.hasAnyKernelSh);
        const completed: DownloadedPackage = {
          assetId: meta.assetId,
          fileName: meta.fileName,
          sizeBytes: saved.bytes,
          sizeLabel: meta.sizeLabel,
          packageKind,
          hasAnyKernelSh: packageKind === "ak3",
          sourceKind: meta.sourceKind,
          sourceLabel: meta.sourceLabel,
          workflowName: meta.workflowName,
          branch: meta.branch,
          commitSha: meta.commitSha,
          repoId: meta.repoId,
          repoSlug: meta.repoSlug,
          parentId: meta.parentId,
          nestedZip: meta.nestedZip,
          downloadUrl: meta.downloadUrl,
          sha256: saved.verified ? saved.sha256 ?? meta.sha256 : undefined,
          relPath: saved.relPath,
          present: true,
          downloadedAt: formatDateTime(now),
          downloadedAtIso: now.toISOString(),
          downloadedOrder: now.getTime(),
        };
        invalidateDownloadIndex();
        setDownloads((prev) => [
          completed,
          ...prev.filter((d) => d.assetId !== completed.assetId),
        ]);
        setActiveDownload(null);
        abortControllerRef.current = null;
        setReadyBannerPkg(completed);
        if (!saved.verified) {
          showToast(t("toast.checksumMismatch"), { tone: "warning" });
        }
        if (sheetOpenRef.current || activeTabRef.current === "history") {
          const wasInstalled = Boolean(latestInstallRef.current[completed.assetId]);
          const label = installActionLabel(t, packageKind, wasInstalled);
          showToast(t("toast.downloadCompleteTap", { label }), { tone: "success" });
        } else {
          showToast(t("toast.downloadComplete"), { tone: "success" });
        }
      };

      const failWith = (reason: string) => {
        abortControllerRef.current = null;
        setLive({ error: reason, progress: 0, speedLabel: "failed", etaLabel: "" });
        setLoadError(reason);
        showToast(reason, { tone: "error" });
      };

      // Developer mode: fabricate the package locally (no github.com fetch).
      if (devOptions.simulateDownloads) {
        setLive({ speedLabel: "sim", etaLabel: "..." });
        void (async () => {
          try {
            const result = await simulateDownloadToStore(meta, {
              signal: controller.signal,
              store: dlStore,
              onProgress: (p) =>
                setLive({ progress: p.progress, speedLabel: p.speedLabel, etaLabel: p.etaLabel }),
            });
            finishWith(result);
          } catch (err) {
            abortControllerRef.current = null;
            if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
              setLive({ error: t("app.downloadCancelledToast"), progress: 0, speedLabel: "cancelled" });
              showToast(t("toast.downloadCancelled"));
            } else {
              failWith(
                err instanceof Error
                  ? translateError(t, err.message)
                  : t("toast.simulatedFailed")
              );
            }
          }
        })();
        return;
      }

      // The WebView itself can fetch the same URL. Used when there is no
      // KernelSU at all, and - more importantly - when the root manager ships
      // no curl/wget/busybox, where the shell path cannot work at all.
      const fetchDownload = () => {
        void (async () => {
          try {
            const result = await downloadFileToStore(meta, {
              token,
              signal: controller.signal,
              store: dlStore,
              onProgress: (p) =>
                setLive({ progress: p.progress, speedLabel: p.speedLabel, etaLabel: p.etaLabel }),
            });
            finishWith({
              bytes: result.bytes,
              relPath: result.relPath,
              sha256: result.sha256,
              verified: result.verified,
            });
          } catch (err) {
            abortControllerRef.current = null;
            if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
              setLive({ error: t("app.downloadCancelledToast"), progress: 0, speedLabel: "cancelled" });
              showToast(t("toast.downloadCancelled"));
            } else {
              failWith(translateError(t, describeDownloadError(err)));
            }
          }
        })();
      };

      if (useKsu) {
        // KernelSU: shell curl/wget into /data/adb/<module_id>/downloads/... -
        // bypasses WebView CORS entirely.
        const destRel = buildDownloadRelPath({
          repoSlug: meta.repoSlug,
          sourceKind: meta.sourceKind,
          sourceLabel: meta.sourceLabel,
          commitSha: meta.commitSha,
          fileName: meta.fileName,
        });
        const destPath = `${KSU_STORAGE_DIR}/${destRel}`;

        const partPath = `${destPath}.part`;
        const statusPath = `${destPath}.status`;
        const pidPath = `${destPath}.pid`;
        const diagPath = `${destPath}.http`;

        void (async () => {
          try {
            const { bytes } = await runShellDownload(
              {
                url: meta.downloadUrl!,
                tmpPath: partPath,
                statusPath,
                pidPath,
                diagPath,
                token,
                destPath,
              },
              {
                signal: controller.signal,
                expectedBytes: meta.sizeBytes,
                onBytes: (bytes: number, expected: number) => {
                  const progress = expected > 0 ? Math.min(99.5, (bytes / expected) * 100) : 0;
                  setLive({
                    progress,
                    speedLabel: "shell",
                    etaLabel: expected > 0 ? `${bytes}/${expected} B` : `${bytes} B`,
                  });
                },
              }
            );

            // Optional on-device checksum verification.
            let verified = !meta.sha256;
            let deviceSha: string | undefined;
            if (meta.sha256) {
              deviceSha = await shellSha256(partPath);
              verified = deviceSha ? deviceSha === meta.sha256 : !meta.sha256;
            }

            await shellMoveFile(partPath, destPath);
            // Drop the .part/.status sidecars - leaving them behind littered
            // the downloads tree with stray `....status` files.
            await runKsuExec(
              `rm -f ${shQuote(partPath)} ${shQuote(statusPath)} ${shQuote(pidPath)} ${shQuote(diagPath)} 2>/dev/null; true`
            ).catch(() => undefined);
            finishWith({
              bytes,
              relPath: destRel,
              sha256: deviceSha,
              verified,
            });
          } catch (err) {
            abortControllerRef.current = null;
            await runKsuExec(
              `rm -f ${shQuote(partPath)} ${shQuote(statusPath)} ${shQuote(pidPath)} ${shQuote(diagPath)} 2>/dev/null; true`
            ).catch(() => undefined);
            if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
              setLive({ error: t("app.downloadCancelledToast"), progress: 0, speedLabel: "cancelled" });
              showToast(t("toast.downloadCancelled"));
            } else if (isNoDownloaderError(err)) {
              // Not a download failure: there is simply no curl/wget/busybox on
              // this device. The WebView can still fetch the file itself, so do
              // that instead of telling the user their phone cannot download.
              setLive({ progress: 0, speedLabel: "webview", etaLabel: "fetch" });
              fetchDownload();
              return;
            } else {
              failWith(
                err instanceof Error
                  ? translateError(t, err.message)
                  : t("toast.shellDownloadFailed")
              );
            }
          }
        })();
        return;
      }

      // No KernelSU: fetch into the store with the WebView itself.
      fetchDownload();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearDownloadTimers, showToast, token, setLoadError, devOptions.simulateDownloads]
  );

  const handleCancelDownload = useCallback(() => {
    clearDownloadTimers();
    const controller = abortControllerRef.current;
    const current = activeDownloadRef.current;
    if (controller) {
      controller.abort();
      abortControllerRef.current = null;
    }
    if (current?.relPath) {
      void removeBinaryFile(current.relPath).catch(() => undefined);
    }
    setActiveDownload(null);
    showToast(t("toast.downloadCancelled"));
  }, [clearDownloadTimers, showToast]);

  const handleStartReleaseDownload = useCallback(
    (release: ReleaseItem, asset: ReleaseAsset) => {
      startDownload({
        assetId: asset.id,
        fileName: asset.name,
        sizeBytes: asset.sizeBytes,
        sizeLabel: asset.sizeLabel,
        hasAnyKernelSh: asset.hasAnyKernelSh,
        sourceKind: "release",
        sourceLabel: release.tag,
        commitSha: release.commitSha,
        repoId: release.repoId,
        repoSlug: release.repoSlug,
        parentId: release.id,
        nestedZip: false,
        // Private repos: browser_download_url is unauthenticated, so use the
        // API asset endpoint with the Bearer token when one is saved.
        downloadUrl: token && asset.apiDownloadUrl ? asset.apiDownloadUrl : asset.downloadUrl,
        sha256: asset.sha256,
      });
    },
    [startDownload, token]
  );

  const handleStartCIDownload = useCallback(
    (run: CIRun, artifact: CIArtifact) => {
      startDownload({
        assetId: artifact.id,
        fileName: artifact.fileName,
        sizeBytes: artifact.sizeBytes,
        sizeLabel: artifact.sizeLabel,
        hasAnyKernelSh: artifact.hasAnyKernelSh,
        sourceKind: "ci",
        sourceLabel: `CI #${run.runNumber}`,
        workflowName: run.workflowName,
        branch: run.branch,
        commitSha: run.commitSha,
        repoId: run.repoId,
        repoSlug: run.repoSlug,
        parentId: run.id,
        nestedZip: artifact.nestedZip,
        downloadUrl: artifact.downloadUrl,
      });
    },
    [startDownload]
  );

  const launchInstall = useCallback(
    (pkg: DownloadedPackage, slot?: TargetSlot) => {
      setSlotPickerPkg(null);
      setSelectedReleaseId(null);
      setSelectedRunId(null);
      setReadyBannerPkg((prev) => (prev?.assetId === pkg.assetId ? null : prev));

      const returnTab: TabId =
        logScreen && logScreen.mode === "history" ? logScreen.returnTab : activeTab;

      setLogScreen({
        mode: "live",
        job: {
          id: `inst-${Date.now()}`,
          pkg,
          slot:
            pkg.packageKind === "ak3"
              ? slotInfo.hasAb
                ? slot ?? slotInfo.activeSlot
                : undefined
              : undefined,
          returnTab,
        },
      });
    },
    [activeTab, logScreen, slotInfo]
  );

  const handleRequestInstall = useCallback(
    (pkg: DownloadedPackage) => {
      // The metadata can outlive the binary (deleted via shell / file manager).
      if (pkg.present === false) {
        showToast(t("toast.fileMissing"), {
          tone: "error",
        });
        void refreshDownloadPresence();
        return;
      }
      if (pkg.packageKind === "ak3" && slotInfo.hasAb) {
        setSlotPickerPkg(pkg);
      } else {
        // Modules/APKs have no slot; single-slot devices flash `boot` directly.
        launchInstall(pkg);
      }
    },
    [launchInstall, refreshDownloadPresence, slotInfo.hasAb, showToast]
  );

  const handleConfirmSlotInstall = useCallback(
    (pkg: DownloadedPackage, slot: TargetSlot) => {
      launchInstall(pkg, slot);
    },
    [launchInstall]
  );

  const handleInstallComplete = useCallback((record: InstallRecord) => {
    setInstalls((prev) => {
      if (prev.some((r) => r.id === record.id)) return prev;
      return [record, ...prev];
    });
  }, []);

  const handleViewLog = useCallback(
    (record: InstallRecord) => {
      setSelectedReleaseId(null);
      setSelectedRunId(null);
      setLogScreen({ mode: "history", record, returnTab: activeTab });
    },
    [activeTab]
  );

  const handleExitLogScreen = useCallback(() => {
    if (!logScreen) return;
    setActiveTab(logScreen.mode === "live" ? logScreen.job.returnTab : logScreen.returnTab);
    setLogScreen(null);
  }, [logScreen]);

  const handleToggleExpandHistoryAsset = useCallback((assetId: string) => {
    setExpandedHistoryAssets((prev) => ({ ...prev, [assetId]: !prev[assetId] }));
  }, []);

  const handleDeleteDownload = useCallback(
    (assetId: string) => {
      const removed = downloadedByAsset[assetId];
      if (!removed) return;
      const hasLogs = (installsByAsset[assetId]?.length ?? 0) > 0;
      requestConfirm({
        title: t("confirm.deleteFileTitle"),
        body: `${removed.fileName}\n\nThe file will be removed from storage${hasLogs ? ", but install logs stay in history" : ""}.`,
        actionLabel: t("history.deleteFile"),
        onConfirm: () => {
          void (async () => {
            if (removed.relPath) {
              await removeDownloadArtifacts(removed.relPath).catch(() => undefined);
            }
            setDownloads((prev) => prev.filter((d) => d.assetId !== assetId));
            setReadyBannerPkg((prev) => (prev?.assetId === assetId ? null : prev));
            // Storage stats are shown on the Settings tab; refresh them so the
            // deleted file stops being counted there too.
            refreshStorageStats();
            void refreshDownloadPresence();
            showToast(hasLogs ? t("toast.fileDeleted") : t("toast.fileDeletedPlain"), {
              tone: "success",
            });
          })();
        },
      });
    },
    [downloadedByAsset, installsByAsset, refreshStorageStats, refreshDownloadPresence, requestConfirm, showToast]
  );

  const handleDeleteAssetInstalls = useCallback(
    (assetId: string) => {
      const removedList = installsByAsset[assetId];
      const pkg = downloadedByAsset[assetId];
      if (!removedList || removedList.length === 0) return;
      requestConfirm({
        title: t("confirm.removeFromHistoryTitle"),
        body: `${pkg?.fileName ?? assetId}\n\nAll ${removedList.length} install log${removedList.length === 1 ? "" : "s"} for this file will be deleted.`,
        actionLabel: t("settings.repoRemove"),
        onConfirm: () => {
          setInstalls((prev) => prev.filter((r) => r.assetId !== assetId));
          setExpandedHistoryAssets((prev) => {
            if (!prev[assetId]) return prev;
            const next = { ...prev };
            delete next[assetId];
            return next;
          });
          // Removing the rows is the easy half: the folders under flash/logs
          // have to go with them, or they sit there forever.
          const keep = installs
            .filter((r) => r.assetId !== assetId)
            .map((r) => r.runRel)
            .filter((rel): rel is string => Boolean(rel));
          void (async () => {
            const store = await getFileStore().catch(() => null);
            if (!store) return;
            for (const record of removedList) {
              if (record.runRel) await deleteRunArtifacts(store, record.runRel).catch(() => false);
            }
            const swept = await sweepOrphanRunFolders(store, keep).catch(() => []);
            refreshStorageStats();
            showToast(
              swept.length > 0
                ? `Removed from history - ${swept.length} folder${
                    swept.length === 1 ? "" : "s"
                  } deleted`
                : t("toast.removedFromHistory"),
              { tone: "success" }
            );
          })();
        },
      });
    },
    [installsByAsset, downloadedByAsset, installs, refreshStorageStats, requestConfirm, showToast]
  );

  const handleDeleteInstall = useCallback(
    (recordId: string) => {
      const removed = installs.find((r) => r.id === recordId);
      if (!removed) return;
      requestConfirm({
        title: t("confirm.deleteLogTitle"),
        body: `${removed.fileName}\nInstalled ${removed.installedAt}${removed.slot ? ` · Slot ${removed.slot === "_a" ? "A" : "B"}` : ""}. The log${
          removed.runRel ? ", the raw AK3 stream and any debugging archive" : ""
        } will be permanently deleted from the device.`,
        actionLabel: t("confirm.deleteLogAction"),
        onConfirm: () => {
          const remaining = installs.filter((r) => r.id !== recordId);
          const remainingForAsset = remaining.filter((r) => r.assetId === removed.assetId).length;
          setInstalls(remaining);
          if (remainingForAsset === 0) {
            setExpandedHistoryAssets((prev) => {
              if (!prev[removed.assetId]) return prev;
              const next = { ...prev };
              delete next[removed.assetId];
              return next;
            });
          }

          // Records written before `runRel` existed have no folder name in
          // them, so the folder is found the other way round: whatever under
          // flash/logs/ no surviving record claims is an orphan and goes.
          void (async () => {
            const store = await getFileStore().catch(() => null);
            if (!store) {
              showToast(t("toast.installLogDeleted"), { tone: "success" });
              return;
            }
            if (removed.runRel) {
              // The common case: the record names its folder, so deleting the
              // record is deleting that one folder. `deleteRelPath` has already
              // verified it, so there is nothing left to sweep - and the old
              // code swept anyway, listing the whole module tree twice more
              // (`store.list()` is a synchronous native walk on `ksu.io()`)
              // for a folder it had just removed.
              const gone = await deleteRunArtifacts(store, removed.runRel).catch(() => false);
              refreshStorageStats();
              showToast(
                gone
                  ? t("toast.installLogDeleted")
                  : "Log removed from history - its folder could not be deleted",
                { tone: gone ? "success" : "error" }
              );
              return;
            }
            const keep = remaining
              .map((r) => r.runRel)
              .filter((rel): rel is string => Boolean(rel));
            const swept = await sweepOrphanRunFolders(store, keep).catch(() => []);
            const leftBehind = (await listRunFolders(store).catch(() => [])).filter(
              (folder) => !keep.includes(folder)
            );
            refreshStorageStats();
            if (leftBehind.length > 0) {
              showToast(
                `Log removed from history - ${leftBehind.length} folder${
                  leftBehind.length === 1 ? "" : "s"
                } could not be deleted`,
                { tone: "error" }
              );
            } else {
              showToast(
                swept.length > 0
                  ? `Deleted install log - ${swept.length} folder${
                      swept.length === 1 ? "" : "s"
                    } removed`
                  : t("toast.installLogDeleted"),
                { tone: "success" }
              );
            }
          })();
        },
      });
    },
    [installs, refreshStorageStats, requestConfirm, showToast]
  );

  /* ---------------------------------------------------------- */
  /* Repos & settings                                            */
  /* ---------------------------------------------------------- */
  const handleAddRepo = useCallback(
    async (owner: string, name: string, filters: RepoFilters): Promise<string | null> => {
      let isPrivate = false;
      try {
        const info = await fetchRepoInfo(owner, name, token);
        isPrivate = info.private;
      } catch (e) {
        return e instanceof GitHubRequestError
          ? translateError(t, e.message)
          : t("error.couldNotReach", { repo: `${owner}/${name}` });
      }

      const newRepo: RepoConfig = {
        id: `${owner}__${name}`,
        owner,
        name,
        filters,
        ...(isPrivate ? { isPrivate: true } : {}),
      };

      setRepos((prev) => {
        if (prev.some((r) => r.id === newRepo.id)) return prev;
        return [...prev, newRepo];
      });
      showToast(
        `Added ${owner}/${name}${isPrivate ? " (private)" : ""} - fetching data...`,
        { tone: "success" }
      );

      try {
        const res = await fetchRepoData(
          newRepo,
          token,
          { withReleases: true, withRuns: apiKey.saved },
          Date.now()
        );
        if (res.writeFailed) {
          showToast(t("toast.repoAddedStorageFull", { repo: `${owner}/${name}` }), {
            tone: "warning",
          });
        } else if (res.trimmed) {
          showToast(t("toast.repoSavedTrimmed", { repo: `${owner}/${name}` }), {
            tone: "warning",
          });
        }
      } catch (e) {
        const msg =
          e instanceof GitHubRequestError
            ? translateError(t, e.message)
            : t("toast.repoFetchFailed");
        showToast(msg, { tone: "error" });
      }
      return null;
    },
    [token, apiKey.saved, fetchRepoData, showToast]
  );

  const handleUpdateRepoFilters = useCallback(
    (repoId: string, filters: RepoFilters) => {
      const target = repoById[repoId];
      if (!target) return;
      setRepos((prev) => prev.map((r) => (r.id === repoId ? { ...r, filters } : r)));
      showToast(
        t("toast.filtersUpdated", { repo: `${target.owner}/${target.name}` }),
        { tone: "success" }
      );
    },
    [repoById, showToast]
  );

  const handleDeleteRepo = useCallback(
    (repoId: string) => {
      const removedRepo = repoById[repoId];
      if (!removedRepo) return;

      const removedSlug = `${removedRepo.owner}/${removedRepo.name}`;
      const removedReleases = releases.filter((r) => r.repoId === repoId);
      const removedRuns = runs.filter((r) => r.repoId === repoId);

      setRepos((prev) => prev.filter((r) => r.id !== repoId));
      setReleases((prev) => prev.filter((r) => r.repoId !== repoId));
      setRuns((prev) => prev.filter((r) => r.repoId !== repoId));

      // Its cache files are per repository now, so they have to be deleted with
      // it - nothing rewrites them out of existence any more.
      void removeRepoCacheFiles(repoId).then(() => refreshStorageStats());

      if (selectedRelease?.repoId === repoId) setSelectedReleaseId(null);
      if (selectedRun?.repoId === repoId) setSelectedRunId(null);

      if (activeDownload?.repoId === repoId) {
        clearDownloadTimers();
        setActiveDownload(null);
      }

      showToast(t("toast.removedRepo", { repo: removedSlug }), {
        actionLabel: t("toast.undo"),
        onAction: () => {
          setRepos((prev) => {
            const dup = prev.some(
              (r) =>
                r.id === removedRepo.id ||
                (r.owner.toLowerCase() === removedRepo.owner.toLowerCase() &&
                  r.name.toLowerCase() === removedRepo.name.toLowerCase())
            );
            return dup ? prev : [...prev, removedRepo];
          });
          setReleases((prev) => {
            if (prev.some((r) => r.repoId === removedRepo.id)) return prev;
            return [...prev, ...removedReleases].sort((a, b) => b.publishedOrder - a.publishedOrder);
          });
          setRuns((prev) => {
            if (prev.some((r) => r.repoId === removedRepo.id)) return prev;
            return [...prev, ...removedRuns].sort((a, b) => b.createdOrder - a.createdOrder);
          });
          // Removing a repository deletes its cache files, so undo has to put
          // them back - otherwise the rows are in memory only and disappear on
          // the next restart, which looks like the cache was never there.
          if (removedReleases.length > 0) {
            void saveReleasesCacheFile(
              removedReleases,
              releasesFetchedAtRef.current ?? Date.now(),
              [removedRepo.id]
            );
          }
          if (removedRuns.length > 0) {
            void saveRunsCacheFile(
              removedRuns,
              runsFetchedAtRef.current ?? Date.now(),
              [removedRepo.id]
            );
          }
        },
      });
    },
    [
      repoById,
      releases,
      runs,
      selectedRelease,
      selectedRun,
      activeDownload,
      clearDownloadTimers,
      showToast,
    ]
  );

  const handleSaveApiKey = useCallback(
    (rawToken: string) => {
      const token = rawToken.trim();
      const { preview, tokenType } = maskToken(token);
      setApiKey({ saved: true, token, preview, tokenType });

      if (settings.sessionOnlyKey) {
        // Memory only: make sure nothing is left on disk.
        void clearGithubToken().catch(() => undefined);
        setKeyStorage(null);
        showToast(t("toast.keySessionOnly"), {
          tone: "success",
        });
        return;
      }

      void saveGithubToken(token)
        .then((result) => {
          if (!result.persisted) {
            // Storage refused the file (some KernelSU forks cannot create
            // secrets/ or apply the owner-only mode). The key still works for
            // this session - say so instead of failing the whole save.
            setKeyStorage(null);
            console.warn("[ak3-sync] API key not persisted:", result.detail);
            showToast(t("toast.keySessionOnly"), { tone: "warning" });
            return;
          }
          setKeyStorage(result.method);
          showToast(
            result.method === "encrypted"
              ? t("toast.keyEncrypted")
              : t("toast.keyOwnerOnly"),
            { tone: "success" }
          );
        })
        .catch(() => {
          setApiKey(INITIAL_API_KEY);
          showToast(t("toast.keySaveFailed"), { tone: "error" });
        });
    },
    [settings.sessionOnlyKey, showToast]
  );

  const handleRemoveApiKey = useCallback(() => {
    void clearGithubToken().catch(() => undefined);
    setKeyStorage(null);
    setApiKey(INITIAL_API_KEY);
    setSelectedRunId(null);
    if (activeDownload?.sourceKind === "ci") {
      clearDownloadTimers();
      setActiveDownload(null);
    }
    showToast(t("toast.keyRemoved"));
  }, [activeDownload, clearDownloadTimers, showToast]);

  const handleOpenSettingsForRepos = useCallback(() => {
    setActiveTab("settings");
    setFocusRepoSeq((s) => s + 1);
  }, []);

  const handleOpenSettingsForApiKey = useCallback(() => {
    setActiveTab("settings");
    setFocusApiKeySeq((s) => s + 1);
  }, []);

  const handleReopenDownloadSource = useCallback(() => {
    if (!activeDownload) return;
    if (activeDownload.sourceKind === "release") {
      setActiveTab("releases");
      setSelectedReleaseId(activeDownload.parentId);
    } else if (apiKey.saved) {
      setActiveTab("ci");
      setSelectedRunId(activeDownload.parentId);
    } else {
      setActiveTab("history");
    }
  }, [activeDownload, apiKey.saved]);

  const performClearCache = useCallback(async () => {
    if (saveTimersRef.current.releases !== null) {
      window.clearTimeout(saveTimersRef.current.releases);
      saveTimersRef.current.releases = null;
    }
    if (saveTimersRef.current.runs !== null) {
      window.clearTimeout(saveTimersRef.current.runs);
      saveTimersRef.current.runs = null;
    }
    const emptyReleases: ReleaseItem[] = [];
    const emptyRuns: CIRun[] = [];
    savedRefs.current.releases = emptyReleases;
    savedRefs.current.runs = emptyRuns;
    releasesRef.current = emptyReleases;
    runsRef.current = emptyRuns;
    releasesFetchedAtRef.current = null;
    runsFetchedAtRef.current = null;
    artifactsBusyRef.current.clear();

    setReleases(emptyReleases);
    setRuns(emptyRuns);
    setSelectedReleaseId(null);
    setSelectedRunId(null);
    setReleasesFetchedAt(null);
    setRunsFetchedAt(null);
    setLoadError(null);

    const res = await clearCacheFiles();
    refreshStorageStats();
    if (res.failed.length > 0) {
      showToast(
        res.detail
          ? t("toast.couldNotRemoveWhy", {
              files: res.failed.join(", "),
              detail: res.detail.slice(0, 120),
            })
          : t("toast.couldNotRemove", { files: res.failed.join(", ") }),
        { tone: "error" }
      );
    } else {
      showToast(t("toast.cacheCleared"), { tone: "success" });
    }
  }, [refreshStorageStats, showToast]);

  // SettingsView already shows the t("settings.clearCacheTitle") confirmation before
  // calling this. Opening a second one here left the first modal's callback
  // pointing at a confirm that never rendered, so nothing was ever deleted.
  const handleClearCache = useCallback(() => {
    void performClearCache();
  }, [performClearCache]);

  const performClearDownloads = useCallback(async () => {
    const removed = await clearDownloadFiles().catch(() => 0);
    // Keep the history metadata, but flag every entry as missing on disk.
    setDownloads((prev) => prev.map((d) => (d.present === false ? d : { ...d, present: false })));
    setReadyBannerPkg(null);
    refreshStorageStats();
    showToast(
      removed > 0
        ? `Cleared ${removed} downloaded file${removed === 1 ? "" : "s"} - history kept`
        : t("toast.noDownloadsToClear"),
      { tone: "success" }
    );
  }, [refreshStorageStats, showToast]);

  const handleClearDownloads = useCallback(() => {
    requestConfirm({
      title: t("confirm.clearDownloadsTitle"),
      body: `Deletes ${downloadStats.count} file${
        downloadStats.count === 1 ? "" : "s"
      } (${formatBytes(downloadStats.bytes)}) from ${
        downloadStats.rootPath
      }downloads/. Repos, API key, GitHub cache and install logs are kept - history entries stay but are marked as missing.`,
      actionLabel: t("settings.storage.clearDownloads"),
      onConfirm: () => {
        void performClearDownloads();
      },
    });
  }, [downloadStats.bytes, downloadStats.count, downloadStats.rootPath, performClearDownloads, requestConfirm]);

  /**
   * Delete one stored cache file and then believe the disk, not the guess.
   *
   * The cache is one file per repository now, so deleting one of them is not
   * "empty the Releases tab" - the other repositories are still there. Re-reading
   * is the only way the tab and the filesystem cannot drift apart.
   */
  const performDeleteCacheFile = useCallback(
    async (filePath: string) => {
      const kind: "releases" | "runs" | null = filePath.startsWith(CACHE_KIND_DIR.releases)
        ? "releases"
        : filePath.startsWith(CACHE_KIND_DIR.runs)
        ? "runs"
        : null;

      // A debounced save that is already scheduled would write the file straight
      // back after the delete.
      if (kind === "releases" && saveTimersRef.current.releases !== null) {
        window.clearTimeout(saveTimersRef.current.releases);
        saveTimersRef.current.releases = null;
      }
      if (kind === "runs" && saveTimersRef.current.runs !== null) {
        window.clearTimeout(saveTimersRef.current.runs);
        saveTimersRef.current.runs = null;
      }

      suspendCacheWrites();
      const res = await removeDataFileDetailed(filePath);

      if (res.deleted) {
        const caches = await loadCachesOnly(repos.map((r) => `${r.owner}/${r.name}`)).catch(
          () => null
        );
        if (caches) {
          const nextReleases = caches.releases?.items ?? [];
          const nextRuns = caches.runs?.items ?? [];
          savedRefs.current.releases = nextReleases;
          releasesRef.current = nextReleases;
          releasesFetchedAtRef.current = caches.releases?.fetchedAt ?? null;
          savedRefs.current.runs = nextRuns;
          runsRef.current = nextRuns;
          runsFetchedAtRef.current = caches.runs?.fetchedAt ?? null;
          setReleases(nextReleases);
          setReleasesFetchedAt(caches.releases?.fetchedAt ?? null);
          setRuns(nextRuns);
          setRunsFetchedAt(caches.runs?.fetchedAt ?? null);
          setSelectedReleaseId(null);
          setSelectedRunId(null);
          artifactsBusyRef.current.clear();
        }
      }

      refreshStorageStats();
      showToast(
        res.deleted
          ? `Deleted ${filePath}`
          : `Could not delete ${filePath} - details in console`,
        { tone: res.deleted ? "success" : "error" }
      );
    },
    [refreshStorageStats, repos, showToast]
  );

  const handleCopyStorageReport = useCallback(() => {
    void (async () => {
      const store = await getFileStore().catch(() => null);
      if (!store) {
        showToast(t("toast.storageUnavailable"), { tone: "error" });
        return;
      }
      const report = await storageReport(store, apiKey.token);
      handleCopy(report, t("toast.storageReport"));
    })();
  }, [apiKey.token, handleCopy, showToast]);

  // The file inspector (`JsonFileModal`) shows the t("confirm.deleteGenericTitle") confirmation
  // itself, then calls this. Asking again here consumed the same tap: the
  // second dialog never appeared and the file was never deleted.
  const handleDeleteCacheFile = useCallback(
    (filePath: string) => {
      void performDeleteCacheFile(filePath);
    },
    [performDeleteCacheFile]
  );

  const handleSwitchBackend = useCallback(
    async (target: BackendPreference, copyData: boolean) => {
      if (isRefreshing || activeDownload) {
        showToast(t("app.busyHint"), { tone: "warning" });
        throw new Error(t("app.busy"));
      }

      cancelPendingSaves();
      const prevSaved = savedRefs.current;
      const isConfigDirty =
        prevSaved.repos !== repos ||
        prevSaved.apiKey !== apiKey ||
        prevSaved.settings !== settings;
      const isHistoryDirty =
        prevSaved.downloads !== downloads || prevSaved.installs !== installs;
      const hasConfigFile =
        isConfigDirty || storageStats.files.some((f) => f.path === DATA_FILES.config);

      const flushDirty = () => {
        const tasks: Array<Promise<unknown>> = [];
        if (isConfigDirty) {
          savedRefs.current.repos = repos;
          savedRefs.current.apiKey = apiKey;
          savedRefs.current.settings = settings;
          tasks.push(saveConfigFile({ repos, apiKey, settings }));
        }
        if (isHistoryDirty) {
          savedRefs.current.downloads = downloads;
          savedRefs.current.installs = installs;
          tasks.push(saveHistoryFile({ downloads, installs }));
        }
        if (tasks.length > 0) {
          void Promise.allSettled(tasks).then(refreshStorageStats);
        }
      };

      // The PAT lives outside the JSON files, so carry it across backends.
      const carriedToken = apiKey.saved ? await loadGithubToken().catch(() => null) : null;

      try {
        const res = await switchStorageBackend({
          target,
          copyData,
          snapshot: {
            repos,
            apiKey,
            settings,
            downloads,
            installs,
            releases,
            runs,
            releasesFetchedAt,
            runsFetchedAt,
            hasConfigFile,
          },
        });

        setStorageStats(res.stats);
        if (res.changed && carriedToken) {
          await saveGithubToken(carriedToken).catch(() => undefined);
        }
        void getDownloadStoreStats().then(setDownloadStats);

        if (!res.changed) {
          flushDirty();
          showToast(
            target === "auto"
              ? `Backend set to Auto (${res.stats.label})`
              : `Backend locked to ${res.stats.label}`,
            { tone: "success" }
          );
          return;
        }

        if (copyData) {
          savedRefs.current = {
            repos,
            apiKey,
            settings,
            downloads,
            installs,
            releases,
            runs,
          };
          if (res.writeFailed) {
            showToast(t("toast.switchedSome", { label: res.stats.label }), {
              tone: "warning",
            });
          } else if (res.trimmed) {
            showToast(t("toast.switchedTrimmed", { label: res.stats.label }), {
              tone: "warning",
            });
          } else {
            showToast(t("toast.switched", { label: res.stats.label }), { tone: "success" });
          }
        } else if (res.loaded) {
          artifactsBusyRef.current.clear();
          setSelectedReleaseId(null);
          setSelectedRunId(null);
          setSlotPickerPkg(null);
          setInspectFilePath(null);
          setReadyBannerPkg(null);
          setExpandedHistoryAssets({});
          setLoadError(null);
          applyStoreFiles(res.loaded);
          showToast(
            res.stats.files.length > 0
              ? `Switched to ${res.stats.label} · loaded ${res.stats.files.length} file${
                  res.stats.files.length === 1 ? "" : "s"
                }`
              : `Switched to ${res.stats.label} (empty)`,
            { tone: "success" }
          );
        } else {
          // Same filesystem, upgraded from shell fallback to native IO.
          showToast(`Switched to ${res.stats.label}`, { tone: "success" });
        }
      } catch (err) {
        flushDirty();
        const msg =
          err instanceof Error && err.message
            ? translateError(t, err.message)
            : t("toast.backendSwitchFailed");
        showToast(msg, { tone: "error" });
        throw err;
      }
    },
    [
      isRefreshing,
      activeDownload,
      cancelPendingSaves,
      repos,
      apiKey,
      settings,
      downloads,
      installs,
      releases,
      runs,
      releasesFetchedAt,
      runsFetchedAt,
      storageStats.files,
      applyStoreFiles,
      refreshStorageStats,
      showToast,
    ]
  );

  const handleDownloadSingleFile = useCallback(
    async (filePath: string) => {
      try {
        const file = await readFileForDownload(filePath);
        if (!file) {
          showToast(`${filePath} is empty`, { tone: "warning" });
          return;
        }
        triggerJsonDownload(file.fileName, file.content);
        showToast(
          file.tokenRedacted
            ? `Downloaded ${file.fileName} (API key excluded)`
            : `Downloaded ${file.fileName}`,
          { tone: "success" }
        );
      } catch {
        showToast(t("toast.couldNotDownload", { path: filePath }), { tone: "error" });
      }
    },
    [showToast]
  );

  const handleExportCache = useCallback(async () => {
    try {
      const raw = await buildExportJson({
        repos,
        settings,
        downloads,
        installs,
        releases,
        runs,
        fetchedAt: lastFetchedAt,
      });
      triggerJsonDownload("ak3-sync-cache.json", raw);
      showToast(t("toast.exportedJson"), { tone: "success" });
    } catch {
      showToast(t("toast.exportFailed"), { tone: "error" });
    }
  }, [repos, settings, downloads, installs, releases, runs, lastFetchedAt, showToast]);

  const performResetDemo = useCallback(async () => {
    clearDownloadTimers();
    cancelPendingSaves();
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (refreshTimerRef.current) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    for (const scope of Array.from(refreshingScopesRef.current)) {
      markScopeRefreshing(scope, false);
    }
    artifactsBusyRef.current.clear();

    const emptyReleases: ReleaseItem[] = [];
    const emptyRuns: CIRun[] = [];
    const emptyDownloads: DownloadedPackage[] = [];
    const emptyInstalls: InstallRecord[] = [];

    savedRefs.current = {
      repos: INITIAL_REPOS,
      apiKey: INITIAL_API_KEY,
      settings: INITIAL_SETTINGS,
      downloads: emptyDownloads,
      installs: emptyInstalls,
      releases: emptyReleases,
      runs: emptyRuns,
    };
    releasesRef.current = emptyReleases;
    runsRef.current = emptyRuns;
    downloadsRef.current = emptyDownloads;
    releasesFetchedAtRef.current = null;
    runsFetchedAtRef.current = null;

    setRepos(INITIAL_REPOS);
    setReleases(emptyReleases);
    setRuns(emptyRuns);
    setDownloads(emptyDownloads);
    setInstalls(emptyInstalls);
    setRepoFilter(INITIAL_REPOS[0]?.id ?? "all");
    setApiKey(INITIAL_API_KEY);
    setKeyStorage(null);
    setSettings(INITIAL_SETTINGS);
    setActiveDownload(null);
    setReadyBannerPkg(null);
    setSelectedReleaseId(null);
    setSelectedRunId(null);
    setSlotPickerPkg(null);
    setInspectFilePath(null);
    setBackendPickerOpen(false);
    setLogScreen(null);
    setExpandedHistoryAssets({});
    setReleasesFetchedAt(null);
    setRunsFetchedAt(null);
    setLoadError(null);
    setActiveTab("releases");

    await clearAllDataFiles();
    resetDownloadStore();
    refreshStorageStats();
    void refreshDownloadPresence();
    showToast(t("toast.stateReset"), { tone: "success" });
  }, [clearDownloadTimers, cancelPendingSaves, refreshStorageStats, refreshDownloadPresence, showToast]);

  // Same as handleClearCache: the confirmation lives in SettingsView.
  const handleResetDemo = useCallback(() => {
    void performResetDemo();
  }, [performResetDemo]);

  const hasSheetOpen = Boolean(selectedRelease || selectedRun);
  const viewingHistoryTab = activeTab === "history";

  /* ---------------------------------------------------------- */
  /* Back closes what is open, it does not leave the app         */
  /* ---------------------------------------------------------- */
  const closeSheet = useCallback(() => {
    setSelectedReleaseId(null);
    setSelectedRunId(null);
  }, []);
  /**
   * Each tab is a page: switching pushes a history entry that names the tab, so
   * back walks the chain you actually visited (Settings → CI → Releases) instead
   * of jumping home or leaving the WebUI. Overlay entries pushed by the back
   * layers above carry no `ak3syncTab`, so they are ignored here - closing a
   * sheet with back never changes the tab underneath it.
   */
  const pushedTabRef = useRef<TabId | null>(null);
  useEffect(() => {
    if (pushedTabRef.current === activeTab) return;
    const first = pushedTabRef.current === null;
    pushedTabRef.current = activeTab;
    // The entry the WebUI opened on becomes Releases in place; every later
    // switch adds a step you can come back to - up to `BACK_LIMIT`, after
    // which the top step is replaced rather than piled up, so leaving the app
    // is never dozens of back presses away.
    if (first) resetTabHistory(activeTab);
    else pushTabEntry(activeTab);
  }, [activeTab]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const tab = tabFromHistoryState(event.state);
      if (!tab || tab === activeTabRef.current) return;
      pushedTabRef.current = tab;
      setActiveTab(tab);
    };
    try {
      window.addEventListener("popstate", onPopState);
    } catch {
      // No window (tests): nothing to listen to.
    }
    return () => {
      try {
        window.removeEventListener("popstate", onPopState);
      } catch {
        // ignore
      }
    };
  }, []);

  useBackToClose(Boolean(selectedReleaseId || selectedRunId), closeSheet, "sheet");
  useBackToClose(Boolean(slotPickerPkg), () => setSlotPickerPkg(null), "slot-picker");
  useBackToClose(aboutOpen, () => setAboutOpen(false), "about");
  useBackToClose(patHelpOpen, () => setPatHelpOpen(false), "pat-help");
  useBackToClose(backendPickerOpen, () => setBackendPickerOpen(false), "backend-picker");
  useBackToClose(Boolean(logScreen), () => setLogScreen(null), "log-screen");
  useBackToClose(Boolean(confirmRequest), () => setConfirmRequest(null), "confirm");
  const showFloatingProgress =
    Boolean(activeDownload) && !hasSheetOpen && !logScreen && !viewingHistoryTab;
  const showFloatingReady =
    Boolean(readyBannerPkg) &&
    !activeDownload &&
    !hasSheetOpen &&
    !slotPickerPkg &&
    !aboutOpen &&
    !patHelpOpen &&
    !inspectFilePath &&
    !backendPickerOpen &&
    !logScreen &&
    !viewingHistoryTab;
  const showRepoBar =
    !logScreen && (activeTab === "releases" || (activeTab === "ci" && apiKey.saved));

  const isBrandHeader = activeTab === "releases" || activeTab === "ci";
  const headerTitle =
    activeTab === "settings"
    ? tr("nav.settings")
    : activeTab === "history"
      ? tr("nav.history")
      : moduleMeta.name;

  // Two-tone wordmark: "AK3-" in ink, t("app.sync") in accent (splits on the first
  // space or hyphen of the module name).
  const brandWordmark = useMemo(() => {
    const idx = headerTitle.search(/[ -]/);
    if (idx <= 0 || idx === headerTitle.length - 1) {
      return { head: headerTitle, tail: "" };
    }
    return { head: headerTitle.slice(0, idx), tail: headerTitle.slice(idx) };
  }, [headerTitle]);

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: typeof Tag;
    amberDot?: boolean;
    pulse?: boolean;
  }> = [
    { id: "releases", label: tr("nav.releases"), icon: Tag },
    { id: "ci", label: tr("nav.ci"), icon: Workflow, amberDot: !apiKey.saved },
    { id: "history", label: tr("nav.history"), icon: History, pulse: Boolean(activeDownload) },
    { id: "settings", label: tr("nav.settings"), icon: Settings },
  ];

  const selectedReleaseFilters = selectedRelease
    ? repoById[selectedRelease.repoId]?.filters ?? EMPTY_REPO_FILTERS
    : EMPTY_REPO_FILTERS;
  const selectedRunFilters = selectedRun
    ? repoById[selectedRun.repoId]?.filters ?? EMPTY_REPO_FILTERS
    : EMPTY_REPO_FILTERS;

  const activeTabFetchedAt = activeTab === "ci" ? runsFetchedAt : releasesFetchedAt;
  const cachedLabel = !hydrated || cacheLoading
    ? t("app.readingCache")
    : activeTabFetchedAt
    ? storageStats.persistent
      ? `GitHub data cached ${relativeFromNow(activeTabFetchedAt)}`
      : `GitHub data cached ${relativeFromNow(activeTabFetchedAt)} · session only`
    : t("app.noCachedData");

  const inspectFileSummary = useMemo(() => {
    if (!inspectFilePath) return undefined;
    if (inspectFilePath === DATA_FILES.config) {
      return `${repos.length} repo${repos.length === 1 ? "" : "s"} · key ${
        apiKey.saved ? "saved" : t("app.notSet")
      }`;
    }
    if (inspectFilePath === DATA_FILES.history) {
      return `${downloads.length} file${downloads.length === 1 ? "" : "s"} · ${
        installs.length
      } log${installs.length === 1 ? "" : "s"}`;
    }
    if (inspectFilePath.startsWith(CACHE_KIND_DIR.releases)) {
      // One repository's file: count that file, not the whole tab.
      const repoId = repoIdForCachePath(
        inspectFilePath,
        "releases",
        repos.map((r) => `${r.owner}/${r.name}`)
      );
      const scope = repoId ? releases.filter((r) => r.repoId === repoId) : releases;
      const assets = scope.reduce((acc, r) => acc + r.assets.length, 0);
      return `${scope.length} release${scope.length === 1 ? "" : "s"} · ${assets.toLocaleString()} assets`;
    }
    if (inspectFilePath.startsWith(CACHE_KIND_DIR.runs)) {
      const repoId = repoIdForCachePath(
        inspectFilePath,
        "runs",
        repos.map((r) => `${r.owner}/${r.name}`)
      );
      const scope = repoId ? runs.filter((r) => r.repoId === repoId) : runs;
      const loaded = scope.filter((r) => r.artifactsLoaded).length;
      return `${scope.length} run${scope.length === 1 ? "" : "s"} · ${loaded} checked`;
    }
    const loadedRuns = runs.filter((r) => r.artifactsLoaded).length;
    return `${runs.length} run${runs.length === 1 ? "" : "s"} · ${loadedRuns} checked`;
  }, [inspectFilePath, repos, apiKey.saved, downloads.length, installs.length, releases, runs]);

  return (
    <I18nProvider language={settings.language} onChange={setLanguage}>
    <div className="fixed inset-0 bg-[#050608] sm:flex sm:flex-col sm:items-center sm:justify-center sm:p-4">
      {/* Mobile-only WebUI Shell */}
      <div
        className={`relative w-full h-[100dvh] sm:w-[412px] sm:h-[min(860px,calc(100dvh-3.5rem))] sm:rounded-[34px] sm:border sm:border-white/[0.12] sm:shadow-[0_28px_90px_rgba(0,0,0,0.85)] bg-canvas text-ink flex flex-col overflow-hidden ${
          settings.amoledBlack ? "oled" : ""
        }`}
      >
        {logScreen ? (
          logScreen.mode === "live" ? (
            logScreen.job.pkg.packageKind === "ak3" ? (
              <FlashPage
                key={logScreen.job.id}
                job={logScreen.job}
                onComplete={handleInstallComplete}
                onExit={handleExitLogScreen}
                onCopy={handleCopy}
              />
            ) : (
              <InstallLogPage
                key={logScreen.job.id}
                mode="live"
                job={logScreen.job}
                onComplete={handleInstallComplete}
                onExit={handleExitLogScreen}
                onCopy={handleCopy}
              />
            )
          ) : (
            <InstallLogPage
              key={logScreen.record.id}
              mode="history"
              record={logScreen.record}
              canReinstall={Boolean(downloadedByAsset[logScreen.record.assetId])}
              onReinstall={() => {
                const pkg = downloadedByAsset[logScreen.record.assetId];
                if (pkg) handleRequestInstall(pkg);
              }}
              onExit={handleExitLogScreen}
              onCopy={handleCopy}
            />
          )
        ) : (
          <>
            {/* Top App Bar */}
            <header className="shrink-0 pt-safe bg-canvas border-b border-line z-20">
              <div className="h-14 px-4 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-accent-soft border border-accent/25 text-accent flex items-center justify-center shrink-0">
                    <AK3Mark className="w-[18px] h-[18px]" />
                  </div>
                  {isBrandHeader ? (
                    <div className="flex items-center gap-1.5 min-w-0">
                      {/* Wordmark: "AK3-" in ink, t("app.sync") in accent (splits on the
                          first space or hyphen of the module name). */}
                      <h1 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink truncate">
                        {brandWordmark.head}
                        {brandWordmark.tail && (
                          <span className="text-accent">{brandWordmark.tail}</span>
                        )}
                      </h1>
                      <span className="px-1.5 py-0.5 rounded-md bg-accent-soft/80 border border-accent/25 font-mono text-[10px] font-medium text-accent leading-none shrink-0">
                        {moduleMeta.version}
                      </span>
                    </div>
                  ) : (
                    <div className="min-w-0">
                      <h1 className="text-[15px] font-semibold tracking-[-0.015em] text-ink leading-tight truncate">
                        {headerTitle}
                      </h1>
                      <p className="text-[10px] font-mono text-ink-3 leading-none mt-0.5 truncate">
                        {moduleMeta.name} {moduleMeta.version}
                      </p>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="h-8 px-2.5 rounded-lg bg-surface border border-line font-mono text-[10.5px] text-ink-2 inline-flex items-center gap-1 leading-none whitespace-nowrap">
                    {slotInfo.hasAb ? slotInfo.label : t("app.singleSlot")}
                    {showDevBadge && (
                      <span
                        title={
                          detectedSlots.ksuAvailable
                            ? t("app.slotOverridden")
                            : t("app.noKernelSu")
                        }
                        className="px-1 py-[1px] rounded bg-amber-400/15 border border-amber-400/30 text-[8.5px] font-semibold tracking-wide text-amber-300 leading-none"
                      >
                        DEV
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => setAboutOpen(true)}
                    aria-label={`About ${moduleMeta.name}`}
                    title={t("settings.about.section")}
                    className="w-8 h-8 rounded-lg bg-surface border border-line text-ink-2 hover:text-ink hover:bg-surface-raised active:scale-95 transition flex items-center justify-center shrink-0"
                  >
                    <Info className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </header>

            {/* Owner/repo_name Filter Dropdown + Refresh Button */}
            {showRepoBar && (
              <RepoFilterBar
                repos={repos}
                value={repoFilter}
                countsByRepo={activeTab === "ci" ? ciCountsByRepo : releaseCountsByRepo}
                totalCount={activeTab === "ci" ? runs.length : totalReleaseCount}
                isRefreshing={refreshingScopes.includes(activeTab === "ci" ? "ci" : "releases")}
                hasCache={Boolean(activeTabFetchedAt)}
                cachedLabel={cachedLabel}
                onChange={setRepoFilter}
                onRefresh={handleRefresh}
                onManageRepos={handleOpenSettingsForRepos}
              />
            )}

            {/* Real fetch error banner */}
            {loadError && (
              <div className="shrink-0 mx-4 mt-2.5 rounded-xl bg-rose-400/10 border border-rose-400/25 px-3 py-2.5 flex items-start justify-between gap-2">
                <p className="text-[11.5px] text-rose-200 leading-snug min-w-0">{loadError}</p>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setLoadError(null);
                      handleRefresh();
                    }}
                    className="h-7 px-2.5 rounded-lg bg-rose-400/15 border border-rose-400/25 text-[11px] font-semibold text-rose-100 active:scale-95 transition"
                  >{t("common.retry")}</button>
                  <button
                    type="button"
                    aria-label={t("app.dismissError")}
                    title={t("app.dismiss")}
                    onClick={() => setLoadError(null)}
                    className="w-7 h-7 rounded-lg bg-rose-400/10 border border-rose-400/25 text-rose-200/80 hover:text-rose-100 active:scale-95 transition flex items-center justify-center"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* Main Scrollable Content */}
            <main
              ref={scrollRef}
              className={`flex-1 min-h-0 overflow-y-auto overscroll-contain no-scrollbar ${
                showFloatingProgress || showFloatingReady ? "pb-18" : ""
              }`}
            >
              {activeTab === "releases" && (
                <ReleasesView
                  cacheLoading={cacheLoading}
                  releases={releases}
                  repos={repos}
                  repoFilter={repoFilter}
                  showPrereleases={settings.showPrereleases}
                  isRefreshing={refreshingScopes.includes("releases")}
                  refreshKey={refreshKey}
                  activeDownload={activeDownload}
                  downloadedCountByParent={downloadedCountByParent}
                  onSelectRelease={(rel) => setSelectedReleaseId(rel.id)}
                  onManageRepos={handleOpenSettingsForRepos}
                  onScrollTop={scrollToTop}
                />
              )}

              {activeTab === "ci" && (
                <CIView
                  cacheLoading={cacheLoading}
                  runs={runs}
                  repos={repos}
                  repoFilter={repoFilter}
                  apiKey={apiKey}
                  isRefreshing={refreshingScopes.includes("ci")}
                  refreshKey={refreshKey}
                  activeDownload={activeDownload}
                  downloadedCountByParent={downloadedCountByParent}
                  onSelectRun={(run) => setSelectedRunId(run.id)}
                  onConfigureApiKey={handleOpenSettingsForApiKey}
                  onOpenPatHelp={() => setPatHelpOpen(true)}
                  onManageRepos={handleOpenSettingsForRepos}
                  onNeedArtifacts={handleNeedArtifacts}
                  onRefreshRun={(runId) => void handleRefreshRunningRuns([runId])}
                  refreshingRunIds={refreshingRunIds}
                  onScrollTop={scrollToTop}
                />
              )}

              {activeTab === "history" && (
                <HistoryView
                  cacheLoading={cacheLoading}
                  downloads={downloads}
                  installs={installs}
                  installsByAsset={installsByAsset}
                  expandedAssets={expandedHistoryAssets}
                  onToggleExpandAsset={handleToggleExpandHistoryAsset}
                  activeDownload={activeDownload}
                  onCancelDownload={handleCancelDownload}
                  onInstall={handleRequestInstall}
                  onDeleteDownload={handleDeleteDownload}
                  onDeleteAssetInstalls={handleDeleteAssetInstalls}
                  onViewLog={handleViewLog}
                  onDeleteInstall={handleDeleteInstall}
                  onScrollTop={scrollToTop}
                  requestConfirm={requestConfirm}
                />
              )}

              {activeTab === "settings" && (
                <SettingsView
                  repos={repos}
                  releaseCountsByRepo={releaseCountsByRepo}
                  ciCountsByRepo={ciCountsByRepo}
                  apiKey={apiKey}
                  settings={settings}
                  focusApiKeySeq={focusApiKeySeq}
                  focusRepoSeq={focusRepoSeq}
                  moduleInfo={moduleMeta}
                  cacheInfo={{
                    ...storageStats,
                    fetchedAt: lastFetchedAt,
                    releasesFetchedAt,
                    runsFetchedAt,
                  }}
                  downloadInfo={downloadStats}
                  keyStorage={keyStorage}
                  slotInfo={slotInfo}
                  detectedSlots={detectedSlots}
                  devOptions={devOptions}
                  isDevActive={showDevBadge}
                  showDevSection={devEnvironment}
                  perfLogging={perfLogging}
                  onUpdatePerfLogging={updatePerfLogging}
                  onUpdateDevOptions={updateDevOptions}
                  storageBusy={isRefreshing || Boolean(activeDownload)}
                  onAddRepo={handleAddRepo}
                  onUpdateRepoFilters={handleUpdateRepoFilters}
                  onDeleteRepo={handleDeleteRepo}
                  onSaveApiKey={handleSaveApiKey}
                  onRemoveApiKey={handleRemoveApiKey}
                  onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
                  onClearCache={handleClearCache}
                  onClearDownloads={handleClearDownloads}
                  onExportCache={handleExportCache}
                  onCopyStorageReport={handleCopyStorageReport}
                  onInspectFile={setInspectFilePath}
                  onOpenBackendPicker={() => setBackendPickerOpen(true)}
                  onOpenAbout={() => setAboutOpen(true)}
                  onOpenPatHelp={() => setPatHelpOpen(true)}
                  onResetDemo={handleResetDemo}
                  requestConfirm={requestConfirm}
                />
              )}
            </main>

            {/* Floating Active Download Progress / Error Bar */}
            {showFloatingProgress && activeDownload && (
              <div className="absolute left-3 right-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))] z-30 animate-toast-in">
                <div
                  className={`rounded-2xl border shadow-[0_12px_30px_rgba(0,0,0,0.6)] overflow-hidden ${
                    activeDownload.error
                      ? "bg-surface-raised border-rose-400/45"
                      : "bg-surface-raised border-accent/35"
                  }`}
                >
                  {activeDownload.error ? (
                    <div className="px-3 py-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11.5px] font-semibold text-rose-300">{t("app.downloadFailed")}</p>
                        <button
                          type="button"
                          aria-label={t("app.dismissDownloadError")}
                          onClick={handleCancelDownload}
                          className="w-6 h-6 rounded-full flex items-center justify-center text-ink-3 hover:text-ink"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="text-[11px] text-ink-2 leading-relaxed break-words">
                        {activeDownload.error}
                      </p>
                      <p className="text-[10.5px] font-mono text-ink-3 truncate">
                        {activeDownload.fileName}
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-2.5 px-3 py-2.5">
                        <button
                          type="button"
                          onClick={handleReopenDownloadSource}
                          className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
                        >
                          <div className="w-8 h-8 rounded-xl bg-accent-soft text-accent flex items-center justify-center shrink-0">
                            <Download className="w-4 h-4 animate-pulse" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-[12px] font-mono text-ink truncate">
                              {activeDownload.fileName}
                            </p>
                            <p className="text-[10.5px] font-mono text-ink-2 tabular-nums mt-0.5">
                              {Math.round(activeDownload.progress)}% · {activeDownload.speedLabel} ·{" "}
                              {activeDownload.etaLabel}
                            </p>
                          </div>
                        </button>
                        <button
                          type="button"
                          aria-label={t("app.cancelDownload")}
                          onClick={handleCancelDownload}
                          className="w-7 h-7 rounded-full flex items-center justify-center text-ink-3 hover:text-ink"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="h-[2.5px] bg-surface-active">
                        <div
                          className="h-full bg-accent transition-[width] duration-150"
                          style={{ width: `${activeDownload.progress}%` }}
                        />
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Floating Download Complete -> Install Banner */}
            {showFloatingReady && readyBannerPkg && (
              <div className="absolute left-3 right-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))] z-30 animate-toast-in">
                <div className="rounded-2xl bg-surface-raised border border-emerald-400/35 shadow-[0_12px_30px_rgba(0,0,0,0.6)] px-3 py-2.5 flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-xl bg-emerald-400/15 text-emerald-300 flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[11.5px] font-medium text-emerald-300 leading-tight">{t("toast.downloadComplete")}</p>
                    <p className="text-[11px] font-mono text-ink-2 truncate mt-0.5">
                      {readyBannerPkg.fileName}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRequestInstall(readyBannerPkg)}
                    className="h-8 px-2.5 rounded-lg bg-emerald-400 text-[#07110B] text-[11.5px] font-semibold inline-flex items-center gap-1 shrink-0 active:scale-95 transition whitespace-nowrap"
                  >
                    <Zap className="w-3 h-3 fill-current shrink-0" />
                    {installActionLabel(
                      t,
                      readyBannerPkg.packageKind,
                      Boolean(latestInstallByAsset[readyBannerPkg.assetId])
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={t("app.dismiss")}
                    onClick={() => setReadyBannerPkg(null)}
                    className="w-6 h-6 rounded-full flex items-center justify-center text-ink-3 hover:text-ink shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* Bottom Navigation */}
            <nav
              aria-label={t("app.primaryNav")}
              className="shrink-0 bg-canvas/95 backdrop-blur-md border-t border-line pb-safe z-20"
            >
              <div className="grid grid-cols-4 h-16 px-2">
                {navItems.map((item) => {
                  const active = activeTab === item.id;
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onPointerDown={(e) => markTap(e.timeStamp)}
                      onClick={() => setActiveTab(item.id)}
                      className="flex flex-col items-center justify-center gap-1 group focus:outline-none"
                    >
                      <span
                        className={`relative w-14 h-7 rounded-full flex items-center justify-center transition-colors ${
                          active ? "bg-accent-soft text-accent" : "text-ink-3 group-hover:text-ink-2"
                        }`}
                      >
                        <Icon
                          className={`w-[18px] h-[18px] ${active ? "stroke-[2.2]" : "stroke-[1.8]"}`}
                        />
                        {item.amberDot && (
                          <span
                            aria-label={t("app.apiKeyRequired")}
                            className="absolute top-1 right-3 w-1.5 h-1.5 rounded-full bg-amber-400"
                          />
                        )}
                        {item.pulse && (
                          <span
                            aria-label={t("app.downloadActive")}
                            className="absolute top-1 right-3 w-2 h-2 rounded-full bg-accent animate-pulse"
                          />
                        )}
                      </span>
                      <span
                        className={`text-[10.5px] font-medium leading-none transition-colors ${
                          active ? "text-ink" : "text-ink-3"
                        }`}
                      >
                        {item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </nav>

            {/* Release Detail Sheet (real GitHub assets) */}
            <ReleaseDetailSheet
              release={selectedRelease}
              filters={selectedReleaseFilters}
              onClose={() => setSelectedReleaseId(null)}
              activeDownload={activeDownload}
              downloadedByAsset={downloadedByAsset}
              latestInstallByAsset={latestInstallByAsset}
              onStartDownload={handleStartReleaseDownload}
              onCancelDownload={handleCancelDownload}
              onInstall={handleRequestInstall}
              onViewLog={handleViewLog}
              onCopy={handleCopy}
            />

            {/* CI Run Detail Sheet (real Actions artifacts) */}
            <CIRunDetailSheet
              run={selectedRun}
              refreshing={Boolean(selectedRun && refreshingRunIds.includes(selectedRun.id))}
              onRefreshRun={(runId) => void handleRefreshRunningRuns([runId])}
              filters={selectedRunFilters}
              activeDownload={activeDownload}
              downloadedByAsset={downloadedByAsset}
              latestInstallByAsset={latestInstallByAsset}
              onClose={() => setSelectedRunId(null)}
              onStartDownload={handleStartCIDownload}
              onCancelDownload={handleCancelDownload}
              onInstall={handleRequestInstall}
              onViewLog={handleViewLog}
              onCopy={handleCopy}
            />
          </>
        )}

        {/* Slot A / Slot B Popup */}
        <SlotPickerModal
          pkg={slotPickerPkg}
          activeSlot={slotInfo.activeSlot}
          onClose={() => setSlotPickerPkg(null)}
          onConfirm={handleConfirmSlotInstall}
        />

        {/* About Module & Developer Modal */}
        <AboutModal
          open={aboutOpen}
          moduleInfo={moduleMeta}
          onClose={() => setAboutOpen(false)}
          onCopy={handleCopy}
          onLinkFallback={handleLinkFallback}
        />

        {/* GitHub PAT Help Modal */}
        <PatHelpModal
          open={patHelpOpen}
          onClose={() => setPatHelpOpen(false)}
          onCopy={handleCopy}
          onLinkFallback={handleLinkFallback}
        />

        {/* Individual JSON File Inspector Modal */}
        <JsonFileModal
          filePath={inspectFilePath}
          summary={inspectFileSummary}
          onClose={() => setInspectFilePath(null)}
          onCopy={handleCopy}
          onDownload={handleDownloadSingleFile}
          onDeleteCacheFile={handleDeleteCacheFile}
          requestConfirm={requestConfirm}
        />

        {/* Storage Backend Switcher Modal */}
        <BackendPickerModal
          open={backendPickerOpen}
          activeBackend={storageStats.backend}
          activeMethod={storageStats.method}
          currentPreference={storageStats.preference}
          hasCurrentData={
            storageStats.files.length > 0 ||
            apiKey.saved ||
            downloads.length > 0 ||
            installs.length > 0 ||
            releases.length > 0 ||
            runs.length > 0
          }
          onClose={() => setBackendPickerOpen(false)}
          onSelect={handleSwitchBackend}
        />

        {/* Confirmation gate for all destructive actions */}
        <ConfirmModal
          request={confirmRequest}
          onCancel={() => setConfirmRequest(null)}
        />

        {/* Toast Notification */}
        {toast && (
          <div
            className={`absolute left-3 right-3 z-[60] pointer-events-none flex justify-center animate-toast-in ${
              showFloatingProgress || showFloatingReady
                ? "bottom-[calc(8.9rem+env(safe-area-inset-bottom,0px))]"
                : "bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))]"
            }`}
          >
            <div className="pointer-events-auto max-w-full rounded-xl bg-[#1D2330] border border-line-strong shadow-[0_10px_28px_rgba(0,0,0,0.6)] px-3.5 py-2.5 flex items-center gap-3">
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  toast.tone === "success"
                    ? "bg-emerald-400"
                    : toast.tone === "warning"
                    ? "bg-amber-400"
                    : toast.tone === "error"
                    ? "bg-rose-400"
                    : "bg-accent"
                }`}
              />
              <span className="text-[12.5px] text-ink truncate">{toast.text}</span>
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  onClick={() => {
                    toast.onAction?.();
                    setToast(null);
                  }}
                  className="text-[12.5px] font-semibold text-accent shrink-0 pl-1"
                >
                  {toast.actionLabel}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Quiet desktop-only framing caption */}
      <p className="hidden sm:block mt-2.5 text-[11px] font-mono text-white/30 tracking-tight select-none">
        {t("app.desktopCaption", { name: moduleMeta.name, version: moduleMeta.version })}
      </p>
    </div>
    </I18nProvider>
  );
}

export default App;
