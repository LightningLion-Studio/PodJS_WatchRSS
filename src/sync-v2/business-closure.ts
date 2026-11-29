/** Product business -> P3A authenticated object closure. No synthetic source,
 * raw proof booleans or arbitrary OID lists can supply recovery bytes here. */
import {openV2} from './sealed';
import {recipe} from './content-schema';
import {signedAvailability} from './service-key';
import {businessBodyWitness,isBodyTombstone,sameIndependentIdentity} from './body-binding';
import {noteAssetKeys} from '../notes/cloud-assets';
import {conflictTexts,validateSet} from './note-conflict-set';
import {fromWire} from './business';
import {canonical,entityKey,hexId,type Kind} from './protocol';
import type {WatchProjectionStore} from './store';
import type {WatchContentEngine} from './content-engine';
import {recoveryBusiness,type ChoiceRecoveryValue,type NativeBodySource,type RecoveryDelta} from './recovery';
import type {CachedBody} from './space-store';
import type {SyncState} from './state';
import type {ChoiceWriteWitness} from './account-control';
import type {BookState} from '../books/protocol';
export type NativeArticleRecoveryProof=(logicalId:string,entityKey:string,expectedRevision:string|null)=>Promise<boolean|NativeBodySource>;
export type NativeBookRecoveryProof=(book:BookState,entityKey:string,expectedRevision:string|null)=>Promise<boolean|NativeBodySource>;
export type RecoveryRowWitness={state:SyncState;candidate:any;cloud:any};
export class WatchBusinessClosure {
 constructor(readonly projection:WatchProjectionStore,readonly content:WatchContentEngine,private readonly nativeArticleRecovery?:NativeArticleRecoveryProof,private readonly nativeBookRecovery?:NativeBookRecoveryProof){}
 private async record(id:string,cloudOnly=false,readOnly=false,captured?:SyncState,witness?:RecoveryRowWitness){
  hexId(id,64);const state=witness?.state??captured??await(readOnly?this.projection.readStableState():this.projection.readState()),current=state.cloud?.current;
  const cloud=state.account&&current?.commitOid===state.account.oid?(witness?witness.cloud:await this.projection.cloudRow(current.treeRoot,id)):null;
  const candidate=cloudOnly?null:witness?.candidate??await this.projection.readCandidate(id),entry=candidate??cloud;
  if(!entry||!entry.meta||!entry.state||entry.meta.entityKey!==id||entry.state.entityKey!==id)throw Error('source_identity_missing');
  const kind:Kind=entry.meta.kind,logicalId=entry.meta.logicalId,value=fromWire(kind,entry.meta.payload,entry.state.payload);
  const businessId=kind==='article'?value.articleId:kind==='book'?value.bookId:kind==='book-reading'?value.bookId+':'+value.chapterIndex:kind==='rss-state'?value.sourceId+':'+value.articleIdHash:kind==='source'?value.url:kind==='note'?value.noteId:kind==='folder'?value.folderId:value.assetId;
  if(businessId!==logicalId||entityKey(this.content.keys.id,this.content.remote.http.scope.repoId,kind,logicalId)!==id)throw Error('source_identity_missing');
  return {id,kind,logicalId,value,entry,cloud,state};
 }
 private async body(record:Awaited<ReturnType<WatchBusinessClosure['record']>>,verifyBytes:boolean){
  const {id,kind,logicalId,value,cloud}=record,binding=await this.content.businessBinding(id);
  let revision:string,recipeOid:string|undefined;
  if(binding){if(binding.entityKey!==id||binding.kind!==kind||binding.logicalId!==logicalId||binding.bodyWitness!==businessBodyWitness(kind,value))throw Error('source_identity_missing');revision=binding.bodyRevision;}
  else {
   const nativeProof=kind==='article'&&this.nativeArticleRecovery?this.nativeArticleRecovery.bind(this,logicalId)
    :kind==='book'&&this.nativeBookRecovery?this.nativeBookRecovery.bind(this,value as BookState):undefined;
   if(nativeProof){
    const selected=cloud&&!cloud.row.deleted&&sameIndependentIdentity(kind,record.entry,cloud)?cloud.row.bodyRevision:null;
    try{
     const native=await nativeProof(id,selected);
     if(native===true)return;
     if(native)return {nativeBody:native,objects:[]};
    }
    catch(error){if(error instanceof Error)Object.assign(error,{recoverySource:'native-unreadable'});throw error;}
   }
   if(!cloud||canonical(recoveryBusiness(cloud.meta.kind,fromWire(cloud.meta.kind,cloud.meta.payload,cloud.state.payload)))!==canonical(recoveryBusiness(kind,value))||!cloud.row.recipeOid)throw Object.assign(Error('closure_incomplete'),{recoverySource:nativeProof?'native-replacement':'missing-binding'});
   revision=cloud.row.bodyRevision;recipeOid=cloud.row.recipeOid;
  }
  let closure:Awaited<ReturnType<WatchContentEngine['authenticatedClosure']>>;
  try{closure=await this.content.authenticatedClosure(id,revision,recipeOid,verifyBytes);}
  catch(error){if(error instanceof Error)Object.assign(error,{recoverySource:'cached-closure'});throw error;}
  if(binding&&closure.item.sourceBinding!==undefined&&closure.item.sourceBinding!==binding.sourceBinding)throw Error('body_revision_changed');
  return closure;
 }
 private async collect(id:string,expected:Record<string,any>|undefined,verifyBytes:boolean,seen:Set<string>,objects:Map<string,any>,attachment=false,archivedBodies?:ReadonlySet<string>,captured?:SyncState,witness?:RecoveryRowWitness):Promise<Awaited<ReturnType<WatchBusinessClosure['record']>>&{nativeBody?:NativeBodySource}>{
  const record=await this.record(id,false,false,captured,witness);
  if(expected&&canonical(recoveryBusiness(record.kind,record.value))!==canonical(recoveryBusiness(record.kind,expected)))throw Error('choice_stale');
  if(!attachment&&(isBodyTombstone(record.entry)||record.kind==='article'&&record.value.deleted===true))return record;
  if((record.kind==='article'||record.kind==='book')&&archivedBodies?.has(id))return record;
  if(seen.has(id))return record;seen.add(id);
  if(record.kind==='note'){
   // Note Markdown is authenticated inline state. Only its necessary image
   // objects need a body pin; include base and every resolved conflict too.
   const texts=[record.value.markdown,record.value.baseMarkdown];
   if(record.value.noteConflicts){validateSet(record.logicalId,record.value.noteConflicts);texts.push(...conflictTexts(record.value.noteConflicts));}
   const assets=new Set<string>();for(const text of texts)for(const asset of noteAssetKeys(text))assets.add(asset);
   for(const asset of [...assets].sort()){
    const assetKey=entityKey(this.content.keys.id,this.content.remote.http.scope.repoId,'asset',asset),image=await this.record(assetKey);
    if(image.kind!=='asset'||image.logicalId!==asset||image.value.assetId!==asset)throw Error('closure_incomplete');
    await this.collect(assetKey,undefined,verifyBytes,seen,objects,true,archivedBodies,record.state);
   }
  }else if(['article','book','asset'].includes(record.kind)){
   const closure=await this.body(record,verifyBytes);
   if(closure&&'nativeBody' in closure){
    if(verifyBytes)throw Error('closure_incomplete');
    return {...record,nativeBody:closure.nativeBody};
   }
   for(const object of closure?.objects??[])objects.set(object.oid,object);
  }else if(!['folder','source','rss-state','book-reading'].includes(record.kind))throw Error('unsupported_feature');
  return record;
 }
 /** Identity, immutable timestamps and body classification come from the
  * authenticated current business row. Open/edit witnesses are caller-owned. */
 async cachedBody(id:string,access:{lastOpenedAtMillis:number|null;openedNow:boolean;dirty:boolean}):Promise<CachedBody|null>{
  const r=await this.record(id,true);if(r.kind==='note')return null;
  if(!['article','book','asset'].includes(r.kind)||!r.cloud?.row.recipeOid||r.cloud.row.deleted)throw Error('closure_incomplete');
  const row=r.cloud.row,body=await this.content.authenticatedClosure(id,row.bodyRevision,row.recipeOid,false),kind=r.kind==='asset'?'memo':r.kind==='book'||body.item.importedFile?'import':'rss';
  return {item:{entityKey:id,bodyRevision:row.bodyRevision,recipeOid:row.recipeOid,scope:this.content.remote.http.scope,kind,...(r.kind==='asset'?{parentKind:'memo'}:{}),addedAtMillis:row.addedAtMillis,addedAtSource:r.cloud.meta.addedAtSource,localBytes:row.contentBytes,...access},metadata:{businessId:r.logicalId,addedAt:row.addedAtMillis,title:r.value.title??r.value.originalFilename??''},status:'ready',plaintextSha256:body.recipe.plaintextSha256};
 }
 async recoveryValue(id:string,witness?:RecoveryRowWitness):Promise<ChoiceRecoveryValue>{const objects=new Map<string,any>(),record=await this.collect(id,undefined,false,new Set(),objects,false,undefined,undefined,witness);return {kind:record.kind,value:recoveryBusiness(record.kind,record.value),bodyRefs:[...objects.keys()].sort(),...(record.nativeBody?{nativeBody:record.nativeBody}:{})};}
 async source(refs:string[],changes:RecoveryDelta['changes'],archivedBodies?:ReadonlySet<string>,witness?:ChoiceWriteWitness){
  const before=await this.projection.readState(),objects=new Map<string,any>(),seen=new Set<string>();
  if(witness&&canonical(witness.basis)!==canonical(before))throw Error('choice_stale');
  for(const change of changes)if(change.kind==='set'){
   const local=witness?.local.get(change.id);
   const row=local&&{state:before,candidate:local.candidate,cloud:witness?.cloud.get(change.id)?.verifiedCloud??null};
   await this.collect(change.id,change.value,true,seen,objects,false,archivedBodies,before,row);
  }
  const required=[...objects.keys()].sort();if(canonical(refs)!==canonical(required))throw Error('closure_incomplete');
  const after=await this.projection.readState();if(canonical(before)!==canonical(after))throw Error('choice_stale');
  return required.map(id=>objects.get(id)!);
 }
 /** Release the BODY owner after upload acknowledgement and fresh current
  * closure receipts. Later title/reading/inline state edits do not change a
  * pinned recipe's identity. Read recipes from the durable edit owner. */
 async acknowledgeRecovery(delta:RecoveryDelta,read:(ref:string)=>Promise<Uint8Array[]>,now:()=>number|null,check?:()=>Promise<void>){
  const before=await this.projection.readStableState(),scope=this.content.remote.http.scope;
  if(!before.account||before.pendingChoice||before.hasUnsentEdits||before.cloud?.current?.commitOid!==before.account.oid)throw Error('closure_incomplete');
  const guard=async()=>{await check?.();if(canonical(before)!==canonical(await this.projection.readStableState()))throw Error('choice_stale');};
  const refs=new Set<string>();let expiresAtMillis=Number.MAX_SAFE_INTEGER;
  for(const ref of delta.bodyRefs.filter(ref=>ref.startsWith('recipe:'))){
   const parts=await read(ref),size=parts.reduce((n,p)=>n+p.length,0);if(size>266264)throw Error('object_too_large');const raw=new Uint8Array(size);let at=0;for(const part of parts){raw.set(part,at);at+=part.length;}
   const opened=await openV2(this.content.crypto,this.content.keys.id,this.content.keys.readContentKey??this.content.keys.content,scope,ref,raw),body=recipe(opened.value),r=await this.record(body.entityKey,true,true),row=r.entry.row;
   if(!row||row.deleted||!['article','book','asset'].includes(r.kind)||(!this.content.keys.readContentKey&&opened.header.keyVersion!==this.content.keys.version)||row.recipeOid!==ref||body.bodyRevision!==row.bodyRevision||body.opaqueContentId!==row.opaqueContentId||body.totalPlainBytes!==row.contentBytes)throw Error('body_revision_changed');
   const blobOids=body.blocks.map(b=>b.oid),expected={entityKey:body.entityKey,bodyRevision:row.bodyRevision,recipeOid:ref,blobOids};refs.add(ref);for(const oid of blobOids)refs.add(oid);
   await guard();const response=await this.content.remote.availability(expected,true,guard),time=now();if(time===null)throw Error('clock_unknown');
   await guard();const signed=await signedAvailability(this.content.remote.http.servicePin!,this.content.crypto,response.receipt,scope,expected,time,true);
   if(signed.status!=='cloud-ready'||signed.expiresAtMillis<=time)throw Error('closure_incomplete');expiresAtMillis=Math.min(expiresAtMillis,signed.expiresAtMillis);
  }
  if(canonical([...refs].sort())!==canonical(delta.bodyRefs))throw Error('closure_incomplete');
  if(canonical(before)!==canonical(await this.projection.readStableState()))throw Error('choice_stale');return {expiresAtMillis};
 }
 /** Metadata/stat-only cleanup proof. The controller obtains and verifies a
  * fresh SignedAvailability before its atomic placeholder/retirement commits. */
 async cloudProof(body:CachedBody,check?:()=>Promise<void>){
  const r=await this.record(body.item.entityKey,true,true),row=r.entry.row,state=r.state;
  if(!state.account||state.hasUnsentEdits||state.pendingChoice||!row||row.deleted||row.recipeOid!==body.item.recipeOid||row.bodyRevision!==body.item.bodyRevision)throw Error('closure_incomplete');
  const guard=async()=>{await check?.();if(canonical(state)!==canonical(await this.projection.readStableState()))throw Error('choice_stale');};
  await guard();const descriptor=await this.content.authenticatedClosure(row.entityKey,row.bodyRevision,row.recipeOid,false,true,guard);
  const kind=r.kind==='book'?'import':r.kind==='article'?(descriptor.item.importedFile?'import':'rss'):'memo';
  if(body.item.kind!==kind||body.item.addedAtMillis!==row.addedAtMillis||body.item.addedAtSource!==r.entry.meta.addedAtSource)throw Error('closure_incomplete');
  return {accountOid:state.account.oid,scope:this.content.remote.http.scope,entityKey:row.entityKey,bodyRevision:row.bodyRevision,recipeOid:row.recipeOid,blobOids:descriptor.recipe.blocks.map(b=>b.oid),keyVersion:this.content.keys.version,authenticated:true};
 }
}
