import {normalizeReadingProgress, type ReadingProgressStore} from './progress.ts';
import type {ReadingProgress} from './types.ts';

export interface ProgressCheckpointStorage {
 get<T>(key:string):T|undefined;
 set(key:string,value:unknown):void;
 delete(key:string):unknown;
}
const keyFor=(id:string|number)=>`watchrss.reader.checkpoint.${id}`;


/** A synchronous lifecycle snapshot survives loss of the asynchronous SQL tail.
 * Ordinary scroll writes still go directly to the existing store. Only a pending
 * checkpoint is reconciled/removed, and an older queued write cannot erase it. */
type Store<Id> = {
 load(id:Id):ReturnType<ReadingProgressStore['load']>;
 save?: (id:Id,...args:Parameters<ReadingProgressStore['save']> extends [number,...infer Rest] ? Rest : never)=>Promise<void>;
 saveSnapshot?: (id:Id,value:ReadingProgress)=>Promise<void>;
};
export class LifecycleReadingProgressStore<Id extends string|number = number> {
 private readonly pending=new Map<Id,ReadingProgress>();
 constructor(private readonly store:Store<Id>,private readonly storage:ProgressCheckpointStorage){}
 checkpoint(articleId:Id,value:ReadingProgress):void {
  const snapshot=normalizeReadingProgress(value);
  this.storage.set(keyFor(articleId),{version:1,value:snapshot});
  this.pending.set(articleId,snapshot);
 }
 private read(articleId:Id):ReadingProgress|undefined {
  const raw=this.storage.get<{version?:number;value?:ReadingProgress}>(keyFor(articleId));
  if(raw?.version!==1||!raw.value||typeof raw.value!=='object'||!Number.isFinite(raw.value.updatedAt)||!Number.isFinite(raw.value.offset)||!Number.isFinite(raw.value.progress))return;
  return normalizeReadingProgress(raw.value);
 }
 private clear(articleId:Id,expected:ReadingProgress):void {
  const current=this.read(articleId);
  if(current&&JSON.stringify(current)===JSON.stringify(expected)){
   this.storage.delete(keyFor(articleId));this.pending.delete(articleId);
  }
 }
 async load(articleId:Id):Promise<ReadingProgress> {
  const stored=await this.store.load(articleId),pending=this.read(articleId);
  if(!pending)return stored;
  this.pending.set(articleId,pending);
  // A newer sync/repository edit wins. Equal clocks keep the exact local anchor.
  if(stored.updatedAt>pending.updatedAt){this.clear(articleId,pending);return stored;}
  await this.persist(articleId,pending);
  this.clear(articleId,pending);
  return pending;
 }
 private persist(articleId:Id,value:ReadingProgress):Promise<void> {
  return this.store.saveSnapshot?this.store.saveSnapshot(articleId,value):this.store.save!(articleId,value.offset,value.progress,value.textAnchor,value.importedAnchor);
 }
 /** Capture checkpoint ownership when a sample is enqueued, before async tails run. */
 prepareSave(articleId:Id,value:ReadingProgress):()=>Promise<void> {
  const pending=this.pending.get(articleId);
  return async()=>{
   await this.persist(articleId,value);
   if(pending)this.clear(articleId,pending);
  };
 }
}
