import {createSignal,type Accessor} from "solid-js";
import {getReaderBodyError} from "../reader/body-state.ts";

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
/** Locally cached bodies get a wider grace window so disk reads + layout do not flash the download page. */
export const CONTENT_LOCAL_FAST_OPEN_MS=5000;
/** Restoring bodies are re-read on this schedule (≈1 min) before the page offers a retry. */
export const CONTENT_RESTORE_POLL_MS=[1500,3000,5000,8000,8000,8000,10000,10000] as const;
export const CONTENT_SLOW_HINT_MS=8000;

export const CONTENT_DOWNLOAD_MISSING='文章不存在，请返回后重试';
export const CONTENT_DOWNLOAD_FAILED='正文下载失败，请稍后重试';
export const CONTENT_DOWNLOAD_NOT_READY='云端正文尚未就绪，请稍后重试';
export const CONTENT_DOWNLOAD_INTERRUPTED='下载中断，请检查网络后重试';
export const CONTENT_DOWNLOAD_DB_BUSY='本地数据库繁忙，请稍后重试';
export const CONTENT_DOWNLOAD_INTEGRITY='正文校验失败，请重试';
export const CONTENT_DOWNLOAD_STORAGE='本地存储异常，请稍后重试';

export type ContentDownloadErrorCategory='db_busy'|'integrity'|'storage'|'network'|'unknown';

interface ErrorMetadata{name:string;code?:string;status?:number;text:string}

function readErrorMetadata(error:unknown):ErrorMetadata{
 const parts:string[]=[];
 let name='Error',code:string|undefined,status:number|undefined;
 const seen=new Set<unknown>();
 let current:unknown=error;
 for(let depth=0;depth<3&&current!==undefined&&current!==null&&!seen.has(current);depth++){
  seen.add(current);
  if(typeof current==='object'){
   const record=current as {name?:unknown;code?:unknown;status?:unknown;message?:unknown;cause?:unknown};
   if(depth===0&&typeof record.name==='string'&&record.name.trim())name=record.name.trim();
   if(code===undefined&&(typeof record.code==='string'||typeof record.code==='number')){
    const raw=String(record.code).trim();
    if(raw)code=raw;
   }
   if(status===undefined&&typeof record.status==='number'&&Number.isFinite(record.status))status=record.status;
   if(typeof record.message==='string'&&record.message.trim())parts.push(record.message.trim());
   current=record.cause;
  }else{
   const raw=String(current).trim();
   if(raw)parts.push(raw);
   break;
  }
 }
 return {name,code,status,text:[name,code,parts.join(' | ')].filter(Boolean).join(' ')};
}

function sanitizeDiagnosticText(value:string):string{
 return value
  .replace(/https?:\/\/[^\s]+/gi,'<url>')
  .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,'<redacted>')
  .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,'<jwt>')
  .replace(/\b[0-9a-f]{32,}\b/gi,'<hex>')
  .replace(/\s+/g,' ')
  .trim()
  .slice(0,120);
}

/** Classify a content download exception into a concise user-facing Chinese reason. */
export function classifyContentDownloadError(error:unknown):{category:ContentDownloadErrorCategory;message:string}{
 const meta=readErrorMetadata(error);
 const text=meta.text;
 if(/\b(?:SQLITE_BUSY|SQLITE_LOCKED|SQLITE_INTERRUPT|SQLITE_PROTOCOL)\b|database(?:\s+table|\s+schema)?\s+is\s+locked|sqlite.*(?:busy|locked|interrupt)|(?:sql\.|sqlite_).*(?:busy|locked|interrupt)/i.test(text)){
  return {category:'db_busy',message:CONTENT_DOWNLOAD_DB_BUSY};
 }
 if(/\b(?:hash_mismatch|signature_invalid|aead_invalid|fingerprint_mismatch|invalid_schema|invalid_encoding|closure_incomplete|object_missing|blob_missing|missing_blob|cloud_snapshot_object_integrity|cloud_snapshot_object_missing|key_unavailable|book_body_unavailable|invalid_manifest|checksum_mismatch|digest_mismatch)\b|blob\s+not\s+found|corrupt(?:ed)?\s+blob|integrity\s+(?:check|error|failed)|decrypt(?:ion)?\s+failed/i.test(text)){
  return {category:'integrity',message:CONTENT_DOWNLOAD_INTEGRITY};
 }
 if(/\b(?:SQLITE_FULL|SQLITE_IOERR|SQLITE_CORRUPT|SQLITE_CANTOPEN|ENOSPC|EDQUOT|EIO|STORAGE_PRESSURE|LOCAL_IO|io_error)\b|database\s+or\s+disk\s+is\s+full|no\s+space\s+left|disk\s+full/i.test(text)){
  return {category:'storage',message:CONTENT_DOWNLOAD_STORAGE};
 }
 if((typeof meta.status==='number'&&meta.status>=400)||/\b(?:offline|network|network_error|network_timeout|transport_error|timeout|timed\s*out|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|fetch\s+failed|socket|dns|tls|ssl|http\s*(?:error|status|\d{3})|SyncV3Error|SyncV2Error|CloudRequestError)\b/i.test(text)){
  return {category:'network',message:CONTENT_DOWNLOAD_INTERRUPTED};
 }
 return {category:'unknown',message:CONTENT_DOWNLOAD_FAILED};
}

/** Emit a concise, secret-free diagnostic line so logcat records the root cause. */
export function logContentDownloadError(stage:string,error:unknown,category?:ContentDownloadErrorCategory):void{
 const meta=readErrorMetadata(error);
 const resolved=category??classifyContentDownloadError(error).category;
 const rawMessage=error instanceof Error?error.message:typeof error==='string'?error:meta.text;
 const reason=sanitizeDiagnosticText(rawMessage||meta.name);
 const fields=[
  `stage=${stage}`,
  `category=${resolved}`,
  `name=${sanitizeDiagnosticText(meta.name)||'Error'}`,
  ...(meta.code?[`code=${sanitizeDiagnosticText(meta.code)}`]:[]),
  ...(meta.status!==undefined?[`status=${meta.status}`]:[]),
  ...(reason?[`reason=${reason}`]:[]),
 ];
 console.warn(`[ContentDownload] ${fields.join(' ')}`);
}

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

export const CONTENT_TITLE_LINE=18,CONTENT_STAGE_LINE=18,CONTENT_FAILED_LINE=20,CONTENT_HINT_LINE=15;
export interface ContentDownloadMetrics{
 /** Progress ring diameter and stroke. */
 ring:number;stroke:number;
 /** Failure badge diameter. */
 badge:number;
 /** Action pill height. */
 button:number;
 /** Title lines shown while downloading. */
 titleLines:number;
 /** Distance kept from the display edge. */
 margin:number;
 /** Widest text column, so phones do not stretch one line across the screen. */
 textCap:number;
}
/** Sizes for 195/233/265 round watches, square watches and phones, in logical units. */
export function contentDownloadMetrics(width:number,height:number,round:boolean):ContentDownloadMetrics{
 const side=Math.min(width,height),compact=side<210,margin=round?6:14;
 return {
  ring:Math.max(56,Math.min(80,Math.round(side*.3))),stroke:4,badge:compact?36:44,button:compact?34:36,
  titleLines:compact?1:2,margin,textCap:round?side:Math.max(0,Math.min(280,width-2*margin)),
 };
}

/** Ring on top (narrowest band), text in the wide middle, actions below. */
export function contentDownloadBlocks(metrics:ContentDownloadMetrics,failed:boolean,titleLines:number,hintLines:number,actions:number):ContentDownloadBlock[]{
 if(failed)return [
  {key:'ring',height:metrics.badge,gap:0},
  {key:'stage',height:CONTENT_FAILED_LINE,gap:8},
  {key:'hint',height:hintLines*CONTENT_HINT_LINE,gap:4},
  ...(actions>0?[{key:'button' as const,height:metrics.button,gap:12}]:[]),
 ];
 return [
  {key:'ring',height:metrics.ring,gap:0},
  ...(titleLines>0?[{key:'title' as const,height:titleLines*CONTENT_TITLE_LINE,gap:10}]:[]),
  {key:'stage',height:CONTENT_STAGE_LINE,gap:4},
  {key:'hint',height:hintLines*CONTENT_HINT_LINE,gap:1},
 ];
}

/** Whole-degree sweep, so equal frames write nothing. A zero sweep would draw a plain box. */
export const contentDownloadSweep=(percent:number)=>Math.max(.1,Math.round(Math.max(0,Math.min(100,percent))*3.6));

export const CONTENT_ACTION_GAP=8;
/** Equal pills centered in `band`: one wide pill, or two that share the band. */
export function contentDownloadActions(band:number,count:number):{width:number;total:number}{
 if(count<=0)return {width:0,total:0};
 const width=Math.max(0,Math.min(count>1?96:132,Math.floor((band-(count-1)*CONTENT_ACTION_GAP)/count)));
 return {width,total:width*count+(count-1)*CONTENT_ACTION_GAP};
}

export interface ContentLoadOptions<T>{
 load:()=>Promise<T|null>;
 state:(value:T)=>ContentBodyState;
 alive:()=>boolean;
 sleep:(milliseconds:number)=>Promise<void>;
 /** Optional extractor for an underlying error carried by a `failed` body value. */
 error?:(value:T)=>unknown;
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
  catch(error){
   if(!options.alive())return {kind:'cancelled'};
   const classified=classifyContentDownloadError(error);
   logContentDownloadError('load',error,classified.category);
   return {kind:'failed',message:classified.message};
  }
  if(!options.alive())return {kind:'cancelled'};
  if(!value)return {kind:'failed',message:CONTENT_DOWNLOAD_MISSING};
  const state=options.state(value);
  if(state==='ready')return {kind:'ready',value};
  if(state==='failed'){
   const cause=options.error?options.error(value):getReaderBodyError(value);
   if(cause!==undefined){
    const classified=classifyContentDownloadError(cause);
    logContentDownloadError('body-state',cause,classified.category);
    return {kind:'failed',message:classified.message};
   }
   return {kind:'failed',message:CONTENT_DOWNLOAD_FAILED};
  }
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
   catch(error){
    const classified=classifyContentDownloadError(error);
    logContentDownloadError('onReady',error,classified.category);
    if(current())setProgress({stage:'error',message:classified.message});
   }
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
