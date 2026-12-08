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
