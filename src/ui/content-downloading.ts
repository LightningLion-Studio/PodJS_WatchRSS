import {createSignal,type Accessor} from "solid-js";

/** Stages a body download reports to the watch. `error` is terminal until the user retries. */
export type ContentDownloadStage='connecting'|'catalog'|'body'|'preparing'|'error';
export interface ContentDownloadProgress{
 stage:ContentDownloadStage;
 /** 0–100. Omitted while the size is unknown. */
 percent?:number;
 loadedChunks?:number;
 totalChunks?:number;
 /** Short user-facing text; only shown for `error`. */
 message?:string;
}
/** Optional Sync v3 hook: report progress for one article and return an unsubscribe function. */
export type ContentDownloadProgressSource=(articleId:string,listener:(progress:ContentDownloadProgress)=>void)=>()=>void;
export type ContentBodyState='ready'|'restoring'|'failed';
export type HostTimer=(milliseconds:number)=>{result:Promise<void>;cancel():void};

/** A body that resolves within this window opens directly, without the download page. */
export const CONTENT_FAST_OPEN_MS=60;
/** Restoring bodies are re-read on this schedule (≈1 min) before the page offers a retry. */
export const CONTENT_RESTORE_POLL_MS=[1500,3000,5000,8000,8000,8000,10000,10000] as const;
export const CONTENT_SLOW_HINT_MS=8000;

export const CONTENT_DOWNLOAD_MISSING='文章不存在，请返回后重试';
export const CONTENT_DOWNLOAD_FAILED='正文下载失败，请稍后重试';
export const CONTENT_DOWNLOAD_NOT_READY='云端正文尚未就绪，请稍后重试';
export const CONTENT_DOWNLOAD_INTERRUPTED='下载中断，请检查网络后重试';

const STAGE_LABEL:Record<ContentDownloadStage,string>={
 connecting:'正在连接云端',catalog:'正在获取目录',body:'正在下载正文',preparing:'正在准备阅读',error:'下载失败',
};
export const contentDownloadStageLabel=(stage:ContentDownloadStage)=>STAGE_LABEL[stage]??STAGE_LABEL.body;

/** Explicit percent wins; chunk counts derive one; anything else is indeterminate. */
export function contentDownloadPercent(progress:ContentDownloadProgress):number|undefined{
 if(progress.stage==='error')return undefined;
 const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
 const raw=finite(progress.percent)?progress.percent
  :finite(progress.loadedChunks)&&finite(progress.totalChunks)&&progress.totalChunks>0?progress.loadedChunks/progress.totalChunks*100:undefined;
 return raw===undefined?undefined:Math.max(0,Math.min(100,raw));
}

export function contentDownloadHint(progress:ContentDownloadProgress,slow:boolean):string{
 if(progress.stage==='error')return progress.message?.trim()||CONTENT_DOWNLOAD_FAILED;
 const {loadedChunks:loaded,totalChunks:total}=progress;
 if(progress.stage==='body'&&typeof loaded==='number'&&typeof total==='number'&&total>1)return `已下载 ${Math.min(loaded,total)}/${total} 段`;
 if(slow)return '网络较慢，右滑可返回';
 return progress.stage==='preparing'?'马上就好':'下载完成后自动打开';
}

/** Usable width of a horizontal band, keeping all four corners inside the round display. */
export function safeBandWidth(width:number,height:number,top:number,bandHeight:number,round:boolean,margin=10):number{
 if(!round)return Math.max(0,width-2*margin);
 const radius=Math.min(width,height)/2-margin,mid=height/2;
 const distance=Math.max(Math.abs(top-mid),Math.abs(top+bandHeight-mid));
 return distance>=radius?0:Math.floor(2*Math.sqrt(radius*radius-distance*distance));
}

/** Truncate `lines` to `max`, ending the last kept line with an ellipsis that still fits `width`. */
export function clampLines(lines:readonly string[],max:number,width:number,measure:(text:string)=>number):string[]{
 if(lines.length<=max)return [...lines];
 const kept=lines.slice(0,max);
 const last=[...kept[max-1]!];
 while(last.length&&measure(last.join('')+'…')>width)last.pop();
 kept[max-1]=last.join('').trimEnd()+'…';
 return kept;
}

export interface ContentDownloadBlock{key:'title'|'ring'|'stage'|'hint'|'button';height:number;gap:number}
/** Stack blocks top-down and center the whole stack vertically. */
export function stackBlocks(height:number,blocks:readonly ContentDownloadBlock[]):Record<ContentDownloadBlock['key'],number>{
 const total=blocks.reduce((sum,block,index)=>sum+block.height+(index?block.gap:0),0);
 const tops={} as Record<ContentDownloadBlock['key'],number>;
 let top=Math.round((height-total)/2);
 blocks.forEach((block,index)=>{if(index)top+=block.gap;tops[block.key]=top;top+=block.height;});
 return tops;
}

/** Comet tail: 1 at the head, fading over `tail` dots, never below `floor`. */
export function cometOpacity(index:number,count:number,head:number,tail:number,floor=.16):number{
 const behind=((head-index)%count+count)%count;
 return behind>=tail?floor:floor+(1-floor)*Math.pow(1-behind/tail,1.6);
}

export interface ContentLoadOptions<T>{
 load:()=>Promise<T|null>;
 state:(value:T)=>ContentBodyState;
 alive:()=>boolean;
 sleep:(milliseconds:number)=>Promise<void>;
 /** Called once a read shows the body is still on its way. */
 onRestoring?:()=>void;
 retryDelays?:readonly number[];
}
export type ContentLoadResult<T>={kind:'ready';value:T}|{kind:'failed';message:string}|{kind:'cancelled'};

/** Read until the body is local, polling restoring bodies on a bounded schedule. */
export async function loadContentUntilReady<T>(options:ContentLoadOptions<T>):Promise<ContentLoadResult<T>>{
 const delays=options.retryDelays??CONTENT_RESTORE_POLL_MS;
 for(let attempt=0;;attempt++){
  if(!options.alive())return {kind:'cancelled'};
  let value:T|null;
  try{value=await options.load();}
  catch{return options.alive()?{kind:'failed',message:CONTENT_DOWNLOAD_INTERRUPTED}:{kind:'cancelled'};}
  if(!options.alive())return {kind:'cancelled'};
  if(!value)return {kind:'failed',message:CONTENT_DOWNLOAD_MISSING};
  const state=options.state(value);
  if(state==='ready')return {kind:'ready',value};
  if(state==='failed')return {kind:'failed',message:CONTENT_DOWNLOAD_FAILED};
  options.onRestoring?.();
  const wait=delays[attempt];
  if(wait===undefined)return {kind:'failed',message:CONTENT_DOWNLOAD_NOT_READY};
  await options.sleep(wait);
 }
}

/** Host-timer sleep that `wake()` (progress says the body landed) or `cancel()` can end early. */
export function createWakeableSleep(timer:HostTimer){
 let current:{cancel():void;resolve():void}|undefined;
 const finish=()=>{const value=current;current=undefined;value?.cancel();value?.resolve();};
 return {
  sleep(milliseconds:number){
   finish();
   return new Promise<void>(resolve=>{
    const operation=timer(milliseconds);
    const entry={cancel:()=>operation.cancel(),resolve};
    current=entry;
    void operation.result.then(()=>{if(current===entry){current=undefined;resolve();}},()=>{if(current===entry){current=undefined;resolve();}});
   });
  },
  wake:finish,
 };
}

export interface ContentDownloadSession{
 readonly title:string;
 readonly progress:Accessor<ContentDownloadProgress>;
 readonly running:Accessor<boolean>;
 start():void;
 retry():void;
 cancel():void;
}
export interface ContentDownloadSessionOptions<T>{
 title:string;
 /** An in-flight read started before the page appeared; consumed by the first attempt. */
 first?:Promise<T|null>;
 load:()=>Promise<T|null>;
 state:(value:T)=>ContentBodyState;
 alive:()=>boolean;
 timer:HostTimer;
 subscribe?:(listener:(progress:ContentDownloadProgress)=>void)=>()=>void;
 /** Opens the reader. A rejection keeps the page in its error state. */
 onReady:(value:T)=>Promise<void>|void;
 retryDelays?:readonly number[];
 /** Without reported progress, `connecting` advances to `body` after this delay. */
 connectingMs?:number;
}

/** Owns one download page: progress, polling, retry and cancellation. */
export function createContentDownloadSession<T>(options:ContentDownloadSessionOptions<T>):ContentDownloadSession{
 const [progress,setProgress]=createSignal<ContentDownloadProgress>({stage:'connecting'});
 const [running,setRunning]=createSignal(false);
 const sleeper=createWakeableSleep(options.timer);
 let cancelled=false,run=0,reported=false,first=options.first,unsubscribe:(()=>void)|undefined,connecting:{cancel():void}|undefined;
 const alive=()=>!cancelled&&options.alive();
 const report=(next:ContentDownloadProgress)=>{
  if(!alive()||!running()||next.stage==='error')return;
  reported=true;setProgress(next);
  if(next.stage==='preparing'||(contentDownloadPercent(next)??0)>=100)sleeper.wake();
 };
 const stop=()=>{const release=unsubscribe;unsubscribe=undefined;connecting?.cancel();connecting=undefined;try{release?.();}catch{/* external hook */}};
 const execute=async()=>{
  const token=++run;const current=()=>token===run&&alive();
  setRunning(true);reported=false;setProgress({stage:'connecting'});
  if(!unsubscribe&&options.subscribe){
   // The hook is optional and external; a broken one must never stall the download.
   try{const result:unknown=options.subscribe(report);unsubscribe=typeof result==='function'?result as ()=>void:undefined;}catch{unsubscribe=undefined;}
  }
  connecting?.cancel();
  const advance=options.timer(options.connectingMs??700);connecting=advance;
  void advance.result.then(()=>{if(current()&&!reported&&progress().stage==='connecting')setProgress({stage:'body'});},()=>{});
  const result=await loadContentUntilReady({
   load:()=>{const pending=first;first=undefined;return pending??options.load();},
   state:options.state,alive:current,sleep:sleeper.sleep,retryDelays:options.retryDelays,
   onRestoring:()=>{if(!reported)setProgress({stage:'body'});},
  });
  if(!current()){if(token===run){setRunning(false);stop();}return;}
  connecting?.cancel();connecting=undefined;
  if(result.kind==='ready'){
   setProgress({stage:'preparing',percent:100});
   try{await options.onReady(result.value);}
   catch{if(current())setProgress({stage:'error',message:CONTENT_DOWNLOAD_FAILED});}
  }else if(result.kind==='failed')setProgress({stage:'error',message:result.message});
  if(token===run){setRunning(false);stop();}
 };
 return {
  title:options.title,progress,running,
  start(){if(!running()&&!cancelled)void execute();},
  retry(){if(!running()&&alive())void execute();},
  cancel(){cancelled=true;run++;stop();sleeper.wake();setRunning(false);},
 };
}

/** Duck-type the Sync v3 `subscribeArticleDownloadProgress(id, listener)` hook; absent hooks mean no reported progress. */
export function contentDownloadProgressSource(services:object):ContentDownloadProgressSource|undefined{
 const source=(services as {subscribeArticleDownloadProgress?:unknown}).subscribeArticleDownloadProgress;
 return typeof source==='function'?source.bind(services) as ContentDownloadProgressSource:undefined;
}

/** Settle `work` if it finishes before `timer`; otherwise report that the page should open now. */
export async function settleWithin<T>(work:Promise<T>,timer:{result:Promise<void>;cancel():void}):Promise<{done:true;value:T}|{done:true;error:unknown}|{done:false}>{
 const settled=work.then(value=>({done:true as const,value}),error=>({done:true as const,error}));
 const expired=timer.result.then(()=>({done:false as const}),()=>({done:false as const}));
 const result=await Promise.race([settled,expired]);
 if(result.done)timer.cancel();
 return result;
}
