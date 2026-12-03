import {BOOK_PART_RECEIPT_SCHEMA} from './schema';
import {BookReadingDelta,type AfterReadingAck} from './reading-delta';
import {base64ToBytes,bytesToBase64} from '@podjs/framework/bytes';
import {querySyncPages} from '../sync/sql-pages';
import {cancellableSql} from '../core/sql-cancellation';
import type {SqlCancellationCheck,SqlDatabase} from '../core/types';
import type {JsonObject} from '../sync/protocol';
import {SqlBookStore} from './store';
import {readStoredBookState} from './stored-state';
import {validateBook,validateBookReading,BOOK_CHUNK_SIZE,BOOK_MAX_PACKAGE_BYTES,type BookReading,type BookState} from './protocol';
import type {BookFileInfo} from './files';
import {ResumeError} from '../sync/library-binary/wire';
import type {importBookPackage} from '../sync/library-binary/book-import';
import type {LocalTransferWrite} from '../sync-v2/local-transfer-intake';
import type {SourceRecord} from '../sync-v2/store';
import {canonicalLegacy,digest} from '../sync-v2/protocol';
const hex=/^[a-f0-9]{64}$/;
const integer=(v:unknown,min=0,max=Number.MAX_SAFE_INTEGER):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const requireThat=(ok:unknown)=>{if(!ok)throw Error('book_request_invalid');};
function legacySyntaxFailure(error:unknown):boolean {
 if(error instanceof SyntaxError)return true;
 if(!(error instanceof Error))return false;
 const code='code' in error?error.code:undefined;
 if(error instanceof ResumeError&&['PROTOCOL','BUSINESS'].includes(String(error.wire().class)))return true;
 return [code,error.message].some(value=>typeof value==='string'&&
  /^(INVALID_FRAME|BUSINESS_REJECTED|HASH_MISMATCH|book_package_invalid|book_sync_invalid|invalid_argument)$/i.test(value));
}
// Preserve received parts only for interruption or storage failures that can recover.
function retryableBookInstallFailure(error:unknown):boolean{
 if(!(error instanceof Error))return false;
 const code='code' in error?error.code:undefined;
 return [code,error.message].some(value=>typeof value==='string'&&
  /^(?:LOCAL_IO|STORAGE_PRESSURE|EIO|ENOSPC|EDQUOT|EBUSY|EAGAIN|EINTR|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|SQLITE_IOERR|io_error|database is locked|database or disk is full|AUTH_REVOKED|USER_CANCELLED|JOB_CANCELLED|cancelled|book_library_changed_during_staging)(?:$|[:_])/i.test(value));
}
export type ScanBookPackage=(info:BookFileInfo,state:BookState,visit:Parameters<typeof importBookPackage>[3],check?:SqlCancellationCheck)=>Promise<void>;
export class BookSyncActions {
 private readonly fallback={};private pages=new WeakMap<object,BookReading[]>();
 private delta:BookReadingDelta;
 private partsReady?:Promise<void>;
 constructor(private db:SqlDatabase,private store:SqlBookStore,private scanBook?:ScanBookPackage){this.delta=new BookReadingDelta(db,store);}
 async apply(request:JsonObject,session:object=this.fallback,afterAck?:AfterReadingAck,check?:LocalTransferWrite,cancel?:SqlCancellationCheck,readingFence?:string,streamLegacyBook=false):Promise<JsonObject>{
  requireThat(request.version===1&&typeof request.deviceId==='string'&&request.deviceId.length>0&&request.deviceId.length<=512);
  const base={success:true,action:'syncBooks',version:1,phase:request.phase},db=cancellableSql(this.db,cancel);
  const protect=async(records:SourceRecord[],file?:BookFileInfo)=>{
   cancel?.();if(!check||!records.length)return;
   const body=file?{size:file.size,sha256:file.sha256,read:async(offset:number,length:number)=>(await this.store.ports.files.read(file.path,offset,length)).bytes}:undefined;
   await check({version:14,peer:String(request.deviceId),cursor:digest(['syncBooks',request.phase,canonicalLegacy(records),file?.sha256??null]),records,body,check:cancel});
   cancel?.();
  };
  const protectReading=(reading:readonly BookReading[])=>protect(reading.map(value=>({kind:'book-reading',logicalId:value.bookId+':'+value.chapterIndex,value})));
  if(['readingSummary','readingDelta','readingCommit'].includes(String(request.phase)))return this.delta.apply(request,session,afterAck,protectReading,cancel,readingFence);
  if(request.phase==='manifest'){
   requireThat(Array.isArray(request.books)&&request.books.length<=100000);const incoming:BookState[]=[];const ids=new Set<string>();for(const raw of request.books as unknown[]){const value=await validateBook(raw,this.store.ports.sha256);requireThat(!ids.has(value.bookId)&&typeof (raw as JsonObject).contentAvailable==='boolean');ids.add(value.bookId);incoming.push(value);}
   await protect(incoming.map(value=>({kind:'book',logicalId:value.bookId,value})));
   this.pages.delete(session);await this.store.registerLocal(incoming,cancel);const applied=await this.store.mergeBatch(incoming,cancel,{validated:true});const books=await this.store.manifests(),available=new Map(books.map(b=>[b.bookId,b.contentAvailable])),missingBookIds:string[]=[];for(let i=0;i<incoming.length;i++){const s=incoming[i]!;if(!s.deleted&&(request.books as JsonObject[])[i]!.contentAvailable===true&&!available.get(s.bookId))missingBookIds.push(s.bookId);}
   return {...base,deviceId:await this.store.ports.deviceId(),books,missingBookIds,applied};
  }
  if(request.phase==='reading'){
   requireThat(Array.isArray(request.states)&&request.states.length<=100&&integer(request.after));for(const state of request.states as unknown[])validateBookReading(state);await protectReading(request.states as BookReading[]);let snapshot=this.pages.get(session);if(!snapshot)await this.store.captureReading(cancel);const applied=await this.store.mergeReadingBatch(request.states as BookReading[],{check:cancel});if(!snapshot){snapshot=await this.store.readingStates(false);this.pages.set(session,snapshot);}const after=request.after as number;requireThat(after<=snapshot.length);const states=snapshot.slice(after,after+100),nextAfter=after+states.length;return {...base,states,nextAfter,hasMore:nextAfter<snapshot.length,applied};
  }
  const id=request.bookId;requireThat(typeof id==='string'&&hex.test(id));
  if(request.phase==='packageInfo'){
   const info=await this.store.package(id as string),state=await readStoredBookState(db,id);
   requireThat(info&&state&&!state.deleted&&state.fingerprint===request.fingerprint);
   const actual=await this.store.ports.files.hash(info!.path);
   requireThat(actual.size===info!.size&&actual.sha256===info!.sha256);
   return {...base,bookId:id,fingerprint:state!.fingerprint,packageSha256:info!.sha256,byteCount:info!.size};
  }
  if(request.phase==='missingChunks'){
   const size=request.byteCount,sha=request.packageSha256,fingerprint=request.fingerprint;
   requireThat(integer(size,1,BOOK_MAX_PACKAGE_BYTES)&&typeof sha==='string'&&hex.test(sha)&&typeof fingerprint==='string'&&hex.test(fingerprint));
   const state=await readStoredBookState(db,id);
   requireThat(state&&!state.deleted&&state.fingerprint===fingerprint);
   const count=Math.ceil(Number(size)/BOOK_CHUNK_SIZE);
   const installed=await this.store.package(id as string);
   if(installed?.sha256===sha&&installed?.size===size)return {...base,bookId:id,packageSha256:sha,byteCount:size,missing:[]};
   const rows=await querySyncPages(db,'SELECT chunk_index FROM sync_book_parts WHERE book_id=? AND package_sha256=? AND fingerprint=? AND byte_count=? AND chunk_count=? ORDER BY chunk_index',[id,sha,fingerprint,size,count]);
   const have=new Set(rows.map(row=>Number(row.chunk_index)));
   const missing=Array.from({length:count},(_,index)=>index).filter(index=>!have.has(index));
   // Finalization can be interrupted after the last part was stored.
   return {...base,bookId:id,packageSha256:sha,byteCount:size,missing:missing.length?missing:[count-1]};
  }
  if(request.phase==='pull'){
   const info=await this.store.package(id as string);requireThat(info&&integer(request.chunkIndex,0,Math.ceil(info!.size/BOOK_CHUNK_SIZE)-1));if(request.packageSha256!==undefined)requireThat(request.packageSha256===info!.sha256&&request.byteCount===info!.size);const index=request.chunkIndex as number;const state=(await db.query('SELECT fingerprint FROM sync_books WHERE book_id=?',[id]))[0];requireThat(state&&!(await readStoredBookState(db,id))?.deleted);
   if(index===0){const actual=await this.store.ports.files.hash(info!.path);requireThat(actual.size===info!.size&&actual.sha256===info!.sha256);}const part=await this.store.ports.files.read(info!.path,index*BOOK_CHUNK_SIZE,Math.min(BOOK_CHUNK_SIZE,info!.size-index*BOOK_CHUNK_SIZE));requireThat(part.size===info!.size&&part.bytes.length===Math.min(BOOK_CHUNK_SIZE,info!.size-index*BOOK_CHUNK_SIZE));return {...base,phase:'body',bookId:id,fingerprint:state!.fingerprint,packageSha256:info!.sha256,byteCount:info!.size,chunkIndex:index,chunkCount:Math.ceil(info!.size/BOOK_CHUNK_SIZE),dataBase64:bytesToBase64(part.bytes)};
  }
  requireThat(request.phase==='body'&&typeof request.packageSha256==='string'&&hex.test(request.packageSha256)&&typeof request.fingerprint==='string'&&hex.test(request.fingerprint)&&integer(request.byteCount,1,BOOK_MAX_PACKAGE_BYTES)&&integer(request.chunkCount,1)&&request.chunkCount===Math.ceil(Number(request.byteCount)/BOOK_CHUNK_SIZE)&&integer(request.chunkIndex,0,Number(request.chunkCount)-1)&&typeof request.dataBase64==='string'&&request.dataBase64.length<=87384);
  const row=(await this.db.query('SELECT fingerprint FROM sync_books WHERE book_id=?',[id as string]))[0];requireThat(row?.fingerprint===request.fingerprint);const data=base64ToBytes(request.dataBase64 as string),expected=Math.min(BOOK_CHUNK_SIZE,Number(request.byteCount)-Number(request.chunkIndex)*BOOK_CHUNK_SIZE);requireThat(data.length===expected&&bytesToBase64(data)===request.dataBase64);
  const key=[id as string,request.packageSha256 as string] as const,index=Number(request.chunkIndex);
  const packageState=async()=>{
   const state=await this.store.transferState(key[0]);
   requireThat(state&&!state.deleted&&state.fingerprint===request.fingerprint);
   return state!;
  };
  const protectPackage=async(file:BookFileInfo)=>{
   if(check)await protect([{kind:'book',logicalId:key[0],value:await packageState()}],file);
  };
  const committed=await this.store.package(key[0]);
  if(committed&&committed.sha256===key[1]&&committed.size===request.byteCount){
   const old=await this.store.ports.files.read(committed.path,index*BOOK_CHUNK_SIZE,expected);
   requireThat(old.bytes.length===data.length&&old.bytes.every((v,i)=>v===data[i]));
   await protectPackage(committed);
   const parts=await querySyncPages(this.db,'SELECT path FROM sync_book_parts WHERE book_id=? AND package_sha256=? ORDER BY chunk_index',key);
   await this.discard(key,parts,true,db);
   return {...base,received:true,complete:true,applied:0};
  }
  await this.preparePartReceipts();
  const matches=(part:Record<string,unknown>)=>part.fingerprint===request.fingerprint&&Number(part.byte_count)===request.byteCount&&Number(part.chunk_count)===request.chunkCount;
  const staged=(await this.db.query(`SELECT r.fingerprint,r.byte_count,r.chunk_count,r.received,p.path
   FROM sync_book_part_receipts r LEFT JOIN sync_book_parts p
   ON p.book_id=r.book_id AND p.package_sha256=r.package_sha256 AND p.chunk_index=?
   WHERE r.book_id=? AND r.package_sha256=?`,[index,...key]))[0];
  if(staged)requireThat(matches(staged));
  let received=Number(staged?.received??0);
  if(staged?.path!=null){
   const old=await this.store.ports.files.read(String(staged.path),0,BOOK_CHUNK_SIZE);
   requireThat(old.bytes.length===data.length&&old.bytes.every((v,i)=>v===data[i]));
  }else{
   const part=await this.store.ports.files.writeBytes(data);
   try{
    await db.transaction([{sql:'INSERT INTO sync_book_parts(book_id,package_sha256,fingerprint,byte_count,chunk_count,chunk_index,path) VALUES(?,?,?,?,?,?,?)',
     params:[...key,request.fingerprint,request.byteCount,request.chunkCount,index,part.path]}]);
   }catch(error){await this.store.ports.files.remove(part.path);throw error;}
   received=Number((await this.db.query('SELECT received FROM sync_book_part_receipts WHERE book_id=? AND package_sha256=?',key))[0]?.received);
  }
  requireThat(integer(received,1,Number(request.chunkCount)));
  if(received!==request.chunkCount)return {...base,received:true,complete:false,applied:0};
  const parts=await querySyncPages(this.db,'SELECT * FROM sync_book_parts WHERE book_id=? AND package_sha256=? ORDER BY chunk_index',key);
  let info:BookFileInfo|undefined;
  let applied:number;
  try{
   try{
    requireThat(parts.length===request.chunkCount&&parts.every((r,i)=>Number(r.chunk_index)===i&&matches(r)));
    const combined=await this.store.ports.files.combine(parts.map(r=>String(r.path)),BOOK_MAX_PACKAGE_BYTES);
    info=combined;
    requireThat(combined.size===request.byteCount&&combined.sha256===key[1]);
    await protectPackage(combined);
    const receipt=check?.bodyReceipt?.({kind:'book',logicalId:key[0],sha256:combined.sha256})??[];
    const scan=this.scanBook;
    if(streamLegacyBook&&scan&&combined.size>BOOK_CHUNK_SIZE){
     const state=await packageState();
     const stageKey='legacy-stream:'+combined.sha256;
     try{
      const count=await this.store.installBinaryPackage(combined,state,stageKey,
       visit=>scan(combined,state,visit,cancel),
       ()=>this.store.ports.files.publish(combined,key[0]),
       {check:cancel,before:[],after:()=>[]},undefined,receipt);
      if(typeof count!=='number')throw Error('book_request_invalid');
      applied=count;
     }catch(error){
      cancel?.();
      if(!legacySyntaxFailure(error))throw error;
      await db.execute('DELETE FROM sync_book_stage WHERE book_id=? AND package_sha256=?',[key[0],stageKey]);
      applied=await this.store.installPackage(combined,key[0],undefined,false,cancel,undefined,receipt);
     }
    }else applied=await this.store.installPackage(combined,key[0],undefined,false,cancel,undefined,receipt);
   }catch(error){
    cancel?.();
    if(!retryableBookInstallFailure(error))await this.discard(key,parts,false,db);
    throw error;
   }
   await this.discard(key,parts,true,db);
   return {...base,received:true,complete:true,applied};
  }finally{if(info)await this.store.ports.files.remove(info.path);}
 }
 private preparePartReceipts(){
  return this.partsReady??=(async()=>{
   if((await this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_book_part_receipts'")).length)return;
   await this.db.transaction(BOOK_PART_RECEIPT_SCHEMA.map(sql=>({sql})));
  })().catch(error=>{this.partsReady=undefined;throw error;});
 }
 private async discard(key:readonly [string,string],rows:Record<string,unknown>[],published:boolean,db:SqlDatabase){
  if(!rows.length)return;
  const remove=async()=>{for(const row of rows)await this.store.ports.files.remove(String(row.path));};
  // A published package can replay cleanup after interruption. Keep the
  // durable paths until every staged file has been removed.
  if(published)await remove();
  await db.transaction([{sql:'DELETE FROM sync_book_parts WHERE book_id=? AND package_sha256=?',params:key}]);
  if(!published)await remove();
 }
}
