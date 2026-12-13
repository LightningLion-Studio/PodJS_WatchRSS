import {V2AdoptionScan} from '../sync-v3/v2-pending';
import {initializeMemoSchema} from '../notes/schema';
import {projectionSql} from '../sync-v2/host';
import {uuidAccount} from '../sync-v3/crypto';
import type {createWatchSyncV3} from '../sync-v3/watch-runtime';
import {cloudAccountIdentity} from './identity';
import {SqlCloudChangeDetection} from './change-detection';
import {idleHit} from '../diagnostics/idle-counters';
import {ReadBatch} from '@podjs/framework/read-batch';
import {cloudStage,cloudCleanupFailure} from './failure';
import {WatchCloudCodec} from './codec';
import {WatchCloudStateStore} from './state';
import {cloudRunHost} from './execution';
import {WatchCloudCache} from './cache';
import {withAccountLease} from '../account/lease';
import {WatchCloudRecords} from './records';
import {clearAccountCloud,revokeAccountCloud} from '../account/cloud-cleanup';
import {WatchAccountStore,isLibraryOwnerMismatch} from '../account/store';
import {WatchTokenManager} from '../account/token';
import {WatchCloudLibraryAdapter,type CloudLibraryRepository} from './library';
import {CloudApprovalController} from './approval-controller';
import type {CloudApproverController} from './approver-controller';
import type {ApproverSession} from './approver';
import {createCloudAuthorization} from './authorization';
import {WatchCloudSyncService} from './service';
import {createCloudHostPorts,type CloudHostRequest} from './host-ports';
import {createCloudTransport} from './transport';
import {cloudDisabled,type CloudGuard} from './guard';
import {legacyWebArticleId} from './rss-identity';
import {watchAppVersion} from '../core/app-version';
import {requestWatchFeature} from './head-poll';
import config from '../../pod.config.json';
/** Same coordinator and writer lease in foreground and verified background guest. */
export function createCloudRuntime(host:CloudHostRequest,repository:()=>Promise<CloudLibraryRepository&{deviceId():Promise<string>}>,guard:CloudGuard=cloudDisabled,accountStore?:WatchAccountStore,onChanged?:()=>void|Promise<void>,execution?:{begin():()=>void;remainingMillis?():number;finishRequest?:CloudHostRequest},formats:{tokenTransport?:import('./types').HttpTransport;v3HeadFirstVersion?:()=>number|undefined;v3HeadKey?:(scope:string,deviceId:string,version:number)=>Uint8Array|undefined;v3Heads?:import('./service').CloudSyncPorts['v3Heads'];progress?:import('./sync-progress').SyncProgress;primaryV2?:boolean;createSyncV3?:typeof createWatchSyncV3;approver?:(open:(check:()=>void)=>Promise<ApproverSession|undefined>,crypto:ReturnType<typeof createCloudHostPorts>['crypto'])=>CloudApproverController;onApprovalComplete?:()=>void;restoreReceipt?:(id:number)=>void;restoreGuardVersion?:string;restoreStalled?:(value:boolean)=>void;writeV1?:boolean;keysReady?:import('./service').CloudSyncPorts['keysReady'];syncV2?:import('./service').CloudSyncPorts['syncV2'];formatDiagnostic?:(value:string)=>void;recordDiagnostic?:(value:string)=>void}={}){
 const changeDetectors=new Map<string,SqlCloudChangeDetection>();
 const ports=createCloudHostPorts(host,guard),transport=createCloudTransport(host,guard);
 const accounts=accountStore??new WatchAccountStore({exclusive:action=>withAccountLease(host,action),update:async values=>{await host('secure.update',{values});},revokeCloudScope:(state,saveFresh)=>revokeAccountCloud(host,state,undefined,saveFresh),clearCloudScope:state=>clearAccountCloud(host,state),get:async key=>(await ports.store.get(key))??null,set:ports.store.set,remove:async key=>{await host('secure.delete',{key});}});
 const ensureOwner=async(account:import('../account/types').WatchAccountState,current:()=>Promise<void>)=>{
  // Keep the repository lazy for matching/unset ownership: token rotation may
  // commit while the foreground run is cancelled before any library IO.
  await current();await accounts.ensureLibraryOwner(account,async()=>{const repo=await repository();await current();if(!repo.hasLocalPrivateContent)return true;const content=await repo.hasLocalPrivateContent();await current();return content;});await current();
 };
 const inspectOwner=async()=>{guard.require();const account=await accounts.read();if(!account)return false;
  // Never adopt an empty library while a BLE/IP/cloud writer owns it.
  if(!(await host<{acquired:boolean}>('cloud.acquire',{})).acquired)return false;
  try{await ensureOwner(account,async()=>{guard.require();const latest=await accounts.read();if(!latest||latest.userId!==account.userId||latest.backendBaseUrl!==account.backendBaseUrl)throw Error('account_switch_rejected');});const latest=await accounts.read();if(!latest||latest.userId!==account.userId||latest.backendBaseUrl!==account.backendBaseUrl)return false;service.ownerResolved();return true;}
  catch(error){const latest=await accounts.read();if(!latest||latest.userId!==account.userId||latest.backendBaseUrl!==account.backendBaseUrl)return false;if(isLibraryOwnerMismatch(error)){service.requireOwnerChoice();return false;}throw error;}finally{await host('cloud.release',{});}
 };
 const adoptionScan=new V2AdoptionScan();
 const openSession=async(check?:()=>void,expectedScope?:string,progress?:import('./sync-progress').SyncProgress)=>{idleHit(44);
   guard.require();const foreground=execution?.begin()??(()=>{});const assertRun=()=>{foreground();check?.();};const stored=await cloudStage('account_read',()=>accounts.read());assertRun();if(expectedScope!==undefined&&cloudAccountIdentity(stored)!==expectedScope)throw Error('cloud_account_changed');if(!stored)return undefined;
   const accountReads=new ReadBatch<string,Awaited<ReturnType<typeof accounts.read>>>(()=>accounts.read());
   const readBatch=<T>(action:()=>Promise<T>):Promise<T>=>accountReads.active?action():withAccountLease(host,()=>accountReads.run(action));
   const assertAccountCurrent=async()=>{guard.require();const current=await cloudStage('account_current',()=>accountReads.get('account'));if(!current||current.userId!==stored.userId||current.backendBaseUrl!==stored.backendBaseUrl)throw Error('cloud_account_changed');};
   const assertCurrent=async()=>{assertRun();await assertAccountCurrent();assertRun();};
   await cloudStage('owner',()=>ensureOwner(stored,assertCurrent));
   const runGuard={require(){guard.require();assertRun();}};
   const runHost=cloudRunHost(host,()=>runGuard.require()),runPorts=createCloudHostPorts(runHost,runGuard),runTransport=createCloudTransport(runHost,runGuard,{callTimeoutMs:formats.primaryV2?30_000:undefined,progress:()=>progress});
   // A completed replay batch may checkpoint after a pause, using the account
   // fence rather than the foreground fence. Other IO remains cancellable.
   const projectionPorts=createCloudHostPorts(host,guard,'projection');
   const checkpointCache=new WatchCloudCache(projectionPorts.files,projectionPorts.crypto.sha256,guard,stored.backendBaseUrl,fields=>formats.recordDiagnostic?.(JSON.stringify(fields)));
   // A refresh may already have rotated the server token. Finish persisting its
   // response under the account lease, then fence the remaining library work.
   const tokens=new WatchTokenManager(accounts,{backendBaseUrl:stored.backendBaseUrl,transport:formats.tokenTransport??(progress?createCloudTransport(host,guard,{progress:()=>progress}):transport),appVersion:watchAppVersion});
   const account=stored.watchRefreshToken&&!tokens.isFresh(stored)?await cloudStage('token',()=>tokens.freshAccount()):stored;await assertCurrent();if(account.tokenExpiresAtMillis>0&&account.tokenExpiresAtMillis<=Date.now())throw Error('cloud_account_expired');
   const repo=await cloudStage('repository',repository);repo.setCloudDiagnostic?.(fields=>formats.recordDiagnostic?.(JSON.stringify(fields)));const deviceId=await cloudStage('repository',()=>repo.deviceId());
   const foundation=runPorts.foundation(account.userId,deviceId,runTransport,{r48WriteV1:formats.writeV1===true,formatDiagnostic:formats.formatDiagnostic??(value=>console.info('CloudFormat',value)),baseUrl:account.backendBaseUrl,accessToken:account.watchDeviceToken,appVersion:watchAppVersion,assertCurrent,refreshToken:async (force,rejectedAccessToken)=>{await assertCurrent();const next=account.watchRefreshToken?await tokens.freshAccount(force,rejectedAccessToken):await accounts.read();if(!next)throw Error('cloud_account_changed');await assertCurrent();return next.watchDeviceToken;}});
   // Move the legacy journal before any restored work or secret-key updates.
   const changeScope=JSON.stringify([account.backendBaseUrl,account.userId,deviceId]);let changes=changeDetectors.get(changeScope);if(!changes){changes=new SqlCloudChangeDetection(host,changeScope,watchAppVersion);changeDetectors.set(changeScope,changes);}
   const fence=async()=>{await assertCurrent();await accounts.assertLibraryOwner(account);runGuard.require();};
   const invoke=async<T>(action:()=>Promise<T>):Promise<T>=>{await fence();const value=await action();await fence();return value;};
   const current=(check?:()=>void)=>()=>{runGuard.require();check?.();};
   // Requiring every interface key keeps optional capabilities explicit. A raw
   // absent capability stays absent; adding an interface member cannot hide it.
   const proxy={
    cloudNotes:repo.cloudNotes?check=>invoke(()=>repo.cloudNotes!(current(check))):undefined,
    cloudNoteAssetStat:repo.cloudNoteAssetStat?(key,check)=>invoke(()=>repo.cloudNoteAssetStat!(key,current(check))):undefined,
    cloudNoteAsset:repo.cloudNoteAsset?(key,check)=>invoke(()=>repo.cloudNoteAsset!(key,current(check))):undefined,
    mergeCloudNotes:repo.mergeCloudNotes?(notes,check)=>invoke(()=>repo.mergeCloudNotes!(notes,current(check))):undefined,
    mergeCloudNoteAsset:repo.mergeCloudNoteAsset?(key,bytes,expected)=>invoke(()=>repo.mergeCloudNoteAsset!(key,bytes,expected)):undefined,
    collectCloudNoteAssets:repo.collectCloudNoteAssets?check=>invoke(()=>repo.collectCloudNoteAssets!(current(check))):undefined,
    setCloudProgress:repo.setCloudProgress?sink=>{if(sink)runGuard.require();repo.setCloudProgress!(sink);}:undefined,
    setCloudDiagnostic:repo.setCloudDiagnostic?sink=>{if(sink)runGuard.require();repo.setCloudDiagnostic!(sink);}:undefined,
    hasLocalPrivateContent:repo.hasLocalPrivateContent?()=>invoke(()=>repo.hasLocalPrivateContent!()):undefined,
    cloudArticleRegisters:repo.cloudArticleRegisters?()=>invoke(()=>repo.cloudArticleRegisters!()):undefined,
    mergeCloudArticleRegisters:repo.mergeCloudArticleRegisters?docs=>invoke(()=>repo.mergeCloudArticleRegisters!(docs)):undefined,
    cloudSources:repo.cloudSources?()=>invoke(()=>repo.cloudSources!()):undefined,
    cloudRestoreMetadata:repo.cloudRestoreMetadata?(request,check)=>invoke(()=>repo.cloudRestoreMetadata!(request,current(check))):undefined,
    cloudReadingRevision:repo.cloudReadingRevision?()=>invoke(()=>repo.cloudReadingRevision!()):undefined,
    cloudReadingCandidates:repo.cloudReadingCandidates?(check,hashes,work)=>invoke(()=>repo.cloudReadingCandidates!(current(check),hashes,work)):undefined,
    mergeCloudLegacyBookReading:repo.mergeCloudLegacyBookReading?(articles,check)=>invoke(()=>repo.mergeCloudLegacyBookReading!(articles,current(check))):undefined,
    mergeCloudReading:repo.mergeCloudReading?(articles,check)=>invoke(()=>repo.mergeCloudReading!(articles,current(check))):undefined,
    mergeCloudPublicMetadata:repo.mergeCloudPublicMetadata?(articles,check,work)=>invoke(()=>repo.mergeCloudPublicMetadata!(articles,current(check),work)):undefined,
    cloudBooks:repo.cloudBooks?check=>invoke(()=>repo.cloudBooks!(current(check))):undefined,
    cloudBookPreview:repo.cloudBookPreview?id=>invoke(()=>repo.cloudBookPreview!(id)):undefined,
    cloudBookBody:repo.cloudBookBody?id=>invoke(()=>repo.cloudBookBody!(id)):undefined,
    receiveCloudBookFile:repo.receiveCloudBookFile?(id,file,checkpoint)=>invoke(()=>repo.receiveCloudBookFile!(id,file,checkpoint)):undefined,
    receiveCloudBook:repo.receiveCloudBook?(id,bytes,checkpoint)=>invoke(()=>repo.receiveCloudBook!(id,bytes,checkpoint)):undefined,
    mergeCloudBooks:repo.mergeCloudBooks?(books,reading,check)=>invoke(()=>repo.mergeCloudBooks!(books,reading,current(check))):undefined,
    cloudSnapshot:(full,check)=>invoke(()=>repo.cloudSnapshot(full,current(check))),
    mergeCloud:(sources,articles,remote,check)=>invoke(()=>repo.mergeCloud(sources,articles,remote,current(check))),
   } satisfies CloudLibraryRepository & Record<keyof CloudLibraryRepository,unknown>;
   const library=new WatchCloudLibraryAdapter(proxy,deviceId,{...runPorts.crypto,stableId:url=>legacyWebArticleId(url,runPorts.crypto.sha256)},guard);
   const finishPorts=execution?.finishRequest?createCloudHostPorts(execution.finishRequest,guard):ports;
   const finishStore={get:async(key:string)=>{guard.require();const raw=await finishPorts.store.get('state_json');const latest=raw?JSON.parse(raw):null;if(!latest||latest.userId!==account.userId||latest.backendBaseUrl!==account.backendBaseUrl)throw Error('cloud_account_changed');return finishPorts.store.get(key);},compareAndSet:finishPorts.store.compareAndSet};
   const validV3Account=uuidAccount.test(account.userId);
   let verifiedV3Account:typeof account|undefined;
   let useHeadKeys=false;
   const v3=formats.primaryV2&&validV3Account?formats.createSyncV3?.({host:runHost,guard:runGuard,transport:runTransport,account,deviceId,accountLease:true,adoptionScan,
    session:async()=>{
     runGuard.require();
     if(verifiedV3Account)return verifiedV3Account;
     const latest=await accountReads.get('account');
     if(!latest||cloudAccountIdentity(latest)!==cloudAccountIdentity(account))throw Error('cloud_account_changed');
     await accounts.assertLibraryOwner(latest);
     runGuard.require();
     return latest;
    },
    verifiedFirstVersion:()=>useHeadKeys?formats.v3HeadFirstVersion?.():foundation.keys.verifiedFirstVersion(account.userId),
    key:async version=>{
     runGuard.require();
     return useHeadKeys?formats.v3HeadKey?.(cloudAccountIdentity(account),deviceId,version):foundation.keys.accountKey(account.userId,version);
    },
    sync3Enabled:async()=>{await fence();const latest=await accounts.read();if(cloudAccountIdentity(latest)!==cloudAccountIdentity(account))throw Error('cloud_account_changed');return (await requestWatchFeature(runTransport,account.backendBaseUrl.replace(/\/+$/,''),config.versionCode,latest!.installId,'sync3_v1'))?.enabled===true;},
    business:repo.cloudRestoreMetadata?{metadata:{cloudRestoreMetadata:async (...args)=>{const page=await (repo.cloudRestoreMetadata as NonNullable<import('../sync/library-repository').SqlLibrarySessionRepository['cloudRestoreMetadata']>).apply(repo,args);return {...page,next:page.next};},cloudNoteAsset:repo.cloudNoteAsset?.bind(repo),mergeCloudNoteAsset:repo.mergeCloudNoteAsset?.bind(repo)},
      initialize:()=>initializeMemoSchema(projectionSql(runHost))}:undefined}):undefined;
   // The account lease covers the cached account and owner check. The run
   // guard still checks cancellation and the current foreground generation.
   const syncV3=v3&&{...v3,sync:(status:Parameters<typeof v3.sync>[0],verifiedHead?:true)=>readBatch(async()=>{
    await fence();
    verifiedV3Account=(await accountReads.get('account'))!;
    // A new session has a fresh key manager. Only the scoped, already
    // verified copies can serve a round that skips acceptBootstrap.
    useHeadKeys=verifiedHead===true;
    try{await v3.sync(status);}finally{useHeadKeys=false;verifiedV3Account=undefined;}
   })};
   return {...foundation,syncV3,changes,prepareRestore:()=>foundation.state.restoreJournal().then(()=>{}),restoreCheckpoint:{receipt:formats.restoreReceipt,guardVersion:formats.restoreGuardVersion,stalled:formats.restoreStalled,readBatch,assertCurrent:assertAccountCurrent,cache:checkpointCache,codec:new WatchCloudCodec(projectionPorts.crypto,guard),state:new WatchCloudStateStore({update:async(values,prefixes)=>{await assertAccountCurrent();await ports.store.update!(values,prefixes);},get:async key=>{await assertAccountCurrent();return ports.store.get(key);},set:async(key,value)=>{await assertAccountCurrent();await ports.store.set(key,value);}},account.userId,deviceId,guard,account.backendBaseUrl,finishStore)},userId:account.userId,deviceId,displayName:'手表 · 腕上RSS',assertCurrent,ownershipChecked:true as const,assertUpload:async()=>{await assertCurrent();await accounts.assertLibraryOwner(account);},
    library,records:async(bootstrap:import('./types').CloudBootstrap,current:()=>Promise<void>)=>new WatchCloudRecords({project:(doc,basis)=>library.projectRecord(doc,basis),inventoryLookups:inventory=>library.inventoryRecordLookups(inventory),remainingMillis:execution?.remainingMillis,lazyProjections:true,readStateObject:()=>checkpointCache.recordsValue(account.userId),writeStateObject:async value=>{await assertAccountCurrent();await checkpointCache.storeRecordsValue(account.userId,value);},check:()=>runGuard.require(),readPreparationObject:()=>checkpointCache.recordPreparationValue(account.userId),writePreparationObject:async value=>{await assertAccountCurrent();await checkpointCache.storeRecordPreparationValue(account.userId,value);},work:metrics=>formats.recordDiagnostic?.(JSON.stringify(metrics)),pageProgress:(done,total)=>service.recordProgress(done,total),progress:metrics=>formats.recordDiagnostic?.(JSON.stringify(metrics)),report:metrics=>formats.recordDiagnostic?.(JSON.stringify(metrics)),userId:account.userId,epoch:bootstrap.libraryEpoch,anchorVersion:Math.min(...bootstrap.keyCommitments.map(c=>c.keyVersion)),version:await foundation.keys.currentKeyVersion(account.userId),crypto:{...runPorts.crypto,hmac:runPorts.v2Crypto.hmac},key:version=>foundation.keys.accountKey(account.userId,version),readState:()=>foundation.cache.records(account.userId),writeState:value=>foundation.cache.storeRecords(account.userId,value),checkpoint:async value=>{await assertAccountCurrent();await checkpointCache.storeRecords(account.userId,value);},get:async after=>{const page=await foundation.client.records(after,deviceId);if(page.libraryEpoch!==bootstrap.libraryEpoch){await foundation.invalidate();throw Error('library_epoch_mismatch');}if(page.keyVersionFloor!==bootstrap.keyVersionFloor||JSON.stringify(page.keyCommitments.map(c=>[c.keyVersion,c.commitment,c.rotationProof]))!==JSON.stringify(bootstrap.keyCommitments.map(c=>[c.keyVersion,c.commitment,c.rotationProof])))throw Error('cloud_key_commitment_mismatch');return page;},push:items=>foundation.client.pushRecords(items),refreshKeys:async()=>{await current();const b=await foundation.client.bootstrap();await current();if(b.libraryEpoch!==bootstrap.libraryEpoch){await foundation.invalidate();throw Error('library_epoch_mismatch');}const d=b.devices.find(d=>d.deviceId===deviceId);await foundation.keys.acceptBootstrap(account.userId,deviceId,b.keyEnvelopes,b,d?.attestation&&d.attestationKeyVersion?{keyVersion:d.attestationKeyVersion,mac:d.attestation}:undefined);},current,assertUpload:async()=>{await current();await accounts.assertLibraryOwner(account);},bookReplacement:doc=>library.bookReplacement(doc),hydrate:documents=>library.hydrateRecords(documents),reapply:()=>library.applyReadingStates(),apply:(documents,work)=>library.applyRecords(documents,false,work),export:work=>library.exportRecords(work)})};

 };
 const service=new WatchCloudSyncService({adoptionCheckpoint:()=>adoptionScan.checkpoint(),v3Heads:formats.v3Heads,progress:formats.progress,primaryV2:formats.primaryV2,keysReady:formats.keysReady,syncV2:formats.syncV2,snapshotDiagnostic:value=>{if(formats.recordDiagnostic)formats.recordDiagnostic(value);else console.info('CloudSnapshot',value);},
  network:async()=>{guard.require();const n=await host<{active:boolean;validated:boolean;wifi:boolean;metered?:boolean}>('discovery.networkSnapshot',{});return {...n,metered:n.metered!==false};},
  hash:ports.crypto.sha256,uuid:async()=>{const b=await ports.crypto.random(16);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;const h=Array.from(b,v=>v.toString(16).padStart(2,'0')).join('');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;},
  exclusive:async action=>{guard.require();if(!(await cloudStage('lease_acquire',()=>host<{acquired:boolean}>('cloud.acquire',{}))).acquired)throw Error('cloud_writer_busy');
   let failed=false,primary:unknown;try{await cloudStage('cleanup',ports.cleanupCrypto);return await action();}catch(error){failed=true;primary=error;throw error;}finally{
    try{await cloudStage('lease_release',()=>host('cloud.release',{}));}catch(error){throw failed?cloudCleanupFailure(primary,error):error;}
   }},
  open:openSession,onChanged,recordDiagnostic:formats.recordDiagnostic,formatDiagnostic:formats.formatDiagnostic??(value=>console.info('CloudFormat',value)),report:value=>{try{const valueJson=JSON.stringify(value);if(formats.formatDiagnostic)formats.formatDiagnostic(valueJson);else console.info('CloudFormat',valueJson);}catch{}},
 },guard);
 const authorization=async()=>{const session=await openSession();return session&&createCloudAuthorization({...session,crypto:session.v2Crypto});};
 const approvals=new CloudApprovalController({open:authorization,sync:async()=>{formats.onApprovalComplete?.();}});
 const approver=formats.approver?.(async check=>{
  const session=await openSession(check);if(!session)return undefined;
  const account=await accounts.read();await session.assertCurrent();if(!account)return undefined;
  return createCloudAuthorization({...session,crypto:session.v2Crypto}).approverSession(JSON.stringify([account.backendBaseUrl.replace(/\/+$/,''),session.userId]));
 },ports.crypto);
 return {service,accounts,clearAdoptionScan:()=>adoptionScan.clear(),approvals,approver,inspectOwner,async reregister(confirmed:boolean){if(!confirmed)throw Error('device_reregistration_requires_confirmation');const auth=await authorization();if(!auth)throw Error('account_missing');return auth.reregister(confirmed);},async resolveOwner(choice:'clear'|'merge',clearLocal?:()=>Promise<void>){const account=await accounts.read();if(!account)throw Error('account_missing');return accounts.resolveLibraryOwner(account,choice,clearLocal,true);}};
}
