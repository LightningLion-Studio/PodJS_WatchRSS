import {expect, test} from 'bun:test';
import {coalescedRead} from '../src/core/coalesced-read';

test('read bursts share one flight and restart once when invalidated during the read', async () => {
  const reads: Array<(value: number) => void> = [];
  const load = coalescedRead(() => new Promise<number>(resolve => reads.push(resolve)));
  const first = load(true);
  expect(load(true)).toBe(first);
  await Promise.resolve();
  expect(reads).toHaveLength(1);
  expect(load(true)).toBe(first);
  expect(load(true)).toBe(first);
  reads[0](1);
  await Promise.resolve();
  expect(reads).toHaveLength(2);
  expect(load()).toBe(first);
  reads[1](2);
  expect(await first).toBe(2);
});
