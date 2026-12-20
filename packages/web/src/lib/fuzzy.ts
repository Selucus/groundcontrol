/**
 * Tiny subsequence fuzzy matcher. Returns a score (higher is better) or null.
 * Rewards contiguous runs and matches at word starts.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return 0;
  const t = text.toLowerCase();
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return null;
    const prev = t[found - 1];
    const atWordStart = found === 0 || prev === " " || prev === "-" || prev === "_" || prev === "/" || prev === ".";
    run = found === ti ? run + 1 : 0;
    score += 1 + run * 2 + (atWordStart ? 3 : 0) - Math.min(found - ti, 5) * 0.2;
    ti = found + 1;
  }
  if (t.startsWith(q)) score += 6;
  return score - t.length * 0.01;
}
