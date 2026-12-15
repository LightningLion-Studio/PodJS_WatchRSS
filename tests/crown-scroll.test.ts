import { expect, test } from "bun:test";
import { createScroller } from "@pocketjs/framework/kinetics";
import { scrollByCrown } from "../src/ui/crown-scroll.ts";

test("the visible list offset changes in the input frame before any animation tick", () => {
  const list = createScroller({ max: () => 1000 });
  scrollByCrown(list, 12000);
  expect(list.intent()).toBe(48);
  expect(list.offset()).toBe(48);
  expect(list.state()).toBe("idle");
  list.step();
  expect(list.offset()).toBe(48);
  expect(list.state()).toBe("idle");
});

test("frame-summed crown bursts preserve intent across reversals and stop at bounds", () => {
  const list = createScroller({ max: () => 2000 });
  for (let i = 0; i < 40; ++i) {
    const before = list.offset();
    scrollByCrown(list, i < 30 ? 15000 : -15000);
    expect(list.offset()).toBe(before + (i < 30 ? 60 : -60));
    list.step();
  }
  expect(list.intent()).toBe(1200);
  list.step();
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

test("small and coalesced turns update the reader immediately with no delayed tail", () => {
  const list = createScroller({ max: () => 2000 });
  for (const [delta, offset] of [[3000, 12], [9000, 48], [-3000, 36], [125, 36.5]]) {
    scrollByCrown(list, delta);
    expect(list.offset()).toBe(offset);
    expect(list.intent()).toBe(offset);
    list.step();
    expect(list.offset()).toBe(offset);
  }
});
