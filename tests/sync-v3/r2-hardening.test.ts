import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex, unhex} from '@podjs/framework/crypto';
import {WatchV3Books} from '../../src/sync-v3/book-reader';
import {compactTombstone, HlcClock, parseHlcMs, watchHlc} from '../../src/sync-v3/business-model';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {canonical, context, openOp, randomOp, sealOp, text, utf8} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {classifyPublishError, flushOps, resolveConflict, resolveConflictIntents, SyncV3Pull, type Intent} from '../../src/sync-v3/engine';
import {SyncV3Error, SyncV3Http, type Entity, type Op, type Status} from '../../src/sync-v3/http';
import {isOrdinalRead, mergeBookmark, mergeBookProgress, mergeChannelCursor, type BookProgress, type ChannelCursor} from '../../src/sync-v3/merge';
import {readNoteBlob, stageNoteBlob} from '../../src/sync-v3/note-body';
import {SyncV3ReaderHttp} from '../../src/sync-v3/reader-http';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {createWatchSyncV3,syncWatchV3Business} from '../../src/sync-v3/watch-runtime';
import {blobIdentity, catalogGzip, chunkSize, cid, sealManifest, sealRecord} from '../../src/sync-v3/wrc3';
import {crypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(fixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const seed = vectors['TV-01'].input;
const accountKeyV1 = unhex(seed.accountKeyHex);
const accountKeyV2 = new Uint8Array(32).fill(0x5a);
const ctx = context(crypto, seed.accountId, async v => v === 1 ? accountKeyV1 : undefined);
const libId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const baseStatus: Status = {
  protocolVersion: 3, accountId: ctx.accountId, libraryId: libId, headSeq: '10',
  retentionFloor: '1', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready',
};
const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};
const defaultConflictOptions = (copyId = 'note-copy-1') => ({
  copyId: async () => copyId,
  itemTimes: async () => ({}),
  references: async () => ({}),
});
function database(sql: Database) {
  return {
    query: async (statement: string, params: readonly unknown[] = []) =>
      sql.query(statement).all(...params as any[]) as Record<string, unknown>[],
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
}
async function makeEntity(
  c: typeof ctx,
  entityType: Entity['entityType'],
  entityId: string,
  payload: Record<string, unknown>,
  opts: {revision?: string; lastSeq?: string; hlc?: string; keyVersion?: number; deleted?: boolean} = {},
): Promise<Entity> {
  const deleted = opts.deleted ?? payload.deleted === true;
  const hlc = opts.hlc ?? watchHlc(1_735_689_600_000, 'dev_phone_01');
  const route = await randomOp(c, {entityType, entityId, hlc, keyVersion: opts.keyVersion ?? 1});
  return {
    ...await sealOp(c, route, payload),
    revision: opts.revision ?? '1',
    lastSeq: opts.lastSeq ?? '1',
    deleted,
  };
}

test('the v3 account lease caches verification only for one sync round', async () => {
  const sql = new Database();
  try {
    const db = database(sql);
    const account = {userId:ctx.accountId,backendBaseUrl:'https://sync.example',watchDeviceToken:'token'};
    let current = account, sessionReads = 0, sqlCalls = 0, cancelled = false;
    const runtime = createWatchSyncV3({
      host:async <T>(method:string,args:Record<string,unknown>)=>{
        sqlCalls++;
        if (method === 'sql.query') return await db.query(String(args.sql),args.params as unknown[]) as T;
        if (method === 'sql.transaction') return await db.transaction(args.statements as Parameters<typeof db.transaction>[0]) as T;
        throw Error('unexpected host call');
      },
      accountLease:true,
      account, deviceId:'watch',
      guard:{require(){if(cancelled)throw Error('cloud_sync_suspended');}},
      key:async ()=>accountKeyV1,
      session:async()=>{sessionReads++;return current;},
      transport:{request:async()=>{throw Error('unexpected network request');}},
    });
    await runtime.store.apply(libId,'10',[]);
    runtime.api.updates=async()=>({libraryId:libId,headSeq:'10',nextAfter:'10',hasMore:false,ops:[]});
    const status={...baseStatus,writable:false}, before=sqlCalls;
    sessionReads=0;
    await runtime.sync(status);
    expect(sqlCalls-before).toBeGreaterThan(1);
    expect(sessionReads).toBe(1);
    runtime.api.updates=async()=>{cancelled=true;return {libraryId:libId,headSeq:'10',nextAfter:'10',hasMore:false,ops:[]};};
    await expect(runtime.sync(status)).rejects.toThrow('cloud_sync_suspended');
    cancelled=false;
    current={...account,userId:'new-account'};
    const after=sqlCalls;
    await expect(runtime.sync(status)).rejects.toThrow('cloud_account_busy');
    expect(sqlCalls).toBe(after);
    expect(sessionReads).toBe(3);
  } finally {
    sql.close();
  }
});

test('WatchV3Books displays and edits existing read ranges without structuredClone', async () => {
  const sql = new Database();
  const clone = Object.getOwnPropertyDescriptor(globalThis,'structuredClone')!;
  Object.defineProperty(globalThis,'structuredClone',{...clone,value:undefined});
  try {
    const store = new WatchSyncV3Store(database(sql), 'astra-p0-2', cipher, async () => new Uint8Array());
    const bookId = 'book-ranges-1';
    const chapterCount = 5200;

    // Build catalog manifest + page 39 (ordinals 3901..4000, containing chapter 4000) and page 29 (2901..3000).
    const blobs = new Map<string, Uint8Array>();
    const totalPages = Math.ceil(chapterCount / 100);
    const catalogIdentity = await blobIdentity(ctx, 1, 'catalog', new Uint8Array(32).fill(0x11));
    const segments: {cid: string; chunkStart: number; chunkCount: number; wireBytes: number; chunkWireLens: number[]}[] = [];
    let plainTotalBytes = 0;
    const plainPages: Uint8Array[] = [];
    for (let p = 0; p < totalPages; p++) {
      const startOrd = p * 100 + 1;
      const entries = Array.from({length: 100}, (_, i) => ({
        ordinal: startOrd + i,
        title: `Ch ${startOrd + i}`,
        byteOffset: (startOrd + i - 1) * 16,
        byteLength: 16,
      }));
      const plain = encodeCatalogPage(entries, p === totalPages - 1);
      plainTotalBytes += plain.length;
      plainPages.push(plain);
    }
    const records: Uint8Array[] = [];
    for (let p = 0; p < totalPages; p++) {
      const plain = plainPages[p];
      records.push(await sealRecord(ctx, 1, catalogIdentity, p, plainTotalBytes, plain, catalogGzip(plain)));
    }
    for (let first = 0; first < totalPages; first += 8) {
      const slice = records.slice(first, first + 8);
      const totalLen = slice.reduce((sum, b) => sum + b.length, 0);
      const wire = new Uint8Array(totalLen);
      let off = 0;
      for (const b of slice) { wire.set(b, off); off += b.length; }
      const segCid = await cid(ctx, wire);
      blobs.set(segCid, wire);
      segments.push({
        cid: segCid, chunkStart: first, chunkCount: slice.length, wireBytes: wire.length,
        chunkWireLens: slice.map(b => b.length),
      });
    }
    const catalogManifestWire = await sealManifest(ctx, 1, catalogIdentity, {
      version: 3, blobKind: 'catalog', blobId: hex(catalogIdentity.id),
      chunkCount: totalPages, chunkPlainSize: chunkSize, chunksPerSegment: 8,
      compressed: true, plainSha256: 'a'.repeat(64), plainTotalBytes, segments,
    });
    const catalogCid = await cid(ctx, catalogManifestWire);
    blobs.set(catalogCid, catalogManifestWire);

    const bodyManifestCid = 'b'.repeat(64);
    const bookPayload = {bookId, title: 'Long Novel', chapterCount, bodyManifestCid, catalogCid};
    const progressPayload: BookProgress = {
      bookId, cursorHlc: watchHlc(1000, 'phone'), currentOrdinal: 4000,
      currentOffsetBytes: 0, currentProgressMicros: 0,
      readMaxOrdinal: 0, readMaxHlc: watchHlc(1000, 'phone'),
      unreadExceptions: [], extraRead: [],
      readRanges: [[3000, 5100]],
      starredOrdinals: [], deletedOrdinals: [], ordinalStamps: {},
    };
    await store.apply(libId, '2', [
      {envelope: await makeEntity(ctx, 'book', bookId, bookPayload, {revision: '1', lastSeq: '1'}), payload: bookPayload},
      {envelope: await makeEntity(ctx, 'book_progress', bookId, progressPayload as any, {revision: '1', lastSeq: '2'}), payload: progressPayload as any},
    ]);

    const api = new SyncV3ReaderHttp({
      request: async req => {
        const key = req.url.split('/blobs/')[1];
        const wire = blobs.get(key);
        const emptyHeaders: Record<string, string> = {};
        if (!wire) return {status: 404, headers: emptyHeaders, body: utf8('{}')};
        if (req.headers.Range) {
          const [start, end] = req.headers.Range.slice(6).split('-').map(Number);
          return {status: 206, headers: {'Content-Range': `bytes ${start}-${end}/${wire.length}`}, body: wire.subarray(start, end + 1)};
        }
        return {status: 200, headers: emptyHeaders, body: wire};
      },
    }, 'https://sync.example', async () => ({token: 't', deviceId: 'watch01'}));

    const memCache = new Map<string, Uint8Array>();
    const cache = {
      get: async (id: string, idx: number) => memCache.get(`${id}:${idx}`),
      has: async (id: string, idx: number) => memCache.has(`${id}:${idx}`),
      put: async (id: string, idx: number, data: Uint8Array) => { memCache.set(`${id}:${idx}`, data); },
      remove: async (id: string, idx: number) => { memCache.delete(`${id}:${idx}`); },
    };
    const reader = new WatchV3Books(
      {context: ctx, store, api},
      async () => ({} as any),
      cache,
      {} as any,
      'watch01',
      async () => {},
      () => {},
    );

    // 1. Display: chapter 2999 is unread, chapter 3000 & 4000 are read!
    const around2999 = await reader.directory(bookId, 2998, 3);
    expect(around2999.map(c => [c.title, c.read])).toEqual([
      ['Ch 2999', false],
      ['Ch 3000', true],
      ['Ch 3001', true],
    ]);
    const around4000 = await reader.directory(bookId, 3998, 3);
    expect(around4000.map(c => [c.title, c.read])).toEqual([
      ['Ch 3999', true],
      ['Ch 4000', true],
      ['Ch 4001', true],
    ]);

    await expect(reader.edit(`sync3:${bookId}:4000`, {read: true})).resolves.toBeUndefined();
    expect(await store.intent('book_progress',bookId)).toBeUndefined();

    // 2. Mark chapter 4000 unread -> must NOT be swallowed; splits readRanges and writes HLC stamp!
    await reader.edit(`sync3:${bookId}:4000`, {read: false});
    const intent1 = await store.intent('book_progress', bookId);
    expect(intent1).toBeDefined();
    const p1 = intent1!.payload as unknown as BookProgress;
    expect(p1.readRanges).toEqual([[3000, 3999], [4001, 5100]]);
    expect(p1.ordinalStamps['4000']?.read?.v).toBe(0);
    expect(p1.ordinalStamps['4000']?.read?.hlc).toBe(intent1!.hlc);
    expect(isOrdinalRead(p1, 4000)).toBe(false);

    // Re-open directory: chapter 4000 now shows unread!
    const afterUnread = await reader.directory(bookId, 3998, 3);
    expect(afterUnread.map(c => [c.title, c.read])).toEqual([
      ['Ch 3999', true],
      ['Ch 4000', false],
      ['Ch 4001', true],
    ]);

    await store.queue({...intent1!,payload:{...intent1!.payload,futureValue:1,pendingOnly:true}});
    const remoteProgress = {...progressPayload,futureValue:2};
    await store.apply(libId,'3',[{envelope:await makeEntity(ctx,'book_progress',bookId,remoteProgress,
      {revision:'2',lastSeq:'3'}),payload:remoteProgress}]);
    // 3. Mark chapter 4000 read again -> merges back to [[3000, 5100]] with strictly newer HLC!
    await reader.edit(`sync3:${bookId}:4000`, {read: true});
    const intent2 = await store.intent('book_progress', bookId);
    expect(intent2).toMatchObject({expectedVersion:'1',payload:{futureValue:2,pendingOnly:true}});
    const p2 = intent2!.payload as unknown as BookProgress;
    expect(p2.readRanges).toEqual([[3000, 5100]]);
    expect(p2.ordinalStamps['4000']?.read?.v).toBe(1);
    expect(intent2!.hlc > intent1!.hlc).toBe(true);
  } finally {
    Object.defineProperty(globalThis,'structuredClone',clone);
    sql.close();
  }
});

test('Astra P0-3: mergeBookProgress preserves explicit read HLC stamps for 3-way associativity and enforces 2048 readRanges limit', () => {
  const h01 = watchHlc(1000, 'd');
  const h02 = watchHlc(2000, 'c');
  const h03 = watchHlc(3000, 'a');
  const base = (readRanges: [number, number][], ordinalStamps: BookProgress['ordinalStamps']): BookProgress => ({
    bookId: 'book-assoc', cursorHlc: h01, currentOrdinal: 7, currentOffsetBytes: 0, currentProgressMicros: 0,
    readMaxOrdinal: 0, readMaxHlc: h01, unreadExceptions: [], extraRead: [],
    readRanges, starredOrdinals: [], deletedOrdinals: [], ordinalStamps,
  });

  // Exact Astra P0-3 counterexample: A marks ch 7 read at 03, B has no op, C marks ch 7 unread at 02.
  const A = base([[7, 7]], {7: {read: {hlc: h03, v: 1}}});
  const B = base([], {});
  const C = base([], {7: {read: {hlc: h02, v: 0}}});

  const ab_c = mergeBookProgress(mergeBookProgress(A, B), C);
  const a_bc = mergeBookProgress(A, mergeBookProgress(B, C));
  expect(ab_c.readRanges).toEqual([[7, 7]]);
  expect(a_bc.readRanges).toEqual([[7, 7]]);
  expect(canonical(ab_c)).toBe(canonical(a_bc));
  expect(ab_c.ordinalStamps['7']?.read).toEqual({hlc: h03, v: 1});

  // Verify 2048 readRanges limit throws client_state_limit.
  const tooManyA: [number, number][] = Array.from({length: 1500}, (_, i) => [i * 2 + 1, i * 2 + 1]);
  const tooManyB: [number, number][] = Array.from({length: 600}, (_, i) => [3000 + i * 2 + 1, 3000 + i * 2 + 1]);
  expect(() => mergeBookProgress(base(tooManyA, {}), base(tooManyB, {}))).toThrow('client_state_limit');
});

test('Fable N-P1-7: >8 pending intents in syncWatchV3Business loop never trigger re-bootstrap on stale status.headSeq', async () => {
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'n-p1-7', cipher, async () => new Uint8Array());
    // Seed 20 pending intents (requires 3 flushOps batches of 8, 8, 4).
    for (let i = 1; i <= 20; i++) {
      await store.queue({
        entityType: 'folder', entityId: `folder-${i}`, expectedVersion: '0',
        hlc: watchHlc(1000 + i, 'watch01'), payload: {folderId: `folder-${i}`, name: `F${i}`},
      });
    }
    let serverSeq = 5;
    let bootstrapCount = 0;
    const rows: Entity[] = [];
    const api = new SyncV3Http({
      request: async req => {
        const route = req.url.split('/v3')[1];
        const [path, query] = route.split('?');
        const json = (v: unknown) => ({status: 200, headers: {}, body: utf8(canonical(v))});
        if (path === '/bootstrap') {
          bootstrapCount++;
          return json({libraryId: libId, snapshotSeq: String(serverSeq), hasMore: false, nextCursor: null, entities: rows});
        }
        if (path === '/updates') {
          const after = Number(new URLSearchParams(query).get('after'));
          return json({
            libraryId: libId, headSeq: String(serverSeq), nextAfter: String(serverSeq),
            hasMore: false, ops: rows.filter(r => Number(r.lastSeq) > after).map(r => ({...r, seq: r.lastSeq})),
          });
        }
        if (path === '/ops') {
          const {ops} = JSON.parse(text(req.body!)) as {ops: Op[]};
          const results = ops.map(op => {
            serverSeq++;
            rows.push({...op, revision: '1', lastSeq: String(serverSeq)});
            return {opId: op.opId, status: 'applied' as const, seq: String(serverSeq), newVersion: '1'};
          });
          return json({headSeq: String(serverSeq), results});
        }
        throw Error('unexpected route ' + route);
      },
    }, 'https://sync.example', async () => ({token: 't', deviceId: 'watch01'}));

    const fakeBusiness = {
      capture: async () => ({epoch: 'e1', revision: '1'}),
      project: async () => {},
      conflicts: defaultConflictOptions(),
    } as any;

    await syncWatchV3Business(ctx, api, store, {...baseStatus, headSeq: '5'}, async () => fakeBusiness);
    // Initial empty store bootstraps ONCE; the 3 subsequent flushOps->pull iterations must NEVER re-bootstrap!
    expect(bootstrapCount).toBe(1);
    expect(await store.pending()).toEqual([]);
    expect(await store.cursor()).toEqual({libraryId: libId, after: '25'});
  } finally { sql.close(); }
});

test('Fable N-P1-6 & Astra P0-5: snapshot replace preserves quarantined entity local projection instead of deleting it', async () => {
  const sql = new Database();
  try {
    const v2Ctx = context(crypto, seed.accountId, async v => v === 2 ? accountKeyV2 : accountKeyV1);
    const store = new WatchSyncV3Store(database(sql), 'n-p1-6', cipher, async () => new Uint8Array());
    // Watch already has readable v1 of f-keep and f-removed.
    const fKeepV1 = await makeEntity(ctx, 'folder', 'f-keep', {folderId: 'f-keep', name: 'Readable V1'}, {revision: '1', lastSeq: '1'});
    const fRemoved = await makeEntity(ctx, 'folder', 'f-removed', {folderId: 'f-removed', name: 'Deleted On Server'}, {revision: '1', lastSeq: '2'});
    await store.apply(libId, '2', [
      {envelope: fKeepV1, payload: {folderId: 'f-keep', name: 'Readable V1'}},
      {envelope: fRemoved, payload: {folderId: 'f-removed', name: 'Deleted On Server'}},
    ]);

    // 410 cursor expired triggers bootstrap. Server returns f-keep encrypted with missing key v2 (quarantined) and omits f-removed.
    const fKeepV2 = await makeEntity(v2Ctx, 'folder', 'f-keep', {folderId: 'f-keep', name: 'Encrypted V2'}, {revision: '2', lastSeq: '10', keyVersion: 2});
    let updatesCalls = 0;
    const pull = new SyncV3Pull(ctx, {
      async bootstrap() {
        return {libraryId: libId, snapshotSeq: '10', hasMore: false, nextCursor: null, entities: [fKeepV2]};
      },
      async updates(after) {
        updatesCalls++;
        if (updatesCalls === 1) throw new SyncV3Error(410, 'cursor_expired');
        return {libraryId: libId, headSeq: '10', nextAfter: after, hasMore: false, ops: []};
      },
    }, store);

    await pull.pull({...baseStatus, headSeq: '10'});
    // f-removed was genuinely removed on server -> pruned.
    expect(await store.project('folder', 'f-removed')).toBeUndefined();
    // f-keep was quarantined -> its readable v1 projection MUST be preserved!
    expect((await store.project('folder', 'f-keep'))?.payload.name).toBe('Readable V1');
    expect((await store.quarantined()).map(q => q.entityId)).toEqual(['f-keep']);
  } finally { sql.close(); }
});

test('Astra P1-8 & Fable P2-h: pull page commits healthy+quarantine+HLC+cursor in ONE transaction, and keyRingVersion persists across SyncV3Pull instances', async () => {
  const sql = new Database();
  try {
    let failTransaction = false;
    let txCount = 0;
    let hlcWriteCount = 0;
    const rawDb = database(sql);
    const instrumentedDb = {
      query: rawDb.query,
      transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
        txCount++;
        for (const s of statements) if (s.sql.includes('sync3_watch_hlc')) hlcWriteCount++;
        if (failTransaction) throw Error('simulated_power_loss');
        return rawDb.transaction(statements);
      },
    };

    const v2Signer = context(crypto, seed.accountId, async v => v === 2 ? accountKeyV2 : accountKeyV1);
    let hasKeyV2 = false;
    const dynamicCtx = context(crypto, seed.accountId, async v => v === 1 ? accountKeyV1 : (v === 2 && hasKeyV2 ? accountKeyV2 : undefined));
    const store = new WatchSyncV3Store(instrumentedDb, 'p1-8', cipher, async () => new Uint8Array());
    await store.initialize();

    // Seed initial cursor at 0 so updates() runs directly.
    await store.apply(libId, '0', [], {keyRingVersion: 1});
    const good1 = await makeEntity(dynamicCtx, 'folder', 'f1', {folderId: 'f1', name: 'G1'}, {revision: '1', lastSeq: '1', hlc: watchHlc(1_735_689_601_000, 'phone')});
    const good2 = await makeEntity(dynamicCtx, 'folder', 'f2', {folderId: 'f2', name: 'G2'}, {revision: '1', lastSeq: '2', hlc: watchHlc(1_735_689_602_000, 'phone')});
    const badKey = await makeEntity(v2Signer, 'folder', 'f-v2', {folderId: 'f-v2', name: 'V2'}, {revision: '1', lastSeq: '3', keyVersion: 2});

    const http = {
      async bootstrap() { throw Error('unexpected'); },
      async updates() {
        return {libraryId: libId, headSeq: '3', nextAfter: '3', hasMore: false, ops: [{...good1, seq: '1'}, {...good2, seq: '2'}, {...badKey, seq: '3'}]};
      },
    };

    // 1. Simulate crash during page commit: cursor, healthy rows, and quarantine MUST all roll back together.
    failTransaction = true;
    await expect(new SyncV3Pull(dynamicCtx, http, store, () => 1_735_689_600_000).pull({...baseStatus, headSeq: '3'})).rejects.toThrow('simulated_power_loss');
    expect(await store.cursor()).toEqual({libraryId: libId, after: '0'});
    expect(await store.project('folder', 'f1')).toBeUndefined();
    expect(await store.quarantined()).toEqual([]);

    // 2. Succeeding commit: entire page (2 healthy + 1 quarantine + 1 batched HLC + cursor) commits in 1 transaction!
    failTransaction = false;
    txCount = 0;
    hlcWriteCount = 0;
    await new SyncV3Pull(dynamicCtx, http, store, () => 1_735_689_600_000).pull({...baseStatus, headSeq: '3'});
    expect(txCount).toBe(1);
    expect(hlcWriteCount).toBe(1); // Batched: 1 HLC write for the whole page, NOT per-row!
    expect(await store.cursor()).toEqual({libraryId: libId, after: '3'});
    expect((await store.quarantined()).map(q => q.entityId)).toEqual(['f-v2']);

    // 3. Brand new SyncV3Pull instance with activeKeyVersion=2 detects persisted keyRingVersion change (1 -> 2) and recovers f-v2!
    hasKeyV2 = true;
    const pull2 = new SyncV3Pull(dynamicCtx, {
      async bootstrap() { throw Error('unexpected'); },
      async updates(after) { return {libraryId: libId, headSeq: '3', nextAfter: after, hasMore: false, ops: []}; },
    }, store, () => 1_735_689_600_000);
    await pull2.pull({...baseStatus, headSeq: '3', activeKeyVersion: 2});
    expect((await store.project('folder', 'f-v2'))?.payload.name).toBe('V2');
    expect(await store.quarantined()).toEqual([]);
    expect(await store.getKeyRingVersion()).toBe(2);
  } finally { sql.close(); }
});

test('Astra P0-7 & Fable N-P1-2/N-P1-3: 4-digit hex HLC, >24h persisted reset, serverTimeMs calibration & clock_skew_exceeded retryable', async () => {
  // Astra P0-7 exact counterexample: fixed ms 1764796800000, observe 000f -> next is 0010.
  const fixedMs = 1_764_796_800_000;
  const clk = new HlcClock('watch01', {}, () => fixedMs);
  expect(clk.observe('1764796800000-000f-z', fixedMs)).toBe(true);
  expect(clk.next(fixedMs)).toBe('1764796800000-0010-watch01');

  // Fable N-P1-3: persisted lastMs > correctedNowMs + 24h resets to correctedNowMs (counter 0000).
  const future3Days = fixedMs + 3 * 24 * 60 * 60 * 1000;
  const stuckClk = new HlcClock('watch01', {lastHlc: watchHlc(future3Days, 'watch01', 0x42)}, () => fixedMs);
  expect(stuckClk.next(fixedMs)).toBe(`${fixedMs}-0000-watch01`);

  // clock_skew_exceeded is batch_retryable, calibrates serverClockOffsetMs, and re-clocks future-skewed intents.
  expect(classifyPublishError(new SyncV3Error(422, 'clock_skew_exceeded', null, {serverTimeMs: fixedMs}))).toBe('batch_retryable');

  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'n-p1-3', cipher, async () => new Uint8Array());
    // Device clock is 3 days fast.
    const skewedNow = future3Days;
    await store.queue({
      entityType: 'folder', entityId: 'f-skew', expectedVersion: '0',
      hlc: watchHlc(skewedNow, 'watch01'), payload: {folderId: 'f-skew', name: 'Skewed'},
    });
    await expect(flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops() { throw new SyncV3Error(422, 'clock_skew_exceeded', null, {serverTimeMs: fixedMs}); },
    }, store, baseStatus, defaultConflictOptions(), () => skewedNow)).rejects.toThrow('clock_skew_exceeded');

    // Not quarantined! Offset calibrated to -(3 days), and intent HLC re-clocked to serverTimeMs!
    expect(await store.quarantinedIntents()).toEqual([]);
    const state = await store.getHlcState();
    expect(state?.serverClockOffsetMs).toBe(fixedMs - skewedNow);
    const pending = await store.pending();
    expect(pending.length).toBe(1);
    expect(parseHlcMs(pending[0].hlc)).toBe(fixedMs);
  } finally { sql.close(); }
});

test('Fable N-P1-4/P2-i & Astra P1-11: error classification, exponential backoff + version clear, and 507 allows meta tombstones', async () => {
  expect(classifyPublishError(new SyncV3Error(413, 'payload_too_large'))).toBe('poison');
  expect(classifyPublishError(new SyncV3Error(402, 'membership_required'))).toBe('batch_retryable');
  expect(classifyPublishError(new SyncV3Error(403, 'forbidden'))).toBe('batch_retryable');
  expect(classifyPublishError(new SyncV3Error(404, 'not_found'))).toBe('batch_retryable');
  expect(classifyPublishError(new SyncV3Error(507, 'quota_exceeded'))).toBe('quota_exceeded');

  // Exponential backoff & version-change clear for shelved intents.
  const sql = new Database();
  try {
    const storeV1 = new WatchSyncV3Store(database(sql), 'n-p1-4', cipher, async () => new Uint8Array(), '1.0.0');
    const intent: Intent = {
      entityType: 'folder', entityId: 'f-shelve', expectedVersion: '0',
      hlc: watchHlc(1000, 'watch01'), payload: {folderId: 'f-shelve', name: 'Bad'},
    };
    await storeV1.queue(intent);
    const t0 = 1_000_000;
    expect(await storeV1.quarantineIntent(intent, 'invalid_op', t0)).toBe(true);
    expect(await storeV1.pending(t0 + 30_000)).toEqual([]); // Still in 60s backoff
    expect((await storeV1.quarantinedIntents())[0]).toMatchObject({attempts: 1, nextRetryAt: t0 + 60_000});

    // At t0 + 60_000, due for retry -> promoted back to pending!
    const due1 = await storeV1.pending(t0 + 60_000);
    expect(due1.map(i => i.entityId)).toEqual(['f-shelve']);

    // Fails a second time -> backoff doubles to 120s!
    expect(await storeV1.quarantineIntent(intent, 'invalid_op', t0 + 60_000)).toBe(true);
    expect((await storeV1.quarantinedIntents())[0]).toMatchObject({attempts: 2, nextRetryAt: t0 + 60_000 + 120_000});
    expect(await storeV1.pending(t0 + 60_000 + 60_000)).toEqual([]);

    // App version changes ('1.0.0' -> '1.0.1') -> immediately cleared from quarantine!
    const storeV2 = new WatchSyncV3Store(database(sql), 'n-p1-4', cipher, async () => new Uint8Array(), '1.0.1');
    const released = await storeV2.pending(t0 + 60_000 + 1000);
    expect(released.map(i => i.entityId)).toEqual(['f-shelve']);
    expect(await storeV2.quarantinedIntents()).toEqual([]);
  } finally { sql.close(); }

  // Astra P1-11: 507 quota_exceeded allows BOTH state plane AND meta tombstones (deleted === true).
  const sql2 = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql2), 'p1-11', cipher, async () => new Uint8Array());
    await store.queue({
      entityType: 'note', entityId: 'note-new', expectedVersion: '0',
      hlc: watchHlc(1000, 'watch01'), payload: {noteId: 'note-new', title: 'New Note', deleted: false},
    });
    await store.queue({
      entityType: 'note', entityId: 'note-del', expectedVersion: '2',
      hlc: watchHlc(1001, 'watch01'), payload: {noteId: 'note-del', deleted: true},
    });
    await store.queue({
      entityType: 'bookmark', entityId: 'bm-1', expectedVersion: '0',
      hlc: watchHlc(1002, 'watch01'), payload: {bookmarkId: 'bm-1', updatedHlc: watchHlc(1002, 'watch01'), highlights: [], deletedHighlightIds: []},
    });
    const batches: string[][] = [];
    const wrote = await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        batches.push(ops.map(o => o.entityId));
        if (ops.some(o => o.entityId === 'note-new')) throw new SyncV3Error(507, 'quota_exceeded');
        return {headSeq: '15', results: ops.map(o => ({opId: o.opId, status: 'applied' as const, seq: '15', newVersion: '3'}))};
      },
    }, store, baseStatus, defaultConflictOptions());
    expect(wrote).toBe(true);
    expect(batches).toEqual([['note-new', 'note-del', 'bm-1'], ['note-del', 'bm-1']]);
    expect((await store.pending()).map(i => i.entityId)).toEqual(['note-new']);
  } finally { sql2.close(); }
});

test('Fable N-P1-9/P2-a & Astra P0-6/P1-12/P1-15: bookmark LWW delete-vs-edit, 496B tombstone trim, cursor detached capacity, strict deleted', async () => {
  // 1. Bookmark delete-vs-edit: newer alive bookmark beats older tombstone!
  const oldTombstone = await makeEntity(ctx, 'bookmark', 'bm-lww', {
    bookmarkId: 'bm-lww', updatedHlc: watchHlc(1000, 'phone'), deleted: true, deletedAtMs: 1000,
    highlights: [], deletedHighlightIds: [],
  }, {revision: '2', lastSeq: '2', hlc: watchHlc(1000, 'phone'), deleted: true});
  const newerAlive = await resolveConflict(ctx, {
    entityType: 'bookmark', entityId: 'bm-lww', expectedVersion: '1', hlc: watchHlc(2000, 'watch'),
    payload: {bookmarkId: 'bm-lww', updatedHlc: watchHlc(2000, 'watch'), deleted: false, starred: true, highlights: [{id: 'h1'}], deletedHighlightIds: []},
  }, {
    opId: 'op-1', status: 'conflict', currentVersion: '2', currentSeq: '2', latestEntity: oldTombstone,
  }, defaultConflictOptions());
  expect(newerAlive).not.toBeNull();
  expect(newerAlive!.payload.deleted).toBe(false);
  expect(newerAlive!.payload.highlights).toEqual([{id: 'h1'}]);

  // 2. compactTombstone trims channelId -> itemId -> articleId when bookmark tombstone > 496 bytes.
  const longDev = 'd'.repeat(64);
  const longHlc = watchHlc(1_735_689_600_000, longDev);
  const hugeBookmark = compactTombstone({
    entityType: 'bookmark', entityId: 'b'.repeat(64), expectedVersion: '1', hlc: longHlc,
    payload: {
      bookmarkId: 'b'.repeat(64), channelId: 'c'.repeat(64), itemId: 'i'.repeat(64), articleId: 'a'.repeat(64),
      updatedHlc: longHlc, deleted: true,
    },
  });
  expect(hugeBookmark.payload.deletedAtMs).toBe(1_735_689_600_000);
  expect(utf8(canonical(hugeBookmark.payload)).length).toBeLessThanOrEqual(496);
  expect(hugeBookmark.payload.channelId).toBeUndefined();
  expect(hugeBookmark.payload.bookmarkId).toBe('b'.repeat(64));

  // 3. Astra P1-12: 256 known items above cursor + 1 unknown detached item reserves capacity instead of throwing.
  const times: Record<string, number> = {};
  const localExtra: string[] = [];
  const localStamps: ChannelCursor['itemStamps'] = {};
  for (let i = 1; i <= 256; i++) {
    const id = 'known-' + String(i).padStart(3, '0');
    times[id] = 1000 + i;
    localExtra.push(id);
    localStamps[id] = {read: {hlc: watchHlc(2000, 'watch'), v: 1}};
  }
  const mergedCursor = mergeChannelCursor(
    {channelId: 'ch-cap', readCursorTimeMs: 1000, readCursorHlc: watchHlc(1000, 'watch'), unreadExceptionItemIds: [], extraReadItemIds: localExtra, itemStamps: localStamps},
    {channelId: 'ch-cap', readCursorTimeMs: 1000, readCursorHlc: watchHlc(1000, 'phone'), unreadExceptionItemIds: [], extraReadItemIds: ['unknown-1'], itemStamps: {'unknown-1': {read: {hlc: watchHlc(2000, 'phone'), v: 1}}}},
    times,
  );
  expect(mergedCursor.extraReadItemIds.length).toBe(256);
  expect(mergedCursor.extraReadItemIds).toContain('unknown-1');
  expect(mergedCursor.readCursorTimeMs).toBe(1001);

  // 4. Astra P1-15: non-boolean deleted ("true" / 1 / null) rejected in resolveConflictIntents.
  for (const badVal of ['true', 1, null]) {
    const badEntity = await makeEntity(ctx, 'folder', 'f-bad-del', {folderId: 'f-bad-del', deleted: badVal}, {
      revision: '2', lastSeq: '2', deleted: Boolean(badVal),
    });
    await expect(resolveConflictIntents(ctx, {
      entityType: 'folder', entityId: 'f-bad-del', expectedVersion: '1', hlc: watchHlc(1000, 'watch'),
      payload: {folderId: 'f-bad-del', name: 'OK'},
    }, {
      opId: 'op-bad', status: 'conflict', currentVersion: '2', currentSeq: '2', latestEntity: badEntity,
    }, defaultConflictOptions())).rejects.toThrow('invalid_conflict');
  }
});

test('Astra P1-14: reportCorruptBlob is rate-limited and triggered on CID mismatch or 422 integrity_mismatch (never on missing key)', async () => {
  let now = 1_000_000;
  const reported: string[] = [];
  const validCid = 'a'.repeat(64);
  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/report-corrupt')) {
        reported.push(req.url);
        return {status: 200, headers: {}, body: utf8(canonical({cid: validCid, status: 'reverted', wireBytes: 100}))};
      }
      if (req.url.includes('/blobs/' + validCid)) {
        return {status: 422, headers: {}, body: utf8(canonical({error: {code: 'integrity_mismatch'}}))};
      }
      return {status: 404, headers: {}, body: utf8('{}')};
    },
  }, 'https://sync.example', async () => ({token: 't', deviceId: 'watch01'}), () => now);

  // 422 integrity_mismatch triggers reportCorruptBlob once, then rate-limits within 60s.
  await expect(api.blob(validCid, undefined, libId)).rejects.toThrow('integrity_mismatch');
  expect(reported.length).toBe(1);
  await expect(api.blob(validCid, undefined, libId)).rejects.toThrow('integrity_mismatch');
  expect(reported.length).toBe(1); // Rate-limited!
  now += 61_000;
  await expect(api.blob(validCid, undefined, libId)).rejects.toThrow('integrity_mismatch');
  expect(reported.length).toBe(2); // Cooldown elapsed!

  // Full-byte CID mismatch in readNoteBlob triggers reportCorruptBlob after 1 re-read; missing key does NOT!
  const corruptReported: string[] = [];
  let blobFetches = 0;
  await expect(readNoteBlob(ctx, {
    blob: async () => { blobFetches++; return new Uint8Array([1, 2, 3, 4]); },
    reportCorruptBlob: async id => { corruptReported.push(id); return {cid: id, status: 'reverted', wireBytes: 4}; },
  }, libId, validCid, 'note_body', 4)).rejects.toThrow('client_chunk_corrupt');
  expect(blobFetches).toBe(2); // Re-read once before reporting!
  expect(corruptReported).toEqual([validCid]);

  // Valid CID with missing key (client_key_unavailable) MUST NOT trigger reportCorruptBlob!
  const staged = new Map<string, Uint8Array>();
  const v2Ctx = context(crypto, seed.accountId, async v => v === 2 ? accountKeyV2 : accountKeyV1);
  const {manifestCid} = await stageNoteBlob(v2Ctx, {
    checkBlobs: async (_l, cids) => ({present: [], missing: cids}),
    putBlob: async (_l, id, wire) => { staged.set(id, wire); return {status: 200, headers: {}, body: new Uint8Array()}; },
  }, libId, 2, 'note_body', utf8('secret note'));
  const keyMissingReported: string[] = [];
  await expect(readNoteBlob(ctx, {
    blob: async id => staged.get(id)!,
    reportCorruptBlob: async id => { keyMissingReported.push(id); return {cid: id, status: 'verified', wireBytes: 100}; },
  }, libId, manifestCid!, 'note_body', 11)).rejects.toThrow('client_key_unavailable');
  expect(keyMissingReported).toEqual([]);
});
