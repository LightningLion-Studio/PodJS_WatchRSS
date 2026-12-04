import {expect,test} from "bun:test";
import {
 CONTENT_DOWNLOAD_FAILED,CONTENT_DOWNLOAD_INTERRUPTED,CONTENT_DOWNLOAD_MISSING,CONTENT_DOWNLOAD_NOT_READY,
 clampLines,cometOpacity,contentDownloadHint,contentDownloadPercent,contentDownloadProgressSource,contentDownloadStageLabel,
 createContentDownloadSession,loadContentUntilReady,safeBandWidth,settleWithin,stackBlocks,
 type ContentBodyState,type ContentDownloadProgress,
} from "../src/ui/content-downloading.ts";

/** Manual host timers: tests decide when each delay fires. */
function timers(){
 const pending:{ms:number;resolve:()=>void;cancelled:boolean}[]=[];
 const timer=(ms:number)=>{
  let resolve!:()=>void;const result=new Promise<void>(done=>{resolve=done;});
  const entry={ms,resolve,cancelled:false};pending.push(entry);
  return {result,cancel(){entry.cancelled=true;}};
 };
 const fire=(ms:number)=>{const entry=pending.find(value=>value.ms===ms&&!value.cancelled);if(!entry)throw new Error(`no ${ms}ms timer`);pending.splice(pending.indexOf(entry),1);entry.resolve();};
 return {timer,fire,pending};
}
const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
type Body={id:string;state:ContentBodyState};

test("percent prefers explicit values, derives from chunks and clamps",()=>{
 expect(contentDownloadPercent({stage:'body',percent:42.5})).toBe(42.5);
 expect(contentDownloadPercent({stage:'body',percent:140})).toBe(100);
 expect(contentDownloadPercent({stage:'body',loadedChunks:3,totalChunks:12})).toBe(25);
 expect(contentDownloadPercent({stage:'body',loadedChunks:3,totalChunks:0})).toBeUndefined();
 expect(contentDownloadPercent({stage:'connecting'})).toBeUndefined();
 expect(contentDownloadPercent({stage:'error',percent:50})).toBeUndefined();
});

test("labels and hints cover every stage, chunks, slow networks and errors",()=>{
 expect(['connecting','catalog','body','preparing','error'].map(stage=>contentDownloadStageLabel(stage as ContentDownloadProgress['stage'])))
  .toEqual(['正在连接云端','正在获取目录','正在下载正文','正在准备阅读','下载失败']);
 expect(contentDownloadHint({stage:'body',loadedChunks:4,totalChunks:9},false)).toBe('已下载 4/9 段');
 expect(contentDownloadHint({stage:'body'},false)).toBe('下载完成后自动打开');
 expect(contentDownloadHint({stage:'connecting'},true)).toBe('网络较慢，右滑可返回');
 expect(contentDownloadHint({stage:'preparing'},false)).toBe('马上就好');
 expect(contentDownloadHint({stage:'error'},false)).toBe(CONTENT_DOWNLOAD_FAILED);
 expect(contentDownloadHint({stage:'error',message:'自定义'},false)).toBe('自定义');
});

test("round bands keep every corner inside the display circle",()=>{
 const size=233,radius=size/2;
 for(let top=0;top<size;top+=7){
  const width=safeBandWidth(size,size,top,18,true,6);
  if(!width)continue;
  for(const y of [top,top+18])for(const x of [(size-width)/2,(size+width)/2])
   expect(Math.hypot(x-radius,y-radius)).toBeLessThanOrEqual(radius);
 }
 expect(safeBandWidth(size,size,0,18,true,6)).toBe(0);
 expect(safeBandWidth(200,240,0,18,false,14)).toBe(172);
});

test("downloading and error stacks fit the 233 round display",()=>{
 const size=233;
 const check=(blocks:Parameters<typeof stackBlocks>[1],widths:Partial<Record<string,number>>)=>{
  const tops=stackBlocks(size,blocks);
  for(const block of blocks){
   const need=widths[block.key];
   if(need!==undefined)expect(safeBandWidth(size,size,tops[block.key],block.height,true,6)).toBeGreaterThanOrEqual(need);
  }
  return tops;
 };
 // Two title lines of ≥140 px, the 66 px ring and a one-line hint.
 const downloading=check([{key:'title',height:36,gap:0},{key:'ring',height:66,gap:10},{key:'stage',height:18,gap:10},{key:'hint',height:15,gap:2}],{title:140,ring:66,hint:140});
 expect(downloading.title).toBeGreaterThan(30);
 // Error: one title line, badge, two hint lines and the 120 px retry pill.
 check([{key:'title',height:18,gap:0},{key:'ring',height:40,gap:10},{key:'stage',height:18,gap:8},{key:'hint',height:30,gap:2},{key:'button',height:32,gap:10}],{title:120,hint:120,button:120});
});

test("titles clamp with an ellipsis that fits the line",()=>{
 const measure=(text:string)=>[...text].length*10;
 expect(clampLines(['一二三四五','六七八九十','十一'],2,50,measure)).toEqual(['一二三四五','六七八九…']);
 expect(clampLines(['短'],2,50,measure)).toEqual(['短']);
});

test("comet tail fades behind the head and wraps around the ring",()=>{
 expect(cometOpacity(5,20,5,9)).toBe(1);
 expect(cometOpacity(4,20,5,9)).toBeGreaterThan(cometOpacity(3,20,5,9));
 expect(cometOpacity(19,20,1,9)).toBeGreaterThan(.16);
 expect(cometOpacity(6,20,5,9)).toBe(.16);
});

test("settleWithin opens directly only for work that beats the timer",async()=>{
 const fast=timers();
 const quick=await settleWithin(Promise.resolve('body'),fast.timer(60));
 expect(quick).toEqual({done:true,value:'body'});
 expect(fast.pending[0]!.cancelled).toBe(true);
 const slow=timers();
 const outcome=settleWithin(new Promise<string>(()=>{}),slow.timer(60));
 slow.fire(60);
 expect(await outcome).toEqual({done:false});
});

test("restoring bodies poll on schedule and give up with a retryable error",async()=>{
 const reads:ContentBodyState[]=['restoring','restoring','ready'];const waits:number[]=[];
 const ready=await loadContentUntilReady<Body>({load:async()=>({id:'1',state:reads.shift()!}),state:body=>body.state,alive:()=>true,sleep:async ms=>{waits.push(ms);},retryDelays:[10,20]});
 expect(ready).toEqual({kind:'ready',value:{id:'1',state:'ready'}});
 expect(waits).toEqual([10,20]);
 const stuck=await loadContentUntilReady<Body>({load:async()=>({id:'1',state:'restoring'}),state:body=>body.state,alive:()=>true,sleep:async()=>{},retryDelays:[1]});
 expect(stuck).toEqual({kind:'failed',message:CONTENT_DOWNLOAD_NOT_READY});
 expect(await loadContentUntilReady<Body>({load:async()=>null,state:body=>body.state,alive:()=>true,sleep:async()=>{}})).toEqual({kind:'failed',message:CONTENT_DOWNLOAD_MISSING});
 expect(await loadContentUntilReady<Body>({load:async()=>{throw new Error('offline');},state:body=>body.state,alive:()=>true,sleep:async()=>{}})).toEqual({kind:'failed',message:CONTENT_DOWNLOAD_INTERRUPTED});
 expect(await loadContentUntilReady<Body>({load:async()=>({id:'1',state:'failed'}),state:body=>body.state,alive:()=>true,sleep:async()=>{}})).toEqual({kind:'failed',message:CONTENT_DOWNLOAD_FAILED});
});

test("a session reuses the in-flight read, reports stages and opens the reader once",async()=>{
 const clock=timers();let resolveFirst!:(value:Body)=>void;let loads=0;const opened:Body[]=[];
 const session=createContentDownloadSession<Body>({
  title:'第一章',first:new Promise<Body>(resolve=>{resolveFirst=resolve;}),
  load:async()=>{loads++;return {id:'1',state:'ready'};},state:body=>body.state,alive:()=>true,timer:clock.timer,
  onReady:body=>{opened.push(body);},retryDelays:[1500],
 });
 session.start();await flush();
 expect(session.progress().stage).toBe('connecting');
 expect(session.running()).toBe(true);
 clock.fire(700);await flush();
 expect(session.progress().stage).toBe('body');
 resolveFirst({id:'1',state:'restoring'});await flush();
 expect(loads).toBe(0);
 clock.fire(1500);await flush();
 expect(loads).toBe(1);
 expect(opened).toEqual([{id:'1',state:'ready'}]);
 expect(session.running()).toBe(false);
});

test("reported progress drives the page and completion wakes the poll early",async()=>{
 const clock=timers();let listener:((progress:ContentDownloadProgress)=>void)|undefined;let unsubscribed=0;
 const states:ContentBodyState[]=['restoring','ready'];const opened:string[]=[];
 const session=createContentDownloadSession<Body>({
  title:'文章',load:async()=>({id:'1',state:states.shift()!}),state:body=>body.state,alive:()=>true,timer:clock.timer,
  subscribe:next=>{listener=next;return ()=>{unsubscribed++;};},onReady:body=>{opened.push(body.id);},retryDelays:[60000],
 });
 session.start();await flush();
 listener!({stage:'catalog'});
 expect(session.progress()).toEqual({stage:'catalog'});
 listener!({stage:'body',loadedChunks:2,totalChunks:8});
 expect(contentDownloadPercent(session.progress())).toBe(25);
 clock.fire(700);await flush();
 expect(session.progress().stage).toBe('body');
 listener!({stage:'body',percent:100});await flush();
 expect(opened).toEqual(['1']);
 expect(unsubscribed).toBe(1);
 expect(clock.pending.filter(entry=>!entry.cancelled)).toEqual([]);
});

test("failures stay on the page until retry, and retry runs a fresh read",async()=>{
 const clock=timers();const results:(Body|null)[]=[null,{id:'1',state:'ready'}];const opened:string[]=[];
 const session=createContentDownloadSession<Body>({
  title:'文章',load:async()=>results.shift()!,state:body=>body.state,alive:()=>true,timer:clock.timer,onReady:body=>{opened.push(body.id);},
 });
 session.start();await flush();
 expect(session.progress()).toEqual({stage:'error',message:CONTENT_DOWNLOAD_MISSING});
 expect(session.running()).toBe(false);
 session.retry();await flush();
 expect(opened).toEqual(['1']);
});

test("a rejected open keeps the retryable error state",async()=>{
 const session=createContentDownloadSession<Body>({
  title:'文章',load:async()=>({id:'1',state:'ready'}),state:body=>body.state,alive:()=>true,timer:timers().timer,
  onReady:()=>{throw new Error('markRead failed');},
 });
 session.start();await flush();
 expect(session.progress()).toEqual({stage:'error',message:CONTENT_DOWNLOAD_FAILED});
});

test("leaving the page cancels the open: late results never navigate",async()=>{
 const clock=timers();let resolve!:(value:Body)=>void;let present=true;const opened:string[]=[];let unsubscribed=0;
 const session=createContentDownloadSession<Body>({
  title:'文章',first:new Promise<Body>(done=>{resolve=done;}),load:async()=>({id:'1',state:'ready'}),state:body=>body.state,
  alive:()=>present,timer:clock.timer,subscribe:()=>()=>{unsubscribed++;},onReady:body=>{opened.push(body.id);},
 });
 session.start();await flush();
 present=false;session.cancel();
 resolve({id:'1',state:'ready'});await flush();
 expect(opened).toEqual([]);
 expect(session.running()).toBe(false);
 expect(unsubscribed).toBe(1);
 session.retry();await flush();
 expect(opened).toEqual([]);
});

test("a hook that returns no unsubscribe function never stalls the download",async()=>{
 const opened:string[]=[];
 const session=createContentDownloadSession<Body>({
  title:'文章',load:async()=>({id:'1',state:'ready'}),state:body=>body.state,alive:()=>true,timer:timers().timer,
  subscribe:(()=>Promise.resolve(null)) as never,onReady:body=>{opened.push(body.id);},
 });
 session.start();await flush();
 expect(opened).toEqual(['1']);
 expect(()=>session.cancel()).not.toThrow();
});

test("an inactive owner stops the run so it can restart later",async()=>{
 const clock=timers();let active=true;const states:ContentBodyState[]=['restoring','ready'];const opened:string[]=[];
 const session=createContentDownloadSession<Body>({
  title:'文章',load:async()=>({id:'1',state:states.shift()!}),state:body=>body.state,alive:()=>active,timer:clock.timer,onReady:body=>{opened.push(body.id);},retryDelays:[1500],
 });
 session.start();await flush();
 active=false;clock.fire(1500);await flush();
 expect(session.running()).toBe(false);
 expect(opened).toEqual([]);
 active=true;session.start();await flush();
 expect(opened).toEqual(['1']);
});

test("the Sync v3 subscribeArticleDownloadProgress hook is optional and bound to its service",()=>{
 expect(contentDownloadProgressSource({})).toBeUndefined();
 const services={calls:0,subscribeArticleDownloadProgress(this:{calls:number}){this.calls++;return ()=>{};}};
 const source=contentDownloadProgressSource(services)!;
 source('1',()=>{});
 expect(services.calls).toBe(1);
});
