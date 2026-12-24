import { useEffect, useRef } from "react";
import { Copy, ExternalLink, KeyRound, Lightbulb, ShieldCheck, X } from "lucide-react";
import { useTranslate } from "../i18n/context";
import type { MessageKey, Translate } from "../i18n";
import { openExternalLink } from "../data/externalLinks";

const GITHUB_TOKENS_URL = "https://github.com/settings/tokens";

interface PatHelpModalProps {
  open: boolean;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
  /** Called when no browser could be opened, so the link gets copied instead. */
  onLinkFallback: (url: string) => void;
}

/**
 * The steps are whole sentences, not JSX with inline bold parts: a sentence
 * that is stitched together from fragments cannot be reordered by a language
 * that puts the verb somewhere else.
 */
function classicSteps(t: Translate): string[] {
  return [
    t("help.classic1"),
    t("help.classic2"),
    t("help.classic3"),
    t("help.classic4"),
    t("help.classic5"),
    t("help.classic6"),
    t("help.classic7"),
  ];
}

function fineGrainedSteps(t: Translate): string[] {
  return [t("help.fine1"), t("help.fine2"), t("help.fine3"), t("help.fine4"), t("help.fine5"), t("help.fine6")];
}

const TIP_KEYS: MessageKey[] = [
  "help.privateRepos",
  "help.readOnly",
  "help.neverShare",
  "help.revoke",
  "help.expired",
];

export function PatHelpModal({ open, onClose, onCopy, onLinkFallback }: PatHelpModalProps) {
  const t = useTranslate();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pat-help-title"
    >
      <button
        type="button"
        aria-label={t("modal.closeHelp")}
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[360px] max-h-[88%] flex flex-col rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] overflow-hidden animate-modal-in">
        {/* Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-line flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-amber-400/12 border border-amber-400/25 text-amber-300 flex items-center justify-center shrink-0">
              <KeyRound className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="pat-help-title"
                className="text-[16px] font-semibold tracking-[-0.015em] text-ink leading-tight"
              >{t("help.title")}</h2>
              <p className="text-[11.5px] text-ink-2 mt-0.5 leading-tight">{t("help.subtitle")}</p>
            </div>
          </div>

          <button
            type="button"
            aria-label={t("common.close")}
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center text-ink-2 hover:text-ink hover:bg-white/8 active:scale-95 transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain thin-scrollbar px-4 py-3.5 space-y-4">
          {/* Why */}
          <p className="text-[12.5px] text-ink-2 leading-relaxed">
            {t("help.why")}
          </p>

          {/* Classic (recommended) */}
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 px-0.5">
              <KeyRound className="w-3.5 h-3.5 text-accent" />
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-2">{t("help.classicTitle")}</h3>
              <span className="px-1.5 py-0.5 rounded bg-accent-soft border border-accent/25 text-[10px] font-medium text-accent leading-none">{t("help.recommended")}</span>
            </div>
            <ol className="rounded-2xl bg-canvas border border-line divide-y divide-line overflow-hidden">
              {classicSteps(t).map((step, i) => (
                <li key={i} className="px-3 py-2 flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-accent-soft border border-accent/30 text-accent font-mono text-[10.5px] font-semibold flex items-center justify-center shrink-0 mt-px">
                    {i + 1}
                  </span>
                  <p className="text-[12px] text-ink-2 leading-relaxed min-w-0">{step}</p>
                </li>
              ))}
            </ol>
          </section>

          {/* Fine-grained */}
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 px-0.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-300" />
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-2">{t("help.fineTitle")}</h3>
            </div>
            <ol className="rounded-2xl bg-canvas border border-line divide-y divide-line overflow-hidden">
              {fineGrainedSteps(t).map((step, i) => (
                <li key={i} className="px-3 py-2 flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-emerald-400/12 border border-emerald-400/30 text-emerald-300 font-mono text-[10.5px] font-semibold flex items-center justify-center shrink-0 mt-px">
                    {i + 1}
                  </span>
                  <p className="text-[12px] text-ink-2 leading-relaxed min-w-0">{step}</p>
                </li>
              ))}
            </ol>
          </section>

          {/* Tips */}
          <section className="space-y-2">
            <div className="flex items-center gap-1.5 px-0.5">
              <Lightbulb className="w-3.5 h-3.5 text-amber-300" />
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-2">{t("help.tipsTitle")}</h3>
            </div>
            <ul className="rounded-2xl bg-canvas border border-line px-3 py-2.5 space-y-1.5">
              {TIP_KEYS.map((key, i) => (
                <li key={i} className="text-[12px] text-ink-2 leading-relaxed flex gap-2">
                  <span className="text-ink-3 select-none">•</span>
                  <span>{t(key)}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line bg-surface flex items-center gap-2">
          <button
            type="button"
            onClick={() => onCopy(GITHUB_TOKENS_URL, t("help.tokensLink"))}
            className="h-10 px-3.5 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink hover:bg-surface-active active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5 shrink-0"
          >
            <Copy className="w-3.5 h-3.5 text-ink-2" />{t("help.copyLink")}</button>
          <a
            href={GITHUB_TOKENS_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              void openExternalLink(GITHUB_TOKENS_URL).then((target) => {
                if (target === "none") onLinkFallback(GITHUB_TOKENS_URL);
              });
            }}
            className="flex-1 h-10 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
          >{t("help.openGithub")}<ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
