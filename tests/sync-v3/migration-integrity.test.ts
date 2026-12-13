import {expect, test} from 'bun:test';
import {hex} from '@podjs/framework/crypto';
import {crypto} from './crypto-fixture';
import {canonical,context,text,utf8} from '../../src/sync-v3/crypto';
import {SyncV3MigrationHttp} from '../../src/sync-v3/migration-http';
import {migrateWatchMetadata, type WatchMigrationSource} from '../../src/sync-v3/migration';
import {v2MetadataIntents} from '../../src/sync-v3/v2-migration-source';
import type {Status, Entity} from '../../src/sync-v3/http';
const libraryId='66666666-7777-4888-8999-aaaaaaaaaaaa';
const ctx=context(crypto,'77777777-7777-4888-8999-aaaaaaaaaaaa',async()=>new Uint8Array(32).fill(2));
const power={enabled:true,charging:true,batteryPercent:55,v2Busy:false};
const status:Status={accountId:ctx.accountId,protocolVersion:3,migrationState:'not_started',libraryId:null,activeKeyVersion:1,headSeq:'0',retentionFloor:'1',writable:false,migrationIntegrity:1};
const hash=async(value:string)=>hex(await crypto.sha256(utf8(value)));
function isolated({lost=false,invalid=false,omit=false,remaining=200000,old=false,slow=false,ambiguous=false,skew=0,missingProof=false}={}){
 const calls:string[]=[], seen:Entity[]=[];
 let now=skew, activated=false, manifest:unknown;
 const api=new SyncV3MigrationHttp({request:async req=>{
  const path=req.url.split('/v3')[1].split('?')[0];
  calls.push(path);
  const body=req.body?JSON.parse(text(req.body)):null;
  if(path.startsWith('/migration/')&&path!=='/migration/begin'){
   expect(req.headers?.['X-WatchRSS-Library-Id']).toBe(libraryId);
   if(!old)expect(req.headers?.['X-WatchRSS-Migration-Attempt']).toBe('3');
  }
  let data:unknown;
  switch(path){
   case '/migration/begin':
    expect(req.headers?.['X-WatchRSS-Migration-Integrity']).toBe('1');
    data={status:'resumed',state:'fenced',libraryId,fenceDeadlineMs:remaining,...(!invalid&&!old?{attempt:3}:{})};break;
   case '/migration/fence':data={libraryId,sourceManifestVersion:old||missingProof?undefined:1,commitOid:'frozen',serverRevision:'9',importMode:'head',fenceDeadlineMs:remaining};break;
   case '/status':
    expect(req.headers?.['X-WatchRSS-Migration-Integrity']).toBe('1');
    data={...status,libraryId,migrationState:activated?'v3_ready':'migrating',migrationIntegrity:old?undefined:1};break;
   case '/migration/import':
    for(const op of body.ops)seen.push({...op,revision:'1',lastSeq:'1'});
    data={results:body.ops.map((op:Entity)=>({opId:op.opId,status:'applied'}))};break;
   case '/bootstrap': data={libraryId,snapshotSeq:'1',hasMore:false,entities:seen};break;
   case '/migration/activate':
    manifest=body.sourceManifest;if(ambiguous)throw Error('unknown-outcome');activated=true;
    if(lost)throw Error('lost-response');
    data={libraryId,status:'active'};break;
   case '/migration/heartbeat':data={status:'ok'};break;
   case '/migration/abort': data={status:'aborted'};break;
   default:throw Error(path);
  }
  return {status:200,headers:{},body:utf8(JSON.stringify(data))};
 }},'https://watch.example',async()=>({token:'test',deviceId:'watch'}));
 const source:WatchMigrationSource={async followHead(){if(slow)now+=32000;},async *metadataBlobs(){},
  async *intents(){ if(!omit) yield {entityType:'folder',entityId:'f',payload:{folderId:'f',name:'title'},hlc:'1735689600000-0000-dev_watch_01',expectedVersion:'0'};},
  async *frozenRows(){yield {kind:'folder',id:'f',value:{folderId:'f',name:'title'},deleted:false};}};
 return {calls,manifest:()=>manifest,run:(s:Status=status)=>migrateWatchMetadata(ctx,api,s,source,power,()=>now)};
}
test('resuming a watch fence binds all writes, verifies frozen source and reconciles a lost activation reply',async()=>{
 const x=isolated({lost:true,slow:true});
 expect(await x.run({...status,migrationState:'migrating',libraryId})).toBe('active');
 expect(x.calls).toContain('/migration/heartbeat');
 expect(x.calls).not.toContain('/migration/abort');
 expect(x.manifest()).toEqual({version:1,commitOid:'frozen',serverRevision:'9',sourceCount:1,coveredCount:1,excludedCount:0,pendingCount:0,entityDigest:await hash('folder:f\n')});
});
test('a converter that omits a frozen folder cannot activate even if the imported rows agree',async()=>{
 const x=isolated({omit:true});
 await expect(x.run()).rejects.toThrow('client_migration_source_incomplete');
 expect(x.calls).toContain('/migration/abort');
 expect(x.calls).not.toContain('/migration/activate');
});
test('a missing required attempt never sends even an unbound abort',async()=>{
 const x=isolated({invalid:true});
 await expect(x.run()).rejects.toThrow('client_migration_attempt_missing');
 expect(x.calls).toEqual(['/migration/begin']);
});
test('near-expiry fence is safely abandoned and old servers still use local reconciliation',async()=>{
 const x=isolated({remaining:30000});
 await expect(x.run()).rejects.toThrow('client_migration_deadline');
 expect(x.calls).toEqual(['/migration/begin','/migration/abort']);
 const old=isolated({old:true});
 expect(await old.run({...status,migrationIntegrity:undefined})).toBe('active');
 expect(old.manifest()).toBeUndefined();
});
test('V2 conflict branches yield stable, deduplicated V3 note copies',async()=>{
 const conflict={localMarkdown:'first',remoteMarkdown:'second',resolvedAt:0,createdAt:4};
 async function* rows(){yield {kind:'note' as const,id:'n',deleted:false,value:{noteId:'n',markdown:'first',noteConflicts:{records:[conflict,conflict,{...conflict,remoteMarkdown:'closed',resolvedAt:3}]}}};}
 const convert=async()=>{const out=[];for await(const intent of v2MetadataIntents(ctx,'dev_watch_01',rows()))out.push(intent);return out;};
 const copies=await convert();
 expect(copies).toHaveLength(2);
 expect(copies[1].entityId).toBe(await hash('v2-note-conflict-v1\n'+await hash('n')+'\n'+await hash('second')));
 expect(copies[1].payload).toMatchObject({conflictOfNoteId:'n',markdown:'second'});
 expect(canonical(copies)).toBe(canonical(await convert()));
});

import {verifyFrozenSource} from '../../src/sync-v3/migration-source-check';
import type {V2MetadataRow} from '../../src/sync-v3/business-model';
import {watchSyncV2Product} from '../../src/sync-v2/product-start';

test('frozen values guard book state, conflict bodies and source-scoped bookmark flags',async()=>{
 const url='https://a.example/feed',other='https://b.example/feed',articleIdHash=await hash('item');
 const rows:V2MetadataRow[]=[
  {kind:'book',id:'b',deleted:false,value:{chapterCount:4,deletedChapters:[3]},legacy:{carrierId:'carrier',sourceHash:'f'.repeat(64),packageBytes:22}},
  {kind:'book-reading',id:'b:1',deleted:false,value:{bookId:'b',chapterIndex:1,isRead:true,readingPositionChangedAt:2,readingPositionBytes:11}},
  {kind:'book-reading',id:'b:2',deleted:false,value:{bookId:'b',chapterIndex:2,favoriteSaved:true,favoriteChangedAt:3}},
  {kind:'note',id:'n',deleted:false,value:{pinned:true,markdown:'current',noteConflicts:{records:[{resolvedAt:0,localMarkdown:'current',remoteMarkdown:'branch'}]}}},
  {kind:'source',id:'s',deleted:false,value:{url,sourceId:'s'}},
  {kind:'source',id:'t',deleted:false,value:{url:other,sourceId:'t'}},
  {kind:'article',id:'item',deleted:false,value:{articleId:'item',rssSourceUrl:url,favoriteSaved:false,favoriteChangedAt:1}},
  ...['s','t'].map(sourceId=>({kind:'rss-state' as const,id:'rs-'+sourceId,deleted:false,value:{sourceId,articleIdHash,favoriteSaved:true,favoriteChangedAt:2}})),
 ];
 async function* input(){yield* rows;}
 const targets=new Map<string,string>();
 for await(const i of v2MetadataIntents(ctx,'dev_watch_01',input()))targets.set(i.entityType+':'+i.entityId,canonical(i.payload));
 const verify=()=>verifyFrozenSource(ctx,input(),targets,{commitOid:'commit',serverRevision:'1'},async()=>{});
 expect((await verify()).coveredCount).toBe(rows.length);
 const keys=[...targets.keys()],bookmarks=keys.filter(k=>k.startsWith('bookmark:'));
 expect(bookmarks).toHaveLength(2);
 const copy=keys.find(k=>k.startsWith('note:')&&k!=='note:n')!;
 for(const [key,patch] of [
  ['note:n',{deleted:true}],['note:n',{markdown:'stale'}],['note:n',{pinned:false}],[copy,{contentSha256:'f'.repeat(64)}],
  ['book:b',{sourceHash:'a'.repeat(64)}],['book:b',{legacyBody:{carrierId:'wrong',packageBytes:22}}],
  ['book_progress:b',{deletedOrdinals:[]}],['book_progress:b',{currentOffsetBytes:1}],
  ['book_progress:b',{starredOrdinals:[]}],['book_progress:b',{readMaxOrdinal:0,extraRead:[],readRanges:[]}],
  [bookmarks[0],{starred:false,readLater:true}],[bookmarks[0],{deleted:true}],[bookmarks[1],null],
 ] as const){
  const original=targets.get(key)!;
  if(patch)targets.set(key,canonical({...JSON.parse(original),...patch}));else targets.delete(key);
  await expect(verify()).rejects.toThrow('client_migration_source_incomplete');
  targets.set(key,original);
 }
 rows.length=0;targets.clear();
 await expect(verify()).rejects.toThrow('client_migration_source_incomplete');
});

test('cold resume opens without running a V2 round, then permits a normal round after abort',async()=>{
 const calls:string[]=[];
 const product=watchSyncV2Product({enabled:true,announced:async()=>true,install(){},
  open:async(_,resume)=>{calls.push(resume?'resume':'normal');return {ui:{},async close(){},
   async migrateV3(){calls.push('migration');return 'deferred';},
   async sync(){calls.push('sync');return {completionError:null};}};}});
 await product.start('account',true);
 await product.migrateV3({...status,migrationState:'migrating',libraryId},power);
 expect(calls).toEqual(['resume','migration']);
 await product.sync('account');
 expect(calls).toEqual(['resume','migration','sync']);
 await product.stop();
});

test('server lease time tolerates clock skew and an ambiguous activation cannot release another attempt',async()=>{
 const x=isolated({skew:900000});
 expect(await x.run({...status,serverTimeMs:0})).toBe('active');
 const ambiguous=isolated({ambiguous:true});
 await expect(ambiguous.run()).rejects.toThrow('unknown-outcome');
 expect(ambiguous.calls.at(-1)).toBe('/status');
 expect(ambiguous.calls).not.toContain('/migration/abort');
 const proof=isolated({missingProof:true});
 await expect(proof.run()).rejects.toThrow('client_migration_fence_invalid');
 expect(proof.calls).toEqual(['/migration/begin','/migration/fence','/migration/abort']);
});

test('empty notes stay valid while dangling V2 attachment references block activation',async()=>{
 for(const markdown of ['', '![photo](assets/missing.jpg)']){
  async function* rows(){yield {kind:'note' as const,id:'n',deleted:false,value:{markdown}};}
  const payload={noteId:'n',contentCid:markdown?'a'.repeat(64):null,contentSha256:await hash(markdown),contentBytes:utf8(markdown).length};
  const result=verifyFrozenSource(ctx,rows(),new Map([['note:n',canonical(payload)]]),{commitOid:'frozen',serverRevision:'1'},async()=>{});
  if(markdown)await expect(result).rejects.toThrow('client_migration_source_incomplete');
  else expect((await result).coveredCount).toBe(1);
 }
});

import {migrateV2Head} from '../../src/sync-v3/v2-migration';

test('repeated unsupported heads never consume a migration attempt, including on takeover',async()=>{
 const calls:string[]=[];
 const account={userId:ctx.accountId,backendBaseUrl:'https://watch.example',watchDeviceToken:'test'};
 const options={account,sync3Enabled:async()=>true,host:async<T>(method:string,args:Record<string,unknown>)=>{if(method==='crypto.hash')return {digestBase64:Buffer.from(await crypto.sha256(Buffer.from(String(args.dataBase64),'base64'))).toString('base64')} as T;throw Error(method);},
  legacyDeviceId:'dev_watch_01',keys:{accountKey:async()=>new Uint8Array(32),currentKeyVersion:async()=>1},
  transport:{request:async({url}:{url:string})=>{
   calls.push(url);
   return {status:200,headers:{},body:utf8(canonical({status:'defer'}))};
  }}};
 const head={commitOid:'frozen',serverRevision:'1'};
 let current=head;
 let item={kind:'asset',deleted:false,unopenable:false};
 const state={account:{oid:'frozen'},cloud:{current:{...head,rowCount:1,treeRoot:'tree'},cursor:'1'}};
 const input={store:{readState:async()=>state,cloudRows:async(_root:string,after:string)=>after?[]:[
   {row:{entityKey:'k',deleted:item.deleted},meta:{kind:item.kind,logicalId:'f',payload:{name:'title'}},
    state:{payload:{}},unopenable:item.unopenable}]},
   assertCurrent:async()=>account,checkHead:async()=>current} as unknown as Parameters<typeof migrateV2Head>[1];
 const run=(s:Status=status)=>migrateV2Head(options,input,s,power);
 for(let i=0;i<7;i++)expect(await run()).toBe('ineligible');
 expect(await run({...status,migrationState:'migrating',libraryId})).toBe('ineligible');
 item={kind:'book',deleted:false,unopenable:false};
 expect(await run()).toBe('ineligible');
 item={kind:'folder',deleted:false,unopenable:true};
 expect(await run()).toBe('ineligible');
 item.unopenable=false;
 current={...head,serverRevision:'2'};
 expect(await run()).toBe('ineligible');
 expect(calls).toEqual([]);
 current=head;
 expect(await run()).toBe('defer');
 expect(calls).toEqual([account.backendBaseUrl+'/functions/v1/sync/v3/migration/begin']);
});

test('a removed feed has no live cursor but keeps its independent bookmark',async()=>{
 const url='https://former.example/feed';
 async function* rows(){
  yield {kind:'source' as const,id:'x',deleted:true,value:{url,sourceId:'x'}};
  yield {kind:'article' as const,id:'saved',deleted:false,value:{rssSourceUrl:url,isRead:true,independentSaved:true}};
  yield {kind:'article' as const,id:'ordinary',deleted:false,value:{rssSourceUrl:url,isRead:true}};
 }
 const targets=new Map<string,string>();
 for await(const i of v2MetadataIntents(ctx,'dev_watch_01',rows()))targets.set(i.entityType+':'+i.entityId,canonical(i.payload));
 const verify=()=>verifyFrozenSource(ctx,rows(),targets,{commitOid:'frozen',serverRevision:'1'},async()=>{});
 expect(await verify()).toMatchObject({sourceCount:3,coveredCount:2,excludedCount:1});
 targets.delete([...targets.keys()].find(key=>key.startsWith('bookmark:'))!);
 await expect(verify()).rejects.toThrow('client_migration_source_incomplete');
});
