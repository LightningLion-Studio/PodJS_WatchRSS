import { expect, test } from "bun:test";
import { screenViewports } from "../src/ui/screen-viewports.ts";

const safeInsets = { left: 0, right: 0, top: 0, bottom: 0 };

for (const pixels of [280, 320, 352, 360, 384, 454, 466]) {
  test(`round watch ${pixels}px keeps video centered and preserves page minimums`, () => {
    const side = pixels / 2;
    const { page, video } = screenViewports({ logicalWidth: side, logicalHeight: side, safeInsets });
    expect(video).toEqual({ width: side, height: side });
    expect(page).toEqual({ width: Math.max(side, 160), height: Math.max(side, 180) });
  });
}

test("video uses the remaining rectangular space after safe insets", () => {
  const { page, video } = screenViewports({
    logicalWidth: 162, logicalHeight: 184,
    safeInsets: { left: 3, right: 3, top: 4, bottom: 6 },
  });
  expect(video).toEqual({ width: 156, height: 174 });
  expect(page).toEqual({ width: 160, height: 180 });
});
