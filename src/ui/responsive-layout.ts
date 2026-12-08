import { getDisplayMetrics, type DisplayMetrics } from "@podjs/framework/watch";

export type ResponsiveMetrics = Pick<
  DisplayMetrics,
  "shape" | "logicalWidth" | "logicalHeight" | "physicalWidth" | "physicalHeight" | "density"
>;

/** Density-independent logical dimensions for WatchSwitch (exact match to 60x35 px at density=2). */
export const WATCH_SWITCH_WIDTH = 30;
export const WATCH_SWITCH_HEIGHT = 17.5;
export const WATCH_SWITCH_THUMB_SIZE = 12.5;
export const WATCH_SWITCH_INSET = 2.5;
export const WATCH_SWITCH_CHECKED_INSET = 15;

/** True only for circular watch displays; square watches and phones return false. */
export function isRoundDisplay(metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics()): boolean {
  return metrics.shape === "round";
}

/**
 * Effective raster scale (physical pixels per logical dp), clamped cleanly for
 * bitmap/canvas/QR textures. Uses physicalWidth / logicalWidth when valid,
 * falling back to density.
 */
export function effectivePixelScale(
  metrics: Pick<DisplayMetrics, "logicalWidth" | "physicalWidth" | "density"> = getDisplayMetrics(),
  minScale = 1,
  maxScale = 4,
): number {
  const ratio =
    Number.isFinite(metrics.physicalWidth) &&
    Number.isFinite(metrics.logicalWidth) &&
    metrics.logicalWidth > 0 &&
    metrics.physicalWidth > 0
      ? metrics.physicalWidth / metrics.logicalWidth
      : metrics.density;
  const base = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  return Math.min(maxScale, Math.max(minScale, base));
}

/**
 * Raw physical-to-logical pixel ratio without the 1x raster floor, for exact
 * native text layout / physical pixel conversions.
 */
export function displayPixelRatio(
  metrics: Pick<DisplayMetrics, "logicalWidth" | "physicalWidth" | "density"> = getDisplayMetrics(),
): number {
  if (
    Number.isFinite(metrics.physicalWidth) &&
    Number.isFinite(metrics.logicalWidth) &&
    metrics.logicalWidth > 0 &&
    metrics.physicalWidth > 0
  ) {
    return metrics.physicalWidth / metrics.logicalWidth;
  }
  return Number.isFinite(metrics.density) && metrics.density > 0 ? metrics.density : 1;
}

/**
 * Compute a crisp clamped pixel size for rasterized QR codes and small canvases.
 */
export function rasterPixelSize(
  logicalSize: number,
  metrics: Pick<DisplayMetrics, "logicalWidth" | "physicalWidth" | "density"> = getDisplayMetrics(),
  options: { canvasScale?: number; minPx?: number; maxPx?: number } = {},
): number {
  const scale = options.canvasScale ?? 1;
  const minPx = options.minPx ?? 64;
  const maxPx = options.maxPx ?? 512;
  const raw = Math.round(logicalSize * scale * effectivePixelScale(metrics));
  return Math.min(maxPx, Math.max(minPx, Number.isFinite(raw) ? raw : minPx));
}

/**
 * Compact top/bottom list padding off round displays, preserving exact round padding
 * on circular watches (zero regression on 466x466).
 */
export function listVerticalPadding(
  roundPadding: number,
  compactPadding = Math.min(roundPadding, 10),
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
): number {
  return isRoundDisplay(metrics) ? roundPadding : compactPadding;
}

/**
 * Header alignment descriptor: centered on round watches, left-aligned cleanly
 * with content/card left edge on square watches and phones.
 */
export interface HeaderAlignment {
  round: boolean;
  textAlign: "center" | "left";
  /** PocketJS numeric textAlign (1 = center, 0 = left). */
  numericAlign: 0 | 1;
  itemsClass: "items-center" | "items-start";
  textClass: "text-center" | "text-left";
}

export function headerAlignment(
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
): HeaderAlignment {
  const round = isRoundDisplay(metrics);
  return round
    ? { round: true, textAlign: "center", numericAlign: 1, itemsClass: "items-center", textClass: "text-center" }
    : { round: false, textAlign: "left", numericAlign: 0, itemsClass: "items-start", textClass: "text-left" };
}

/**
 * Horizontal left offset of a header element of `itemWidth` inside a container
 * of `containerWidth`: centered on round watches, 0 (left edge) on non-round.
 */
export function headerOffsetX(
  containerWidth: number,
  itemWidth: number,
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
): number {
  if (!isRoundDisplay(metrics)) return 0;
  return Math.max(0, (containerWidth - itemWidth) / 2);
}

/**
 * Effective title width inside `contentWidth`:
 * - Round watch (233dp): preserves the 190dp circular-top cap.
 * - Larger round watch (e.g. 265dp): scales proportionally so titles aren't artificially squeezed.
 * - Non-round (square watch / phone): uses full `contentWidth`.
 */
export function headerTitleMaxWidth(
  contentWidth: number,
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
  roundBaseCap = 190,
): number {
  if (!isRoundDisplay(metrics)) return Math.max(1, contentWidth);
  if (contentWidth <= 197) return Math.min(roundBaseCap, Math.max(1, contentWidth));
  return Math.min(contentWidth, Math.round(contentWidth * (roundBaseCap / 197)));
}

/**
 * Responsive action pill width inside `rowWidth`:
 * - On round watches: keeps `roundMax` (default 160dp) so ends stay inside the circle.
 * - On non-round screens: expands cleanly up to `rectMax` (default 240dp) while staying inside `rowWidth`.
 */
export function responsivePillWidth(
  rowWidth: number,
  roundMax = 160,
  rectMax = 240,
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
): number {
  const cap = isRoundDisplay(metrics) ? roundMax : rectMax;
  return Math.max(1, Math.min(cap, rowWidth));
}

/**
 * Responsive HomeScreen top profile header geometry:
 * - Round watch: 73dp tall centered circular "我" avatar + "点击进入我的" caption.
 * - Non-round (square watch / phone): 52dp tall left-aligned row with "我" avatar at x=0,
 *   and "我的" title + "点击进入我的" subtitle aligned cleanly beside it.
 */
export interface HomeHeaderLayout {
  round: boolean;
  height: number;
  avatarX: number;
  avatarY: number;
  avatarSize: number;
  titleX: number;
  titleY: number;
  subtitleX: number;
  subtitleY: number;
}

export function homeHeaderLayout(
  rowWidth: number,
  metrics: Pick<DisplayMetrics, "shape"> = getDisplayMetrics(),
): HomeHeaderLayout {
  const round = isRoundDisplay(metrics);
  if (round) {
    return {
      round: true,
      height: 73,
      avatarX: (rowWidth - 44) / 2,
      avatarY: 4,
      avatarSize: 44,
      titleX: 0,
      titleY: 0,
      subtitleX: 0,
      subtitleY: 52,
    };
  }
  return {
    round: false,
    height: 52,
    avatarX: 0,
    avatarY: 4,
    avatarSize: 44,
    titleX: 54,
    titleY: 5,
    subtitleX: 54,
    subtitleY: 31,
  };
}
