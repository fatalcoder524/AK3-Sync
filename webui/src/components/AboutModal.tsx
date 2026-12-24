import { useEffect, useRef } from "react";
import { Bug, Copy, ExternalLink, FolderGit2, X } from "lucide-react";
import {
  APP_INFO,
  DEFAULT_MODULE_METADATA,
  buildDebugInfoText,
  buildIssueUrl,
  formatVersionDisplay,
  type ModuleMetadata,
} from "../data/appInfo";
import { openExternalLink } from "../data/externalLinks";
import { AK3Mark, GitHubMark } from "./Icons";
import { useTranslate } from "../i18n/context";

interface AboutModalProps {
  open: boolean;
  moduleInfo?: ModuleMetadata;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
  /** Called when no browser could be opened, so the link gets copied instead. */
  onLinkFallback: (url: string) => void;
}

export function AboutModal({
  open,
  moduleInfo = DEFAULT_MODULE_METADATA,
  onClose,
  onCopy,
  onLinkFallback,
}: AboutModalProps) {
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

  const issueUrl = buildIssueUrl(moduleInfo);

  /**
   * Links leave the WebUI: the anchor's own navigation is cancelled so the app
   * is not replaced by github.com, and the URL is handed to the browser.
   */
  const openLink = (event: { preventDefault: () => void }, url: string) => {
    event.preventDefault();
    void openExternalLink(url).then((target) => {
      if (target === "none") onLinkFallback(url);
    });
  };

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="about-modal-title"
    >
      <button
        type="button"
        aria-label={t("modal.closeAbout")}
        onClick={onClose}
        className="absolute inset-0 bg-black/75 backdrop-blur-[3px] animate-fade-in cursor-default"
      />

      <div className="relative w-full max-w-[360px] max-h-[88%] flex flex-col rounded-[24px] bg-surface border border-line-strong shadow-[0_24px_60px_rgba(0,0,0,0.75)] overflow-hidden animate-modal-in">
        {/* Header */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-line flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl bg-accent-soft border border-accent/25 text-accent flex items-center justify-center shrink-0">
              <AK3Mark className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <h2
                  id="about-modal-title"
                  className="text-[16px] font-semibold tracking-[-0.015em] text-ink truncate"
                >
                  {moduleInfo.name}
                </h2>
                <span className="px-1.5 py-0.5 rounded-md bg-accent-soft border border-accent/25 font-mono text-[10.5px] font-medium text-accent leading-none shrink-0">
                  {moduleInfo.version}
                </span>
              </div>
              <p className="text-[12px] text-ink-2 mt-0.5 truncate">{t("about.tagline")}</p>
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
          {/* About Module */}
          <section className="space-y-2.5">
            <p className="text-[12.5px] text-ink-2 leading-relaxed">
              {t("about.description")}
            </p>

            <div className="rounded-2xl bg-canvas border border-line divide-y divide-line text-[12px]">
              <div className="px-3 py-2 flex items-center justify-between gap-3">
                <span className="text-ink-3 shrink-0">{t("modal.moduleId")}</span>
                <span className="font-mono text-ink truncate">{moduleInfo.moduleId}</span>
              </div>
              <div className="px-3 py-2 flex items-center justify-between gap-3">
                <span className="text-ink-3 shrink-0">{t("about.version")}</span>
                <span className="font-mono text-ink tabular-nums">
                  {formatVersionDisplay(moduleInfo.version, moduleInfo.versionCode)}
                </span>
              </div>
              <div className="px-3 py-2 flex items-start justify-between gap-3">
                <span className="text-ink-3 shrink-0">{t("about.supports")}</span>
                <span className="text-[11.5px] text-ink-2 text-right leading-snug">
                  {APP_INFO.compatibility}
                </span>
              </div>
              <div className="px-3 py-2 flex items-center justify-between gap-3">
                <span className="text-ink-3 shrink-0">{t("about.license")}</span>
                <span className="font-mono text-ink">{APP_INFO.license}</span>
              </div>
            </div>
          </section>

          {/* Developer & GitHub */}
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3 px-0.5">{t("settings.dev.section")}</h3>
            <div className="rounded-2xl bg-canvas border border-line divide-y divide-line overflow-hidden">
              <a
                href={APP_INFO.developer.githubUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => openLink(e, APP_INFO.developer.githubUrl)}
                className="px-3 py-2.5 flex items-center justify-between gap-2.5 hover:bg-surface-raised active:bg-surface-active transition"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-surface-raised border border-line flex items-center justify-center text-ink shrink-0">
                    <GitHubMark className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <p className="text-[13px] font-medium text-ink truncate leading-tight">
                        {APP_INFO.developer.name}
                      </p>
                      <span className="text-[10.5px] font-mono text-ink-3 truncate leading-tight">
                        {APP_INFO.developer.handle}
                      </span>
                    </div>
                    <p className="text-[11px] text-ink-2 truncate mt-0.5 leading-tight">
                      {t("about.developerRole")}
                    </p>
                  </div>
                </div>
                <ExternalLink className="w-3.5 h-3.5 text-ink-3 shrink-0" />
              </a>

              <a
                href={APP_INFO.repo.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => openLink(e, APP_INFO.repo.url)}
                className="px-3 py-2.5 flex items-center justify-between gap-2.5 hover:bg-surface-raised active:bg-surface-active transition"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-surface-raised border border-line flex items-center justify-center text-accent shrink-0">
                    <FolderGit2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-ink truncate leading-tight">{t("about.projectGithub")}</p>
                    <p className="text-[11px] font-mono text-ink-3 truncate mt-0.5 leading-tight">
                      {APP_INFO.repo.slug}
                    </p>
                  </div>
                </div>
                <ExternalLink className="w-3.5 h-3.5 text-ink-3 shrink-0" />
              </a>
            </div>
          </section>

          {/* Report an issue */}
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-3 px-0.5">
              {t("about.support")}
            </h3>
            <a
              href={issueUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => openLink(e, issueUrl)}
              className="w-full rounded-2xl bg-accent-soft/80 border border-accent/35 hover:bg-accent/20 active:scale-[0.99] transition px-3 py-2.5 flex items-center justify-between gap-2.5"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-accent/20 text-accent flex items-center justify-center shrink-0">
                  <Bug className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-[13px] font-semibold text-ink truncate leading-tight">{t("about.reportIssue")}</p>
                  <p className="text-[11px] text-ink-2 truncate mt-0.5 leading-tight">{t("about.reportIssueHint")}</p>
                </div>
              </div>
              <ExternalLink className="w-3.5 h-3.5 text-accent shrink-0" />
            </a>
          </section>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line bg-surface flex items-center gap-2">
          <button
            type="button"
            onClick={() => onCopy(buildDebugInfoText(moduleInfo), t("modal.moduleInfo"))}
            className="h-10 px-3.5 rounded-xl bg-surface-raised border border-line-strong text-[12.5px] font-medium text-ink hover:bg-surface-active active:scale-[0.98] transition inline-flex items-center justify-center gap-1.5"
          >
            <Copy className="w-3.5 h-3.5 text-ink-2" />{t("about.copyInfo")}</button>
          <button
            type="button"
            onClick={onClose}
            className="flex-1 h-10 rounded-xl bg-accent text-[#0B0D11] text-[13px] font-semibold active:scale-[0.98] transition"
          >{t("common.close")}</button>
        </div>
      </div>
    </div>
  );
}
