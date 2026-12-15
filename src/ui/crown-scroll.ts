import type { Scroller } from "@pocketjs/framework/kinetics";

// One 12-degree turn moves one 48-unit row. scrollBy adds to the pending
// destination, so further frame deltas keep all motion, including reversals.
// Four ticks at 60 Hz keep isolated turns eased without a long chase tail.
const crownMotion = { durMs: 67 };
export function scrollByCrown(scroller: Pick<Scroller, "scrollBy"> | undefined, millidegrees: number) {
  if (scroller && Number.isFinite(millidegrees) && millidegrees !== 0)
    scroller.scrollBy(millidegrees * 48 / 12_000, crownMotion);
}
