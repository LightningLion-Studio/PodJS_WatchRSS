import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import type {SqlDatabase} from '../../src/core/types.ts';
import {DouyinSqlStateStorage,type DouyinStateChange} from '../../src/douyin/state-storage.ts';
import {DouyinHistoryStore,HISTORY_INDEX_KEY,historyRowKey,compactDouyinHistory} from '../../src/douyin/history-store.ts';
import {DouyinFeedStore,FEED_KEY,RECENT_KEY,QUEUE_KEY,PLAYBACK_ITEMS_KEY,snapshotRecordKey,playbackItemKey,normalizeItems,normalizeItemsInTurns} from '../../src/douyin/feed-store.ts';
import {douyinCodecRuntimePolicy} from '../../src/douyin/playback-selector.ts';
import {DouyinClient} from '../../src/douyin/client.ts';
import type {DouyinItem} from '../../src/douyin/types.ts';
const item=(id:string):DouyinItem=>({awemeId:id,description:'title '+id,authorName:'作者🙂',authorId:'discard',createdAtSeconds:9,likeCount:3,commentCount:4,shareCount:5,collectCount:6,playUrl:'https://video/'+id,coverUrl:'https://cover/'+id,durationMs:100,variants:[{playUrl:'https://selected/'+id,codec:'h264',width:960,height:540,bitrate:10}]});
function fixture(batchReadsYield=false){
 const raw=new Database(':memory:'),legacy=new Map<string,string>();let transactions=0,failAt=0,removeFailures=0;const reads:string[]=[],changes:DouyinStateChange[][]=[];
 const db:SqlDatabase={query:async(sql,params=[])=>raw.query(sql).all(...params as any[]) as any,execute:async(sql,params=[])=>{raw.query(sql).run(...params as any[]);},transaction:async statements=>{transactions++;if(failAt===transactions)throw Error('disk failure');raw.transaction(()=>{for(const s of statements)raw.query(s.sql).run(...(s.params??[]) as any[]);})();}};
 const storage=new DouyinSqlStateStorage(async()=>db,{get:async key=>{reads.push(key);return legacy.get(key)??null;},set:async()=>{throw Error('legacy is read-only');},remove:async key=>{if(removeFailures-->0)throw Error('cleanup failure');legacy.delete(key);}},{batchReadsYield});
 const apply=storage.apply.bind(storage);storage.apply=async c=>{changes.push(c.map(x=>({...x})));await apply(c);};
 return {raw,legacy,storage,reads,changes,failNext:()=>failAt=transactions+1,failAfter:(n:number)=>failAt=transactions+n,failCleanup:()=>removeFailures=1};
}
test('migrates complete legacy history to native display fields and native 200/1000 bounds, preserving order, selected URL and times',async()=>{
 const f=fixture();try{
 const entries:{item:DouyinItem&{unneeded?:string};watchedAtMillis:number}[]=Array.from({length:240},(_,i)=>({item:{...item(String(i)),unneeded:'x'.repeat(4000)},watchedAtMillis:1000-i}));entries.splice(2,0,entries[0]!,{item:{...item('invalid'),playUrl:'',variants:[]},watchedAtMillis:1});
 f.legacy.set('douyin.history.v1',JSON.stringify(entries));f.legacy.set('douyin.watched.v1',JSON.stringify([...Array.from({length:1020},(_,i)=>String(i)),'20']));
 const h=new DouyinHistoryStore(f.storage);const actual=await h.list();expect(actual).toHaveLength(200);expect(actual.map(e=>e.item.awemeId)).toEqual(Array.from({length:200},(_,i)=>String(i)));expect(actual[0]).toMatchObject({watchedAtMillis:1000,item:{description:'title 0',authorName:'作者🙂',playUrl:'https://selected/0',variants:[],authorId:'',durationMs:0}});
 const persisted=JSON.parse((await f.storage.get(historyRowKey(0)))!);expect(Object.keys(persisted).sort()).toEqual(['awemeId','title','author','coverUrl','playUrl','likeCount','watchedAt'].sort());expect(JSON.stringify(persisted)).not.toContain('unneeded');expect((await h.watched()).length).toBe(1000);expect((await h.watched()).at(-1)).toBe('20');expect(f.legacy.size).toBe(0);
 const restart=new DouyinHistoryStore(f.storage);expect(await restart.list()).toEqual(actual);expect(await restart.watched()).toEqual(await h.watched());
 }finally{f.raw.close();}
});
test('one playback write updates just one compact row and the index, not old history or other rows; revisits and watched-only keep native semantics',async()=>{
 const f=fixture();try{let h=new DouyinHistoryStore(f.storage);await h.initialize();for(let i=0;i<205;i++)await h.record(item(String(i)),i);
 expect((await h.list()).map(e=>e.item.awemeId)).toEqual(Array.from({length:200},(_,i)=>String(204-i)));
 f.changes.length=0;f.reads.length=0;await h.record({...item('10'),description:'updated'},999);expect(f.changes).toHaveLength(1);expect(f.changes[0]).toHaveLength(2);expect(f.changes[0]![0]!.key).toStartWith('douyin.history.row.v2.');expect(f.changes[0]![0]!.value!.length).toBeLessThan(500);expect(f.reads).toEqual([]);expect((await h.list())[0]).toMatchObject({watchedAtMillis:999,item:{awemeId:'10',description:'updated'}});
 for(let i=0;i<1005;i++)await h.mark('watched-'+i);expect(await h.watched()).toHaveLength(1000);expect((await h.watched())[0]).toBe('watched-5');expect(await h.list()).toHaveLength(200);
 h=new DouyinHistoryStore(f.storage);expect((await h.list())[0]!.item.awemeId).toBe('10');await h.clear();expect(await h.list()).toEqual([]);expect(await h.watched()).toEqual([]);expect(f.raw.query("SELECT count(*) n FROM douyin_local_state WHERE key LIKE 'douyin.history.row.v2.%'").get()).toEqual({n:0});
 }finally{f.raw.close();}
});
test('migration interruption never publishes partial rows or removes legacy input; retry is idempotent',async()=>{
 const f=fixture();try{const input=JSON.stringify(Array.from({length:25},(_,i)=>({item:item(String(i)),watchedAtMillis:i})));f.legacy.set('douyin.history.v1',input);f.failAfter(2);
 await expect(new DouyinHistoryStore(f.storage).initialize()).rejects.toThrow('disk failure');expect(await f.storage.get(HISTORY_INDEX_KEY)).toBeNull();expect(f.legacy.get('douyin.history.v1')).toBe(input);
 const h=new DouyinHistoryStore(f.storage);expect(await h.list()).toHaveLength(25);expect(f.legacy.has('douyin.history.v1')).toBe(false);
 }finally{f.raw.close();}
});
test('cleanup interruption retries the published migration, never reimports stale legacy over new history',async()=>{
 const f=fixture();try{f.legacy.set('douyin.history.v1',JSON.stringify([{item:item('old'),watchedAtMillis:1}]));f.failCleanup();await expect(new DouyinHistoryStore(f.storage).initialize()).rejects.toThrow('cleanup failure');expect(await f.storage.get(HISTORY_INDEX_KEY)).not.toBeNull();
 const h=new DouyinHistoryStore(f.storage);await h.record(item('new'),2);expect((await h.list()).map(e=>e.item.awemeId)).toEqual(['new','old']);expect(f.legacy.size).toBe(0);
 }finally{f.raw.close();}
});
test('failed update rolls back row and index together; concurrent clear is ordered and cannot resurrect history',async()=>{
 const f=fixture();try{const h=new DouyinHistoryStore(f.storage);await h.record(item('a'),1);f.failNext();await expect(h.record({...item('a'),description:'wrong'},2)).rejects.toThrow('disk failure');expect((await h.list())[0]!.item.description).toBe('title a');
 await Promise.all([h.record(item('b'),3),h.record(item('c'),4),h.clear()]);expect(await h.list()).toEqual([]);expect(await h.watched()).toEqual([]);
 f.legacy.set('douyin.history.v1','broken');await h.clear();expect(await new DouyinHistoryStore(f.storage).list()).toEqual([]);
 }finally{f.raw.close();}
});
test('invalid old history is retained on migration failure; no empty success marker hides it',async()=>{
 const f=fixture();try{f.legacy.set('douyin.history.v1','{');await expect(new DouyinHistoryStore(f.storage).initialize()).rejects.toThrow();expect(f.legacy.get('douyin.history.v1')).toBe('{');expect(await f.storage.get(HISTORY_INDEX_KEY)).toBeNull();}finally{f.raw.close();}
});
test('playback snapshots incrementally share full item records, retain fresher variants and anchor/order across restart, and collect only unreferenced rows',async()=>{
 const f=fixture();try{let feed=new DouyinFeedStore(f.storage);const items=Array.from({length:40},(_,i)=>item(String(i))),snapshot={items,cursor:'tail',hasMore:true,anchorAwemeId:'10',savedAtMillis:100,resolved:Object.fromEntries(items.map(x=>[x.awemeId,100]))};await feed.save(QUEUE_KEY,snapshot);
 f.changes.length=0;await feed.save(QUEUE_KEY,{...snapshot,anchorAwemeId:'11'});expect(f.changes.flat().some(c=>c.key.startsWith('douyin.playback-item.v2.'))).toBe(false);
 items[2]!.description='in-place update';await feed.save(QUEUE_KEY,{...snapshot,anchorAwemeId:'11'});expect((await feed.read(QUEUE_KEY)).items[2]!.description).toBe('in-place update');
 const newer={...items[0]!,playUrl:'https://new',variants:[]};await feed.save(FEED_KEY,{...snapshot,items:[newer],resolved:{'0':200}});await feed.save(RECENT_KEY,{...snapshot,items:[items[0]!],anchorAwemeId:'0',resolved:{'0':100}});
 feed=new DouyinFeedStore(f.storage);expect((await feed.bootstrap()).items[0]!.playUrl).toBe('https://new');const restored=await feed.read(QUEUE_KEY);expect(restored.items.slice(1)).toEqual(items.slice(1).map(x=>({...x,playUrl:'https://selected/'+x.awemeId})));expect(restored).toMatchObject({anchorAwemeId:'11',cursor:'tail',hasMore:true});
 await feed.save(QUEUE_KEY,{...snapshot,items:[items[1]!],anchorAwemeId:'1'});expect(JSON.parse((await f.storage.get(PLAYBACK_ITEMS_KEY))!).sort()).toEqual(['0','1']);await feed.clear();expect((await feed.read(QUEUE_KEY)).items).toEqual([]);expect(f.raw.query('SELECT count(*) n FROM douyin_local_state').get()).toEqual({n:0});
 }finally{f.raw.close();}
});
test('legacy queue migration keeps complete playback metadata and refuses cleanup until the new snapshot commits',async()=>{
 const f=fixture();try{const legacy={items:[item('a'),item('b')],anchorAwemeId:'b',cursor:'c',hasMore:false,savedAtMillis:1,resolved:{a:1,b:1}};f.legacy.set(QUEUE_KEY,JSON.stringify(legacy));f.failNext();await expect(new DouyinFeedStore(f.storage).read(QUEUE_KEY)).rejects.toThrow('disk failure');expect(f.legacy.has(QUEUE_KEY)).toBe(true);expect(await f.storage.get(snapshotRecordKey(QUEUE_KEY))).toBeNull();
 const feed=new DouyinFeedStore(f.storage),restored=await feed.read(QUEUE_KEY);expect(restored.items.map(x=>x.playUrl)).toEqual(['https://selected/a','https://selected/b']);expect(restored.items[0]!.variants).toEqual(item('a').variants);expect(restored).toMatchObject({anchorAwemeId:'b',cursor:'c',hasMore:false,resolved:{a:1,b:1}});expect(f.legacy.has(QUEUE_KEY)).toBe(false);
 }finally{f.raw.close();}
});
test('production-default client uses incremental worker storage without a clock/signer injection or remote history request',async()=>{
 const f=fixture();try{let requests=0;const secure={get:async()=>null,set:async()=>{},remove:async()=>{}};const client=new DouyinClient({secureStorage:secure,historyStorage:f.storage,transport:{request:async()=>{requests++;throw Error('no network');}}});await client.prepareHistory();const start=Date.now();await client.recordHistory(item('default'));expect((await client.listHistory())[0]!.watchedAtMillis).toBeGreaterThanOrEqual(start);expect(requests).toBe(0);expect(compactDouyinHistory(item('default'),1)!.playUrl).toBe('https://selected/default');}finally{f.raw.close();}
});

test('native validity rejects an empty selected playUrl; unsupported old HEVC does not erase display history',()=>{
 expect(compactDouyinHistory({...item('invalid'),playUrl:' '},1)).toBeNull();
 const hevc={...item('old'),variants:[{playUrl:'https://video/old',codec:'h265' as const,width:960,height:540,bitrate:10}]};
 expect(compactDouyinHistory(hevc,1)).toMatchObject({awemeId:'old',playUrl:'https://video/old'});
});

test('preferred playback memo retains unchanged DTO identity, but scalar or in-place variant changes invalidate it',()=>{
 const video=item('memo');const selected=normalizeItems([video])[0]!;expect(normalizeItems([video])[0]).toBe(selected);
 video.description='new';expect(normalizeItems([video])[0]!.description).toBe('new');
 video.variants[0]!.playUrl='https://new-selected';expect(normalizeItems([video])[0]!.playUrl).toBe('https://new-selected');
 video.variants.push({codec:'h264',playUrl:'https://better',width:960,height:540,bitrate:5});expect(normalizeItems([video])[0]!.playUrl).toBe('https://better');
 video.awemeId='  trim  ';expect(normalizeItems([video])[0]!.awemeId).toBe('trim');
});

test('memo byte eviction preserves every durable playback row and fresher source across restart',async()=>{
 const f=fixture();try{
 const feed=new DouyinFeedStore(f.storage),items=Array.from({length:10},(_,i)=>({...item('budget-'+i),description:'x'.repeat(250000)}));
 const snapshot={items,cursor:'tail',hasMore:false,anchorAwemeId:items[4]!.awemeId,savedAtMillis:200,resolved:Object.fromEntries(items.map(x=>[x.awemeId,200]))};
 await feed.save(QUEUE_KEY,snapshot);const stats=feed.memoryStats();expect(stats.encodedBytes).toBeLessThanOrEqual(4*1024*1024);expect(stats.persistedBytes).toBeLessThanOrEqual(4*1024*1024);expect(stats.preferredBytes).toBeLessThanOrEqual(2*1024*1024);
 expect(stats.encodedEntries).toBeLessThan(items.length);await feed.save(QUEUE_KEY,{...snapshot,anchorAwemeId:items[5]!.awemeId});
 const restored=await new DouyinFeedStore(f.storage).read(QUEUE_KEY);expect(restored.items).toEqual(items.map(x=>({...x,playUrl:x.variants[0]!.playUrl})));expect(restored.anchorAwemeId).toBe(items[5]!.awemeId);
 }finally{f.raw.close();}
});

test('scalar memo compares equivalent DTO clones and detects nested mirror changes without a JSON copy',async()=>{
 const f=fixture();try{
 const feed=new DouyinFeedStore(f.storage),video=item('mirrors');video.variants[0]!.playUrls=['https://mirror/old'];
 const snapshot={items:[video],cursor:null,hasMore:false,anchorAwemeId:video.awemeId,savedAtMillis:1,resolved:{[video.awemeId]:1}};
 await feed.save(QUEUE_KEY,snapshot);f.changes.length=0;
 const clone=JSON.parse(JSON.stringify(video)) as DouyinItem;
 await feed.save(QUEUE_KEY,{...snapshot,items:[clone]});
 expect(f.changes.flat().filter(x=>x.key.startsWith('douyin.playback-item.v2.'))).toEqual([]);
 clone.variants[0]!.playUrls![0]='https://mirror/new';
 await feed.save(QUEUE_KEY,{...snapshot,items:[clone]});
 expect((await new DouyinFeedStore(f.storage).read(QUEUE_KEY)).items[0]!.variants[0]!.playUrls).toEqual(['https://mirror/new']);
 }finally{f.raw.close();}
});

test('unchanged live DTOs survive byte-memo eviction without repeated item reads; newer revisions invalidate them',async()=>{
 const f=fixture();try{
 const feed=new DouyinFeedStore(f.storage),items=Array.from({length:12},(_,i)=>({...item('live-'+i),description:'x'.repeat(250000)}));
 const snapshot={items,cursor:null,hasMore:false,anchorAwemeId:items[0]!.awemeId,savedAtMillis:1,resolved:Object.fromEntries(items.map(x=>[x.awemeId,100]))};
 await feed.save(QUEUE_KEY,snapshot);expect(feed.memoryStats().persistedEntries).toBeLessThan(items.length);
 let reads=0;const get=f.storage.get.bind(f.storage);f.storage.get=async key=>{if(key.startsWith('douyin.playback-item.v2.'))reads++;return get(key);};
 await feed.save(QUEUE_KEY,snapshot);expect(reads).toBe(0);
 const newer={...items[0]!,description:'newer durable item'};
 await feed.save(FEED_KEY,{...snapshot,items:[newer],resolved:{[newer.awemeId]:200}});
 await feed.save(QUEUE_KEY,snapshot);
 expect((await new DouyinFeedStore(f.storage).read(QUEUE_KEY)).items[0]!.description).toBe('newer durable item');
 items[1]!.description='edited in place';await feed.save(QUEUE_KEY,snapshot);
 expect((await new DouyinFeedStore(f.storage).read(QUEUE_KEY)).items[1]!.description).toBe('edited in place');
 await feed.clear();await feed.save(QUEUE_KEY,snapshot);expect((await feed.read(QUEUE_KEY)).items).toHaveLength(12);
 }finally{f.raw.close();}
});

test('incremental normalization preserves cross-batch deduplication and order while allowing another host turn',async()=>{
 const items=Array.from({length:80},(_,i)=>item(String(i)));items.splice(5,0,{...items[0]!}, {...items[1]!,awemeId:' 1 '});
 let turns=0;const timer=setInterval(()=>turns++,0);
 try{expect(await normalizeItemsInTurns(items,40)).toEqual(normalizeItems(items).slice(0,40));expect(turns).toBeGreaterThan(1);}
 finally{clearInterval(timer);}
});

test('RVRESCAP4-03 rewrites all affected snapshots by source and preserves unrelated playback',async()=>{
 const f=fixture();
 try{
  const rejected={...item('rejected'),variants:[]},safe=item('safe');
  const snapshot={items:[rejected,safe],cursor:'resume',hasMore:false,anchorAwemeId:rejected.awemeId,
    savedAtMillis:10,resolved:{rejected:7,safe:8}};
  const feed=new DouyinFeedStore(f.storage);
  await feed.save(QUEUE_KEY,snapshot);
  await feed.save(FEED_KEY,snapshot);
  f.legacy.set(QUEUE_KEY,JSON.stringify(snapshot));
  f.legacy.set(RECENT_KEY,JSON.stringify(snapshot));
  await feed.removeSource(rejected.awemeId,rejected.playUrl);
  const reopened=new DouyinFeedStore(f.storage);
  for(const key of [QUEUE_KEY,FEED_KEY,RECENT_KEY]){
   const restored=await reopened.read(key);
   expect(restored).toMatchObject({items:[{awemeId:safe.awemeId}],resolved:{safe:8},anchorAwemeId:null});
   expect(restored.items).toHaveLength(1);
   expect(restored.resolved).not.toHaveProperty(rejected.awemeId);
  }
  expect(await f.storage.get('douyin.playback-item.v2.rejected')).toBeNull();
  expect(f.legacy.size).toBe(0);
 }finally{f.raw.close();}
});

for(const cost of [0,1,3])test(`queue encoding respects the time and row budgets (${cost}ms per encode)`,async()=>{
 const f=fixture(true),originalNow=Date.now;
 let now=originalNow(),group=0;
 const groups:number[]=[];
 try{
  Date.now=()=>now;
  const items=Array.from({length:11},(_,i)=>{
   const row=item(String(i));
   return {...row,toJSON(){
    if(!group)queueMicrotask(()=>{groups.push(group);group=0;});
    group++;now+=cost;
    return row;
   }};
  });
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,{items,cursor:null,hasMore:false,anchorAwemeId:'2',savedAtMillis:8,resolved:{}});
  expect(groups.reduce((a,b)=>a+b,0)).toBe(items.length);
  expect(Math.max(...groups)).toBe(cost===0?4:cost===1?2:1);
 }finally{Date.now=originalNow;f.raw.close();}
});

for(const worker of [false,true])test(`a cold save compares known rows in order and rewrites only missing or changed records (worker=${worker})`,async()=>{
 const f=fixture(worker);
 try{
  const items=Array.from({length:11},(_,i)=>item(String(i)));
  const snapshot={items,cursor:null,hasMore:false,anchorAwemeId:'3',savedAtMillis:8,resolved:{'5':40}};
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,snapshot);
  await f.storage.remove(playbackItemKey('6'));
  items[2]!.description='edited';
  items[5]!.description='stale';
  const read=f.storage.getMany.bind(f.storage),calls:string[][]=[];
  f.storage.getMany=async keys=>{
   if(keys[0]?.startsWith('douyin.playback-item.'))calls.push([...keys]);
   return read(keys);
  };
  f.changes.length=0;
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,{...snapshot,resolved:{'5':38},anchorAwemeId:'6'});
  expect(calls.flat()).toEqual(items.map(row=>playbackItemKey(row.awemeId)));
  expect(calls.map(c=>c.length)).toEqual(worker?[4,4,3]:Array(11).fill(1));
  expect(f.changes.flat().map(c=>c.key).filter(k=>k.startsWith('douyin.playback-item.'))).toEqual(['2','6'].map(playbackItemKey));
  const loaded=await new DouyinFeedStore(f.storage).read(QUEUE_KEY);
  expect(loaded.items.map(row=>row.awemeId)).toEqual(items.map(row=>row.awemeId));
  expect(loaded.items[2]?.description).toBe('edited');
  expect(loaded.items[5]?.description).toBe('title 5');
  expect(loaded.anchorAwemeId).toBe('6');
 }finally{f.raw.close();}
});

for(const failure of ['short','rejected'])test(`a ${failure} prior-row read cannot overwrite newer playback or publish an anchor`,async()=>{
 const f=fixture(true);
 try{
  const items=Array.from({length:8},(_,i)=>item(String(i)));
  const snapshot={items,cursor:null,hasMore:false,anchorAwemeId:'1',savedAtMillis:9,resolved:{'7':25}};
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,snapshot);
  const read=f.storage.getMany.bind(f.storage);
  f.storage.getMany=async keys=>{
   const values=await read(keys);
   if(keys[0]!==playbackItemKey('4')||keys.length===1)return values;
   if(failure==='rejected')throw Error('SQL read failed');
   return values.slice(0,-1);
  };
  const store=new DouyinFeedStore(f.storage);
  items[7]!.description='old';
  const stale={...snapshot,anchorAwemeId:'4',resolved:{}};
  await expect(store.save(QUEUE_KEY,stale)).rejects.toThrow(failure==='short'?'Incomplete Douyin playback comparison':'SQL read failed');
  f.storage.getMany=read;
  expect(JSON.parse((await f.storage.get(snapshotRecordKey(QUEUE_KEY)))!).anchorAwemeId).toBe('1');
  await store.save(QUEUE_KEY,stale);
  const loaded=await store.read(QUEUE_KEY);
  expect(loaded.anchorAwemeId).toBe('4');
  expect(loaded.items[7]?.description).toBe('title 7');
 }finally{f.raw.close();}
});

test('short playback rows share bounded SQL transactions; history lookup reads only the requested slot',async()=>{
 const f=fixture();try{
  const rows=Array.from({length:16},(_,i)=>item('row-'+i)),feed=new DouyinFeedStore(f.storage);
  await feed.save(FEED_KEY,{items:rows,cursor:null,hasMore:false,anchorAwemeId:null,savedAtMillis:42,resolved:Object.fromEntries(rows.map(r=>[r.awemeId,42]))});
  const batches=f.changes.filter(batch=>batch.some(change=>change.key.startsWith('douyin.playback-item.v2.')));
  expect(batches.length).toBeLessThan(5);
  const history=new DouyinHistoryStore(f.storage);for(const row of rows)await history.record(row,42);
  const reads:string[]=[];const many=f.storage.getMany.bind(f.storage);
  f.storage.getMany=async keys=>{reads.push(...keys);return many(keys);};
  expect(await history.find('row-3')).toMatchObject({item:{awemeId:'row-3'}});
  expect(reads.filter(key=>key.includes('history.row'))).toHaveLength(1);
 }finally{f.raw.close();}
});

for(const worker of [false,true])test('cold queue restore reads metadata once and uses the final codec policy across all chunks ('+(worker?'worker':'portable')+')',async()=>{
 const f=fixture(worker);
 const hw={codec:'h265',width:480,height:832,playUrl:'https://video/hevc',bitrate:500} as const;
 const avc={codec:'h264',width:360,height:640,playUrl:'https://video/avc',bitrate:500} as const;
 try{
  douyinCodecRuntimePolicy.confirmHevcSize(hw,false);
  const items=Array.from({length:8},(_,i)=>({...item(String(i)),variants:[avc,hw],playUrl:avc.playUrl}));
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,{items,cursor:'end',hasMore:false,anchorAwemeId:'3',savedAtMillis:1,resolved:{}});
  const read=f.storage.getMany.bind(f.storage),sizes:number[]=[];
  let chunk=0;
  f.storage.getMany=async keys=>{
   if(worker)await new Promise<void>(done=>setTimeout(done,1));
   sizes.push(keys.length);
   if(keys.length===4&&++chunk===2)douyinCodecRuntimePolicy.confirmHevcSize(hw,true,true);
   return read(keys);
  };
  const store=new DouyinFeedStore(f.storage);
  const restored=await store.read(QUEUE_KEY);
  expect(restored.items.map(row=>row.playUrl)).toEqual(items.map(()=>hw.playUrl));
  expect(restored.anchorAwemeId).toBe('3');
  expect(sizes).toEqual([2,4,4]);
  douyinCodecRuntimePolicy.confirmHevcSize(hw,false);
  await store.save(QUEUE_KEY,restored);
  expect((await store.read(QUEUE_KEY)).items.map(row=>row.playUrl)).toEqual(items.map(()=>avc.playUrl));
 }finally{douyinCodecRuntimePolicy.confirmHevcSize(hw,false);f.raw.close();}
});

for(const mode of ['portable','serial-worker','sql'])test(`restore keeps ordered four-row chunks with at most one read ahead (${mode})`,async()=>{
 const f=fixture(mode!=='portable');
 // A yielding storage adapter need not support concurrent queries.
 if(mode==='serial-worker')Object.defineProperty(f.storage,'concurrentBatchReads',{value:undefined});
 try{
  const items=Array.from({length:13},(_,i)=>item(String(i)));
  await new DouyinFeedStore(f.storage).save(QUEUE_KEY,{items,cursor:'more',hasMore:true,anchorAwemeId:'7',savedAtMillis:7,resolved:{}});
  const read=f.storage.getMany.bind(f.storage),starts:string[]=[],ends:string[]=[];
  let busy=0,peak=0;
  f.storage.getMany=async keys=>{
   if(!keys[0]?.startsWith('douyin.playback-item.'))return read(keys);
   const id=keys[0]!.split('.').at(-1)!;
   starts.push(id);peak=Math.max(peak,++busy);
   await new Promise<void>(done=>setTimeout(done,id==='0'?15:1));
   const rows=await read(keys);ends.push(id);busy--;
   return rows;
  };
  const loaded=await new DouyinFeedStore(f.storage).read(QUEUE_KEY);
  expect(starts).toEqual(['0','4','8','12']);
  expect(peak).toBe(mode==='sql'?2:1);
  expect(ends[0]).toBe(mode==='sql'?'4':'0');
  expect(loaded.items.map(row=>row.awemeId)).toEqual(items.map(row=>row.awemeId));
  expect(loaded.anchorAwemeId).toBe('7');
 }finally{f.raw.close();}
});

test('an early failure from a later playback chunk cannot mask the first error or poison the next read',async()=>{
 const f=fixture(true);
 try{
  const items=Array.from({length:12},(_,i)=>item(String(i)));
  const store=new DouyinFeedStore(f.storage);
  await store.save(QUEUE_KEY,{items,cursor:null,hasMore:false,anchorAwemeId:'1',savedAtMillis:9,resolved:{}});
  const read=f.storage.getMany.bind(f.storage);
  let failFirst=true;
  f.storage.getMany=async keys=>{
   if(keys[0]===playbackItemKey('4'))throw Error('later chunk');
   if(keys[0]===playbackItemKey('0')&&failFirst){
    await new Promise<void>(done=>setTimeout(done,10));throw Error('first chunk');
   }
   return read(keys);
  };
  await expect(store.read(QUEUE_KEY)).rejects.toThrow('first chunk');
  failFirst=false;
  await expect(store.read(QUEUE_KEY)).rejects.toThrow('later chunk');
  f.storage.getMany=read;
  expect((await store.read(QUEUE_KEY)).items.map(row=>row.awemeId)).toEqual(items.map(row=>row.awemeId));
 }finally{f.raw.close();}
});

test('restore drains a speculative SELECT after failure and avoids read-ahead under memory pressure',async()=>{
 const {dispatchMemoryPressure,memoryPressureLevel}=await import('@podjs/framework/memory');
 const level=memoryPressureLevel(),f=fixture(true);
 try{
  const rows=Array.from({length:12},(_,i)=>item(String(i))),store=new DouyinFeedStore(f.storage);
  await store.save(QUEUE_KEY,{items:rows,cursor:null,hasMore:true,anchorAwemeId:'1',savedAtMillis:9,resolved:{}});
  const read=f.storage.getMany.bind(f.storage);
  let corrupt=true,busy=0,peak=0;
  f.storage.getMany=async keys=>{
   if(!keys[0]?.startsWith('douyin.playback-item.'))return read(keys);
   peak=Math.max(peak,++busy);
   try{
    if(corrupt&&keys[0]===playbackItemKey('0'))return keys.map(()=>null);
    await new Promise<void>(done=>setTimeout(done,5));
    return await read(keys);
   }finally{busy--;}
  };
  await expect(store.read(QUEUE_KEY)).rejects.toThrow('Missing Douyin playback item');
  expect(busy).toBe(0);
  corrupt=false;peak=0;
  dispatchMemoryPressure({t:'memory.pressure',level:1});
  const restored=await store.read(QUEUE_KEY);
  expect(restored.items.map(row=>row.awemeId)).toEqual(rows.map(row=>row.awemeId));
  expect(peak).toBe(1);
 }finally{dispatchMemoryPressure({t:'memory.pressure',level});f.raw.close();}
});

test('a playback anchor change reads ownership once and leaves unchanged item and ownership rows untouched',async()=>{
 const f=fixture();try{
  const store=new DouyinFeedStore(f.storage);
  const items=Array.from({length:40},(_,i)=>item(String(i)));
  const snapshot={items,cursor:'after',hasMore:true,anchorAwemeId:'1',savedAtMillis:1,resolved:Object.fromEntries(items.map(x=>[x.awemeId,2]))};
  await store.save(QUEUE_KEY,snapshot);
  await store.save(FEED_KEY,{...snapshot,items:[...items.slice(0,3),item('kept')]});
  await store.save(QUEUE_KEY,snapshot);
  f.changes.length=0;
  const read=f.storage.getMany.bind(f.storage);let reads=0;
  f.storage.getMany=keys=>{reads++;return read(keys);};
  await store.save(QUEUE_KEY,{...snapshot,anchorAwemeId:'7',savedAtMillis:4});
  expect(reads).toBe(1);
  expect(f.changes.map(chunk=>chunk.map(c=>c.key))).toEqual([[snapshotRecordKey(QUEUE_KEY)]]);
  const fresh=new DouyinFeedStore(f.storage);
  expect((await fresh.read(QUEUE_KEY))).toMatchObject({anchorAwemeId:'7',savedAtMillis:4});
  expect((await fresh.read(FEED_KEY)).items.at(-1)?.awemeId).toBe('kept');
  items[3]!.variants[0]!.playUrls=['https://video/3','https://video/mirror'];
  await store.save(QUEUE_KEY,snapshot);
  items[3]!.variants[0]!.playUrls![1]='https://video/updated';
  await store.save(QUEUE_KEY,snapshot);
  expect((await fresh.read(QUEUE_KEY)).items[3]!.variants[0]!.playUrls![1]).toBe('https://video/updated');
  f.failNext();
  await expect(store.save(QUEUE_KEY,{...snapshot,anchorAwemeId:'3'})).rejects.toThrow();
  expect((await fresh.read(QUEUE_KEY)).anchorAwemeId).toBe('1');
 }finally{f.raw.close();}
});

test('warm restores validate same-timestamp edits and cannot share nested state with earlier readers',async()=>{
 const f=fixture();try{
  const store=new DouyinFeedStore(f.storage),source=item('one');
  const snapshot={items:[source],cursor:null,hasMore:false,anchorAwemeId:'one',savedAtMillis:13,resolved:{one:10}};
  await store.save(QUEUE_KEY,snapshot);
  const original=await store.read(QUEUE_KEY);
  const restored=await store.read(QUEUE_KEY);
  original.items[0]!.variants[0]!.width=2000;
  expect(restored.items[0]!.variants[0]!.width).toBe(960);
  const key=playbackItemKey('one');
  const stored=JSON.parse((await f.storage.get(key))!);
  stored.item.variants[0].height=1080;
  await f.storage.set(key,JSON.stringify(stored));
  expect(await store.read(QUEUE_KEY)).toMatchObject({items:[],anchorAwemeId:null,resolved:{}});
  expect(await f.storage.get(key)).toBeNull();
  // A writer may have accepted a preferred URL before checking incoming
  // variants. It must not grant an unvalidated row a read memo.
  await store.save(QUEUE_KEY,{...snapshot,items:[stored.item]});
  expect((await store.read(QUEUE_KEY)).items).toEqual([]);
 }finally{f.raw.close();}
});

test('queue comparison preserves primitive types, structure and key changes in extension fields',async()=>{
 const f=fixture();try{
  const store=new DouyinFeedStore(f.storage),source={...item('one'),extra:null as unknown};
  const snapshot={items:[source],cursor:null,hasMore:false,anchorAwemeId:'one',savedAtMillis:13,resolved:{one:10}};
  for(const extra of [null,0,'0',false,'false','object',{},[],[1],{'0':1},['array',1,'1'],[['1']],{v:1},{x:1}]){
   source.extra=extra;
   await store.save(QUEUE_KEY,snapshot);
   const raw=JSON.parse((await f.storage.get(playbackItemKey('one')))!);
   expect(raw.item.extra).toEqual(extra);
  }
 }finally{f.raw.close();}
});

test('bootstrap keeps the recent order and anchor while sharing fresher playback records',async()=>{
 const f=fixture();try{
  const store=new DouyinFeedStore(f.storage);
  const snapshot={items:[item('1'),item('2'),item('3')],cursor:'after',hasMore:true,anchorAwemeId:'2',savedAtMillis:13,resolved:{'1':10,'2':10,'3':10}};
  await store.save(RECENT_KEY,snapshot);
  await store.save(FEED_KEY,{...snapshot,items:[item('4'),{...item('3'),description:'fresh'},item('1'),item('2')],resolved:{'3':19}});
  for(let pass=0;pass<2;pass++){
   const boot=await store.bootstrap();
   expect(boot.items.map(x=>x.awemeId)).toEqual(['2','3','4']);
   expect(boot.items[1]!.description).toBe('fresh');
   expect(boot.resolved['3']).toBe(19);
   expect(boot.anchorAwemeId).toBe('2');
  }
 }finally{f.raw.close();}
});
