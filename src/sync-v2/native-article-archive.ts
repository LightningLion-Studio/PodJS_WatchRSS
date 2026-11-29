import {sha256Hex} from '@podjs/framework/crypto';
import {BOOK_MAX_PACKAGE_BYTES} from '../books/protocol';
import {exact,jsonBytes,parseCanonicalJson} from './protocol';
import type {LegacyBodyArchive} from './legacy-body';
import type {NativeArticleSource} from './recovery';

export type NativeArticleBody={contentHtml:string|null;contentText:string};

function bodyBytes(body:NativeArticleBody){
 const raw=jsonBytes({contentHtml:body.contentHtml,contentText:body.contentText});
 if(raw.length>BOOK_MAX_PACKAGE_BYTES)throw Error('object_too_large');
 return raw;
}

/** Keep only a hash and a reopening function until the recovery copy seals the body. */
export function nativeArticleSource(body:NativeArticleBody,read:()=>Promise<NativeArticleBody|undefined>):NativeArticleSource{
 const raw=bodyBytes(body),size=raw.length,sha256=sha256Hex(raw);
 return {size,sha256,async open(){
  const current=await read();if(!current)throw Error('body_revision_changed');
  const data=bodyBytes(current);
  if(data.length!==size||sha256Hex(data)!==sha256)throw Error('body_revision_changed');
  return {size,sha256,read:async(offset,length)=>data.subarray(offset,offset+length)};
 }};
}

export async function readNativeArticle(archive:LegacyBodyArchive):Promise<NativeArticleBody>{
 if(!Number.isSafeInteger(archive.ref.size)||archive.ref.size<1||archive.ref.size>BOOK_MAX_PACKAGE_BYTES)throw Error('object_too_large');
 const raw=new Uint8Array(archive.ref.size);let received=0;
 await archive.read(async(part,offset)=>{
  if(offset!==received||part.length>raw.length-offset)throw Error('closure_incomplete');
  raw.set(part,offset);received+=part.length;
 });
 if(received!==raw.length||sha256Hex(raw)!==archive.ref.sha256)throw Error('hash_mismatch');
 const value=parseCanonicalJson(raw);
 exact(value,['contentHtml','contentText']);
 if(typeof value.contentText!=='string'||value.contentHtml!==null&&typeof value.contentHtml!=='string')throw Error('invalid_schema');
 return value;
}
