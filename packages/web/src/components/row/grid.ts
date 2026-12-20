/**
 * Column template shared by the header and every row (each row is its own grid, so widths
 * must be fixed or fractional, never `auto`).
 *  < 1200px: name · url · ram · uptime · actions (CPU and Active hidden)
 *  ≥ 1200px: name · url · ram · cpu · uptime · active · actions
 *  ≥ 1600px: the name column caps at 320px and the URL column takes the slack.
 */
export const GRID =
  "grid items-center gap-x-3 " +
  "grid-cols-[minmax(220px,1fr)_minmax(150px,210px)_116px_60px_168px] " +
  "min-[1200px]:grid-cols-[minmax(240px,1fr)_minmax(170px,240px)_116px_52px_64px_76px_168px] " +
  "min-[1600px]:grid-cols-[minmax(260px,320px)_minmax(240px,1fr)_116px_56px_72px_88px_168px]";

/** Cells that only exist at ≥ 1200px. */
export const WIDE_ONLY = "hidden min-[1200px]:block";
