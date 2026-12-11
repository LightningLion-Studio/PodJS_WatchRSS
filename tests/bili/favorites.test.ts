import { describe, expect, test } from 'bun:test';
import { createBiliClient, type BiliFavoriteFolder, type BiliHttpRequest, type BiliHttpResponse, type BiliSecureStore, type BiliSession, type BiliTransport } from '../../src/bili/index.ts';
import { BiliFavoriteFolderMemory, BiliFavoriteFolders, FAVORITE_FOLDER_KEY, chooseFavoriteFolder, favoriteAccount, favoriteFolderCount, favoriteFolderId, favoriteFolderTitle, usableFavoriteFolders, type FavoriteFolderStore } from '../../src/bili/favorites.ts';
import { favoritePager } from '../../src/bili/browse.ts';
import { clearBiliLogoutData } from '../../src/media/logout.ts';

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const response = (data: unknown): BiliHttpResponse => ({ status: 200, headers: {}, body: bytes({ code: 0, message: 'ok', data }) });
class Secure implements BiliSecureStore { values = new Map<string, string>(); async get(k: string) { return this.values.get(k) ?? null; } async set(k: string, v: string) { this.values.set(k, v); } async delete(k: string) { this.values.delete(k); } }
class Queue implements BiliTransport { requests: BiliHttpRequest[] = []; constructor(private responses: BiliHttpResponse[]) {} async request(r: BiliHttpRequest) { this.requests.push(r); const value = this.responses.shift(); if (!value) throw new Error('unexpected request'); return value; } }
class Store implements FavoriteFolderStore { values = new Map<string, unknown>(); get<T>(k: string) { return this.values.get(k) as T | undefined; } set<T>(k: string, v: T) { this.values.set(k, v); } delete(k: string) { this.values.delete(k); } }
const session = (mid: string): BiliSession => ({ cookies: { SESSDATA: 's', bili_jct: 'c', DedeUserID: mid }, updatedAt: 1 });
const folder = (id: number, title = `夹${id}`, mediaCount = id): BiliFavoriteFolder => ({ id, title, mediaCount });
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }

describe('favorite folder API contract', () => {
  test('favoriteFolders sends up_mid from the session and parses every switcher field', async () => {
    const secure = new Secure(); secure.values.set('watchrss.bili.session.v1', JSON.stringify(session('42')));
    const transport = new Queue([response({ count: 2, list: [{ id: 1001, fid: 10, mid: 42, title: '默认收藏夹', media_count: 3, attr: 0, fav_state: 0 }, { id: '2002', fid: '20', mid: '42', title: '学习', media_count: '0', attr: 22, fav_state: 1 }] })]);
    const folders = await createBiliClient({ transport, secureStore: secure }).favoriteFolders();
    expect(transport.requests[0]!.url).toContain('/x/v3/fav/folder/created/list-all');
    expect(transport.requests[0]!.url).toContain('up_mid=42');
    expect(folders).toEqual([{ id: 1001, fid: 10, mid: 42, title: '默认收藏夹', mediaCount: 3, attr: 0, favState: 0 }, { id: 2002, fid: 20, mid: 42, title: '学习', mediaCount: 0, attr: 22, favState: 1 }]);
  });
  test('an account without folders (null list or null data) yields an empty array', async () => {
    const secure = new Secure(); secure.values.set('watchrss.bili.session.v1', JSON.stringify(session('42')));
    const client = createBiliClient({ transport: new Queue([response({ count: 0, list: null }), response(null)]), secureStore: secure });
    expect(await client.favoriteFolders()).toEqual([]);
    expect(await client.favoriteFolders()).toEqual([]);
  });
  test('favoriteResources pages one folder by media_id and reports has_more', async () => {
    const transport = new Queue([response({ info: { id: 2002, title: '学习' }, has_more: true, medias: [{ id: 7, bvid: 'BV7', title: 'v7', upper: { mid: 1, name: 'UP' }, duration: 61, fav_time: 9 }] })]);
    const page = await createBiliClient({ transport }).favoriteResources({ mediaId: 2002, page: 2 });
    expect(transport.requests[0]!.url).toContain('media_id=2002'); expect(transport.requests[0]!.url).toContain('pn=2');
    expect(page.mediaId).toBe(2002); expect(page.hasMore).toBe(true); expect(page.medias[0]).toMatchObject({ aid: 7, bvid: 'BV7', owner: { name: 'UP' }, favTime: 9 });
  });
});

describe('favorite folder helpers', () => {
  test('media id prefers id, falls back to fid and rejects unusable values', () => {
    expect(favoriteFolderId({ id: 5, fid: 1 })).toBe(5); expect(favoriteFolderId({ fid: 1 })).toBe(1);
    for (const value of [{}, { id: 0 }, { id: -1 }, { id: Number.NaN }, { id: 1.5 }]) expect(favoriteFolderId(value)).toBeUndefined();
    expect(usableFavoriteFolders([{ id: 1 }, { title: 'broken' }, { id: 1, title: 'dup' }, { fid: 2 }])).toEqual([{ id: 1 }, { fid: 2 }]);
    expect(usableFavoriteFolders(null)).toEqual([]);
  });
  test('labels: blank title and invalid counts', () => {
    expect(favoriteFolderTitle({ title: '  ' })).toBe('未命名收藏夹'); expect(favoriteFolderTitle({ title: ' 学习 ' })).toBe('学习');
    expect(favoriteFolderCount({ mediaCount: 3 })).toBe(3); expect(favoriteFolderCount({ mediaCount: -1 })).toBeUndefined(); expect(favoriteFolderCount({})).toBeUndefined();
  });
  test('selection prefers the first existing preference, otherwise the first folder', () => {
    const folders = [folder(1), folder(2), folder(3)];
    expect(chooseFavoriteFolder(folders, 3, 2)).toBe(3); expect(chooseFavoriteFolder(folders, 9, 2)).toBe(2); expect(chooseFavoriteFolder(folders, undefined, 9)).toBe(1); expect(chooseFavoriteFolder([], 1)).toBeUndefined();
  });
  test('memory is scoped to the account and forget removes it', () => {
    const store = new Store(), memory = new BiliFavoriteFolderMemory(store);
    memory.remember('mid:1', 7); expect(memory.read('mid:1')).toBe(7); expect(memory.read('mid:2')).toBeUndefined();
    store.set(FAVORITE_FOLDER_KEY, { account: 'mid:1', mediaId: 'x' }); expect(memory.read('mid:1')).toBeUndefined();
    memory.forget(); expect(store.values.has(FAVORITE_FOLDER_KEY)).toBe(false);
    expect(favoriteAccount(session(' 9 '))).toBe('mid:9'); expect(favoriteAccount(null)).toBe('anonymous');
  });
});

describe('BiliFavoriteFolders selection', () => {
  const client = (mid: () => string, folders: () => Promise<BiliFavoriteFolder[]>) => ({ getSession: async () => session(mid()), favoriteFolders: folders });
  test('first load opens the first folder and does not write memory', async () => {
    const store = new Store(), states: unknown[] = [];
    const ctrl = new BiliFavoriteFolders(client(() => '1', async () => [folder(1), folder(2)]), store, s => states.push(s));
    await ctrl.load();
    expect(ctrl.state).toMatchObject({ selected: 1, loading: false, loaded: true }); expect(ctrl.selectedFolder?.title).toBe('夹1');
    expect(store.values.size).toBe(0); expect(states.length).toBeGreaterThanOrEqual(2);
  });
  test('select remembers per account; a later screen reopens the remembered folder', async () => {
    const store = new Store(), api = client(() => '1', async () => [folder(1), folder(2), folder(3)]);
    const first = new BiliFavoriteFolders(api, store); await first.load();
    expect(first.select(3)).toBe(true); expect(first.state.selected).toBe(3); expect(first.select(99)).toBe(false); expect(first.state.selected).toBe(3);
    expect(store.values.get(FAVORITE_FOLDER_KEY)).toEqual({ account: 'mid:1', mediaId: 3 });
    const second = new BiliFavoriteFolders(api, store); await second.load(); expect(second.state.selected).toBe(3);
  });
  test('a deleted remembered folder falls back to the first folder and is forgotten', async () => {
    const store = new Store(); store.set(FAVORITE_FOLDER_KEY, { account: 'mid:1', mediaId: 3 });
    const ctrl = new BiliFavoriteFolders(client(() => '1', async () => [folder(1), folder(2)]), store); await ctrl.load();
    expect(ctrl.state.selected).toBe(1); expect(store.values.has(FAVORITE_FOLDER_KEY)).toBe(false);
  });
  test('another account ignores the remembered folder; account switch drops the old selection', async () => {
    const store = new Store(); store.set(FAVORITE_FOLDER_KEY, { account: 'mid:1', mediaId: 2 });
    let mid = '2';
    const ctrl = new BiliFavoriteFolders(client(() => mid, async () => [folder(1), folder(2)]), store); await ctrl.load();
    expect(ctrl.state.selected).toBe(1);
    expect(store.values.get(FAVORITE_FOLDER_KEY)).toEqual({ account: 'mid:1', mediaId: 2 });
    ctrl.select(2); expect(store.values.get(FAVORITE_FOLDER_KEY)).toEqual({ account: 'mid:2', mediaId: 2 });
    mid = '3'; await ctrl.load(); expect(ctrl.state.selected).toBe(1);
  });
  test('refresh keeps the current folder while it exists and falls back when it is deleted', async () => {
    let list = [folder(1), folder(2), folder(3)];
    const ctrl = new BiliFavoriteFolders(client(() => '1', async () => list), new Store()); await ctrl.load(); ctrl.select(2);
    list = [folder(1), folder(2, '改名', 8)]; await ctrl.load(); expect(ctrl.state.selected).toBe(2); expect(ctrl.selectedFolder).toEqual(folder(2, '改名', 8));
    list = [folder(4), folder(1)]; await ctrl.load(); expect(ctrl.state.selected).toBe(4);
  });
  test('single folder, zero folders and unusable folders', async () => {
    let list: BiliFavoriteFolder[] = [folder(5)];
    const ctrl = new BiliFavoriteFolders(client(() => '1', async () => list), new Store()); await ctrl.load();
    expect(ctrl.state.folders).toHaveLength(1); expect(ctrl.state.selected).toBe(5);
    list = []; await ctrl.load(); expect(ctrl.state).toMatchObject({ folders: [], selected: undefined, loaded: true, loading: false });
    list = [{ title: 'no id' }]; await ctrl.load(); expect(ctrl.state.folders).toEqual([]); expect(ctrl.select(0)).toBe(false);
  });
  test('errors are reported, retry recovers, and a failed refresh keeps the loaded folders', async () => {
    let fail = true;
    const ctrl = new BiliFavoriteFolders(client(() => '1', async () => { if (fail) throw Error('offline'); return [folder(1), folder(2)]; }), new Store());
    await ctrl.load(); expect(ctrl.state).toMatchObject({ loading: false, loaded: false, folders: [] }); expect(String(ctrl.state.error)).toContain('offline');
    fail = false; await ctrl.load(); expect(ctrl.state.error).toBeUndefined(); expect(ctrl.state.selected).toBe(1); ctrl.select(2);
    fail = true; await ctrl.load(); expect(ctrl.state.folders).toHaveLength(2); expect(ctrl.state.selected).toBe(2); expect(ctrl.state.error).toBeDefined();
  });
  test('an older in-flight load cannot overwrite a newer one; dispose drops responses', async () => {
    const pending = [deferred<BiliFavoriteFolder[]>(), deferred<BiliFavoriteFolder[]>()]; let call = 0;
    const ctrl = new BiliFavoriteFolders(client(() => '1', () => pending[call++]!.promise), new Store());
    const older = ctrl.load(); await settle(); const newer = ctrl.load(); await settle();
    pending[1]!.resolve([folder(2)]); await newer; pending[0]!.resolve([folder(1)]); await older;
    expect(ctrl.state.selected).toBe(2); expect(ctrl.state.folders).toEqual([folder(2)]);
    const late = deferred<BiliFavoriteFolder[]>(), other = new BiliFavoriteFolders(client(() => "1", () => late.promise), new Store());
    const run = other.load(); other.dispose(); late.resolve([folder(1)]); await run; expect(other.state.loaded).toBe(false); expect(other.select(1)).toBe(false);
  });
});

describe('switching folders resets paging', () => {
  test('a new pager starts at page one of the target folder; the disposed pager ignores its response', async () => {
    const requests: string[] = [], waiting = new Map<string, ReturnType<typeof deferred<{ hasMore: boolean; medias: { aid: number; title: string }[] }>>>();
    const api = { favoriteResources: ({ mediaId, page }: { mediaId: number; page?: number }) => { const key = `${mediaId}:${page}`; requests.push(key); const d = deferred<{ hasMore: boolean; medias: { aid: number; title: string }[] }>(); waiting.set(key, d); return d.promise; } };
    const a = favoritePager(api, 1); void a.refresh(); await settle(); waiting.get('1:1')!.resolve({ hasMore: true, medias: [{ aid: 1, title: 'A1' }] }); await settle();
    void a.loadMore(); await settle(); a.dispose();
    const b = favoritePager(api, 2); void b.refresh(); await settle();
    waiting.get('1:2')!.resolve({ hasMore: false, medias: [{ aid: 2, title: 'A2' }] }); waiting.get('2:1')!.resolve({ hasMore: false, medias: [{ aid: 3, title: 'B1' }] }); await settle();
    expect(requests).toEqual(['1:1', '1:2', '2:1']); expect(a.state.items.map(v => v.title)).toEqual(['A1']); expect(b.state.items.map(v => v.title)).toEqual(['B1']); expect(b.state.canLoadMore).toBe(false);
  });
});

test('logout clears the remembered favorite folder', async () => {
  const store = new Store(); store.set(FAVORITE_FOLDER_KEY, { account: 'mid:1', mediaId: 2 }); store.set('watchrss.bili.search-history.v1', ['q']);
  await clearBiliLogoutData(store, { async clearBucket() {} });
  expect(store.values.has(FAVORITE_FOLDER_KEY)).toBe(false); expect(store.values.has('watchrss.bili.search-history.v1')).toBe(true);
});
