import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useTranslate } from "../i18n/context";

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  headerRight?: React.ReactNode;
  footer?: React.ReactNode;
  fullHeight?: boolean;
  noBodyScroll?: boolean;
  dismissible?: boolean;
  hideHandle?: boolean;
  children: React.ReactNode;
  zIndexClass?: string;
}

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  headerRight,
  footer,
  fullHeight = false,
  noBodyScroll = false,
  dismissible = true,
  hideHandle = false,
  children,
  zIndexClass = "z-40",
}: BottomSheetProps) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, dismissible, onClose]);

  if (!open) return null;

  return (
    <div
      ref={rootRef}
      className={`absolute inset-0 ${zIndexClass} flex flex-col justify-end`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <button
        type="button"
        aria-label={t("common.closeSheet")}
        disabled={!dismissible}
        onClick={() => dismissible && onClose()}
        className="absolute inset-0 bg-black/70 backdrop-blur-[2px] animate-fade-in cursor-default"
      />

      <div
        className={`relative w-full bg-surface border-t border-line-strong flex flex-col animate-sheet-up shadow-[0_-16px_48px_rgba(0,0,0,0.6)] ${
          fullHeight
            ? "h-[94%] rounded-t-[24px]"
            : "max-h-[88%] rounded-t-[24px]"
        }`}
      >
        {!hideHandle && (
          <div className="flex justify-center pt-2.5 pb-1 shrink-0">
            <span className="w-9 h-1 rounded-full bg-white/18" />
          </div>
        )}

        {(title || headerRight || dismissible) && (
          <div className="flex items-start justify-between gap-3 px-4 pt-2 pb-3 border-b border-line shrink-0">
            <div className="min-w-0">
              {title && (
                <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-ink truncate">
                  {title}
                </h2>
              )}
              {subtitle && (
                <p className="text-[12px] text-ink-2 mt-0.5 truncate font-mono">
                  {subtitle}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {headerRight}
              {dismissible && (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("common.close")}
                  className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 active:scale-95 transition"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}

        <div
          className={
            noBodyScroll
              ? "flex-1 min-h-0 flex flex-col overflow-hidden"
              : "flex-1 min-h-0 overflow-y-auto overscroll-contain thin-scrollbar"
          }
        >
          {children}
        </div>

        {footer && (
          <div className="shrink-0 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] border-t border-line bg-surface">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
