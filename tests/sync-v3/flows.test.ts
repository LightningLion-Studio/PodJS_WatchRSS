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
import {bluetoothCapability, encodeFrame, FrameType, haveChunks, receiveWrb3, type BlockCache} from '../../src/sync-v3/bluetooth';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {b64url, canonical, concat, context, openOp, sealOp, text, u32, unb64url, utf8, view} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {flushOps, SyncV3Pull, type Intent} from '../../src/sync-v3/engine';
import {splitOps, SyncV3Error, SyncV3Http, type Entity, type Status} from '../../src/sync-v3/http';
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
      result = {...status, migrationState: phase, libraryId: phase === 'v3_ready' ? id : null};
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
      '/bootstrap?limit=20','/updates?limit=6&after=5']);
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
      encrypt: async () => { throw Error('unexpected_encrypt'); },
      decrypt: async () => { throw Error('unexpected_decrypt'); }};
    const bt = context(replayCrypto, ctx.accountId, ctx.readKey);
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
  expect(urls[0]).toEndWith('/bootstrap?limit=20');
  expect(urls[1]).toEndWith('/bootstrap?limit=20&cursor=opaque%2F%2B&snapshotSeq=1842');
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
        sync: async meta => { await store.markAdopted(); await new SyncV3Pull(ctx,api,store).pull(meta); },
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

test('server-elected metadata driver imports a legacy pointer and compressed reading state without uploading book bytes', async () => {
  const carrier = 'a'.repeat(32), bookId = 'b'.repeat(64), sourceHash = 'c'.repeat(64);
  const sequence: Entity[] = [];
  let calls: string[] = [], higherPriority = true;
  const source = {
    followHead: async (fence: {commitOid: string|null}) => { expect(fence.commitOid).toBe('commit:test'); },
    async *metadataBlobs(){},
    intents: () => v2MetadataIntents(ctx, 1, auth.watchDeviceId, (async function*():AsyncGenerator<V2MetadataRow>{
      yield {kind:'book-reading',id:bookId+':1',deleted:false,value:{bookId,chapterIndex:1,isRead:true,
        readingProgressMicros:500000,readingPositionBytes:40,readingPositionChangedAt:100}};
      yield {kind:'book',id:bookId,deleted:false,value:{title:'V2',bookId,chapterCount:1000,deletedChapters:[],deletionClock:0},
        legacy:{carrierId:carrier,sourceHash,packageBytes:2000}};
    })()),
  };
  const api = new SyncV3Http({request: async req => {
    const path=req.url.split('/v3')[1];
    calls.push(path);
    let value: unknown;
    if(path==='/migration/begin') value=higherPriority?{status:'deferred',driverPlatform:'phone'}:{status:'granted',libraryId:id};
    else if(path==='/migration/fence')value={libraryId:id,commitOid:'commit:test',serverRevision:'1',importMode:'head',fenceDeadlineMs:5000};
    else if(path==='/migration/import'){
      const {ops}=JSON.parse(text(req.body!));
      for(const op of ops)sequence.push({...op,revision:'1',lastSeq:String(sequence.length+1)});
      value={headSeq:'2',results:ops.map((op:Entity)=>({opId:op.opId,status:'applied',newVersion:'1',seq:'1'}))};
    }else if(path.startsWith('/bootstrap'))value={libraryId:id,snapshotSeq:'2',hasMore:false,entities:sequence};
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
  expect(calls).toEqual(['/migration/begin','/migration/fence','/migration/import','/bootstrap?limit=20','/migration/activate']);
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
      writeAtomic:async(path,wire)=>{files.set(path,wire.slice());},remove:async path=>{files.delete(path);}},'reader');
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
    const api=new SyncV3Http({request:async (req):Promise<HttpResponse>=>{
      const digest=req.url.split('/').at(-1);
      if(digest===catalog.manifestCid)return {status:200,headers:{},body:catalog.manifest};
      if(digest===body.manifestCid)return {status:200,headers:{},body:body.manifest};
      expect(digest).toBe(catalog.segmentCid); // A body Range would fail this assertion.
      const range=req.headers.Range;
      ranges.push(range);
      const [first,last]=range.slice(6).split('-').map(Number);
      return {status:206,headers:{'content-range':'bytes '+first+'-'+last+'/'+catalog.wire.length},body:catalog.wire.subarray(first,last+1)};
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
    books.close();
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
    const api=new SyncV3Http({request:async (req):Promise<HttpResponse>=>{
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
    expect(await books.chapter('sync3:'+book+':1')).toMatchObject({content:'旧载体正文'});
    expect(file).toEqual(raw);
    expect(requests).toHaveLength(3);
    books.close();
    reset=true;
    await expect(books.directory(book,0,1)).rejects.toMatchObject({code:'library_changed'});
    expect(await store.project('book', book)).toBeUndefined();
    expect(file).toBeUndefined();
  } finally {sql.close();}
});
