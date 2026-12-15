import { scrollListByInput } from "@podjs/framework/windowed-list";
import type { Scroller } from "@pocketjs/framework/kinetics";

// The host already sums this frame's turns. Update the offset bound to
// translateY now so the first draw sees all of the motion, even from idle.
// A 12-degree turn still moves one 48-unit row.
export function scrollByCrown(
  scroller: Pick<Scroller, "offset" | "scrollBy"> | undefined,
  millidegrees: number,
  reader?: { scroller: Scroller; manualScroll: (moved: boolean) => void },
) {
  if (!scroller || !Number.isFinite(millidegrees) || millidegrees === 0) return;
  const before = reader?.scroller.offset();
  scrollListByInput(scroller, millidegrees * 48 / 12_000);
  // A blocked turn still cancels automatic scrolling but never starts a burst.
  reader?.manualScroll(reader.scroller === scroller && reader.scroller.offset() !== before);
}
