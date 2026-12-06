import {afterEach,expect,mock,test} from 'bun:test';
import {plugin} from 'bun';
import {createRequire} from 'node:module';
import {createComponent,createMemo,createRenderEffect,createRoot,createSignal,mergeProps} from 'solid-js';
import {DouyinClient,DOUYIN_NETWORK_TIMEOUT_MS} from '../src/douyin/client.ts';
import {captureActivityNavigation} from '../src/navigation/activity-navigation.ts';
import {startupActivityNavigation} from '../src/navigation/startup-navigation.ts';
import {FEED_KEY,QUEUE_KEY} from '../src/douyin/feed-store.ts';
import {utf8Encode} from '../src/cloud/types.ts';
import type {HttpRequest,HttpResponse} from '../src/cloud/types.ts';
import type {Douyin403Options} from '../src/douyin/auth403.ts';
import type {DouyinScreenProps} from '../src/ui/douyin/index.tsx';

const require=createRequire(import.meta.url),{transformSync}=require('@babel/core');
plugin({name:'douyin-entry-solid',setup(builder){builder.onLoad({filter:/\/ui\/(douyin\/ImmersiveEntry|PlatformNotice)\.tsx$/},async args=>({contents:transformSync(await Bun.file(args.path).text(),{filename:args.path,babelrc:false,configFile:false,presets:[[require('babel-preset-solid'),{generate:'universal',moduleName:'@pocketjs/framework/renderer'}],[require('@babel/preset-typescript'),{isTSX:true,allExtensions:true}]]}).code,loader:'js'}));}});
type Node={kind:string;props:Record<string,any>};
const element=(kind:string,props:Node['props']):Node=>({kind,props});
mock.module('@pocketjs/framework/renderer',()=>({createComponent,mergeProps,memo:createMemo,effect:createRenderEffect}));
mock.module('@pocketjs/framework/components',()=>({View:(p:Node['props'])=>element('View',p),Text:(p:Node['props'])=>element('Text',p),Image:(p:Node['props'])=>element('Image',p),FocusScope:(p:Node['props'])=>element('FocusScope',p)}));
mock.module('../src/ui/WatchProgressIndicator.tsx',()=>({WatchProgressIndicator:(p:Node['props'])=>element('WatchProgressIndicator',p)}));
const realHost=await import('@pocketjs/framework/host');mock.module('@pocketjs/framework/host',()=>({...realHost,getOps:()=>({measureText:(text:string,slot:number)=>Array.from(text).reduce((n,c)=>n+(c.charCodeAt(0)>255?1:0.55)*(slot===23?21:slot===24?9:12),0)})}));
let debugAllowed=false;
mock.module('../src/debug/host.ts',()=>({debugGate:{get allowed(){return debugAllowed;}}}));
const watch=await import('@podjs/framework/watch');
let entryLife:'active'|'background'='active';const lifeListeners=new Set<(s:string)=>void>();
const setEntryLife=(state:typeof entryLife)=>{entryLife=state;for(const listener of lifeListeners)listener(state);};
mock.module('@podjs/framework/watch',()=>({...watch,lifecycle:()=>entryLife,onLifecycleChange:(listener:(s:string)=>void)=>{lifeListeners.add(listener);return()=>lifeListeners.delete(listener);}}));
let gesture:any;
mock.module('@pocketjs/framework/gesture',()=>({createGesture:(options:any)=>{gesture=options;return {dispose(){}};}}));
const realServices=await import('@podjs/framework/services');
const retryTimers:Array<{ms:number;cancelled:boolean;fire:()=>void}>=[];
mock.module('@podjs/framework/services',()=>({...realServices,delay:(ms:number)=>{
 // A retry can be scheduled just below 1000 ms when the clock crosses a tick.
 if(ms<200)return {result:Promise.resolve(),cancel(){}};
 let fire!:()=>void;const result=new Promise<void>(r=>fire=r),entry={ms,cancelled:false,fire};retryTimers.push(entry);
 return {result,cancel(){entry.cancelled=true;}};
}}));
const {ImmersiveEntry,ImmersiveEntryContent}=await import('../src/ui/douyin/ImmersiveEntry.tsx');
const stops:(()=>void)[]=[];afterEach(()=>{retryTimers.length=0;debugAllowed=false;for(const stop of stops.splice(0))stop();});
function nodes(value:any):Node[]{if(typeof value==='function')return nodes(value());if(Array.isArray(value))return value.flatMap(nodes);if(!value||typeof value!=='object'||!('props' in value))return [];return [value,...nodes(value.props.children)];}
// Event-loop turn only drains component promise chains; no elapsed-time assertions.
const settle=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
// Feed parsing now yields host turns. Observe the public settled state instead
// of assuming every response is synchronous after one event-loop turn.
async function settled(f:{text:()=>string}){const end=Date.now()+2000;while((f.text().includes('刷新中...')||f.text().includes('正在读取登录状态'))&&Date.now()<end)await settle();}
async function cachedReady(f:{text:()=>string}){await settled(f);for(let i=0;i<30;i++)await settle();}
async function requestReady(f:{requests:unknown[]},count=1){const end=Date.now()+2000;while(f.requests.length<count&&Date.now()<end)await settle();}
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const wire=(id:string)=>({aweme_id:id,desc:'video '+id,video:{play_addr:{url_list:['https://video.test/'+id]}}});
const response=(ids:string[],status=200):HttpResponse=>({status,headers:{},body:utf8Encode(JSON.stringify({aweme_list:ids.map(wire),has_more:0}))});
function mount(options:{storage?:Map<string,string>;cacheCount?:number;freshCache?:boolean;hasMore?:boolean;cursor?:string|null;logged?:boolean;resolveDetail?:boolean;autoEnter?:boolean;resume?:string;auth403?:Douyin403Options;secureGate?:Promise<void>;logoutBeforeMount?:boolean;stock?:boolean;stockGate?:Promise<any[]>;feedGate?:Promise<any>;historySeparate?:boolean}={}){
  let now=1_000_000;
  const data=options.storage??new Map<string,string>();if(!options.storage&&options.logged!==false)data.set('douyin.cookie','sessionid=fixture');
  const items=Array.from({length:options.cacheCount??0},(_,i)=>({awemeId:String(i+1),description:'cached',playUrl:`https://old.test/${i+1}`,authorId:'',authorName:'',createdAtSeconds:0,likeCount:0,commentCount:0,shareCount:0,collectCount:0,durationMs:0,variants:[]}));
  const cached={items,anchorAwemeId:items[0]?.awemeId??null,cursor:options.cursor??null,hasMore:options.hasMore??false,savedAtMillis:1,resolved:options.freshCache?Object.fromEntries(items.map(item=>[item.awemeId,now])):{}};
  if(!options.storage){data.set(FEED_KEY,JSON.stringify(cached));data.set(QUEUE_KEY,JSON.stringify(cached));}
  const requests:{request:HttpRequest;reply:ReturnType<typeof deferred<HttpResponse>>}[]=[],plays:any[]=[],routes:any[]=[];
  const historyStorage=options.historySeparate?{get:async(k:string)=>data.get(k)??null,set:async(k:string,v:string)=>{data.set(k,v);},remove:async(k:string)=>{data.delete(k);}}:undefined;
  const client=new DouyinClient({historyStorage,auth403:options.auth403,secureStorage:{get:async k=>{await options.secureGate;return data.get(k)??null;},set:async(k,v)=>{data.set(k,v);},remove:async k=>{data.delete(k);}},now:()=>now,signer:{sign:()=> 'fixture-signature'},transport:{request:request=>{const reply=deferred<HttpResponse>();requests.push({request,reply});return reply.promise;}}});
  if(options.feedGate)client.restoreFeed=()=>options.feedGate!;
  if(options.logoutBeforeMount)void client.logout();
  const [active,setActive]=createSignal(true);let dispose!:()=>void;
  const root=createRoot(stop=>{dispose=stop;stops.push(stop);return ImmersiveEntry({route:{name:"entry",debugAutoEnterFlow:options.autoEnter,resumeAwemeId:options.resume},width:233,height:233,client,restoreStock:options.stockGate?()=>options.stockGate!:options.stock?async()=>items:undefined,get active(){return active();},onPlay:(value:any)=>plays.push(value),onNavigate:(value:any)=>routes.push(value)} as unknown as DouyinScreenProps);});
  const entryGesture=gesture;
  return {data,client,requests,plays,routes,dispose,setActive,advance:(ms:number)=>{now+=ms;},
    indicators:()=>nodes(root).filter(n=>n.kind==='WatchProgressIndicator'),
    text:()=>nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join('\n'),
    swipe:(dy:number,vy=0)=>entryGesture.onPanEnd({dy,vy}),
    button:()=>nodes(root).find(n=>n.kind==='View'&&n.props.accessibilityRole==='button'&&n.props.class?.includes('rounded-full')),
    press:()=>nodes(root).find(n=>n.kind==='View'&&n.props.accessibilityRole==='button'&&n.props.class?.includes('rounded-full'))!.props.onPress()};
}

for(const [label,dy,vy] of [['short swipe',-35,0],['quick flick',-15,-600]] as const)test(`cover enters the stream on a ${label}`,async()=>{
  const f=mount();await requestReady(f);f.requests[0]!.reply.resolve(response(['fresh']));await settled(f);
  f.swipe(dy,vy);await settle();expect(f.plays).toMatchObject([{item:{awemeId:'fresh'},immersive:true}]);
});
test('cover ignores a tiny drag and keeps a round-safe hit area around the 44dp arrow',async()=>{
  const f=mount();await requestReady(f);f.requests[0]!.reply.resolve(response(['fresh']));await settled(f);
  f.swipe(-10,0);await settle();expect(f.plays).toHaveLength(0);
  expect(f.button()!.props.style.width).toBeGreaterThanOrEqual(50);expect(f.button()!.props.style.height).toBe(50);
  f.press();await settle();expect(f.plays).toHaveLength(1);
});

for(const outcome of ['success','timeout','http','empty','expired','status8','parse'] as const)test(`fresh feed ${outcome} leaves 刷新中 and supports the native next action`,async()=>{
  const f=mount();await requestReady(f);
  expect(f.requests).toHaveLength(1);expect(f.text()).toContain('刷新中...');
  const {request,reply}=f.requests[0]!;const url=new URL(request.url);
  expect(request).toMatchObject({method:'POST',timeoutMs:DOUYIN_NETWORK_TIMEOUT_MS,readTimeoutMs:10_000,acceptHttpErrors:true,body:new Uint8Array(0)});
  expect(url.pathname).toBe('/aweme/v2/web/module/feed/');expect(url.searchParams.get('count')).toBe('16');expect(url.searchParams.has('aweme_id')).toBe(false);
  if(outcome==='timeout')reply.reject({code:'host_error',message:'java.net.SocketTimeoutException: read timed out'});
  else if(outcome==='expired')reply.resolve({status:200,headers:{},body:utf8Encode('blocked')});
  else if(outcome==='status8')reply.resolve({status:200,headers:{},body:utf8Encode('{"status_code":8,"status_msg":"synthetic"}')});
  else if(outcome==='parse')reply.resolve({status:200,headers:{},body:utf8Encode('{')});
  else reply.resolve(response(outcome==='empty'?[]:['fresh'],outcome==='http'?503:200));
  await settled(f);expect(f.text()).not.toContain('刷新中...');expect(f.plays).toHaveLength(0);
  if(outcome==='success'){
    expect(f.text()).toContain('下拉刷新，向上进入短视频流');f.swipe(-80);await settle();
    expect(f.plays).toMatchObject([{item:{awemeId:'fresh'},immersive:true}]);expect(f.requests).toHaveLength(1);
  }else if(outcome==='status8'){
    expect(f.text()).toContain('需要登录');expect(f.text()).not.toContain('暂无内容');expect(f.data.has('douyin.cookie')).toBe(false);f.press();await settle();expect(f.routes).toEqual([{name:'login'}]);
  }else if(outcome==='expired'){
    expect(f.data.has('douyin.cookie')).toBe(true);expect(f.text()).toContain('请稍后重试');
  }else{
    expect(f.text()).toContain(outcome==='empty'?'暂无内容，下拉刷新或点箭头重试':outcome==='parse'?'解析失败':'网络请求失败');
    f.press();await settle();expect(f.requests).toHaveLength(2);expect(f.text()).toContain('刷新中...');
    f.requests[1]!.reply.resolve(response(['retry']));await settled(f);expect(f.text()).not.toContain('刷新中...');
  }
});

test('expired queue requests feed before playback or prewarm and never requests detail',async()=>{
 const f=mount({cacheCount:4,hasMore:true,cursor:'c'});await requestReady(f);
 expect(new URL(f.requests[0]!.request.url).pathname).toBe('/aweme/v2/web/module/feed/');
 f.swipe(-80);await settle();expect(f.plays).toHaveLength(0);expect(f.requests).toHaveLength(1);
 f.requests[0]!.reply.resolve(response(['fresh']));await settled(f);f.press();await settle();
 expect(f.plays[0]?.item.awemeId).toBe('fresh');expect(f.requests).toHaveLength(1);
});

test('fresh persisted queue opens immediately without feed or detail',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();await settle();
 expect(f.plays[0]?.item.awemeId).toBe('1');expect(f.requests).toHaveLength(0);
 expect(await f.client.resolvePlayback('2',{prefetch:true})).toMatchObject({ok:true,source:'feed-cache'});
 expect(f.requests).toHaveLength(0);
});

for(const options of [{cacheCount:1},{cacheCount:2},{cacheCount:4,hasMore:true,cursor:null}])test(`native bootstrap feed rule ${JSON.stringify(options)}`,async()=>{
  const f=mount(options);await requestReady(f);expect(f.requests).toHaveLength(1);expect(new URL(f.requests[0]!.request.url).pathname).toBe('/aweme/v2/web/module/feed/');
  f.requests[0]!.reply.resolve(response(['fresh']));for(let i=0;i<30;i++)await settle();expect(f.text()).not.toContain('刷新中...');f.swipe(-80);await settle();expect(f.plays[0]?.item.awemeId).toBe('fresh');
});

test('fresh cached feed remains playable when manual feed refresh fails',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.swipe(80);await requestReady(f);
 f.requests[0]!.reply.resolve(response([],503));const end=Date.now()+2000;while(!f.text().includes('网络请求失败')&&Date.now()<end)await settle();expect(f.text()).toContain('网络请求失败');
 f.swipe(-80);await settle();expect(f.plays).toHaveLength(1);expect(f.requests).toHaveLength(1);
});

test('inactive entry reactivation shares a pending page and accepts it only in the current view',async()=>{
 const f=mount();await requestReady(f);f.setActive(false);await settled(f);f.setActive(true);await settle();
 expect(f.requests).toHaveLength(1);f.requests[0]!.reply.resolve(response(['new']));await settled(f);
 expect(f.data.has('douyin.cookie')).toBe(true);f.press();await settle();expect(f.plays[0]?.item.awemeId).toBe('new');
});

test('missing login leaves refresh state without a network request',async()=>{
  const f=mount({logged:false});await settle();expect(f.requests).toHaveLength(0);expect(f.text()).not.toContain('刷新中...');expect(f.text()).toContain('需要登录');f.swipe(-80);await settle();expect(f.routes).toEqual([{name:'login'}]);
});

for(const debug of [false,true])test(`external entry never auto-plays, including a legacy auto-enter flag debug=${debug}`,async()=>{
 debugAllowed=debug;const f=mount({cacheCount:4,hasMore:true,cursor:'c',freshCache:true,autoEnter:true,resume:'2'});await settled(f);await settle();
 expect(f.plays).toHaveLength(0);expect(f.routes).toHaveLength(0);
 f.setActive(false);f.setActive(true);await settled(f);await settle();
 expect(f.plays).toHaveLength(0);
 f.press();expect(f.plays).toHaveLength(1);
 expect(f.plays[0].item.awemeId).toBe('2');expect(f.plays[0].immersive).toBe(true);
});


test('expired anchor feed failure preserves login without detail probes',async()=>{
 const f=mount({cacheCount:4,hasMore:true,cursor:'c'});await requestReady(f);
 f.requests[0]!.reply.resolve(response([],503));await settled(f);
 expect(f.text()).toContain('网络请求失败');expect(f.data.has('douyin.cookie')).toBe(true);
 expect(f.requests.map(x=>new URL(x.request.url).pathname)).toEqual(['/aweme/v2/web/module/feed/']);
});


for(const mode of ['authenticated','unknown'] as const)test(`temporary ${mode} 403 keeps login and retries only when the cooldown timer expires`,async()=>{
 const f=mount({auth403:{sleep:async()=>{},probe:async()=>mode}});await requestReady(f);
 f.requests[0]!.reply.resolve(response([],403));await requestReady(f,2);f.requests[1]!.reply.resolve(response([],403));await settled(f);
 expect(f.text()).toContain('抖音暂时不可用，请稍后重试');expect(f.data.has('douyin.cookie')).toBe(true);expect(f.routes).toEqual([]);expect(retryTimers.filter(t=>!t.cancelled&&t.ms===30000)).toHaveLength(1);const scheduled=retryTimers.find(t=>!t.cancelled&&t.ms===30000)!;expect(scheduled.ms).toBe(30000);
 f.press();await settled(f);expect(f.requests).toHaveLength(2);expect(scheduled.cancelled).toBe(true);
 f.advance(30000);retryTimers.at(-1)!.fire();await requestReady(f,3);f.requests[2]!.reply.resolve(response(['after-cooldown']));await settled(f);
 f.press();await settle();expect(f.plays[0]?.item.awemeId).toBe('after-cooldown');expect(f.data.has('douyin.cookie')).toBe(true);
});

test('leaving or disposing an entry cancels its temporary-failure retry timer',async()=>{
 for(const leave of ['inactive','disposed'] as const){
  retryTimers.length=0;const f=mount({auth403:{sleep:async()=>{}}});await requestReady(f);f.requests[0]!.reply.resolve(response([],403));await requestReady(f,2);f.requests[1]!.reply.resolve(response([],403));await settled(f);
  const timer=retryTimers[0]!;if(leave==='inactive')f.setActive(false);else f.dispose();await settle();expect(timer.cancelled).toBe(true);f.advance(30000);timer.fire();await settle();expect(f.requests).toHaveLength(2);
 }
});

test('cached anchor status8 replaces cached playback with a login action',async()=>{
 const f=mount({cacheCount:4,hasMore:true,cursor:'c'});await requestReady(f);f.requests[0]!.reply.resolve({status:200,headers:{},body:utf8Encode('{"status_code":8}')});
 const end=Date.now()+2000;while(!f.text().includes('需要登录')&&Date.now()<end)await settle();
 expect(f.text()).toContain('需要登录');expect(f.text()).not.toContain('暂无内容');expect(f.data.has('douyin.cookie')).toBe(false);f.press();await settle();expect(f.plays).toHaveLength(0);expect(f.routes).toEqual([{name:'login'}]);
});

test('DYFIX exhausted saved feed is refreshed instead of reused as a ready bootstrap',async()=>{
 const f=mount({cacheCount:4,hasMore:false,cursor:'old'});await requestReady(f);expect(new URL(f.requests[0]!.request.url).pathname).toBe('/aweme/v2/web/module/feed/');expect(f.text()).toContain('刷新中...');
 f.requests[0]!.reply.resolve(response(['new']));for(let i=0;i<30;i++)await settle();f.press();await settle();expect(f.plays[0]?.item.awemeId).toBe('new');
});

 test('DYUI remembered logout renders login immediately even with secure reads blocked',async()=>{
 const gate=deferred<void>();const f=mount({logoutBeforeMount:true,secureGate:gate.promise});
 const initial=f.text();f.press();const routes=[...f.routes];gate.resolve();await settle();
 expect(initial).toContain('需要登录');expect(initial).not.toContain('刷新中');expect(routes).toEqual([{name:'login'}]);
 });

test('DYBENCH entry requests native needs_login presentation and cancels it on deactivation',async()=>{
 const before=(globalThis as any).pod,events:any[]=[];let seq=300;
 (globalThis as any).pod={benchmark:(raw:string)=>{const value=JSON.parse(raw);if(!value.seq)value.seq=++seq;events.push(value);return value.seq;}};
 try{
  const f=mount({logged:false});await settle();const begin=events.find(x=>x.code==='entry_start'),present=events.find(x=>x.code==='needs_login'&&x.presented);
  expect(begin).toBeDefined();expect(present?.seq).toBe(begin.seq);expect(events.some(x=>x.code==='refreshing')).toBe(false);
  f.setActive(false);await settle();expect(events.some(x=>x.code==='needs_login'&&x.cancel_presented&&x.seq===begin.seq)).toBe(true);
 }finally{(globalThis as any).pod=before;}
});

for(const cacheCount of [0,2])test(`DYFIX bounded never-settling feed preserves cached entry (${cacheCount})`,async()=>{
 const f=mount({cacheCount,freshCache:true});await requestReady(f);
 const timeout=retryTimers.find(t=>t.ms===1500&&!t.cancelled)!;expect(timeout).toBeDefined();
 timeout.fire();await settle();expect(f.text()).not.toContain('刷新中');expect(f.data.has('douyin.cookie')).toBe(true);
 if(cacheCount){f.swipe(-80);await settle();expect(f.plays[0]?.item.awemeId).toBe('1');}
 f.requests[0]!.reply.resolve(response(['late']));for(let i=0;i<20;i++)await settle();
 expect(f.text()).not.toContain('刷新中');if(cacheCount){f.swipe(-80);await settle();expect(f.plays.at(-1)?.item.awemeId).toBe('1');}
});

test('DYFIX entry never waits on unrelated history migration',async()=>{
 const f=mount();f.client.prepareHistory=()=>new Promise(()=>{});await requestReady(f);
 expect(f.requests.length).toBe(1);f.requests[0]!.reply.resolve(response(['fresh']));await settled(f);
 expect(f.text()).not.toContain('刷新中');f.press();await settle();expect(f.plays[0]?.item.awemeId).toBe('fresh');
});

test('DYERR cached list is usable while bootstrap is still pending',async()=>{
 const f=mount({cacheCount:2,freshCache:true});await requestReady(f);
 expect(f.text()).not.toContain('刷新中');f.press();expect(f.plays).toHaveLength(1);
 expect(f.plays[0].isCurrent()).toBe(true);f.setActive(false);expect(f.plays[0].isCurrent()).toBe(false);
 f.requests[0]!.reply.resolve(response(['late']));await settle();expect(f.plays).toHaveLength(1);
});

test('DYERR foreground failure offers retry, preserves cooldown and retries the same selection',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();
 const first=f.plays[0];expect(first.onFailure).toBeFunction();
 first.onFailure({code:'TEMPORARILY_UNAVAILABLE',retryAfterMs:45000});
 expect(f.text()).toContain('抖音暂时不可用');expect(f.text()).toContain('重试');expect(f.data.has('douyin.cookie')).toBe(true);
 const retry=retryTimers.find(t=>t.ms===45000&&!t.cancelled)!;expect(retry).toBeDefined();
 f.advance(44999);expect(f.plays).toHaveLength(1);f.advance(1);retry.fire();await settle();
 expect(f.plays).toHaveLength(2);expect(f.plays[1].item.awemeId).toBe(first.item.awemeId);expect(first.isCurrent()).toBe(false);
 // Navigation cancels retries and fences callbacks from earlier actions.
 f.plays[1].onFailure({code:'REQUEST_FAILED'});const pending=[...retryTimers].reverse().find(t=>!t.cancelled)!;
 f.setActive(false);expect(pending.cancelled).toBe(true);pending.fire();await settle();expect(f.plays).toHaveLength(2);
});

test('DYERR transport failures back off and never spin on a cached list',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();
 for(const [index,ms] of [1000,2000,4000].entries()){
  f.plays[index].onFailure({code:'REQUEST_FAILED'});expect(f.text()).toContain('重试');
  const timer=[...retryTimers].reverse().find(t=>!t.cancelled&&t.ms===ms)!;expect(timer).toBeDefined();
  timer.fire();await settle();expect(f.plays).toHaveLength(index+2);
 }
});

test('DYERR accepted refresh pairs native presentation with its own sequence and closed failure',async()=>{
 const before=(globalThis as any).pod,events:any[]=[];let seq=700;
 (globalThis as any).pod={benchmark:(raw:string)=>{const value=JSON.parse(raw);if(!value.seq)value.seq=++seq;events.push(value);return value.seq;}};
 try{
  const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.swipe(80);await requestReady(f);
  expect(f.text()).not.toContain('刷新中');const start=events.find(e=>e.code==='refresh_start');expect(start).toBeDefined();
  expect(events.some(e=>e.code==='refresh_done')).toBe(false);
  const deadline=[...retryTimers].reverse().find(t=>t.ms===DOUYIN_NETWORK_TIMEOUT_MS&&!t.cancelled)!;deadline.fire();await settle();
  expect(f.text()).toContain('内容加载超时');expect(events.filter(e=>e.code==='refresh_done'&&e.presented)).toEqual([{code:'refresh_done',seq:start.seq,presented:true}]);
  expect(events.some(e=>e.code==='error'&&e.seq===start.seq)).toBe(true);
  expect(events.some(e=>e.code==='first_card')).toBe(false);
  f.setActive(false);expect(events.some(e=>e.code==='refresh_done'&&e.cancel_presented&&e.seq===start.seq)).toBe(true);
 }finally{(globalThis as any).pod=before;}
});

test('DYERR feed transport failure automatically retries and successful retry publishes fresh content',async()=>{
 const f=mount();await requestReady(f);f.requests[0]!.reply.resolve(response([],503));await settled(f);
 const timer=retryTimers.find(t=>t.ms>200&&t.ms<=1000&&!t.cancelled)!;expect(timer).toBeDefined();expect(f.text()).toContain('重试');
 timer.fire();await requestReady(f,2);f.requests[1]!.reply.resolve(response(['recovered']));await settled(f);f.press();
 expect(f.plays[0].item.awemeId).toBe('recovered');expect(f.data.has('douyin.cookie')).toBe(true);
});


test('DYERR temporary failures without a cooldown hint back off from thirty to sixty seconds',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();
 for(const [index,ms] of [30000,60000].entries()){
  f.plays[index].onFailure({code:'TEMPORARILY_UNAVAILABLE'});
  const timer=[...retryTimers].reverse().find(t=>!t.cancelled&&t.ms===ms)!;expect(timer).toBeDefined();
  timer.fire();await settle();expect(f.plays).toHaveLength(index+2);
 }
});


test('persisted ready stock enters with zero feed or detail requests',async()=>{
 const f=mount({cacheCount:3,stock:true});await cachedReady(f);expect(f.plays).toHaveLength(0);expect(f.requests).toHaveLength(0);f.press();await settle();
 expect(f.plays[0].item.awemeId).toBe('1');expect(f.plays[0].playlist).toHaveLength(3);expect(f.requests).toHaveLength(0);
});

test('late successful feed after UI deadline becomes playable in the same entry without another request',async()=>{
 const f=mount();await requestReady(f);const deadline=retryTimers.find(t=>t.ms===1500&&!t.cancelled)!;
 deadline.fire();await settle();expect(f.text()).toContain('内容加载较慢，请稍候');expect(f.text()).not.toContain('刷新中');
 expect(retryTimers.some(t=>!t.cancelled&&t.ms===1000)).toBe(false);
 f.requests[0]!.reply.resolve(response(['late-success']));
 const end=Date.now()+2000;while(f.text().includes('内容加载较慢，请稍候')&&Date.now()<end)await settle();
 expect(f.text()).not.toContain('内容加载较慢，请稍候');f.press();await settle();expect(f.plays[0]?.item.awemeId).toBe('late-success');expect(f.requests).toHaveLength(1);
});

test('navigation still fences a late successful feed after the UI deadline',async()=>{
 const f=mount();await requestReady(f);retryTimers.find(t=>t.ms===1500&&!t.cancelled)!.fire();await settle();f.setActive(false);
 f.requests[0]!.reply.resolve(response(['retired']));for(let i=0;i<30;i++)await settle();expect(f.plays).toHaveLength(0);
 expect(f.text()).not.toContain('向上进入短视频流');
});


test('DYENTRY normal refresh after the slow hint completes once with no timeout or retry UI',async()=>{
 const before=(globalThis as any).pod,events:any[]=[];let seq=900;
 (globalThis as any).pod={benchmark:(raw:string)=>{const value=JSON.parse(raw);if(!value.seq)value.seq=++seq;events.push(value);return value.seq;}};
 try {
  const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.swipe(80);await requestReady(f);
  const start=events.find(e=>e.code==='refresh_start');expect(start).toBeDefined();
  const notice=[...retryTimers].reverse().find(t=>t.ms===1500&&!t.cancelled)!;notice.fire();await settle();
  expect(f.text()).toContain('内容加载较慢，请稍候');expect(f.text()).not.toContain('重试');
  expect(events.filter(e=>e.seq===start.seq&&['error','refresh_done'].includes(e.code))).toEqual([]);
  f.swipe(80);await settle();expect(f.requests).toHaveLength(1);
  f.requests[0]!.reply.resolve(response(['normal-refresh']));
  const end=Date.now()+2000;while(f.text().includes('内容加载较慢')&&Date.now()<end)await settle();
  expect(f.text()).not.toContain('内容加载较慢');expect(f.text()).not.toContain('重试');
  expect(events.filter(e=>e.seq===start.seq&&e.code==='error')).toEqual([]);
  expect(events.filter(e=>e.seq===start.seq&&e.code==='refresh_done'&&e.presented)).toHaveLength(1);
  f.press();expect(f.plays[0]?.item.awemeId).toBe('normal-refresh');
 }finally{(globalThis as any).pod=before;}
});

test('DYLOSS only the full 10 second refresh deadline emits entry timeout once',async()=>{
 const original=(globalThis as any).pod,events:any[]=[];let seq=1200;
 (globalThis as any).pod={benchmark:(raw:string)=>{const value=JSON.parse(raw);if(!value.seq)value.seq=++seq;events.push(value);return value.seq;}};
 try{
  const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.swipe(80);await requestReady(f);
  const start=events.find(e=>e.code==='refresh_start');expect(start).toBeDefined();
  retryTimers.find(t=>t.ms===1500&&!t.cancelled)!.fire();await settle();expect(events.filter(e=>e.code==='error')).toHaveLength(0);
  const deadline=retryTimers.find(t=>t.ms===10000&&!t.cancelled)!;expect(deadline).toBeDefined();deadline.fire();await settle();
  expect(events.filter(e=>e.code==='error')).toMatchObject([{seq:start.seq,failure_stage:'entry',failure_code:'timeout'}]);
  f.requests[0]!.reply.resolve(response(['late']));await settle();await settle();expect(events.filter(e=>e.code==='error')).toHaveLength(1);
 }finally{(globalThis as any).pod=original;}
});

test('DYENTRY verified complete inventory stays on the cover until a tap without a feed request',async()=>{
 const f=mount({cacheCount:3,freshCache:true,hasMore:true,cursor:'c',stock:true});
 // This fixture intentionally uses remote items for old prefix stock above;
 // exercise the complete-only branch with a separate local stock adapter.
 f.dispose();
 const item={awemeId:'local',description:'offline',authorName:'fixture',playUrl:'file:///complete/local.mp4',durationMs:12000,variants:[]} as any;
 const data=new Map([['douyin.cookie','fixture']]);let requests=0,plays:any[]=[];
 const client=new DouyinClient({secureStorage:{get:async k=>data.get(k)??null,set:async()=>{},remove:async()=>{}},signer:{sign:()=> 'fixture'},transport:{request:async()=>{requests++;throw Error('offline');}}});
 let dispose!:()=>void;const view=createRoot(stop=>{dispose=stop;stops.push(stop);return ImmersiveEntry({route:{name:'entry'},width:233,height:233,active:true,client,restoreStock:async()=>[item],onPlay:(value:any)=>plays.push(value),onNavigate(){}} as any);});
 await settle();expect(requests).toBe(0);expect(plays).toHaveLength(0);
 expect(nodes(view).some(n=>n.kind==='Text'&&n.props.children==='抖音')).toBe(true);
 nodes(view).find(n=>n.props.accessibilityLabel==='向上进入视频流')!.props.onPress();await settle();
 expect(plays).toHaveLength(1);expect(plays[0].playback.playUrl).toBe(item.playUrl);dispose();
});

test('DYENTRY stock entry, reactivation and remount require an explicit play action',async()=>{
 const events:string[]=[],item={awemeId:'disk',playUrl:'file:///complete.mp4',variants:[],description:'stored',authorName:'author',durationMs:1000} as any;
 const client=new DouyinClient({secureStorage:{get:async()=> 'sessionid=fixture',set:async()=>{},remove:async()=>{}},signer:{sign:()=>''},transport:{request:async()=>{throw Error('network forbidden');}}});
 const [active,setActive]=createSignal(true);
 const props={route:{name:'entry'},client,width:240,height:240,get active(){return active();},restoreStock:async()=>[item],
  // Legacy native preview must never cover the title page or authorize playback.
  presentStock:()=>{events.push('image');return {result:Promise.resolve({presented:true,token:1}),cancel(){}};},
  onPlay:()=>events.push('play'),onNavigate(){},onPreloadStop(){}} as unknown as DouyinScreenProps;
 let dispose!:()=>void;let view=createRoot(stop=>{dispose=stop;return ImmersiveEntry(props);});
 const press=()=>nodes(view).find(n=>n.props.accessibilityLabel==='向上进入视频流')!.props.onPress();
 await settle();await settle();expect(events).toEqual([]);
 expect(nodes(view).some(n=>n.kind==='Text'&&n.props.children==='抖音')).toBe(true);
 press();expect(events).toEqual(['play']);
 setActive(false);await settle();setActive(true);await settle();await settle();expect(events).toEqual(['play']);
 dispose();view=createRoot(stop=>{stops.push(stop);return ImmersiveEntry(props);});await settle();await settle();expect(events).toEqual(['play']);
 press();expect(events).toEqual(['play','play']);
});

test('cold entry gives the first feed its full timeout after restoring credentials and inventory',async()=>{
 const credentials=deferred<void>(),stock=deferred<any[]>();
 const f=mount({historySeparate:true,secureGate:credentials.promise,stockGate:stock.promise});
 await settle();
 // The watch can deliver overdue timers together after startup work stalls.
 for(const timer of retryTimers.filter(t=>!t.cancelled))timer.fire();
 await settle();
 expect(f.text()).not.toContain('重试');
 expect(f.requests).toHaveLength(0);
 stock.resolve([]);
 credentials.resolve();
 await requestReady(f);
 expect(f.requests).toHaveLength(1);
 expect(f.requests[0].request.headers?.Cookie).toBe('sessionid=fixture');
 f.requests[0].reply.resolve(response(['cold-first']));
 const end=Date.now()+2000;
 while(f.button()?.props.accessibilityLabel!=='向上进入视频流'&&Date.now()<end)await settle();
 f.press();
 expect(f.plays[0]?.item.awemeId).toBe('cold-first');
});

for(const label of ['cloud worker secure lock','slow cookie read'])test(`DYWAIT ${label} cannot block an independent cached queue`,async()=>{
 const gate=deferred<void>();const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c',historySeparate:true,secureGate:gate.promise});
 await cachedReady(f);f.press();expect(f.plays[0]?.item.awemeId).toBe('1');expect(f.requests).toHaveLength(0);
 gate.resolve();await settle();
});
test('DYWAIT stuck stock does not hide a ready cached queue',async()=>{
 const stock=deferred<any[]>();const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c',stockGate:stock.promise});
 await settle();retryTimers.find(t=>t.ms===200&&!t.cancelled)!.fire();await cachedReady(f);f.press();expect(f.plays[0]?.item.awemeId).toBe('1');
 stock.resolve([]);await settle();
});
test('DYWAIT empty stock with a ready queue stays usable while feed restore hangs',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c',stockGate:Promise.resolve([]),feedGate:new Promise(()=>{})});
 await cachedReady(f);f.press();expect(f.plays[0]?.item.awemeId).toBe('1');
});
test('DYWAIT-B inactive cover renders no error or interactive overlay',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();f.plays[0].onFailure({code:'REQUEST_FAILED'});
 expect(f.text()).toContain('重试');f.setActive(false);await settle();expect(f.text()).toBe('');
 f.plays[0].onFailure({code:'REQUEST_FAILED'});await settle();expect(f.text()).toBe('');
});

test('DYWAIT late verified stock remains available after the short local deadline',async()=>{
 const stock=deferred<any[]>(),secure=deferred<void>();const f=mount({stockGate:stock.promise,secureGate:secure.promise,historySeparate:true});
 await settle();retryTimers.find(t=>t.ms===200&&!t.cancelled)!.fire();await settle();
 stock.resolve([{awemeId:'offline',playUrl:'file:///verified/offline.mp4',variants:[],description:'offline',authorName:'fixture',durationMs:1000}]);
 await settle();expect(f.plays).toHaveLength(0);f.press();expect(f.plays[0].item.playUrl).toBe('file:///verified/offline.mp4');expect(f.requests).toHaveLength(0);secure.resolve();await settle();
});


test('DYWAIT cached offline entry still shows Login after an explicit logout',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);await f.client.logout();await settle();
 expect(f.text().split('\n')).toContain('登录');f.press();await settle();expect(f.routes.at(-1)).toEqual({name:'login'});expect(f.plays).toHaveLength(0);
});

test('DYWAIT-C late large verified stock takes priority while its cached cover is still active',async()=>{
 const stock=deferred<any[]>();const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c',stockGate:stock.promise});
 await f.client.restorePlaybackQueue();await f.client.restoreFeed();retryTimers.find(t=>t.ms===200&&!t.cancelled)!.fire();await cachedReady(f);expect(f.plays).toHaveLength(0);
 stock.resolve([{awemeId:'large-local',playUrl:'file:///verified/large.mp4',variants:[],description:'offline',authorName:'fixture',durationMs:60000}]);
 await settle();await settle();expect(f.plays).toHaveLength(0);f.press();expect(f.plays[0]?.item.playUrl).toBe('file:///verified/large.mp4');expect(f.requests).toHaveLength(0);
});

// T-DOUYIN-ENTRY-LAYOUT: regressions against the reported overlapping status rows.
test('entry slow refresh replaces the subtitle even with cached items',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.swipe(80);await requestReady(f);
 [...retryTimers].reverse().find(t=>t.ms===1500&&!t.cancelled)!.fire();await settle();
 expect(f.text()).toContain('内容加载较慢，请稍候');
 expect(f.text()).not.toContain('下拉刷新，向上进入短视频流');
 expect(f.text()).not.toContain('重试');
});
for(const outcome of ['success','failure','deadline','inactive','enter'] as const)test(`NOPLAY cached pull refresh shows a top ring until ${outcome}`,async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);
 expect(f.indicators()).toHaveLength(0);
 f.swipe(80);await requestReady(f);
 expect(f.indicators()).toHaveLength(1);
 expect(f.indicators()[0]!.props).toMatchObject({size:16,accessibilityLabel:'正在刷新抖音内容'});
 f.swipe(80);await settle();expect(f.requests).toHaveLength(1);
 if(outcome==='success')f.requests[0]!.reply.resolve(response(['fresh']));
 else if(outcome==='failure')f.requests[0]!.reply.reject({code:'network_error'});
 else if(outcome==='deadline')[...retryTimers].reverse().find(t=>t.ms===DOUYIN_NETWORK_TIMEOUT_MS&&!t.cancelled)!.fire();
 else if(outcome==='inactive')f.setActive(false);
 else f.press();
 for(let i=0;i<100&&f.indicators().length;i++)await settle();
 expect(f.indicators()).toHaveLength(0);
});
test('entry deadline shows a timeout error and retry without loading copy',async()=>{
 const f=mount();await requestReady(f);
 retryTimers.find(t=>t.ms===DOUYIN_NETWORK_TIMEOUT_MS&&!t.cancelled)!.fire();await settle();
 expect(f.text()).toContain('内容加载超时');expect(f.text()).toContain('重试');
 expect(f.text()).not.toContain('请稍候');expect(f.text()).not.toContain('刷新中...');
});

for(const size of [466,454,390])for(const shape of ['round','square'])test(`entry layout ${size}px ${shape}: every state has one bounded subtitle and a non-overlapping column`,async()=>{
 const {rectInsideCircle}=await import('@podjs/framework/watch-ui');
 const {douyinEntrySubtitle}=await import('../src/ui/douyin/entry-layout.ts');
 for(const showNotice of [true,false])for(const auth of ['unknown','logged-in','logged-out'] as const)
 for(const hasItems of [true,false])for(const busy of [true,false])for(const slow of [true,false])
 for(const error of ['', '内容加载超时','网络请求失败，请稍后重试','需要登录，请重新登录']){
  const state={auth,hasItems,busy,slow,error};let dispose!:()=>void;
  const view=createRoot(stop=>{dispose=stop;return ImmersiveEntryContent({...state,width:size/2,height:size/2,showNotice,onInfo(){},onRetry(){},onEnter(){}});});
  try{
   const all=nodes(view),subtitle=all.filter(n=>n.kind==='Text'&&n.props.accessibilityLabel===douyinEntrySubtitle(state));
   expect(subtitle).toHaveLength(1);expect(String(subtitle[0].props.children)).not.toContain('\n');
   const measure=(text:string)=>Array.from(text).reduce((n,c)=>n+(c.charCodeAt(0)>255?12:6.6),0);
   expect(measure(subtitle[0].props.children)).toBeLessThanOrEqual(subtitle[0].props.style.width+0.001);
   expect(subtitle[0].props.style.textColor).toBe(error?'#ff5a5f':'#b6b6b6');
   expect(all.filter(n=>n.props.accessibilityLabel==='重试')).toHaveLength(error?1:0);
   const viewport=all.find(n=>n.props.style?.scale!==undefined)!.props.style;
   expect(viewport.originX).toBe(-0.5);expect(viewport.originY).toBe(-0.5);
   const column=all.filter(n=>n.props.style?.insetT!==undefined&&n.props.style.width>40&&n.props.style.scale===undefined)
    .map(n=>({x:n.props.style.insetL,y:n.props.style.insetT,width:n.props.style.width,height:n.props.style.height})).sort((a,b)=>a.y-b.y);
   expect(column).toHaveLength(3+Number(showNotice)+Number(!!error));
   let bottom=0;for(const rect of column){
    expect(rect.y).toBeGreaterThanOrEqual(bottom);bottom=rect.y+rect.height;
    const scaled={x:2*(viewport.insetL+233*(0.5+viewport.originX)+(rect.x-233*(0.5+viewport.originX))*viewport.scale),y:2*(viewport.insetT+233*(0.5+viewport.originY)+(rect.y-233*(0.5+viewport.originY))*viewport.scale),width:2*rect.width*viewport.scale,height:2*rect.height*viewport.scale};
    expect(rectInsideCircle(scaled,{cx:size/2,cy:size/2,radius:size/2},size/233)).toBe(true);
   }
   if(error){const index=column.findIndex(rect=>rect.width===103),retry=column[index];
    expect(retry.width*size/233).toBeCloseTo(206*size/466);
    expect((column[index+1].y-retry.y-retry.height)*size/233).toBeGreaterThanOrEqual(12);
    if(showNotice)expect((retry.y-column[index-1].y-column[index-1].height)*size/233).toBeGreaterThanOrEqual(12);
   }
  }finally{dispose();}
 }
});
test('entry subtitle truncates every login-state message with the painted font in one line',async()=>{
 const {entrySubtitleLine}=await import('../src/ui/douyin/entry-layout.ts');
 const {loginGate,loginError,loginStatusMessage,DOUYIN_QR_WAIT}=await import('../src/ui/douyin/login-state.ts');
 const messages=[DOUYIN_QR_WAIT.message,...['checking','unavailable','bluetooth','wifi'].flatMap(status=>[false,true].flatMap(available=>{const gate=loginGate(status as any,available);return gate?[gate.title,gate.detail]:[];})),
 ...['webview_unavailable','browser_qr_timeout','browser_auth_timeout','browser_script_error','webview_renderer_gone','webview_http_403','webview_http_500','busy','cancelled','other',...Array.from({length:16},(_,i)=>`webview_load_-${i+1}`)].map(code=>loginError({code}).message)];
 for(const loading of [true,false])for(const verifying of [true,false])for(const cancelled of [true,false])for(const loginPanelVisible of [true,false])
 for(const qr of [undefined,{type:'qr',kind:'login'},{type:'qr',kind:'secondVerify'}])messages.push(loginStatusMessage({loading,verifying,cancelled,loginPanelVisible,qr} as any));
 for(const width of [150,170,190])for(const message of messages){
  const measure=(text:string)=>Array.from(text).reduce((n,c)=>n+(c.charCodeAt(0)>255?12:6.6),0),line=entrySubtitleLine(message,width,measure);
  expect(line).not.toContain('\n');expect(measure(line)).toBeLessThanOrEqual(width);
  if(measure(message.replace(/\s*\n\s*/g,' '))>width)expect(line.endsWith('…')).toBe(true);
 }
});

test('ISSUEA1 restored Douyin parent reconstructs data and permits refresh and explicit playback',async()=>{
 const first=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'old-cursor'});
 await cachedReady(first);first.press();await settle();
 expect(first.plays).toHaveLength(1);
 const task=captureActivityNavigation({saved:{},retained:{}},[
  {page:'home'},{page:'douyin',douyinRoute:{name:'entry'}},
  {page:'video',videoTarget:{kind:'douyin',awemeId:'1',immersive:true}},
 ]);
 first.dispose();
 const restored=startupActivityNavigation({saved:JSON.parse(JSON.stringify(task.saved)),retained:{}})!;
 expect(restored.map(entry=>entry.page)).toEqual(['home','douyin']);
 expect(restored.at(-1)?.douyinRoute).toEqual({name:'entry'});
 const second=mount({storage:first.data});
 await cachedReady(second);
 expect(second.client).not.toBe(first.client);
 expect(second.plays).toHaveLength(0);
 expect(second.requests).toHaveLength(0);
 expect(second.text()).toContain('下拉刷新，向上进入短视频流');
 second.swipe(80);await requestReady(second);
 expect(second.requests).toHaveLength(1);
 const deadline=retryTimers.find(timer=>timer.ms===DOUYIN_NETWORK_TIMEOUT_MS&&!timer.cancelled)!;
 expect(deadline).toBeDefined();
 second.requests[0]!.reply.resolve(response(['after-restart']));
 const end=Date.now()+2000;while(!deadline.cancelled&&Date.now()<end)await settle();
 expect(deadline.cancelled).toBe(true);
 expect(second.text()).not.toContain('刷新中...');
 second.press();await settle();
 expect(second.plays).toHaveLength(1);
 expect(second.plays[0].item.awemeId).toBe('after-restart');
 expect(second.plays[0]).not.toBe(first.plays[0]);
 expect(first.plays).toHaveLength(1);
});


test('DYENTRY review: cover and prewarm emit no video endpoint and preserve credentials and stopped background traffic',async()=>{
 const before=(globalThis as any).pod,marks:any[]=[],mutations:string[]=[],plays:any[]=[];let seq=5000,prewarms=0,requests=0;
 (globalThis as any).pod={benchmark:(raw:string)=>{const row=JSON.parse(raw);if(!row.seq)row.seq=++seq;marks.push(row);return row.seq;}};
 try{
  const item={awemeId:'review-local',playUrl:'file:///review.mp4',variants:[],description:'offline',authorName:'fixture',durationMs:1000} as any;
  const client=new DouyinClient({secureStorage:{get:async()=> 'sessionid=fixture',set:async()=>{mutations.push('write');},remove:async()=>{mutations.push('remove');}},
   signer:{sign:()=>''},transport:{request:async()=>{requests++;throw Error('offline');}}});
  client.stopMediaTraffic();
  const [active,setActive]=createSignal(true);let view:any;
  createRoot(stop=>{stops.push(stop);view=ImmersiveEntry({route:{name:'entry'},client,width:233,height:233,get active(){return active();},restoreStock:async()=>[item],
   onPreloadWindow:()=>{prewarms++;},onPreloadStop(){},onPlay:(request:any)=>plays.push(request),onNavigate(){}} as any);});
  await cachedReady({text:()=>nodes(view).filter(n=>n.kind==='Text').map(n=>n.props.children).join('\n')});
  expect(prewarms).toBeGreaterThan(0);expect(plays).toHaveLength(0);expect(marks.some(m=>m.code==='first_card'||m.code==='incoming_first_frame')).toBe(false);
  expect(marks.some(m=>m.code==='startup_stage'&&m.startup_stage==='play_tap')).toBe(false);
  nodes(view).find(n=>n.props.accessibilityLabel==='向上进入视频流')!.props.onPress();
  expect(plays).toHaveLength(1);expect(marks.filter(m=>m.code==='startup_stage'&&m.startup_stage==='play_tap')).toHaveLength(1);
  expect(marks.some(m=>m.code==='first_card'||m.code==='incoming_first_frame')).toBe(false);
  plays[0].onFailure({code:'REQUEST_FAILED'});
  retryTimers.find(timer=>timer.ms>200&&timer.ms<=1000&&!timer.cancelled)!.fire();await settle();
  expect(plays).toHaveLength(2);expect(marks.filter(m=>m.code==='startup_stage'&&m.startup_stage==='play_tap')).toHaveLength(1);
  setActive(false);await settle();setActive(true);await cachedReady({text:()=>''});
  expect(plays).toHaveLength(2);expect(client.authState()).toBe('logged-in');expect(mutations).toEqual([]);
  expect(requests).toBe(0);expect(await client.fetchFeedPage({count:1,background:{isCurrent:()=>true,onCancel:()=>()=>{}}})).toMatchObject({ok:false,code:'TEMPORARILY_UNAVAILABLE'});expect(requests).toBe(0);
 }finally{(globalThis as any).pod=before;}
});
for(const handedOff of [false,true])test(`NOPLAY source ownership survives cover inactivity only after player handoff=${handedOff}`,async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();
 const request=f.plays[0];expect(request.isCurrent()).toBe(true);
 if(handedOff)request.onSourcePublished?.({platform:'douyin',awemeId:'1',previewOnly:true});
 f.setActive(false);expect(request.isCurrent()).toBe(handedOff);
 if(handedOff){await f.client.logout();expect(request.isCurrent()).toBe(false);}
});

test('backgrounded entry suspends retry; a fifteen minute cooldown cannot trigger work at two minutes',async()=>{
 const f=mount({cacheCount:4,freshCache:true,hasMore:true,cursor:'c'});await cachedReady(f);f.press();
 const attempts=()=>f.plays.length;expect(attempts()).toBe(1);
 f.plays[0].onFailure({code:'TEMPORARILY_UNAVAILABLE',retryAfterMs:900000});
 const timer=retryTimers.find(t=>!t.cancelled&&t.ms===120000);expect(timer).toBeDefined();
 timer!.fire();await settle();expect(attempts()).toBe(1);
 const pending=retryTimers.at(-1)!;setEntryLife('background');
 try{expect(pending.cancelled).toBe(true);pending.fire();await settle();expect(attempts()).toBe(1);}
 finally{setEntryLife('active');}
});
