import type {SystemTextCache,SystemTextLineOptions} from '@podjs/framework/text';
import {processMemoryBudgetBytes} from '@podjs/framework/memory';
import type {ContentBlock} from './content';
import {contentLayoutSteps,type NativeBlockLayouts} from './content-layout';
import {readerFontResolver} from './font-assets';
import type {ReaderPreset} from './preset';
import {readerTextLineOptions} from './system-text';

interface Host {
 create():SystemTextCache;
 prefetch(lines:readonly SystemTextLineOptions[],cache:SystemTextCache):()=>void;
 timeout(ms:number):{result:Promise<unknown>;cancel():void};
}

// The virtual list always covers the viewport, independently of this
// minimum. Stage only spare text rows, never the document or its extent.
export const FIRST_TEXT_OVERSCAN=4;
export function fillFirstWindow(entries:readonly {top:number}[],headerRows:number,bodyHeight:number,minimum:number,host:{
 publish(rows:number|undefined):void;
 request(fn:()=>void):void;
 cancel(fn:()=>void):void;
}){
 let count=headerRows;
 for(const entry of entries){
  if(entry.top>bodyHeight+FIRST_TEXT_OVERSCAN)break;
  count++;
 }
 if(!Number.isSafeInteger(minimum)||count>=minimum||minimum>32)return;
 let pending=true;
 const fill=()=>{
  if(!pending)return;
  if(++count>=minimum){pending=false;host.publish(undefined);return;}
  host.publish(count);
  if(pending)host.request(fill);
 };
 host.publish(count);
 host.request(fill);
 return ()=>{if(pending){pending=false;host.cancel(fill);}};
}
type Source=readonly ContentBlock[];
type Handoff={cache:SystemTextCache;cancel():void;discard():void};
const pending=new WeakMap<Source,Handoff>();

// Only the consecutive, fully shaped prefix is safe to consume without
// yielding to the host. An unshaped paragraph can require a full wrap.
export function hasShapedPrefix(source:Source,layouts:NativeBlockLayouts,rows:number){
 for(const block of source){
  const lines=block.type==='text'?layouts.get(block):undefined;
  if(!lines?.length)return false;
  rows-=lines.length;
  if(rows<=0)return true;
 }
 return false;
}

/** The reader's normal cache takes ownership, including any background job.
 * Every bind still checks the framework's full line and font key. */
export function takeFirstText(source:Source):SystemTextCache|undefined {
 const entry=pending.get(source);
 if(!entry)return;
 pending.delete(source);
 entry.cancel();
 return entry.cache;
}

export function prepareFirstText(source:Source,layouts:NativeBlockLayouts,width:number,pixelScale:number,
 preset:ReaderPreset,host:Host){
 const prefix:ContentBlock[]=[];
 for(const block of source){
  if(block.type!=='text'||!layouts.has(block))break;
  prefix.push(block);
 }
 if(!prefix.length)return;
 const resolve=readerFontResolver({}),size=preset.body.fontSizeSp,options:SystemTextLineOptions[]=[];
 // Native metrics only. Never wrap a missing paragraph or fetch a font on
 // behalf of an unseen row. The raster service rounds each side up to 2^n.
 // A round 466px display can expose a partial fifth line. Reserve no more
 // than 1/256 of the process limit and keep the portable 512 KiB default.
 const limit=processMemoryBudgetBytes();
 let budget=limit?Math.min(768*1024,limit/256):512*1024;
 const extent=(n:number)=>2**Math.ceil(Math.log2(n));
 const rows=contentLayoutSteps(prefix,width,size,()=>{throw Error('unexpected text measurement');},{},undefined,undefined,preset,layouts);
 for(const row of rows){
  const block=prefix[row.blockIndex]!;
  if(row.kind!=='text'||block.type!=='text'||row.nativeBaseline===undefined||!row.nativeParagraph)break;
  const line=readerTextLineOptions(row,block.style,size,width,pixelScale,preset,undefined,resolve,undefined,0,0);
  budget-=extent(line.widthPx)*extent(line.heightPx)*4;
  if(!(budget>=0))break;
  options.push(line);
  if(options.length===6)break;
 }
 if(!options.length)return;
 const cache=host.create();
 let release:()=>void;
 try{release=host.prefetch(options,cache);}catch{cache.close();return;}
 const discard=()=>{release();cache.close();};
 return (promote:boolean)=>{
  if(!promote){discard();return;}
  // Navigation may be cancelled after the SQL reply but before mounting.
  const old=pending.get(source);
  if(old){pending.delete(source);old.cancel();old.discard();}
  let timer:ReturnType<Host['timeout']>;
  try{timer=host.timeout(800);}catch{discard();return;}
  const entry={cache,cancel:()=>timer.cancel(),discard};
  pending.set(source,entry);
  const expire=()=>{
   if(pending.get(source)!==entry)return;
   pending.delete(source);
   discard();
  };
  void timer.result.then(expire,expire);
 };
}
