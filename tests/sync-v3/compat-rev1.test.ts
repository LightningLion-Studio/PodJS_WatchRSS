import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {bookProgress, businessIntents, overlayUnknown, watchHlc, type V2MetadataRow} from '../../src/sync-v3/business-model';
import {canonical, context, openOp, planes, randomOp, sealOp, utf8, type EntityType} from '../../src/sync-v3/crypto';
import {flushOps, resolveConflictIntents, SyncV3Pull, type Intent, type Payload} from '../../src/sync-v3/engine';
import {SyncV3Http, type Entity, type Op, type Status} from '../../src/sync-v3/http';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {crypto} from './crypto-fixture';

const account = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const key = new Uint8Array(32).fill(1);
const ctx = context(crypto, account, async v => v === 1 ? key : undefined);
const status: Status = {accountId:account, libraryId:account, protocolVersion:3, migrationState:'v3_ready',
  headSeq:'4', retentionFloor:'0', writable:true, activeKeyVersion:1};
const hlc = (at: number) => watchHlc(at, 'watch');
const options = {references:async () => ({}), itemTimes:async () => ({}), copyId:async () => 'copy'};
const intent = (entityType: EntityType, payload: Payload): Intent =>
  ({entityType, entityId:'item', hlc:hlc(2), expectedVersion:'0', payload});
async function entity(kind: EntityType, payload: Payload, seq = '1'): Promise<Entity> {
  const route = await randomOp(ctx, {entityType:kind, entityId:'item'+seq, hlc:hlc(1), keyVersion:1});
  return {...await sealOp(ctx, route, payload), lastSeq:seq, revision:'1', deleted:payload.deleted === true};
}
function makeStore(sql: Database) {
  return new WatchSyncV3Store({
    query:async (s,p=[]) => sql.query(s).all(...p as any[]) as Record<string, unknown>[],
    transaction:async stmts => { sql.transaction(() => {
      for (const {sql:s,params:p} of stmts) sql.query(s).run(...(p ?? []) as any[]);
    })(); },
  }, 'account', {seal:async (_,v) => canonical(v),open:async (_,v) => JSON.parse(v)}, async () => new Uint8Array());
}
const kindFields: Record<EntityType,Payload> = {
  folder:{name:'name'}, book:{title:'title'}, channel:{title:'title'}, bookmark:{starred:true,highlights:[],deletedHighlightIds:[]},
  note:{noteId:'item',contentSha256:'abc'}, book_progress:{...bookProgress('item',1,[],0,[],hlc)},
  channel_cursor:{channelId:'item',readCursorTimeMs:0,readCursorHlc:hlc(1),unreadExceptionItemIds:[],extraReadItemIds:[],itemStamps:{}},
};

test('TV-21 canonical extension bytes round trip with a fixed encryption route', async () => {
  const payload = {future:[Number.MAX_SAFE_INTEGER,'字',null,{order:[2,1]}]};
  const env = await entity('note',payload);
  const decoded = await openOp<Payload>(ctx,env);
  expect(canonical(decoded)).toBe(canonical(payload));
  expect((await sealOp(ctx,env,decoded)).ciphertext).toBe(env.ciphertext);
});

for (const kind of Object.keys(planes) as EntityType[]) {
  test(kind+' TV-22/23/24 edit, conflict, and tombstone', async () => {
    const fields = kindFields[kind];
    const localFields = kind === 'book_progress' ? {...fields,cursorHlc:hlc(3),currentOrdinal:1}
      : kind === 'folder' ? {...fields,name:'local'} : fields;
    const base = {...localFields,x:1,y:[1]}, remote = {...fields,x:2,z:null};
    const edit = overlayUnknown(intent(kind,fields),remote,base);
    expect(edit.payload).toEqual({...fields,x:2,y:[1],z:null});
    expect(edit.payload.y).not.toBe(base.y);
    const tomb = overlayUnknown(intent(kind,{...base,deleted:true}),remote,base);
    const expectedTomb: Payload = {deleted:true,deletedAtMs:2};
    if (kind === 'bookmark') Object.assign(expectedTomb,{highlights:[],deletedHighlightIds:[]});
    if (kind === 'note') expectedTomb.noteId = 'item';
    expect(canonical(tomb.payload)).toBe(canonical(expectedTomb));
    expect(utf8(canonical(tomb.payload)).length).toBeLessThanOrEqual(496);
    const latestEntity = await entity(kind,remote);
    const unchanged = {...intent(kind,fields),entityId:latestEntity.entityId};
    expect(await resolveConflictIntents(ctx,unchanged,{
      status:'conflict',currentVersion:'1',currentSeq:'1',opId:'attempt',latestEntity,
    },options)).toEqual([]);
    for (const time of [0,2]) {
      const local = {...intent(kind,base),entityId:latestEntity.entityId,hlc:hlc(time)};
      const [merged] = await resolveConflictIntents(ctx,local,{
        status:'conflict',currentVersion:'1',currentSeq:'1',opId:'attempt',latestEntity,
      },options);
      expect(merged?.payload).toMatchObject({x:2,y:[1],z:null});
      if (kind === 'book_progress') expect(merged.payload.currentOrdinal).toBe(1);
      if (kind === 'folder') expect(merged.payload.name).toBe(time===2 ? 'local' : 'name');
    }
  });
}

test('TV-23 note copy inherits extensions from the live side of a delete conflict', async () => {
  for (const deleted of [true,false]) {
    const latestEntity = await entity('note',{noteId:'item1',deleted,x:2,z:3});
    const local = {...intent('note',{noteId:'item1',deleted:!deleted,x:1,y:1}),entityId:'item1'};
    const edits = await resolveConflictIntents(ctx,local,{
      status:'conflict',latestEntity,currentVersion:'1',currentSeq:'1',opId:'attempt',
    },options);
    const copy = edits.find(e => e.entityId === 'copy')!;
    expect(copy.payload.x).toBe(deleted ? 1 : 2);
    expect(copy.payload).not.toHaveProperty(deleted ? 'z' : 'y');
  }
});

test('TV-25 mixed snapshot and update pages skip unknown live rows and tombstones before key lookup', async () => {
  const sql = new Database();
  try {
    const store = makeStore(sql);
    const page = async (start: number) => Promise.all([1,2,3,4].map(async n => {
      const e = await entity('folder',{name:'folder'},String(start+n));
      return n === 2 || n === 3 ? {...e,entityType:'future' as EntityType,keyVersion:99,deleted:n===3} : e;
    }));
    const snapshot = await page(0), ops = await page(4);
    const keys: number[] = [];
    const pull = new SyncV3Pull({...ctx,readKey:async v => {keys.push(v);return ctx.readKey(v);}},{
      bootstrap:async () => ({libraryId:account,snapshotSeq:'4',entities:snapshot,hasMore:false,nextCursor:null}),
      updates:async () => ({libraryId:account,headSeq:'8',nextAfter:'8',ops:ops.map(e => ({...e,seq:e.lastSeq})),hasMore:false}),
    },store);
    await pull.pull(status);
    expect(keys).toEqual([1,1,1,1]);
    expect(await store.cursor()).toMatchObject({after:'8'});
    expect(await store.quarantined()).toEqual([]);
    expect(await store.pending()).toEqual([]);
    for (const n of [1,4,5,8]) expect(await store.project('folder','item'+n)).toBeDefined();
  } finally { sql.close(); }
});

test('TV-26 additive and baseline status, revision header only on backend requests', async () => {
  const headers: Record<string,string>[] = [];
  const extra = {protocol:{rev:9,features:['future']},future:true,blobTransport:{directDownload:false,directUpload:false,
    maxIntentBatch:1,maxDownloadBatch:1,presignTtlSeconds:1,future:true}};
  const api = new SyncV3Http({request:async req => {
    headers.push(req.headers);
    return {status:200,headers:{},body:utf8(canonical({...status,...(headers.length === 1 ? extra : {})}))};
  }},'https://api.example.com',async () => ({token:'token',deviceId:'watch'}));
  expect((await api.status()).protocolVersion).toBe(3);
  expect((await api.status()).protocolVersion).toBe(3);
  await api.directSend('GET','https://oss.example.com/object',{'x-WATCHRSS-Sync-revision':'9',Accept:'*/*'});
  expect(headers.slice(0,2).map(h => h['X-WatchRSS-Sync-Revision'])).toEqual(['1','1']);
  expect(headers[2]).toEqual({Accept:'*/*'});
});

test('TV-28 oversize overlay retains the complete intent, missing key retries after backoff', async () => {
  const sql = new Database();
  try {
    const store = makeStore(sql);
    const future = 'x'.repeat(4000);
    const large = overlayUnknown(intent('folder',{name:'n'.repeat(120)}),{future});
    await store.queue(large);
    const written: string[] = [];
    const api = {ops:async (_:string,ops:Op[]) => {
      written.push(...ops.map(o => o.entityId));
      return {headSeq:'1',results:ops.map(o => ({opId:o.opId,status:'applied' as const,seq:'1',newVersion:'1'}))};
    },checkBlobs:async () => ({missing:[],present:[]}),putBlob:async () => {throw Error('unexpected blob');}};
    await flushOps(ctx,api,store,status,options,() => 1000);
    expect(await store.quarantinedIntents()).toMatchObject([{reason:'entity_too_large',intent:large}]);
    const small = {...intent('folder',{name:'ok'}),entityId:'small'};
    await store.queue(small);
    const rotated = {...status,activeKeyVersion:2};
    await flushOps(ctx,api,store,rotated,options,() => 2000);
    expect((await store.quarantinedIntents()).find(r => r.entityId==='small')).toMatchObject({
      reason:'client_key_unavailable',nextRetryAt:62000,intent:small});
    const restored = context(crypto,account,async () => key);
    await flushOps(restored,api,store,rotated,options,() => 61999);
    expect(written).toEqual([]);
    await flushOps(restored,api,store,rotated,options,() => 62000);
    expect(written).toEqual(['small']);
    expect(await store.quarantinedIntents()).toMatchObject([{reason:'entity_too_large',intent:large}]);
  } finally { sql.close(); }
});

test('K7 migrated channel and bookmark read key 1 in a rotated key ring', async () => {
  const versions: number[] = [];
  const rotated = context(crypto,account,async v => {versions.push(v);return v===1 ? key : new Uint8Array(32).fill(2);});
  const url = 'https://example.com/feed';
  async function* rows(): AsyncGenerator<V2MetadataRow> {
    yield {kind:'source',id:'feed',deleted:false,value:{url}};
    yield {kind:'article',id:'article',deleted:false,value:{rssSourceUrl:url,favoriteSaved:true}};
  }
  const ids: string[] = [];
  for await (const row of businessIntents(rotated,'watch',rows(),true)) ids.push(row.entityId);
  // Same rotated-ring fixture evaluated with the phone and Mini Program codecs.
  expect(ids).toEqual(['8fbc363294b17607e8bbd00cf119ccad','b4815d0fa2357ab908694782dff98786']);
  expect(versions).toEqual([1,1,1]);
});

test('SyncV3Http omits maxBytes and retries once when an older backend rejects maxBytes with 400 invalid_request', async () => {
  const urls: string[] = [];
  const api = new SyncV3Http({request: async req => {
    urls.push(req.url);
    if (req.url.includes('maxBytes=')) {
      return {status: 400, headers: {}, body: utf8(canonical({error: {code: 'invalid_request', message: 'unknown field maxBytes'}}))};
    }
    if (req.url.includes('/bootstrap')) {
      return {status: 200, headers: {}, body: utf8(canonical({libraryId: account, snapshotSeq: '10', hasMore: false, nextCursor: null, entities: []}))};
    }
    return {status: 200, headers: {}, body: utf8(canonical({libraryId: account, headSeq: '12', hasMore: false, nextAfter: '12', ops: []}))};
  }}, 'https://api.example.com', async () => ({token: 'token', deviceId: 'watch'}));

  const upd = await api.updates('10', account);
  expect(upd.nextAfter).toBe('12');
  const boot = await api.bootstrap(undefined, undefined, account);
  expect(boot.snapshotSeq).toBe('10');
  expect(urls).toEqual([
    'https://api.example.com/functions/v1/sync/v3/updates?limit=100&maxBytes=262144&after=10',
    'https://api.example.com/functions/v1/sync/v3/updates?limit=100&after=10',
    'https://api.example.com/functions/v1/sync/v3/bootstrap?limit=200',
  ]);
});
