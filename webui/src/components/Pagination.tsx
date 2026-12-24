import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslate } from "../i18n/context";

interface PaginationProps {
  page: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (next: number) => void;
}

function getPageTokens(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 5) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  if (current <= 3) {
    return [1, 2, 3, "ellipsis", total];
  }
  if (current >= total - 2) {
    return [1, "ellipsis", total - 2, total - 1, total];
  }
  return [1, "ellipsis", current - 1, current, current + 1, "ellipsis", total];
}

export function Pagination({
  page,
  totalItems,
  pageSize,
  onPageChange,
}: PaginationProps) {
  const t = useTranslate();
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalItems === 0 || totalPages <= 1) return null;

  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * pageSize + 1;
  const end = Math.min(totalItems, safePage * pageSize);
  const tokens = getPageTokens(safePage, totalPages);

  return (
    <nav
      aria-label={t("common.pagination")}
      className="pt-2 pb-1 flex flex-col items-center gap-2.5"
    >
      <p className="text-[11.5px] font-mono text-ink-3 tabular-nums">
        {t("common.showingRange", {
          start,
          end,
          total: totalItems,
          page: safePage,
          pages: totalPages,
        })}
      </p>

      <div className="flex items-center justify-center gap-1">
        <button
          type="button"
          aria-label={t("common.previousPage")}
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
          className="w-8 h-8 rounded-lg bg-surface border border-line text-ink-2 hover:text-ink hover:bg-surface-raised disabled:opacity-35 disabled:pointer-events-none active:scale-95 transition flex items-center justify-center"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>

        {tokens.map((token, idx) =>
          token === "ellipsis" ? (
            <span
              key={`e-${idx}`}
              aria-hidden="true"
              className="w-6 h-8 flex items-center justify-center text-[12px] text-ink-3 select-none"
            >
              ...
            </span>
          ) : (
            <button
              key={token}
              type="button"
              aria-current={token === safePage ? "page" : undefined}
              onClick={() => onPageChange(token)}
              className={`min-w-8 h-8 px-1.5 rounded-lg text-[12px] font-mono tabular-nums transition active:scale-95 ${
                token === safePage
                  ? "bg-accent text-[#0B0D11] font-semibold"
                  : "bg-surface border border-line text-ink-2 hover:text-ink hover:bg-surface-raised"
              }`}
            >
              {token}
            </button>
          )
        )}

        <button
          type="button"
          aria-label={t("common.nextPage")}
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
          className="w-8 h-8 rounded-lg bg-surface border border-line text-ink-2 hover:text-ink hover:bg-surface-raised disabled:opacity-35 disabled:pointer-events-none active:scale-95 transition flex items-center justify-center"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    </nav>
  );
}
