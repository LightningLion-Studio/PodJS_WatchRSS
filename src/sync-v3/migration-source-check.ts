import {noteAssetKeys} from '../notes/cloud-assets';
import {hex} from '@podjs/framework/crypto';
import {canonicalRssUrl} from '../cloud/rss-identity';
import {isImportedContentUrl} from '../core/imported-content';
import {canonical, naturalId, utf8, type Context} from './crypto';
import {isBookProgressOrdinalRead, type BookProgress} from './merge';
import type {V2MetadataRow} from './business-model';
import type {Payload} from './engine';

export type SourceManifest = {version:1; commitOid:string|null; serverRevision:string; sourceCount:number;
  coveredCount:number; excludedCount:number; pendingCount:0; entityDigest:string};

function check(ok:unknown):asserts ok {
  if(!ok)throw Error('client_migration_source_incomplete');
}
function fields(source:Payload,target:Payload,names:string[]){
  for(const key of names)if(Object.hasOwn(source,key))
    check(Object.hasOwn(target,key)&&canonical(source[key])===canonical(target[key]));
}

// Validate the authenticated source itself, independently of the converter.
export async function verifyFrozenSource(ctx:Context, rows:AsyncIterable<V2MetadataRow>, targets:Map<string,string>,
  fence:{commitOid:string|null;serverRevision:string}, boundary:()=>Promise<void>):Promise<SourceManifest>{
  const hash=async (content:string)=>hex(await ctx.crypto.sha256(utf8(content)));
  const matched=new Set<string>();
  const entity=(key:string,deleted=false):Payload=>{
    const encoded=targets.get(key);
    check(encoded);
    const p=JSON.parse(encoded);
    check(p && (p.deleted===true)===deleted);
    matched.add(key);
    return p;
  };
  const deletedChannels=new Set<string>();
  const channels=new Map<string,string>(), books=new Map<string,BookProgress>(), latest=new Map<string,Payload>();
  const articles=new Map<string,Payload>(), states:Payload[]=[];
  const getProgress=(owner:string)=>{
    if(!books.has(owner)){
      const progress=entity('book_progress:'+owner) as unknown as BookProgress;
      check(progress.bookId===owner&&Array.isArray(progress.extraRead)&&Array.isArray(progress.unreadExceptions)&&
        Array.isArray(progress.starredOrdinals)&&Array.isArray(progress.deletedOrdinals));
      books.set(owner,progress);
    }
    return books.get(owner)!;
  };
  let sourceCount=0,excludedCount=0;
  for await (const {kind,id,deleted,value:v,legacy} of rows){
    await boundary();
    sourceCount++;
    switch(kind){
      case 'book': {
        const p=entity('book:'+id,deleted);
        check(p.bookId===id);
        if(deleted)break;
        fields(v,p,['title','chapterCount','sourceHash','instanceId']);
        const body=p.legacyBody as Payload;
        check(legacy&&body&&p.sourceHash===legacy.sourceHash&&body.carrierId===legacy.carrierId&&
          body.packageBytes===legacy.packageBytes&&p.plainTotalBytes===legacy.packageBytes);
        check(canonical(getProgress(id).deletedOrdinals)===canonical(v.deletedChapters??[]));
        break;
      }
      case 'book-reading': {
        if(deleted){excludedCount++;break;}
        const owner=String(v.bookId),n=Number(v.chapterIndex),progress=getProgress(owner);
        check(Number.isSafeInteger(n)&&n>0&&isBookProgressOrdinalRead(progress,n)===!!v.isRead&&
          progress.starredOrdinals.includes(n)===!!v.favoriteSaved);
        const prior=latest.get(owner);
        if(Number(v.readingPositionChangedAt)>0&&(!prior||Number(v.readingPositionChangedAt)>Number(prior.readingPositionChangedAt)||
          (v.readingPositionChangedAt===prior.readingPositionChangedAt&&n>Number(prior.chapterIndex))))latest.set(owner,v);
        break;
      }
      case 'note': {
        const primary=entity('note:'+id,deleted);
        check(primary.noteId===id);
        const verifyNote=async(p:Payload,markdown:string)=>{
          fields(v,p,['title','folderId','pinned','tags','attachments']);
          check(typeof markdown==='string'&&p.contentSha256===await hash(markdown));
          check(noteAssetKeys(markdown).size===0);
          if(p.markdown!==undefined)check(p.markdown===markdown);
          else check((p.contentCid||!markdown)&&p.contentBytes===utf8(markdown).length);
        };
        if(!deleted)await verifyNote(primary,v.markdown as string);
        const records=(v.noteConflicts as {records?:Array<{resolvedAt:number;localMarkdown:string;remoteMarkdown:string}>})?.records;
        for(const conflict of records??[]){
          if(conflict.resolvedAt>0)continue;
          for(const branch of [conflict.localMarkdown,conflict.remoteMarkdown]){
            if(!deleted&&branch===v.markdown)continue;
            const copyId=await hash('v2-note-conflict-v1\n'+await hash(id)+'\n'+await hash(branch));
            const copy=entity('note:'+copyId);
            check(copy.noteId===copyId&&copy.conflictOfNoteId===id);
            await verifyNote(copy,branch);
          }
        }
        break;
      }
      case 'folder':{
        const p=entity('folder:'+id,deleted);
        check(p.folderId===id);
        if(!deleted)fields(v,p,['name','sortOrder']);
        break;
      }
      case 'asset':
        check(deleted); // Active V2 attachments require a driver that can migrate their bodies.
        excludedCount++;
        break;
      case 'source':{
        if(isImportedContentUrl(String(v.url))){excludedCount++;break;}
        const url=canonicalRssUrl(String(v.url),false),channel=await naturalId(ctx,'channel',url);
        const p=entity('channel:'+channel,deleted);
        check(p.channelId===channel);
        if(deleted)deletedChannels.add(channel);
        else {
          check(p.canonicalUrl===url&&p.pinned===!!v.isPinned);
          fields(v,p,['title','folder','sortOrder','useOriginalContent']);
        }
        channels.set(await hash(url),channel);
        if(v.sourceId)channels.set(String(v.sourceId),channel);
        break;
      }
      case 'article':
      case 'rss-state': {
        if(deleted||v.bookIndexRetired===true||v.rssIndexRetired===true){excludedCount++;break;}
        if(kind==='rss-state'){states.push(v);break;}
        const channel=v.rssSourceUrl&&!isImportedContentUrl(String(v.rssSourceUrl))?
          await naturalId(ctx,'channel',canonicalRssUrl(String(v.rssSourceUrl),false)):'';
        const item=String(v.articleId||id);
        articles.set(channel+'\n'+await hash(item),{...v,channel,item,sourceRows:1});
        break;
      }
      default:check(false);
    }
  }
  for(const [id,progress] of books){
    check(matched.has('book:'+id));
    const cursor=latest.get(id);
    check(progress.currentOrdinal===(cursor?.chapterIndex??0)&&progress.currentOffsetBytes===(cursor?.readingPositionBytes??0)&&
      progress.currentProgressMicros===(cursor?.readingProgressMicros??Math.round(Number(cursor?.readingProgress||0)*1e6)));
  }
  for(const state of states){
    const channel=channels.get(String(state.sourceId));
    if(!channel&&!state.favoriteSaved&&!state.watchLaterSaved&&!state.isRead&&!state.readingPositionChangedAt){
      excludedCount++;continue;
    }
    check(channel&&state.articleIdHash);
    const key=channel+'\n'+state.articleIdHash;
    const data:Payload=articles.get(key)??{channel,item:state.articleIdHash,sourceRows:0};
    data.sourceRows=Number(data.sourceRows)+1;
    for(const [clock,property] of [['readingPositionChangedAt','isRead'],['favoriteChangedAt','favoriteSaved'],['watchLaterChangedAt','watchLaterSaved']])
      if(Object.hasOwn(state,property)&&Number(state[clock]||0)>=Number(data[clock]||0)){
        data[property]=state[property];
        data[clock]=state[clock];
      }
    articles.set(key,data);
  }
  for(const data of articles.values()){
    await boundary();
    const {channel,item}=data;
    const saved=data.favoriteSaved||data.watchLaterSaved||data.independentSaved;
    if(saved){
      const key=await naturalId(ctx,'bookmark',channel+'\n'+item);
      const p=entity('bookmark:'+key);
      check(p.bookmarkId===key&&p.itemId===item&&(p.channelId||'')===channel&&p.starred===!!data.favoriteSaved&&
        p.readLater===!!data.watchLaterSaved&&p.independent===!!data.independentSaved&&p.read===!!data.isRead);
    }
    // Removed feeds have no live cursor. Independent saves still require exact bookmark flags.
    if(channel&&!deletedChannels.has(String(channel))&&(data.isRead||data.readingPositionChangedAt)){
      const cursor=entity('channel_cursor:'+channel),id=String(data.v3ItemId??item);
      const time=Number(data.importedAt||data.updatedAt)||0;
      check(cursor.channelId===channel&&Array.isArray(cursor.extraReadItemIds)&&Array.isArray(cursor.unreadExceptionItemIds));
      const read=cursor.extraReadItemIds.includes(id)||(time>0&&time<=Number(cursor.readCursorTimeMs)&&!cursor.unreadExceptionItemIds.includes(id));
      check(read===!!data.isRead);
    }else if(!saved)excludedCount+=Number(data.sourceRows??1); // No saved state and no feed cursor.
  }
  const coveredCount=sourceCount-excludedCount;
  check(matched.size===targets.size&&!!coveredCount===!!targets.size&&!!fence.commitOid===!!sourceCount);
  const entityDigest=await hash(Array.from(targets.keys()).sort().map(key=>key+'\n').join(''));
  return {version:1,commitOid:fence.commitOid,serverRevision:fence.serverRevision,sourceCount,coveredCount,excludedCount,pendingCount:0,entityDigest};
}
