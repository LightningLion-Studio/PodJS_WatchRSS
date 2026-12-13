import {expect, test} from 'bun:test';
import {crypto} from './crypto-fixture';
import {bindNaturalIdKey, context, naturalId, utf8} from '../../src/sync-v3/crypto';
import {businessIntents, ExistingNaturalIds, type V2MetadataRow} from '../../src/sync-v3/business-model';

const accountId = '11111111-2222-4333-8444-555555555555';
const root = (v: number) => new Uint8Array(32).fill(v);
const reset = () => context(crypto, accountId, async v => v >= 3 ? root(v) : undefined);
const url = 'https://example.org/feed';
const channel = 'bb2ff1b1866477ba8188ff79c5e4f938';
const bookmark = '4498dd6394d01bc88eb86d7f19e4bd48';
const rows = async function* (): AsyncGenerator<V2MetadataRow> {
  yield {kind:'source',id:url,value:{url},deleted:false};
  yield {kind:'article',id:'cached',value:{rssSourceUrl:url,articleId:'cached',v3ItemId:'public',favoriteSaved:true, favoriteChangedAt:10},deleted:false};
  yield {kind:'folder',id:'folder',value:{name:'local'},deleted:false};
};
test('K7 cross-platform reset root stays fixed across rotation and retry', async () => {
  const ctx = reset();
  for (const activeKeyVersion of [3,4]) {
    bindNaturalIdKey(ctx, {accountId, activeKeyVersion, naturalIdKeyVersion:3}, 3);
    expect(await naturalId(ctx, 'channel', url)).toBe(channel);
    expect(await naturalId(ctx, 'bookmark',channel+'\ncached')).toBe(bookmark);
    const result = await collect(businessIntents(ctx,'device',rows(),true));
    expect(result.map(i=>i.entityId)).toEqual(['folder',channel,bookmark]);
  }
});
test('K7 absent capability, missing or mismatched chain defers RSS only, blocks migration, then rescans', async () => {
  const ctx = reset();
  for (const [version,verified] of [[undefined,3],[4,3],[3,undefined],[0,3]] as const) {
    bindNaturalIdKey(ctx,{accountId,activeKeyVersion:4,naturalIdKeyVersion:version},verified);
    const reasons:string[]=[];
    const result = await collect(businessIntents(ctx,'device',rows(),false,undefined,r=>{reasons.push(r.reason);}));
    expect(result.map(i=>i.entityId)).toEqual(['folder']);
    expect(reasons).toContain('natural_id_unavailable');
    await expect(collect(businessIntents(ctx,'device',rows(),true))).rejects.toThrow('natural_id_unavailable');
  }
  bindNaturalIdKey(ctx,{accountId,activeKeyVersion:4,naturalIdKeyVersion:3},3);
  expect((await collect(businessIntents(ctx,'device',rows(),false))).map(i=>i.entityId)).toEqual(['folder',channel,bookmark]);
});
test('K7 recovers previous channel and hash-only bookmark without issuing a second ID',async()=>{
  const ctx=reset(), known=new ExistingNaturalIds();
  const hash=Buffer.from(await crypto.sha256(utf8('cached'))).toString('hex');
  known.channel('old-channel',{canonicalUrl:url});
  known.bookmark('old-save',{channelId:'old-channel',itemId:hash,articleId:hash});
  for (const naturalIdKeyVersion of [undefined,3]) {
    bindNaturalIdKey(ctx,{accountId,activeKeyVersion:4,naturalIdKeyVersion},3);
    const result=await collect(businessIntents(ctx,'device',rows(),false,undefined,undefined,known));
    expect(result.map(i=>i.entityId)).toEqual(['folder','old-channel','old-save']);
    expect(result[2].payload).toMatchObject({bookmarkId:'old-save',itemId:hash,articleId:'cached'});
  }
});
async function collect<T>(rows:AsyncIterable<T>) {
  const out:T[]=[];
  for await (const item of rows) out.push(item);
  return out;
}

test('K7 never copies cached fields across feeds with the same article ID', async () => {
  const ctx = reset();
  bindNaturalIdKey(ctx,{accountId,activeKeyVersion:3,naturalIdKeyVersion:3},3);
  const hash = async (s:string)=>Buffer.from(await crypto.sha256(utf8(s))).toString('hex');
  const articleIdHash=await hash('123');
  async function* local(sourceId:string):AsyncGenerator<V2MetadataRow>{
    yield {kind:'source',id:url,value:{url},deleted:false};
    yield {kind:'article',id:'123',value:{rssSourceUrl:'https://other.org',url:'https://other.org/123',title:'other'},deleted:false};
    yield {kind:'rss-state',id:'save',value:{sourceId,articleIdHash,favoriteSaved:true,favoriteChangedAt:30},deleted:false};
  }
  const rows = await collect(businessIntents(ctx,'watch',local(await hash(url)),true));
  expect(rows.find(i=>i.entityType==='bookmark')?.payload).toMatchObject({channelId:channel,itemId:articleIdHash,url:'',title:''});
  await expect(collect(businessIntents(ctx,'watch',local('unknown'),true))).rejects.toThrow('rss_source_missing');
});

test('K7 public requests opt into the server dedupKey and validate key versions', async () => {
  const {SyncV3ReaderHttp}=await import('../../src/sync-v3/reader-http');
  const versions = [3,0,5,null,'3'];
  const api = new SyncV3ReaderHttp({request:async req=>{
    expect(req.headers['X-WatchRSS-Migration-Integrity']).toBe('1');
    return {status:200,headers:{},body:utf8(JSON.stringify(req.url.endsWith('/status') ?
      {protocolVersion:3,accountId,libraryId:null,activeKeyVersion:4,naturalIdKeyVersion:versions.shift(),
        writable:false,headSeq:'0',retentionFloor:'0',migrationState:'not_started'} : {}))};
  }},'https://sync.example',async()=>({deviceId:'watch',token:'test'}));
  await api.publicRecent(['test']);
  await api.publicItems('test');
  expect((await api.status()).naturalIdKeyVersion).toBe(3);
  for (let i=0;i<4;i++) await expect(api.status()).rejects.toThrow();
});

test('K7 hash-only local edit keeps the existing server article identity',async()=>{
  const ctx=reset(), known=new ExistingNaturalIds();
  const hash=async (s:string)=>Buffer.from(await crypto.sha256(utf8(s))).toString('hex');
  known.channel(channel,{canonicalUrl:url});
  known.bookmark(bookmark,{channelId:channel,itemId:'cached',articleId:'cached'});
  async function* journal():AsyncGenerator<V2MetadataRow>{
    yield {kind:'source',id:url,value:{url},deleted:false};
    yield {kind:'rss-state',id:'edit',deleted:false,value:{sourceId:await hash(url),
      articleIdHash:await hash('cached'),watchLaterSaved:true,watchLaterChangedAt:20}};
  }
  const result=await collect(businessIntents(ctx,'watch',journal(),false,undefined,undefined,known));
  expect(result[1]?.payload).toMatchObject({bookmarkId:bookmark,itemId:'cached',articleId:'cached',readLater:true});
});

test('K7 offline RSS reader matches a stored channel ID without relying on a v1 root',async()=>{
  const {WatchV3Books}=await import('../../src/sync-v3/book-reader');
  const link='https://example.org/article', manifest='a'.repeat(64);
  const store={
    async cursor(){return {libraryId:'local',after:'1'};},
    async *businessRows(kind:string){
      if(kind==='channel')yield {envelope:{entityId:channel},payload:{canonicalUrl:url}};
      if(kind==='bookmark')yield {envelope:{entityId:bookmark},payload:{url:link,channelId:channel,bodyManifestCid:manifest}};
    },
  };
  const reader=Object.assign(Object.create(WatchV3Books.prototype),{runtime:{context:reset(),store},check:async()=>{}});
  expect(await reader.rssManifest(link,url)).toBe(manifest);
  expect(await reader.rssManifest(link,'https://other.org')).toBeUndefined();
});
