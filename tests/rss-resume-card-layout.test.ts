import { expect, test } from 'bun:test';
import {
  formatResumeChapterTitle,
  RESUME_CARD_HORIZONTAL_PADDING,
} from '../src/ui/feed-card-layout.ts';

// Approximate 12px watch font widths: CJK / full-width = 12dp, ASCII = 7dp.
const measure12 = (text: string): number =>
  Array.from(text).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x7f ? 12 : 7), 0);

test('formatResumeChapterTitle keeps short titles intact and fits within card inner width', () => {
  const cardWidth = 233 - 36; // 197dp on 466px @ 2x watch
  const available = cardWidth - 2 * RESUME_CARD_HORIZONTAL_PADDING; // 169dp
  expect(formatResumeChapterTitle('前言', cardWidth, measure12)).toBe('前言');
  expect(formatResumeChapterTitle('第1章 我秃了，也变强了', cardWidth, measure12)).toBe(
    '第1章 我秃了，也变强了',
  );
  expect(measure12(formatResumeChapterTitle('第1章 我秃了，也变强了', cardWidth, measure12))).toBeLessThanOrEqual(
    available,
  );
});

test('formatResumeChapterTitle truncates long CJK chapter titles with ellipsis inside padding', () => {
  const cardWidth = 233 - 36; // 197dp
  const available = cardWidth - 2 * RESUME_CARD_HORIZONTAL_PADDING; // 169dp
  const raw = '第244章黑猫！ （加更！！！ ）';
  const formatted = formatResumeChapterTitle(raw, cardWidth, measure12);
  expect(formatted.endsWith('…')).toBe(true);
  expect(measure12(formatted)).toBeLessThanOrEqual(available);
});

test('formatResumeChapterTitle collapses whitespace/newlines and handles empty titles', () => {
  const cardWidth = 197;
  expect(formatResumeChapterTitle('   \n\t  ', cardWidth, measure12)).toBe('');
  expect(formatResumeChapterTitle('  第12章\n  风起云涌  ', cardWidth, measure12)).toBe(
    '第12章 风起云涌',
  );
});

test('read state can reflow only the title, and font, width or explicit clearing invalidates the width memo',async()=>{
  const {createFeedCardLayouts}=await import('../src/ui/feed-card-layout');
  const probes={title:0,summary:0};
  let scale=1;
  const layout=createFeedCardLayouts(slot=>text=>{
    if(slot===14)probes.title++;else probes.summary++;
    return Array.from(text).length*slot*scale;
  });
  const item={id:'a',title:'一二三四五六七八九十',excerpt:'独立的摘要文字',content:'',read:false};
  const first=layout.get(item,160,0,20);
  expect(probes.summary).toBeGreaterThan(0);
  probes.summary=0;
  const read=layout.get({...item,read:true},160,0,20);
  expect(read.title).not.toEqual(first.title);expect(read.summary).toBe(first.summary);expect(probes.summary).toBe(0);
  probes.title=0;
  const fresh=layout.get({...item,read:true,excerpt:'updated'},160,0,20);
  expect(fresh.title).toBe(read.title);expect(probes.title).toBe(0);expect(fresh.summary).toBe('updated');
  const all=()=>probes.title+probes.summary;
  const measured=all();layout.get({...item,id:'b',read:true},160,0,20);
  expect(all()).toBe(measured);
  scale=1.8;const revised=layout.get({...item,read:true},160,1,20);
  expect(all()).toBeGreaterThan(measured);expect(revised.title).not.toEqual(read.title);
  const previous=all();layout.get(item,163,1,20);expect(all()).toBeGreaterThan(previous);
  layout.retain(new Set());const replaced=layout.get(item,160,1,20);expect(replaced).not.toBe(revised);
  const after=all();layout.clear();layout.get(item,160,1,20);expect(all()).toBeGreaterThan(after);
});
