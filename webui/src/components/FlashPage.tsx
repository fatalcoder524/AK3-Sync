import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Lock,
  Power,
  RotateCcw,
  ShieldCheck,
  TriangleAlert,
  XCircle,
  Zap,
} from "lucide-react";
import type { InstallJob, InstallRecord } from "../types";
import { formatDateTime } from "../data/mockData";
import { runKsuExec } from "../data/ksuExec";
import {
  cancelFlash,
  classifyFlashLine,
  probeAk3Slot,
  resolveFlashSupport,
  switchBootSlot,
  runAk3Flash,
  runSimulatedFlash,
  type FlashLogLevel,
  type FlashOptions,
  type FlashResult,
  type FlashStage,
  type SlotIntent,
} from "../data/flashAk3";
import { PackageBadge } from "./PackageBadge";
import { useTranslate } from "../i18n/context";
import type { MessageKey, Translate } from "../i18n";

type Phase = "checking" | "blocked" | "ready" | "running" | "done";

interface LogLine {
  text: string;
  level: FlashLogLevel;
}

/** Keys, not text: the label is translated where it is rendered. */
const STAGE_LABEL_KEY: Record<FlashStage, MessageKey | null> = {
  probe: "flash.stageDevice",
  verify: null, // "Zip" is a filename-ish label, the same in every language
  tools: "flash.stageTools",
  install: null, // "AK3"
  debug: "flash.stageDebug",
  cleanup: "flash.stageCleanup",
  done: "flash.stageDone",
};

/** Labels that are the same in every language; never translated. */
const FALLBACK_STAGE_LABEL: Record<FlashStage, string> = {
  probe: "Device",
  verify: "Zip",
  tools: "Tools",
  install: "AK3",
  debug: "Debug",
  cleanup: "Cleanup",
  done: "Done",
};

function stageLabel(stage: FlashStage, t: Translate): string {
  const key = STAGE_LABEL_KEY[stage];
  return key ? t(key) : FALLBACK_STAGE_LABEL[stage];
}

const STAGE_ORDER: FlashStage[] = ["probe", "verify", "tools", "install", "cleanup"];

function toneClass(level: FlashLogLevel): string {
  switch (level) {
    case "error":
      return "text-rose-300";
    case "ok":
      return "text-emerald-300 font-medium";
    case "stage":
      return "text-accent";
    case "dim":
      return "text-ink-3";
    default:
      return "text-ink/90";
  }
}

export interface FlashPageProps {
  job: InstallJob;
  onComplete: (record: InstallRecord) => void;
  onExit: () => void;
  onCopy: (text: string, label: string) => void;
}

export function FlashPage({ job, onComplete, onExit, onCopy }: FlashPageProps) {
  const t = useTranslate();
  const pkg = job.pkg;
  const [phase, setPhase] = useState<Phase>("checking");
  const [blockedReason, setBlockedReason] = useState<string | null>(null);
  const storeRef = useRef<FlashOptions["store"]>(undefined);
  const [simulating, setSimulating] = useState(false);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [stage, setStage] = useState<FlashStage>("probe");
  const [pct, setPct] = useState(0);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<FlashResult | null>(null);
  const [debug, setDebug] = useState(false);
  const [slotIntent, setSlotIntent] = useState<SlotIntent | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmReboot, setConfirmReboot] = useState(false);
  const [rebootError, setRebootError] = useState<string | null>(null);
  const [slotSwitch, setSlotSwitch] = useState<{
    busy: boolean;
    ok: boolean;
    text: string;
  } | null>(null);
  /** KernelFlasher's post-inactive-slot CAUTION dialog; consent gate for bootctl. */
  const [cautionOpen, setCautionOpen] = useState(false);
  /** The card in the log page only exists after the user backs out of the dialog. */
  const [cautionDismissed, setCautionDismissed] = useState(false);
  const cautionShownFor = useRef<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const completedRef = useRef(false);
  const logRef = useRef<LogLine[]>([]);

  const slotSuffix = job.slot ?? "";
  /** Slot the device was on: the runner's report, else what the probe saw. */
  const activeSlotAtFlash = result?.activeSlot || slotIntent?.activeSlot || "";
  /** The flash landed on the slot the phone is *not* running - inert until switched. */
  const wroteInactiveSlot = Boolean(
    result?.ok && result.slotTarget && result.slotTarget !== activeSlotAtFlash
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      const support = await resolveFlashSupport();
      if (!alive) return;
      storeRef.current = support.store;
      if (support.ok) {
        setPhase("ready");
        if (pkg.relPath) {
          const intent = await probeAk3Slot(pkg.relPath, support.store);
          if (alive) setSlotIntent(intent);
        }
      } else {
        setBlockedReason(support.reason ?? t("flash.unavailableWhy"));
        setPhase("blocked");
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase !== "running" || startedAt === null) return;
    const t = window.setInterval(() => setElapsed(Date.now() - startedAt), 200);
    return () => window.clearInterval(t);
  }, [phase, startedAt]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [lines.length]);

  const pushLine = useCallback((text: string, level: FlashLogLevel) => {
    const next = [...logRef.current, { text, level }];
    logRef.current = next;
    setLines(next);
  }, []);

  const start = useCallback(
    async (mode: "real" | "simulated") => {
      if (phase === "running") return;
      const controller = new AbortController();
      abortRef.current = controller;
      completedRef.current = false;
      logRef.current = [];
      setLines([]);
      setResult(null);
      setPct(0);
      setStage("probe");
      setSimulating(mode === "simulated");
      setPhase("running");
      setStartedAt(Date.now());

      const zipRelPath = pkg.relPath ?? "";
      const handlers = {
        onLog: pushLine,
        onStage: setStage,
        onProgress: setPct,
      };

      let res: FlashResult;
      if (mode === "simulated") {
        res = await runSimulatedFlash({
          zipRelPath,
          fileName: pkg.fileName,
          slotSuffix,
          debug,
          signal: controller.signal,
          ...handlers,
        });
      } else {
        res = await runAk3Flash({
          zipRelPath,
          fileName: pkg.fileName,
          slotSuffix,
          debug,
          // Lets the runner tell a truncated download from a package that is
          // genuinely not AnyKernel3.
          expectedBytes: pkg.sizeBytes,
          store: storeRef.current,
          signal: controller.signal,
          ...handlers,
        });
      }

      setResult(res);
      setPhase("done");
      setPct(100);

      if (!completedRef.current) {
        completedRef.current = true;
        const now = new Date();
        const record: InstallRecord = {
          id: `inst-${Date.now()}`,
          assetId: pkg.assetId,
          fileName: pkg.fileName,
          sizeBytes: pkg.sizeBytes,
          sizeLabel: pkg.sizeLabel,
          packageKind: pkg.packageKind,
          sourceKind: pkg.sourceKind,
          sourceLabel: pkg.sourceLabel,
          workflowName: pkg.workflowName,
          branch: pkg.branch,
          commitSha: pkg.commitSha,
          repoId: pkg.repoId,
          repoSlug: pkg.repoSlug,
          parentId: pkg.parentId,
          slot: job.slot,
          status: res.ok ? "success" : "failure",
          installedAt: formatDateTime(now),
          installedAtIso: now.toISOString(),
          installedOrder: now.getTime(),
          duration: `${(res.durationMs / 1000).toFixed(1)}s`,
          log: res.logText,
        };
        onComplete(record);
      }
    },
    [debug, job.slot, onComplete, pkg, phase, pushLine, slotSuffix]
  );

  const handleCancel = useCallback(async () => {
    setConfirmCancel(false);
    abortRef.current?.abort();
    await cancelFlash();
  }, []);

  /**
   * Flashing the slot you are not running changes nothing until the bootloader
   * is pointed at it - KernelFlasher raises a CAUTION dialog at this point.
   * Switching is never automatic: the dialog asks, `bootctl` waits.
   */
  useEffect(() => {
    if (!result?.ok || !wroteInactiveSlot) return;
    const key = `${result.slotTarget}:${result.durationMs}`;
    if (cautionShownFor.current === key) return;
    cautionShownFor.current = key;
    setCautionDismissed(false);
    setCautionOpen(true);
  }, [result, simulating, wroteInactiveSlot]);

  /** `bootctl set-active-boot-slot` - the bootloader half of an A/B flash. */
  const handleSwitchSlot = useCallback(async () => {
    const target = result?.slotTarget;
    if (!target) return;
    if (result?.simulated) {
      setSlotSwitch({
        busy: false,
        ok: false,
        text: `Simulated flash - on a device this runs: bootctl set-active-boot-slot ${
          target === "_b" ? 1 : 0
        }`,
      });
      return;
    }
    setSlotSwitch({ busy: true, ok: false, text: "" });
    const res = await switchBootSlot(target);
    if (res.ok) {
      const next =
        res.activeNext === "0"
          ? "slot_a"
          : res.activeNext === "1"
          ? "slot_b"
          : `slot${target}`;
      setCautionDismissed(false);
      setSlotSwitch({
        busy: false,
        ok: true,
        text: `Bootloader now points at ${next}. Takes effect on the next reboot.`,
      });
    } else {
      setSlotSwitch({
        busy: false,
        ok: false,
        text: res.error ?? res.output ?? t("flash.bootctlFailed"),
      });
    }
  }, [result?.slotTarget]);

  const handleReboot = useCallback(async () => {
    setConfirmReboot(false);
    setRebootError(null);
    try {
      // ksu.exec runs as root: syncing first protects the freshly written image.
      const res = await runKsuExec("sync; svc power reboot || reboot", 8_000);
      if (res.errno !== 0) {
        setRebootError(res.stderr.trim() || t("flash.rebootFailed"));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRebootError(
        /KernelSU WebView/i.test(msg)
          ? t("flash.rebootNeedsShell")
          : msg || t("flash.rebootFailed")
      );
    }
  }, []);

  const plainLog = useMemo(() => lines.map((l) => l.text).join("\n"), [lines]);

  const running = phase === "running";
  const ok = result?.ok === true;
  const stageIndex = STAGE_ORDER.indexOf(stage);
  const title =
    phase === "checking"
      ? t("flash.preparing")
      : phase === "ready"
      ? t("flash.ready")
      : running
      ? `Flashing to slot${slotSuffix}...`
      : ok
      ? t("flash.complete")
      : phase === "blocked"
      ? t("flash.unavailable")
      : t("flash.failed");

  return (
    <div className="flex flex-col h-full min-h-0 bg-canvas text-ink animate-page-in">
      <header className="shrink-0 pt-safe bg-canvas border-b border-line">
        <div className="h-14 px-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onExit}
              aria-label={t("common.back")}
              className="w-9 h-9 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/[0.06] active:scale-95 transition shrink-0"
            >
              <ArrowLeft className="w-[18px] h-[18px]" />
            </button>
            <div className="min-w-0">
              <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-ink leading-tight truncate">
                {title}
              </h1>
              <p className="text-[11px] font-mono text-ink-2 leading-tight mt-0.5 truncate">
                {running
                  ? `${stageLabel(stage, t)} · ${(elapsed / 1000).toFixed(1)}s`
                  : phase === "ready"
                  ? `slot${slotSuffix || " (single slot)"} · ${pkg.sizeLabel}`
                  : result
                  ? `${(result.durationMs / 1000).toFixed(1)}s`
                  : "-"}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 pr-1">
            {simulating && (
              <span className="px-2 py-1 rounded-lg bg-amber-400/12 text-amber-300 text-[10.5px] font-medium">
                {t("flash.simulatedBadge")}
              </span>
            )}
            {running ? (
              <Loader2 className="w-4.5 h-4.5 text-accent animate-spin" />
            ) : phase === "done" ? (
              ok ? (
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
            ) : null}
          </div>
        </div>

        <div className="h-1 bg-surface-active">
          <div
            className={`h-full transition-[width] duration-300 ${
              phase === "done" ? (ok ? "bg-emerald-400" : "bg-rose-400") : "bg-accent"
            }`}
            style={{ width: `${phase === "ready" || phase === "blocked" ? 0 : pct}%` }}
          />
        </div>
      </header>

      <div className="shrink-0 px-4 py-2.5 bg-surface border-b border-line flex items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <PackageBadge kind={pkg.packageKind} />
            <p className="text-[10.5px] font-mono text-ink-3 truncate">
              {pkg.repoSlug} · {pkg.commitSha.slice(0, 7)}
            </p>
          </div>
          <p className="text-[11.5px] font-mono text-ink break-all leading-snug">{pkg.fileName}</p>
        </div>
        <button
          type="button"
          aria-label={t("common.copyLog")}
          onClick={() => onCopy(plainLog || t("flash.noOutput"), t("flash.logTitle"))}
          className="w-8 h-8 rounded-lg bg-surface-raised border border-line text-ink-2 hover:text-ink active:scale-95 transition flex items-center justify-center shrink-0"
        >
          <Copy className="w-3.5 h-3.5" />
        </button>
      </div>

      {(running || phase === "done") && (
        <div className="shrink-0 px-4 py-2 border-b border-line bg-canvas flex items-center gap-1.5 overflow-x-auto thin-scrollbar">
          {STAGE_ORDER.map((s, i) => {
            const done = phase === "done" ? true : i < stageIndex;
            const active = running && i === stageIndex;
            return (
              <span
                key={s}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] font-medium whitespace-nowrap ${
                  active
                    ? "bg-accent/15 text-accent"
                    : done
                    ? "bg-emerald-400/10 text-emerald-300/90"
                    : "bg-surface-active text-ink-3"
                }`}
              >
                {done && !active ? <Check className="w-2.5 h-2.5" /> : null}
                {stageLabel(s, t)}
              </span>
            );
          })}
        </div>
      )}

      {phase === "blocked" && (
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-5 space-y-3">
          <div className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] p-3.5 space-y-1.5">
            <p className="text-[12.5px] font-semibold text-amber-200 flex items-center gap-1.5">
              <TriangleAlert className="w-4 h-4" />{t("flash.realNotPossible")}</p>
            <p className="text-[11.5px] text-ink-2 leading-relaxed">{blockedReason}</p>
          </div>
          <button
            type="button"
            onClick={() => void start("simulated")}
            className="w-full h-11 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
          >{t("flash.runSimulated")}</button>
        </div>
      )}

      {phase === "ready" && (
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-3">
          <div className="rounded-2xl bg-surface border border-line p-3.5 space-y-2.5">
            <p className="text-[12.5px] font-semibold text-ink flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-300" />{t("flash.whatHappens")}</p>
            {[
              t("flash.verify1"),
              t("flash.verify2"),
              slotSuffix
                ? t("flash.verify3")
                : t("flash.verify4"),
            ].map((t) => (
              <p key={t} className="text-[11.5px] text-ink-2 leading-relaxed flex gap-1.5">
                <span className="text-accent">•</span>
                {t}
              </p>
            ))}
          </div>

          <div className="rounded-2xl bg-surface border border-line p-3.5 space-y-1">
            <p className="text-[12.5px] font-semibold text-ink">{t("flash.slotLabel")}</p>
            {slotIntent ? (
              <>
                {slotIntent.isSlotDevice !== "1" && slotIntent.isSlotDevice !== "auto" ? (
                  <p className="text-[11.5px] text-ink-2 leading-relaxed">{t("flash.noSlotDetection")}</p>
                ) : slotSuffix ? (
                  <>
                    <p className="text-[11.5px] text-ink-2 leading-relaxed">
                      {t("flash.youPickedSlot", { slot: slotSuffix })}
                      {slotIntent.targetSlot && slotIntent.targetSlot !== slotSuffix
                        ? t("flash.slotRewriteSuffix", { slot: slotIntent.targetSlot })
                        : t("flash.slotSameTargetSuffix")}
                    </p>
                  </>
                ) : (
                  <p className="text-[11.5px] text-ink-2 leading-relaxed">
                    {slotIntent.targetSlot
                      ? t("flash.willWriteSlot", { slot: slotIntent.targetSlot })
                      : t("flash.slotUnknown")}
                  </p>
                )}
              </>
            ) : (
              <p className="text-[11.5px] text-ink-3">{t("flash.checkingAnykernel")}</p>
            )}
          </div>

          <div className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] p-3.5 space-y-1.5">
            <p className="text-[12.5px] font-semibold text-amber-200 flex items-center gap-1.5">
              <TriangleAlert className="w-4 h-4" />{t("flash.noBackup")}</p>
            <p className="text-[11.5px] text-ink-2 leading-relaxed">
              {t("flash.noBackupBody")}
            </p>
            <p className="text-[11px] text-ink-3 leading-relaxed">
              {t("flash.noBackupTip")}
            </p>
          </div>

          <label className="flex items-center justify-between gap-3 rounded-2xl bg-surface border border-line px-3.5 py-3">
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium text-ink">{t("flash.debugArchive")}</span>
              <span className="block text-[11px] text-ink-3 leading-snug mt-0.5">
                {t("flash.debugHint")}
              </span>
            </span>
            <input
              type="checkbox"
              checked={debug}
              onChange={(e) => setDebug(e.target.checked)}
              className="w-4 h-4 accent-[var(--accent)] shrink-0"
            />
          </label>

          {pkg.hasAnyKernelSh === false && (
            <p className="text-[11.5px] text-amber-300 leading-relaxed px-1">
              {t("flash.noAnykernelWarning")}
            </p>
          )}

          <div className="rounded-2xl bg-surface border border-line px-3.5 py-3 flex items-start gap-2">
            <Lock className="w-3.5 h-3.5 text-ink-3 mt-0.5 shrink-0" />
            <p className="text-[11px] text-ink-3 leading-relaxed">
              {t("flash.cancelBestEffort")}
            </p>
          </div>
        </div>
      )}
      {(running || phase === "done") && (
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain bg-[#06080B] px-4 py-3.5 font-mono text-[11.5px] leading-[1.7] space-y-0.5 thin-scrollbar select-text"
        >
          {lines.length === 0 && (
            <p className="text-ink-3">{t("flash.waitingRunner")}</p>
          )}
          {lines.map((line, idx) =>
            line.text.trim() === "" ? (
              // AK3 uses `ui_print " "` as a separator; an empty <p> has no
              // line box, so it needs an explicit height to stay visible.
              <div key={idx} className="h-[1.7em]" aria-hidden="true" />
            ) : (
              <p key={idx} className={`break-words ${toneClass(line.level)}`}>
                {line.text}
              </p>
            )
          )}
          {running && (
            <span className="inline-block w-2 h-3.5 bg-accent/80 animate-pulse align-middle mt-1" />
          )}
        </div>
      )}

      {phase === "done" && result && !result.ok && (
        <div className="shrink-0 px-4 py-2.5 bg-rose-500/[0.07] border-t border-rose-400/20">
          <p className="text-[11.5px] text-rose-200 leading-relaxed break-words">
            {result.reason ?? t("flash.notComplete")}
          </p>

        </div>
      )}

      {phase === "done" && result?.ok && (
        <div className="shrink-0 px-4 py-2.5 bg-emerald-500/[0.06] border-t border-emerald-400/20 space-y-1">
          <p className="text-[11.5px] text-emerald-200 leading-relaxed">
            {result.slotTarget
              ? result.slotForced
                ? `${t("flash.wroteSlotForced", { slot: result.slotTarget })} `
                : `${t("flash.wroteSlot", { slot: result.slotTarget })} `
              : ""}
            {result.logRelPath
              ? t("flash.rebootLogAt", { path: result.logRelPath })
              : t("flash.rebootLogNoPath")}
          </p>

          {result.debugName && (
            <p className="text-[11px] text-ink-3 font-mono break-all">
              {t("flash.debugFile", { name: result.debugName ?? "" })}
            </p>
          )}

          {wroteInactiveSlot && cautionDismissed && !slotSwitch?.ok && (
            <div className="mt-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-3 space-y-2">
              <p className="text-[11px] text-amber-100 leading-relaxed">
                {t("flash.inactiveSlotNote", { slot: result.slotTarget ?? "" })}
              </p>

              <button
                type="button"
                disabled={slotSwitch?.busy}
                onClick={() => setCautionOpen(true)}
                className="w-full h-9 rounded-lg bg-amber-400/90 text-[12px] font-semibold text-[#1a1200] active:scale-[0.99] transition disabled:opacity-60 flex items-center justify-center gap-1.5"
              >
                {slotSwitch?.busy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                {t("flash.changeActiveSlot")}
              </button>
              {slotSwitch && !slotSwitch.ok && slotSwitch.text && (
                <p className="text-[10.5px] text-amber-200/90 leading-relaxed break-words font-mono">
                  {slotSwitch.text}
                </p>
              )}
            </div>
          )}

          {slotSwitch?.ok && (
            <p className="mt-2 text-[11px] text-emerald-200/90 leading-relaxed">
              {slotSwitch.text}
            </p>
          )}
        </div>
      )}

      {rebootError && (
        <div className="shrink-0 px-4 py-2 bg-amber-400/[0.08] border-t border-amber-400/20">
          <p className="text-[11px] text-amber-200 leading-relaxed break-words">{rebootError}</p>
        </div>
      )}

      {cautionOpen && wroteInactiveSlot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl bg-surface border border-amber-400/30 shadow-2xl p-4 space-y-3">
            <div className="flex items-center gap-2">
              <TriangleAlert className="w-4.5 h-4.5 text-amber-300 shrink-0" />
              <h2 className="text-[15px] font-bold tracking-tight text-amber-100">{t("flash.caution")}</h2>
            </div>
            <div className="space-y-1.5 text-[12px] font-semibold text-ink leading-relaxed">
              <p>{t("flash.inactiveSlot1")}</p>
              <p>{t("flash.inactiveSlot2")}</p>
              <p>{t("flash.inactiveSlot3")}</p>
              <p>{t("flash.inactiveSlot4")}</p>
            </div>
            {slotSwitch && !slotSwitch.ok && slotSwitch.text && (
              <p className="text-[10.5px] font-mono text-rose-200 leading-relaxed break-words">
                {slotSwitch.text}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={slotSwitch?.busy}
                onClick={() => {
                  setCautionOpen(false);
                  void handleSwitchSlot();
                }}
                className="flex-1 h-10 rounded-xl bg-accent text-[12.5px] font-semibold text-[#06080B] active:scale-[0.98] transition disabled:opacity-60 flex items-center justify-center gap-1.5"
              >
                {slotSwitch?.busy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                {t("flash.changeSlotUpper")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCautionOpen(false);
                  setCautionDismissed(true);
                }}
                className="h-10 px-4 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink-2 active:scale-[0.98] transition"
              >
                {t("flash.cancelUpper")}
              </button>
            </div>
            <p className="text-[10px] text-ink-3 leading-relaxed">
              {t("flash.cancelChangesNothing", { slot: result?.slotTarget ?? "" })}
            </p>
          </div>
        </div>
      )}

      <footer className="shrink-0 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] bg-surface border-t border-line">
        {running ? (
          confirmCancel ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCancel()}
                className="flex-1 h-11 rounded-xl bg-rose-500 text-white text-[13px] font-semibold active:scale-[0.98] transition"
              >{t("flash.cancelFlash")}</button>
              <button
                type="button"
                onClick={() => setConfirmCancel(false)}
                className="h-11 px-4 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
              >{t("flash.keepGoing")}</button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <div className="flex-1 h-11 rounded-xl bg-surface-raised border border-line flex items-center justify-center gap-2 text-[12.5px] text-ink-2 font-medium tabular-nums">
                <Loader2 className="w-3.5 h-3.5 text-accent animate-spin" />
                {stageLabel(stage, t)}... {pct}%
              </div>
              <button
                type="button"
                onClick={() => setConfirmCancel(true)}
                className="h-11 px-3.5 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink-2 active:scale-[0.98] transition"
              >{t("common.cancel")}</button>
            </div>
          )
        ) : phase === "checking" ? (
          <div className="h-11 rounded-xl bg-surface-raised border border-line flex items-center justify-center gap-2 text-[12.5px] text-ink-2 font-medium">
            <Loader2 className="w-3.5 h-3.5 text-accent animate-spin" />{t("flash.checkingDevice")}</div>
        ) : phase === "ready" ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void start("real")}
              className="flex-1 h-11 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
            >
              <Zap className="w-4 h-4 fill-current" />
              {t("flash.flashSlotButton", { slot: slotSuffix })}
            </button>
            <button
              type="button"
              onClick={onExit}
              className="h-11 px-4 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
            >{t("common.cancel")}</button>
          </div>
        ) : phase === "blocked" ? (
          <button
            type="button"
            onClick={onExit}
            className="w-full h-11 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
          >{t("common.back")}</button>
        ) : confirmReboot ? (
          <div className="space-y-2">
            <p className="text-[11px] text-ink-3 leading-relaxed px-1 text-center">
              {simulating
                ? t("flash.rebootSimulated")
                : ok
                ? t("flash.rebootApplies")
                : t("flash.rebootNoChange")}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleReboot()}
                className="flex-1 h-11 rounded-xl bg-rose-500 text-white text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
              >
                <Power className="w-4 h-4" />
                {t("flash.rebootNow")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmReboot(false)}
                className="h-11 px-4 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
              >
                {t("common.later")}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmReboot(true)}
              className={`flex-1 h-11 rounded-xl text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                ok
                  ? "bg-accent text-[#0B0D11]"
                  : "bg-surface-raised border border-line-strong text-ink"
              }`}
            >
              <Power className="w-4 h-4" />
              {t("common.reboot")}
            </button>
            {!ok && (
              <button
                type="button"
                onClick={() => void start(simulating ? "simulated" : "real")}
                className="h-11 px-3.5 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink active:scale-[0.98] transition inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />{t("common.retry")}</button>
            )}
            <button
              type="button"
              onClick={onExit}
              className="h-11 px-4 rounded-xl bg-surface-raised border border-line-strong text-[13px] font-medium text-ink active:scale-[0.98] transition"
            >{t("flash.stageDone")}</button>
          </div>
        )}
      </footer>
    </div>
  );
}

export { classifyFlashLine };
