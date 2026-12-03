import {ContentSha256} from '@podjs/framework/content-sha256';
import {crc32,encodeUtf8} from '@podjs/framework/bytes';
import type {ContentBlock} from './content';
import type {PageAnchor,PageResume} from './pagination';

export interface IndexedPageResume extends PageResume {index:number}
export interface SavedPageIndex {
 key:string;anchors:PageAnchor[];checkpoints:IndexedPageResume[];finished:boolean;
}
export interface PageIndexPort {
 fontVersion:string;
 read():SavedPageIndex|undefined;
 write(value:SavedPageIndex):void;
}

export const maxIndexedPages=4096;
export const pageIndexVersion=3;

/** Hash raw UTF-16, including CRLF and lone surrogates. Block metadata and the
 * length prefix make source boundaries part of the identity. */
export function* bookPageKey(blocks:readonly ContentBlock[],layout:unknown):Generator<void,string>{
 const hash=new ContentSha256(),bytes=new Uint8Array(2048);
 function* add(value:string):Generator<void>{
  for(let offset=0;offset<value.length;){
   let size=0;
   for(;size<bytes.length&&offset<value.length;offset++){
    const code=value.charCodeAt(offset);bytes[size++]=code&255;bytes[size++]=code>>>8;
   }
   hash.update(bytes.subarray(0,size));yield;
  }
 }
 yield* add(JSON.stringify([pageIndexVersion,layout]));
 for(const block of blocks){
  if(block.type==='text'){
   yield* add(JSON.stringify([block.type,block.style,block.text.length]));
   yield* add(block.text);
  }else{
   const extra=block.type==='image'?block.alt:block.poster;
   const geometry=block.type==='image'?[block.width,block.height,block.aspectRatio]:[];
   yield* add(JSON.stringify([block.type,block.url.length,extra?.length,geometry]));
   yield* add(block.url);
   if(extra)yield* add(extra);
  }
 }
 return hash.finish();
}

interface PageIndexStorage {
 get<T>(key:string):T|undefined;
 set(key:string,value:unknown):void;
 delete(key:string):unknown;
 batch?<T>(write:()=>T):T;
}

const catalogKey='watchrss.reader.page-index.catalog.v3';
const entryPrefix='watchrss.reader.page-index.v3:';
const limit=4;
const maxPayload=512*1024;
const checksum=(payload:string)=>crc32(encodeUtf8(payload)).toString(16).padStart(8,'0');
export function localPageIndex(storage:PageIndexStorage,articleId:string,fontVersion:string):PageIndexPort{
 const key=entryPrefix+articleId;
 return {
  fontVersion,
  read(){
   const raw=storage.get<string>(key);
   if(typeof raw!=='string'||raw.length>maxPayload+9||raw[8]!==':')return;
   const payload=raw.slice(9);
   if(checksum(payload)!==raw.slice(0,8))return;
   try{return JSON.parse(payload) as SavedPageIndex;}catch{return;}
  },
  write(value){
   const encoded=JSON.stringify(value);
   if(encoded.length>maxPayload)return;
   const checked=checksum(encoded)+':'+encoded;
   const catalog=storage.get<unknown>(catalogKey);
   const recent=new Set([key]);
   if(Array.isArray(catalog))for(const entry of catalog){
    if(typeof entry==='string'&&entry.startsWith(entryPrefix)&&entry.length>entryPrefix.length)recent.add(entry);
   }
   const entries=[...recent];
   const commit=()=>{
    for(const old of entries.slice(limit))storage.delete(old);
    // Older hosts can leave an empty slot after interruption. Reserving it
    // first keeps any completed payload discoverable for later eviction.
    storage.set(catalogKey,entries.slice(0,limit));
    storage.set(key,checked);
   };
   if(storage.batch)storage.batch(commit);else commit();
  },
 };
}
