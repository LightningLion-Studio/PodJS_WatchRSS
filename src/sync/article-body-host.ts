import {yieldWorkTurn} from '@podjs/framework/text-layout';
import {stableGzipHeader} from '@podjs/framework/crypto';
import {decodeSyncUtf8} from './protocol.ts';
import {encodeUtf8Async,sha256Bytes,gunzipBytes} from '@podjs/framework/bytes';
import {fileChunks,uri,sqlite,hostOperation,bytesToBase64,base64ToBytes,HostServiceError} from "@podjs/framework/services";
import {encodeBodyJson,MAX_BODY_JSON_BYTES,type SyncBodyCodec} from "./article-body.ts";

async function temporary(chunks:Iterable<Uint8Array>):Promise<string>{
 const {path}=await fileChunks.createTemp("sync_body");
 try{
  let offset=0;
  for(const chunk of chunks){
   for(let at=0;at<chunk.length;at+=65536){
    const bytes=chunk.subarray(at,at+65536);
    let result;
    try{result=await fileChunks.appendBytes(path,bytes,offset);}
    catch(error){
     // Byte attachment reservation fails before the host can write any bytes.
     if(!(error instanceof HostServiceError)||error.code!=='busy'||error.message!=='Byte bridge full')throw error;
     result=await fileChunks.append(path,bytesToBase64(bytes),offset);
    }
    offset+=bytes.length;if(result.size!==offset)throw new Error("同步正文临时文件写入失败");
   }
  }
  return path;
 }catch(error){await fileChunks.remove(path);throw error;}
}
async function readBytes(path:string,size:number):Promise<Uint8Array>{
 if(!Number.isSafeInteger(size)||size<0||size>MAX_BODY_JSON_BYTES)throw new Error("同步正文压缩文件过大");
 const bytes=new Uint8Array(size);
 for(let offset=0;offset<size;){
  const result=await fileChunks.readBytes(path,offset,Math.min(65536,size-offset)),part=result.bytes;
  if(result.size!==size||part.length===0||part.length>size-offset)throw new Error("同步正文文件读取不完整");
  bytes.set(part,offset);offset+=part.length;
 }
 return bytes;
}
export const hostArticleBodyCodec:SyncBodyCodec={
 async sha256(bytes){
  if(bytes.length<=256*1024){
   const digest=sha256Bytes(bytes)??base64ToBytes((await hostOperation<{digestBase64:string}>("crypto.hash",{dataBase64:bytesToBase64(bytes),algorithm:"SHA-256"}).result).digestBase64);if(digest.length!==32)throw new Error("同步正文哈希服务返回无效结果");
   return Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
  }
  const path=await temporary([bytes]);try{return (await fileChunks.hash(path)).sha256;}finally{await fileChunks.remove(path);}
 },
 async encode(body){
  const encoded=await encodeUtf8Async(encodeBodyJson(body),'question'),chunks=[encoded],size=encoded.length;
  if(size<=64*1024){
   const bytes=encoded;
   try{return stableGzipHeader(base64ToBytes((await fileChunks.gzipBytes(bytesToBase64(bytes))).dataBase64));}
   catch(error){if(!/unsupported|unknown method/i.test(String(error)))throw error;}
  }
  const input=await temporary(chunks);let output:string|undefined;
  try{const result=await fileChunks.gzip(input,MAX_BODY_JSON_BYTES);output=result.path;return stableGzipHeader(await readBytes(output,result.size));}
  finally{if(output)await fileChunks.remove(output);await fileChunks.remove(input);}
 },
 async decode(bytes){
  const plain=gunzipBytes(bytes);if(plain)return decodeSyncUtf8(plain);
  const input=await temporary([bytes]);let output:string|undefined,reader:string|undefined;
  try{
   const result=await fileChunks.gunzip(input,MAX_BODY_JSON_BYTES,true);output=result.path;
   reader=(await fileChunks.openText(output)).id;const parts:string[]=[];
   while(true){const part=await fileChunks.readTextChunk(reader);parts.push(part.text);if(part.eof)break;if(!part.text)throw new Error("同步正文文本读取未前进");}
   return parts.join("");
  }finally{if(reader)await fileChunks.closeText(reader);if(output)await fileChunks.remove(output);await fileChunks.remove(input);}
 },
};

/** Generic host services retain Android URI and Jsoup text semantics. */
export const hostSyncText={
 yieldTurn:()=>yieldWorkTurn().result,
 parseUri:uri.parse,
 async htmlText(html:string):Promise<string>{
  const input=await temporary([await encodeUtf8Async(html,'question')]);let output:string|undefined,reader:string|undefined;
  try{
   output=(await fileChunks.htmlText(input,MAX_BODY_JSON_BYTES)).path;
   reader=(await fileChunks.openText(output)).id;const pieces:string[]=[];
   while(true){const part=await fileChunks.readTextChunk(reader);pieces.push(part.text);if(part.eof)break;if(!part.text)throw new Error("HTML text read stalled");}
   return pieces.join("");
  }finally{if(reader)await fileChunks.closeText(reader);if(output)await fileChunks.remove(output);await fileChunks.remove(input);}
 },
};

/** Business SELECT only; generic host export handles strings and bounded files. */
export async function reencodeStoredArticleBodies(ids:readonly number[]){
 if(!ids.length)return [];if(ids.length>32||ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw Error('invalid_cached_body_batch');
 const reference={filePrefix:'watchrss-watch-content:',directory:'article_content',filePattern:'(?:v2-[0-9a-f]{64}-[0-9a-f]{64}|[A-Za-z0-9._-]{1,96})\\.txt'};
 try{
  const rows=await sqlite.gzipJson({sql:`SELECT c.item_id AS body_key,c.content_html,c.content_text,c.body_hash AS expected_hash FROM article_sync_content c JOIN article_sync_encoding_cache e ON e.item_id=c.item_id AND e.body_hash=c.body_hash WHERE c.item_id IN (${ids.map(()=>'?').join(',')}) ORDER BY c.item_id`,params:ids,keyColumn:'body_key',expectedHashColumn:'expected_hash',fields:[{name:'contentHtml',column:'content_html',omitNull:true,...reference},{name:'contentText',column:'content_text',...reference}],maxRows:32,maxInputBytes:1024*1024,chunkSize:128*1024});
  return rows.filter(r=>!r.oversized).map(r=>({itemId:Number(r.key),bodyHash:r.sha256,bodyByteCount:r.size,chunkSize:r.chunkSize,chunkHashes:r.chunkHashes}));
 }catch(error){if(/unknown (?:sql )?method|unsupported/i.test(String(error)))return [];throw error;}
}
