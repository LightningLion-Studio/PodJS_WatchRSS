import type {ProgressSaveMode,StoredReaderProgress} from './precise-lifecycle-progress.ts';
import type {SqlDatabase} from "../core/types.ts";
import {ReadingProgressStore,normalizeReadingProgress} from "./progress.ts";
import type {ReadingProgress} from "./types.ts";

const stateVersion=(row:Record<string,unknown>)=>JSON.stringify([
 Number(row.progress),Number(row.changed_at),Number(row.position_bytes),String(row.position_hash??''),
]);
/** SQL is authoritative once migrated. The old KV entry remains available for
 * rollback; INSERT OR IGNORE prevents a delayed migration overwriting sync. */
export class SqlReadingProgressStore {
 private readonly pending=new Map<number,Promise<unknown>>();
 constructor(private readonly db:SqlDatabase,private readonly legacy:ReadingProgressStore){}
 async migrate(articleId:number):Promise<void>{
  if((await this.db.query("SELECT article_id FROM article_reading_state WHERE article_id=?",[articleId])).length)return;
  await this.migrateMissing(articleId);
 }
 private async migrateMissing(articleId:number):Promise<void>{
  const old=await this.legacy.load(articleId);
  await this.db.transaction([
   {sql:`INSERT OR IGNORE INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json)
    SELECT id,CASE WHEN ?>0 THEN ? ELSE reading_progress END,?,0,'',? FROM articles WHERE id=?`,params:[old.updatedAt,Math.fround(old.progress),old.updatedAt,old.updatedAt>0?JSON.stringify(old):null,articleId]},
   {sql:"UPDATE articles SET reading_progress=(SELECT progress FROM article_reading_state WHERE article_id=?) WHERE id=?",params:[articleId,articleId]},
  ]);
 }
 /** Plan legacy migration for inclusion in a caller-owned guarded transaction. */
 async migrationStatements(articleIds:readonly number[]):Promise<{sql:string;params:(string|number|null)[]}[]>{
  const result:{sql:string;params:(string|number|null)[]}[]=[];
  const unique=[...new Set(articleIds)];
  for(let offset=0;offset<unique.length;offset+=200){
   const page=unique.slice(offset,offset+200),marks=page.map(()=>'?').join(',');
   const missing=(await this.db.query(`SELECT a.id FROM articles a LEFT JOIN article_reading_state r ON r.article_id=a.id WHERE a.id IN (${marks}) AND r.article_id IS NULL`,page)).map(row=>Number(row.id));
   if(!missing.length)continue;
   const statements:{sql:string;params:(string|number|null)[]}[]=[];
   for(const id of missing){const old=await this.legacy.load(id);if(old.updatedAt<=0)continue;
    statements.push({sql:`INSERT OR IGNORE INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json)
     SELECT id,?,?,0,'',? FROM articles WHERE id=?`,params:[Math.fround(old.progress),old.updatedAt,JSON.stringify(old),id]});
   }
   const missingMarks=missing.map(()=>'?').join(',');
   statements.push({sql:`INSERT OR IGNORE INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json)
    SELECT id,reading_progress,0,0,'',NULL FROM articles WHERE id IN (${missingMarks})`,params:missing});
   statements.push({sql:`UPDATE articles SET reading_progress=(SELECT progress FROM article_reading_state WHERE article_id=articles.id) WHERE id IN (${missingMarks})`,params:missing});
   result.push(...statements);
  }
  return result;
 }
 async migrateMany(articleIds:readonly number[]):Promise<void>{for(let at=0;at<articleIds.length;at+=200){const statements=await this.migrationStatements(articleIds.slice(at,at+200));if(statements.length)await this.db.transaction(statements);}}

 private async readForOpen(articleId:number){
  await this.pending.get(articleId)?.catch(()=>{});
  const read=async()=>(await this.db.query("SELECT * FROM article_reading_state WHERE article_id=?",[articleId]))[0];
  const row=await read();
  if(row)return row;
  await this.migrateMissing(articleId);
  // INSERT OR IGNORE can lose to a concurrent sync. The SQL winner owns
  // both the position and the version against which anchors are saved.
  return read();
 }
 async load(articleId:number):Promise<ReadingProgress>{
  const row=await this.readForOpen(articleId);
  if(!row)return normalizeReadingProgress({});
  if(row.state_json){try{return normalizeReadingProgress({...JSON.parse(String(row.state_json)),progress:Number(row.progress),updatedAt:Number(row.changed_at)});}catch{/* retain valid SQL progress */}}
  return normalizeReadingProgress({progress:Number(row.progress),updatedAt:Number(row.changed_at)});
 }
 async loadVersioned(articleId:number):Promise<StoredReaderProgress>{
  const row=await this.readForOpen(articleId);
  if(!row)return normalizeReadingProgress({});
  const latest=stateVersion(row);
  if(row.state_json)try{
   const snapshot=JSON.parse(String(row.state_json)) as ReadingProgress;
   if(!snapshot.stateVersion||snapshot.stateVersion===latest){
    const value=normalizeReadingProgress({...snapshot,progress:Number(row.progress),updatedAt:Number(row.changed_at),stateVersion:latest});
    // Sync writes SQL register fields and clears state_json. Its register
    // clock cannot be compared with a local pending sample's wall clock.
    return !snapshot.stateVersion&&Number.isFinite(snapshot.updatedAt)?{...value,localSampleAt:snapshot.updatedAt}:value;
   }
  }catch{/* Retain valid SQL progress. */}
  return normalizeReadingProgress({progress:Number(row.progress),updatedAt:Number(row.changed_at),stateVersion:latest});
 }
 save(articleId:number,offset:number,progress:number,textAnchor?:ReadingProgress["textAnchor"],importedAnchor?:ReadingProgress["importedAnchor"]):Promise<void>{
  return this.saveSnapshot(articleId,normalizeReadingProgress({offset,progress,updatedAt:Date.now(),textAnchor,importedAnchor}));
 }
 saveSnapshot(articleId:number,snapshot:ReadingProgress):Promise<void>{
  const value=normalizeReadingProgress(snapshot);
  // Preserve local call order without using the remote wall clock as a veto.
  const task=(this.pending.get(articleId)??Promise.resolve()).catch(()=>{}).then(()=>this.persist(articleId,value));
  this.pending.set(articleId,task);
  return task.finally(()=>{if(this.pending.get(articleId)===task)this.pending.delete(articleId);});
 }
 private async persist(articleId:number,value:ReadingProgress):Promise<void>{
  const fraction=Math.fround(value.progress);
  const current=(await this.db.query('SELECT progress,state_json FROM article_reading_state WHERE article_id=?',[articleId]))[0];
  if(!current)await this.migrateMissing(articleId);
  else if(Math.abs(Number(current.progress)-fraction)<0.001){
   let offset=0,valid=true;
   if(current.state_json)try{offset=normalizeReadingProgress(JSON.parse(String(current.state_json))).offset;}catch{valid=false;}
   if(valid&&offset===value.offset)return;
  }
  await this.db.transaction([
   {sql:`INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json)
    SELECT a.id,?,?,CAST(COALESCE(c.content_bytes,length(CAST(COALESCE(a.content,'') AS BLOB)))*?+0.5 AS INTEGER),COALESCE(c.body_hash,''),?
    FROM articles a LEFT JOIN article_sync_content c ON c.item_id=a.id WHERE a.id=?
    ON CONFLICT(article_id) DO UPDATE SET progress=CASE WHEN abs(article_reading_state.progress-excluded.progress)>=0.0010000000474974513 THEN excluded.progress ELSE article_reading_state.progress END,
     changed_at=CASE WHEN abs(article_reading_state.progress-excluded.progress)>=0.0010000000474974513 THEN excluded.changed_at ELSE article_reading_state.changed_at END,
     position_bytes=CASE WHEN abs(article_reading_state.progress-excluded.progress)>=0.0010000000474974513 THEN excluded.position_bytes ELSE article_reading_state.position_bytes END,
     position_hash=CASE WHEN abs(article_reading_state.progress-excluded.progress)>=0.0010000000474974513 THEN excluded.position_hash ELSE article_reading_state.position_hash END,
     state_json=excluded.state_json`,params:[fraction,value.updatedAt,fraction,JSON.stringify(value),articleId]},
   {sql:"UPDATE articles SET reading_progress=(SELECT progress FROM article_reading_state WHERE article_id=?) WHERE id=?",params:[articleId,articleId]},
  ]);
 }
 saveVersionedSnapshot(articleId:number,snapshot:ReadingProgress,mode:ProgressSaveMode):Promise<boolean>{
  const value=normalizeReadingProgress({...snapshot,stateVersion:mode==='anchor'?snapshot.stateVersion:undefined});
  // Preserve local call order without using the remote wall clock as a veto.
  const task=(this.pending.get(articleId)??Promise.resolve()).catch(()=>{}).then(()=>this.persistVersioned(articleId,value,mode));
  this.pending.set(articleId,task);
  return task.finally(()=>{if(this.pending.get(articleId)===task)this.pending.delete(articleId);});
 }
 private async persistVersioned(articleId:number,value:ReadingProgress,mode:ProgressSaveMode):Promise<boolean>{
  const fraction=Math.fround(value.progress);
  const read=async()=>(await this.db.query('SELECT progress,state_json,changed_at,position_bytes,position_hash FROM article_reading_state WHERE article_id=?',[articleId]))[0];
  let current=await read();
  const threshold='abs(article_reading_state.progress-excluded.progress)>=0.0010000000474974513';
  if(!current){await this.migrateMissing(articleId);current=await read();}
  if(!current||mode==='anchor'&&value.stateVersion!==stateVersion(current))return false;
  let previous:ReadingProgress|undefined;
  try{if(current.state_json)previous=normalizeReadingProgress(JSON.parse(String(current.state_json)));}catch{/* Replace malformed local anchors. */}
  const anchorChanged=JSON.stringify(previous?.textAnchor)!==JSON.stringify(value.textAnchor)||
   JSON.stringify(previous?.importedAnchor)!==JSON.stringify(value.importedAnchor);
  if(previous&&!anchorChanged&&previous.offset===value.offset&&(mode==='anchor'||Number(current.progress)===fraction))return true;
  const advance=mode==='anchor'?'0':anchorChanged?'1':threshold;
  // Compare the sampled state in the same transaction as the update. A
  // concurrent sync write wins over a delayed local anchor sample.
  const guard=' WHERE article_reading_state.state_json IS ? AND article_reading_state.progress IS ? AND article_reading_state.changed_at IS ? AND article_reading_state.position_bytes IS ? AND article_reading_state.position_hash IS ?';
  const guardParams=[current.state_json==null?null:String(current.state_json),Number(current.progress),Number(current.changed_at),Number(current.position_bytes),String(current.position_hash??'')];
  const json=JSON.stringify(value);
  const statements=[
   {sql:`INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json)
    SELECT a.id,?,?,CAST(COALESCE(c.content_bytes,length(CAST(COALESCE(a.content,'') AS BLOB)))*?+0.5 AS INTEGER),COALESCE(c.body_hash,''),?
    FROM articles a LEFT JOIN article_sync_content c ON c.item_id=a.id WHERE a.id=?
    ON CONFLICT(article_id) DO UPDATE SET progress=CASE WHEN ${advance} THEN excluded.progress ELSE article_reading_state.progress END,
     changed_at=CASE WHEN ${advance} THEN max(excluded.changed_at,article_reading_state.changed_at+1) ELSE article_reading_state.changed_at END,
     position_bytes=CASE WHEN ${advance} THEN excluded.position_bytes ELSE article_reading_state.position_bytes END,
     position_hash=CASE WHEN ${advance} THEN excluded.position_hash ELSE article_reading_state.position_hash END,
     state_json=excluded.state_json${guard}`,params:[fraction,value.updatedAt,fraction,json,articleId,...guardParams]},
   {sql:"UPDATE articles SET reading_progress=(SELECT progress FROM article_reading_state WHERE article_id=?) WHERE id=?",params:[articleId,articleId]},
  ];
  if(this.db.transactionChanges)return (await this.db.transactionChanges(statements))[0]===1;
  await this.db.transaction(statements);
  // Older database adapters only acknowledge transaction completion.
  return (await read())?.state_json===json;
 }
}
