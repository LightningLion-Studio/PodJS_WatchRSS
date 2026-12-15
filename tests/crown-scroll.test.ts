import { expect, test } from "bun:test";
import { createScroller } from "@pocketjs/framework/kinetics";
import { scrollByCrown } from "../src/ui/crown-scroll.ts";

test("one detent eases toward a row, settles within four frames and then sleeps", () => {
  const list = createScroller({ max: () => 1000 });
  scrollByCrown(list, 12000);
  expect(list.intent()).toBe(48);
  list.step();
  expect(list.offset()).toBeGreaterThan(0);
  expect(list.offset()).toBeLessThan(48);
  for (let i = 0; i < 3; ++i) list.step();
  expect(list.offset()).toBe(48);
  expect(list.state()).toBe("idle");
});

test("frame-summed crown bursts preserve intent across reversals and stop at bounds", () => {
  const list = createScroller({ max: () => 2000 });
  for (let i = 0; i < 40; ++i) {
    const before = list.offset();
    scrollByCrown(list, i < 30 ? 15000 : -15000);
    list.step();
    if (i === 30) expect(list.offset()).toBeLessThan(before);
  }
  expect(list.intent()).toBe(1200);
  for (let i = 0; i < 3; ++i) list.step();
  expect(list.offset()).toBe(1200);
  expect(list.state()).toBe("idle");
  scrollByCrown(list, 900000);
  expect(list.intent()).toBe(2000);
  scrollByCrown(list, -500);
  expect(list.intent()).toBe(1998);
  scrollByCrown(list, -900000);
  expect(list.intent()).toBe(0);
});

test("an interrupted scroll cannot resume when an empty frame arrives", () => {
  const list = createScroller({ max: () => 1000 });
  scrollByCrown(list, 12000);
  list.step();
  list.stop();
  const offset = list.offset();
  for (const value of [0, NaN, Infinity, -Infinity]) scrollByCrown(list, value);
  list.step();
  expect(list.offset()).toBe(offset);
  expect(list.state()).toBe("idle");
});
