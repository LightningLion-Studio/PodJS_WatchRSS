import { afterEach, expect, mock, test } from 'bun:test';
import { plugin } from 'bun';
import { createRequire } from 'node:module';
import { createComponent, createMemo, createRenderEffect, createRoot, mergeProps } from 'solid-js';
import type { RouteEntry } from '../src/ui/routes/types.ts';
import type { BiliScreenProps } from '../src/ui/bili/index.tsx';
const require = createRequire(import.meta.url), { transformSync } = require('@babel/core');
plugin({ name: 'bili-preview-routes', setup(builder) {
  builder.onLoad({ filter: /\/ui\/routes\/media\.tsx$/ }, async args => ({ contents: transformSync(await Bun.file(args.path).text(), {
    filename: args.path, babelrc: false, configFile: false, presets: [
      [require('babel-preset-solid'), { generate: 'universal', moduleName: '@pocketjs/framework/renderer' }],
      [require('@babel/preset-typescript'), { isTSX: true, allExtensions: true }],
    ],
  }).code, loader: 'js' }));
} });
mock.module('@pocketjs/framework/renderer', () => ({ createComponent, mergeProps, memo: createMemo, effect: createRenderEffect }));
let player: any;
mock.module('../src/ui/VideoPlayerScreen.tsx', () => ({ VideoPlayerScreen: (props: any) => { player = props; return null; } }));
let biliProps: BiliScreenProps | undefined;
mock.module('../src/ui/bili/index.tsx', () => ({ BiliScreen: (props: BiliScreenProps) => { biliProps=props; return null; } }));
mock.module('../src/ui/douyin/index.tsx', () => ({ DouyinScreen: () => null }));
mock.module('../src/ui/PlatformNotice.tsx', () => ({ PendingDisclosure: () => null }));
const values = new Map<string, any>();
mock.module('@podjs/framework/watch', () => ({ kv: { get: (key: string) => values.get(key), set: (key: string, value: any) => values.set(key, value), delete: (key: string) => values.delete(key) }, lifecycle: () => 'active' }));
mock.module('@podjs/framework/services', () => ({ video: { captureBackdrop: async () => {}, stop: async () => {} }, videoSessions: {}, browserAuth: {}, hostOperation() {}, secureStorage: {}, delay() { throw Error('unexpected Bili fixture timer'); }, onNetworkChange() { throw Error('unexpected Bili fixture network subscription'); } }));
mock.module('@pocketjs/framework/lifecycle', () => ({ onFrame() {} }));
mock.module('../src/cache/host.ts', () => ({ managedCache: {} }));
mock.module('../src/debug/douyin-host.ts', () => ({ douyinDebug: {} }));
let resolveRemote: () => Promise<any>, lookup: () => Promise<any>, reports = 0;
mock.module('../src/media-services.ts', () => ({
  douyinPreload:{lookup:async()=>undefined,invalidate:async()=>{},start(){},stop(){},allowBluetooth(){}},
  biliClient: { detail:async()=>{throw Error('offline_detail');}, getSession: async () => ({ cookies: { SESSDATA: 'fixture' } }), resolvePlayback: () => resolveRemote(), reportHistory: async () => { reports++; } },
  biliPreviewCache: { lookup: () => lookup() }, douyinClient: {}, douyinStock: {}, loadLocalBiliDetail: async () => undefined,
}));
const { createMediaRouteController } = await import('../src/ui/routes/media-controller.ts');
const { MediaRoutes } = await import('../src/ui/routes/media.tsx');
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach(stop => stop()); values.clear(); biliProps=undefined; });
function fixture() {
  let entry: RouteEntry = { page: 'home' }, source: any;
  const errors: string[] = [];
  const controller = createRoot(stop => { stops.push(stop); return createMediaRouteController({
    services: {} as never, current: () => entry, motion: { phase: 'idle' }, busy: () => false,
    setBusy: () => false, setError: (value: string) => { errors.push(value); return value; }, settings: () => ({}),
    playingSource: () => source, setPlayingSource: (value: any) => source = value, channels: () => [], setChannels: (v: any) => v,
    setOriginalModes: (v: any) => v, setStack: (v: any) => v, popPage: () => false,
    setPage: (page: RouteEntry['page'], data?: Partial<RouteEntry>) => { entry = { page, ...data }; },
  } as never); });
  return { controller, errors, get entry() { return entry; }, navigate() { entry = { page: 'settings' }; }, render() {
    createRoot(stop => { stops.push(stop); return MediaRoutes({ entry, page: () => 'video', active: () => true,
      playingSource: () => source, setError: (value: string) => errors.push(value), douyinReady() {},
    } as never); });
    return player;
  } };
}
const route = { name: 'player' as const, aid: 7, bvid: 'BVfixture', cid: 19, title: 'fixture' };
const local = { path: 'managed-cache/bili-preview/' + 'a'.repeat(64) + '.mp4', cid: 19 };
const remote = { acceptQuality: [], acceptDescription: [], durl: [{ url: 'https://fixture.invalid/primary', backupUrl: ['https://fixture.invalid/backup'] }] };
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

test('offline production controller opens checked local path without Cookie and leaves full-video resume intact', async () => {
  reports = 0; resolveRemote = async () => { throw Error('offline'); }; lookup = async () => local;
  const previous = JSON.stringify([{ aid: 7, bvid: route.bvid, cid: 19, positionMs: 3000000, durationMs: 3600000, updatedAt: 1 }]);
  values.set('watchrss.bili.playback-progress.v1', previous);
  const f = fixture(); await f.controller.biliNavigate(route);
  expect(f.entry.page).toBe('video'); expect(f.entry.playback).toMatchObject({ url: local.path, type: 'video/mp4', headers: {}, resumePositionMs: 0 });
  const props = f.render(); props.onProgress(1000, 1800000); props.onCheckpoint('ready', 1000, 1800000); props.onCheckpoint('ended', 1800000, 1800000); await flush();
  expect(values.get('watchrss.bili.playback-progress.v1')).toBe(previous); expect(reports).toBe(0); expect(f.errors.filter(Boolean)).toEqual([]);
});

test('production player failure callback advances backup, then local once, and clears all remote source fields', async () => {
  let resolutions = 0;
  resolveRemote = async () => { if (++resolutions > 1) throw Error('offline'); return remote; }; lookup = async () => local;
  const f = fixture(); await f.controller.biliNavigate(route);
  expect(f.entry.playback?.url).toBe(remote.durl[0].url);
  const props = f.render(); props.onPlaybackFailure(321); await flush();
  expect(f.entry.playback).toMatchObject({ url: remote.durl[0].backupUrl[0], resumePositionMs: 321 });
  props.onPlaybackFailure(321); await flush();
  expect(f.entry.playback).toMatchObject({ url: local.path, headers: {}, type: 'video/mp4', resumePositionMs: 0 });
  expect(f.entry.playback?.audioUrl).toBeUndefined(); expect(f.entry.playback?.videoUrl).toBeUndefined();
  props.onPlaybackFailure(0); await flush();
  expect(f.errors.filter(Boolean)).toHaveLength(1); expect(resolutions).toBe(2);
});

test('late offline preview lookup cannot navigate after the owning route changed', async () => {
  resolveRemote = async () => { throw Error('offline'); };
  let started!: () => void, release!: (value: any) => void;
  const waiting = new Promise<void>(yes => started = yes);
  lookup = () => { started(); return new Promise(yes => release = yes); };
  const f = fixture(), pending = f.controller.biliNavigate(route);
  await waiting; f.navigate(); release(local); await pending;
  expect(f.entry.page).toBe('settings'); expect(f.errors.filter(Boolean)).toEqual([]);
});

test('explicit production UI retry resets exhaustion, accepts unchanged URL, and preserves position', async () => {
 let resolutions=0;
 resolveRemote=async()=>{resolutions++;return remote;};lookup=async()=>undefined;
 const f=fixture();await f.controller.biliNavigate(route);const props=f.render();
 props.onPlaybackFailure(4321);await flush();
 props.onPlaybackFailure(4321);await flush();
 props.onPlaybackFailure(4321);await flush();
 expect(f.errors.filter(Boolean)).toHaveLength(2);expect(resolutions).toBe(2);
 await props.onRetry(4321);await flush();
 expect(resolutions).toBe(3);expect(f.entry.playback).toMatchObject({url:remote.durl[0].url,resumePositionMs:4321,platform:'bili'});
});


test('saved RSS video link without CID recovers the cached page when detail lookup is offline', async () => {
  resolveRemote = async () => { throw Error('offline'); }; lookup = async () => local;
  const f = fixture();
  await f.controller.openRssVideo({title:'saved',link:'https://www.bilibili.com/video/BVfixture'} as never,'https://www.bilibili.com/video/BVfixture');
  expect(f.entry.page).toBe('video'); expect(f.entry.playback?.url).toBe(local.path);
  expect(f.entry.videoTarget).toMatchObject({kind:'bili',cid:local.cid});
});

test('a fast detail tap reports only the remote request and keeps the normal offline preview fallback', async () => {
  let calls=0, release!:(error:Error)=>void;
  const pending=new Promise<never>((_,reject)=>{release=reject;});
  resolveRemote=()=>{calls++;return pending;};lookup=async()=>local;
  const f=fixture(), seen:unknown[]=[];
  await f.controller.biliNavigate({name:'detail',aid:7,bvid:route.bvid,cid:19});
  createRoot(stop=>{
    stops.push(stop);
    return MediaRoutes({entry:f.entry,page:()=> 'bili',active:()=>true,preset:()=>undefined,
      openBili:f.controller.biliNavigate,setError:(message:string)=>f.errors.push(message),
    } as never);
  });
  expect(biliProps?.route.name).toBe('detail');
  biliProps!.onNavigate(route,(target,request)=>{seen.push(target,request);});
  await flush();
  expect(calls).toBe(1);
  expect(seen[0]).toEqual({aid:7,bvid:route.bvid,cid:19});
  expect(seen[1]).toBe(pending);
  release(Error('offline'));await flush();
  expect(f.entry.playback).toMatchObject({url:local.path,headers:{}});
  expect(calls).toBe(1);
});
