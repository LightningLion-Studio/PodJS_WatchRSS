import { describe, expect, test } from "bun:test";
import {
  WATCH_SWITCH_CHECKED_INSET,
  WATCH_SWITCH_HEIGHT,
  WATCH_SWITCH_INSET,
  WATCH_SWITCH_THUMB_SIZE,
  WATCH_SWITCH_WIDTH,
  displayPixelRatio,
  effectivePixelScale,
  headerAlignment,
  headerOffsetX,
  headerTitleMaxWidth,
  homeHeaderLayout,
  isRoundDisplay,
  listVerticalPadding,
  rasterPixelSize,
  responsivePillWidth,
  type ResponsiveMetrics,
} from "../src/ui/responsive-layout.ts";
import { homeEntryAtLongPress } from "../src/ui/home-model.ts";

const ROUND_466: ResponsiveMetrics = {
  shape: "round",
  logicalWidth: 233,
  logicalHeight: 233,
  physicalWidth: 466,
  physicalHeight: 466,
  density: 2,
};

const ROUND_530: ResponsiveMetrics = {
  shape: "round",
  logicalWidth: 265,
  logicalHeight: 265,
  physicalWidth: 530,
  physicalHeight: 530,
  density: 2,
};

const ROUND_390: ResponsiveMetrics = {
  shape: "round",
  logicalWidth: 195,
  logicalHeight: 195,
  physicalWidth: 390,
  physicalHeight: 390,
  density: 2,
};

const SQUARE_WATCH: ResponsiveMetrics = {
  shape: "rect",
  logicalWidth: 205,
  logicalHeight: 251,
  physicalWidth: 410,
  physicalHeight: 502,
  density: 2,
};

const PHONE_360X800: ResponsiveMetrics = {
  shape: "rect",
  logicalWidth: 360,
  logicalHeight: 800,
  physicalWidth: 1080,
  physicalHeight: 2400,
  density: 3,
};

const LOW_DPI_120: ResponsiveMetrics = {
  shape: "rect",
  logicalWidth: 240,
  logicalHeight: 240,
  physicalWidth: 180,
  physicalHeight: 180,
  density: 0.75,
};

describe("responsive layout across watch & phone form factors", () => {
  test("466x466 round watch (233x233) preserves centered headers and exact baseline metrics", () => {
    expect(isRoundDisplay(ROUND_466)).toBe(true);
    expect(headerAlignment(ROUND_466)).toEqual({
      round: true,
      textAlign: "center",
      numericAlign: 1,
      itemsClass: "items-center",
      textClass: "text-center",
    });
    expect(headerOffsetX(197, 80, ROUND_466)).toBe(58.5);
    expect(headerTitleMaxWidth(197, ROUND_466)).toBe(190);
    expect(listVerticalPadding(18, 10, ROUND_466)).toBe(18);
    expect(responsivePillWidth(197, 160, 240, ROUND_466)).toBe(160);
    expect(homeHeaderLayout(197, ROUND_466)).toEqual({
      round: true,
      height: 73,
      avatarX: (197 - 44) / 2,
      avatarY: 4,
      avatarSize: 44,
      titleX: 0,
      titleY: 0,
      subtitleX: 0,
      subtitleY: 52,
    });
    expect(effectivePixelScale(ROUND_466)).toBe(2);
    expect(rasterPixelSize(120, ROUND_466)).toBe(240);
  });

  test("530x530 round watch (265x265) stays centered and scales title width cleanly", () => {
    const contentWidth = ROUND_530.logicalWidth - 36;
    expect(isRoundDisplay(ROUND_530)).toBe(true);
    expect(headerAlignment(ROUND_530).textClass).toBe("text-center");
    expect(headerOffsetX(contentWidth, 100, ROUND_530)).toBe((contentWidth - 100) / 2);
    expect(headerTitleMaxWidth(contentWidth, ROUND_530)).toBeGreaterThan(190);
    expect(headerTitleMaxWidth(contentWidth, ROUND_530)).toBeLessThanOrEqual(contentWidth);
    expect(listVerticalPadding(18, 10, ROUND_530)).toBe(18);
    expect(rasterPixelSize(140, ROUND_530)).toBe(280);
  });

  test("390x390 small round watch (195x195) clamps title and pill widths without overflow", () => {
    const contentWidth = ROUND_390.logicalWidth - 36; // 159
    expect(headerTitleMaxWidth(contentWidth, ROUND_390)).toBe(contentWidth);
    expect(responsivePillWidth(contentWidth, 160, 240, ROUND_390)).toBe(contentWidth);
    expect(headerOffsetX(contentWidth, contentWidth, ROUND_390)).toBe(0);
  });

  test("square watch (shape: rect) left-aligns headers including HomeScreen and uses compact padding", () => {
    const contentWidth = SQUARE_WATCH.logicalWidth - 36; // 169
    expect(isRoundDisplay(SQUARE_WATCH)).toBe(false);
    expect(headerAlignment(SQUARE_WATCH)).toEqual({
      round: false,
      textAlign: "left",
      numericAlign: 0,
      itemsClass: "items-start",
      textClass: "text-left",
    });
    expect(headerOffsetX(contentWidth, 80, SQUARE_WATCH)).toBe(0);
    expect(headerTitleMaxWidth(contentWidth, SQUARE_WATCH)).toBe(contentWidth);
    expect(listVerticalPadding(18, 10, SQUARE_WATCH)).toBe(10);

    const homeHeader = homeHeaderLayout(contentWidth, SQUARE_WATCH);
    expect(homeHeader.round).toBe(false);
    expect(homeHeader.avatarX).toBe(0);
    expect(homeHeader.titleX).toBe(54);
    expect(homeHeader.subtitleX).toBe(54);
    expect(homeHeader.height).toBe(52);
  });

  test("phone screen (360x800, density 3) left-aligns headers, expands pills, and scales rasters cleanly", () => {
    const contentWidth = PHONE_360X800.logicalWidth - 36; // 324
    expect(isRoundDisplay(PHONE_360X800)).toBe(false);
    expect(headerAlignment(PHONE_360X800).textClass).toBe("text-left");
    expect(headerOffsetX(contentWidth, 100, PHONE_360X800)).toBe(0);
    expect(headerTitleMaxWidth(contentWidth, PHONE_360X800)).toBe(324);
    expect(responsivePillWidth(contentWidth, 160, 240, PHONE_360X800)).toBe(240);
    expect(effectivePixelScale(PHONE_360X800)).toBe(3);
    expect(rasterPixelSize(120, PHONE_360X800)).toBe(360);
    expect(rasterPixelSize(140, PHONE_360X800, { canvasScale: 360 / 233 })).toBe(512);
  });

  test("low DPI (120dpi, density 0.75) keeps WatchSwitch density-independent and clamps raster sizes", () => {
    // WatchSwitch uses fixed logical dp matching 60x35 px at density=2 (never divides by density)
    expect(WATCH_SWITCH_WIDTH).toBe(30);
    expect(WATCH_SWITCH_HEIGHT).toBe(17.5);
    expect(WATCH_SWITCH_THUMB_SIZE).toBe(12.5);
    expect(WATCH_SWITCH_INSET).toBe(2.5);
    expect(WATCH_SWITCH_CHECKED_INSET).toBe(15);

    expect(displayPixelRatio(LOW_DPI_120)).toBe(0.75);
    expect(effectivePixelScale(LOW_DPI_120)).toBe(1);
    expect(rasterPixelSize(108, LOW_DPI_120)).toBe(108);
    expect(rasterPixelSize(40, LOW_DPI_120)).toBe(64); // respects minimum crisp QR pixel floor
    expect(headerAlignment(LOW_DPI_120).textAlign).toBe("left");
  });

  test("homeEntryAtLongPress respects compact verticalPadding on non-round displays", () => {
    const channel = { id: "c1", title: "Feed", url: "https://example.com/rss" };
    const entries = [
      { height: 52 }, // left-aligned HomeScreen profile header
      { height: 65, notes: true },
      { height: 82, channel },
    ];
    // Top padding = 10, gap = 6: profile=[10,62), notes=[68,133), channel=[139,221)
    expect(homeEntryAtLongPress(entries, 100, 15, 205, 0, 18, 6, 10)).toBeNull();
    expect(homeEntryAtLongPress(entries, 100, 70, 205, 0, 18, 6, 10)).toEqual({ kind: "notes" });
    expect(homeEntryAtLongPress(entries, 100, 145, 205, 0, 18, 6, 10)).toEqual({ kind: "channel", channel });
  });
});
