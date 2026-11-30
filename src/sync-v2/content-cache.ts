import {ContentSha256, type Sha256State} from '@podjs/framework/content-sha256';
import {canonical,digest,hexId,uint} from './protocol';
import {openV2,type EnvelopeCrypto,type ObjectKeys} from './sealed';
import {verifySigned,type SigningPort} from './signing';
import {b64} from './wire';
import {readControlRefs} from './control-refs';
import type {ApprovedKey} from './head-pins';
import {recipe,recipeBlock,contentIdFromHash,type ContentRecipe,type ContentRange} from './content-schema';
import type {PriorityItem} from './content-priority';
import type {WatchContentStore} from './content-store';
import type {WatchContentReadHttp} from './content-read-http';

export interface ContentSource {binding:string;size:number;ranges:ContentRange[];assertCurrent():Promise<void>;read(offset:number,length:number):Promise<Uint8Array>;}
export interface QueuedBody extends PriorityItem {bodyRevision:string;recipeOid?:string;opaqueContentId?:string;contentBytes?:number;sourceBinding?:string;}
export interface ObjectPlan {oid:string;total:number;cache:string;receipt?:any;confirmedOffset?:number;reservation?:{id:string;expires:number};}
export interface BodyPlan {direction:'upload'|'download';item:QueuedBody;phase:'blocks'|'recipe'|'refs'|'availability'|'done'|'evicted';cacheEpoch?:string;sharedCiphertext?:boolean;offset:number;hash:Sha256State;recipe:ContentRecipe|null;object:ObjectPlan|null;recipeObject:ObjectPlan|null;refs?:any;receipt?:any;}

export interface ContentCacheOptions {
 source:(binding:string)=>Promise<ContentSource>;
 approved:(id:string)=>Promise<ApprovedKey>;
 alias:string;
 yieldControl:()=>Promise<void>;
 assertCurrent:()=>Promise<void>;
}

export class WatchContentCache<Remote extends WatchContentReadHttp = WatchContentReadHttp, Options extends ContentCacheOptions = ContentCacheOptions> {
 constructor(readonly store:WatchContentStore,readonly remote:Remote,readonly crypto:EnvelopeCrypto&SigningPort,
  readonly keys:ObjectKeys,readonly options:Options){}
 protected get scope(){return this.remote.http.scope;}
 protected key(item:Pick<QueuedBody,'entityKey'|'bodyRevision'>){hexId(item.entityKey,64);hexId(item.bodyRevision,32);return digest([item.entityKey,item.bodyRevision]);}
 async businessBinding(entityKey:string){return (await this.store.get('business:'+entityKey))?.value??null;}
 /** Return authenticated, complete sealed recipe/blob sources. Cleanup uses
  * bounded stats plus the durable completed AEAD/hash witness; N07 additionally
  * authenticates every necessary object, one <=256KiB object at a time. */
 async authenticatedClosure(entityKey:string,bodyRevision:string,expectedRecipe:string|undefined,verifyBodies:boolean,readOnly=false,check?:()=>Promise<void>){
  const key=this.key({entityKey,bodyRevision} as QueuedBody),saved=await this.store.get<BodyPlan>('body:'+key);
  if(!saved||!['done','evicted'].includes(saved.value.phase))throw Error('closure_incomplete');
  const b=saved.value,r=recipe(b.recipe),ro=b.recipeObject;if(!ro||expectedRecipe&&ro.oid!==expectedRecipe||r.entityKey!==entityKey||r.bodyRevision!==bodyRevision)throw Error('body_revision_changed');
  if(new ContentSha256(b.hash).finish()!==r.plaintextSha256||b.hash.length!==r.totalPlainBytes||contentIdFromHash(this.keys.id,this.scope,'recipe',r.plaintextSha256)!==r.opaqueContentId)throw Error('hash_mismatch');
  const epoch=!b.sharedCiphertext&&b.cacheEpoch?b.cacheEpoch+':':'',objects=[{oid:ro.oid,cache:ro.cache,size:ro.total},...r.blocks.map((block,index)=>({oid:block.oid,cache:b.direction==='upload'?'prepared:'+key+':'+index:'download:'+epoch+block.oid,size:0}))];
  for(let at=0;at<objects.length;at+=32){const page=objects.slice(at,at+32),stats=await this.store.files.stat(page.map(o=>this.store.path(o.cache)));if(stats.length!==page.length)throw Error('closure_incomplete');
   for(let i=0;i<page.length;i++){const stat=stats[i]!,object=page[i]!;if(!stat.exists||stat.size<16||stat.size>266264||object.size&&object.size!==stat.size)throw Error('closure_incomplete');
    if(b.direction==='download'){if(!stat.checkpoint||stat.durableOffset!==stat.size)throw Error('closure_incomplete');const checkpoint=JSON.parse(stat.checkpoint);if(checkpoint.oid!==object.oid||checkpoint.totalBytes!==stat.size||checkpoint.binding!==this.store.prefix)throw Error('closure_incomplete');}
    object.size=stat.size;}}
  const assertCurrent=async()=>{await this.options.assertCurrent();if(b.direction==='upload'){if(!b.item.sourceBinding)throw Error('source_identity_missing');const source=await this.options.source(b.item.sourceBinding);if(source.binding!==b.item.sourceBinding||source.size!==r.totalPlainBytes)throw Error('body_revision_changed');await source.assertCurrent();}const latest=await this.store.get('body:'+key);if(!latest||latest.revision!==saved.revision)throw Error('body_revision_changed');};
  const rawRecipe=await this.store.bytes(ro.cache,ro.total),opened=await openV2(this.crypto,this.keys.id,this.keys.readContentKey??this.keys.content,this.scope,ro.oid,rawRecipe);
  if(!this.keys.readContentKey&&opened.header.keyVersion!==this.keys.version||canonical(recipe(opened.value))!==canonical(r))throw Error('body_revision_changed');
  if(b.refs){const refs=b.refs,deviceId=refs.authorDeviceId;
   if(deviceId){const approved=await this.options.approved(deviceId);if(approved.keyId!==refs.keyId)throw Error('signature_invalid');await verifySigned(this.crypto,approved.publicKey,'wrss.sync.v2/recipe-refs-sign',refs.body,refs.signature);}
   else {const publicKey=await this.crypto.signingKey(this.options.alias,false);await verifySigned(this.crypto,b64(publicKey),'wrss.sync.v2/recipe-refs-sign',refs.body,refs.signature);}
   if(canonical(refs.body)!==canonical({scope:this.scope,recipeOid:ro.oid,blobOids:r.blocks.map(block=>block.oid)}))throw Error('closure_incomplete');
  }else {const http=readOnly?this.remote.http.readOnly(check):this.remote.http,window=await http.negotiate([],[]);await readControlRefs(http,this.crypto,this.options.approved,window.windowId,{type:'recipe',oid:ro.oid,value:r});}

  if(verifyBodies){const hash=new ContentSha256();for(let i=0;i<r.blocks.length;i++){const object=objects[i+1]!,block=r.blocks[i]!,raw=await this.store.bytes(object.cache,object.size),value=await openV2(this.crypto,this.keys.id,this.keys.readContentKey??this.keys.content,this.scope,object.oid,raw);if(!this.keys.readContentKey&&value.header.keyVersion!==this.keys.version)throw Error('unsupported_feature');recipeBlock(r,i,value.plain,this.keys.id,this.scope);hash.update(value.plain);await this.options.yieldControl();}if(hash.finish()!==r.plaintextSha256)throw Error('hash_mismatch');}
  await assertCurrent();
  return {item:b.item,recipe:r,recipeOid:ro.oid,objects:[...new Map(objects.map(object=>[object.oid,{oid:object.oid,size:object.size,read:async(offset:number,length:number)=>{uint(offset);uint(length,65536);if(offset>object.size-length)throw Error('invalid_range');await assertCurrent();const data=await this.store.bytes(object.cache,object.size,offset,length);await assertCurrent();return data;}}])).values()]};
 }
}
