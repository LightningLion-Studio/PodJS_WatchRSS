import { afterEach, expect, mock, test } from 'bun:test';
import { plugin } from 'bun';
import { createRequire } from 'node:module';
import * as solid from 'solid-js';
const { createMemo, createRenderEffect, createRoot, mergeProps, createComponent } = solid;
mock.module(Bun.resolveSync('solid-js', Bun.resolveSync('@podjs/framework/navigation', import.meta.dir)), () => solid);
const require = createRequire(import.meta.url), { transformSync } = require('@babel/core');
plugin({ name: 'bili-favorites', setup(builder) {
  builder.onLoad({ filter: /\/ui\/bili\/index\.tsx$/ }, async args => ({ contents: transformSync(await Bun.file(args.path).text(), {
    filename: args.path, babelrc: false, configFile: false, presets: [[require('babel-preset-solid'), { generate: 'universal', moduleName: '@pocketjs/framework/renderer' }], [require('@babel/preset-typescript'), { isTSX: true, allExtensions: true }]],
  }).code, loader: 'js' }));
} });
type Node = { props: any };
const element = (props: any): Node => ({ props });
mock.module('@pocketjs/framework/renderer', () => ({ createComponent, mergeProps, memo: createMemo, effect: createRenderEffect }));
mock.module('@pocketjs/framework/components', () => ({ FocusScope: element, View: element, Text: element, Image: element }));
const hostExports = { ...await import('@pocketjs/framework/host') };
mock.module('@pocketjs/framework/host', () => ({ ...hostExports, getOps: () => ({ measureText: (text: string) => Array.from(text).length * 12 }) }));
const memory = new Map<string, unknown>();
const realWatch = await import('@podjs/framework/watch');
mock.module('@podjs/framework/watch', () => ({ ...realWatch, getDisplayMetrics: () => ({ shape: 'round', logicalWidth: 233, logicalHeight: 233, physicalWidth: 466, physicalHeight: 466 }),
  kv: { get: (key: string) => memory.get(key), set: (key: string, value: unknown) => { memory.set(key, value); }, delete: (key: string) => { memory.delete(key); } } }));
mock.module('@podjs/framework/services', () => ({ delay: () => ({ result: Promise.resolve(), cancel() {} }), hostOperation: () => ({ result: Promise.resolve(), cancel() {} }) }));
let scroll: any; const lists: any[] = [];
mock.module('../src/ui/ScrollEntries.tsx', () => ({ ScrollEntries: (props: any) => { scroll = props; lists.push(props); props.ref?.({ scroller: { id: 'scroller' } }); return element({ get children() { return props.entries.map((entry: any) => entry.render()); } }); } }));
mock.module('../src/ui/ReaderBackground.tsx', () => ({ ReaderBackground: () => null, useReaderBackgrounds: () => () => undefined }));
for (const [path, name] of [
  ['bili/CommentScreen', 'CommentScreen'], ['bili/BiliSideMenu', 'BiliSideMenu'], ['RemoteImage', 'RemoteImage'], ['SwipeCard', 'SwipeCard'], ['MediaReaderDetail', 'MediaReaderDetail'],
  ['SafeQrScreen', 'SafeQrScreen'], ['AutoScrollSettingsScreen', 'WatchSwitch'], ['DeleteConfirmDialog', 'DeleteConfirmDialog'],
  ['DownloadPhoneAppDialog', 'DownloadPhoneAppDialog'], ['WatchProgressIndicator', 'WatchProgressIndicator'], ['ShareQrScreen', 'ShareQrScreen'],
]) mock.module(`../src/ui/${path}.tsx`, () => ({ [name!]: () => null }));
const { BiliScreen } = await import('../src/ui/bili/index.tsx');
const { FAVORITE_FOLDER_KEY } = await import('../src/bili/favorites.ts');

const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach(stop => stop()); memory.clear(); lists.length = 0; });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); };
function nodes(root: any): Node[] {
  if (typeof root === 'function') return nodes(root()); if (Array.isArray(root)) return root.flatMap(nodes);
  if (!root || typeof root !== 'object' || !root.props) return [];
  return [root, ...nodes(root.props.children)];
}
const strings = (value: any): string[] => typeof value === 'function' ? strings(value()) : Array.isArray(value) ? value.flatMap(strings) : typeof value === 'string' || typeof value === 'number' ? [String(value)] : [];
const text = (root: any) => nodes(root).flatMap(node => strings(node.props.children)).join('\n');
const byLabel = (root: any, label: string | RegExp) => nodes(root).find(node => typeof label === 'string' ? node.props.accessibilityLabel === label : label.test(node.props.accessibilityLabel ?? ''));
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }
type Page = { hasMore: boolean; medias: { aid: number; bvid?: string; title: string }[] };
const page = (titles: string[], hasMore = false): Page => ({ hasMore, medias: titles.map((title, index) => ({ aid: title.length * 1000 + index + title.charCodeAt(title.length - 1), bvid: `BV${title}`, title })) });
const folders3 = [{ id: 101, title: '默认收藏夹', mediaCount: 2 }, { id: 202, title: '学习资料'.repeat(4), mediaCount: 30 }, { id: 303, title: '空夹', mediaCount: 0 }];

function mount(client: Record<string, unknown>) {
  const refs: any[] = [], navigated: any[] = [];
  const full = { getSession: async () => ({ cookies: { SESSDATA: 's', bili_jct: 'c', DedeUserID: '42' }, updatedAt: 1 }), ...client };
  const root = createRoot(stop => { stops.push(stop); return BiliScreen({ width: 233, height: 233, route: { name: 'favorites' }, client: full as never, onNavigate: route => navigated.push(route), onBack() {}, ref: value => refs.push(value) }); });
  return { root, refs, navigated, back: () => refs.at(-1)?.onRootBack?.() };
}

test('opens the first folder at once and shows its name, count and the switch hint', async () => {
  const requests: string[] = [];
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId, page: pn }: any) => { requests.push(`${mediaId}:${pn}`); return page(['默认一', '默认二']); } });
  await flush();
  expect(requests).toEqual(['101:1']);
  const copy = text(f.root); expect(copy).toContain('默认收藏夹'); expect(copy).toContain('2 个视频 · 点按切换'); expect(copy).toContain('▼'); expect(copy).toContain('默认一');
  expect(byLabel(f.root, '切换收藏夹，当前：默认收藏夹')?.props.focusable).toBe(true);
  expect(memory.has(FAVORITE_FOLDER_KEY)).toBe(false);
});

test('switcher lists every folder with counts and current mark; picking one resets paging to page one', async () => {
  const requests: string[] = [];
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId, page: pn }: any) => { requests.push(`${mediaId}:${pn}`); return mediaId === 101 ? page(pn === 1 ? ['默认一'] : ['默认二'], pn === 1) : page(['学习一']); } });
  await flush();
  scroll.onSettledRange(0, scroll.entries.length - 1); await flush();
  expect(requests).toEqual(['101:1', '101:2']); expect(text(f.root)).toContain('默认二');
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  const picker = text(f.root);
  expect(picker).toContain('选择收藏夹'); expect(picker).toContain('共 3 个'); expect(picker).toContain('2 个视频 · 当前'); expect(picker).toContain('30 个视频'); expect(picker).toContain('0 个视频');
  expect(byLabel(f.root, '默认收藏夹，2 个视频，当前收藏夹')).toBeDefined();
  const long = byLabel(f.root, `${'学习资料'.repeat(4)}，30 个视频`)!; expect(text(long)).toContain('…');
  long.props.onPress(); await flush();
  expect(requests).toEqual(['101:1', '101:2', '202:1']);
  const copy = text(f.root); expect(copy).toContain('学习一'); expect(copy).not.toContain('默认一'); expect(copy).not.toContain('默认二'); expect(copy).toContain('30 个视频 · 点按切换');
  expect(memory.get(FAVORITE_FOLDER_KEY)).toEqual({ account: 'mid:42', mediaId: 202 });
  expect(f.refs.at(-1)?.scroller).toBeDefined();
});

test('a slow response from the previous folder cannot overwrite the newly selected folder', async () => {
  const slow = deferred<Page>();
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: ({ mediaId }: any) => mediaId === 101 ? slow.promise : Promise.resolve(page(['学习一'])) });
  await flush();
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  byLabel(f.root, /^学习资料/)!.props.onPress(); await flush();
  slow.resolve(page(['过期默认'])); await flush();
  expect(text(f.root)).toContain('学习一'); expect(text(f.root)).not.toContain('过期默认');
});

test('back closes the switcher first; closing keeps the loaded pages without reloading', async () => {
  const requests: string[] = [];
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId, page: pn }: any) => { requests.push(`${mediaId}:${pn}`); return page([pn === 1 ? '默认一' : '默认二'], pn === 1); } });
  await flush();
  const list = scroll, firstCard = list.entries[1]; list.onSettledRange(0, list.entries.length - 1); await flush();
  expect(list.entries[1]).toBe(firstCard); expect(list.reuseEntries).toBe(true);
  expect(f.back()).toBe(false);
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  expect(text(f.root)).toContain('选择收藏夹'); expect(list.inputActive()).toBe(false); expect(scroll).not.toBe(list);
  expect(f.back()).toBe(true); await flush(); expect(text(f.root)).not.toContain('选择收藏夹'); expect(f.back()).toBe(false);
  expect(list.inputActive()).toBe(true); expect(requests).toEqual(['101:1', '101:2']); expect(text(f.root)).toContain('默认二');
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  byLabel(f.root, /当前收藏夹$/)!.props.onPress(); await flush(); expect(text(f.root)).not.toContain('选择收藏夹');
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  byLabel(f.root, '关闭')!.props.onPress(); await flush(); expect(text(f.root)).not.toContain('选择收藏夹');
  expect(requests).toEqual(['101:1', '101:2']);
});

test('the remembered folder reopens; a deleted remembered folder falls back to the first one', async () => {
  memory.set(FAVORITE_FOLDER_KEY, { account: 'mid:42', mediaId: 303 });
  const requests: number[] = [];
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId }: any) => { requests.push(mediaId); return page([]); } });
  await flush();
  expect(requests).toEqual([303]); const copy = text(f.root); expect(copy).toContain('空夹'); expect(copy).toContain('收藏夹为空'); expect(copy).toContain('点按标题切换其他收藏夹');
  stops.splice(0).forEach(stop => stop());
  memory.set(FAVORITE_FOLDER_KEY, { account: 'mid:42', mediaId: 999 });
  const g = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId }: any) => { requests.push(mediaId); return page(['默认一']); } });
  await flush(); expect(requests).toEqual([303, 101]); expect(text(g.root)).toContain('默认一'); expect(memory.has(FAVORITE_FOLDER_KEY)).toBe(false);
});

test('a single folder has no switcher; zero folders show the empty state', async () => {
  const f = mount({ favoriteFolders: async () => [{ id: 5, title: '唯一', mediaCount: 1 }], favoriteResources: async () => page(['唯一视频']) });
  await flush();
  expect(text(f.root)).toContain('1 个视频 · 下拉刷新'); expect(text(f.root)).not.toContain('▼'); expect(byLabel(f.root, /^切换收藏夹/)).toBeUndefined();
  stops.splice(0).forEach(stop => stop());
  let resources = 0;
  const g = mount({ favoriteFolders: async () => [], favoriteResources: async () => { resources++; return page([]); } });
  await flush();
  expect(text(g.root)).toContain('暂无收藏夹'); expect(resources).toBe(0);
});

test('folder list failure shows the error and 重试 loads again; pull refresh reloads folders and the current page', async () => {
  let fail = true, folderCalls = 0; const requests: string[] = [];
  const f = mount({ favoriteFolders: async () => { folderCalls++; if (fail) throw Error('网络不可用'); return folders3.slice(0, 2); }, favoriteResources: async ({ mediaId, page: pn }: any) => { requests.push(`${mediaId}:${pn}`); return page([`第${requests.length}次`]); } });
  await flush();
  expect(text(f.root)).toContain('加载失败'); expect(text(f.root)).toContain('网络不可用'); expect(requests).toEqual([]);
  fail = false; byLabel(f.root, '重试')!.props.onPress(); await flush();
  expect(folderCalls).toBe(2); expect(requests).toEqual(['101:1']); expect(text(f.root)).toContain('第1次');
  scroll.onRefresh(); await flush();
  expect(folderCalls).toBe(3); expect(requests).toEqual(['101:1', '101:1']); expect(text(f.root)).toContain('第2次'); expect(text(f.root)).not.toContain('第1次');
});

test('a failed folder refresh inside the switcher keeps the list and offers 重试', async () => {
  let fail = false;
  const f = mount({ favoriteFolders: async () => { if (fail) throw Error('超时'); return folders3; }, favoriteResources: async () => page(['默认一']) });
  await flush();
  fail = true; scroll.onRefresh(); await flush();
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush();
  const copy = text(f.root); expect(copy).toContain('收藏夹列表加载失败: 超时'); expect(copy).toContain('共 3 个');
  fail = false; byLabel(f.root, '重试')!.props.onPress(); await flush();
  expect(text(f.root)).not.toContain('收藏夹列表加载失败');
});

test('opening a video from the switched folder navigates to detail', async () => {
  const f = mount({ favoriteFolders: async () => folders3, favoriteResources: async ({ mediaId }: any) => mediaId === 202 ? { hasMore: false, medias: [{ aid: 77, bvid: 'BV77', cid: 8, title: '学习一' }] } : page([]) });
  await flush();
  byLabel(f.root, /^切换收藏夹/)!.props.onPress(); await flush(); byLabel(f.root, /^学习资料/)!.props.onPress(); await flush();
  byLabel(f.root, '视频：学习一')!.props.onPress();
  expect(f.navigated).toEqual([{ name: 'detail', aid: 77, bvid: 'BV77', cid: 8 }]);
});
