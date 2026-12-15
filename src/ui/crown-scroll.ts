import type { Scroller } from "@pocketjs/framework/kinetics";

// The host already sums this frame's turns. Update the offset bound to
// translateY now so the first draw sees all of the motion, even from idle.
// A 12-degree turn still moves one 48-unit row.
const crownMotion = { immediate: true } as const;
export function scrollByCrown(scroller: Pick<Scroller, "scrollBy"> | undefined, millidegrees: number) {
  if (scroller && Number.isFinite(millidegrees) && millidegrees !== 0)
    scroller.scrollBy(millidegrees * 48 / 12_000, crownMotion);
}
