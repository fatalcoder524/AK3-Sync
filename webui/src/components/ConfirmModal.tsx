import { useEffect, useRef } from "react";
import { AlertTriangle, X } from "lucide-react";
import { useTranslate } from "../i18n/context";
import { reportPainted } from "../data/perf";

export interface ConfirmRequest {
  title: string;
  body?: string;
  actionLabel?: string;
  onConfirm: () => void | Promise<void>;
}

interface ConfirmModalProps {
  request: ConfirmRequest | null;
  onCancel: () => void;
}

export function ConfirmModal({ request, onCancel }: ConfirmModalProps) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, onCancel]);

  // "The dialog took ages to appear" is answered by these two lines: the tap
  // delay is logged when the request is made (see `requestConfirm`), this one
  // is the dialog's own render.
  useEffect(() => {
    if (!request) return;
    reportPainted("confirm dialog");
  }, [request]);

  if (!request) return null;

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-[70] flex items-center justify-center p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <button
        type="button"
        aria-label={t("modal.cancelConfirmation")}
        onClick={onCancel}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[340px] rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] p-4 space-y-4 animate-modal-in">
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-2xl bg-rose-400/12 border border-rose-400/25 text-rose-300 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <h2
              id="confirm-modal-title"
              className="text-[15px] font-semibold tracking-[-0.01em] text-ink leading-tight pt-1"
            >
              {request.title}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={onCancel}
            className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 active:scale-95 transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {request.body && (
          <p className="text-[12.5px] text-ink-2 leading-relaxed px-0.5">{request.body}</p>
        )}

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="h-11 px-4 rounded-xl bg-surface-raised border border-line text-[13px] font-medium text-ink active:scale-[0.98] transition"
          >{t("common.cancel")}</button>
          <button
            type="button"
            onClick={() => {
              void request.onConfirm();
              onCancel();
            }}
            className="flex-1 h-11 rounded-xl bg-rose-400 text-[#1A0508] text-[13.5px] font-semibold active:scale-[0.98] transition"
          >
            {request.actionLabel ?? t("common.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}
