import {expect, test} from 'bun:test';
import {bindOfflineDownloads, invalidateOfflineStatus, observeOfflineTarget, requestOfflineDownload, type OfflineBadgeState} from '../src/reader/offline-download';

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
    progress(.503);
    progress(.509);
    progress(Number.NaN);
    progress(.3);
    progress(1);
    complete();
    await done;
    await Promise.resolve();
    expect(starts).toBe(1);
    expect(events).toEqual([undefined,{kind:'cloud'},{kind:'downloading',percent:0},
      {kind:'downloading',percent:50},{kind:'downloading',percent:100},undefined]);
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

test('visible and remounted badges share status until the target is invalidated', async () => {
  const target = {kind:'book', id:'sync3:cached'} as const;
  let reads = 0;
  let finish!: (status: 'offline' | 'cloud') => void;
  bindOfflineDownloads({
    status: () => { reads++; return new Promise(resolve => { finish = resolve; }); },
    download: async () => {},
  });
  const states: (OfflineBadgeState | undefined)[] = [];
  const receive = (state?: OfflineBadgeState) => states.push(state);
  const off1 = observeOfflineTarget(target,receive);
  const off2 = observeOfflineTarget(target,receive);
  try {
    expect(reads).toBe(1);
    finish('cloud');
    await Promise.resolve();
    off1();
    const remount = observeOfflineTarget(target,receive);
    try {
      expect(states.at(-1)).toEqual({kind:'cloud'});
      expect(reads).toBe(1);
      invalidateOfflineStatus(target);
      expect(reads).toBe(2);
      finish('offline');
      await Promise.resolve();
      expect(states.at(-1)).toBeUndefined();
    } finally { remount(); }
  } finally { off1(); off2(); bindOfflineDownloads(undefined); }
});

test('deferred observation uses cached status synchronously and skips bridge status queries while scrolling', async () => {
  const cachedTarget = {kind:'article', id:'cached-row'} as const;
  const coldTarget = {kind:'article', id:'cold-row'} as const;
  let reads = 0;
  bindOfflineDownloads({
    status: async () => { reads++; return 'cloud'; },
    download: async () => {},
  });
  const warmStates: (OfflineBadgeState | undefined)[] = [];
  const offWarm = observeOfflineTarget(cachedTarget, state => warmStates.push(state));
  await Promise.resolve();
  offWarm();
  expect(reads).toBe(1);

  const cachedDuringScroll: (OfflineBadgeState | undefined)[] = [];
  const coldDuringScroll: (OfflineBadgeState | undefined)[] = [];
  const offCached = observeOfflineTarget(cachedTarget, state => cachedDuringScroll.push(state), {deferQuery: true});
  const offCold = observeOfflineTarget(coldTarget, state => coldDuringScroll.push(state), {deferQuery: true});
  try {
    expect(cachedDuringScroll).toEqual([{kind:'cloud'}]);
    expect(coldDuringScroll).toEqual([undefined]);
    expect(reads).toBe(1);
  } finally {
    offCached();
    offCold();
  }

  const coldAfterSettle: (OfflineBadgeState | undefined)[] = [];
  const offSettled = observeOfflineTarget(coldTarget, state => coldAfterSettle.push(state), {deferQuery: false});
  try {
    await Promise.resolve();
    expect(reads).toBe(2);
    expect(coldAfterSettle.at(-1)).toEqual({kind:'cloud'});
  } finally {
    offSettled();
    bindOfflineDownloads(undefined);
  }
});
