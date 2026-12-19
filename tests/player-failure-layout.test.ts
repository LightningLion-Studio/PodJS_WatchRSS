import {expect, test} from "bun:test";
import {rectInsideCircle} from "@podjs/framework/watch-ui";
import {failureActions, type PanelRect} from "../src/ui/player-failure-layout.ts";
import {marqueeSegments} from "../src/ui/marquee-segments.ts";

const overlaps=(a:PanelRect,b:PanelRect)=>a.x<b.x+b.width&&b.x<a.x+a.width&&a.y<b.y+b.height&&b.y<a.y+a.height;

test("failure panel buttons never overlap and stay inside the panel and the round viewport", () => {
  for (const size of [233, 240, 280, 320, 360, 390, 416, 454, 466]) {
    const panelWidth=Math.max(170,size-62);
    for (const lines of [1, 2, 3]) for (const scan of [false, true]) for (const refresh of [false, true]) {
      const layout=failureActions(panelWidth,lines*14,{scan,refresh});
      const buttons=[layout.retry,layout.scan,layout.refresh].filter((rect):rect is PanelRect=>!!rect);
      const panel={x:(size-panelWidth)/2,y:(size-layout.height)/2,width:panelWidth,height:layout.height};
      expect(rectInsideCircle(panel,{cx:size/2,cy:size/2,radius:size/2})).toBe(true);
      for (const [i, rect] of buttons.entries()) {
        expect(rect.x).toBeGreaterThanOrEqual(8);expect(rect.x+rect.width).toBeLessThanOrEqual(panelWidth-8);
        expect(rect.y+rect.height).toBeLessThanOrEqual(layout.height);
        expect(rect.width).toBeGreaterThanOrEqual(72);expect(rect.height).toBe(32);
        for (const other of buttons.slice(i+1)) expect(overlaps(rect,other)).toBe(false);
      }
    }
  }
  const narrow=failureActions(171,14,{scan:true,refresh:true});
  expect(narrow.retry.x+narrow.retry.width).toBeLessThan(narrow.scan!.x);
  expect(failureActions(171,14,{scan:false,refresh:false}).retry.x+36).toBeCloseTo(171/2);
});

test("marquee windows measure linearly and stop once the tail is visible", () => {
  let calls=0;const measure=(value:string)=>{calls++;return Array.from(value).length*12;};
  const text="网络连接失败，请检查设备网络后重试。".repeat(8);
  const segments=marqueeSegments(text,96,measure);
  expect(calls).toBeLessThan(Array.from(text).length*4);
  expect(segments.every(segment=>segment.width<=96&&Array.from(segment.text).length===8)).toBe(true);
  expect(text.endsWith(segments.at(-1)!.text)).toBe(true);
  expect(text.startsWith(segments[0]!.text)).toBe(true);
  expect(segments).toHaveLength(Array.from(text).length-8+1);
  expect(marqueeSegments("短",96,measure)).toEqual([]);
});
