import {lengthPrefix} from '@podjs/framework/crypto';
import {NOTE_PARTS_FEATURE, NOTE_PART_PHASES, type NoteParts} from './note-parts';
import type {SqlCancellationCheck} from '../core/types';
import {classifyLibraryClear,libraryClearMessage} from '../core/library-clear';
import type {DomainVectorProvider} from './domain-fast-path';
import type {AfterReadingAck} from '../books/reading-delta';
import type {SyncEventLog} from '../logs/sync-events.ts';
import {TEEN_RSS_DISABLED} from '../settings/teen-mode-policy.ts';
import {remoteInputUrl} from "../remote-input/inbox.ts";
import {tokenUsageOptInt} from './token-usage.ts';
import {ACTION_OPEN_PAIRING,type JsonObject} from './protocol.ts';
import type {SyncActionContext} from './session.ts';
import {syncNotes,type NoteSyncRepository} from './note-actions.ts';
import {syncAccount,type AccountUriParse} from './account-actions.ts';
import {pullSavedItems,type SavedLinkType} from './saved-links.ts';
import type {AccountSyncTelemetry} from './account-telemetry.ts';
import type {WatchAccountIdentity,WatchAccountStore} from '../account/store.ts';
import {debugLogMaxChars,type DebugLogReply} from './diagnostic-log.ts';
import {SYNC_V2_PRODUCT} from '../sync-v2/gate';
import {noteAssetIntake,type BoundLocalTransferIntake,type NoteAssetIntake,type LocalTransferIntake} from '../sync-v2/local-transfer-intake';
import {isLibraryOwnerMismatch,LIBRARY_OWNER_MISMATCH} from '../account/store';
import {watchAccountBinding} from './account-binding.ts';
export function createApplicationActionHandler(ports:{remoteInputEnabled?:()=>boolean;domainVectors?:DomainVectorProvider;legacyIntake?:BoundLocalTransferIntake;notePartsAccount?:{store:WatchAccountStore;intake:LocalTransferIntake};books?:{apply(request:JsonObject,session?:object,afterAck?:AfterReadingAck,checkCancelled?:SqlCancellationCheck,streamLegacyBook?:boolean):Promise<JsonObject>};notes:NoteSyncRepository;noteParts?:NoteParts;deviceId():Promise<string>;notesChanged():void;requestPairingPage?:(session:object)=>boolean|Promise<boolean>;clearLibrary?:(context?:SyncActionContext)=>Promise<void>;accountStore?:Pick<WatchAccountStore,'save'>&Partial<Pick<WatchAccountStore,'read'|'checkTransferOwner'>>;accountBindingHash?:(bytes:Uint8Array)=>string|Promise<string>;accountUriParse?:AccountUriParse;accountChanged?:()=>void;accountStateRoot?:()=>Promise<string>;accountTelemetry?:AccountSyncTelemetry;readSavedLinks?:(type:SavedLinkType)=>Promise<string[]>;readDebugLog?:(maxChars:unknown)=>DebugLogReply|Promise<DebugLogReply>;noteAssets?:{apply(request:JsonObject,intake?:NoteAssetIntake,check?:()=>void,session?:object):Promise<JsonObject>;inventory?(rows:unknown):Promise<unknown[]>;closeSession?(session:object):Promise<void>};readTokenUsage?(limit:number):Promise<JsonObject[]>;readTokenUsagePage?(options:{limit:number;afterId:number;usageEpoch?:string}):Promise<import('./token-usage').TokenUsagePage>;readerSync?:{apply(request:JsonObject):Promise<JsonObject>};previewReader?(request:JsonObject):JsonObject}){
 const fallbackSession={};
 const noteAccounts=new WeakMap<object,{epoch:number;account:WatchAccountIdentity|null}>();
 const confirmNoteAccount=async(context:SyncActionContext)=>{
  const store=ports.notePartsAccount?.store;
  if(!store)return;
  const epoch=store.librarySessionGeneration(),account=await store.read();
  const fence=noteAccounts.get(context.session);
  context.checkCancelled?.();
  if(store.librarySessionGeneration()!==epoch||fence&&(fence.epoch!==epoch||
     fence.account?.userId!==account?.userId||fence.account?.backendBaseUrl!==account?.backendBaseUrl))throw Error('AUTH_REVOKED');
  const bound=fence??{epoch,account};
  noteAccounts.set(context.session,bound);
  return bound;
 };
 const accountBinding=ports.accountStore?.read&&ports.accountBindingHash
  ?async(noteContext?:SyncActionContext)=>{
   const fence=noteContext?await confirmNoteAccount(noteContext):undefined;
   const reply=await watchAccountBinding({read:()=>fence?Promise.resolve(fence.account):ports.accountStore!.read!()},ports.accountBindingHash!);
   if(fence&&ports.notePartsAccount!.store.librarySessionGeneration()!==fence.epoch)throw Error('AUTH_REVOKED');
   return reply;
  }:undefined;
 const handler=async(request:JsonObject,diagnostic?:SyncEventLog,context?:SyncActionContext):Promise<JsonObject>=>{
  if(request.action===ACTION_OPEN_PAIRING){
   let opened=false;
   try{opened=await ports.requestPairingPage?.(context?.session??fallbackSession)===true;}catch{}
   return {success:true,action:ACTION_OPEN_PAIRING,opened};
  }
  try{
   const check=context?.checkCancelled&&Object.assign(()=>context.checkCancelled!(),{onCancel:context.onCancel});
   if(request.action==='syncBooks'&&ports.books){
    return await ports.books.apply(request,context?.session??fallbackSession,context?.afterAppliedAck,check,context?.legacyChunkResume?.()===true);
   }
   if(request.action==='ping')return {success:true,action:'pong',nonce:typeof request.nonce==='string'?request.nonce:''};
   if(request.action==='remoteInput'){if(ports.remoteInputEnabled?.()===false)return {success:false,message:TEEN_RSS_DISABLED};if(!remoteInputUrl(request.url))throw new Error('缺少 RSS URL');return {success:true,action:'remoteInput'};}
   if(request.action==='pullSavedItems'&&ports.readSavedLinks)return await pullSavedItems(request,ports.readSavedLinks);
   if(request.action==='clearLibrary'&&ports.clearLibrary){await ports.clearLibrary(context);return {success:true,action:'clearLibrary'};}
   if(request.action==='syncAccount'&&ports.accountStore)return await syncAccount(request,ports.accountStore,ports.deviceId,ports.accountUriParse,ports.accountChanged,ports.accountTelemetry,ports.accountStateRoot);
   if(request.action==='previewReader'&&ports.previewReader)return ports.previewReader(request);
   if(request.action==='syncReader'&&ports.readerSync)return await ports.readerSync.apply(request);
   if(request.action==='syncLlmTokenUsage'&&request.afterId!==undefined){if(!ports.readTokenUsagePage)throw Error('Usage cursors unavailable');return {success:true,action:'syncLlmTokenUsage',...await ports.readTokenUsagePage({limit:request.limit===undefined?200:request.limit as number,afterId:request.afterId as number,usageEpoch:request.usageEpoch as string|undefined})};}
   if(request.action==='syncLlmTokenUsage'&&ports.readTokenUsage){const records=await ports.readTokenUsage(tokenUsageOptInt(request,'limit',200));return {success:true,action:'syncLlmTokenUsage',count:records.length,records};}
   if(request.action==='pullDebugLog'&&ports.readDebugLog)return await ports.readDebugLog(debugLogMaxChars(request));
   if(request.action==='syncNoteAsset'&&ports.noteAssets){const intake=SYNC_V2_PRODUCT.syncV2&&ports.legacyIntake?noteAssetIntake(ports.legacyIntake,1,String(request.deviceId??'phone'),check??(()=>{})):undefined;const response=await ports.noteAssets.apply(request,intake,check,context?.session??fallbackSession);if(response.complete&&!response.alreadyPresent)ports.notesChanged();return response;}
   if(request.action==='syncNotes'&&NOTE_PART_PHASES.includes(String(request.phase))){
    if(!ports.noteParts||request[NOTE_PARTS_FEATURE]!==true)throw Error('note_parts_not_negotiated');
    const device=await ports.deviceId(),session=context?.session??fallbackSession;
    const binding=ports.notePartsAccount;
    let response:JsonObject;
    if(binding){
     const {store,intake}=binding;
     const fence=noteAccounts.get(session);
     if(!fence)throw Error('AUTH_REVOKED');
     const {epoch,account}=fence;
     const guard:SqlCancellationCheck=Object.assign(()=>{
      check?.();
      if(store.librarySessionGeneration()!==epoch)throw Error('AUTH_REVOKED');
     },{onCancel:(cancel:()=>void)=>{
      const offSession=check?.onCancel?.(cancel);
      const offAccount=store.subscribe(()=>{if(store.librarySessionGeneration()!==epoch)cancel();});
      if(store.librarySessionGeneration()!==epoch)cancel();
      return ()=>{offSession?.();offAccount();};
     }});
     response=await store.withLibraryAccount(account,async()=>{
      guard();
      const scope=account?await ports.accountBindingHash!(lengthPrefix(account.backendBaseUrl,account.userId)):'unbound';
      const bound:BoundLocalTransferIntake|undefined=account&&SYNC_V2_PRODUCT.syncV2
       ?apply=>intake(account,device,apply):undefined;
      const reply=await ports.noteParts!.apply(request,scope,device,bound,guard);guard();return reply;
     });
    }else{
     const account=await accountBinding?.();
     response=await ports.noteParts.apply(request,String(account?.userIdHash??'unbound'),device,ports.legacyIntake,check);
    }
    if(request.phase==='noteApply'&&Number(response.applied)>0)ports.notesChanged();
    return response;
   }
   if(request.action==='syncNotes'){const assets=request.assetManifest===undefined?undefined:await ports.noteAssets?.inventory?.(request.assetManifest);const response=await syncNotes(request,ports.notes,ports.deviceId,ports.legacyIntake,check);if(Number(response.applied)>0)ports.notesChanged();return assets?{...response,assetManifest:assets}:response;}
   return {success:false,message:'未知蓝牙同步动作：'+String(request.action??''),errorCode:'unsupported_action'};
  }catch(error){if(isLibraryOwnerMismatch(error))return {success:false,action:request.action,errorCode:LIBRARY_OWNER_MISMATCH,message:'本机资料属于其他账号'};if(request.action==='clearLibrary'){const failure=classifyLibraryClear(error,'database');diagnostic?.event('clearLibrary.failed',{errorCode:failure.code},'E');return {success:false,action:'clearLibrary',errorCode:failure.code,retryable:true,message:libraryClearMessage(failure.code)};}diagnostic?.event("request.handle.failed",{message:"<redacted>"},"E");const message=error instanceof Error?error.message:String(error);return {success:false,message,...(message==='BUSINESS_REJECTED'?{errorCode:message}:{})};}
 };
 return Object.assign(handler,{checkTransferOwner:ports.accountStore?.checkTransferOwner?.bind(ports.accountStore),accountBinding,confirmNoteAccount,closeSession:(session:object)=>ports.noteAssets?.closeSession?.(session),legacyIntake:ports.legacyIntake,domainVectors:ports.domainVectors,capabilities:{...(ports.domainVectors?{supportsDomainFastPathV2:true}:{}),...(ports.books?{supportsBookSyncV1:true,supportsBookReadingDeltaV1:true}:{}),supportsNoteManifestV2:true,...(ports.books&&ports.readerSync?{supportsLegacyChunkResumeV1:true}:{}),...(ports.noteParts?{[NOTE_PARTS_FEATURE]:true}:{}),supportsNoteAssetInventory:!!ports.noteAssets?.inventory,supportsTokenUsageCursor:!!ports.readTokenUsagePage,supportsRssCanonicalIds:true,supportsFullMetadataOnlyArticles:true,supportsReaderPresets:!!ports.readerSync,supportsReaderAssets:!!ports.readerSync,supportsResourceChunkAck:!!ports.readerSync,supportsReaderPresetPreview:!!ports.previewReader}});
}
