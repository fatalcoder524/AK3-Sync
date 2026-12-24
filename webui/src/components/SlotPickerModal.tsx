import { useEffect, useState } from "react";
import { Check, HardDrive, X, Zap } from "lucide-react";
import type { DownloadedPackage, TargetSlot } from "../types";
import { useTranslate } from "../i18n/context";

interface SlotPickerModalProps {
  pkg: DownloadedPackage | null;
  activeSlot: TargetSlot;
  onClose: () => void;
  onConfirm: (pkg: DownloadedPackage, slot: TargetSlot) => void;
}

export function SlotPickerModal({
  pkg,
  activeSlot,
  onClose,
  onConfirm,
}: SlotPickerModalProps) {
  const t = useTranslate();
  const [selectedSlot, setSelectedSlot] = useState<TargetSlot>(activeSlot);

  useEffect(() => {
    if (pkg) setSelectedSlot(activeSlot);
  }, [pkg, activeSlot]);

  useEffect(() => {
    if (!pkg) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pkg, onClose]);

  if (!pkg) return null;

  const slotLabel = selectedSlot === "_a" ? t("common.slotA") : t("common.slotB");

  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="slot-picker-title"
    >
      <button
        type="button"
        aria-label={t("modal.closeDialog")}
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[348px] rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] p-4 space-y-4 animate-modal-in">
        {/* Header */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0">
            <h2
              id="slot-picker-title"
              className="text-[16px] font-semibold tracking-[-0.01em] text-ink"
            >{t("slot.chooseTitle")}</h2>
            <p className="text-[11.5px] font-mono text-ink-2 break-all mt-1 leading-snug">
              {pkg.fileName}
            </p>
          </div>
          <button
            type="button"
            aria-label={t("common.cancel")}
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Slot A / Slot B Options */}
        <div className="grid grid-cols-2 gap-2.5">
          {(
            [
              { id: "_a" as const, title: "Slot A", part: "slot_a" },
              { id: "_b" as const, title: "Slot B", part: "slot_b" },
            ] as const
          ).map((opt) => {
            const selected = selectedSlot === opt.id;
            const isActive = activeSlot === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                onClick={() => setSelectedSlot(opt.id)}
                className={`relative rounded-2xl p-3.5 border text-left transition active:scale-[0.98] ${
                  selected
                    ? "bg-accent-soft border-accent/70"
                    : "bg-surface-raised/65 border-line hover:border-line-strong"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <HardDrive
                    className={`w-4 h-4 ${selected ? "text-accent" : "text-ink-3"}`}
                  />
                  <span
                    className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                      selected
                        ? "border-accent bg-accent text-[#0B0D11]"
                        : "border-ink-3"
                    }`}
                  >
                    {selected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                  </span>
                </div>
                <p className="text-[15px] font-semibold text-ink mt-2.5 leading-none">
                  {opt.title}
                </p>
                <p className="text-[11px] font-mono text-ink-2 mt-1.5">{opt.part}</p>
                <span
                  className={`inline-block mt-2 px-1.5 py-0.5 rounded text-[10px] font-medium leading-none ${
                    isActive
                      ? "bg-emerald-400/15 text-emerald-300"
                      : "bg-canvas/80 text-ink-3 border border-line"
                  }`}
                >
                  {isActive ? t("common.active") : t("common.inactive")}
                </span>
              </button>
            );
          })}
        </div>

        <p className="text-[11px] font-mono text-ink-3 truncate">
          {pkg.repoSlug} · {pkg.sourceLabel} · {pkg.commitSha} · {pkg.sizeLabel}
        </p>

        {/* Actions */}
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="h-11 px-4 rounded-xl bg-surface-raised border border-line text-[13px] font-medium text-ink active:scale-[0.98] transition"
          >{t("common.cancel")}</button>
          <button
            type="button"
            onClick={() => onConfirm(pkg, selectedSlot)}
            className="flex-1 h-11 rounded-xl bg-accent text-[#0B0D11] text-[13.5px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
          >
            <Zap className="w-4 h-4 fill-current" />
            {t("slot.installSlot", { slot: slotLabel })}
          </button>
        </div>
      </div>
    </div>
  );
}
