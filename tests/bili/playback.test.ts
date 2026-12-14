import {describe,expect,test} from "bun:test";
import {createBiliPlaybackCheckpoint,type BiliPlaybackKv} from "../../src/bili/index.ts";
import {biliPlaybackSource} from "../../src/playback.ts";
class Kv implements BiliPlaybackKv{values=new Map<string,string>();async get(k:string){return this.values.get(k)}async set(k:string,v:string){this.values.set(k,v)}async delete(k:string){this.values.delete(k)}}
describe("Bili playback checkpoints",()=>{
 test("restores matching local progress and persists ticks at five-second steps",async()=>{const kv=new Kv(),reports:any[]=[];let now=10;const c=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(x){reports.push(x)}},target:{aid:7,bvid:" BVsafe ",cid:8},now:()=>now++});await c.onProgress(1000,60000);await c.onProgress(1400,60000);await c.onProgress(5900,60000);await c.onProgress(6100,60000);expect(JSON.parse(kv.values.values().next().value!)[0].positionMs).toBe(6100);const restored=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(){}},target:{bvid:"bvsafe",cid:8}});expect((await restored.restore())?.positionMs).toBe(6100);expect(reports).toHaveLength(1)});
 test("does not report every progress callback and uses original 120-second interval",async()=>{const kv=new Kv(),reports:any[]=[];const c=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(x){reports.push(x)}},target:{aid:7,bvid:"BVsafe",cid:8}});await c.onCheckpoint("ready",0,300000);for(let p=400;p<120000;p+=400)await c.onProgress(p,300000);expect(reports).toHaveLength(1);await c.onProgress(120000,300000);expect(reports).toHaveLength(2);expect(reports[1].progressSeconds).toBe(120)});
 test("pause and error force local save but suppress duplicate remote positions",async()=>{const kv=new Kv(),reports:any[]=[];const c=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(x){reports.push(x)}},target:{aid:7,cid:8}});await c.onCheckpoint("pause_or_exit",1234,10000);await c.onCheckpoint("error",1234,10000);expect(reports).toHaveLength(1);expect(JSON.parse(kv.values.values().next().value!)[0].positionMs).toBe(1234)});
 test("ended reports duration rounded up and clears resume progress",async()=>{const kv=new Kv(),reports:any[]=[];const c=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(x){reports.push(x)}},target:{aid:7,bvid:"BVsafe",cid:8}});await c.onProgress(5001,10501);await c.onCheckpoint("ended",10000,10501);expect(reports.at(-1).progressSeconds).toBe(11);expect(kv.values.size).toBe(0);await c.onProgress(4000,10501);expect(kv.values.size).toBe(0)});
 test("remote failure keeps local progress and missing aid stays local only",async()=>{const kv=new Kv();const c=createBiliPlaybackCheckpoint({storage:kv,reporter:{async reportHistory(){throw new Error("offline")}},target:{bvid:"BVsafe",cid:8}});await expect(c.onProgress(6000,10000)).resolves.toBeUndefined();expect(JSON.parse(kv.values.values().next().value!)[0].positionMs).toBe(6000)});
});
test("MP4 playback uses the first durl segment, matching the native watch player",()=>{
 const source=biliPlaybackSource({acceptQuality:[],acceptDescription:[],dash:{video:[{baseUrl:"https://example.com/dash.m4s",backupUrl:[]}],audio:[]},durl:[{url:" https://example.com/first.mp4 ",backupUrl:[]},{url:"https://example.com/second.mp4",backupUrl:[]}]},"Title",{Referer:"https://www.bilibili.com/"});
 expect(source).toEqual({url:"https://example.com/first.mp4",title:"Title",headers:{Referer:"https://www.bilibili.com/"}});
});

test('retry consumes MP4 backup, re-resolves expired source, and rejects a repeated failed source',async()=>{
 const {createBiliPlaybackRetry}=await import('../../src/playback.ts');let resolves=0;
 const make=(url:string,backupUrl:string[]=[])=>({acceptQuality:[],acceptDescription:[],durl:[{url,backupUrl}]});
 const retry=createBiliPlaybackRetry(make('primary',['primary','backup']),async()=>{resolves++;return make('fresh')},'Title',{Cookie:'session'});
 expect(await retry()).toMatchObject({url:'backup',headers:{Cookie:'session'}});expect(resolves).toBe(0);
 expect((await retry()).url).toBe('fresh');expect(resolves).toBe(1);
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(resolves).toBe(1);
});
test('DASH retry covers video and audio backups and retains muxed MP4 segment semantics',async()=>{
 const {biliPlaybackCandidates}=await import('../../src/playback.ts');
 const candidates=biliPlaybackCandidates({acceptQuality:[],acceptDescription:[],durl:[],dash:{video:[{baseUrl:'v',backupUrl:['vb'],codecId:7,bandwidth:1},{baseUrl:'unsupported',backupUrl:[],codecId:12}],audio:[{baseUrl:'a',backupUrl:['ab']}] }},'Title',{});
 expect(candidates.map(v=>[v.videoUrl,v.audioUrl])).toEqual([['v','a'],['v','ab'],['vb','a'],['vb','ab']]);
});
test('failed refresh is retryable and backup-only streams are playable',async()=>{
 const {createBiliPlaybackRetry,biliPlaybackCandidates}=await import('../../src/playback.ts');let calls=0;
 const source={acceptQuality:[],acceptDescription:[],durl:[{backupUrl:['backup-only']}]};expect(biliPlaybackCandidates(source,'',{})[0]?.url).toBe('backup-only');
 const retry=createBiliPlaybackRetry(source,async()=>{if(++calls===1)throw Error('offline');return {...source,durl:[{url:'fresh',backupUrl:[]}]};},'',{});
 await expect(retry()).rejects.toThrow('offline');
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(calls).toBe(1);
 expect((await retry({manual:true})).url).toBe('fresh');expect(calls).toBe(2);
});

test('explicit retry can replay an unchanged URL after the automatic cycle is exhausted',async()=>{
 const {createBiliPlaybackRetry}=await import('../../src/playback.ts');let calls=0;
 const source={acceptQuality:[],acceptDescription:[],durl:[{url:'same',backupUrl:[]}]};
 const retry=createBiliPlaybackRetry(source,async()=>{calls++;return source},'Title',{},async()=>undefined,{url:'same',title:'Title'});
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(calls).toBe(1);
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(calls).toBe(1);
 expect((await retry({manual:true})).url).toBe('same');expect(calls).toBe(2);
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(calls).toBe(2);
 expect((await retry({manual:true})).url).toBe('same');expect(calls).toBe(3);
});

test('manual retry survives resolver failure using a known URL, without restarting automatic loops',async()=>{
 const {createBiliPlaybackRetry}=await import('../../src/playback.ts');let calls=0;
 const source={acceptQuality:[],acceptDescription:[],durl:[{url:'known',backupUrl:[]}]};
 const retry=createBiliPlaybackRetry(source,async()=>{calls++;throw Error('offline')},'Title',{},async()=>undefined);
 expect((await retry({manual:true})).url).toBe('known');
 await expect(retry()).rejects.toThrow('未取得新的可播放地址');expect(calls).toBe(1);
});

test('concurrent retries share resolution and a successful empty result does not resurrect a rejected stream',async()=>{
 const {createBiliPlaybackRetry}=await import('../../src/playback.ts');let calls=0,release!:(value:any)=>void;
 const source={acceptQuality:[],acceptDescription:[],durl:[{url:'old',backupUrl:[]}]};
 const retry=createBiliPlaybackRetry(source,()=>{calls++;return new Promise(yes=>release=yes)},'Title',{},async()=>undefined);
 const a=retry({manual:true}),b=retry({manual:true});expect(calls).toBe(1);
 release({...source,durl:[]});await expect(a).rejects.toThrow('未取得新的可播放地址');await expect(b).rejects.toThrow('未取得新的可播放地址');
});

describe("Bili resume order",()=>{
 const key="watchrss.bili.playback-progress.v1";
 const row=(cid:number,updatedAt:number,positionMs=cid)=>({aid:1,bvid:"bvTest",cid,positionMs,durationMs:900,updatedAt});
 const make=(storage:Kv)=>createBiliPlaybackCheckpoint({storage,target:{bvid:" BVTest ",cid:7},now:()=>5,limit:4,reporter:{async reportHistory(){}}});
 test("honors stable ties, future checkpoints and replacement at the limit",async()=>{
  const storage=new Kv(),c=make(storage);
  await storage.set(key,JSON.stringify([row(7,6,70),row(3,3),row(7,8,71),row(4,5),row(7,8,72),row(5,9),row(6,5)]));
  const prior=await c.restore();
  expect(prior?.positionMs).toBe(71);
  prior!.positionMs=11;
  expect((await c.restore())?.positionMs).toBe(71);
  await c.onCheckpoint("pause_or_exit",700,900);
  const written=JSON.parse((await storage.get(key))!);
  expect(written.map((v:{cid:number})=>v.cid)).toEqual([5,7,4,6]);
  expect(written[1]).toEqual({bvid:"BVTest",cid:7,positionMs:700,durationMs:900,updatedAt:5});
  await storage.set(key,JSON.stringify([row(7,11,200),row(2,12),row(6,10)]));
  expect((await c.restore())?.positionMs).toBe(200);
  await c.onCheckpoint("ended",900,900);
  expect(JSON.parse((await storage.get(key))!)).toEqual([row(2,12),row(6,10)]);
 });
 test("keeps legacy coercion and rejects a malformed sibling",async()=>{
  const storage=new Kv(),c=make(storage);
  const candidate={...row(7,10),bvid:" bvTEST ",cid:"7",durationMs:"123",positionMs:-2};
  await storage.set(key,JSON.stringify([null,{},candidate,{cid:-1}]));
  expect(await c.restore()).toEqual({...row(7,10),bvid:"bvTEST",durationMs:123,positionMs:0});
  await storage.set(key,JSON.stringify([candidate,{cid:9,bvid:23}]));
  expect(await c.restore()).toBeUndefined();
 });
});
