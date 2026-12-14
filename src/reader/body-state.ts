import type {SqlDatabase} from '../core/types.ts';
import {isNovelChapter} from './novel';
import {isImportedContentUrl,isImportedTextItemUrl} from '../core/imported-content.ts';
import type {Article} from '../ui/service.ts';
import type {ImportedTextStore} from './imported-text.ts';
import {importedReaderHandle} from './imported-speech.ts';

export type PendingBodyFallback=(itemId:number)=>Promise<{rawContent:string;content?:string;contentBlocks?:Article['contentBlocks']}|null>;

const readerBodyErrors=new WeakMap<object,unknown>();
export function attachReaderBodyError<T extends object>(target:T,error:unknown):T{
 readerBodyErrors.set(target,error);
 return target;
}
export function getReaderBodyError(target:unknown):unknown{
 return target&&typeof target==='object'?readerBodyErrors.get(target):undefined;
}

/** Metadata-only restores must not display an excerpt as the chapter body. */
export async function readReaderBody(db:SqlDatabase,store:ImportedTextStore,id:string,link:string,
 getBody:()=>Promise<string|null>,description:unknown,fallback?:PendingBodyFallback):Promise<{rawContent:string;content?:string;contentBlocks?:Article['contentBlocks'];importedText?:Article['importedText'];readerBodyState?:Article['readerBodyState']}>{
 const imported=isImportedContentUrl(link);
 if(imported&&(await db.query('SELECT 1 FROM article_register_state WHERE item_id=? AND body_pending=1 LIMIT 1',[Number(id)])).length){
  if(fallback){
   try{
    const restored=await fallback(Number(id));
    if(restored&&(restored.rawContent.trim()||restored.content?.trim()||restored.contentBlocks?.some(block=>block.type!=='text'||block.text.trim())))
     return {rawContent:restored.rawContent,content:restored.content,contentBlocks:restored.contentBlocks};
   }catch(error){return attachReaderBodyError({rawContent:'',readerBodyState:'failed'},error);}
  }
  return {rawContent:'',readerBodyState:'restoring'};
 }
 if(isImportedTextItemUrl(link)||isNovelChapter(link)){
  const marker=await importedReaderHandle(db,store,id);
  if(marker.hasMarker)return marker.handle&&marker.handle.byteLength>0
   ?{rawContent:'',importedText:marker.handle}:{rawContent:'',readerBodyState:'failed'};
 }
 const body=await getBody();
 if(imported&&!body?.trim())return {rawContent:'',readerBodyState:'failed'};
 return {rawContent:String(body??description??'')};
}

export function readerBodyState(article:Article):Article['readerBodyState']{
 const available=article.importedText||article.content.trim()||article.contentBlocks?.some(block=>block.type!=='text'||block.text.trim());
 return article.readerBodyState??(isImportedContentUrl(article.link)&&!available?'failed':undefined);
}
