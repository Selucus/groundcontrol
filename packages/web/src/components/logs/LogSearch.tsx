import { forwardRef } from "react";
import { IconSearch } from "../Icons";

interface Props {
  query: string;
  onQuery: (q: string) => void;
  onNext: (backwards: boolean) => void;
  onClose: () => void;
  /** null until a search has run. */
  results: { index: number; count: number } | null;
  onlyMatching: boolean;
  onOnlyMatching: (v: boolean) => void;
}

/** Find box: match count, ⏎ / ⇧⏎ to step, Esc to close, and an "only matching lines" filter. */
export const LogSearch = forwardRef<HTMLInputElement, Props>(function LogSearch({ query, onQuery, onNext, onClose, results, onlyMatching, onOnlyMatching }, ref) {
  const count = !query ? "" : !results ? "…" : results.count === 0 ? "No matches" : results.index >= 0 ? `${results.index + 1}/${results.count}` : `${results.count}+`;
  return (
    <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line bg-sunken px-3">
      <div className="relative">
        <IconSearch size={12} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
        <input
          ref={ref}
          autoFocus
          value={query}
          aria-label="Find in logs"
          aria-describedby="gc-log-search-hint"
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onNext(e.shiftKey);
            }
            if (e.key === "Escape") {
              e.stopPropagation();
              onClose();
            }
          }}
          placeholder="Find"
          className="h-6 w-[260px] rounded-md border border-line bg-bg pr-[4.5rem] pl-6 text-[12px] focus:border-line-strong focus:outline-none"
        />
        <span className={`num pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[11px] ${results?.count === 0 && query ? "text-bad" : "text-faint"}`} aria-live="polite">
          {count}
        </span>
      </div>
      <label className="flex items-center gap-1 text-[11px] text-muted" title="Show only lines that contain the search text">
        <input type="checkbox" checked={onlyMatching} onChange={(e) => onOnlyMatching(e.target.checked)} className="accent-[var(--accent)]" />
        Only matching
      </label>
      <span id="gc-log-search-hint" className="ml-auto text-[11px] text-faint">
        ⏎ next · ⇧⏎ previous · esc closes search
      </span>
    </div>
  );
});
