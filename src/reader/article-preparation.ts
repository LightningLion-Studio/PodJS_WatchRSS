import {yieldIdleFrame,yieldWorkTurn} from '@podjs/framework/text-layout';
import type {SqlDatabase} from '../core/types';
import {isImportedContentUrl} from '../core/imported-content';
import type {Channel,Article} from '../ui/service';
import {importedTextFileName} from './imported-text';
import {parseContentAsync,type ContentBlock,type ContentSignal} from './content';

// Some PodJS hosts have no DOM AbortController. There is only one scheduled
// parser task at a time per signal, and no browser object crosses the bridge.
class ParseSignal implements ContentSignal {
 constructor(private idle:typeof yieldIdleFrame){}
 aborted=false;
 private claimed=false;
 private wake?:()=>void;
 private listener?:()=>void;
 // Once the reader takes ownership, it need not wait for the next idle
 // frame. Only the pending slice is woken, later slices use normal turns.
 yieldTurn=()=>{
  if(this.claimed)return yieldWorkTurn();
  const wait=this.idle();
  const result=new Promise<void>((resolve,reject)=>{
   this.wake=()=>{resolve();wait.cancel();};
   void wait.result.then(resolve,reject);
  });
  return {result:result.finally(()=>{this.wake=undefined;}),cancel:()=>wait.cancel()};
 };
 promote(){this.claimed=true;this.wake?.();}
 addEventListener(_type:'abort',listener:()=>void){this.listener=listener;}
 removeEventListener(_type:'abort',listener:()=>void){if(this.listener===listener)this.listener=undefined;}
 cancel(){this.aborted=true;this.listener?.();this.listener=undefined;}
}
type FinishLayout=(promote:boolean)=>void;
export type PrepareLayout=(blocks:readonly ContentBlock[])=>FinishLayout|undefined;
type Entry={layout?:FinishLayout;raw:string}&(
 {signal:ParseSignal;blocks:Promise<ContentBlock[]|undefined>}|{retained:readonly ContentBlock[]}
);
type Session={channel:Channel;entries:Map<string,Entry>;idle?:ReturnType<typeof yieldIdleFrame>};

/** One visible feed owns at most two small local parses. No network, markers,
 * migrations, media or reading state. Foreground still reads the live article
 * and takes ownership only when the exact parser input matches. */
export class ArticlePreparation {
 private session?:Session;
 constructor(private db:Pick<SqlDatabase,'query'>,private allowed:(source:string)=>boolean,
  private idle=yieldIdleFrame,private parse=parseContentAsync){}

 prepare(channel:Channel,visible:readonly Article[],prepareLayout?:PrepareLayout,previous?:Article|null):()=>void {
  this.clear();
  if(!/^https?:\/\//i.test(channel.url)||isImportedContentUrl(channel.url)||!this.allowed(channel.url))return ()=>{};
  const ids:number[]=[];
  for(const item of visible){
   const id=Number(item.id);
   if(item.channelId===channel.id&&Number.isSafeInteger(id)&&id>0&&!ids.includes(id)&&!isImportedContentUrl(item.link))ids.push(id);
   if(ids.length===2)break;
  }
  if(!ids.length)return ()=>{};
  const session:Session={channel,entries:new Map()};
  this.session=session;
  const cancel=()=>{if(this.session===session)this.clear();};
  void this.run(session,ids,prepareLayout,previous).catch(cancel);
  return cancel;
 }
 private async run(session:Session,ids:number[],prepareLayout?:PrepareLayout,previous?:Article|null){
  const {channel}=session;
  const valid=()=>this.session===session&&this.allowed(channel.url);
  const idle=async()=>{
   session.idle=this.idle();await session.idle.result;session.idle=undefined;
  };
  await idle();if(!valid())return;
  const rows=await this.db.query(`SELECT a.id,a.content,COALESCE(r.progress,a.reading_progress,0) AS progress
   FROM articles a JOIN channels c ON c.id=a.channel_id
   LEFT JOIN article_reading_state r ON r.article_id=a.id
   WHERE c.id=? AND c.url=? AND a.id IN (${ids.map(()=>'?').join(',')})
    AND length(CAST(a.content AS BLOB)) BETWEEN 1 AND 32768
    AND NOT EXISTS(SELECT 1 FROM article_register_state b WHERE b.item_id=a.id AND b.body_pending=1)`,
   [Number(channel.id),channel.url,...ids],'reader.prepareLocal');
  for(const id of ids){
   if(this.session!==session)return;
   const row=rows.find(row=>Number(row.id)===id),raw=row?.content;
   const shape=id===ids[0]&&Number(row?.progress??0)===0?prepareLayout:undefined;
   if(typeof raw!=='string'||!raw.trim()||importedTextFileName(raw))continue;
   await idle();if(!valid())return;
   const key=String(id);
   // The reader may still own the exact input and the media it appended.
   // Use that array for shaping only. Foreground rechecks all media fields.
   if(previous?.id===key&&previous.channelId===channel.id&&previous.rawContent===raw&&
      previous.contentBlocks&&!previous.readerBodyState&&!previous.importedText){
    if(shape){
     try{
      const layout=shape(previous.contentBlocks);
      if(layout)session.entries.set(key,{raw,retained:previous.contentBlocks,layout});
     }catch{/* Foreground will shape normally. */}
    }
    continue;
   }
   const signal=new ParseSignal(this.idle);
   const blocks=this.parse(raw,signal).catch(()=>undefined);
   session.entries.set(key,{raw,signal,blocks});
   const result=await blocks;
   if(!result||result.length>256){session.entries.delete(key);continue;}
   if(shape&&session.entries.has(key)){
    await idle();if(!valid())return;
    const entry=session.entries.get(key);
    if(entry)try{entry.layout=shape(result);}catch{/* Keep the parsed content. */}
   }
  }
 }
 take(channelId:string|undefined,id:string,raw:string,reused?:readonly ContentBlock[]){
  const session=this.session,entry=session?.entries.get(id);
  if(!session||!entry||session.channel.id!==channelId||entry.raw!==raw||!this.allowed(session.channel.url))return;
  // A promoted parse must outlive its former list even if the slow-open
  // download screen takes ownership while the parser is still yielding.
  session.entries.delete(id);
  if('retained' in entry){
   entry.layout?.(entry.retained===reused);
   return;
  }
  if(reused){entry.signal.cancel();entry.layout?.(false);return;}
  entry.signal.promote();
  entry.layout?.(true);
  return entry.blocks;
 }
 clear(){
  const session=this.session;
  if(!session)return;
  this.session=undefined;
  session.idle?.cancel();
  for(const entry of session.entries.values()){if('signal' in entry)entry.signal.cancel();entry.layout?.(false);}
  session.entries.clear();
 }
}
