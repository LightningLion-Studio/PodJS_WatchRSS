import {WatchCloudCodec} from '../cloud/codec';
import {createCloudHostPrimitives} from '../cloud/host-primitives';
import type {openApplicationSyncV2Core} from '../sync-v2/application-core';
import {bodyObjectName, carrierBodyRevision, verifyCarrier} from '../sync-v2/body-channel-codec';
import type {SyncState} from '../sync-v2/state';
import type {Status} from './http';
import {SyncV3Error} from './http';
import {openLegacyManifest} from './legacy';
import {canMigrateOnWatch, migrateWatchMetadata, type WatchMigrationPower} from './migration';
import {v2MetadataIntents, type V2MetadataRow} from './v2-migration-source';
import {stageNoteBody} from './note-body';
import {SyncV3MigrationHttp} from './migration-http';
import {watchAppVersion} from '../core/app-version';
import config from '../../pod.config.json';
import {verifyFrozenSource} from './migration-source-check';
import {bindNaturalIdKey,canonical,context,utf8,watchCrypto} from './crypto';

function pendingWork(state:SyncState){
  const cloud=state.cloud;
  return state.pendingChoice||state.hasUnsentEdits||cloud?.pendingPublish||cloud?.preparingPublication||
    cloud?.pendingCloudChoice||cloud?.pendingApplied||cloud?.blockedCommitOid||cloud?.witnessConflict||
    (state.localChangeRevision!==undefined&&state.localChangeRevision!==(state.acknowledgedLocalChangeRevision??'0'))||
    Object.values(cloud?.detachedPublications??{}).some(plan=>(plan as {outcome?:string})?.outcome==='unknown')||
    Object.keys(cloud?.unopenableNotes??{}).length>0;
}

export async function migrateV2Head(options: Pick<Parameters<typeof openApplicationSyncV2Core>[0],'account'|'host'|'transport'|'keys'|'legacyDeviceId'> & {sync3Enabled?:()=>Promise<boolean>},
  input: NonNullable<NonNullable<Awaited<ReturnType<typeof openApplicationSyncV2Core>>>['migrationInput']>,
  status:Status,power:WatchMigrationPower){
  const {account, host, transport, keys}=options;
  const {store, bodyHttp, scope, crypto, approved:readApproved, content, assertCurrent}=input;
  const enabled=canMigrateOnWatch(power)&&(await options.sync3Enabled?.().catch(()=>false))===true;
  if(!enabled)return 'ineligible';
  const state=await store.readState();
  if(pendingWork(state))return 'ineligible';
  const guard={require(){}};
  const ports=createCloudHostPrimitives(host,guard);
  const ctx=context(watchCrypto(host,ports.crypto.sha256),account.userId.toLowerCase(),version=>keys.accountKey(account.userId,version));
  bindNaturalIdKey(ctx,status,keys.verifiedFirstVersion?.(account.userId));
  const api=new SyncV3MigrationHttp(transport,account.backendBaseUrl,async()=>({
    token:(await assertCurrent()).watchDeviceToken,deviceId:options.legacyDeviceId,appVersionCode:config.versionCode,appVersion:watchAppVersion,
  }));
  const codec=new WatchCloudCodec(ports.crypto,guard);
  let libraryId:string|undefined,commitOid:string|null,root:string|undefined,rowCount=0;
  // Retain only authenticated descriptor facts, never a pointer to the converter's object.
  const carriers=new Map<string,NonNullable<V2MetadataRow['legacy']>>();
  const rows=async function*(inventory=false,boundary?:()=>Promise<void>):AsyncGenerator<V2MetadataRow>{
   if(!root){if(rowCount)throw Error('client_migration_metadata_unavailable');return;}
   let after='',seen=0;
   for(;;){
    const page=await store.cloudRows(root,after,4,384*1024);
    if(!page.length)break;
    for(const item of page){
     await boundary?.();
     if(item.row.entityKey<=after||item.unopenable)throw Error('client_migration_metadata_unavailable');
     const {kind,logicalId:id}=item.meta;
     const value={...item.meta.payload,...item.state.payload};
     const deleted=!!item.row.deleted;
     let legacy:V2MetadataRow['legacy'];
     const bindingKey=item.row.entityKey+'\n'+item.row.bodyRevision;
     if(inventory)legacy=carriers.get(bindingKey);
     if(!inventory&&kind==='book'&&!deleted){
      if(!item.row.bodyRevision)throw Error('client_migration_carrier_missing');
      const binding={logicalId:id,kind:'book' as const,entityKey:item.row.entityKey,bodyRevision:item.row.bodyRevision};
      const page=await bodyHttp.list(binding.entityKey,binding.bodyRevision);
      for(const {carrierId,descriptor} of page.carriers){
       const approved=await readApproved(descriptor.body.authorDeviceId);
       if(approved.deviceId!==descriptor.body.authorDeviceId)throw Error('signature_invalid');
       await verifyCarrier(descriptor,scope,binding,crypto,approved.publicKey);
       const key=(await content.at(descriptor.body.keyVersion)).key.slice();
       try{
        const desc=descriptor.body;
        // Preflight reads the signed V2 manifest without acquiring a provisional V3 library.
        const scratch=new Map<string,Uint8Array>();
        const wire=libraryId?await api.legacyObject(carrierId,desc.manifest.sha256,undefined,libraryId):
          await bodyHttp.download(carrierId,desc.manifest.sha256,desc.manifest.sizeBytes,{
           read:async path=>scratch.get(path),writeAtomic:async(path,data)=>{scratch.set(path,data);},
          },'manifest');
        const {manifest,binding:decoded}=await openLegacyManifest(ctx,codec,desc,key,wire);
        const object=manifest.objects.find(o=>o.name===bodyObjectName('book',id));
        const sourceHash=decoded?.plaintextSha256??object?.contentSha256;
        if(!sourceHash||!object||object.entryRef||carrierBodyRevision('book',binding.entityKey,sourceHash)!==binding.bodyRevision||
          decoded&&(decoded.entityKey!==binding.entityKey||decoded.logicalId!==id||decoded.bodyRevision!==binding.bodyRevision))continue;
        legacy={carrierId,sourceHash,packageBytes:object.originalBytes};
        break;
       }finally{key.fill(0);}
      }
      if(!legacy)throw Error('client_migration_carrier_missing');
      carriers.set(bindingKey,{...legacy});
     }
     yield {kind,id,deleted,value,legacy};
     after=item.row.entityKey;
     seen++;
    }
   }
   if(seen!==rowCount)throw Error('client_migration_metadata_unavailable');
  };
  // A watch must not spend a server attempt on a source it already knows it cannot
  // import. Probe the authenticated V2 revision without acquiring or mutating a lease.
  const preflight=async()=>{
   const head=state.cloud?.current;
   const before=await input.checkHead();
   if(before.commitOid!==(head?.commitOid??null)||(state.account?.oid??null)!==before.commitOid||
      (head&&(!head.rowCount||state.cloud?.cursor!==before.serverRevision)))return false;
   if(head){
    root=head.treeRoot;
    rowCount=head.rowCount;
    const targets=new Map<string,string>();
    for await(const intent of v2MetadataIntents(ctx,options.legacyDeviceId,rows())){
     const key=intent.entityType+':'+intent.entityId;
     if(targets.has(key))return false;
     if(intent.entityType==='note'&&!intent.payload.deleted&&utf8(String(intent.payload.markdown??'')).length>5*1024*1024)return false;
     targets.set(key,canonical(intent.payload));
    }
    await verifyFrozenSource(ctx,rows(true),targets,before,async()=>{});
   }
   const confirmed=await input.checkHead();
   if(confirmed.commitOid!==before.commitOid||confirmed.serverRevision!==before.serverRevision)return false;
   const after=await store.readState();
   return !pendingWork(after)&&(after.account?.oid??null)===before.commitOid&&
    after.cloud?.current?.treeRoot===head?.treeRoot&&after.cloud?.cursor===state.cloud?.cursor;
  };
  try{
   if(!await preflight())return 'ineligible';
  }catch(error){
   if((error as {status?:number})?.status===426)throw error;
   return 'ineligible';
  }finally{
   carriers.clear();
   root=undefined;
   rowCount=0;
  }
  try{
   return await migrateWatchMetadata(ctx,api,status,{
    async followHead(fence){
     await input.followHead(fence);
     libraryId=fence.libraryId;
     commitOid=fence.commitOid;
     if(!fence.commitOid)return;
     const followed=await store.readState(),head=followed.cloud?.current;
     if(!head||head.commitOid!==fence.commitOid||followed.cloud.cursor!==fence.serverRevision||
       pendingWork(followed))
      throw Error('client_migration_head_unavailable');
     root=head.treeRoot;
     rowCount=head.rowCount;
    },
    async verifyHead(){
     const latest=await store.readState();
     if((latest.account?.oid??null)!==commitOid||pendingWork(latest))
      throw Error('client_migration_head_unavailable');
    },
    frozenRows:()=>rows(true),
    async *intents(keyVersion,boundary){
     for await(const intent of v2MetadataIntents(ctx,options.legacyDeviceId,rows(false,boundary))){
      yield intent.entityType==='note'&&!intent.payload.deleted?await stageNoteBody(ctx,api,libraryId!,keyVersion,intent):intent;
     }
    },
    async *metadataBlobs(){},
   },{enabled,...power,v2Busy:false});
  }catch(error){
   if(error instanceof SyncV3Error&&error.status===426)throw error;
   if(error instanceof Error&&['client_migration_attachment_unsupported','client_migration_carrier_missing',
      'client_migration_source_incomplete','client_migration_metadata_unavailable','natural_id_unavailable',
      'client_cursor_exception_limit','client_progress_exception_limit'].includes(error.message))return 'needs_attention';
   // Migration is opportunistic. A failed import leaves the verified v2
   // round usable, and abort restores v2 write admission on the server.
   return 'deferred';
  }
}
