import type { DisplayMetrics } from "@podjs/framework/watch";

export function screenViewports(metrics: Pick<DisplayMetrics, "logicalWidth" | "logicalHeight" | "safeInsets">) {
  const { logicalWidth, logicalHeight, safeInsets } = metrics;
  // Page minimums keep legacy layouts usable but would move the native video
  // clip and controls off center on a 320 px round watch (160 logical units).
  const video = {
    width: Math.max(1, logicalWidth - safeInsets.left - safeInsets.right),
    height: Math.max(1, logicalHeight - safeInsets.top - safeInsets.bottom),
  };
  const page = { width: Math.max(160, video.width), height: Math.max(180, video.height) };
  return { page, video };
}
