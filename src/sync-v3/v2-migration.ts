import {WatchCloudCodec} from '../cloud/codec';
import {createCloudHostPorts} from '../cloud/host-ports';
import type {openApplicationSyncV2Core} from '../sync-v2/application-core';
import {bodyObjectName, carrierBodyRevision, verifyCarrier} from '../sync-v2/body-channel-codec';
import type {Status} from './http';
import {SyncV3Error} from './http';
import {openLegacyManifest} from './legacy';
import {canMigrateOnWatch, migrateWatchMetadata, type WatchMigrationPower} from './migration';
import {v2MetadataIntents, type V2MetadataRow} from './v2-migration-source';
import {createWatchSyncV3} from './watch-runtime';

export async function migrateV2Head(options: Parameters<typeof openApplicationSyncV2Core>[0],
  input: NonNullable<NonNullable<Awaited<ReturnType<typeof openApplicationSyncV2Core>>>['migrationInput']>,
  status:Status,power:WatchMigrationPower){
  const {account, host, transport, keys}=options;
  const {store, bodyHttp, scope, crypto, approved:readApproved, content, assertCurrent}=input;
  if(!canMigrateOnWatch(power))return 'ineligible';
  const state=await store.readState();
  if(state.pendingChoice||state.hasUnsentEdits||state.cloud?.pendingPublish||state.cloud?.blockedCommitOid||
    Object.keys(state.cloud?.unopenableNotes??{}).length)return 'ineligible';
  const v3=createWatchSyncV3({host,guard:{require(){}},transport,account,
   deviceId:options.legacyDeviceId,session:assertCurrent,key:version=>keys.accountKey(account.userId,version)});
  const guard={require(){}};
  const codec=new WatchCloudCodec(createCloudHostPorts(host,guard).crypto,guard);
  let libraryId:string|undefined,commitOid:string|null,root:string|undefined,rowCount=0;
  const rows=async function*():AsyncGenerator<V2MetadataRow>{
   if(!root)return;
   let after='',seen=0;
   for(;;){
    const page=await store.cloudRows(root,after,4,384*1024);
    if(!page.length)break;
    for(const item of page){
     if(item.unopenable)throw Error('client_migration_metadata_unavailable');
     const {kind,logicalId:id}=item.meta;
     const value={...item.meta.payload,...item.state.payload};
     const deleted=!!item.row.deleted;
     let legacy:V2MetadataRow['legacy'];
     if(kind==='book'&&!deleted){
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
        const wire=await v3.api.legacyObject(carrierId,desc.manifest.sha256,undefined,libraryId);
        const {manifest,binding:decoded}=await openLegacyManifest(v3.context,codec,desc,key,wire);
        const object=manifest.objects.find(o=>o.name===bodyObjectName('book',id));
        const sourceHash=decoded?.plaintextSha256??object?.contentSha256;
        if(!sourceHash||!object||object.entryRef||carrierBodyRevision('book',binding.entityKey,sourceHash)!==binding.bodyRevision||
          decoded&&(decoded.entityKey!==binding.entityKey||decoded.logicalId!==id||decoded.bodyRevision!==binding.bodyRevision))continue;
        legacy={carrierId,sourceHash,packageBytes:object.originalBytes};
        break;
       }finally{key.fill(0);}
      }
      if(!legacy)throw Error('client_migration_carrier_missing');
     }
     yield {kind,id,deleted,value,legacy};
     after=item.row.entityKey;
     seen++;
    }
   }
   if(seen!==rowCount)throw Error('client_migration_metadata_unavailable');
  };
  try{
   return await migrateWatchMetadata(v3.context,v3.api,status,{
    async followHead(fence){
     await input.followHead(fence);
     libraryId=fence.libraryId;
     commitOid=fence.commitOid;
     if(!fence.commitOid)return;
     const followed=await store.readState(),head=followed.cloud?.current;
     if(!head||head.commitOid!==fence.commitOid||followed.cloud.cursor!==fence.serverRevision||
       followed.pendingChoice||followed.hasUnsentEdits||Object.keys(followed.cloud.unopenableNotes??{}).length)
      throw Error('client_migration_head_unavailable');
     root=head.treeRoot;
     rowCount=head.rowCount;
    },
    async verifyHead(){
     const latest=await store.readState();
     if((latest.account?.oid??null)!==commitOid||latest.pendingChoice||latest.hasUnsentEdits||latest.cloud?.pendingPublish)
      throw Error('client_migration_head_unavailable');
    },
    intents:()=>v2MetadataIntents(v3.context,1,options.legacyDeviceId,rows()),
    async *metadataBlobs(){},
   },{enabled:true,...power,v2Busy:false});
  }catch(error){
   if(error instanceof SyncV3Error&&error.status===426)throw error;
   // Migration is opportunistic. A failed import leaves the verified v2
   // round usable, and abort restores v2 write admission on the server.
   return 'deferred';
  }
}
