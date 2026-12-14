import {PlaybackCache,playbackPayloadBytes} from './cache-budget.ts';
import {applyPreferredDouyinPlayback,douyinCodecRuntimePolicy,prefersLowMemoryDouyinRendition} from './playback-selector.ts';
import {admitDouyinItem,withoutDouyinSource} from './playback-ingress.ts';
import {projectJsonAsync} from "@podjs/framework/json";
import {memoryPressureLevel} from '@podjs/framework/memory';
import {yieldWorkTurn} from "@podjs/framework/text-layout";
import {traceServiceWork} from "@podjs/framework/service-trace";
import {appLogger} from '../logs/app-logger.ts';
import {logPlatformId} from '../logs/fields.ts';
import {applyDouyinState,readDouyinState,type DouyinStateChange,type DouyinStateStorage} from "./state-storage.ts";
import type { DouyinFeedSnapshot, DouyinItem } from "./types.ts";

export interface RecentFeed extends DouyinFeedSnapshot { anchorAwemeId: string | null; savedAtMillis: number; resolved: Record<string, number> }
export const emptyRecentFeed = (): RecentFeed => ({ items: [], cursor: null, hasMore: false, anchorAwemeId: null, savedAtMillis: 0, resolved: {} });
export const QUEUE_KEY = "douyin.playback-queue.v1";
export const FEED_KEY = "douyin.feed.v1", RECENT_KEY = "douyin.recent-window.v1";
function normalizeItem(item:DouyinItem,seen:Set<string>){
  const id=typeof item?.awemeId==='string'?item.awemeId.trim():'';
  if(!id||typeof item.playUrl!=='string'||seen.has(id))return;
  const url=item.playUrl.trim();
  if(!url)return;
  seen.add(id);
  return id===item.awemeId&&url===item.playUrl?item:{...item,awemeId:id,playUrl:url};
}
export function normalizeItems(items: DouyinItem[]): DouyinItem[] {
  const seen=new Set<string>(),result:DouyinItem[]=[];
  for(const input of items){
    const item=normalizeItem(preferredItem(input),seen);
    if(item)result.push(item);
  }
  return result;
}
/** Persistence must yield even when every item is already durable. */
export async function normalizeItemsInTurns(input:DouyinItem[],limit=input.length):Promise<DouyinItem[]>{
  const items:DouyinItem[]=[],seen=new Set<string>();
  for(let start=0;start<input.length&&items.length<limit;start+=4){
    await yieldWorkTurn().result;
    const batch=traceServiceWork('douyin.store.normalize',()=>normalizeItems(input.slice(start,start+4)));
    for(const item of batch)if(!seen.has(item.awemeId)&&items.length<limit){seen.add(item.awemeId);items.push(item);}
  }
  return items;
}
export const snapshotRecordKey=(key:string)=>key.replace(/\.v1$/,'.v2');
export const playbackItemKey=(id:string)=>`douyin.playback-item.v2.${id}`;
export const PLAYBACK_ITEMS_KEY='douyin.playback-items.v2';
const SNAPSHOTS=[FEED_KEY,RECENT_KEY,QUEUE_KEY];
const OBSOLETE_RESOLUTION_KEY='douyin.resolution-rejections.v1';

function snapshotWithItems(snapshot:Omit<RecentFeed,'items'>,items:DouyinItem[],discarded:Iterable<string>):RecentFeed {
  const anchorAwemeId=items.some(item=>item.awemeId===snapshot.anchorAwemeId)?snapshot.anchorAwemeId:null;
  const original=snapshot.resolved??{};
  let resolved=original;
  for(const id of discarded)if(Object.hasOwn(resolved,id)){
    if(resolved===original)resolved={...resolved};
    delete resolved[id];
  }
  return {...snapshot,items,anchorAwemeId,resolved};
}

function filterSnapshot(snapshot:RecentFeed,limit:number){
  const discarded=new Set<string>();
  let changed=false;
  const candidates=snapshot.items.flatMap(item=>{
    const admitted=admitDouyinItem(item);
    if(admitted!==item)changed=true;
    if(admitted)return [admitted];
    if(typeof item?.awemeId==='string')discarded.add(item.awemeId);
    return [];
  });
  const items=normalizeItems(candidates).slice(0,limit);
  return {snapshot:snapshotWithItems(snapshot,items,discarded),changed};
}
type SnapshotRecord=Omit<RecentFeed,'items'>&{ids:string[]};
// Capture all DTO scalars and variant scalars without traversing large strings.
// This also detects callers editing a DTO in place between saves.
// Container tags cannot collide with primitive fields from an extension.
// Strict equality already distinguishes scalar types, including null.
const ARRAY_FIELD=Symbol(),OBJECT_FIELD=Symbol();
function itemFields(item:DouyinItem):unknown[]{
  const fields:unknown[]=[];
  const visit=(value:unknown)=>{
    if(value===null||typeof value!=='object'){fields.push(value);return;}
    if(Array.isArray(value)){
      fields.push(ARRAY_FIELD,value.length);
      for(let i=0;i<value.length;i++)visit(value[i]);
    }else{
      const keys=Object.keys(value);
      fields.push(OBJECT_FIELD,keys.length);
      for(let i=0;i<keys.length;i++){
        const key=keys[i]!;
        fields.push(key);visit((value as Record<string,unknown>)[key]);
      }
    }
  };
  visit(item);return fields;
}
function sameFields(a:unknown[],b:unknown[]):boolean{
  if(a.length!==b.length)return false;
  for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false;
  return true;
}
// Compare the live DTO to a committed record without allocating another
// flattened copy. Keep array order, own keys and types, including nested URLs.
function matchesItemFields(item:DouyinItem,fields:unknown[]){
  let at=0;
  const visit=(value:unknown):boolean=>{
    if(value===null||typeof value!=='object')return fields[at++]===value;
    if(Array.isArray(value)){
      if(fields[at++]!==ARRAY_FIELD||fields[at++]!==value.length)return false;
      for(let i=0;i<value.length;i++)if(!visit(value[i]))return false;
    }else{
      if(fields[at++]!==OBJECT_FIELD)return false;
      const keys=Object.keys(value);
      if(fields[at++]!==keys.length)return false;
      for(let i=0;i<keys.length;i++){
        const key=keys[i]!;
        if(fields[at++]!==key||!visit((value as Record<string,unknown>)[key]))return false;
      }
    }
    return true;
  };
  return visit(item)&&at===fields.length;
}
const selectionPolicy=()=>douyinCodecRuntimePolicy.selectionVersion*2+Number(prefersLowMemoryDouyinRendition());
const preferredItems=new PlaybackCache<DouyinItem,{fields:unknown[];item:DouyinItem;policy:number}>(2*1024*1024,128,(value,key)=>playbackPayloadBytes([key,value]));
function preferredItem(item:DouyinItem,policy=selectionPolicy()):DouyinItem{
  if(!item||typeof item!=='object')return item;
  const prior=preferredItems.get(item);
  if(prior&&prior.policy===policy&&matchesItemFields(item,prior.fields))return prior.item;
  const selected=applyPreferredDouyinPlayback(item);
  preferredItems.set(item,{fields:itemFields(item),item:selected,policy});
  return selected;
}
type PlaybackComparison={original:DouyinItem;item:DouyinItem;resolvedAtMillis:number;policy:number};
type StoredFields={resolvedAtMillis:number;fields:unknown[];selectedPolicy?:number};
export class DouyinFeedStore {
  private writes:Promise<unknown>=Promise.resolve();
  private obsoleteCleaned=false;
  // Scalar comparison records share the DTO's immutable strings. Retaining
  // both encoded JSON and parsed variants duplicated every signed address.
  private readonly persisted=new PlaybackCache<string,StoredFields>(4*1024*1024,200,(value,key)=>2*key.length+playbackPayloadBytes(value.fields));
  // Weak keys do not retain old pagers. A live unchanged DTO can outlast the
  // byte memo without forcing every bounded-queue save to parse it again.
  private readonly durableItems=new WeakMap<DouyinItem,{fields:unknown[];resolvedAtMillis:number;revision:object;policy?:number}>();
  private readonly revisions=new Map<string,object>();
  private revision(id:string,replace=false){
    let value=this.revisions.get(id);if(!value||replace){value={};this.revisions.delete(id);this.revisions.set(id,value);}
    // At most queue(200) + feed(40) + recent(4) durable item owners.
    while(this.revisions.size>244)this.revisions.delete(this.revisions.keys().next().value!);
    return value;
  }
  constructor(private storage:DouyinStateStorage) {}
  memoryStats(){return {preferredEntries:preferredItems.size,preferredBytes:preferredItems.bytes,encodedEntries:0,encodedBytes:0,persistedEntries:this.persisted.size,persistedBytes:this.persisted.bytes};}
  private enqueue<T>(work:()=>Promise<T>):Promise<T>{const pending=this.writes.catch(()=>{}).then(work);this.writes=pending;return pending;}
  private decodeMetadata(key:string,raw:string|null):SnapshotRecord|null{
    if(raw===null)return null;
    const value=JSON.parse(raw);
    if(!Array.isArray(value?.ids)||value.ids.length>(key===QUEUE_KEY?200:40)||value.ids.some((id:unknown)=>typeof id!=='string'))throw Error('Invalid Douyin snapshot');
    return value;
  }
  private async metadata(key:string){return this.decodeMetadata(key,await this.storage.get(snapshotRecordKey(key)));}
  private async readLegacy(key:string):Promise<RecentFeed|undefined>{
    const raw=await traceServiceWork('douyin.store.get',()=>this.storage.get(key));
    if(raw===null)return;
    try{
      const value=await projectJsonAsync(raw,{items:[null],cursor:null,hasMore:null,anchorAwemeId:null,savedAtMillis:null,resolved:null}) as Record<string,any>|null;
      if(!value||!Array.isArray(value.items))return;
      return {
        items:value.items,cursor:typeof value.cursor==='string'?value.cursor:null,hasMore:value.hasMore===true,
        anchorAwemeId:value.anchorAwemeId,savedAtMillis:Number(value.savedAtMillis)||0,
        resolved:value.resolved&&typeof value.resolved==='object'?value.resolved:{},
      };
    }catch{return;}
  }
  private async readVersioned(metadata:SnapshotRecord){
    // Admit and select while each four-row block is hot. Do not hold the
    // event loop for a second traversal of up to 200 full variant lists.
    const candidates:DouyinItem[]=[],items:DouyinItem[]=[],seen=new Set<string>(),discarded=new Set<string>();
    const policy=selectionPolicy();
    let changed=false,reselect=false;
    // Only the worker-backed SELECT can run one batch ahead. Observe both
    // outcomes immediately, but consume them strictly in snapshot order.
    const readChunk=(start:number)=>{
      const ids=metadata.ids.slice(start,start+4);
      let settled=false;
      const result=readDouyinState(this.storage,ids.map(playbackItemKey)).then(
        rows=>{settled=true;return {rows};},error=>{settled=true;return {error};});
      return {ids,result,settled:()=>settled};
    };
    const readAhead=this.storage.batchReadsYield&&this.storage.concurrentBatchReads;
    let pending:ReturnType<typeof readChunk>|undefined;
    try{
      for(let i=0;i<metadata.ids.length;i+=4){
        const chunk=pending??readChunk(i),ids=chunk.ids;
        // A completed speculative query no longer supplies a work turn.
        if(chunk.settled())await yieldWorkTurn().result;
        pending=readAhead&&i+4<metadata.ids.length&&!memoryPressureLevel()?readChunk(i+4):undefined;
        const result=await chunk.result;
        if('error' in result)throw result.error;
        const rows=result.rows;
        if(rows.length!==ids.length)throw Error('Missing Douyin playback item');
        if(selectionPolicy()!==policy)reselect=true;
        for(let j=0;j<rows.length;j++){
          if(rows[j]==null)throw Error('Missing Douyin playback item');
          const stored=JSON.parse(rows[j]!),item=stored.item;
          if(item?.awemeId!==ids[j])throw Error('Invalid Douyin playback item');
          // Always parse a fresh DTO. Queue, feed and recent often share the
          // same rows, but a second reader must not inherit in-place edits.
          const resolvedAtMillis=Number(stored.resolvedAtMillis)||0;
          const prior=this.persisted.get(item.awemeId);
          const same=prior&&prior.resolvedAtMillis===resolvedAtMillis&&matchesItemFields(item,prior.fields);
          const memo:StoredFields=same?prior:{fields:itemFields(item),resolvedAtMillis};
          if(!same)this.persisted.set(item.awemeId,memo);
          const revision=this.revision(item.awemeId,!same);
          // Only an unchanged row admitted and selected by a previous read
          // has this marker. Saving a DTO alone never grants it.
          const approved=!reselect&&memo.selectedPolicy===policy;
          const admitted=approved?item:admitDouyinItem(item);
          if(admitted!==item)changed=true;
          if(!admitted){discarded.add(item.awemeId);continue;}
          candidates.push(admitted);
          if(reselect)continue;
          const selected=normalizeItem(approved?item:applyPreferredDouyinPlayback(admitted),seen);
          if(selected===item){
            memo.selectedPolicy=policy;
            this.durableItems.set(item,{fields:memo.fields,resolvedAtMillis,revision,policy});
          }
          if(selected)items.push(selected);
        }
        // Keep the final yield and all portable adapter yields.
        if(i+4>=metadata.ids.length||!this.storage.batchReadsYield)await yieldWorkTurn().result;
      }
    }finally{
      // A malformed earlier row can abort validation. Keep the store's
      // serialized lane until the one outstanding read has settled.
      if(pending)await pending.result;
    }
    // Decoder discovery or a memory warning can change selection while I/O
    // is pending. The published snapshot must follow one consistent policy.
    const result=reselect||selectionPolicy()!==policy?normalizeItems(candidates):items;
    const {ids:_,...fields}=metadata;
    return {snapshot:snapshotWithItems(fields,result,discarded),changed};
  }
  read(key:string):Promise<RecentFeed>{return this.enqueue(async()=>{
    await yieldWorkTurn().result;
    let metadata:SnapshotRecord|null;
    if(!this.obsoleteCleaned){
      const [obsolete,raw]=await readDouyinState(this.storage,[OBSOLETE_RESOLUTION_KEY,snapshotRecordKey(key)]);
      if(obsolete?.startsWith('['))await this.storage.remove(OBSOLETE_RESOLUTION_KEY);
      this.obsoleteCleaned=true;
      metadata=this.decodeMetadata(key,raw??null);
    }else metadata=await this.metadata(key);
    const legacy=metadata?undefined:await this.readLegacy(key);
    if(!metadata&&!legacy)return emptyRecentFeed();
    const {snapshot,changed}=metadata?await this.readVersioned(metadata):filterSnapshot(legacy!,key===QUEUE_KEY?200:40);
    // V2 owns restore once published, including after an interrupted migration.
    if(!metadata||changed)await this.saveNow(key,snapshot,changed);
    if(!metadata||await this.storage.get(key)!==null)await this.storage.remove(key);
    return snapshot;
  });}
  async bootstrap(): Promise<RecentFeed> {
    await this.writes.catch(()=>{});
    const policy=selectionPolicy();
    const [feed, recent] = await Promise.all([this.read(FEED_KEY), this.read(RECENT_KEY)]);
    return traceServiceWork("douyin.store.bootstrapResult",()=>{const resolved:Record<string,number>={}, freshest=new Map<string,DouyinItem>();
    for(const snapshot of [recent,feed])for(const item of snapshot.items){const timestamp=Number(snapshot.resolved[item.awemeId])||0;if(!freshest.has(item.awemeId)||timestamp>resolved[item.awemeId]){freshest.set(item.awemeId,item);resolved[item.awemeId]=timestamp;}}
    // Both reads already normalized their items. Replacing a Map value
    // keeps the first insertion position, even when the feed row is newer.
    const ordered=policy===selectionPolicy()?[...freshest.values()]:
      normalizeItems([...recent.items,...feed.items]).map(item=>freshest.get(item.awemeId)!);
    const anchor=Math.max(0,ordered.findIndex(item=>item.awemeId===recent.anchorAwemeId));
    const items=ordered.slice(anchor,anchor+40);
    appLogger.d("DouyinFeedVM",`read bootstrap pinned=0 feed=${feed.items.length} recent=${recent.items.length} merged=${ordered.length} restored=${items.length} anchor=${logPlatformId(recent.anchorAwemeId)}`);
    return { ...(recent.items.length ? recent : feed), items, anchorAwemeId: recent.anchorAwemeId, resolved };});
  }
  save(key:string,snapshot:RecentFeed):Promise<void>{
    const copy={...snapshot,items:[...snapshot.items]};return this.enqueue(()=>this.saveNow(key,copy));
  }
  private async saveNow(key:string,snapshot:RecentFeed,cleaning=false):Promise<void>{
    // These keys share the store's serialized write lane. Fetch one coherent
    // ownership view, then keep the existing commit-before-publication order.
    const others=SNAPSHOTS.filter(other=>other!==key);
    const [knownRaw,...otherRows]=await readDouyinState(this.storage,[PLAYBACK_ITEMS_KEY,...others.map(snapshotRecordKey)]);
    const known=new Set<string>(knownRaw?JSON.parse(knownRaw):[]);
    const shared=others.map((other,i)=>this.decodeMetadata(other,otherRows[i]??null));
    const items:DouyinItem[]=[],seen=new Set<string>(),limit=key===QUEUE_KEY?200:40;
    const compare:PlaybackComparison[]=[];
    // On a move most rows already have a committed revision. Normalize and
    // validate each such row in one pass. New/changed DTOs still use the
    // bounded comparison, encoding and failure handling below.
    let cursor=0;
    while(cursor<snapshot.items.length&&items.length<limit){
      // The ownership query above can supply the first work turn.
      if(cursor||!this.storage.batchReadsYield)await yieldWorkTurn().result;
      traceServiceWork('douyin.store.normalize',()=>{
        const start=cursor,deadline=Date.now()+2,priorCount=compare.length,policy=selectionPolicy();
        do{
          const original=snapshot.items[cursor++]!;
          const live=this.durableItems.get(original);
          // Matching committed fields already include the chosen URL and
          // trimmed ID. Re-select when codec support or memory policy changes.
          const unchanged=live&&live.policy===policy&&matchesItemFields(original,live.fields);
          const selected=unchanged?original:live?applyPreferredDouyinPlayback(original):preferredItem(original,policy);
          const item=normalizeItem(selected,seen);
          if(!item)continue;
          items.push(item);
          const resolvedAtMillis=Number(snapshot.resolved[item.awemeId])||0;
          if(live&&known.has(item.awemeId)&&live.revision===this.revisions.get(item.awemeId)&&
            live.resolvedAtMillis===resolvedAtMillis&&(unchanged||matchesItemFields(item,live.fields))){live.policy=policy;continue;}
          compare.push({original,item,resolvedAtMillis,policy});
        }while(cursor<snapshot.items.length&&items.length<limit&&cursor-start<16&&compare.length-priorCount<4&&Date.now()<deadline);
      });
    }
    const ids=items.map(item=>item.awemeId);
    if(compare.length)await this.saveRows(compare,known,cleaning);
    const {items:_,...fields}=snapshotWithItems(snapshot,items,[]),metadata:SnapshotRecord={...fields,ids};
    const referenced=new Set(ids);
    for(const record of shared)for(const id of record?.ids??[])referenced.add(id);
    const obsolete=[...known].filter(id=>!referenced.has(id));
    const ownership=JSON.stringify([...referenced]);
    const changes:DouyinStateChange[]=[...obsolete.map(id=>({key:playbackItemKey(id),value:null})),
      {key:snapshotRecordKey(key),value:JSON.stringify(metadata)}];
    if(ownership!==knownRaw)changes.push({key:PLAYBACK_ITEMS_KEY,value:ownership});
    await applyDouyinState(this.storage,changes);
    for(const id of obsolete){this.persisted.delete(id);this.revisions.delete(id);}
  }
  private async saveRows(compare:PlaybackComparison[],known:Set<string>,cleaning:boolean){
    // Commit small groups and their ownership index together. Larger legacy DTOs
    // remain supported as single-row batches. Publish memo state only after commit.
    const pending:{
      id:string;original:DouyinItem;fields:unknown[];resolvedAtMillis:number;policy:number;change:DouyinStateChange;
    }[]=[];
    let pendingBytes=0;
    const flush=async()=>{
      if(!pending.length)return;
      const ownership={key:PLAYBACK_ITEMS_KEY,value:JSON.stringify([...known])};
      const rows=pending.map(row=>row.change);
      // Without transactions reserve the keys for cleanup first. The visible
      // snapshot is still published only after every row succeeds.
      await applyDouyinState(this.storage,this.storage.apply?[...rows,ownership]:[ownership,...rows]);
      for(const row of pending){
        const memo={fields:row.fields,resolvedAtMillis:row.resolvedAtMillis};
        this.persisted.set(row.id,memo);
        this.durableItems.set(row.original,{...memo,policy:row.policy,revision:this.revision(row.id,true)});
      }
      pending.length=0;pendingBytes=0;
    };
    // Share a turn across small encodes. Check both before the comparison
    // and after it so a large DTO or a storage read cannot spend the next
    // encode's budget. Keep the row cap even when the wall clock stalls.
    let remaining=0,deadline=0;
    let cold:Map<string,string|null>|undefined;
    for(let i=0;i<compare.length;i++){
      const {original,item,resolvedAtMillis,policy}=compare[i]!;
      // A restarted writer can know the ownership index without having
      // decoded any rows. Fetch at most one restore-sized group of misses,
      // still parsing and comparing each row in its original order.
      if(known.has(item.awemeId)&&!this.persisted.has(item.awemeId)&&!cold?.has(item.awemeId)&&
         this.storage.batchReadsYield&&this.storage.getMany&&!memoryPressureLevel()){
        const ids=compare.slice(i,i+4).map(row=>row.item.awemeId)
          .filter(id=>known.has(id)&&!this.persisted.has(id));
        const rows=await this.storage.getMany(ids.map(playbackItemKey));
        if(rows.length!==ids.length||ids.some((_,j)=>rows[j]===undefined))throw Error('Incomplete Douyin playback comparison');
        cold=new Map(ids.map((id,j)=>[id,rows[j]??null]));
        remaining=4;deadline=Date.now()+2;
      }else if(!remaining||Date.now()>=deadline){
        await yieldWorkTurn().result;
        remaining=4;deadline=Date.now()+2;
      }
      remaining--;
      const fields=itemFields(item);
      let prior=this.persisted.get(item.awemeId);
      if(!prior&&known.has(item.awemeId)){
        const raw=cold?.has(item.awemeId)?cold.get(item.awemeId):await this.storage.get(playbackItemKey(item.awemeId));
        cold?.delete(item.awemeId);
        if(raw){
          const stored=JSON.parse(raw);
          prior={fields:itemFields(stored.item),resolvedAtMillis:Number(stored.resolvedAtMillis)||0};
          this.persisted.set(item.awemeId,prior);
        }
      }
      // Compare unchanged DTO fields before encoding. A byte-limited JSON memo
      // must not turn every 40-item save into 40 yields and re-encodes.
      if(prior&&known.has(item.awemeId)&&(!cleaning&&prior.resolvedAtMillis>resolvedAtMillis||prior.resolvedAtMillis===resolvedAtMillis&&sameFields(prior.fields,fields))){
        this.durableItems.set(original,{fields,resolvedAtMillis,policy,revision:this.revision(item.awemeId)});continue;
      }
      if(Date.now()>=deadline){
        await yieldWorkTurn().result;
        remaining=3;deadline=Date.now()+2;
      }
      const value=traceServiceWork('douyin.store.itemEncode',()=>JSON.stringify(item));
      const encoded='{"resolvedAtMillis":'+resolvedAtMillis+',"item":'+value+'}';
      // UTF-8 uses at most three bytes per UTF-16 code unit (four per pair).
      const bytes=3*(encoded.length+item.awemeId.length);
      if(pending.length&&(pendingBytes+bytes>96*1024||pending.length>=8))await flush();
      known.add(item.awemeId);
      pending.push({id:item.awemeId,original,fields,resolvedAtMillis,policy,change:{key:playbackItemKey(item.awemeId),value:encoded}});
      pendingBytes+=bytes;
      if(pendingBytes>=96*1024)await flush();
    }
    await flush();
  }
  removeSource(id:string,url:string):Promise<void>{
    return this.enqueue(async()=>{
      const rowKey=playbackItemKey(id),raw=await this.storage.get(rowKey);
      const stored=raw===null?undefined:JSON.parse(raw) as {item:DouyinItem;resolvedAtMillis:number};
      const item=stored?.item?.awemeId===id?stored.item:undefined;
      const replacement=item&&withoutDouyinSource(item,url);
      const changes:DouyinStateChange[]=[];
      if(item&&replacement!==item){
        if(!replacement){
          for(const key of SNAPSHOTS){
            const record=await this.metadata(key);
            if(!record?.ids.includes(id))continue;
            const resolved={...record.resolved};delete resolved[id];
            changes.push({key:snapshotRecordKey(key),value:JSON.stringify({...record,resolved,
              ids:record.ids.filter(value=>value!==id),anchorAwemeId:record.anchorAwemeId===id?null:record.anchorAwemeId})});
          }
          const index=await this.storage.get(PLAYBACK_ITEMS_KEY);
          if(index!==null)changes.push({key:PLAYBACK_ITEMS_KEY,value:JSON.stringify((JSON.parse(index) as string[]).filter(value=>value!==id))});
        }
        changes.push({key:rowKey,value:replacement?JSON.stringify({...stored,item:replacement}):null});
        await applyDouyinState(this.storage,changes);
        this.persisted.delete(id);this.revision(id,true);
      }
      for(const key of SNAPSHOTS){
        const legacy=await this.readLegacy(key);
        const old=legacy?.items.find(value=>value?.awemeId===id);
        if(!legacy||!old)continue;
        const next=withoutDouyinSource(old,url);
        if(next===old)continue;
        if(!await this.metadata(key)){
          const {snapshot}=filterSnapshot(snapshotWithItems(legacy,legacy.items.flatMap(value=>
            value?.awemeId===id?(next?[next]:[]):[value]),next?[]:[id]),key===QUEUE_KEY?200:40);
          await this.saveNow(key,snapshot);
        }
        await this.storage.remove(key);
      }
    });
  }
  clear():Promise<void>{return this.enqueue(async()=>{
    const raw=await this.storage.get(PLAYBACK_ITEMS_KEY),ids:string[]=raw?JSON.parse(raw):[];
    await applyDouyinState(this.storage,[...ids.map(id=>({key:playbackItemKey(id),value:null})),...SNAPSHOTS.map(key=>({key:snapshotRecordKey(key),value:null})),{key:PLAYBACK_ITEMS_KEY,value:null}]);
    for(const key of SNAPSHOTS)await this.storage.remove(key);this.persisted.clear();this.revisions.clear();
  });}
}
