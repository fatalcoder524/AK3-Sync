import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  FolderDown,
  HelpCircle,
  Loader2,
  XCircle,
  Zap,
} from "lucide-react";
import type { InstallJob, InstallRecord, PackageKind } from "../types";
import { buildInstallLogText, formatDateTime } from "../data/mockData";
import { installingLabel, packageKindLabel } from "../i18n/labels";
import { PackageBadge } from "./PackageBadge";
import { exportInstallArtifacts, latestRunArtifacts } from "../data/exportArtifacts";
import { resolveFlashSupport } from "../data/flashAk3";
import { resolveHistoryLog, stripSentinel } from "../data/recoverRuns";
import { getFileStore } from "../data/fileStore";
import { getDownloadStore } from "../data/storage";
import { hasKernelSuShell } from "../data/ksuExec";
import { runPackageInstall } from "../data/pkgInstall";
import type { FileStore } from "../data/fileStore";
import { useTranslate } from "../i18n/context";

type InstallLogPageProps =
  | {
      mode: "live";
      job: InstallJob;
      onComplete: (record: InstallRecord) => void;
      onExit: () => void;
      onCopy: (text: string, label: string) => void;
      /** Used to reach the stored artifacts when exporting to /sdcard. */
      store?: FileStore | null;
    }
  | {
      mode: "history";
      record: InstallRecord;
      canReinstall: boolean;
      onReinstall?: () => void;
      onExit: () => void;
      onCopy: (text: string, label: string) => void;
      store?: FileStore | null;
    };

function classifyLine(line: string): "normal" | "dim" | "accent" | "success" | "error" {
  const t = useTranslate();
  if (line.startsWith("Done!") || line === t("history.success")) return "success";
  if (line.startsWith("ERROR:") || line.includes("FAILED")) return "error";
  if (
    line.startsWith("[ak3] target:") ||
    line.startsWith("[apk] type:") ||
    line.startsWith("[mod] type:") ||
    line.includes("Unwrapping outer CI") ||
    line.includes("anykernel.sh...")
  ) {
    return "accent";
  }
  if (
    line.startsWith("[ak3]") ||
    line.startsWith("[apk]") ||
    line.startsWith("[mod]") ||
    line.startsWith("  AnyKernel3")
  ) {
    return "dim";
  }
  return "normal";
}

function getTargetSummary(kind: PackageKind, slot?: "_a" | "_b"): string {
  const t = useTranslate();
  if (kind === "ak3") {
    if (!slot) return t("install.targetSingle");
    return slot === "_a" ? t("install.targetSlotA") : t("install.targetSlotB");
  }
  if (kind === "apk") return "APK";
  return t("common.module");
}

function getShortTarget(kind: PackageKind, slot?: "_a" | "_b"): string {
  const t = useTranslate();
  if (kind === "ak3") {
    if (!slot) return t("common.single");
    return slot === "_a" ? t("common.slotA") : t("common.slotB");
  }
  return packageKindLabel(t, kind);
}

export function InstallLogPage(props: InstallLogPageProps) {
  const t = useTranslate();
  const isLive = props.mode === "live";
  const job = isLive ? props.job : null;
  const historyRecord = !isLive ? props.record : null;

  const [visibleCount, setVisibleCount] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [done, setDone] = useState(!isLive);
  const [exportState, setExportState] = useState<{ busy: boolean; ok: boolean; text: string } | null>(
    null
  );

  // APK and module installs are real: the file goes to the device and the
  // installer's own output is the log. The typed-out "simulated" log is only
  // used where there is no shell to run anything in (desktop preview).
  const canRunReal = useMemo(() => hasKernelSuShell(), []);
  const [realLines, setRealLines] = useState<string[]>([]);
  const [realStatus, setRealStatus] = useState<"success" | "failure" | null>(null);
  const [realError, setRealError] = useState<string | null>(null);
  const startedAtRef = useRef<number>(Date.now());

  const scrollRef = useRef<HTMLDivElement>(null);
  const recordedJobIdRef = useRef<string | null>(null);
  const onCompleteRef = useRef(isLive ? props.onComplete : null);
  onCompleteRef.current = isLive ? props.onComplete : null;

  const liveLines = useMemo(() => {
    if (!job) return [];
    if (canRunReal) return realLines;
    // No shell (desktop preview): say so instead of pretending.
    const stampUtc = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
    const text = buildInstallLogText({
      stampUtc,
      fileName: job.pkg.fileName,
      repoSlug: job.pkg.repoSlug,
      sourceLabel: job.pkg.sourceLabel,
      commitSha: job.pkg.commitSha,
      sizeLabel: job.pkg.sizeLabel,
      packageKind: job.pkg.packageKind,
      slot: job.slot,
      nestedZip: job.pkg.nestedZip,
    });
    return ["[simulated] no root shell - nothing was installed", ...text.split("\n")];
  }, [job, canRunReal]);

  // The device's own file first: a record written by a page that was killed
  // mid-install only remembers the lines it happened to read.
  // The sentinel is a marker for the live page, never something to display.
  const [historyLog, setHistoryLog] = useState(() => stripSentinel(historyRecord?.log ?? ""));
  useEffect(() => {
    if (!historyRecord) return;
    let cancelled = false;
    setHistoryLog(stripSentinel(historyRecord.log ?? ""));
    void (async () => {
      // Both backends: the log lives on /data/adb, and the active store may be
      // the browser's. Reading through the wrong one returns nothing, and that
      // must not be allowed to blank the page.
      const [active, device] = await Promise.all([
        getFileStore().catch(() => null),
        getDownloadStore().catch(() => null),
      ]);
      const text = await resolveHistoryLog([active, device], historyRecord).catch(() =>
        stripSentinel(historyRecord.log ?? "")
      );
      if (!cancelled) setHistoryLog(text);
    })();
    return () => {
      cancelled = true;
    };
  }, [historyRecord]);

  const historyLines = useMemo(() => (historyRecord ? historyLog.split("\n") : []), [historyRecord, historyLog]);

  useEffect(() => {
    if (!isLive || !job || canRunReal) {
      setDone(true);
      setExportState(null);
      setVisibleCount(historyLines.length);
      return;
    }

    setVisibleCount(0);
    setElapsedMs(0);
    setDone(false);
    setExportState(null);

    const start = performance.now();
    const tick = window.setInterval(() => {
      setElapsedMs(performance.now() - start);
    }, 100);

    const timers: number[] = [];
    let acc = 0;
    liveLines.forEach((_, idx) => {
      const delay = idx < 3 ? 100 : idx % 3 === 0 ? 310 : 195;
      acc += delay;
      const t = window.setTimeout(() => {
        setVisibleCount(idx + 1);
        if (idx === liveLines.length - 1) {
          window.clearInterval(tick);
          const totalSec = (performance.now() - start) / 1000;
          setElapsedMs(totalSec * 1000);
          setDone(true);

          if (recordedJobIdRef.current !== job.id) {
            recordedJobIdRef.current = job.id;
            const now = new Date();
            const record: InstallRecord = {
              id: job.id,
              assetId: job.pkg.assetId,
              fileName: job.pkg.fileName,
              sizeBytes: job.pkg.sizeBytes,
              sizeLabel: job.pkg.sizeLabel,
              packageKind: job.pkg.packageKind,
              sourceKind: job.pkg.sourceKind,
              sourceLabel: job.pkg.sourceLabel,
              workflowName: job.pkg.workflowName,
              branch: job.pkg.branch,
              commitSha: job.pkg.commitSha,
              repoId: job.pkg.repoId,
              repoSlug: job.pkg.repoSlug,
              parentId: job.pkg.parentId,
              slot: job.pkg.packageKind === "ak3" ? job.slot : undefined,
              status: "success",
              installedAt: formatDateTime(now),
              installedAtIso: now.toISOString(),
              installedOrder: now.getTime(),
              duration: `${totalSec.toFixed(1)}s`,
              log: liveLines.join("\n"),
            };
            // Which flash run folder this log belongs to, so deleting the
            // history entry can delete the files with it.
            void (async () => {
              const storeReady = props.store ?? (await resolveFlashSupport()).store ?? null;
              const run = storeReady ? await latestRunArtifacts(storeReady) : undefined;
              onCompleteRef.current?.(run ? { ...record, runRel: run.runRel } : record);
            })();
          }
        }
      }, acc);
      timers.push(t);
    });

    return () => {
      window.clearInterval(tick);
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [isLive, job, liveLines, historyLines.length]);

  useEffect(() => {
    if (!isLive || !job || !canRunReal) return;
    const controller = new AbortController();
    const started = Date.now();
    startedAtRef.current = started;
    let cancelled = false;

    void (async () => {
      const store = props.store ?? (await resolveFlashSupport()).store ?? null;
      if (!store) {
        setRealLines(["[ak3sync] ERROR: storage is not available"]);
        setRealStatus("failure");
        setRealError(t("install.storageUnavailable"));
        setDone(true);
        return;
      }
      const result = await runPackageInstall({
        relPath: job.pkg.relPath ?? "",
        packageKind: job.pkg.packageKind === "apk" ? "apk" : "module",
        fileName: job.pkg.fileName,
        store,
        signal: controller.signal,
        // Written to disk before the installer starts, so the record survives
        // the app being killed by the very install it is performing.
        record: {
          assetId: job.pkg.assetId,
          sizeBytes: job.pkg.sizeBytes,
          sizeLabel: job.pkg.sizeLabel,
          sourceKind: job.pkg.sourceKind,
          sourceLabel: job.pkg.sourceLabel,
          workflowName: job.pkg.workflowName,
          branch: job.pkg.branch,
          commitSha: job.pkg.commitSha,
          repoId: job.pkg.repoId,
          repoSlug: job.pkg.repoSlug,
          parentId: job.pkg.parentId,
          startedAtIso: new Date().toISOString(),
        },
        onLog: (line) => {
          if (cancelled) return;
          setRealLines((prev) => [...prev, line]);
        },
      });
      if (cancelled) return;
      const elapsed = Date.now() - started;
      setElapsedMs(elapsed);
      setRealStatus(result.ok ? "success" : "failure");
      setRealError(result.ok ? null : (result.reason ?? t("install.failedReason")));
      setDone(true);

      if (recordedJobIdRef.current !== job.id) {
        recordedJobIdRef.current = job.id;
        const now = new Date();
        // Prefer the file the device wrote: on a self-update the page is killed
        // before it reads the last lines, and those are the interesting ones.
        // Stores first, then the shell - the same reader the log view uses.
        const [activeStore, deviceStore] = await Promise.all([
          getFileStore().catch(() => null),
          getDownloadStore().catch(() => null),
        ]);
        const captured = await resolveHistoryLog([activeStore, deviceStore], {
          runRel: result.runRel,
          log: result.logText,
        });
        onCompleteRef.current?.({
          id: job.id,
          assetId: job.pkg.assetId,
          fileName: job.pkg.fileName,
          sizeBytes: job.pkg.sizeBytes,
          sizeLabel: job.pkg.sizeLabel,
          packageKind: job.pkg.packageKind,
          sourceKind: job.pkg.sourceKind,
          sourceLabel: job.pkg.sourceLabel,
          workflowName: job.pkg.workflowName,
          branch: job.pkg.branch,
          commitSha: job.pkg.commitSha,
          repoId: job.pkg.repoId,
          repoSlug: job.pkg.repoSlug,
          parentId: job.pkg.parentId,
          slot: job.pkg.packageKind === "ak3" ? job.slot : undefined,
          status: result.ok ? "success" : "failure",
          installedAt: formatDateTime(now),
          installedAtIso: now.toISOString(),
          installedOrder: now.getTime(),
          duration: `${(elapsed / 1000).toFixed(1)}s`,
          log:
            captured.split("\n").length >= result.logText.split("\n").length
              ? captured
              : result.logText,
          runRel: result.runRel || undefined,
        });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [canRunReal, isLive, job, props.store]);

  useEffect(() => {
    if (isLive && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [isLive, visibleCount]);

  const activeLines = isLive
    ? canRunReal
      ? realLines
      : liveLines.slice(0, visibleCount)
    : historyLines;
  const plainLog = activeLines.join("\n");

  const packageKind = job ? job.pkg.packageKind : historyRecord!.packageKind;
  const slot = job ? job.slot : historyRecord!.slot;
  const fileName = job ? job.pkg.fileName : historyRecord!.fileName;
  const repoSlug = job ? job.pkg.repoSlug : historyRecord!.repoSlug;
  const sourceLabel = job ? job.pkg.sourceLabel : historyRecord!.sourceLabel;
  const commitSha = job ? job.pkg.commitSha : historyRecord!.commitSha;
  const status = historyRecord
    ? historyRecord.status
    : realStatus ?? (done ? "success" : "success");

  const progress = isLive
    ? liveLines.length > 0
      ? Math.round((visibleCount / liveLines.length) * 100)
      : 0
    : 100;

  const targetSummary = getTargetSummary(packageKind, slot);
  const shortTarget = getShortTarget(packageKind, slot);

  const subtitle = isLive
    ? `${targetSummary} · ${(elapsedMs / 1000).toFixed(1)}s`
    : `${historyRecord!.installedAt} · ${shortTarget} · ${historyRecord!.duration}`;

  const title = isLive
    ? done
      ? status === "failure"
        ? t("history.installFailed")
        : t("install.complete")
      : installingLabel(t, packageKind)
    : t("install.logTitle");

  /**
   * Copies the log (plus AK3's debugging archive when one exists) into
   * /sdcard/Downloads/AK3-Sync. A Blob download is a no-op in the WebView, and
   * the auto-saved copy lives in root-only storage, so this is the only way to
   * get the file somewhere shareable.
   */
  const handleExport = async () => {
    const safeTag = sourceLabel.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const dateStamp = (historyRecord?.installedAtIso ?? new Date().toISOString())
      .slice(0, 10)
      .replace(/-/g, "");
    const suffix = packageKind === "ak3" && slot ? `-slot${slot}` : "";
    const fileName = `${packageKind}-install-${safeTag}${suffix}-${dateStamp}.log`;

    setExportState({ busy: true, ok: false, text: "" });
    const store = props.store ?? (await resolveFlashSupport()).store ?? null;
    if (!store) {
      setExportState({ busy: false, ok: false, text: t("install.storageUnavailable") });
      return;
    }
    // One folder per run: 20261222_112938
    const runStamp = (historyRecord?.installedAtIso ?? new Date().toISOString())
      .replace(/[-:]/g, "")
      .replace("T", "_")
      .slice(0, 15);
    const res = await exportInstallArtifacts({
      text: plainLog + "\n",
      fileName,
      // AK3 installs export the run's own folder: the log and archive that
      // already sit in flash/logs/<stamp>/, into a Downloads folder named
      // after that same run.
      ...(packageKind === "ak3"
        ? { archiveDirRel: "latest-run" as const, subdirFromRun: true }
        : { subdir: runStamp }),
      store,
    });
    setExportState({
      busy: false,
      ok: res.ok,
      text: res.ok
        ? `Saved ${res.files.join(", ")} → ${res.dir}`
        : res.error ?? t("install.exportFailed"),
    });
  };

  return (
    <div className="flex flex-col h-full min-h-0 bg-canvas text-ink animate-page-in">
      {/* Top Bar */}
      <header className="shrink-0 pt-safe bg-canvas border-b border-line">
        <div className="h-14 px-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              disabled={!done}
              onClick={props.onExit}
              aria-label={t("common.back")}
              className="w-9 h-9 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none active:scale-95 transition shrink-0"
            >
              <ArrowLeft className="w-[18px] h-[18px]" />
            </button>
            <div className="min-w-0">
              <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-ink leading-tight truncate">
                {title}
              </h1>
              <p className="text-[11px] font-mono text-ink-2 leading-tight mt-0.5 truncate">
                {subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 pr-1">
            {done ? (
              status === "unknown" ? (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-400/12 text-amber-300 text-[11px] font-medium">
                  <HelpCircle className="w-3.5 h-3.5" />{t("history.unlogged")}</span>
              ) : status === "success" ? (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-400/12 text-emerald-300 text-[11px] font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  OK
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-400/12 text-rose-300 text-[11px] font-medium">
                  <XCircle className="w-3.5 h-3.5" />
                  {t("common.failed")}
                </span>
              )
            ) : (
              <Loader2 className="w-4.5 h-4.5 text-accent animate-spin" />
            )}
          </div>
        </div>

        <div className="h-1 bg-surface-active">
          <div
            className={`h-full transition-[width] duration-200 ${
              done
                ? status === "success"
                  ? "bg-emerald-400"
                  : status === "unknown"
                    ? "bg-amber-400"
                    : "bg-rose-400"
                : "bg-accent"
            }`}
            style={{ width: `${progress}%` }}
          />
        </div>
      </header>

      {/* Package Info Strip */}
      <div className="shrink-0 px-4 py-2.5 bg-surface border-b border-line flex items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <PackageBadge kind={packageKind} />
            <p className="text-[10.5px] font-mono text-ink-3 truncate">
              {repoSlug} · {sourceLabel} · {commitSha}
            </p>
          </div>
          <p className="text-[11.5px] font-mono text-ink break-all leading-snug">{fileName}</p>
        </div>
        <button
          type="button"
          aria-label={t("common.copyLog")}
          onClick={() => props.onCopy(plainLog, t("install.logTitle"))}
          className="w-8 h-8 rounded-lg bg-surface-raised border border-line text-ink-2 hover:text-ink active:scale-95 transition flex items-center justify-center shrink-0"
        >
          <Copy className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Terminal Output */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain bg-[#06080B] px-4 py-3.5 font-mono text-[11.5px] leading-[1.7] space-y-0.5 thin-scrollbar select-text"
      >
        {activeLines.map((line, idx) => {
          if (line.trim() === "") {
            // deliberate `ui_print " "` separator - needs a height to render
            return <div key={idx} className="h-[1.7em]" aria-hidden="true" />;
          }
          const tone = classifyLine(line);
          return (
            <p
              key={idx}
              className={`break-words ${
                tone === "success"
                  ? "text-emerald-300 font-medium pt-2"
                  : tone === "error"
                  ? "text-rose-300 font-medium"
                  : tone === "accent"
                  ? "text-accent"
                  : tone === "dim"
                  ? "text-ink-3"
                  : "text-ink/90"
              }`}
            >
              {line}
            </p>
          );
        })}
        {activeLines.every((line) => line.trim() === "") && (
          <p className="text-ink-3">
            {isLive
              ? t("install.waiting")
              : t("install.emptyLog", {
                  path:
                    typeof historyRecord?.runRel === "string"
                      ? `/data/adb/ak3-sync/${historyRecord.runRel}/install.log`
                      : "/data/adb/ak3-sync/flash/logs/<run>/install.log",
                })}
          </p>
        )}
        {!done && (
          <span className="inline-block w-2 h-3.5 bg-accent/80 animate-pulse align-middle mt-1" />
        )}
      </div>

      {/* Bottom Footer */}
      {realError && (
        <div className="shrink-0 px-4 py-2 border-t bg-rose-500/[0.07] border-rose-400/20">
          <p className="text-[11px] leading-relaxed break-words text-rose-200">{realError}</p>
        </div>
      )}
      {exportState?.text && (
        <div
          className={`shrink-0 px-4 py-2 border-t ${
            exportState.ok
              ? "bg-emerald-500/[0.06] border-emerald-400/20"
              : "bg-amber-400/[0.07] border-amber-400/20"
          }`}
        >
          <p
            className={`text-[11px] leading-relaxed break-words ${
              exportState.ok ? "text-emerald-200" : "text-amber-200"
            }`}
          >
            {exportState.text}
          </p>
        </div>
      )}

      <footer className="shrink-0 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] bg-surface border-t border-line">
        {done ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={exportState?.busy}
              onClick={() => void handleExport()}
              className="flex-1 h-11 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              {exportState?.busy ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />{t("install.exporting")}</>
              ) : exportState?.ok ? (
                <>
                  <Check className="w-4 h-4 stroke-[2.5]" />{t("install.exportAgain")}</>
              ) : (
                <>
                  <FolderDown className="w-4 h-4" />{t("install.exportToDownloads")}</>
              )}
            </button>
            {!isLive && props.canReinstall && props.onReinstall && (
              <button
                type="button"
                onClick={props.onReinstall}
                className="h-11 px-3.5 rounded-xl bg-emerald-400 text-[#07110B] text-[12.5px] font-semibold active:scale-[0.98] transition inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Zap className="w-3.5 h-3.5 fill-current" />
                {t("install.reinstall")}
              </button>
            )}
            <button
              type="button"
              onClick={props.onExit}
              className="h-11 px-4 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
            >{t("flash.stageDone")}</button>
          </div>
        ) : (
          <div className="h-11 rounded-xl bg-surface-raised border border-line flex items-center justify-center gap-2 text-[12.5px] text-ink-2 font-medium tabular-nums">
            <Loader2 className="w-3.5 h-3.5 text-accent animate-spin" />
            {packageKind === "ak3"
              ? `Installing AK3 to ${shortTarget}... ${progress}%`
              : installingLabel(t, packageKind, progress)}
          </div>
        )}
      </footer>
    </div>
  );
}
