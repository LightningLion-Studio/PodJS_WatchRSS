import {yieldIdleFrame} from '@podjs/framework/text-layout';
import type {SqlDatabase} from '../core/types';
import {isImportedContentUrl} from '../core/imported-content';
import type {Channel,Article} from '../ui/service';
import {importedTextFileName} from './imported-text';
import {parseContentAsync,type ContentBlock,type ContentSignal} from './content';

// Some PodJS hosts have no DOM AbortController. There is only one scheduled
// parser task at a time per signal, and no browser object crosses the bridge.
class ParseSignal implements ContentSignal {
 aborted=false;
 private listener?:()=>void;
 addEventListener(_type:'abort',listener:()=>void){this.listener=listener;}
 removeEventListener(_type:'abort',listener:()=>void){if(this.listener===listener)this.listener=undefined;}
 cancel(){this.aborted=true;this.listener?.();this.listener=undefined;}
}
type Entry={raw:string;signal:ParseSignal;blocks:Promise<ContentBlock[]|undefined>};
type Session={channel:Channel;entries:Map<string,Entry>;idle?:ReturnType<typeof yieldIdleFrame>};

/** One visible feed owns at most two small local parses. No network, markers,
 * migrations, media or reading state. Foreground still reads the live article
 * and takes ownership only when the exact parser input matches. */
export class ArticlePreparation {
 private session?:Session;
 constructor(private db:Pick<SqlDatabase,'query'>,private allowed:(source:string)=>boolean,
  private idle=yieldIdleFrame,private parse=parseContentAsync){}

 prepare(channel:Channel,visible:readonly Article[]):()=>void {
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
  void this.run(session,ids).catch(cancel);
  return cancel;
 }
 private async run(session:Session,ids:number[]){
  const {channel}=session;
  const valid=()=>this.session===session&&this.allowed(channel.url);
  const idle=async()=>{
   session.idle=this.idle();await session.idle.result;session.idle=undefined;
  };
  await idle();if(!valid())return;
  const rows=await this.db.query(`SELECT a.id,a.content FROM articles a JOIN channels c ON c.id=a.channel_id
   WHERE c.id=? AND c.url=? AND a.id IN (${ids.map(()=>'?').join(',')})
    AND length(CAST(a.content AS BLOB)) BETWEEN 1 AND 32768
    AND NOT EXISTS(SELECT 1 FROM article_register_state r WHERE r.item_id=a.id AND r.body_pending=1)`,
   [Number(channel.id),channel.url,...ids],'reader.prepareLocal');
  for(const id of ids){
   if(this.session!==session)return;
   const raw=rows.find(row=>Number(row.id)===id)?.content;
   if(typeof raw!=='string'||!raw.trim()||importedTextFileName(raw))continue;
   await idle();if(!valid())return;
   const signal=new ParseSignal();
   const blocks=this.parse(raw,signal).catch(()=>undefined);
   const key=String(id);
   session.entries.set(key,{raw,signal,blocks});
   const result=await blocks;
   if(!result||result.length>256)session.entries.delete(key);
  }
 }
 take(channelId:string|undefined,id:string,raw:string){
  const session=this.session,entry=session?.entries.get(id);
  if(!session||!entry||session.channel.id!==channelId||entry.raw!==raw||!this.allowed(session.channel.url))return;
  // A promoted parse must outlive its former list even if the slow-open
  // download screen takes ownership while the parser is still yielding.
  session.entries.delete(id);
  return entry.blocks;
 }
 clear(){
  const session=this.session;
  if(!session)return;
  this.session=undefined;
  session.idle?.cancel();
  for(const entry of session.entries.values())entry.signal.cancel();
  session.entries.clear();
 }
}
