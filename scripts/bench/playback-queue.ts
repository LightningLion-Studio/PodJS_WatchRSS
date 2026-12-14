/** Offline service-bench probe. Only timer replies are accepted by this fake host. */
import {DouyinFeedStore, QUEUE_KEY, FEED_KEY, RECENT_KEY, snapshotRecordKey} from '../../src/douyin/feed-store';
import type {DouyinItem} from '../../src/douyin/types';
import type {DouyinStateStorage} from '../../src/douyin/state-storage';

declare function __benchNow():number;
declare function __benchPrint(text:string):void;
const globals=globalThis as typeof globalThis & {pod?:object;__pocketPumpServices():void;__benchDone?:boolean};
const events:unknown[]=[];
let turns=0;
Object.assign(globals.pod??(globals.pod={}),{
 capabilities:()=>JSON.stringify(['runtime.timer']),
 emit:(line:string)=>{
  const request=JSON.parse(line);
  if(request.t!=='service.request'||request.method!=='runtime.delay')throw Error('unexpected service');
  turns++;
  events.push({t:'service.result',id:request.id,ok:true,value:null});
 },
 takeEvents:()=>events.length?JSON.stringify(events.splice(0)):undefined,
});
Object.assign(globals,{__benchPump:()=>{if(!events.length)return false;globals.__pocketPumpServices();return true;}});
function makeItem(i:number):DouyinItem{
 const url=(n:number)=>'https://example.invalid/clip/'+i+'/'+n+'?fixture='+'p'.repeat(220);
 const variants=[360,480,540,720].map((width,n)=>({
  playUrl:url(n),playUrls:[url(n),url(10+n)],width,height:Math.round(width*16/9),bitrate:200000*(n+1),codec:'h264' as const,
 }));
 return {awemeId:String(i+10000),authorName:'作者'+i,description:'样本标题 '+i,authorId:'sample-'+i,likeCount:i,
  playUrl:url(1),coverUrl:'https://example.invalid/cover/'+i,createdAtSeconds:2,commentCount:10,shareCount:3,collectCount:2,durationMs:24000,variants};
}
async function run(size:number){
 const rows=new Map<string,string>();
 let reads=0,writes=0,changes=0;
 const storage:DouyinStateStorage={
  async get(key){reads++;return rows.get(key)??null;},
  async getMany(keys){reads++;return keys.map(key=>rows.get(key)??null);},
  async apply(updates){
   writes++;changes+=updates.length;
   for(const {key,value} of updates)if(value===null)rows.delete(key);else rows.set(key,value);
  },
  async set(){throw Error('unexpected single-row write');},
  async remove(key){rows.delete(key);},
 };
 const store=new DouyinFeedStore(storage);
 const items=Array.from({length:size},(_,i)=>makeItem(i));
 const initial={items,cursor:'next',hasMore:true,anchorAwemeId:items[0]!.awemeId,savedAtMillis:1,
  resolved:Object.fromEntries(items.map(item=>[item.awemeId,1]))};
 for(const key of [QUEUE_KEY,FEED_KEY,RECENT_KEY])await store.save(key,{...initial,items:key===RECENT_KEY?items.slice(0,4):items});
 const samples:number[]=[];
 turns=reads=writes=changes=0;
 for(let i=1;i<=9;i++){
  const start=__benchNow();
  await store.save(QUEUE_KEY,{...initial,anchorAwemeId:items[i]!.awemeId,savedAtMillis:1+i});
  samples.push(__benchNow()-start);
  if(JSON.parse(rows.get(snapshotRecordKey(QUEUE_KEY))!).anchorAwemeId!==items[i]!.awemeId)throw Error('lost queue anchor');
 }
 let hash=0;
 for(const [key,value] of [...rows].sort(([a],[b])=>a<b?-1:a>b?1:0)){
  const text=key+value;
  for(let i=0;i<text.length;i++)hash=Math.imul(hash,31)+text.charCodeAt(i)|0;
 }
 __benchPrint(JSON.stringify({size,ms:samples.sort((a,b)=>a-b)[4],turns:turns/9,reads:reads/9,writes:writes/9,changes:changes/9,hash}));
 const restore:number[]=[];
 turns=reads=writes=changes=0;
 for(let i=0;i<5;i++){
  const start=__benchNow();
  const loaded=await new DouyinFeedStore(storage).read(QUEUE_KEY);
  restore.push(__benchNow()-start);
  if(loaded.anchorAwemeId!==items[9]!.awemeId||loaded.items.length!==size||
    loaded.items.some((v,i)=>v.playUrl!==items[i]!.playUrl))throw Error('invalid restored queue');
 }
 __benchPrint(JSON.stringify({size,readMs:restore.sort((a,b)=>a-b)[2],turns:turns/5,reads:reads/5,writes:writes/5,changes:changes/5}));
}
void run(40).then(()=>run(200)).then(()=>{globals.__benchDone=true;},error=>__benchPrint(String(error)+' '+error.stack));
