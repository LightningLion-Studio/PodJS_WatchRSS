import {MemoRepository} from '../../src/notes/repository';
import {SyncV3ReaderHttp} from '../../src/sync-v3/reader-http';
import {initializeSchema} from '../../src/core/schema';
import {initializeMemoSchema} from '../../src/notes/schema';
import {installBusinessRevision} from '../../src/sync-v2/business-revision';
import {requestWatchFeature} from '../../src/cloud/head-poll';
import {migrateV2Head} from '../../src/sync-v3/v2-migration';
import {WatchV3Business} from '../../src/sync-v3/business-sync';
import {watchHlc} from '../../src/sync-v3/business-model';
import {syncWatchV3Business} from '../../src/sync-v3/watch-runtime';
import {mergeBookShelf} from '../../src/sync-v3/book-shelf';
import type {BookProgress} from '../../src/sync-v3/merge';
import {SyncV3MigrationHttp} from '../../src/sync-v3/migration-http';
import {bodyObjectName, carrierBodyRevision, prepareCarrier} from '../../src/sync-v2/body-channel-codec';
import type {SigningPort} from '../../src/sync-v2/signing';
import {WatchV3Books} from '../../src/sync-v3/book-reader';
import {WatchCloudCodec} from '../../src/cloud/codec';
import {WatchCloudSyncService} from '../../src/cloud/service';
import {fixture as cloudFixture} from '../cloud/service-fixture';
import {enabled} from '../cloud/k2-crypto';
import {routeWatchSync} from '../../src/sync-v3/round';
import {v2MetadataIntents, type V2MetadataRow} from '../../src/sync-v3/v2-migration-source';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {blobIdentity, catalogGzip, cid, sealManifest, sealRecord, type BlobKind} from '../../src/sync-v3/wrc3';
import type {HttpResponse} from '../../src/cloud/types';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex, unhex} from '@podjs/framework/crypto';
import {bluetoothCapability, btProof, encodeFrame, FrameType, haveChunks, receiveWrb3, type BlockCache} from '../../src/sync-v3/bluetooth';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {b64url, canonical, concat, context, naturalId, randomOp, openOp, sealOp, text, u32, unb64url, utf8, view} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {flushOps, SyncV3Pull, type Intent} from '../../src/sync-v3/engine';
import {splitOps, SyncV3Error, SyncV3Http, type Entity, type Op, type Status} from '../../src/sync-v3/http';
import {migrateWatchMetadata} from '../../src/sync-v3/migration';
import {WatchSyncRound} from '../../src/sync-v3/round';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {readHeader} from '../../src/sync-v3/wrc3';
import {crypto, snapshotCrypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(fixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const auth = vectors['TV-08'].input, seed = vectors['TV-01'].input;
const accountKey = unhex(seed.accountKeyHex);
const ctx = context(crypto, seed.accountId, async version => version === 1 ? accountKey : undefined);
const id = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const hlc = '1735689600000-0000-dev_watch_01';
const status: Status = {protocolVersion: 3, accountId: ctx.accountId, libraryId: id, headSeq: '5',
  retentionFloor: '1', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready'};

function database(sql: Database) {
  return {
    query: async (statement: string, params: readonly unknown[] = []) => sql.query(statement).all(...params as any[]) as Record<string, unknown>[],
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
}
const cipher = {seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value)};
const options = {copyId: async () => 'new-note', itemTimes: async () => ({}), references: async () => ({})};
const intent: Intent = {entityType: 'folder', entityId: 'new-folder', expectedVersion: '7', hlc, payload: {name: 'Local'}};

test('dual track queries status each round, provisions empty libraries, waits through fencing and surfaces 426', async () => {
  let phase: Status['migrationState'] = 'not_started', now = 5000;
  const requests: {path: string; headers: Record<string, string>}[] = [];
  const api = new SyncV3Http({request: async request => {
    const path = request.url.split('/v3')[1];
    requests.push({path, headers: request.headers});
    let result: unknown;
    if (path === '/status') {
      if (phase === 'v2_retired') return {status: 426, headers: {}, body: new Uint8Array()};
      result = {...status, migrationState: phase, libraryId: phase === 'v3_ready' ? id : null, writable: phase === 'v3_ready'};
    } else if (path === '/provision') {
      phase = 'v3_ready';
      result = {status: 'active', libraryId: id};
    } else if (path.startsWith('/bootstrap')) result = {libraryId: id, snapshotSeq: '5', hasMore: false, entities: []};
    else if (path.startsWith('/updates')) result = {libraryId: id, nextAfter: '5', hasMore: false, ops: []};
    else throw Error(path);
    return {status: 200, headers: {}, body: utf8(JSON.stringify(result))};
  }}, 'https://sync.example', async () => ({deviceId: 'watch', token: 'test'}));
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'test', cipher, async () => new Uint8Array());
    const round = new WatchSyncRound(ctx, api, store, options, async () => 'v2 result', () => now);
    expect(await round.sync()).toEqual({track: 'v2', result: 'v2 result'});
    phase = 'migrating';
    expect(await round.sync()).toEqual({track: 'fenced', retryAfterMillis: 5000});
    expect(await round.sync()).toEqual({track: 'fenced', retryAfterMillis: 5000});
    now += 5000;
    phase = 'no_library';
    expect(await round.sync()).toEqual({track: 'v3'});
    expect(requests.map(r => r.path)).toEqual(['/status','/status','/status','/provision','/status',
      '/bootstrap?limit=200&maxBytes=262144','/updates?limit=100&maxBytes=262144&after=5']);
    expect(requests.every(r => r.headers['X-WatchRSS-Sync-Capability'] === '3')).toBe(true);
    phase = 'v2_retired';
    await expect(round.sync()).rejects.toMatchObject({status: 426, code: 'upgrade_required'});
  } finally { sql.close(); }
});

test('410 bootstraps all pages, prunes clean extras, cascades owners and preserves local intents', async () => {
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'test', cipher, async () => new Uint8Array());
    const entity = async (entityType: 'book' | 'book_progress' | 'channel' | 'channel_cursor' | 'folder', entityId: string, lastSeq: string, deleted = false) => {
      const route = {entityId, entityType, hlc, opId: 'f1234567-0000-4000-8000-123456789000', keyVersion: 1,
        salt: b64url(await crypto.random(16)), nonce: b64url(await crypto.random(12))};
      return {...await sealOp(ctx, route, {deleted}), revision: '1', lastSeq, deleted};
    };
    const clean = await entity('folder', 'extra', '1');
    await store.apply(id, '1', [{envelope: clean, payload: {deleted: false}}]);
    await store.queue({...intent, entityId: clean.entityId});
    const child = await entity('book_progress', 'book', '2');
    const parent = await entity('book', 'book', '3', true);
    const channelState = await entity('channel_cursor', 'channel', '4');
    const channelTombstone = await entity('channel', 'channel', '5', true);
    const observed: string[] = [];
    const pull = new SyncV3Pull(ctx, {
      async bootstrap(cursor) {
        observed.push('bootstrap:' + cursor);
        return {libraryId: id, snapshotSeq: '5', hasMore: !cursor, nextCursor: cursor ? null : 'page2',
          entities: cursor ? [parent,channelTombstone] : [child,channelState]};
      },
      async updates(after) {
        observed.push('updates:' + after);
        if (after === '1') throw new SyncV3Error(410, 'cursor_expired');
        return {libraryId: id, headSeq: '5', nextAfter: '5', hasMore: false, ops: []};
      },
    }, store);
    await pull.pull(status);
    expect(observed).toEqual(['updates:1','bootstrap:undefined','bootstrap:page2','updates:5']);
    expect(await store.project('folder','extra')).toBeUndefined();
    expect(await store.project('book_progress','book')).toBeUndefined();
    expect(await store.project('channel_cursor','channel')).toBeUndefined();
    expect((await store.project('book','book'))?.envelope.deleted).toBe(true);
    expect((await store.pending()).map(row => row.entityId)).toEqual(['extra']);
    expect(await store.cursor()).toEqual({libraryId: id, after: '5'});
  } finally { sql.close(); }
});

test('writes refresh refs, recover missing Blob and retry a null conflict with expectedVersion zero', async () => {
  const sql = new Database();
  try {
    const wire = unhex(vectors['TV-04'].expected.chunk1.recordHex);
    const objectCid = hex(await crypto.sha256(wire));
    const events: string[] = [];
    const store = new WatchSyncV3Store(database(sql), 'test', cipher, async value => {
      expect(value).toBe(objectCid);
      return wire;
    });
    await store.queue({...intent, entityType: 'book_progress', entityId: 'book'});
    await store.queue({...intent, entityType: 'book', entityId: 'book', referencedCids: [objectCid]});
    let submitted = 0, retryId = '';
    await flushOps(ctx, {
      async checkBlobs(libraryId, refs) {
        expect(libraryId).toBe(id);
        expect(refs).toEqual([objectCid]);
        events.push('check');
        return {present: [], missing: []};
      },
      async putBlob(libraryId, ref, bytes) {
        expect(libraryId).toBe(id);
        expect(ref).toBe(objectCid);
        expect(hex(bytes)).toBe(hex(wire));
        events.push('put');
        return {status: 200, headers: {}, body: new Uint8Array()};
      },
      async ops(libraryId, ops) {
        expect(libraryId).toBe(id);
        events.push(ops.map(op => op.entityType + ':' + op.expectedVersion).join(','));
        if (++submitted === 1) {
          retryId = ops[0].opId;
          throw new SyncV3Error(409, 'blob_missing', null, {missingCids: [objectCid]});
        }
        if (submitted === 2) expect(ops[0].opId).toBe(retryId);
        if (submitted === 3) expect(ops[0].opId).not.toBe(retryId);
        return {headSeq: '5', results: ops.map(op => submitted === 2 && op.entityType === 'book'
          ? {opId: op.opId, status: 'conflict', currentVersion: '0', currentSeq: '0', latestEntity: null}
          : {opId: op.opId, status: 'applied', seq: '5', newVersion: '1'})};
      },
    }, store, status, options);
    expect(events).toEqual(['check','book:7,book_progress:7','put','book:7,book_progress:7','check','book:0']);
    expect(await store.pending()).toEqual([]);
  } finally { sql.close(); }
});

function memoryCache(): BlockCache {
  const map = new Map<string, Uint8Array>();
  const key = (id: string, index: number) => id + ':' + index;
  return {has: async (id, index) => map.has(key(id,index)), get: async (id,index) => map.get(key(id,index)),
    put: async (id,index,bytes) => {map.set(key(id,index), bytes.slice());},
    remove: async (id,index) => {map.delete(key(id,index));}};
}

test('WRB3 receives original ciphertext into durable cache, reconnects with a bitmap and rejects invalid proof', async () => {
  const sql = new Database();
  try {
    const files = new Map<string, Uint8Array>();
    const makeCache = () => new WatchBlockCache(database(sql), {
      read: async path => files.get(path), writeAtomic: async (path, wire) => { files.set(path, wire.slice()); },
      remove: async path => { files.delete(path); },
    }, 'test', 100_000);
    const wire = unhex(vectors['TV-04'].expected.chunk1.recordHex);
    const blobId = hex(readHeader(wire).id);
    const replayCrypto = {...crypto, random: async () => unhex(auth.watchNonce),
      encrypt: async () => { throw Error('unexpected_encrypt'); }};
    const bt = context(replayCrypto, ctx.accountId, async version=>version===2 ? new Uint8Array(32).fill(42) : ctx.readKey(version));
    const control = (payload: unknown) => encodeFrame({type: FrameType.Control, flags: 0, streamId: 1, payload: utf8(canonical(payload))});
    const hello = control({action: 'AUTH_HELLO', accountId: ctx.accountId, deviceId: auth.phoneDeviceId, keyVersion: 1,
      sessionId: auth.sessionId, nonce: auth.phoneNonce});
    const proof = control({action: 'AUTH_PROOF', proof: vectors['TV-08'].expected.phoneProofB64u});
    const have = control({action: 'v3.haveChunks', blobId, chunkCount: 2, wantRange: [0,1]});
    const chunk = encodeFrame({type: FrameType.Chunk, flags: 1, streamId: 1,
      payload: concat(u32(7), await crypto.sha256(wire), wire)});
    async function transfer(parts: Uint8Array[], cache: BlockCache) {
      const input = concat(...parts), output: Uint8Array[] = [];
      let at = 0, closed = false;
      const work = receiveWrb3({
        read: async max => {
          if (at === input.length) return null;
          const bytes = input.subarray(at, at + Math.min(7, max));
          at += bytes.length;
          return bytes;
        },
        write: async bytes => {output.push(bytes);},
        close: async () => {closed = true;},
      }, bt, auth.watchDeviceId, cache);
      await work.finally(() => expect(closed).toBe(true));
      return output;
    }
    const frames = await transfer([hello, proof, have, chunk], makeCache());
    expect(JSON.parse(text(frames[2].subarray(16))).presentBitmap).toBe('AA');
    expect(view(frames[3]).getUint32(16)).toBe(7);
    expect(frames[3][24]).toBe(0);
    expect(hex((await makeCache().get(blobId, 1))!)).toBe(hex(wire));
    expect(await haveChunks(makeCache(), blobId, 2, [0,1])).toBe('Ag');
    const resumed = await transfer([hello, proof, have], makeCache());
    expect(JSON.parse(text(resumed[2].subarray(16))).presentBitmap).toBe('Ag');
    const rotated = control({action:'AUTH_HELLO',accountId:ctx.accountId,deviceId:auth.phoneDeviceId,keyVersion:2,
      sessionId:auth.sessionId,nonce:auth.phoneNonce});
    const rotatedProof=control({action:'AUTH_PROOF',proof:b64url(await btProof(bt,{keyVersion:2,sessionId:auth.sessionId,
      selfDeviceId:auth.phoneDeviceId,peerDeviceId:auth.watchDeviceId,selfNonce:auth.phoneNonce,peerNonce:auth.watchNonce}))});
    const rotationFrames=await transfer([rotated,rotatedProof,have,chunk],makeCache());
    expect(rotationFrames[3][24]).toBe(0);
    await expect(transfer([hello, control({action: 'AUTH_PROOF', proof: 'AA'}), have, chunk], makeCache()))
      .rejects.toThrow('client_bt_auth_failed');
  } finally { sql.close(); }
});

test('directory loads only necessary Range and preloads its neighbor', async () => {
  const {expected} = vectors['TV-10'];
  const raw = expected.records.map((r: {recordB64u: string}) => unb64url(r.recordB64u)) as Uint8Array[];
  const segmentCid = expected.segments[0].cid;
  const manifestCid = expected.manifest.cid;
  const ranges: string[] = [];
  let next!: () => void;
  const preloaded = new Promise<void>(resolve => {next = resolve;});
  const api = new SyncV3Http({request: async (req): Promise<HttpResponse> => {
    const digest = req.url.split('/').at(-1);
    if (digest === manifestCid) return {status: 200, headers: {}, body: unb64url(expected.manifest.recordB64u)};
    expect(digest).toBe(segmentCid);
    const range = req.headers.Range;
    ranges.push(range);
    const index = expected.ranges.indexOf(range);
    expect(index).toBeGreaterThanOrEqual(0);
    if (index === 1) next();
    return {status: 206, headers: {'content-range': range.replace('=', ' ') + '/' + expected.segments[0].wireBytes}, body: raw[index]};
  }}, 'https://sync.example', async () => ({token: 'test', deviceId: 'watch'}));
  const reader = new DemandReader(ctx, api, memoryCache());
  const page = await reader.directory({bodyManifestCid: 'unused', catalogCid: manifestCid, chapterCount: 101}, 0);
  expect(page).toHaveLength(100);
  expect(page[0].title).toBe(expected.truncatedTitle);
  await preloaded;
  expect(ranges).toEqual(expected.ranges);
  reader.closeWindow();
});

test('watch respects driver defer and aborts if a converter supplies repacked book blocks', async () => {
  const book = unhex(vectors['TV-04'].expected.chunk1.recordHex);
  const calls: string[] = [];
  const api = {
    status: async () => { throw Error('unexpected'); },
    migrationBegin: async () => { calls.push('begin'); return {status: 'defer', driverPlatform: 'phone'}; },
    migrationAbort: async () => { calls.push('abort'); return {status: 'aborted'}; },
    migrationHeartbeat: async () => { throw Error('unexpected'); }, migrationFence: async () => { throw Error('unexpected'); },
    migrationImport: async () => { throw Error('unexpected'); }, migrationActivate: async () => { throw Error('unexpected'); },
    checkBlobs: async () => { throw Error('unexpected'); }, putBlob: async () => { throw Error('unexpected'); },
    bootstrap: async () => { throw Error('unexpected'); },
  };
  const source = {followHead: async () => {}, async *intents() {}, async *metadataBlobs() {
    yield {cid: hex(await crypto.sha256(book)), record: book};
  }};
  const can = {enabled: true, charging: true, batteryPercent: 12, v2Busy: false};
  const notStarted = {...status, migrationState: 'not_started' as const};
  expect(await migrateWatchMetadata(ctx, api, notStarted, source, {...can, charging: false})).toBe('ineligible');
  expect(await migrateWatchMetadata(ctx, api, notStarted, source, can)).toBe('defer');
  const gained = {...api, migrationBegin: async () => ({status: 'granted', driverPlatform: 'watch', libraryId: id})};
  await expect(migrateWatchMetadata(ctx, gained, notStarted, source, can)).rejects.toThrow('client_watch_repack_forbidden');
  expect(calls).toEqual(['begin','abort']);
  expect(bluetoothCapability.maxChunkWireBytes).toBe(65616);
});

test('canonical JSON rejects fractions, negative zero, lone surrogates and sparse arrays', () => {
  for (const value of [0.1, -0, NaN, Infinity, '\ud800', Array(1)]) expect(() => canonical(value)).toThrow('client_non_canonical');
});

test('library_changed quarantines legacy routes while preserving the original local edit', async () => {
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'test', cipher, async () => new Uint8Array());
    const next = {...intent, legacyCarrierIds: ['a'.repeat(32)]};
    await store.queue(next);
    await expect(flushOps(ctx, {
      async ops() { throw new SyncV3Error(409, 'library_changed'); },
      async checkBlobs() { throw Error('unexpected'); },
      async putBlob() { throw Error('unexpected'); },
    }, store, status, options)).rejects.toThrow('library_changed');
    expect(await store.pending()).toEqual([]);
    const row = sql.query('SELECT value,op FROM sync3_watch_outbox').get() as {value: string; op: string | null};
    expect(row.op).toBeNull();
    expect(JSON.parse(row.value)).toEqual({...next, legacyCarrierIds: []});
  } finally { sql.close(); }
});

test('bootstrap passes the pinned snapshot sequence with an opaque cursor', async () => {
  const urls: string[] = [];
  const api = new SyncV3Http({request: async req => {
    urls.push(req.url);
    return {status: 200, headers: {}, body: utf8('{}')};
  }}, 'https://sync.example', async () => ({token: 'test', deviceId: 'watch'}));
  await api.bootstrap();
  await api.bootstrap('opaque/+', '1842');
  expect(urls[0]).toEndWith('/bootstrap?limit=200&maxBytes=262144');
  expect(urls[1]).toEndWith('/bootstrap?limit=200&maxBytes=262144&cursor=opaque%2F%2B&snapshotSeq=1842');
  expect(() => api.bootstrap('opaque')).toThrow('invalid_request');
});

test('book_progress accepts 256 KiB and the Op batch keeps the 480 KiB and 64 item limits', async () => {
  const route = {entityType: 'book_progress' as const, entityId: 'book', hlc, keyVersion: 1,
    opId: 'f1234567-0000-4000-8000-123456789000', salt: b64url(await crypto.random(16)),
    nonce: b64url(await crypto.random(12))};
  const fill = 'x'.repeat(262144 - 16 - canonical({fill: ''}).length);
  const largest = {...await sealOp(ctx, route, {fill}), expectedVersion: '0', deleted: false};
  expect(unb64url(largest.ciphertext).length).toBe(262144);
  expect(splitOps([largest, largest]).map(batch => batch.length)).toEqual([1,1]);
  const small = {...await sealOp(ctx, route, {}), expectedVersion: '0', deleted: false};
  expect(splitOps(Array(65).fill(small)).map(batch => batch.length)).toEqual([64,1]);
  const medium = {...await sealOp(ctx, route, {fill: 'x'.repeat(185000)}), expectedVersion: '0', deleted: false};
  expect(utf8(canonical({ops: [medium, medium]})).length).toBeLessThan(512 * 1024);
  expect(splitOps([medium, medium]).map(batch => batch.length)).toEqual([1,1]);
  await expect(sealOp(ctx, route, {fill: fill + 'x'})).rejects.toThrow('entity_too_large');
});

test('the foreground service uses v2, active v3, and authenticated rollback with terminal 426', async () => {
  const f = await cloudFixture(), sql = new Database();
  try {
    const boot = f.client.bootstrap.bind(f.client);
    const store = new WatchSyncV3Store(database(sql), 'service', cipher, async () => { throw Error('unexpected body'); });
    let state: Status['migrationState'] = 'not_started', v2 = 0, upgrade = false, announce = true;
    f.client.bootstrap = async () => ({...await boot(), ...(announce ? {syncV2: {algorithm:'ES256',receiptKeyId:'a'.repeat(32),receiptSigningPublicKey:'fixture'}} : {})});
    const api = new SyncV3Http({request: async req => {
      const path = req.url.split('/v3')[1];
      if (path === '/status') return upgrade ? {status:426, headers:{}, body:new Uint8Array()} : {
        status:200,headers:{},body:utf8(canonical({...status, migrationState:state,libraryId:state==='v3_ready'?id:null})),
      };
      expect(v2).toBe(1);
      expect(req.headers['X-WatchRSS-Library-Id']).toBe(id);
      const page = path.startsWith('/bootstrap') ? {libraryId:id,snapshotSeq:'5',hasMore:false,entities:[]} :
        {libraryId:id,nextAfter:'5',hasMore:false,ops:[]};
      return {status:200,headers:{},body:utf8(canonical(page))};
    }}, 'https://sync.example',async()=>({token:'test',deviceId:'watch'}));
    const service = new WatchCloudSyncService({
      primaryV2:true, open:async()=>({...f.session,syncV3:{
        route:()=>routeWatchSync(ctx,api,store),store,
        sync: async meta => { await new SyncV3Pull(ctx,api,store).pull(meta); },
      }}),
      syncV2:async()=>{v2++;return {completionError:null};},
      exclusive:work=>work(), network:async()=>f.network,hash:snapshotCrypto.sha256,uuid:async()=>id,
    },enabled);
    expect(await service.syncNow()).toBe(true);
    expect(service.status.syncProtocol).toBe(2);
    state='v3_ready';
    announce=false;
    expect(await service.syncNow()).toBe(true);
    expect(service.status.syncProtocol).toBe(3);
    expect(await store.cursor()).toEqual({libraryId:id,after:'5'});
    expect(v2).toBe(1);
    state='not_started';
    announce=true;
    expect(await service.syncNow()).toBe(true);
    expect(await store.cursor()).toBeUndefined();
    expect(v2).toBe(2);
    upgrade=true;
    expect(await service.syncNow()).toBe(false);
    expect(service.status).toMatchObject({phase:'error',errorCode:'sync_upgrade_required',retryable:false,message:'请升级腕上RSS以继续云同步'});
    expect(v2).toBe(2);
  } finally { sql.close(); }
});

test('foreground service treats Sync v3 HTTP 400 invalid_request as terminal without a 30s retry loop', async () => {
  const f = await cloudFixture(), sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'service-400', cipher, async () => { throw Error('unexpected body'); });
    const api = new SyncV3Http({request: async req => {
      const path = req.url.split('/v3')[1];
      if (path === '/status') return {status:200,headers:{},body:utf8(canonical({...status,migrationState:'v3_ready',libraryId:id}))};
      return {status:400,headers:{},body:utf8(canonical({error:{code:'invalid_request',message:'bad request'}}))};
    }}, 'https://sync.example', async () => ({token:'test',deviceId:'watch'}));
    const service = new WatchCloudSyncService({
      primaryV2:true, open:async()=>({...f.session,syncV3:{
        route:()=>routeWatchSync(ctx,api,store),store,
        sync: async meta => { await new SyncV3Pull(ctx,api,store).pull(meta); },
      }}),
      exclusive:work=>work(), network:async()=>f.network,hash:snapshotCrypto.sha256,uuid:async()=>id,
    },enabled);
    const result = await service.syncNowResult();
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.retryAtMillis).toBeUndefined();
    expect(service.status).toMatchObject({phase:'error',retryable:false});
    expect(service.status.retryAtMillis).toBeUndefined();
  } finally { sql.close(); }
});

test('server-elected metadata driver imports a legacy pointer and compressed reading state without uploading book bytes', async () => {
  const carrier = 'a'.repeat(32), bookId = 'b'.repeat(64), sourceHash = 'c'.repeat(64);
  const ctx = context(crypto, seed.accountId, async version => version === 3 ? accountKey : undefined);
  const sequence: Entity[] = [];
  let calls: string[] = [], higherPriority = true;
  const source = {
    followHead: async (fence: {commitOid: string|null}) => { expect(fence.commitOid).toBe('commit:test'); },
    async *metadataBlobs(){},
    intents: (version: number) => {
      expect(version).toBe(3);
      return v2MetadataIntents(ctx, auth.watchDeviceId, (async function*():AsyncGenerator<V2MetadataRow>{
        yield {kind:'book-reading',id:bookId+':1',deleted:false,value:{bookId,chapterIndex:1,isRead:true,
          readingProgressMicros:500000,readingPositionBytes:40,readingPositionChangedAt:100}};
        yield {kind:'book',id:bookId,deleted:false,value:{title:'V2',bookId,chapterCount:1000,deletedChapters:[],deletionClock:0},
          legacy:{carrierId:carrier,sourceHash,packageBytes:2000}};
      })());
    },
  };
  const api = new SyncV3MigrationHttp({request: async req => {
    const path=req.url.split('/v3')[1];
    calls.push(path);
    let value: unknown;
    if(path==='/migration/begin') value=higherPriority?{status:'deferred',driverPlatform:'phone'}:{status:'granted',libraryId:id};
    else if(path==='/migration/fence')value={libraryId:id,commitOid:'commit:test',serverRevision:'1',importMode:'head',fenceDeadlineMs:5000};
    else if(path==='/status')value={...status,migrationState:'migrating',activeKeyVersion:3};
    else if(path==='/migration/import'){
      const {ops}=JSON.parse(text(req.body!));
      expect(ops.every((op:Op)=>op.keyVersion===3)).toBe(true);
      for(const op of ops)sequence.push({...op,revision:'1',lastSeq:String(sequence.length+1)});
      value={headSeq:'2',results:ops.map((op:Entity)=>({opId:op.opId,status:'applied',newVersion:'1',seq:'1'}))};
    }else if(path.startsWith('/bootstrap'))value={libraryId:id,snapshotSeq:'2',hasMore:false,entities:[...sequence,{entityType:'future',entityId:'future-item'}]};
    else if(path==='/migration/activate'){
      expect(JSON.parse(text(req.body!))).toEqual({expected:{entities:{book:1,book_progress:1},refs:0,legacyRefs:1}});
      value={status:'active',libraryId:id};
    }else throw Error(path);
    return {status:200,headers:{},body:utf8(canonical(value))};
  }},'https://sync.example',async()=>({token:'test',deviceId:'watch'}));
  const power={enabled:true,charging:false,batteryPercent:60,v2Busy:false};
  const notStarted={...status,migrationState:'not_started' as const};
  expect(await migrateWatchMetadata(ctx,api,notStarted,source,power,()=>1000)).toBe('deferred');
  expect(calls).toEqual(['/migration/begin']);
  calls=[];
  higherPriority=false;
  expect(await migrateWatchMetadata(ctx,api,notStarted,source,power,()=>1000)).toBe('active');
  expect(calls).toEqual(['/migration/begin','/migration/fence','/status','/migration/import','/bootstrap?limit=200&maxBytes=262144','/migration/activate']);
  expect(sequence[0]).toMatchObject({entityType:'book',legacyCarrierIds:[carrier]});
  expect(await openOp(ctx,sequence[0])).toMatchObject({legacyBody:{carrierId:carrier,packageBytes:2000},
    sourceHash,bodyManifestCid:null,catalogCid:null});
  expect(await openOp(ctx,sequence[1])).toMatchObject({bookId,readMaxOrdinal:1,extraRead:[],currentOrdinal:1,currentProgressMicros:500000});
});

async function bookBlob(kind: BlobKind, pages: Uint8Array[]) {
  const plain=concat(...pages), hash=await crypto.sha256(plain);
  const identity=await blobIdentity(ctx,1,kind,hash), compressed=kind==='catalog';
  const records=await Promise.all(pages.map((page,i)=>sealRecord(ctx,1,identity,i,plain.length,page,compressed?catalogGzip(page):undefined)));
  const wire=concat(...records), segmentCid=await cid(ctx,wire);
  const manifest=await sealManifest(ctx,1,identity,{version:3,blobKind:kind,blobId:hex(identity.id),
    chunkCount:pages.length,chunkPlainSize:65536,chunksPerSegment:2,compressed,plainSha256:hex(hash),plainTotalBytes:plain.length,
    segments:[{cid:segmentCid,chunkStart:0,chunkCount:pages.length,wireBytes:wire.length,
      ...(compressed?{chunkWireLens:records.map(record=>record.length)}:{})}]});
  return {records,wire,segmentCid,manifest,manifestCid:await cid(ctx,manifest),identity};
}

test('the shelf pages the catalog and the reader consumes the exact WRC3 record received over WRB3',async()=>{
  const sql=new Database();
  try{
    const chapters=Array.from({length:101},(_,i)=>utf8(canonical({chapterIndex:i+1,title:'Chapter '+(i+1),
      contentText:'正文 '+(i+1),contentHtml:null,url:''})+'\n'));
    let offset=0;
    const entries=chapters.map((part,i)=>{
      const entry={ordinal:i+1,title:'Chapter '+(i+1),byteOffset:offset,byteLength:part.length};
      offset+=part.length;
      return entry;
    });
    const body=await bookBlob('book_body',[concat(...chapters)]);
    const catalog=await bookBlob('catalog',[encodeCatalogPage(entries.slice(0,100),false),encodeCatalogPage(entries.slice(100),true)]);
    const files=new Map<string,Uint8Array>();
    const makeCache=()=>new WatchBlockCache(database(sql),{read:async path=>files.get(path),
      size:async path=>files.get(path)?.length,writeAtomic:async(path,wire)=>{files.set(path,wire.slice());},remove:async path=>{files.delete(path);}},'reader');
    const control=(payload:unknown)=>encodeFrame({type:FrameType.Control,flags:0,streamId:1,payload:utf8(canonical(payload))});
    const record=body.records[0], blobId=hex(body.identity.id);
    const input=concat(
      control({action:'AUTH_HELLO',accountId:ctx.accountId,deviceId:auth.phoneDeviceId,keyVersion:1,sessionId:auth.sessionId,nonce:auth.phoneNonce}),
      control({action:'AUTH_PROOF',proof:vectors['TV-08'].expected.phoneProofB64u}),
      control({action:'v3.haveChunks',blobId,chunkCount:1,wantRange:[0,0]}),
      encodeFrame({type:FrameType.Chunk,flags:1,streamId:1,payload:concat(u32(8),await crypto.sha256(record),record)}));
    let at=0;
    await receiveWrb3({
      read:async max=>{if(at>=input.length)return null;const slice=input.subarray(at,at+max);at+=slice.length;return slice;},
      write:async()=>{},close:async()=>{},
    },context({...crypto,random:async()=>unhex(auth.watchNonce),encrypt:async()=>{throw Error('WRB3 re-encrypted');}},
      ctx.accountId,ctx.readKey),auth.watchDeviceId,makeCache());

    const ranges:string[]=[];
    let repairBody=false;
    const api=new SyncV3ReaderHttp({request:async (req):Promise<HttpResponse>=>{
      const digest=req.url.split('/').at(-1);
      if(digest===catalog.manifestCid)return {status:200,headers:{},body:catalog.manifest};
      if(digest===body.manifestCid)return {status:200,headers:{},body:body.manifest};
      const wire=repairBody&&digest===body.segmentCid?body.wire:catalog.wire;
      expect(digest).toBe(wire===body.wire?body.segmentCid:catalog.segmentCid);
      const range=req.headers.Range;
      ranges.push(range);
      const [first,last]=range.slice(6).split('-').map(Number);
      return {status:206,headers:{'content-range':'bytes '+first+'-'+last+'/'+wire.length},body:wire.subarray(first,last+1)};
    }},'https://sync.example',async()=>({token:'test',deviceId:'watch'}));
    const store=new WatchSyncV3Store(database(sql),'reader',cipher,async()=>{throw Error('unexpected upload');});
    const payload={title:'Range book',chapterCount:101,bodyManifestCid:body.manifestCid,catalogCid:catalog.manifestCid};
    const book='a'.repeat(64);
    const envelope=await sealOp(ctx,{entityId:book,entityType:'book',hlc,opId:'f1234567-0000-4000-8000-123456789000',
      keyVersion:1,salt:b64url(await crypto.random(16)),nonce:b64url(await crypto.random(12))},payload);
    await store.apply(id,'1',[{envelope:{...envelope,revision:'1',lastSeq:'1',deleted:false},payload}]);
    const books=new WatchV3Books({context:ctx,api,store},async()=>{throw Error('unexpected file request');},
      makeCache(),new WatchCloudCodec(snapshotCrypto,{require(){}}),auth.watchDeviceId,async()=>{},()=>{});
    expect((await books.shelf())[0]).toMatchObject({id:'sync3:'+book,title:'Range book'});
    expect((await books.directory(book,0,1))[0].title).toBe('Chapter 1');
    expect((await books.directory(book,100,1))[0].title).toBe('Chapter 101');
    expect(await books.chapter('sync3:'+book+':101')).toMatchObject({title:'Chapter 101',content:'正文 101'});
    expect(new Set(ranges)).toEqual(new Set(['bytes=0-'+(catalog.records[0].length-1),
      'bytes='+catalog.records[0].length+'-'+(catalog.wire.length-1)]));
    expect(await makeCache().get(blobId,0)).toEqual(record);
    const target='sync3:'+book;
    expect(await books.bookOffline(target)).toBe(true);
    books.close();
    const bodyPath=[...files.keys()].find(path=>path.endsWith(blobId+'-0.bin'))!;
    const catalogPath=[...files.keys()].find(path=>path.endsWith(hex(catalog.identity.id)+'-1.bin'))!;
    files.delete(catalogPath);
    files.set(bodyPath,record.subarray(0,10));
    const cold=new WatchV3Books({context:ctx,api,store},async()=>{throw Error('unexpected file request');},
      makeCache(),new WatchCloudCodec(snapshotCrypto,{require(){}}),auth.watchDeviceId,async()=>{},()=>{});
    expect(await cold.bookOffline(target)).toBe(false);
    expect(sql.query('SELECT path FROM sync3_watch_chunks WHERE path IN (?,?)').all(bodyPath,catalogPath)).toEqual([]);
    repairBody=true;
    expect(await cold.chapter(target+':101')).toMatchObject({content:'正文 101'});
    expect(await cold.bookOffline(target)).toBe(true);
    cold.close();
  }finally{sql.close();}
});

test('shelf and reader consume an independent v2 carrier and discard it on library_changed',async()=>{
  const sql=new Database();
  try {
    const book='d'.repeat(64),entityKey='e'.repeat(64),scope={repoId:'0'.repeat(32),libraryEpoch:'1',contentGeneration:'2'};
    const url='https://watchrss.local/import-txt-novel/carrier';
    const raw=utf8(canonical({format:'watchrss-book',version:1,title:'Old book',chapterCount:1,kind:'txt',sourceUrl:url})+'\n'+
      canonical({chapterIndex:1,title:'Old chapter',contentText:'旧载体正文',contentHtml:null,url:url+'/chapter/1'})+'\n');
    const sourceHash=await cid(ctx,raw);
    const ready=await prepareCarrier({
      crypto:snapshotCrypto,signer:{sign:async()=>new Uint8Array(64).fill(1)} as unknown as SigningPort,
      alias:'test',authorDeviceId:'3'.repeat(32),scope,
      anchor:{commitOid:'commit:sha256:'+ '4'.repeat(64),revision:'1',rollbackGeneration:'0'},
      binding:{entityKey,bodyRevision:carrierBodyRevision('book',entityKey,sourceHash),kind:'book',logicalId:book},
      key:accountKey,keyVersion:1,objects:[{name:bodyObjectName('book',book),bytes:raw}],
    });
    const {carrierId}=ready.descriptor.body;
    let reset=false;
    const requests:string[]=[];
    const api=new SyncV3ReaderHttp({request:async (req):Promise<HttpResponse>=>{
      const path=req.url.split('/v3')[1];
      requests.push(path);
      if(reset)return {status:409,headers:{},body:utf8('{"error":{"code":"library_changed"}}')};
      if(path==='/legacy/carriers/'+carrierId)return {status:200,headers:{},body:utf8(canonical(ready.descriptor.body))};
      const body=ready.objects.get(path.split('/').at(-1)!);
      if(!body||req.method!=='GET')throw Error('unexpected carrier request');
      return {status:200,headers:{},body};
    }},'https://sync.example',async()=>({token:'test',deviceId:'watch'}));
    const store=new WatchSyncV3Store(database(sql),'legacy',cipher,async()=>{throw Error('unexpected upload');});
    const payload={title:'Old book',chapterCount:1,legacyBody:{carrierId,packageBytes:raw.length},sourceHash};
    const envelope=await sealOp(ctx,{entityId:book,entityType:'book',hlc,opId:'f1234567-0000-4000-8000-123456789000',
      keyVersion:1,salt:b64url(await crypto.random(16)),nonce:b64url(await crypto.random(12))},payload);
    await store.apply(id,'1',[{envelope:{...envelope,revision:'1',lastSeq:'1',deleted:false},payload}]);
    const scratch='books/.pod-write-test.part';
    let file: Uint8Array|undefined;
    const host=async<T>(method:string,args:Record<string,unknown>):Promise<T>=>{
      switch (method){
        case 'cloud.acquire':return {acquired:true} as T;
        case 'cloud.release':
        case 'file.closeText':return undefined as T;
        case 'file.createTemp':file=new Uint8Array();return {path:scratch} as T;
        case 'file.delete':file=undefined;return undefined as T;
        case 'file.write':expect(file?.length).toBe(args.expectedOffset as number);file=concat(file!,Buffer.from(String(args.dataBase64),'base64'));return {size:file.length} as T;
        case 'file.openText':return {id:'legacy-text'} as T;
        case 'file.readTextChunk':return {text:text(file!),eof:true} as T;
        case 'file.read':return {dataBase64:Buffer.from(file!.subarray(Number(args.offset),Number(args.offset)+Number(args.maxBytes))).toString('base64')} as T;
        default:throw Error(method);
      }
    };
    const books=new WatchV3Books({api,store,context:ctx},host,memoryCache(),new WatchCloudCodec(snapshotCrypto,{require(){}}),
      auth.watchDeviceId,async()=>{},()=>{});
    expect((await books.directory(book,0,1))[0].title).toBe('Old chapter');
    const chapterId='sync3:'+book+':1';
    expect(await books.chapter(chapterId)).toMatchObject({content:'旧载体正文'});
    const progress={offset:0,progress:.25,updatedAt:1700000100000};
    expect(await books.edit('sync3:'+book+':2',{progress})).toBeUndefined();
    expect(await store.intent('book_progress',book)).toBeUndefined();
    expect(await books.edit(chapterId,{progress})).toBe(true);
    expect(await books.progress(chapterId)).toEqual(progress);
    expect(file).toEqual(raw);
    expect(requests).toHaveLength(3);
    books.close();
    reset=true;
    await expect(books.directory(book,0,1)).rejects.toMatchObject({code:'library_changed'});
    expect(await store.project('book', book)).toBeUndefined();
    expect(file).toBeUndefined();
  } finally {sql.close();}
});

test('read-only account without a library makes no provisioning or v2 requests', async () => {
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'read-only', cipher, async () => new Uint8Array());
    const api = {
      status: async () => ({...status, writable: false, libraryId: null, migrationState: 'no_library' as const}),
      provision: async () => { throw Error('unexpected provisioning'); },
    };
    expect(await routeWatchSync(ctx, api, store, false, false)).toMatchObject({track: 'read_only'});
  } finally { sql.close(); }
});

test('writable account without a library never provisions when sync3_v1 is disabled', async () => {
  const f = await cloudFixture(), sql = new Database();
  try {
    const boot = f.client.bootstrap.bind(f.client);
    const store = new WatchSyncV3Store(database(sql), 'flag-off-no-library', cipher, async () => { throw Error('unexpected body'); });
    let percent = 0, provisioned = 0, v2 = 0;
    const origin = 'https://sync.example';
    f.client.bootstrap = async () => {
      const base = await boot();
      return {
        ...base,
        member: {...base.member, active: true, readable: true, writable: true},
        syncV2: {algorithm: 'ES256', receiptKeyId: 'a'.repeat(32), receiptSigningPublicKey: 'fixture'},
      };
    };
    const configTransport = {
      request: async ({url}: {url: string}) => {
        expect(url).toContain('/client-config?platform=watch');
        return {
          status: 200, headers: {},
          body: utf8(canonical({ttlSeconds: 60, features: {
            sync3_v1: {percent, salt: 'test', minAppVersionCode: 0, maxAppVersionCode: null, forced: null},
          }})),
        };
      },
    };
    const api = new SyncV3Http({request: async req => {
      const path = req.url.split('/v3')[1];
      if (path === '/status') {
        const active = provisioned > 0;
        return {status: 200, headers: {}, body: utf8(canonical({
          ...status, migrationState: active ? 'v3_ready' : 'no_library',
          libraryId: active ? id : null, writable: active,
        }))};
      }
      if (path === '/provision') {
        if (percent === 0) throw Error('unexpected provisioning when sync3_v1 is disabled');
        provisioned++;
        return {status: 200, headers: {}, body: utf8(canonical({status: 'active', libraryId: id}))};
      }
      const page = path.startsWith('/bootstrap') ? {libraryId: id, snapshotSeq: '0', hasMore: false, entities: []} :
        {libraryId: id, nextAfter: '0', hasMore: false, ops: []};
      return {status: 200, headers: {}, body: utf8(canonical(page))};
    }}, origin, async () => ({token: 'test', deviceId: 'watch'}));
    const service = new WatchCloudSyncService({
      primaryV2: true,
      open: async () => ({...f.session, syncV3: {
        sync3Enabled: async () => (await requestWatchFeature(configTransport, origin, 3, 'watch', 'sync3_v1'))?.enabled === true,
        route: (allowProvision, accountWritable) => routeWatchSync(ctx, api, store, false, allowProvision, accountWritable),
        store,
        sync: async meta => { await new SyncV3Pull(ctx, api, store).pull(meta); },
      }}),
      syncV2: async () => { v2++; return {completionError: null}; },
      exclusive: work => work(), network: async () => f.network, hash: snapshotCrypto.sha256, uuid: async () => id,
    }, enabled);

    // sync3_v1 = false (0%): must not call /provision; falls back cleanly to v2.
    expect(await service.syncNow()).toBe(true);
    expect(provisioned).toBe(0);
    expect(v2).toBe(1);
    expect(service.status.syncProtocol).toBe(2);

    // sync3_v1 = true (100%): writable account provisions and switches to v3.
    percent = 100;
    expect(await service.syncNow()).toBe(true);
    expect(provisioned).toBe(1);
    expect(service.status.syncProtocol).toBe(3);
  } finally { sql.close(); }
});

test('migration uses a sparse channel cursor and the B18 bookmark natural key', async () => {
  const url = 'https://feed.example/rss';
  const channelId = await naturalId(ctx,'channel',url);
  const sourceId = hex(await crypto.sha256(utf8(url)));
  const itemId = 'a'.repeat(64);
  const itemHash = hex(await crypto.sha256(utf8(itemId)));
  const detached = 'b'.repeat(64);
  async function* rows(): AsyncGenerator<V2MetadataRow> {
    yield {kind:'rss-state',id:'detached',deleted:false,value:{sourceId,articleIdHash:detached,isRead:true,readingPositionChangedAt:8}};
    yield {kind:'rss-state',id:'saved',deleted:false,value:{sourceId,articleIdHash:itemHash,isRead:true,readingPositionChangedAt:9,favoriteSaved:true,favoriteChangedAt:10}};
    yield {kind:'source',id:url,deleted:false,value:{url}};
    yield {kind:'article',id:itemId,deleted:false,value:{articleId:itemId,rssSourceUrl:url,url:'https://feed.example/a',updatedAt:4}};
    yield {kind:'article',id:'plain',deleted:false,value:{url:'https://feed.example/plain',rssSourceUrl:url}};
  }
  const converted: Intent[] = [];
  for await (const row of v2MetadataIntents(ctx,auth.watchDeviceId,rows())) converted.push(row);
  expect(converted.map(row=>row.entityType).sort()).toEqual(['bookmark','channel','channel_cursor']);
  expect(converted.find(row=>row.entityType==='bookmark')).toMatchObject({
    entityId:await naturalId(ctx,'bookmark',channelId+'\n'+itemId),
    payload:{channelId,itemId,starred:true,url:'https://feed.example/a'},
  });
  expect(converted.find(row=>row.entityType==='channel_cursor')).toMatchObject({entityId:channelId,
    payload:{channelId,extraReadItemIds:[itemId,detached]}});
});

test.each([null,0,100])('client config %s controls whether the Watch migration driver calls begin',async percent=>{
  const calls:string[] = [];
  const transport = {request:async ({url}: {url:string})=>{
    calls.push(url);
    if (url.endsWith('/v3/migration/begin') && percent===100)
      return {status:200,headers:{},body:utf8(canonical({status:'deferred',driverPlatform:'phone'}))};
    if (!url.includes('/client-config?')) throw Error('migration request reached backend');
    const features = percent === null ? {} : {
      sync3_v1:{percent,salt:'test',minAppVersionCode:0,maxAppVersionCode:null,forced:null},
    };
    return {status:200,headers:{},body:utf8(canonical({ttlSeconds:60,features}))};
  }};
  const origin='https://sync.example';
  const options = {transport,sync3Enabled:async()=>(await requestWatchFeature(transport,origin,3,'watch','sync3_v1'))?.enabled===true,
    host:async()=>{throw Error('unexpected host');},account:{userId:ctx.accountId,backendBaseUrl:origin,watchDeviceToken:'test'},
    legacyDeviceId:auth.watchDeviceId,keys:{accountKey:async()=>accountKey,currentKeyVersion:async()=>1}};
  const input={store:{readState:async()=>({})},assertCurrent:async()=>options.account,checkHead:async()=>({commitOid:null,serverRevision:'0'})};
  expect(await migrateV2Head(options,input as Parameters<typeof migrateV2Head>[1],
    {...status,migrationState:'not_started'},{charging:true,batteryPercent:100})).toBe(percent===100?'deferred':'ineligible');
  expect(calls).toEqual([origin+'/functions/v1/client-config?platform=watch&appVersionCode=3&installId=watch',
    ...(percent===100?[origin+'/functions/v1/sync/v3/migration/begin']:[])]);
});

test('read-only adoption preserves local edits, then writable adoption projects and captures all Watch business entities', async () => {
  const sql = new Database();
  try {
    const baseDb = database(sql);
    const db = {...baseDb, execute:async (sql:string,params?:readonly unknown[])=>baseDb.transaction([{sql,params}])};
    await initializeSchema(db,{seedBuiltinChannels:false});
    await initializeMemoSchema(db);
    const device = auth.watchDeviceId;
    const remoteDevice = auth.phoneDeviceId;
    const stamp = (at:number)=>watchHlc(at,remoteDevice);
    const feed = 'https://feed.example/rss', bookId='d'.repeat(64), bookUrl='https://watchrss.local/import-txt-novel/test';
    const itemId='b'.repeat(64), channelId = await naturalId(ctx,'channel',feed);
    const bookmarkId=await naturalId(ctx,'bookmark',channelId+'\n'+itemId);
    const noteId='memo-conflict';
    const localHash = hex(await crypto.sha256(utf8('local edit')));
    const remoteHash = hex(await crypto.sha256(utf8('phone edit')));
    const bookPayload = {bookId,fingerprint:'e'.repeat(64),title:'Local title',chapterCount:2,deletedChapters:[],
      deletionClock:0,deleted:false,deletedAt:0,updatedAt:1,sourceDeviceId:device,sourceUrl:bookUrl};
    await db.transaction([
      {sql:'INSERT INTO sync_local_identity VALUES(1,?,?)',params:[device,device]},
      {sql:'INSERT INTO channels(id,url,title,created_at) VALUES(1,?,?,1),(2,?,?,1)',params:[feed,'Old feed',bookUrl,'Local title']},
      {sql:'INSERT INTO articles(id,channel_id,title,link,pub_date,dedup_key,fetched_at) VALUES(1,1,?,?,?,?,1),(2,2,?,?,?,?,1)',
        params:['Saved item','https://feed.example/item', '2025-01-01',itemId,'Chapter 1',bookUrl+'/1',null,'c'.repeat(64)]},
      {sql:'INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,2,?,1)',
        params:[bookId,bookPayload.fingerprint,canonical(bookPayload)]},
      {sql:'INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,1,?,2,?,?)',
        params:[bookId,'chapter',bookUrl+'/1',bookUrl]},
      {sql:'INSERT INTO memo_notes VALUES(?,?,?,?,?,?,?,?,?,1,100,?,0,0)',
        params:[noteId,null,'Local','local edit','local edit',localHash,'ancestor-hash','ancestor',0,device]},
    ]);
    await installBusinessRevision(db);
    await db.execute('UPDATE memo_notes SET updated_at=110 WHERE note_id=?',[noteId]);
    expect(await db.query("SELECT 1 FROM syncv2_dirty WHERE table_name='memo_notes'")).toHaveLength(1);

    const rows = new Map<string,Entity>();
    const updates: Entity[] = [];
    const writes: Intent[] = [];
    const objects = new Map<string,Uint8Array>();
    let seq = 0;
    async function seedRow(kind: Intent['entityType'],id:string,payload:Intent['payload'],at=300) {
      payload = {...payload,futureField:[null,{value:42}]};
      const key=kind+'/'+id, revision=String(Number(rows.get(key)?.revision ?? '0')+1);
      const op=await sealOp(ctx,await randomOp(ctx,{entityType:kind,entityId:id,hlc:stamp(at),keyVersion:1}),payload);
      const row={...op,revision,lastSeq:String(++seq),deleted:!!payload.deleted};
      rows.set(key,row);
      updates.push(row);
    }
    const progress: BookProgress={bookId,readMaxOrdinal:1,readMaxHlc:stamp(300),extraRead:[],unreadExceptions:[],starredOrdinals:[1],
      deletedOrdinals:[],ordinalStamps:{1:{starred:{hlc:stamp(300),v:1}}},cursorHlc:stamp(300),currentOrdinal:1,
      currentOffsetBytes:7,currentProgressMicros:540000};
    await seedRow('folder','remote-folder',{folderId:'remote-folder',name:'Phone folder',sortOrder:2});
    await seedRow('note',noteId,{noteId,folderId:'remote-folder',title:'Phone',markdown:'phone edit',contentSha256:remoteHash});
    await seedRow('channel',channelId,{channelId,url:feed,title:'Remote feed',pinned:true});
    await seedRow('channel_cursor',channelId,{channelId,readCursorTimeMs:0,readCursorHlc:stamp(0),
      extraReadItemIds:[itemId],unreadExceptionItemIds:[],itemStamps:{[itemId]:{read:{hlc:stamp(300),v:1}}}});
    await seedRow('bookmark',bookmarkId,{bookmarkId,channelId,itemId,url:'https://feed.example/item',starred:true,readLater:true,
      updatedHlc:stamp(300),highlights:[],deletedHighlightIds:[]});
    await seedRow('book',bookId,{bookId,title:'Remote title',chapterCount:2});
    await seedRow('book_progress',bookId,{...progress});
    const v3status={...status,headSeq:String(seq)};
    const api=new SyncV3Http({request:async req=>{
      const route=req.url.split('/v3')[1], [path,query]=route.split('?');
      const json=(value:unknown)=>({status:200,headers:{},body:utf8(canonical(value))});
      if (path==='/bootstrap') return json({libraryId:id,snapshotSeq:String(seq),hasMore:false,entities:[...rows.values()]});
      if (path==='/updates') {
        const after=Number(new URLSearchParams(query).get('after'));
        return json({libraryId:id,headSeq:String(seq),nextAfter:String(seq),hasMore:false,ops:updates.filter(row=>Number(row.lastSeq)>after)});
      }
      if (path==='/blobs/check') return json({missing:JSON.parse(text(req.body!)).cids.filter((cid:string)=>!objects.has(cid)),present:[]});
      if (path.startsWith('/blobs/')) {
        const key=path.split('/').at(-1)!;
        if (req.method==='PUT') {
          objects.set(key,req.body!.slice());
          return json({});
        }
        const body=objects.get(key)!;
        if (!req.headers.Range) return {status:200,headers:{},body};
        const [start,end]=req.headers.Range.slice(6).split('-').map(Number);
        return {status:206,headers:{'Content-Range':`bytes ${start}-${end}/${body.length}`},body:body.slice(start,end+1)};
      }
      if (path==='/ops') {
        const results = [];
        for (const op of JSON.parse(text(req.body!)).ops as Op[]) {
          const key=op.entityType+'/'+op.entityId, current=rows.get(key);
          if ((current?.revision ?? '0')!==op.expectedVersion) {
            results.push({opId:op.opId,status:'conflict',currentVersion:current?.revision ?? '0',currentSeq:current?.lastSeq ?? '0',
              latestEntity:current ?? null});
            continue;
          }
          const payload=await openOp<Intent['payload']>(ctx,op);
          writes.push({entityType:op.entityType,entityId:op.entityId,payload,hlc:op.hlc,expectedVersion:op.expectedVersion});
          const row={...op,revision:String(Number(op.expectedVersion)+1),lastSeq:String(++seq)};
          rows.set(key,row);
          updates.push(row);
          results.push({opId:op.opId,status:'applied',newVersion:row.revision,seq:row.lastSeq});
        }
        return json({headSeq:String(seq),results});
      }
      throw Error(route);
    }},'https://sync.example',async()=>({token:'test',deviceId:device}));
    const store=new WatchSyncV3Store(db,'business',cipher,async()=>{throw Error('expected pre-staged note blobs');});
    const metadata={cloudRestoreMetadata:async ({itemIds}: {itemIds?:readonly number[]} = {})=>{
      const [a]=await db.query(`SELECT a.*,r.changed_at,f.saved,f.changed_at AS saved_at,w.saved AS later,w.changed_at AS later_at FROM articles a
        LEFT JOIN article_reading_state r ON r.article_id=a.id
        LEFT JOIN article_saved_states f ON f.article_id=a.id AND f.save_type='favorite'
        LEFT JOIN article_saved_states w ON w.article_id=a.id AND w.save_type='watchLater' WHERE a.id=?`,[itemIds?.[0] ?? 0]);
      return {articles:a?[{articleId:itemId,cloudReadingItemId:1,title:'Saved item',url:'https://feed.example/item',
        rssSourceUrl:feed,isRead:!!a.is_read,readingPositionChangedAt:Number(a.changed_at ?? 0),
        favoriteSaved:!!a.saved,favoriteChangedAt:Number(a.saved_at ?? 0),watchLaterSaved:!!a.later,
        watchLaterChangedAt:Number(a.later_at ?? 0),updatedAt:1735689600000}]:[],next:undefined};
    }} as ConstructorParameters<typeof WatchV3Business>[4];
    const pending = async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'folder',id:'journal-only',deleted:false,value:{name:'Unsynced v2 folder',sortOrder:0,updatedAt:99}};
    };
    const open=async()=>new WatchV3Business(db,store,ctx,api,metadata,v3status,device,pending);
    await syncWatchV3Business(ctx,api,store,{...v3status,writable:false},async()=>{throw Error('read-only adoption opened business');});
    expect(await store.adoption()).toBeUndefined();
    expect((await db.query('SELECT markdown FROM memo_notes WHERE note_id=?',[noteId]))[0]?.markdown).toBe('local edit');
    const localOnlyBookId = 'e'.repeat(64);
    const localOnlyBookPayload = {...bookPayload, bookId: localOnlyBookId, title: 'Local only book', fingerprint: 'f'.repeat(64)};
    await db.transaction([
      {sql:'INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json,registration_complete) VALUES(?,?,2,?,1)',
        params:[localOnlyBookId,localOnlyBookPayload.fingerprint,canonical(localOnlyBookPayload)]},
    ]);
    await syncWatchV3Business(ctx,api,store,v3status,open);

    expect(await store.adoption()).toMatchObject({libraryId:id});
    expect(writes.some(w => w.entityId === localOnlyBookId)).toBe(false);
    expect(writes).toContainEqual(expect.objectContaining({entityType:'note',payload:expect.objectContaining({
      conflictOfNoteId:noteId,contentSha256:localHash,
    })}));
    expect((await db.query('SELECT markdown FROM memo_notes ORDER BY markdown')).map(v=>v.markdown)).toEqual(['local edit','phone edit']);
    expect((await db.query('SELECT name FROM memo_folders ORDER BY name')).map(v=>v.name)).toEqual(['Phone folder','Unsynced v2 folder']);
    expect((await db.query('SELECT title,is_pinned FROM channels WHERE id=1'))[0]).toEqual({title:'Remote feed',is_pinned:1});
    expect((await db.query('SELECT is_read,is_saved FROM articles WHERE id=1'))[0]).toEqual({is_read:1,is_saved:1});
    expect((await db.query('SELECT save_type FROM article_saved_states WHERE article_id=1 ORDER BY save_type')).map(v=>v.save_type)).toEqual(['favorite','watchLater']);
    expect((await db.query('SELECT is_read,progress,position FROM sync_book_reading WHERE book_id=?',[bookId]))[0])
      .toEqual({is_read:1,progress:.54,position:7});
    expect(await mergeBookShelf(db,[{id:'2',url:bookUrl,title:'Remote title'}],[{id:'sync3:'+bookId,url:'cloud',title:'Remote title'}]))
      .toEqual([{id:'2',url:bookUrl,title:'Remote title',offlineBook:'sync3:'+bookId}]);
    const partialShelf={query:async(sql:string,params?:readonly unknown[])=>(
      await db.query(sql,params)).map(row=>Object.hasOwn(row,'registration_complete')?{...row,registration_complete:0}:row)};
    expect(await mergeBookShelf(partialShelf,[{id:'2',url:bookUrl,title:'Old'}],[{id:'sync3:'+bookId,url:'cloud',title:'Remote title'}]))
      .toEqual([{id:'sync3:'+bookId,url:'cloud',title:'Remote title'}]);

    writes.length=0;
    // A note edit during remote materialization must fail the SQL compare-and-swap.
    const concurrent = await open();
    const basis = await concurrent.capture();
    await seedRow('note','remote-new',{noteId:'remote-new',title:'new',markdown:'new'});
    const remoteNew=rows.get('note/remote-new')!;
    await store.apply(id,String(seq),[{envelope:remoteNew,payload:await openOp(ctx,remoteNew)}]);
    await db.execute("UPDATE memo_notes SET markdown='new local edit',updated_at=900 WHERE note_id=?",[noteId]);
    await expect(concurrent.project(basis)).rejects.toThrow('choice_stale');
    expect((await db.query('SELECT markdown FROM memo_notes WHERE note_id=?',[noteId]))[0].markdown).toBe('new local edit');

    await db.transaction([
      {sql:"UPDATE memo_folders SET name='Watch folder',updated_at=900 WHERE folder_id='remote-folder'"},
      {sql:"UPDATE channels SET title='Watch feed' WHERE id=1"},
      {sql:"UPDATE articles SET is_read=0,is_saved=0 WHERE id=1"},
      {sql:'UPDATE article_reading_state SET changed_at=900 WHERE article_id=1'},
      {sql:"UPDATE article_saved_states SET saved=0,changed_at=900 WHERE article_id=1 AND save_type='favorite'"},
      {sql:"UPDATE sync_books SET state_json=json_set(state_json,'$.title','Watch title','$.updatedAt',900) WHERE book_id=?",params:[bookId]},
      {sql:'UPDATE article_reading_state SET progress=.7,changed_at=900,position_bytes=8 WHERE article_id=2'},
    ]);
    await syncWatchV3Business(ctx,api,store,v3status,open);
    expect(writes.map(v=>v.entityType).sort()).toEqual(['book','book_progress','bookmark','channel','channel_cursor','folder','note']);
    for (const write of writes) expect(write.payload.futureField).toEqual([null,{value:42}]);
    expect(writes.find(v=>v.entityType==='bookmark')?.payload).toMatchObject({starred:false,readLater:true});
    expect(writes.find(v=>v.entityType==='book_progress')?.payload).toMatchObject({currentProgressMicros:700000,currentOffsetBytes:8});
    expect(await store.pending()).toEqual([]);
  } finally { sql.close(); }
});

async function noteSyncFixture(run: (f: Awaited<ReturnType<typeof noteSyncState>>) => Promise<void>) {
  const sql = new Database();
  try { await run(await noteSyncState(sql)); } finally { sql.close(); }
}

async function noteSyncState(sql: Database) {
  const base = database(sql);
  const db = {...base, execute: async (sql:string, params?:readonly unknown[]) => base.transaction([{sql,params}])};
  await initializeSchema(db,{seedBuiltinChannels:false});
  await initializeMemoSchema(db);
  await installBusinessRevision(db);
  const noteId = 'memo', device = 'watch';
  let clock = 100;
  const notes = new MemoRepository(db,device,()=>noteId,()=>clock++);
  const save = (markdown:string) => notes.save({noteId,markdown});
  const a = await notes.save({markdown:'A',title:'initial'});
  const objects = new Map<string,Uint8Array>(), rows = new Map<string,Entity>(), sent: Op[] = [];
  let seq = 0, lose = false;
  async function peer(markdown:string, meta: Intent['payload'] = {}) {
    const route = await randomOp(ctx,{entityType:'note',entityId:noteId,hlc:watchHlc(500+seq,'phone'),keyVersion:1});
    const op = await sealOp(ctx,route,{noteId,title:'initial',folderId:null,pinned:false,deleted:false,markdown,
      contentSha256:hex(await crypto.sha256(utf8(markdown))),...meta});
    rows.set(noteId,{...op,revision:String(++seq),lastSeq:String(seq),deleted:false});
  }
  await peer('A');
  const api = {
    async checkBlobs(_:string, cids:string[]) { return {missing:cids.filter(c=>!objects.has(c))}; },
    async putBlob(_:string, key:string, bytes:Uint8Array) { objects.set(key,bytes); },
    async blob(key:string) { return objects.get(key)!; },
    async ops(_:string, ops:Op[]) {
      sent.push(...ops);
      const results = ops.map(op=>{
        const current = rows.get(op.entityId);
        if (op.expectedVersion !== (current?.revision ?? '0')) return {opId:op.opId,status:'conflict',
          currentVersion:current!.revision,currentSeq:current!.lastSeq,latestEntity:current};
        const revision = String(Number(op.expectedVersion)+1);
        rows.set(op.entityId,{...op,revision,lastSeq:String(++seq)});
        return {opId:op.opId,status:'applied',newVersion:revision,seq:String(seq)};
      });
      if (lose) { lose = false; throw Error('lost ack'); }
      return {results,headSeq:String(seq)};
    },
  } as unknown as SyncV3Http;
  function open() {
    const store = new WatchSyncV3Store(db,'memo-sync',cipher,async()=>{throw Error('unexpected blob');});
    const business = new WatchV3Business(db,store,ctx,api,{cloudRestoreMetadata:async()=>({articles:[],next:undefined})},status,device);
    const pull = async () => store.apply(id,String(seq),await Promise.all([...rows.values()].map(async envelope =>
      ({envelope,payload:await openOp<Intent['payload']>(ctx,envelope)}))));
    const flush = () => flushOps(ctx,api,store,status,business.conflicts);
    const sync = async () => {
      await pull();
      const basis = await business.capture();
      await flush();
      await pull();
      await business.project(basis);
    };
    return {store,business,pull,flush,sync};
  }
  return {a,db,notes,save,open,peer,sent,rows,loseAck:()=>{lose=true;},...open()};
}

test('first v3 adoption uses the cloud version for a unilateral offline edit', () => noteSyncFixture(async f=>{
  await f.notes.save({noteId:'memo',markdown:'B',title:'offline title'});
  await f.sync();
  expect(f.sent.map(op=>[op.entityId,op.expectedVersion])).toEqual([['memo','1']]);
  expect(await f.notes.list()).toMatchObject([{markdown:'B',baseMarkdown:'B',title:'offline title'}]);
}));

test('lost ack A → B → C across restart retries C against the exact B commit', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  f.loseAck();
  await expect(f.sync()).rejects.toThrow('lost ack');
  await f.save('C');
  await f.open().sync();
  expect(await f.notes.list()).toMatchObject([{markdown:'C',baseMarkdown:'C'}]);
  expect(f.sent.at(-1)).toMatchObject({entityId:'memo',expectedVersion:'2'});
  expect(await f.store.pending()).toEqual([]);
}));

test('metadata-only conflict keeps the staged local body and remote metadata', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  const basis = await f.business.capture();
  await f.peer('A',{title:'phone',folderId:'f',pinned:true,tags:['tag']});
  await f.flush();
  await f.pull();
  await f.business.project(basis);
  expect(await f.notes.list()).toMatchObject([{markdown:'B',title:'phone',folderId:'f',pinned:true}]);
  const payload = await openOp<Intent['payload']>(ctx,f.rows.get('memo')!);
  expect(payload.tags).toEqual(['tag']);
  expect(payload).not.toHaveProperty('baseContentHash');
  expect(payload).not.toHaveProperty('markdown');
}));

test('another device editing after a lost ack still preserves both bodies', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  f.loseAck();
  await expect(f.sync()).rejects.toThrow('lost ack');
  await f.save('C');
  await f.peer('D');
  await f.open().sync();
  expect((await f.notes.list()).map(n=>n.markdown).sort()).toEqual(['C','D']);
  expect((await f.notes.get('memo'))?.markdown).toBe('D');
}));

test('legacy echo after v3 base advancement is harmless, a stale genuine fork is durable', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  await f.sync();
  expect((await f.notes.get('memo'))?.baseMarkdown).toBe('B');
  const repo = new MemoRepository(f.db,'watch');
  expect(await repo.applyRemote({...f.a,modifiedBy:'peer'},undefined,'echo')).toBe(0);
  expect(await repo.noteTransferReceipt('echo')).toBe(0);
  expect(await f.db.query('SELECT * FROM note_merge_conflicts')).toEqual([]);
  const fork = {...f.a,markdown:'D',plainText:'D',contentHash:hex(await crypto.sha256(utf8('D'))),modifiedBy:'peer'};
  expect(await repo.applyRemote(fork)).toBe(1);
  expect(await f.db.query('SELECT local_markdown,remote_markdown FROM note_merge_conflicts'))
    .toEqual([{local_markdown:'B',remote_markdown:'D'}]);
}));

test('an edit between acknowledgement and projection survives restart', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  const basis = await f.business.capture();
  await f.flush();
  await f.save('C');
  await f.pull();
  await expect(f.business.project(basis)).rejects.toThrow('choice_stale');
  await f.open().sync();
  expect(await f.notes.list()).toMatchObject([{markdown:'C',baseMarkdown:'C'}]);
  expect(await f.db.query('SELECT 1 FROM sync3_watch_note_ops')).toEqual([]);
}));

test('already pulled metadata-only edits survive capture with a local body edit', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  await f.peer('A',{title:'phone',pinned:true});
  await f.sync();
  expect(await f.notes.list()).toMatchObject([{markdown:'B',title:'phone',pinned:true}]);
  expect(f.sent.map(op=>op.expectedVersion)).toEqual(['2']);
}));

test('a different op with the same body as the lost write is not a self acknowledgement', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  f.loseAck();
  await expect(f.sync()).rejects.toThrow('lost ack');
  await f.save('C');
  await f.peer('B',{modifiedBy:'watch'});
  await f.open().sync();
  expect((await f.notes.list()).map(n=>n.markdown).sort()).toEqual(['B','C']);
}));

test('a later intentional legacy revert to an old body is not a stale echo', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  await f.sync();
  const b = (await f.notes.get('memo'))!;
  await f.save('C');
  await f.sync();
  const c = (await f.notes.get('memo'))!;
  expect(await f.notes.applyRemote({...f.a,modifiedBy:'peer'})).toBe(0);
  expect(await f.notes.applyRemote({...b,updatedAt:c.updatedAt+1,modifiedBy:'peer'})).toBe(1);
  expect(await f.db.query('SELECT local_markdown,remote_markdown FROM note_merge_conflicts'))
    .toEqual([{local_markdown:'C',remote_markdown:'B'}]);
}));

test('a replaced library reusing a pending revision cannot overwrite another body', () => noteSyncFixture(async f=>{
  await f.sync();
  await f.save('B');
  await f.business.capture();
  await f.store.invalidateLegacy();
  expect((await f.store.intent('note','memo'))?.expectedVersion).toBe('0');
  await f.save('C');
  await f.peer('D');
  f.rows.get('memo')!.revision = '1';
  await f.open().sync();
  expect((await f.notes.list()).map(n=>n.markdown).sort()).toEqual(['C','D']);
}));

test('foreground resumes only its own fence and never announces completion before adoption',async()=>{
  const f=await cloudFixture(),sql=new Database();
  try{
    const boot=f.client.bootstrap.bind(f.client);
    f.client.bootstrap=async()=>({...await boot(),syncV2:{algorithm:'ES256',receiptKeyId:'a'.repeat(32),receiptSigningPublicKey:'fixture'}});
    const store=new WatchSyncV3Store(database(sql),'resume-service',cipher,async()=>{throw Error('unexpected body');});
    let libraryId:string|null=null,calls=0,outcome:'waiting'|'needs_attention'|'activated'='waiting';
    const service=new WatchCloudSyncService({
      primaryV2:true,open:async()=>({...f.session,syncV3:{
        route:async()=>({track:'fenced' as const,status:{...status,migrationState:'migrating' as const,libraryId}}),
        sync3Enabled:async()=>true,store,sync:async()=>{throw Error('premature adoption');},
      }}),
      syncV2:async(_,migration)=>{
        calls++;
        expect(migration).toMatchObject({migrationState:'migrating',libraryId:id});
        return {completionError:null,migrationOutcome:outcome};
      },
      exclusive:work=>work(),network:async()=>f.network,hash:snapshotCrypto.sha256,uuid:async()=>id,
    },enabled);
    expect(await service.syncNow()).toBe(false);
    expect(calls).toBe(0);
    libraryId=id;
    for(const value of ['waiting','needs_attention','activated'] as const){
      outcome=value;
      expect(await service.syncNow()).toBe(false);
      expect(service.status.phase).toBe(value==='needs_attention'?'error':'waiting');
      expect(service.status.retryable).toBe(value!=='needs_attention');
    }
    expect(calls).toBe(3);
  } finally {sql.close();}
});
