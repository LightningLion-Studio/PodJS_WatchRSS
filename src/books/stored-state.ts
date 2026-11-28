import type {SqlDatabase} from '../core/types';
import {readSyncSqlText} from '../sync/sql-text';

export function bookStateObject(value:unknown):Record<string,unknown>|undefined {
 return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
}

export function parseStoredBookState(text:unknown):Record<string,unknown>|undefined {
 if(typeof text!=='string')return;
 try{return bookStateObject(JSON.parse(text));}catch{return undefined;}
}

export async function readStoredBookState(db:Pick<SqlDatabase,'query'>,id:unknown) {
 const text=await readSyncSqlText(db,"SELECT CASE WHEN typeof(state_json)='text' THEN state_json END AS value FROM sync_books WHERE book_id=?",[id]);
 return parseStoredBookState(text);
}
