/**
 * Windowed rendering math for the telemetry feed (issue #19).
 *
 * The feed can hold thousands of events while only a screenful is visible. This
 * module computes the contiguous slice of rows to mount for a scroll position,
 * plus spacer heights that keep the scrollbar honest. It is pure and has no
 * React or DOM dependency so the edge cases (empty, short, huge, scrolled past
 * the end, invalid measurements) are unit-tested directly.
 *
 * Short feeds are never virtualized: keeping every row mounted below the
 * threshold preserves find-in-page, screen-reader table navigation and the
 * existing small-feed tests. Above the threshold only the viewport rows plus an
 * overscan margin are rendered; exports, bookmarks and badge counts still use
 * the full event array, never the mounted rows.
 */

/** Feeds at or below this many rows render in full. */
export const VIRTUALIZE_ROW_THRESHOLD = 60;

/** Estimated row height in pixels for the comfortable density. */
export const DEFAULT_FEED_ROW_HEIGHT = 44;

/** Estimated row height in pixels for the compact density. */
export const COMPACT_FEED_ROW_HEIGHT = 36;

/** Extra rows mounted above and below the viewport to avoid blank flicker. */
export const VIRTUAL_OVERSCAN_ROWS = 8;

/** Viewport height used before layout has been measured (SSR and jsdom). */
export const FALLBACK_VIEWPORT_HEIGHT = 640;

export type FeedDensity = "comfortable" | "compact";

export interface VirtualWindowInput {
  totalRows: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
}

export interface VirtualWindow {
  /** False when the whole list is rendered without spacers. */
  virtualized: boolean;
  /** First mounted row index, inclusive. */
  startIndex: number;
  /** Last mounted row index, exclusive. */
  endIndex: number;
  /** Number of rows to mount (`endIndex - startIndex`). */
  visibleCount: number;
  /** Height of the spacer row above the mounted rows, in pixels. */
  topSpacerHeight: number;
  /** Height of the spacer row below the mounted rows, in pixels. */
  bottomSpacerHeight: number;
}

/** The row-height estimate for the current density. */
export function feedRowHeight(density: FeedDensity): number {
  return density === "compact" ? COMPACT_FEED_ROW_HEIGHT : DEFAULT_FEED_ROW_HEIGHT;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Compute the visible row window for a scroll position.
 *
 * Invalid or partial measurements fall back to safe defaults instead of
 * producing NaN spacers or an empty table. The returned indices are always
 * within `[0, totalRows]` and the window always contains at least one row when
 * `totalRows > 0`.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const totalRows = positiveInteger(input.totalRows, 0);
  const threshold = positiveInteger(input.threshold, VIRTUALIZE_ROW_THRESHOLD);

  if (totalRows <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalRows,
      visibleCount: totalRows,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
    };
  }

  const rowHeight = positiveNumber(input.rowHeight, DEFAULT_FEED_ROW_HEIGHT);
  const viewportHeight = positiveNumber(input.viewportHeight, FALLBACK_VIEWPORT_HEIGHT);
  const scrollTop =
    typeof input.scrollTop === "number" && Number.isFinite(input.scrollTop)
      ? Math.max(0, input.scrollTop)
      : 0;
  const overscan = positiveInteger(input.overscan, VIRTUAL_OVERSCAN_ROWS);

  const firstVisible = Math.floor(scrollTop / rowHeight);
  const rowsInViewport = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  const startIndex = Math.max(0, Math.min(totalRows - 1, firstVisible - overscan));
  const endIndex = Math.min(totalRows, firstVisible + rowsInViewport + overscan);

  return {
    virtualized: true,
    startIndex,
    endIndex,
    visibleCount: Math.max(0, endIndex - startIndex),
    topSpacerHeight: startIndex * rowHeight,
    bottomSpacerHeight: Math.max(0, totalRows - endIndex) * rowHeight,
  };
}
