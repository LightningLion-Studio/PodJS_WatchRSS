import {querySyncPages} from '../sync/sql-pages';
import {cancellableSql} from '../core/sql-cancellation';
import {initializeMemoSchema} from './schema';
export {initializeMemoSchema} from './schema';
import {phoneNotePlainText} from './phone-text';
import {trimNoteText} from './text';
import {mergeNoteMarkdown} from './merge';
import {noteConflictId} from './conflict-id';
import {sha256Hex,unhex} from '@podjs/framework/crypto';
import {decodeUtf8Async,decodeUtf8Chunk} from '@podjs/framework/bytes';
import {memoPlainText,memoTitle} from './text.ts';
export {memoPlainText,memoTitle} from './text.ts';
import type { SqlCancellationCheck, SqlDatabase, SqlParams } from "../core/types.ts";
import type { MemoFolder, MemoNote } from "./types.ts";
import { utf8Encode } from "../cloud/types.ts";
import { noteUnopenable } from "../sync-v2/note-rows.ts";

function normalizeMarkdown(value: string): string { return value.replace(/\r\n?/g, "\n"); }

function fallbackUuid(): string {
  const bytes = new Uint8Array(16);
  for (let i=0;i<bytes.length;i++) bytes[i] = Math.floor(Math.random()*256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map(v => v.toString(16).padStart(2,"0")).join("");
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
function defaultId(): string { return globalThis.crypto?.randomUUID?.() ?? fallbackUuid(); }
const bool = (v: unknown) => Boolean(Number(v));
function note(row: Record<string,unknown>): MemoNote { return { noteId:String(row.note_id),folderId:row.folder_id == null?null:String(row.folder_id),title:String(row.title),markdown:String(row.markdown),plainText:String(row.plain_text),contentHash:String(row.content_hash),baseContentHash:String(row.base_content_hash),baseMarkdown:String(row.base_markdown),pinned:bool(row.pinned),createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),modifiedBy:String(row.modified_by),deleted:bool(row.deleted),deletedAt:Number(row.deleted_at) }; }
export interface MemoSummary {noteId:string;title:string;plainText:string;pinned:boolean;updatedAt:number}
function folder(row: Record<string,unknown>): MemoFolder { return {folderId:String(row.folder_id),name:String(row.name),sortOrder:Number(row.sort_order),updatedAt:Number(row.updated_at),modifiedBy:String(row.modified_by),deleted:bool(row.deleted),deletedAt:Number(row.deleted_at)}; }
// Kept local so notes also work in the Android QuickJS host, where Web Crypto is optional.
const sha256=(value:string)=>sha256Hex(utf8Encode(value));

function nextTime(now:number,...notes:(MemoNote|null)[]):number {
 const prior=Math.max(0,...notes.filter(Boolean).flatMap(n=>[n!.updatedAt,n!.deletedAt]));
 if(prior>=Number.MAX_SAFE_INTEGER)throw Error('counter_exhausted');
 return Math.max(now,prior+1);
}
const resultTooLarge=(error:unknown)=>/Query exceeds 1000 rows|Query result too large|row too big/i.test(String(error));
const NOTE_COLUMNS='note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at';
const noteValues=(n:MemoNote)=>[n.noteId,n.folderId,n.title,n.markdown,n.plainText,n.contentHash,n.baseContentHash,n.baseMarkdown,n.pinned?1:0,n.createdAt,n.updatedAt,n.modifiedBy,n.deleted?1:0,n.deletedAt];
const summaryLimit=120;
const summaryChunkBytes=1024;
// Include lookahead to keep a UTF-8 sequence intact at the chunk boundary.
const summaryReadBytes=summaryChunkBytes+4;

async function memoSummary(title:string,excerpt:string,readMore:(offset:number)=>Promise<string>):Promise<string>{
  const titleText=title.trim(),prefixLimit=Math.max(summaryLimit,titleText.length);
  let result='',firstLine=true,prefix='',length=0,trimmedLength=0,offset=1;
  const isTitle=()=>firstLine&&trimmedLength===titleText.length&&prefix.slice(0,trimmedLength)===titleText;
  const finishLine=()=>{
    if(!trimmedLength)return;
    if(!isTitle())result+= (result?' ':'')+prefix.slice(0,Math.min(trimmedLength,summaryLimit));
    firstLine=false;prefix='';length=0;trimmedLength=0;
  };
  while(excerpt){
    const bytes=new Uint8Array(excerpt.length/2);
    for(let i=0;i<bytes.length;i++)bytes[i]=parseInt(excerpt.slice(2*i,2*i+2),16);
    const {text,next}=decodeUtf8Chunk(bytes,0,{maxBytes:summaryChunkBytes});
    for(let i=0;i<text.length;i++){
      const char=text[i]!;
      if(char==='\n'){finishLine();if(result.length>=summaryLimit)return result.slice(0,summaryLimit);continue;}
      const space=/\s/u.test(char);
      if(space&&!length)continue;
      if(length++<prefixLimit)prefix+=char;
      if(space)continue;
      trimmedLength=length;
      const separator=result?' ':'';
      if(result.length+separator.length+trimmedLength>=summaryLimit&&
        (!firstLine||!titleText.startsWith(prefix.slice(0,trimmedLength))||trimmedLength>titleText.length)){
        return (result+separator+prefix).slice(0,summaryLimit);
      }
    }
    if(next===bytes.length)break;
    offset+=next;excerpt=await readMore(offset);
  }
  finishLine();
  return result.slice(0,summaryLimit);
}

export class MemoRepository {
  private cloudSchema?:Promise<void>;
  constructor(private readonly db: SqlDatabase, private readonly deviceId: string, private readonly idFactory: () => string = defaultId, private readonly clock: () => number = Date.now) {}
  async initialize(): Promise<void> { await initializeMemoSchema(this.db); }
  async list(): Promise<MemoNote[]> {
    try{return (await this.db.query('SELECT * FROM memo_notes WHERE deleted=0 ORDER BY pinned DESC,updated_at DESC')).map(note);}
    catch(error){
      if(!resultTooLarge(error))throw error;
      // The list uses note identity and preview only. Details read one note.
      const rows=await querySyncPages(this.db,"SELECT "+this.syncNoteColumns+
        ",'' AS markdown,'' AS base_markdown,substr(plain_text,1,512) AS plain_text FROM memo_notes WHERE deleted=0 ORDER BY pinned DESC,updated_at DESC,note_id",[],32);
      return rows.map(note);
    }
  }
  async listSummaries():Promise<MemoSummary[]> {
    // SQLite text functions stop at NUL. Slice UTF-8 bytes and use hex so
    // the SQL bridge preserves embedded zero bytes and only returns a prefix.
    const rows=await this.db.query(`SELECT note_id,title,pinned,updated_at,
      hex(substr(CAST(plain_text AS BLOB),1,?)) AS excerpt
      FROM memo_notes WHERE deleted=0 ORDER BY pinned DESC,updated_at DESC`,[summaryReadBytes]);
    const result:MemoSummary[]=[];
    for(const row of rows){
      const noteId=String(row.note_id),title=String(row.title);
      const plainText=await memoSummary(title,String(row.excerpt),async offset=>{
        const [part]=await this.db.query(`SELECT hex(substr(CAST(plain_text AS BLOB),?,?)) AS excerpt
          FROM memo_notes WHERE note_id=? AND updated_at=? AND deleted=0`,[offset,summaryReadBytes,noteId,Number(row.updated_at)]);
        return part?String(part.excerpt):'';
      });
      result.push({noteId,title,plainText,pinned:bool(row.pinned),updatedAt:Number(row.updated_at)});
    }
    return result;
  }
  async allIncludingDeleted(): Promise<MemoNote[]> { return (await this.db.query(`SELECT * FROM memo_notes ORDER BY updated_at DESC`)).map(note); }
  private get syncNoteColumns() {
    return NOTE_COLUMNS.split(',').filter(c => !['markdown','base_markdown','plain_text'].includes(c)).join(',');
  }
  async syncNotePage(after:string, limit:number):Promise<MemoNote[]> {
    try{
      return (await this.db.query('SELECT '+this.syncNoteColumns+" FROM memo_notes WHERE note_id>? ORDER BY note_id LIMIT ?",[after,limit]))
        .map(row => note({...row,markdown:'',base_markdown:'',plain_text:''}));
    }catch(error){
      if(!resultTooLarge(error)||limit===1)throw error;
      const half=Math.floor(limit/2),first=await this.syncNotePage(after,half);
      if(first.length<half)return first;
      return first.concat(await this.syncNotePage(first.at(-1)!.noteId,limit-half));
    }
  }
  async syncNote(id:string):Promise<MemoNote|null> {
    const columns=['markdown','base_markdown','plain_text'];
    const select='SELECT '+this.syncNoteColumns+','+columns.map(c=>`length(CAST(${c} AS BLOB)) AS ${c}`).join(',')+' FROM memo_notes WHERE note_id=?';
    const row=(await this.db.query(select,[id]))[0];
    if(!row)return null;
    const complete={...row};
    for(const column of columns){
      const size=Number(row[column]);
      if(!Number.isSafeInteger(size)||size<0||size>16*1024*1024)throw Error('note_parts_limit');
      const bytes=new Uint8Array(size);
      // The Android host caps query results at 512 KiB and disallows returning
      // raw blobs. Hex preserves byte boundaries, including embedded NULs.
      for(let offset=0;offset<size;offset+=65536){
        const length=Math.min(65536,size-offset);
        const chunk=(await this.db.query(`SELECT hex(substr(CAST(${column} AS BLOB),?,?)) AS data FROM memo_notes WHERE note_id=?`,[offset+1,length,id]))[0];
        const part=unhex(String(chunk?.data??'').toLowerCase());
        if(part.length!==length)throw Error('note_source_changed');
        bytes.set(part,offset);
      }
      complete[column]=await decodeUtf8Async(bytes);
    }
    if(JSON.stringify(row)!==JSON.stringify((await this.db.query(select,[id]))[0]))throw Error('note_source_changed');
    return note(complete);
  }
  async noteTransferReceipt(key:string):Promise<number|undefined> {
    const row=(await this.db.query('SELECT applied FROM note_transfer_receipts WHERE transfer_key=?',[key]))[0];
    return row?Number(row.applied):undefined;
  }
  async recordNoteTransferReceipt(key:string,check?:SqlCancellationCheck):Promise<void> {
    await cancellableSql(this.db,check).transaction([{sql:'INSERT OR IGNORE INTO note_transfer_receipts VALUES(?,0)',params:[key]}]);
  }
  /** BLE and cloud share the same conflict-preserving transaction. */
  async merge(incoming: readonly MemoNote[], check?:SqlCancellationCheck): Promise<number> {
    let applied=0;
    for(const remote of incoming)applied+=await this.applyRemote(remote,check);
    return applied;
  }
  /** Cloud import follows Phone NoteRepository.applyRemote, including durable conflicts.
   * Each transaction checks the exact read basis; a concurrent editor/link mutation
   * aborts the import so its restore receipt cannot advance. */
  async applyRemote(remote:MemoNote,check?:SqlCancellationCheck,transferKey?:string):Promise<number> {
    await (this.cloudSchema??=this.db.transaction([
      {sql:'CREATE TABLE IF NOT EXISTS note_merge_conflicts(conflict_id TEXT PRIMARY KEY,note_id TEXT NOT NULL,base_markdown TEXT NOT NULL,local_markdown TEXT NOT NULL,remote_markdown TEXT NOT NULL,remote_device_id TEXT NOT NULL,created_at INTEGER NOT NULL)'},
      {sql:'CREATE TABLE IF NOT EXISTS note_merge_guard(id INTEGER PRIMARY KEY CHECK(id=1))'},
      {sql:'CREATE TABLE IF NOT EXISTS note_cloud_receipts(remote_hash TEXT PRIMARY KEY,note_id TEXT NOT NULL)'},
    ]).catch(error=>{this.cloudSchema=undefined;throw error;}));
    const remoteHash=sha256(JSON.stringify(remote));
    if(transferKey){
      const receipt=await this.noteTransferReceipt(transferKey);
      if(receipt!==undefined)return receipt;
    }
    if((await this.db.query('SELECT 1 FROM note_cloud_receipts WHERE remote_hash=?',[remoteHash])).length){
      if(transferKey)await cancellableSql(this.db,check).transaction([{sql:'INSERT OR IGNORE INTO note_transfer_receipts VALUES(?,0)',params:[transferKey]}]);
      return 0;
    }
    const local=transferKey?await this.syncNote(remote.noteId):await this.readForMerge(remote.noteId);
    const finish=async(statements:{sql:string;params?:SqlParams}[],changed:number)=>{
      if(local)statements.unshift({sql:'INSERT INTO note_merge_guard(id) SELECT CASE WHEN EXISTS(SELECT 1 FROM memo_notes WHERE '+NOTE_COLUMNS.split(',').map(c=>c+' IS ?').join(' AND ')+') THEN 1 ELSE 0 END',params:noteValues(local)});
      statements.push({sql:'INSERT INTO note_cloud_receipts VALUES(?,?)',params:[remoteHash,remote.noteId]});
      if(transferKey)statements.push({sql:'INSERT INTO note_transfer_receipts VALUES(?,?)',params:[transferKey,changed]});
      if(local)statements.push({sql:'DELETE FROM note_merge_guard WHERE id=1'});
      await cancellableSql(this.db,check).transaction(statements);return changed;
    };
    let value=remote,conflict=false;
    if(local){
      if(JSON.stringify(local)===JSON.stringify(remote))return finish([],0);
      // A clean peer can still be on a former cloud base. A new edit,
      // tombstone or later revert must continue through normal conflict handling.
      if(!local.deleted&&!remote.deleted&&remote.updatedAt<local.updatedAt&&
        remote.markdown!==local.markdown&&remote.markdown===remote.baseMarkdown&&
        remote.contentHash===remote.baseContentHash&&remote.contentHash===sha256(remote.markdown)&&
        (await this.db.query('SELECT 1 FROM note_confirmed_bases WHERE note_id=? AND hash=? AND through_ms>=?',
          [remote.noteId,remote.contentHash,remote.updatedAt])).length)return finish([],0);
      const keys=(n:MemoNote):Array<number|string|boolean>=>[Math.max(n.updatedAt,n.deletedAt),n.modifiedBy,n.deleted,n.title,n.folderId!==null,n.folderId??'',n.pinned,n.createdAt,n.baseContentHash,n.baseMarkdown];
      const a=keys(remote),b=keys(local);let order=0;for(let i=0;i<a.length;i++)if(a[i]!==b[i]){order=a[i]!>b[i]!?1:-1;break;}
      const meta=order>0?remote:local;
      if(local.markdown===remote.markdown&&local.deleted===remote.deleted)value=meta;
      else {
        const forward=remote.baseMarkdown===local.markdown,backward=local.baseMarkdown===remote.markdown;
        const markdown=local.deleted!==remote.deleted||local.deleted||!local.modifiedBy||!remote.modifiedBy||forward&&backward?null:
          forward?remote.markdown:backward?local.markdown:
          local.baseMarkdown===remote.baseMarkdown?mergeNoteMarkdown(local.baseMarkdown,local.markdown,remote.markdown):null;
        if(markdown===null)conflict=true;
        else if(markdown===remote.markdown)value={...remote,title:meta.title,folderId:meta.folderId,pinned:meta.pinned};
        else if(markdown===local.markdown)value={...local,title:meta.title,folderId:meta.folderId,pinned:meta.pinned};
        else value={...meta,title:trimNoteText(meta.title)?meta.title:memoTitle(markdown),markdown,plainText:phoneNotePlainText(markdown),contentHash:sha256(markdown),updatedAt:nextTime(this.clock(),local,remote),modifiedBy:this.deviceId,deleted:false,deletedAt:0};
        if(markdown!==null&&(markdown===remote.markdown&&meta!==remote||markdown===local.markdown&&meta!==local))value={...value,updatedAt:nextTime(this.clock(),local,remote),modifiedBy:this.deviceId};
      }
      if(!conflict&&JSON.stringify(value)===JSON.stringify(local))return finish([],0);
    }
    const statements:{sql:string;params?:SqlParams}[]=[];
    if(conflict){
      const id=noteConflictId(local!.noteId,local!.baseMarkdown,local!.markdown,remote.markdown,remote.modifiedBy);
      // Repeated old/new IDs for the same immutable content denote one incident.
      if((await this.db.query('SELECT 1 FROM note_merge_conflicts WHERE note_id=? AND base_markdown=? AND local_markdown=? AND remote_markdown=? AND remote_device_id=?',[local!.noteId,local!.baseMarkdown,local!.markdown,remote.markdown,remote.modifiedBy])).length){console.info("notes_conflict_tuple_seen");return finish([],0);}
      if((await this.db.query('SELECT 1 FROM note_merge_conflicts WHERE conflict_id=?',[id])).length)throw Error('conflict_identity_mismatch');
      statements.push({sql:'INSERT OR IGNORE INTO note_merge_conflicts VALUES(?,?,?,?,?,?,?)',params:[id,local!.noteId,local!.baseMarkdown,local!.markdown,remote.markdown,remote.modifiedBy,this.clock()]});
    }
    if(!conflict)statements.push({sql:(local?'INSERT OR REPLACE':'INSERT')+' INTO memo_notes('+NOTE_COLUMNS+') VALUES('+noteValues(value).map(()=>'?').join(',')+')',params:noteValues(value)});
    return finish(statements,1);
  }
  private async readForMerge(id:string):Promise<MemoNote|null> {
    try{
      const row=(await this.db.query('SELECT * FROM memo_notes WHERE note_id=?',[id]))[0];
      return row?note(row):null;
    }catch(error){if(!resultTooLarge(error))throw error;return this.syncNote(id);}
  }
  async get(noteId:string):Promise<MemoNote|null> {
    const value=await this.readForMerge(noteId);
    return value&&!value.deleted?value:null;
  }
  async listFolders(): Promise<MemoFolder[]> { return (await this.db.query(`SELECT * FROM memo_folders WHERE deleted=0 ORDER BY sort_order,name`)).map(folder); }
  async save(input: {noteId?:string;title?:string;markdown:string;expected?:MemoNote}): Promise<MemoNote> {
    // Like native dao.get, saving must include tombstones: an open draft restores
    // the same record with its metadata and sync baseline intact.
    const old=input.noteId ? await this.readForMerge(input.noteId) : null;
    const markdown=input.expected?input.markdown:normalizeMarkdown(input.markdown);
    if (input.noteId && !old) throw new Error("笔记不存在");
    if (old) await this.requireOpenable(old.noteId);
    if (!old && !markdown.trim() && !input.title?.trim()) throw new Error("新建备忘录不能为空");
    const now=nextTime(this.clock(),old), hash=sha256(markdown), noteId=old?.noteId ?? this.idFactory();
    const rawTitle=input.title??old?.title??'';
    const title=trimNoteText(rawTitle)?rawTitle:memoTitle(markdown);
    if(input.expected){
      // Keep concurrent pin, folder and sync baseline changes. Never replace
      // a body or title that changed after the editor opened, even mid-save.
      const prior=input.expected;
      if(prior.noteId!==noteId)throw Error("笔记已更新，请重新打开");
      await this.db.execute(`UPDATE memo_notes SET title=?,markdown=?,plain_text=?,content_hash=?,updated_at=?,modified_by=?
        WHERE note_id=? AND deleted=0 AND title=? AND content_hash=? AND markdown=? AND updated_at=?`,
        [title,markdown,memoPlainText(markdown),hash,now,this.deviceId,noteId,prior.title,prior.contentHash,prior.markdown,old!.updatedAt]);
      const current=await this.get(noteId);
      if(!current||current.title!==title||current.markdown!==markdown)throw Error("笔记已更新，请重新打开");
      return current;
    }
    await this.db.execute(`INSERT OR REPLACE INTO memo_notes(note_id,folder_id,title,markdown,plain_text,content_hash,base_content_hash,base_markdown,pinned,created_at,updated_at,modified_by,deleted,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0)`,[noteId,old?.folderId??null,title,markdown,memoPlainText(markdown),hash,old?.deleted?old.contentHash:old?.baseContentHash??hash,old?.deleted?old.markdown:old?.baseMarkdown??markdown,old?.pinned?1:0,old?.createdAt??now,now,this.deviceId]);
    return (await this.get(noteId))!;
  }
  async setPinned(noteId:string,pinned:boolean): Promise<MemoNote> { return this.updateMeta(noteId,`pinned=?`,[pinned?1:0]); }
  async move(noteId:string,folderId:string|null): Promise<MemoNote> { if(folderId && !(await this.db.query(`SELECT 1 FROM memo_folders WHERE folder_id=? AND deleted=0`,[folderId])).length) throw new Error("文件夹不存在"); return this.updateMeta(noteId,`folder_id=?`,[folderId]); }
  async delete(noteId:string): Promise<MemoNote> { return this.updateMeta(noteId,`deleted=1`,[],this.clock(),true); }
  async createFolder(name:string,sortOrder=0): Promise<MemoFolder> { const value=name.trim(); if(!value) throw new Error("文件夹名称不能为空"); const id=this.idFactory(), now=this.clock(); await this.db.execute(`INSERT INTO memo_folders(folder_id,name,sort_order,updated_at,modified_by) VALUES(?,?,?,?,?)`,[id,value,sortOrder,now,this.deviceId]); return folder((await this.db.query(`SELECT * FROM memo_folders WHERE folder_id=?`,[id]))[0]); }
  /** Sync v2 R2: a note this device cannot open is read-only; edits fail with
   * `note_unopenable` so the interface can explain why. */
  private async requireOpenable(noteId:string){ if(await noteUnopenable(this.db,noteId)) throw new Error("note_unopenable"); }
  private async updateMeta(noteId:string,setSql:string,params:unknown[],now=this.clock(),includeDeleted=false): Promise<MemoNote> {
    const current=await this.readForMerge(noteId);
    if(!current||current.deleted&&!includeDeleted)throw new Error("笔记不存在");
    await this.requireOpenable(noteId);
    now=nextTime(now,current);
    if(includeDeleted){setSql+=',deleted_at=?';params.push(now);}
    await this.db.execute(`UPDATE memo_notes SET ${setSql},updated_at=?,modified_by=? WHERE note_id=?`,[...params,now,this.deviceId,noteId]);
    return (await this.readForMerge(noteId))!;
  }
}
