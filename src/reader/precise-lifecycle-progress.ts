import {LifecycleReadingProgressStore,type ProgressCheckpointStorage} from './lifecycle-progress.ts';
import {normalizeReadingProgress} from './progress.ts';
import type {ReadingProgress} from './types.ts';

export type ProgressSaveMode='anchor'|'movement';
type Snapshot={value:ReadingProgress;mode?:ProgressSaveMode};
export type StoredReaderProgress=ReadingProgress&{localSampleAt?:number};
type PreciseStore<Id> = {
 load(id:Id):Promise<StoredReaderProgress>;
 saveSnapshot(id:Id,value:ReadingProgress,mode:ProgressSaveMode|undefined,recoverForLegacy:boolean):Promise<boolean>;
};
const keyFor=(id:string|number)=>`watchrss.reader.checkpoint.${id}`;
const typed=(snapshot:{version?:number;mode?:ProgressSaveMode}|undefined)=>
 snapshot?.version===1&&(snapshot.mode==='anchor'||snapshot.mode==='movement');

export class PreciseLifecycleReadingProgressStore<Id extends string|number> {
 private readonly pending=new Map<Id,Snapshot>();
 constructor(private readonly store:PreciseStore<Id>,private readonly storage:ProgressCheckpointStorage){}
 checkpoint(articleId:Id,value:ReadingProgress,mode:ProgressSaveMode):void {
  const snapshot={value:normalizeReadingProgress(value),mode};
  this.storage.set(keyFor(articleId),{version:1,...snapshot});
  this.pending.set(articleId,snapshot);
 }
 private read(articleId:Id):Snapshot|undefined {
  const raw=this.storage.get<{version?:number;value?:ReadingProgress;mode?:ProgressSaveMode}>(keyFor(articleId));
  if(raw?.version!==1||!raw.value||typeof raw.value!=='object'||!Number.isFinite(raw.value.updatedAt)||!Number.isFinite(raw.value.offset)||!Number.isFinite(raw.value.progress))return;
  return {value:normalizeReadingProgress(raw.value),mode:typed(raw)?raw.mode:undefined};
 }
 private clear(articleId:Id,expected:Snapshot):void {
  const current=this.read(articleId);
  if(current&&JSON.stringify(current)===JSON.stringify(expected)){
   this.storage.delete(keyFor(articleId));this.pending.delete(articleId);
  }
 }
 async load(articleId:Id,recoverForLegacy=false):Promise<ReadingProgress> {
  const stored=await this.store.load(articleId);
  const pending=this.read(articleId);
  if(!pending)return stored;
  this.pending.set(articleId,pending);
  // A versioned SQL movement is explicit local intent awaiting a durable
  // commit. A foreign clock cannot order it against a local wall-clock
  // sample. An anchor only describes the exact position of its read version.
  const sqlMovement=pending.mode==='movement'&&stored.stateVersion!==undefined;
  const comparableTime=sqlMovement?stored.localSampleAt:stored.updatedAt;
  if((comparableTime??0)>pending.value.updatedAt||
    pending.mode==='anchor'&&stored.stateVersion!==pending.value.stateVersion){
   this.clear(articleId,pending);return stored;
  }
  const confirmed=await this.store.saveSnapshot(articleId,pending.value,pending.mode,recoverForLegacy);
  if(confirmed)this.clear(articleId,pending);
  if(sqlMovement&&confirmed)return this.store.load(articleId);
  if(pending.mode!=='anchor')return pending.value;
  // SQL re-reads the version after an attempted anchor update. A local
  // snapshot still supplies the exact anchor for stores that only save a ratio.
  return stored.stateVersion===undefined?pending.value:this.store.load(articleId);
 }
 /** Capture checkpoint ownership before the asynchronous write starts. */
 prepareSave(articleId:Id,value:ReadingProgress,mode:ProgressSaveMode):()=>Promise<boolean> {
  const pending=this.pending.get(articleId);
  return async()=>{
   const confirmed=await this.store.saveSnapshot(articleId,value,mode,false);
   if(confirmed&&pending)this.clear(articleId,pending);
   return confirmed;
  };
 }
}

type LegacyStore<Id extends string|number> = ConstructorParameters<typeof LifecycleReadingProgressStore<Id>>[0];

/** Let the original store read untyped snapshots at its original point in
 * the load sequence. Only snapshots produced by the new reader take a
 * compatibility path when that reader has since been disabled. */
export function legacyProgressWithPreciseRecovery<Id extends string|number>(
 backend:LegacyStore<Id>,storage:ProgressCheckpointStorage,articleId:Id,recover:()=>Promise<ReadingProgress>,
){
 const key=keyFor(articleId);
 let typedCheckpoint=false;
 const store=new LifecycleReadingProgressStore(backend,{
  get<T>(at:string){
   const raw=storage.get<T>(at);
   if(at===key&&typed(raw as {version?:number;mode?:ProgressSaveMode}|undefined)){
    typedCheckpoint=true;return undefined;
   }
   return raw;
  },
  set:(at,value)=>storage.set(at,value),
  delete:at=>storage.delete(at),
 });
 return {store,async load(){
  typedCheckpoint=false;
  const value=await store.load(articleId);
  return typedCheckpoint?recover():value;
 }};
}
