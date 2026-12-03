import type {PublicationDeadline} from '../cloud/publication-deadline';
import {cancellableSql} from '../core/sql-cancellation';
import type {SqlCancellationCheck} from '../core/types';
import {compareLifecycleTokens} from '@podjs/framework/lifecycle-token';
import {bookValidationRow,bookValidationRows,openBookInstall,validateInstall,verifyBookInstall} from './install-validation';
import type {FileCheckpoint} from '@podjs/framework/work-window';
import {repositoryWork,type RepositoryDiagnostic} from '../sync/repository-work';
import {encodeUtf8} from '@podjs/framework/bytes';
import {authoritativeBody,previewEquivalent,matchingBodyDigest} from './body-authority';
import {importedTextFileName} from '../reader/imported-text';
import {orderLegacyChapters} from './legacy-order';
import type {SqlDatabase,SqlParams} from '../core/types';
import type {ArticleReceiveFiles} from '../sync/article-receiver';
import {libraryRevision,revisionGuard} from '../sync/revision';
import {readSyncSqlText} from '../sync/sql-text';
import {querySyncKeysetPages,querySyncPages} from '../sync/sql-pages';
import {deviceOrder} from '../sync/saved-state';
import {onlyChangedSql} from '@podjs/framework/sql-changes';
import {canonical} from '../cloud/records';
import {mergeBook,mergeBookReading,validateBook,validateBookReading,chapterHash,bookChapterTitle,bookFingerprint,bookId,bookArticleId,bookInteracted,BOOK_MAX_PACKAGE_BYTES,type BookHash,type BookState,type BookReading,type BookChapter} from './protocol';
import {isBookUrl,bookPackageLines,parseBookChapter,type BookPackageHeader} from './package';
import type {StreamedBookChapter} from '../sync/library-binary/book-import';
import type {ReceiptBoundary} from '../sync/library-binary/store';
import {sameBookJson} from '../sync/library-binary/book-metadata';
import type {BookFiles,BookFileInfo} from './files';
import {bookStateObject,readStoredBookState} from './stored-state';
type Row=Record<string,unknown>;type Statement={sql:string;params?:SqlParams};
const str=(v:unknown)=>String(v??''),num=(v:unknown)=>Number(v??0);
export interface BookStorePorts {sha256:BookHash;files:BookFiles;text:ArticleReceiveFiles;stableId(url:string):Promise<string>;deviceId():Promise<string>;now?:()=>number;warn?(code:string):void;profile?(stage:string,ms:number):void;diagnostic?:RepositoryDiagnostic}
export interface BookMapping {bookId:string;chapterIndex:number;articleId:string;itemId:number|null;url:string}
/** Caller serializes this store with the library lane. Original package files
 * and chapter mappings survive deletion; only small state rows change. */
export class SqlBookStore {
 private io={queries:0,queryMillis:0,transactions:0,transactionMillis:0,hashes:0,hashMillis:0};
 constructor(private db:SqlDatabase,readonly ports:BookStorePorts){
  if(ports.diagnostic){const original=db,hash=ports.sha256;this.db={...db,query:async(...a)=>{const at=Date.now();this.io.queries++;try{return await original.query(...a);}finally{this.io.queryMillis+=Date.now()-at;}},transaction:async(...a)=>{const at=Date.now();this.io.transactions++;try{return await original.transaction(...a);}finally{this.io.transactionMillis+=Date.now()-at;}},...(db.transactionChanges?{transactionChanges:async(...a:Parameters<NonNullable<SqlDatabase['transactionChanges']>>)=>{const at=Date.now();this.io.transactions++;try{return await original.transactionChanges!(...a);}finally{this.io.transactionMillis+=Date.now()-at;}}}:{})};this.ports={...ports,sha256:async b=>{const at=Date.now();this.io.hashes++;try{return await hash(b);}finally{this.io.hashMillis+=Date.now()-at;}}};}
 }
 private work<T>(stage:string,action:()=>Promise<T>){const before={...this.io};return repositoryWork(this.ports.diagnostic?fields=>{const values=Object.fromEntries(Object.entries(this.io).map(([k,n])=>[k,n-before[k as keyof typeof before]]));this.ports.diagnostic?.({...fields,...values});}:undefined,stage,action);}
 /** Registered identities need state capture, not an unrelated legacy import
  * scan. Digest-backed preview candidates retain the full quarantine path. */
 async prepareCloudMerge(books:readonly BookState[],reading:readonly BookReading[],check?:SqlCancellationCheck){return this.work('book-prepare',async()=>{
  const ids=[...new Set([...books.map(b=>b.bookId),...reading.map(r=>r.bookId)])];if(!ids.length)return;check?.();
  const known=new Set<string>();for(let at=0;at<ids.length;at+=100)for(const r of await this.db.query('SELECT book_id FROM sync_books WHERE registration_complete=1 AND book_id IN('+ids.slice(at,at+100).map(()=>'?').join(',')+')',ids.slice(at,at+100)))known.add(str(r.book_id));
  let preview=false;for(let at=0;at<ids.length&&!preview;at+=100){const part=ids.slice(at,at+100),marks=part.map(()=>'?').join(',');check?.();preview=!!(await this.db.query(`SELECT 1 FROM articles a JOIN channels ch ON ch.id=a.channel_id JOIN article_sync_encoding_cache e ON e.item_id=a.id WHERE a.description IS NOT NULL AND a.description!='' AND length(e.content_hash)=64 AND e.content_hash NOT GLOB '*[^0-9a-f]*' AND (ch.url IN (SELECT channel_url FROM sync_book_aliases WHERE book_id IN (${marks}) AND channel_url!='https://watchrss.local/import-content') OR a.link IN (SELECT url FROM sync_book_aliases WHERE book_id IN (${marks}) AND channel_url='https://watchrss.local/import-content')) LIMIT 1`,[...part,...part])).length;}
  if(known.size===ids.length&&!preview){await this.work('book-capture',()=>this.capture());check?.();await this.captureReading();return;}
  await this.registerLocal(books,check);
 });}

 private lifecycleStatement(s:BookState):Statement{return {sql:'INSERT INTO sync_book_lifecycle_clock(book_id,started_at) VALUES(?,?) ON CONFLICT(book_id) DO UPDATE SET started_at=excluded.started_at WHERE started_at IS NOT excluded.started_at',params:[s.bookId,s.lifecycle?.startedAt??0]};}
 private async rows(q:string,p:SqlParams=[]){return querySyncPages(this.db,q,p);}
 private async record(id:string){
  const row=(await this.db.query(`SELECT book_id,fingerprint,chapter_count,package_path,package_bytes,package_sha256,registration_complete,
   CASE WHEN length(CAST(state_json AS BLOB))<=32768 THEN state_json END AS state_json FROM sync_books WHERE book_id=?`,[id]))[0];
  if(row&&row.state_json===null)row.state_json=await readSyncSqlText(this.db,'SELECT state_json AS value FROM sync_books WHERE book_id=?',[id]);
  return row;
 }
 private async readReadingStates(rows:Row[]):Promise<BookReading[]>{
  const states:BookReading[]=[];
  for(const row of rows){
   const value=row.state_json??await readSyncSqlText(this.db,'SELECT state_json AS value FROM sync_book_reading WHERE book_id=? AND chapter_index=?',[row.book_id,row.chapter_index]);
   states.push(JSON.parse(str(value)) as BookReading);
  }
  return states;
 }
 private state(row:Row){return JSON.parse(str(row.state_json)) as BookState;}
 async transferState(id:string){const row=await this.record(id);return row?this.state(row):undefined;}
 private statement(s:BookState,json:unknown=canonical(s)):Statement{return {sql:`INSERT INTO sync_books(book_id,fingerprint,chapter_count,state_json) VALUES(?,?,?,?) ON CONFLICT(book_id) DO UPDATE SET state_json=excluded.state_json WHERE state_json IS NOT excluded.state_json`,params:[s.bookId,s.fingerprint,s.chapterCount,json]};}
 async capturedState(bookId:string,check?:SqlCancellationCheck){await this.capture(check);const row=await this.record(bookId);if(!row)throw Error('book_state_missing');return this.state(row);}
 async states(){
  await this.capture();
  const rows=await this.rows('SELECT book_id,CASE WHEN length(CAST(state_json AS BLOB))<=32768 THEN state_json END AS state_json FROM sync_books ORDER BY book_id');
  const states:BookState[]=[];
  for(const row of rows){
   if(row.state_json===null)row.state_json=(await this.record(str(row.book_id)))?.state_json;
   states.push(this.state(row));
  }
  return states;
 }
 async mappings(){return (await this.rows('SELECT m.* FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE b.registration_complete=1 ORDER BY m.book_id,m.chapter_index,m.article_id')).map(r=>({bookId:str(r.book_id),chapterIndex:num(r.chapter_index),articleId:str(r.article_id),itemId:r.item_id==null?null:num(r.item_id),url:str(r.url)}));}
 async sourceUrls(includeShared=false){return new Set((await this.rows('SELECT DISTINCT m.channel_url FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE b.registration_complete=1 ORDER BY m.channel_url')).map(r=>str(r.channel_url)).filter(url=>includeShared||url!=='https://watchrss.local/import-content'));}
 async chapterIds(){return new Set((await this.mappings()).map(r=>r.articleId));}
 async mapping(articleId:string,url?:string):Promise<BookMapping|undefined>{const rows=await this.rows('SELECT m.* FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE (b.registration_complete=1 OR b.package_path IS NOT NULL AND EXISTS(SELECT 1 FROM sync_book_lifecycle_clock l WHERE l.book_id=b.book_id)) AND (m.article_id=? OR (? IS NOT NULL AND m.url=?)) ORDER BY m.book_id,m.chapter_index,m.article_id',[articleId,url??null,url??null]);const exact=rows.filter(r=>r.article_id===articleId),candidates=exact.length?exact:rows;if(new Set(candidates.map(r=>str(r.book_id)+':'+num(r.chapter_index))).size!==1)return;const row=candidates[0]!;return {bookId:str(row.book_id),chapterIndex:num(row.chapter_index),articleId:str(row.article_id),itemId:row.item_id==null?null:num(row.item_id),url:str(row.url)};}
 async mappingBatch(entries:readonly {articleId:string;url?:string}[]):Promise<Map<string,BookMapping>>{
  const out=new Map<string,BookMapping>();if(!entries.length)return out;
  const ids=[...new Set(entries.map(e=>e.articleId))],urls=[...new Set(entries.map(e=>e.url).filter((u):u is string=>u!=null))];
  const byId=new Map<string,Row[]>(),byUrl=new Map<string,Row[]>();
  const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
  const add=(row:Row)=>{
   const id=str(row.article_id),url=str(row.url);
   const a=byId.get(id)??[];a.push(row);byId.set(id,a);
   if(url){const u=byUrl.get(url)??[];u.push(row);byUrl.set(url,u);}
  };
  const base='SELECT m.* FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE (b.registration_complete=1 OR b.package_path IS NOT NULL AND EXISTS(SELECT 1 FROM sync_book_lifecycle_clock l WHERE l.book_id=b.book_id)) AND ';
  for(let at=0;at<ids.length;at+=200){const part=ids.slice(at,at+200);for(const row of await this.rows(`${base}m.article_id IN (${part.map(()=>'?').join(',')}) ORDER BY m.book_id,m.chapter_index,m.article_id`,part))add(row);}
  for(let at=0;at<urls.length;at+=200){const part=urls.slice(at,at+200);for(const row of await this.rows(`${base}m.url IN (${part.map(()=>'?').join(',')}) ORDER BY m.book_id,m.chapter_index,m.article_id`,part))add(row);}
  for(const entry of entries){
   const exact=(byId.get(entry.articleId)??[]).slice().sort((a,b)=>cmp(str(a.book_id),str(b.book_id))||num(a.chapter_index)-num(b.chapter_index)||cmp(str(a.article_id),str(b.article_id)));
   const candidates=exact.length?exact:((entry.url!=null?byUrl.get(entry.url):undefined)??[]).slice().sort((a,b)=>cmp(str(a.book_id),str(b.book_id))||num(a.chapter_index)-num(b.chapter_index)||cmp(str(a.article_id),str(b.article_id)));
   if(new Set(candidates.map(r=>str(r.book_id)+':'+num(r.chapter_index))).size!==1)continue;
   const row=candidates[0]!;
   out.set(entry.articleId,{bookId:str(row.book_id),chapterIndex:num(row.chapter_index),articleId:str(row.article_id),itemId:row.item_id==null?null:num(row.item_id),url:str(row.url)});
  }
  return out;
 }

 async package(id:string):Promise<BookFileInfo|undefined>{const r=(await this.db.query('SELECT package_path,package_sha256,package_bytes,registration_complete FROM sync_books WHERE book_id=?',[id]))[0];if(!r?.package_path||!r.package_sha256||num(r.registration_complete)!==1)return;const stat=await this.ports.files.stat(str(r.package_path));if(!stat.exists||stat.size!==num(r.package_bytes))return;return {path:str(r.package_path),size:stat.size,sha256:str(r.package_sha256)};}
 /** Absence is safe only when no package or local chapter could be lost. */
 async recoveryPackage(id:string,sourceUrl?:string|null){
  const file=await this.package(id);if(file)return file;
  const pending=await this.db.query(`SELECT 1 WHERE
   EXISTS(SELECT 1 FROM sync_books WHERE book_id=? AND (package_path IS NOT NULL OR registration_complete=1))
   OR EXISTS(SELECT 1 FROM sync_book_aliases m JOIN articles a ON a.id=m.item_id WHERE m.book_id=?)
   OR EXISTS(SELECT 1 FROM sync_book_stage WHERE book_id=?)
   OR EXISTS(SELECT 1 FROM sync_book_parts WHERE book_id=?)
   OR EXISTS(SELECT 1 FROM articles a JOIN channels c ON c.id=a.channel_id
    WHERE a.link=? OR (c.url=? AND c.url!='https://watchrss.local/import-content'))`,
  [id,id,id,id,sourceUrl??null,sourceUrl??null]);
  if(pending.length)throw Error('cloud_book_package_changed');
 }
 async manifests(){
  await this.capture();
  const rows=await this.rows(`SELECT book_id,package_path,package_sha256,package_bytes,registration_complete,
   CASE WHEN length(CAST(state_json AS BLOB))<=32768 THEN state_json END AS state_json FROM sync_books ORDER BY book_id`);
  const out:(BookState&{contentAvailable:boolean})[]=[];
  for(const row of rows){
   if(row.state_json===null)row.state_json=await readSyncSqlText(this.db,'SELECT state_json AS value FROM sync_books WHERE book_id=?',[row.book_id]);
   let contentAvailable=false;
   if(row.package_path&&row.package_sha256&&num(row.registration_complete)===1){
    const stat=await this.ports.files.stat(str(row.package_path));
    contentAvailable=stat.exists&&stat.size===num(row.package_bytes);
   }
   out.push({...this.state(row),contentAvailable});
  }
  return out;
 }
 private async guarded<T>(action:(revision:number)=>Promise<T>):Promise<T>{for(let attempt=0;attempt<3;attempt++){const revision=await libraryRevision(this.db);try{return await action(revision);}catch(error){if(await libraryRevision(this.db)===revision)throw error;}}throw Error('book_changed_repeatedly');}
 async merge(remote:BookState,check?:SqlCancellationCheck):Promise<number>{return this.work('book-state-merge',()=>this.mergeValue(remote,check));}
 async mergeBatch(incoming:readonly BookState[],check?:SqlCancellationCheck,options?:{validated?:boolean}):Promise<number>{
  if(!incoming.length)return 0;
  return this.work('book-state-merge',()=>this.mergeBatchValue(incoming,check,options));
 }
 /** Callers keep the legacy domain until every local original has an
  * immutable package. Legacy registration may hydrate an unbounded chapter. */
 async binaryReady():Promise<boolean>{
  const pending=await this.db.query(`SELECT 1 FROM articles a JOIN channels c ON c.id=a.channel_id
   WHERE (c.url LIKE 'https://watchrss.local/import-txt-novel/%' OR c.url LIKE 'https://watchrss.local/import-epub/%'
    OR a.link LIKE 'https://watchrss.local/import-content/txt/%')
   AND NOT EXISTS(SELECT 1 FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id
    WHERE m.item_id=a.id AND b.registration_complete=1) LIMIT 1`);
  return !pending.length;
 }
 private commitBinary(boundary:ReceiptBoundary,statements:Statement[]):Promise<void>{
  boundary.check?.();
  return boundary.transaction?.(statements)??this.db.transaction(statements);
 }
 async mergeBinaryState(remote:BookState,boundary:ReceiptBoundary,received:Statement):Promise<void>{
  const state=await validateBook(remote,this.ports.sha256);
  await this.guarded(async revision=>{
   const previous=await this.record(state.bookId),old=previous?this.state(previous):undefined,next=mergeBook(old,state);
   const changed=!old||!sameBookJson(old,next);
   const replace=old&&compareLifecycleTokens(next.lifecycle,old.lifecycle)>0;
   const writes:Statement[]=changed?[this.statement(next,boundary.json?.(next)),...(next.lifecycle?[this.lifecycleStatement(next)]:[]),
    ...(replace?[{sql:'DELETE FROM sync_book_delete_members WHERE book_id=?',params:[next.bookId]},
     {sql:'UPDATE sync_books SET registration_complete=0 WHERE book_id=?',params:[next.bookId]}]:[]),
    {sql:"UPDATE channels SET title=? WHERE title IS NOT ? AND url!='https://watchrss.local/import-content' AND url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?)",params:[next.title,next.title,next.bookId]},
    {sql:"UPDATE articles SET title=? WHERE title IS NOT ? AND id IN(SELECT item_id FROM sync_book_aliases WHERE book_id=? AND channel_url='https://watchrss.local/import-content')",params:[next.title,next.title,next.bookId]}]:[];
   const deletion=await this.deletionStatements(next,boundary);
   const outcome=compareLifecycleTokens(old?.lifecycle,state.lifecycle)>0?'retainedLocal':changed?'merged':'alreadyPresent';
   await this.commitBinary(boundary,[revisionGuard(revision),...boundary.before,...writes,...deletion.members,...deletion.effects,
    ...this.displayReceiptStatements(next.bookId),received,...boundary.after(outcome)]);
  });
 }
 /** Keep the snapshot in SQLite so installation can record the actual surviving
  * titles in the same transaction. Older snapshots still hold a JSON array. */
 private displayReceiptStatements(id:string):Statement[]{
  return [
   {sql:'DELETE FROM sync_book_display_titles WHERE book_id=?',params:[id]},
   {sql:"INSERT INTO sync_book_display(book_id,projection) VALUES(?,'[]') ON CONFLICT(book_id) DO UPDATE SET projection=excluded.projection",params:[id]},
   {sql:`INSERT INTO sync_book_display_titles(book_id,key,title) SELECT ?,key,title FROM (${this.displayProjectionSql()})`,params:[id,id]},
   {sql:'DELETE FROM sync_book_display_dirty WHERE book_id=?',params:[id]},
  ];
 }
 private async mergeValue(remote:BookState,check?:SqlCancellationCheck):Promise<number>{await validateBook(remote,this.ports.sha256);return this.guarded(async revision=>{const previous=await this.record(remote.bookId),old=previous?this.state(previous):undefined,next=mergeBook(old,remote);let changed=0;if(!old||canonical(old)!==canonical(next)){await cancellableSql(this.db,check).transaction([revisionGuard(revision),this.statement(next),...(next.lifecycle?[this.lifecycleStatement(next)]:[]),...(old&&compareLifecycleTokens(next.lifecycle,old.lifecycle)>0?[{sql:'DELETE FROM sync_book_delete_members WHERE book_id=?',params:[next.bookId]},{sql:'UPDATE sync_books SET registration_complete=0 WHERE book_id=?',params:[next.bookId]}]:[]),{sql:"UPDATE channels SET title=? WHERE title IS NOT ? AND url!='https://watchrss.local/import-content' AND url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?)",params:[next.title,next.title,next.bookId]},{sql:"UPDATE articles SET title=? WHERE title IS NOT ? AND id IN(SELECT item_id FROM sync_book_aliases WHERE book_id=? AND channel_url='https://watchrss.local/import-content')",params:[next.title,next.title,next.bookId]}]);changed++;await this.rememberDisplay(next.bookId,check);}return changed+await this.applyDeletions(next,check);});}
 private async mergeBatchValue(incoming:readonly BookState[],check?:SqlCancellationCheck,options?:{validated?:boolean}):Promise<number>{
  if(!options?.validated)for(const remote of incoming)await validateBook(remote,this.ports.sha256);
  const db=cancellableSql(this.db,check);
  const {changed,toDelete}=await this.guarded(async revision=>{
   const existing=new Map<string,BookState>();
   const ids=[...new Set(incoming.map(s=>s.bookId))];
   for(let at=0;at<ids.length;at+=100){
    const part=ids.slice(at,at+100);
    const rows=await this.rows(`SELECT book_id,CASE WHEN length(CAST(state_json AS BLOB))<=32768 THEN state_json END AS state_json FROM sync_books WHERE book_id IN (${part.map(()=>'?').join(',')})`,part);
    for(const row of rows){
     if(row.state_json===null)row.state_json=await readSyncSqlText(this.db,'SELECT state_json AS value FROM sync_books WHERE book_id=?',[row.book_id]);
     existing.set(str(row.book_id),this.state(row));
    }
   }
   const writes:Statement[]=[];
   const pendingDeletes:{state:BookState;changed:boolean}[]=[];
   let changedCount=0;
   for(const remote of incoming){
    const old=existing.get(remote.bookId),next=mergeBook(old,remote);
    const dirty=!old||canonical(old)!==canonical(next);
    if(dirty){
     existing.set(next.bookId,next);
     writes.push(
      this.statement(next),
      ...(next.lifecycle?[this.lifecycleStatement(next)]:[]),
      ...(old&&compareLifecycleTokens(next.lifecycle,old.lifecycle)>0?[
       {sql:'DELETE FROM sync_book_delete_members WHERE book_id=?',params:[next.bookId]},
       {sql:'UPDATE sync_books SET registration_complete=0 WHERE book_id=?',params:[next.bookId]},
      ]:[]),
      {sql:"UPDATE channels SET title=? WHERE title IS NOT ? AND url!='https://watchrss.local/import-content' AND url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?)",params:[next.title,next.title,next.bookId]},
      {sql:"UPDATE articles SET title=? WHERE title IS NOT ? AND id IN(SELECT item_id FROM sync_book_aliases WHERE book_id=? AND channel_url='https://watchrss.local/import-content')",params:[next.title,next.title,next.bookId]},
      ...this.displayReceiptStatements(next.bookId),
     );
     changedCount++;
    }
    if(next.deleted||next.deletedChapters.length)pendingDeletes.push({state:next,changed:dirty});
   }
   for(let at=0;at<writes.length;at+=400){
    check?.();
    const part=writes.slice(at,at+400);
    await db.transaction(at===0?[revisionGuard(revision),...part]:part);
   }
   return {changed:changedCount,toDelete:pendingDeletes};
  });
  let total=changed;
  for(const item of toDelete){
   check?.();
   if(!item.changed&&!await this.needsDeletionEffects(item.state))continue;
   total+=await this.applyDeletions(item.state,check);
  }
  return total;
 }
 private async needsDeletionEffects(s:BookState):Promise<boolean>{
  if(s.deletedChapters.length){
   const n=num((await this.db.query('SELECT count(*) AS n FROM sync_book_delete_members WHERE book_id=?',[s.bookId]))[0]?.n);
   if(n<s.deletedChapters.length)return true;
  }
  const selected='m.book_id=? AND (?=1 OR EXISTS(SELECT 1 FROM sync_book_delete_members d WHERE d.book_id=m.book_id AND d.chapter_index=m.chapter_index))';
  const params=[s.bookId,s.deleted?1:0];
  if((await this.db.query('SELECT 1 FROM articles WHERE id IN(SELECT m.item_id FROM sync_book_aliases m WHERE '+selected+') LIMIT 1',params)).length)return true;
  if(s.deleted&&(await this.db.query("SELECT 1 FROM channels WHERE url!='https://watchrss.local/import-content' AND url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?) LIMIT 1",[s.bookId])).length)return true;
  if(!s.lifecycle&&(await this.db.query('SELECT 1 FROM sync_book_reading r WHERE r.book_id=? AND (r.favorite_saved=1 OR r.watchLater_saved=1) AND (?=1 OR EXISTS(SELECT 1 FROM sync_book_delete_members d WHERE d.book_id=r.book_id AND d.chapter_index=r.chapter_index)) LIMIT 1',params)).length)return true;
  return false;
 }
 private displayProjectionSql(){return `SELECT DISTINCT CASE WHEN m.channel_url='https://watchrss.local/import-content' THEN 'a:'||a.id ELSE 'c:'||c.id END AS key,CASE WHEN m.channel_url='https://watchrss.local/import-content' THEN a.title ELSE c.title END AS title FROM sync_book_aliases m JOIN articles a ON a.id=m.item_id JOIN channels c ON c.id=a.channel_id WHERE m.book_id=?`;}
 private async rememberDisplay(id:string,check?:SqlCancellationCheck){
  await this.guarded(revision=>cancellableSql(this.db,check).transaction([revisionGuard(revision),...this.displayReceiptStatements(id)]));
 }
 private async captureDisplay(check?:SqlCancellationCheck){
  const dirty=await this.rows(`SELECT b.book_id, d.projection='[]' AS relational FROM sync_books b
   JOIN sync_book_display_dirty x ON x.book_id=b.book_id LEFT JOIN sync_book_display d ON d.book_id=b.book_id
   WHERE b.registration_complete=1 ORDER BY b.book_id`);
  for(const row of dirty){
   const id=str(row.book_id);
   let edit:Row|undefined;
   if(row.relational){
    [edit]=await this.db.query(`SELECT n.title FROM (${this.displayProjectionSql()}) n JOIN sync_book_display_titles p
     ON p.book_id=? AND p.key=n.key WHERE p.title IS NOT n.title ORDER BY n.key DESC LIMIT 1`,[id,id]);
   }else{
    const projection=await readSyncSqlText(this.db,'SELECT projection AS value FROM sync_book_display WHERE book_id=?',[id]);
    const previous=projection?JSON.parse(projection) as Row[]:[];
    if(previous.length){
     const titles=new Map(previous.map(r=>[r.key,r.title]));
     const now=await this.rows(this.displayProjectionSql()+' ORDER BY key',[id]);
     for(const r of now)if(titles.has(r.key)&&titles.get(r.key)!==r.title)edit=r;
    }
   }
   if(edit){
    const stored=await this.record(id);
    if(!stored)continue;
    const old=this.state(stored);
    await this.merge({...old,title:str(edit.title),updatedAt:Math.max((this.ports.now??Date.now)(),old.updatedAt+1),sourceDeviceId:await this.ports.deviceId()},check);
   }else await this.rememberDisplay(id,check);
  }
 }
 private async deletionStatements(s:BookState,boundary?:ReceiptBoundary):Promise<{members:Statement[];effects:Statement[]}>{if(!s.deleted&&!s.deletedChapters.length)return {members:[],effects:[]};const memberStatements:Statement[]=[];
  for(let at=0;at<s.deletedChapters.length;at+=400){
   const part=s.deletedChapters.slice(at,at+400);
   if(boundary){
    // Each chapter index fits six digits. The paged boundary stages these
    // strings instead of sending up to 100,000 bindings in the final request.
    const packed=part.map(index=>String(index).padStart(6,'0')).join('');
    memberStatements.push({sql:`WITH RECURSIVE indices(at) AS (VALUES(1) UNION ALL SELECT at+6 FROM indices WHERE at+6<=?)
     INSERT OR IGNORE INTO sync_book_delete_members(book_id,chapter_index)
     SELECT ?,CAST(substr(?,at,6) AS INTEGER) FROM indices`,params:[packed.length,s.bookId,packed]});
   }else memberStatements.push({sql:'INSERT OR IGNORE INTO sync_book_delete_members(book_id,chapter_index) VALUES '+part.map(()=>'(?,?)').join(','),params:part.flatMap(i=>[s.bookId,i])});
  }
  const selected='m.book_id=? AND (?=1 OR EXISTS(SELECT 1 FROM sync_book_delete_members d WHERE d.book_id=m.book_id AND d.chapter_index=m.chapter_index))',params=[s.bookId,s.deleted?1:0],clock=Math.max(1,s.deletionClock,s.deletedAt),source=s.sourceDeviceId||await this.ports.deviceId();
  const statements:Statement[]=[{sql:'UPDATE sync_book_context SET remote=1 WHERE id=1'},
   {sql:'INSERT INTO sync_article_deletions(article_id,url,changed_at,source_device_id,source_order) SELECT m.article_id,m.url,?,?,? FROM sync_book_aliases m WHERE '+selected+' AND m.wire_identity=1 ON CONFLICT(article_id) DO UPDATE SET changed_at=max(changed_at,excluded.changed_at),source_device_id=excluded.source_device_id,source_order=excluded.source_order',params:[clock,source,boundary?.sourceOrder?.(source)??deviceOrder(source),...params]},
   {sql:'DELETE FROM articles WHERE id IN(SELECT m.item_id FROM sync_book_aliases m WHERE '+selected+')',params},
   ...(s.deleted?[{sql:"INSERT INTO sync_source_states(url,source_device_id,title,description,site_url,image_url,created_at,updated_at,sort_order,is_pinned,deleted,deleted_at) SELECT c.url,?,c.title,COALESCE(c.description,''),NULL,c.image_url,c.created_at,?,-c.sort_order,c.is_pinned,1,? FROM channels c WHERE c.url!='https://watchrss.local/import-content' AND c.url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?) ON CONFLICT(url) DO UPDATE SET deleted=1,deleted_at=max(deleted_at,excluded.deleted_at),updated_at=max(updated_at,excluded.updated_at),source_device_id=excluded.source_device_id",params:[source,clock,clock,s.bookId]},
    {sql:"DELETE FROM channels WHERE url!='https://watchrss.local/import-content' AND NOT EXISTS(SELECT 1 FROM articles a WHERE a.channel_id=channels.id) AND url IN(SELECT channel_url FROM sync_book_aliases WHERE book_id=?)",params:[s.bookId]}]:[]),
   {sql:'UPDATE sync_book_context SET remote=0 WHERE id=1'}];
  return {members:memberStatements,effects:statements};
 }
 private async applyDeletions(s:BookState,check?:SqlCancellationCheck):Promise<number>{
  if(!s.deleted&&!s.deletedChapters.length)return 0;
  const {members,effects:statements}=await this.deletionStatements(s);
  const db=cancellableSql(this.db,check);if(members.length)await db.transaction(members);
  if(!db.transactionChanges)throw Error('Book deletion requires committed counts');const n=await db.transactionChanges(statements.map(x=>({...x,sql:onlyChangedSql(x.sql)})));let readingChanges=0;const deleted=new Set(s.deletedChapters);const affected=(await querySyncKeysetPages(this.db,'SELECT state_json,chapter_index FROM sync_book_reading WHERE book_id=? AND chapter_index>? ORDER BY chapter_index',[s.bookId],{key:'chapter_index'})).filter(r=>s.deleted||deleted.has(num(r.chapter_index))).map(r=>JSON.parse(str(r.state_json)) as BookReading);for(let at=0;at<affected.length;at+=100)readingChanges+=await this.mergeReadingBatch(affected.slice(at,at+100),{check});return n[2]!+(s.deleted?n[4]!:0)+readingChanges;
 }
 /** Consume only the exact witnessed keys; a concurrent new deletion remains pending. */
 async capture(check?:SqlCancellationCheck){const db=cancellableSql(this.db,check);const groups=new Map<string,Row[]>();for(const r of await this.rows('SELECT * FROM sync_book_events ORDER BY book_id,chapter_index')){const list=groups.get(str(r.book_id))??[];list.push(r);groups.set(str(r.book_id),list);}for(const [id,events]of groups)await this.guarded(async revision=>{const row=await this.record(id);if(!row)return;const old=this.state(row),current=events.filter(e=>!old.lifecycle||num(e.changed_at)>old.lifecycle.startedAt),whole=current.some(e=>num(e.chapter_index)===0),next={...old,deleted:old.deleted||whole,deletedChapters:[...new Set([...old.deletedChapters,...current.map(e=>num(e.chapter_index)).filter(n=>n>0)])].sort((a,b)=>a-b),deletionClock:current.reduce((at,e)=>Math.max(at,num(e.changed_at)),old.deletionClock),deletedAt:whole?current.reduce((at,e)=>Math.max(at,num(e.changed_at)),old.deletedAt):old.deletedAt};const consume=events.map(e=>({sql:'DELETE FROM sync_book_events WHERE book_id=? AND chapter_index=? AND changed_at<=?',params:[id,e.chapter_index,e.changed_at]}));for(let at=0;at<consume.length;at+=900)await db.transaction([...(at===0?[revisionGuard(revision),this.statement(next)]:[]),...consume.slice(at,at+900)]);await this.applyDeletions(next,check);});await this.captureDisplay(check);}
 /** Freeze only an original continuous directory with proven body availability.
  * A matching peer state supplies a missing-tail check during legacy migration. */
 async registerLocal(expected:readonly BookState[]=[],check?:SqlCancellationCheck){return this.work('book-register',async()=>{const at=Date.now();try{return await this.registerLocalImpl(expected,check);}finally{this.ports.profile?.("books.register",Date.now()-at);}});}
 private async registerLocalImpl(expected:readonly BookState[],check?:SqlCancellationCheck){const db=cancellableSql(this.db,check);check?.();await this.capture(check);check?.();
  const key='previewguard-v1:'+canonical(expected.map(b=>[b.bookId,b.sourceUrl??'',b.chapterCount]).sort((a,b)=>String(a[0])<String(b[0])?-1:1)),revision=await libraryRevision(this.db),cached=(await this.db.query('SELECT revision FROM sync_book_registration_cache WHERE cache_key=?',[key]))[0];
  if(cached&&num(cached.revision)===revision){await this.captureReading();return;}
  let cacheable=true;const rows=await this.rows(`SELECT a.id,a.title,a.link,a.dedup_key,a.fetched_at,a.content IS NOT NULL AS has_content,COALESCE(a.description,'') AS excerpt,e.content_hash,ch.url AS channel_url,ch.title AS channel_title,
 (SELECT article_id FROM sync_article_ids WHERE item_id=a.id) AS article_id,c.item_id AS body_item
 FROM articles a JOIN channels ch ON ch.id=a.channel_id LEFT JOIN article_sync_content c ON c.item_id=a.id LEFT JOIN article_sync_encoding_cache e ON e.item_id=a.id
 WHERE (NOT EXISTS(SELECT 1 FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE m.item_id=a.id AND b.registration_complete=1) OR (a.description IS NOT NULL AND a.description!='')) AND (ch.url LIKE 'https://watchrss.local/import-txt-novel/%' OR ch.url LIKE 'https://watchrss.local/import-epub/%' OR a.link LIKE 'https://watchrss.local/import-content/txt/%') ORDER BY ch.url,a.link,a.id`);
  const groups=new Map<string,Row[]>();for(const r of rows){const url=str(r.link);if(!isBookUrl(url))continue;const group=url.startsWith('https://watchrss.local/import-content/txt/')?url:str(r.channel_url);const list=groups.get(group)??[];list.push(r);groups.set(group,list);}
  for(const [source,rows]of groups){check?.();try{const sourceRevision=await libraryRevision(this.db);const existing=await this.rows('SELECT DISTINCT b.* FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id WHERE (m.channel_url=? OR m.url=?) ORDER BY b.book_id',[source,source]),polluted:string[]=[];
    let blocked=false;for(const b of existing){if(await this.knownPreviewPackage(b,rows))polluted.push(str(b.book_id));else if(num(b.registration_complete)===1)blocked=true;}if(blocked)continue;
    if(polluted.length){await db.transaction([revisionGuard(sourceRevision),...polluted.map(id=>({sql:'UPDATE sync_books SET registration_complete=0 WHERE book_id=?',params:[id]}))]);this.ports.warn?.('book_known_preview_pending_body');}
    const single=source.startsWith('https://watchrss.local/import-content/txt/');const {rows:ordered,ordinals:indices}=await orderLegacyChapters(rows,check,{yieldTurn:async()=>{await this.db.query('SELECT 1');}});
    if(!single){const start=indices[0]!;if(![0,1].includes(start)||!indices.every((x,i)=>x===start+i))throw Error('incomplete_directory');}else if(ordered.length!==1)throw Error('ambiguous_single_text');
    const peer=expected.find(b=>b.sourceUrl===source&&!polluted.includes(b.bookId));const urls=new Set(ordered.map(r=>str(r.link)));const knownDeleted=await this.rows('SELECT url FROM sync_article_deletions WHERE url LIKE ? ORDER BY url',[source+'/chapter/%']);if(knownDeleted.some(r=>!urls.has(str(r.url))))throw Error('missing_original_deleted_chapter');if(peer&&peer.chapterCount!==ordered.length)throw Error('incomplete_directory');
    const header:BookPackageHeader={format:'watchrss-book',version:1,title:single?str(ordered[0]!.title):str(ordered[0]!.channel_title),chapterCount:ordered.length,sourceUrl:source,kind:source.includes('import-epub')?'epub':'txt'},hashes:string[]=[],mappings:{row:Row;id:string;url:string}[]=[];
    const store=this;async function* chapters(){for(let i=0;i<ordered.length;i++){check?.();const r=ordered[i]!,itemId=num(r.id);let text:string|null=null,html:string|null=null;if(r.body_item!=null){text=await readSyncSqlText(store.db,'SELECT content_text AS value FROM article_sync_content WHERE item_id=?',[itemId]);html=await readSyncSqlText(store.db,'SELECT content_html AS value FROM article_sync_content WHERE item_id=?',[itemId]);}else if(r.has_content){text=await readSyncSqlText(store.db,'SELECT content AS value FROM articles WHERE id=?',[itemId]);if(text&&/<\s*(?:p|div|html|br|article)\b/i.test(text.slice(0,4096)))throw Error('missing_authoritative_plain_text');}if(text===null)throw Error('missing_original_body');const marker=importedTextFileName(text)!==null;text=await store.ports.text.hydrate(text);html=html===null?null:await store.ports.text.hydrate(html);
      const digestMatches=await matchingBodyDigest(text,html,str(r.content_hash),store.ports.sha256);
      if(!authoritativeBody({fileImport:true,text,excerpt:str(r.excerpt),bodyEvidence:r.body_item!=null||marker,digestMatches}))throw Error('book_body_pending');const c:BookChapter={chapterIndex:i+1,title:str(r.title),contentText:text,contentHtml:html,url:str(r.link)};hashes.push(await chapterHash(i+1,c.title,c.contentText,store.ports.sha256));mappings.push({row:r,id:r.article_id?str(r.article_id):await store.ports.stableId(c.url),url:c.url});yield c;}}
    const temp=await this.ports.files.write(bookPackageLines(header,chapters()),BOOK_MAX_PACKAGE_BYTES);
    try{check?.();const fingerprint=await bookFingerprint(hashes,this.ports.sha256),id=await bookId(fingerprint,this.ports.sha256);if(peer&&peer.bookId!==id)throw Error('original_fingerprint_mismatch');const previous=await this.record(id),old=previous?this.state(previous):undefined;const state:BookState={bookId:id,fingerprint,title:header.title,chapterCount:ordered.length,deletedChapters:[],deletionClock:0,deleted:false,deletedAt:0,updatedAt:ordered.reduce((at,r)=>Math.max(at,num(r.fetched_at)),0),sourceDeviceId:await this.ports.deviceId(),sourceUrl:source,kind:header.kind};const next=mergeBook(old,state);if(await libraryRevision(this.db)!==sourceRevision)throw Error('book_changed_during_registration');const published=await this.package(id)??await this.ports.files.publish(temp,id);
     const statements:Statement[]=[revisionGuard(sourceRevision),this.statement(next),{sql:'UPDATE sync_books SET package_path=?,package_sha256=?,package_bytes=? WHERE book_id=?',params:[published.path,published.sha256,published.size,id]}];
     for(let i=0;i<mappings.length;i++){const m=mappings[i]!;statements.push({sql:'INSERT OR IGNORE INTO sync_book_chapters(book_id,chapter_index,article_id,item_id,url,chapter_hash) VALUES(?,?,?,(SELECT id FROM articles WHERE id=?),?,?)',params:[id,i+1,m.id,m.row.id,m.url,hashes[i]!]},{sql:'INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url) VALUES(?,?,?,(SELECT id FROM articles WHERE id=?),?,?) ON CONFLICT(book_id,chapter_index,article_id) DO UPDATE SET item_id=excluded.item_id',params:[id,i+1,m.id,m.row.id,m.url,str(m.row.channel_url)]});}
     for(let at=0;at<statements.length;at+=1000){check?.();await db.transaction(statements.slice(at,at+1000));}check?.();await db.transaction([{sql:'UPDATE sync_books SET registration_complete=1 WHERE book_id=?',params:[id]}]);await this.rememberDisplay(id,check);await this.applyDeletions(this.state((await this.record(id))!),check);
    }finally{await this.ports.files.remove(temp.path);}
   }catch(error){check?.();if(!['incomplete_directory','missing_original_deleted_chapter','missing_authoritative_plain_text','ambiguous_single_text','original_fingerprint_mismatch'].includes(error instanceof Error?error.message:String(error)))cacheable=false;this.ports.warn?.(error instanceof Error&&error.message==='book_body_pending'?'book_body_pending':'book_legacy_original_incomplete');}}
  check?.();await this.captureReading();check?.();
  if(cacheable&&await libraryRevision(this.db)===revision)await this.db.execute('INSERT INTO sync_book_registration_cache SELECT ?,? WHERE (SELECT revision FROM sync_library_revision WHERE id=1)=? ON CONFLICT(cache_key) DO UPDATE SET revision=excluded.revision WHERE revision IS NOT excluded.revision',[key,revision,revision]);
 }
 /** Only a preview AND a conflicting original digest proves pollution. A short chapter alone proves nothing.
  * Quarantine preserves immutable bytes/state. A later full body gets a NEW identity. */
 private async knownPreviewPackage(book:Row,rows:Row[]):Promise<boolean>{
  if(!book.package_path)return false;const info={path:str(book.package_path)},stat=await this.ports.files.stat(info.path);if(!stat.exists||stat.size!==num(book.package_bytes))return false;
  if(!rows.some(r=>str(r.excerpt)&&/^[a-f0-9]{64}$/.test(str(r.content_hash))))return false;
  // Reading/save revisions must not rescan a large immutable package. The proof
  // depends only on immutable package bytes and original digest/preview inputs.
  const key='previewguard-proof:'+str(book.package_sha256)+':'+await this.ports.sha256(encodeUtf8(canonical(rows.map(r=>[r.link,r.excerpt,r.content_hash??null])),'question'));
  const cached=(await this.db.query('SELECT revision FROM sync_book_registration_cache WHERE cache_key=?',[key]))[0];if(cached)return num(cached.revision)===1;
  const byUrl=new Map(rows.map(r=>[str(r.link),r]));let preview=false;
  try{let header=true;for await(const line of this.ports.files.lines(info.path)){if(header){header=false;continue;}if(!line.trim())continue;const c=JSON.parse(line) as BookChapter,r=byUrl.get(c.url);if(!r)return false;
   if(previewEquivalent(c.contentText,str(r.excerpt))&&/^[a-f0-9]{64}$/.test(str(r.content_hash))&&!await matchingBodyDigest(c.contentText,c.contentHtml,str(r.content_hash),this.ports.sha256))preview=true;
  }}catch(_){return false;}await this.db.execute('INSERT INTO sync_book_registration_cache(cache_key,revision) VALUES(?,?) ON CONFLICT(cache_key) DO UPDATE SET revision=excluded.revision',[key,preview?1:0]);return preview;
 }
 async captureReading(check?:SqlCancellationCheck){return this.work('book-capture-reading',async()=>{const at=Date.now();try{return await this.captureReadingImpl(check);}finally{this.ports.profile?.("books.captureReading",Date.now()-at);}});}
 private async captureReadingImpl(check?:SqlCancellationCheck){const db=cancellableSql(this.db,check);
  if((await this.db.query('SELECT 1 FROM sync_book_events LIMIT 1')).length)await this.capture();
  for(;;){if(!(await this.db.query('SELECT 1 FROM sync_book_reading_dirty LIMIT 1')).length)return;
   await this.guarded(async revision=>{
    const dirty=await this.db.query('SELECT item_id,revision FROM sync_book_reading_dirty ORDER BY item_id LIMIT 100');if(!dirty.length)return;
    const items=dirty.map(r=>num(r.item_id)),marks=items.map(()=>'?').join(','),old=new Map((await this.rows('SELECT DISTINCT r.* FROM sync_book_aliases m JOIN sync_book_reading r ON r.book_id=m.book_id AND r.chapter_index=m.chapter_index WHERE m.item_id IN('+marks+')',items)).map(r=>[str(r.book_id)+':'+num(r.chapter_index),JSON.parse(str(r.state_json)) as BookReading]));const device=await this.ports.deviceId();
  const rows=await this.rows(`SELECT m.book_id,m.chapter_index,m.item_id,a.is_read,COALESCE(r.progress,a.reading_progress,0) AS progress,COALESCE(r.changed_at,0) AS clock,COALESCE(r.position_bytes,0) AS position,COALESCE(r.position_hash,'') AS hash
  FROM sync_book_aliases m JOIN sync_books b ON b.book_id=m.book_id JOIN articles a ON a.id=m.item_id LEFT JOIN article_reading_state r ON r.article_id=a.id WHERE b.registration_complete=1 AND m.item_id IN(${marks}) ORDER BY m.book_id,m.chapter_index,m.item_id`,items);
  const saves=new Map<string,{saved:boolean;clock:number;order:number;source:string}>();const put=(id:number,type:string,saved:boolean,clock:number,order:number,source:string)=>{const key=id+':'+type,old=saves.get(key);if(!old||clock>old.clock||clock===old.clock&&(source>old.source||source===old.source&&(saved?0:1)>(old.saved?0:1)))saves.set(key,{saved,clock,order,source});};
  for(const r of await this.rows('SELECT s.* FROM article_saved_states s WHERE s.article_id IN('+marks+') ORDER BY s.article_id,s.save_type',items))put(num(r.article_id),str(r.save_type),!!num(r.saved),num(r.changed_at),-num(r.sort_order),device);
  for(const r of await this.rows('SELECT s.* FROM sync_saved_states s WHERE s.item_id IN('+marks+') ORDER BY s.article_id,s.save_type',items)){const key=num(r.item_id)+':'+str(r.save_type),previous=saves.get(key);if(!previous||num(r.changed_at)>=previous.clock)saves.set(key,{saved:!!num(r.saved),clock:num(r.changed_at),order:num(r.sort_order),source:str(r.source_device_id)||device});}
  const candidates=new Map<string,BookReading>();for(const r of rows){const key=str(r.book_id)+':'+num(r.chapter_index),before=old.get(key);const value:BookReading={bookId:str(r.book_id),chapterIndex:num(r.chapter_index),isRead:!!num(r.is_read),readingProgress:Math.floor(num(r.progress)*1e6+.5)/1e6,readingPositionBytes:num(r.position),readingPositionContentHash:str(r.hash),readingPositionChangedAt:num(r.clock),sourceDeviceId:device};
   if(before&&['isRead','readingProgress','readingPositionBytes','readingPositionContentHash','readingPositionChangedAt'].every(k=>(before as unknown as Row)[k]===(value as unknown as Row)[k]))value.sourceDeviceId=before.sourceDeviceId;
   for(const prefix of ['favorite','watchLater'] as const){const state=saves.get(num(r.item_id)+':'+prefix);if(state&&(state.saved||state.clock>0)){value[`${prefix}Saved`]=state.saved;value[`${prefix}ChangedAt`]=state.clock;value[`${prefix}SortOrder`]=state.order;value[`${prefix}SourceDeviceId`]=state.source;if(before&&before[`${prefix}Saved`]===state.saved&&before[`${prefix}ChangedAt`]===state.clock&&before[`${prefix}SortOrder`]===state.order)value[`${prefix}SourceDeviceId`]=before[`${prefix}SourceDeviceId`]??before.sourceDeviceId;}}
   if(bookInteracted(value))candidates.set(key,mergeBookReading(candidates.get(key),value));}
  const changed:BookReading[]=[];for(const [key,value]of candidates){const merged=mergeBookReading(old.get(key),value);if(canonical(merged)!==canonical(old.get(key)??null))changed.push(merged);}for(let at=0;at<changed.length;at+=100){const expected=at===0?revision:await libraryRevision(this.db);
   if(at>0){const current=new Map((await this.db.query('SELECT item_id,revision FROM sync_book_reading_dirty WHERE item_id IN('+marks+')',items)).map(r=>[num(r.item_id),num(r.revision)]));if(dirty.some(r=>current.get(num(r.item_id))!==num(r.revision)))throw Error('book_reading_capture_changed');}
   await this.mergeReadingBatch(changed.slice(at,at+100),{capture:false,expectedRevision:expected,check});}
  await db.transaction([revisionGuard(changed.length?await libraryRevision(this.db):revision),...dirty.map(r=>({sql:'DELETE FROM sync_book_reading_dirty WHERE item_id=? AND revision=?',params:[r.item_id,r.revision]}))]);
   });
  }
 }
 async readingStates(capture=true){
  if(capture)await this.captureReading();
  const rows=await this.rows(`SELECT r.book_id,r.chapter_index,CASE WHEN length(CAST(r.state_json AS BLOB))<=32768 THEN r.state_json END AS state_json
   FROM sync_book_reading r LEFT JOIN sync_books b ON b.book_id=r.book_id WHERE b.book_id IS NULL OR r.chapter_index<=b.chapter_count ORDER BY r.book_id,r.chapter_index`);
  return this.readReadingStates(rows);
 }
 async mergeReading(remote:BookReading):Promise<number>{return this.mergeReadingBatch([remote]);}
 /** One durable page; clocks are merged before projecting each affected book once. */
 async mergeReadingBatch(incoming:readonly BookReading[],options:{capture?:boolean;expectedRevision?:number;guards?:readonly Statement[];boundary?:ReceiptBoundary;check?:SqlCancellationCheck}={}):Promise<number>{return this.work('book-reading-batch',()=>this.mergeReadingBatchValue(incoming,options));}
 private async mergeReadingBatchValue(incoming:readonly BookReading[],options:{capture?:boolean;expectedRevision?:number;guards?:readonly Statement[];boundary?:ReceiptBoundary;check?:SqlCancellationCheck}={}):Promise<number>{
  const db=cancellableSql(this.db,options.check);
  for(const value of incoming)validateBookReading(value);if(!incoming.length)return 0;if(incoming.length>100)throw Error('book_reading_batch_too_large');
  if(options.capture!==false)await this.captureReading(options.check);
  for(let attempt=0;attempt<3;attempt++){const revision=options.expectedRevision??await libraryRevision(this.db);try{
   if(options.expectedRevision!==undefined&&await libraryRevision(this.db)!==revision)throw Error('book_reading_capture_changed');
   const boundary=options.boundary,ids=[...new Set(incoming.map(r=>r.bookId))];
   const books=new Map((await this.rows(`SELECT book_id,chapter_count FROM sync_books WHERE book_id IN (${ids.map(()=>'?').join(',')}) ORDER BY book_id`,ids))
    .map(row=>[str(row.book_id),{chapterCount:num(row.chapter_count),deleted:false,lifecycle:false}]));
   const clauses=incoming.map(()=>'(book_id=? AND chapter_index=?)').join(' OR ');
   const chapters=incoming.flatMap(r=>[r.bookId,r.chapterIndex]);
   const rows=await this.rows(`SELECT book_id,chapter_index,CASE WHEN length(CAST(state_json AS BLOB))<=32768 THEN state_json END AS state_json
    FROM sync_book_reading WHERE `+clauses+' ORDER BY book_id,chapter_index',chapters);
   const deleted=new Set<string>();
   for(const [id,book] of books){
    const state=await readStoredBookState(db,id);
    book.deleted=!!state?.deleted;
    book.lifecycle=!!bookStateObject(state?.lifecycle);
    if(!book.lifecycle&&!book.deleted){
     const raw=state?.deletedChapters;
     const values=Array.isArray(raw)?raw:raw==null?[]:typeof raw==='object'?Object.values(raw):[raw];
     const pending=new Set(incoming.filter(r=>r.bookId===id).map(r=>r.chapterIndex));
     for(const value of values){
      const chapter=value===true?1:value;
      if(typeof chapter==='number'&&pending.has(chapter))deleted.add(id+':'+chapter);
     }
    }
   }
   const before=new Map((await this.readReadingStates(rows)).map(state=>[state.bookId+':'+state.chapterIndex,state] as const)),merged=new Map(before);
   for(const remote of incoming){const book=books.get(remote.bookId);if(book&&remote.chapterIndex>book.chapterCount)throw Error('book_chapter_out_of_range');const key=remote.bookId+':'+remote.chapterIndex,old=merged.get(key);if(!old&&!bookInteracted(remote))continue;const next=mergeBookReading(old,remote);if(book&&!book.lifecycle&&(book.deleted||deleted.has(key)))for(const p of ['favorite','watchLater'] as const)if(next[`${p}Saved`]!==undefined)next[`${p}Saved`]=false;merged.set(key,next);}
   const statements:Statement[]=[],affected=new Map<string,number[]>();
   for(const [key,next]of merged){
    const previous=before.get(key);
    if(boundary?sameBookJson(next,previous):canonical(next)===canonical(previous??null))continue;
    const indices=affected.get(next.bookId)??[];
    indices.push(next.chapterIndex);affected.set(next.bookId,indices);
    const cols=['book_id','chapter_index','state_json','is_read','progress','clock','position','hash','source',...['favorite','watchLater'].flatMap(p=>[p+'_saved',p+'_clock',p+'_order',p+'_source',p+'_source_order'])],values:unknown[]=[next.bookId,next.chapterIndex,boundary?.json?.(next)??canonical(next),next.isRead?1:0,Math.fround(next.readingProgress),next.readingPositionChangedAt,next.readingPositionBytes,next.readingPositionContentHash,next.sourceDeviceId];
    for(const p of ['favorite','watchLater'] as const){const source=next[`${p}SourceDeviceId`]??next.sourceDeviceId;values.push(next[`${p}Saved`]===undefined?null:next[`${p}Saved`]?1:0,next[`${p}ChangedAt`]??null,next[`${p}SortOrder`]??null,next[`${p}Saved`]===undefined?null:source,next[`${p}Saved`]===undefined?null:boundary?.sourceOrder?.(source)??deviceOrder(source));}
    statements.push({sql:'INSERT INTO sync_book_reading('+cols.join(',')+') VALUES('+cols.map(()=>'?').join(',')+') ON CONFLICT(book_id,chapter_index) DO UPDATE SET '+cols.slice(2).map(c=>c+'=excluded.'+c).join(',')+' WHERE state_json IS NOT excluded.state_json',params:values});
   }
   const guards=[...(boundary?.before??[]),...(options.guards??[])];
   if(!affected.size){
    if(boundary)await this.commitBinary(boundary,[revisionGuard(revision),...guards,...boundary.after('alreadyPresent')]);
    else if(guards.length)await db.transaction([revisionGuard(revision),...guards]);
    return 0;
   }if(!db.transactionChanges)throw Error('Book reading requires committed counts');const writes=statements.length;
   for(const [id,indices] of affected)statements.push(...this.projectReadingStatements(id,indices));
   if(boundary){
    await this.commitBinary(boundary,[revisionGuard(revision),...guards,...statements,...boundary.after('merged')]);
    return writes;
   }
   const counts=await db.transactionChanges([revisionGuard(revision),...guards,...statements].map(s=>({...s,sql:onlyChangedSql(s.sql)})));
   return Math.max(counts.slice(1+guards.length,1+guards.length+writes).filter(n=>n>0).length,counts.some(n=>n>0)?1:0);
  }catch(error){if(options.expectedRevision!==undefined||await libraryRevision(this.db)===revision)throw error;}}
  throw Error('book_reading_changed_repeatedly');
 }
 private async legacyChapterLookup(){
  const rows=await querySyncKeysetPages(this.db,`SELECT a.id,a.link,a.channel_id,a.dedup_key,ch.url AS channel_url,(SELECT article_id FROM sync_article_ids WHERE item_id=a.id) AS article_id FROM articles a JOIN channels ch ON ch.id=a.channel_id WHERE (a.link LIKE 'https://watchrss.local/import-%' OR a.link LIKE 'watchrss://import/instance-v1/%') AND a.id>? ORDER BY a.id`);
  return {byUrl:new Map(rows.map(row=>[str(row.link),row])),byId:new Map(rows.map(row=>[num(row.id),row]))};
 }
 private async legacyChapterTarget(id:string,header:BookPackageHeader,chapter:Pick<BookChapter,'url'|'chapterIndex'>,
  mapped:Row|undefined,lookup:Awaited<ReturnType<SqlBookStore['legacyChapterLookup']>>,usedItems:Set<number>,usedUrls:Set<string>){
  const candidate=lookup.byUrl.get(chapter.url);
  const found=mapped?.item_id!=null?lookup.byId.get(num(mapped.item_id)):undefined;
  const old=found&&!usedItems.has(num(found.id))?found:undefined;
  if(old)usedItems.add(num(old.id));
  const root=`https://watchrss.local/import-${header.kind==='epub'?'epub':'txt-novel'}/${id}`;
  const collision=!!candidate&&!old||usedUrls.has(chapter.url);
  const url=old?str(old.link):collision?`${root}/chapter/${chapter.chapterIndex}`:chapter.url;
  usedUrls.add(url);
  const single=header.sourceUrl.startsWith('https://watchrss.local/import-content/txt/');
  return {old,url,single,channel:old?str(old.channel_url):candidate?root:single?'https://watchrss.local/import-content':header.sourceUrl,
   article:mapped?str(mapped.article_id):await bookArticleId(id,chapter.chapterIndex,this.ports.sha256),
   wire:old?.article_id?str(old.article_id):await this.ports.stableId(url)};
 }
 async installPackage(info:BookFileInfo,id:string,checkpoint?:FileCheckpoint,cloud=false,check?:SqlCancellationCheck,deadline?:PublicationDeadline,bodyReceipt:readonly Statement[]=[]):Promise<number>{
  const db=cancellableSql(this.db,check);check?.();await this.capture(check);
  const startRevision=cloud?await libraryRevision(this.db):undefined;
  const existing=await this.record(id),expected=existing?this.state(existing):undefined;
  await checkpoint?.check();if(!/^[a-f0-9]{64}$/.test(id)||!Number.isSafeInteger(info.size)||info.size<1||info.size>BOOK_MAX_PACKAGE_BYTES)throw Error('book_package_identity_or_size');
  const actual=await this.ports.files.hash(info.path);if(actual.size!==info.size||actual.sha256!==info.sha256)throw Error('book_package_changed');
  // Installed metadata certifies these exact bytes. Capture current native
  // clocks once; replaying every stored row cannot add any merge information.
  if(existing?.registration_complete&&existing.package_sha256===info.sha256&&num(existing.package_bytes)===info.size){
   const installed=await this.ports.files.stat(str(existing.package_path));
   const directory=(await this.db.query('SELECT count(*) AS n FROM sync_book_chapters WHERE book_id=?',[id]))[0];
   const missing=(await this.db.query('SELECT 1 FROM sync_book_chapters m LEFT JOIN articles a ON a.id=m.item_id WHERE m.book_id=? AND a.id IS NULL AND NOT EXISTS(SELECT 1 FROM sync_book_delete_members d WHERE d.book_id=m.book_id AND d.chapter_index=m.chapter_index) LIMIT 1',[id])).length;
   if(num(directory?.n)===expected!.chapterCount&&(!missing||expected!.deleted)){
    const path=str(existing.package_path);
    const proof=cloud&&installed.exists?await this.ports.files.hash(path):undefined;
    if(installed.exists&&installed.size===info.size&&(!cloud||proof?.sha256===info.sha256&&proof.size===info.size)){
     await this.captureReading(check);await checkpoint?.check();return 0;
    }
    if(cloud&&deadline&&!expected!.deleted&&path==='books/'+id+'-'+info.sha256+'.jsonl'){
     await checkpoint?.check();deadline.check();
     await this.ports.files.publish(info,id,deadline,proof?.sha256);return 1;
    }
   }
  }
  // Cloud can verify each decoded chapter as it creates the private shadow.
  // Its receipt namespace is separate from older and Bluetooth installs.
  const verified=cloud?undefined:await validateInstall(this.db,this.ports.files,info,id,this.ports.sha256,expected,checkpoint);
  const {binding,header,row,lines}=verified??await openBookInstall(this.db,this.ports.files,info,id,this.ports.sha256,checkpoint,true);
  if(cloud&&expected&&(expected.chapterCount!==header.chapterCount||expected.instanceId!==header.instanceId))throw Error('book_package_invalid');
  const stageKey=cloud?'cloud:'+binding:info.sha256;
  const device=await this.ports.deviceId(),state:BookState=expected??{bookId:id,fingerprint:verified?.fingerprint??'',title:header.title,chapterCount:header.chapterCount,deletedChapters:[],deletionClock:0,deleted:false,deletedAt:0,updatedAt:0,sourceDeviceId:device,sourceUrl:header.sourceUrl,kind:header.kind,...(header.instanceId===undefined?{}:{instanceId:header.instanceId})};
  const validatedIndex=num(row.validated_index);
  const chapterHashes=verified?.chapterHashes??(validatedIndex?await bookValidationRows(this.db,binding):[]).map((r,i)=>{
   if(num(r.chapter_index)!==i+1)throw Error('book_package_invalid');
   return str(r.chapter_hash);
  });
  if(cloud&&chapterHashes.length!==validatedIndex)throw Error('book_package_invalid');
  const mappings=new Map((await querySyncKeysetPages(this.db,'SELECT * FROM sync_book_chapters WHERE book_id=? AND chapter_index>? ORDER BY chapter_index',[id],{key:'chapter_index'})).map(r=>[num(r.chapter_index),r]));
  const revision=startRevision??await libraryRevision(this.db),lookup=await this.legacyChapterLookup();
  const legacyDeletes=new Map((await this.rows('SELECT url,changed_at FROM sync_article_deletions ORDER BY url')).map(r=>[str(r.url),num(r.changed_at)]));
  const resume=num(row.stage_revision)===revision;
  if(!resume)await db.transaction([...(cloud?[revisionGuard(revision)]:[]),{sql:'DELETE FROM sync_book_stage WHERE book_id=? AND package_sha256=?',params:[id,stageKey]},{sql:'UPDATE sync_book_install SET stage_index=0,stage_offset=0,stage_revision=? WHERE binding=?',params:[revision,binding]}]);
  let index=resume?num(row.stage_index):0,stageOffset=resume&&num(row.stage_offset)?num(row.stage_offset):num(row.header_offset),maxDelete=state.deletionClock;const deletionSet=new Set(state.deletedChapters);let staged:Statement[]=[],validation:Statement[]=[],stageBytes=0,pageStart=stageOffset;
  const prior=await querySyncKeysetPages(this.db,'SELECT chapter_index,existing_item,url FROM sync_book_stage WHERE book_id=? AND package_sha256=? AND chapter_index>? ORDER BY chapter_index',[id,stageKey],{key:'chapter_index'});
  const usedItems=new Set(prior.filter(r=>r.existing_item!=null).map(r=>num(r.existing_item))),usedUrls=new Set(prior.map(r=>str(r.url)));
  if(index){const unit='book-stage:'+binding+':'+revision+':'+index;if(!checkpoint?.has(unit))await checkpoint?.commit(unit);}
  const stageText=cloud&&checkpoint?.scope&&this.ports.text.syncStagedText?this.ports.text.storeStagedText:undefined;
  let textDirectoryDirty=false;
  const flushStage=async()=>{
   if(!staged.length)return;
   await checkpoint?.check();
   const progress:Statement={sql:'UPDATE sync_book_install SET stage_index=?,stage_offset=? WHERE binding=?',params:[index,stageOffset,binding]};
   // The body files are durable before this transaction. Commit the chapter
   // hash and its shadow row together so a lost secure reply adopts both.
   const verifiedPrefix:Statement[]=(cloud&&index>validatedIndex)?[{
    sql:'UPDATE sync_book_install SET validated_index=?,validated_offset=? WHERE binding=?',
    params:[index,stageOffset,binding],
   }]:[];
   if(textDirectoryDirty){
    await this.ports.text.syncStagedText!();
    await checkpoint?.check();
   }
   await db.transaction([revisionGuard(revision),...staged,...validation,progress,...verifiedPrefix]);
   textDirectoryDirty=false;
   staged=[];validation=[];stageBytes=0;pageStart=stageOffset;
   const unit='book-stage:'+binding+':'+revision+':'+index;
   if(!checkpoint?.has(unit))await checkpoint?.commit(unit);
   await checkpoint?.check();
  };
  // Small immutable chapter files are covered by the next durable SQL staging
  // page. A crash before that commit rehashes/adopts their deterministic targets;
  // no temporary file or uncommitted row becomes progress. Large files retain
  // piece receipts so a single chapter cannot exhaust a work window.
  const stagedFiles=checkpoint?.scope?{scope:()=>checkpoint.scope!(),has:checkpoint.has,check:checkpoint.check,commit:async()=>{await checkpoint.check();}}:checkpoint;
  for await(const line of lines(stageOffset)){
   await checkpoint?.check();
   const lineBytes=cloud?line.end-stageOffset:encodeUtf8(line.text).length;
   stageOffset=line.end;
   const c=parseBookChapter(line.text,++index);
   if(cloud&&index>header.chapterCount)throw Error('book_package_invalid');
   if(cloud&&index>validatedIndex){
    const digest=await chapterHash(index,c.title,c.contentText,this.ports.sha256);
    chapterHashes.push(digest);
    validation.push(bookValidationRow(binding,index,digest,c.url,stageOffset));
   }
   const {old,url,single,channel,article:bookArticle,wire:wireId}=
    await this.legacyChapterTarget(id,header,c,mappings.get(c.chapterIndex),lookup,usedItems,usedUrls);
   const clock=legacyDeletes.get(c.url)??0;if(clock>(state.lifecycle?.startedAt??state.updatedAt)){deletionSet.add(c.chapterIndex);maxDelete=Math.max(maxDelete,clock);}
   const store=async(text:string|null,key:string)=>{
    if(text===null||text.length<=50000)return text;
    if(stageText&&text.length<=65536){
     textDirectoryDirty=true;
     return stageText(key,text,stagedFiles!);
    }
    return this.ports.text.storeText(key,text,text.length<=65536?stagedFiles:checkpoint);
   };
   const chosen=c.contentHtml?.trim()?c.contentHtml:c.contentText;
   const content=await store(chosen,`${id}-${c.chapterIndex}-content`),html=c.contentHtml===chosen?content:await store(c.contentHtml,`${id}-${c.chapterIndex}-html`),text=c.contentText===chosen?content:await store(c.contentText,`${id}-${c.chapterIndex}-text`);
   staged.push({sql:'INSERT INTO sync_book_stage(book_id,package_sha256,chapter_index,book_article_id,wire_id,url,channel_url,channel_title,title,content,html,text,deleted,existing_item,chapter_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',params:[id,stageKey,c.chapterIndex,bookArticle,wireId,url,channel,single?'导入内容':state.title,bookChapterTitle(c.title),content,html,text,state.deleted||deletionSet.has(c.chapterIndex)?1:0,old?num(old.id):null,chapterHashes[c.chapterIndex-1]!]});
   // A file-backed chapter contributes only its marker and metadata to SQL.
   // Keep the SQL payload small and journal at most 1 MiB of source per page.
   stageBytes+=cloud?4*(c.title.length+url.length+channel.length+(content?.length??0)+(html?.length??0)+(text?.length??0))+1024:lineBytes;
   if(staged.length>=32||stageBytes>=262144||cloud&&stageOffset-pageStart>=1048576)await flushStage();
  }
  await flushStage();
  if(index!==state.chapterCount||cloud&&stageOffset!==info.size)throw Error(cloud?'book_package_invalid':'book_directory_changed');
  const fingerprint=cloud?await verifyBookInstall(header,id,chapterHashes,this.ports.sha256,expected):state.fingerprint;
  if(legacyDeletes.size)for(const r of await bookValidationRows(this.db,binding)){const clock=legacyDeletes.get(str(r.source_url))??0;if(clock>(state.lifecycle?.startedAt??state.updatedAt)){deletionSet.add(num(r.chapter_index));maxDelete=Math.max(maxDelete,clock);}}
  const accepted={...state,fingerprint};
  const next=mergeBook(accepted,{...accepted,deletedChapters:[...deletionSet].sort((a,b)=>a-b),deletionClock:maxDelete});
  if(await libraryRevision(this.db)!==revision)throw Error('book_library_changed_during_staging');
  check?.();deadline?.check();const published=await this.ports.files.publish(info,id,deadline);
  if(cloud)await checkpoint?.check();
  return this.commitLegacyBook(next,expected,published,stageKey,revision,binding,bodyReceipt,check,deadline);
 }

 private async commitLegacyBook(next:BookState,expected:BookState|undefined,published:BookFileInfo,stageKey:string,revision:number,
  binding:string|null,bodyReceipt:readonly Statement[],check?:SqlCancellationCheck,deadline?:PublicationDeadline):Promise<number>{
  const db=cancellableSql(this.db,check);
  const statements=this.packageStatements(next,published,stageKey,revision,binding,[],bodyReceipt);
  if(!db.transactionChanges)throw Error('Book install requires committed counts');
  deadline?.check();
  const counts=await db.transactionChanges(statements.map(statement=>({...statement,sql:onlyChangedSql(statement.sql)})));
  await this.rememberDisplay(next.bookId,check);
  await this.captureReading(check);
  return (!expected||canonical(expected)!==canonical(next)?1:0)+counts[3]!+counts[6]!+
   (counts.slice(12,12+this.projectReadingStatements(next.bookId).length).some(count=>count>0)?1:0)+await this.applyDeletions(next,check);
 }

 /** Import into a job-owned shadow. No package path or chapter is readable
  * until the revision, lifecycle, chapter rows and receipt commit together. */
 async installBinaryPackage(info:BookFileInfo,incoming:Pick<BookState,'bookId'|'fingerprint'|'deleted'|'instanceId'|'lifecycle'>,stageKey:string,
  scan:(visit:((header:BookPackageHeader,chapter:StreamedBookChapter)=>Promise<void>)|undefined)=>Promise<void>,
  publish:()=>Promise<BookFileInfo>,boundary:ReceiptBoundary,restored?:BookState,legacyReceipt?:readonly Statement[]):Promise<number|void>{
  if(!restored)await this.capture();
  const revision=await libraryRevision(this.db),id=incoming.bookId;
  const previous=await this.record(id),current=restored??(previous&&this.state(previous));
  if(!current||current.bookId!==id||current.fingerprint!==incoming.fingerprint||current.instanceId!==incoming.instanceId)throw Error('book_package_identity_or_size');
  const retained=current.deleted||incoming.deleted||compareLifecycleTokens(current.lifecycle,incoming.lifecycle)!==0;
  const installed=restored?undefined:await this.package(id);
  const installedDirectory=installed?(await this.db.query('SELECT count(*) AS count FROM sync_book_chapters WHERE book_id=?',[id]))[0]:undefined;
  if(retained||installed&&num(installedDirectory?.count)===current.chapterCount&&(!legacyReceipt||installed.sha256===info.sha256)){
   await scan(undefined);
   let outcome:'retainedLocal'|'alreadyPresent'='retainedLocal';
   if(!retained&&installed?.sha256===info.sha256){
    const measured=await this.ports.files.hash(installed.path);
    if(measured.size!==info.size||measured.sha256!==info.sha256)throw Error('book_package_changed');
    outcome='alreadyPresent';
   }
   if(legacyReceipt){
    if(outcome!=='alreadyPresent')throw Error('book_request_invalid');
    await this.captureReading(boundary.check);
    return 0;
   }
   await this.commitBinary(boundary,[revisionGuard(revision),...boundary.before,...boundary.after(outcome)]);
   return;
  }
  const key=[id,stageKey];
  await this.db.transaction([revisionGuard(revision),{sql:'DELETE FROM sync_book_stage WHERE book_id=? AND package_sha256=?',params:key}]);
  const deletionSet=new Set(current.deletedChapters);
  let maxDelete=current.deletionClock,staged:Statement[]=[],stagedBytes=0;
  const urls=new Set<string>(),items=new Set<number>();
  const legacyLookup=legacyReceipt?await this.legacyChapterLookup():undefined;
  const flush=async()=>{
   if(!staged.length)return;
   boundary.check?.();
   await this.db.transaction([revisionGuard(revision),...staged]);
   staged=[];stagedBytes=0;if(!legacyLookup){urls.clear();items.clear();}
  };
  await scan(async(header,chapter)=>{
   const chapterIndex=chapter.chapterIndex;
   const mapped=(await this.db.query('SELECT article_id,item_id FROM sync_book_chapters WHERE book_id=? AND chapter_index=?',[id,chapterIndex]))[0];
   const {old,url,single,channel,article,wire}=legacyLookup
    ?await this.legacyChapterTarget(id,header,chapter,mapped,legacyLookup,items,urls)
    :await (async()=>{
     const found=mapped?.item_id==null?undefined:(await this.db.query(`SELECT a.id,a.link,c.url AS channel_url,i.article_id FROM articles a
      JOIN channels c ON c.id=a.channel_id LEFT JOIN sync_article_ids i ON i.item_id=a.id WHERE a.id=?
      AND NOT EXISTS(SELECT 1 FROM sync_book_stage WHERE book_id=? AND package_sha256=? AND existing_item=a.id)`,[mapped.item_id,...key]))[0];
     const old=found&&!items.has(num(found.id))?found:undefined;
     if(old)items.add(num(old.id));
     const candidate=!!(await this.db.query('SELECT 1 FROM articles WHERE link=? LIMIT 1',[chapter.url])).length;
     const repeated=urls.has(chapter.url)||!!(await this.db.query('SELECT 1 FROM sync_book_stage WHERE book_id=? AND package_sha256=? AND url=? LIMIT 1',[...key,chapter.url])).length;
     const collision=candidate&&!old||repeated;
     const root=`https://watchrss.local/import-${header.kind==='epub'?'epub':'txt-novel'}/${id}`;
     const url=old?str(old.link):collision?`${root}/chapter/${chapterIndex}`:chapter.url;
     const single=header.sourceUrl.startsWith('https://watchrss.local/import-content/txt/');
     const channel=old?str(old.channel_url):candidate?root:single?'https://watchrss.local/import-content':header.sourceUrl;
     const article=mapped?str(mapped.article_id):await bookArticleId(id,chapterIndex,this.ports.sha256);
     const wire=old?.article_id?str(old.article_id):await this.ports.stableId(url);
     urls.add(url);
     return {old,url,single,channel,article,wire};
    })();
   if(!restored){
    const clock=num((await this.db.query('SELECT max(changed_at) AS clock FROM sync_article_deletions WHERE url=?',[chapter.url]))[0]?.clock);
    if(clock>(current.lifecycle?.startedAt??current.updatedAt)){deletionSet.add(chapterIndex);maxDelete=Math.max(maxDelete,clock);}
   }
   staged.push({sql:'INSERT INTO sync_book_stage(book_id,package_sha256,chapter_index,book_article_id,wire_id,url,channel_url,channel_title,title,content,html,text,deleted,existing_item,chapter_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    params:[...key,chapterIndex,article,wire,url,channel,single?'导入内容':legacyReceipt?current.title:'',chapter.title,chapter.content,chapter.html,chapter.text,deletionSet.has(chapterIndex)?1:0,old?num(old.id):null,chapter.chapterHash]});
   stagedBytes+=4*(chapter.title.length+url.length+channel.length)+1024;
   if(staged.length>=32||stagedBytes>=262144)await flush();
  });
  await flush();
  const next=mergeBook(current,{...current,deletedChapters:[...deletionSet].sort((a,b)=>a-b),deletionClock:maxDelete});
  boundary.check?.();
  const published=await publish();
  if(legacyReceipt)return this.commitLegacyBook(next,current,published,stageKey,revision,null,legacyReceipt,boundary.check);
  const deletion=await this.deletionStatements(next,boundary);
  boundary.check?.();
  await this.commitBinary(boundary,this.packageStatements(next,published,stageKey,revision,null,boundary.before,
   [...deletion.members,...deletion.effects,...this.displayReceiptStatements(id),...boundary.after('merged')],boundary,restored!==undefined));
 }
 private packageStatements(next:BookState,published:BookFileInfo,stagedSha:string,revision:number,binding:string|null,prefix:readonly Statement[]=[],suffix:readonly Statement[]=[],boundary?:ReceiptBoundary,restore=false):Statement[]{
  const id=next.bookId;
  const key=[id,stagedSha],where='s.book_id=? AND s.package_sha256=?',join='FROM sync_book_stage s LEFT JOIN channels ch ON ch.url=s.channel_url LEFT JOIN articles a ON a.id=s.existing_item OR (s.existing_item IS NULL AND a.channel_id=ch.id AND a.dedup_key=s.wire_id)';
  const channelTitle=boundary?"CASE WHEN s.channel_title='导入内容' THEN s.channel_title ELSE ? END":'s.channel_title';
  const ss:Statement[]=[revisionGuard(revision),...prefix,this.statement(next,boundary?.json?.(next)),{sql:'UPDATE sync_book_context SET remote=1 WHERE id=1'},
   {sql:'DELETE FROM articles WHERE id IN(SELECT m.item_id FROM sync_book_aliases m JOIN sync_book_stage s ON s.book_id=m.book_id AND s.chapter_index=m.chapter_index WHERE '+where+' AND s.deleted=1)',params:key},
   {sql:'INSERT OR IGNORE INTO channels(url,title,created_at,sort_order) SELECT DISTINCT s.channel_url,'+channelTitle+',1,-1 FROM sync_book_stage s WHERE '+where+' AND s.deleted=0',params:boundary?[next.title,...key]:key},
   {sql:'INSERT OR IGNORE INTO source_preferences(channel_id,use_original_content,read_preset) SELECT DISTINCT ch.id,1,\'default\' FROM sync_book_stage s JOIN channels ch ON ch.url=s.channel_url WHERE '+where+' AND s.deleted=0',params:key},
   {sql:'INSERT OR IGNORE INTO articles(channel_id,title,description,content,link,guid,dedup_key,fetched_at) SELECT ch.id,s.title,\'\',s.content,s.url,s.wire_id,s.wire_id,1 FROM sync_book_stage s JOIN channels ch ON ch.url=s.channel_url WHERE '+where+' AND s.deleted=0 AND s.existing_item IS NULL',params:key},
   ...(restore?[{sql:`UPDATE articles SET content=(SELECT s.content FROM sync_book_stage s WHERE ${where} AND s.deleted=0 AND s.existing_item=articles.id) WHERE id IN(SELECT s.existing_item FROM sync_book_stage s WHERE ${where} AND s.deleted=0)`,params:[...key,...key]},
    ...['article_body_chunks','article_original_chunks','article_original_meta'].map(table=>({sql:`DELETE FROM ${table} WHERE article_id IN(SELECT s.existing_item FROM sync_book_stage s WHERE ${where} AND s.deleted=0)`,params:key})),
    {sql:`DELETE FROM article_sync_encoding_cache WHERE item_id IN(SELECT s.existing_item FROM sync_book_stage s WHERE ${where} AND s.deleted=0)`,params:key}]:[]),
   {sql:'INSERT '+(restore?'OR REPLACE':'OR IGNORE')+' INTO article_sync_content(item_id,content_html,content_text,body_hash,body_bytes,chunk_size,chunk_hashes,content_bytes) SELECT a.id,s.html,s.text,\'\',0,0,\'[]\',0 '+join+' WHERE '+where+' AND s.deleted=0 AND a.id IS NOT NULL',params:key},
   {sql:'INSERT OR IGNORE INTO sync_article_ids(article_id,item_id,url) SELECT s.wire_id,a.id,s.url '+join+' WHERE '+where+' AND s.deleted=0 AND a.id IS NOT NULL',params:key},
   {sql:'INSERT INTO sync_book_chapters(book_id,chapter_index,article_id,item_id,url,chapter_hash) SELECT s.book_id,s.chapter_index,s.book_article_id,CASE WHEN s.deleted=1 THEN NULL ELSE a.id END,s.url,s.chapter_hash '+join+' WHERE '+where+' ON CONFLICT(book_id,chapter_index) DO UPDATE SET item_id=excluded.item_id',params:key}];
  for(const field of ['book_article_id','wire_id'])ss.push({sql:'INSERT INTO sync_book_aliases(book_id,chapter_index,article_id,item_id,url,channel_url,wire_identity) SELECT s.book_id,s.chapter_index,s.'+field+',CASE WHEN s.deleted=1 THEN NULL ELSE a.id END,s.url,s.channel_url,'+(field==='wire_id'?'1':'CASE WHEN s.book_article_id=s.wire_id THEN 1 ELSE 0 END')+' '+join+' WHERE '+where+' ON CONFLICT(book_id,chapter_index,article_id) DO UPDATE SET item_id=excluded.item_id,wire_identity=max(wire_identity,excluded.wire_identity)',params:key});
  ss.push(...this.projectReadingStatements(id),{sql:'UPDATE sync_books SET registration_complete=1,package_path=?,package_sha256=?,package_bytes=? WHERE book_id=?',params:[published.path,published.sha256,published.size,id]},{sql:'UPDATE sync_book_context SET remote=0 WHERE id=1'},{sql:'DELETE FROM sync_book_stage WHERE book_id=? AND package_sha256=?',params:key},...(binding?[{sql:'UPDATE sync_book_install SET stage_revision=-1,stage_index=0,stage_offset=0 WHERE binding=?',params:[binding]}]:[]));
  return [...ss,...suffix];
 }
 private projectReadingStatements(id:string,indices?:readonly number[]):Statement[]{
  const filter=indices===undefined?'':' AND m.chapter_index IN('+indices.join(',')+')';
  const view=`(SELECT DISTINCT m.book_id,m.chapter_index,m.item_id,COALESCE(i.article_id,m.article_id) AS wire_id,a.link AS url FROM sync_book_aliases m JOIN articles a ON a.id=m.item_id LEFT JOIN sync_article_ids i ON i.item_id=m.item_id WHERE m.book_id=? ${filter}) m JOIN sync_book_reading r ON r.book_id=m.book_id AND r.chapter_index=m.chapter_index`;
  const ss:Statement[]=[{sql:'UPDATE sync_book_reading_projection SET active=1 WHERE id=1'},
   {sql:`UPDATE articles SET is_read=(SELECT r.is_read FROM sync_book_aliases m JOIN sync_book_reading r ON r.book_id=m.book_id AND r.chapter_index=m.chapter_index WHERE m.item_id=articles.id AND m.book_id=? ${filter} LIMIT 1),reading_progress=(SELECT r.progress FROM sync_book_aliases m JOIN sync_book_reading r ON r.book_id=m.book_id AND r.chapter_index=m.chapter_index WHERE m.item_id=articles.id AND m.book_id=? ${filter} LIMIT 1) WHERE id IN(SELECT m.item_id FROM ${view} WHERE r.clock>=COALESCE((SELECT changed_at FROM article_reading_state WHERE article_id=m.item_id),0))`,params:[id,id,id]},
   {sql:`INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash,state_json) SELECT m.item_id,r.progress,r.clock,r.position,r.hash,NULL FROM ${view} WHERE 1 ON CONFLICT(article_id) DO UPDATE SET progress=excluded.progress,changed_at=excluded.changed_at,position_bytes=excluded.position_bytes,position_hash=excluded.position_hash,state_json=NULL WHERE excluded.changed_at>=changed_at`,params:[id]}];
  for(const p of ['favorite','watchLater']){
   const eligible=`r.${p}_saved IS NOT NULL AND r.${p}_clock>=COALESCE((SELECT changed_at FROM article_saved_states WHERE article_id=m.item_id AND save_type='${p}'),0)`;
   ss.push({sql:`INSERT INTO article_saved_entry_times(article_id,save_type,created_at) SELECT m.item_id,'${p}',CASE WHEN r.${p}_saved=1 AND COALESCE((SELECT saved FROM article_saved_states WHERE article_id=m.item_id AND save_type='${p}'),0)=1 THEN COALESCE((SELECT created_at FROM article_saved_entry_times WHERE article_id=m.item_id AND save_type='${p}'),r.${p}_clock) ELSE r.${p}_clock END FROM ${view} WHERE ${eligible} ON CONFLICT(article_id,save_type) DO UPDATE SET created_at=excluded.created_at`,params:[id]},
    {sql:`INSERT INTO article_saved_states(article_id,save_type,saved,changed_at,sort_order) SELECT m.item_id,'${p}',r.${p}_saved,r.${p}_clock,-r.${p}_order FROM ${view} WHERE ${eligible} ON CONFLICT(article_id,save_type) DO UPDATE SET saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order`,params:[id]},
    {sql:`INSERT INTO sync_saved_states(article_id,save_type,item_id,url,saved,changed_at,sort_order,source_device_id,source_order) SELECT m.wire_id,'${p}',m.item_id,m.url,r.${p}_saved,r.${p}_clock,r.${p}_order,r.${p}_source,r.${p}_source_order FROM ${view} WHERE r.${p}_saved IS NOT NULL ON CONFLICT(article_id,save_type) DO UPDATE SET item_id=excluded.item_id,saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order,source_device_id=excluded.source_device_id,source_order=excluded.source_order WHERE excluded.changed_at>=changed_at`,params:[id]});
  }
  ss.push({sql:`UPDATE articles SET is_saved=COALESCE((SELECT saved FROM article_saved_states WHERE article_id=articles.id AND save_type='favorite'),0) WHERE id IN(SELECT item_id FROM sync_book_aliases WHERE book_id=? ${indices===undefined?'':'AND chapter_index IN('+indices.join(',')+')'})`,params:[id]});ss.push({sql:'UPDATE sync_book_reading_projection SET active=0 WHERE id=1'});return ss;
 }
}
