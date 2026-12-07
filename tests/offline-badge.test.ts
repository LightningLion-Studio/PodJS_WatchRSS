import {expect, test} from 'bun:test';
import {bindOfflineDownloads, observeOfflineTarget, requestOfflineDownload, type OfflineBadgeState} from '../src/reader/offline-download';

test('card state shows cloud, queued ring, real progress, and hides after durable completion', async () => {
  const target = {kind:'book', id:'sync3:book'} as const;
  const events: Array<OfflineBadgeState | undefined> = [];
  let progress!: (ratio: number) => void;
  let complete!: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  let starts = 0;
  bindOfflineDownloads({
    status: async () => 'cloud',
    download: async (_target, report) => { starts++; progress = report; await done; },
  });
  const unsubscribe = observeOfflineTarget(target, value => events.push(value));
  try {
    await Promise.resolve();
    requestOfflineDownload(target);
    requestOfflineDownload(target);
    progress(.5);
    progress(.3);
    progress(1);
    complete();
    await done;
    await Promise.resolve();
    expect(starts).toBe(1);
    expect(events).toEqual([undefined,{kind:'cloud'},{kind:'downloading',progress:0},
      {kind:'downloading',progress:.5},{kind:'downloading',progress:1},undefined]);
  } finally { unsubscribe(); bindOfflineDownloads(undefined); }
});

test('failed download restores the cloud action and a second tap retries', async () => {
  const target = {kind:'article', id:'1'} as const;
  const events: Array<OfflineBadgeState | undefined> = [];
  let starts = 0;
  bindOfflineDownloads({
    status: async () => 'cloud',
    download: async () => { starts++; throw Error('network down'); },
  });
  const unsubscribe = observeOfflineTarget(target, value => events.push(value));
  try {
    await Promise.resolve();
    requestOfflineDownload(target);
    await Promise.resolve();
    expect(events.at(-1)).toEqual({kind:'cloud'});
    requestOfflineDownload(target);
    await Promise.resolve();
    expect(starts).toBe(2);
    expect(events.at(-1)).toEqual({kind:'cloud'});
  } finally { unsubscribe(); bindOfflineDownloads(undefined); }
});
