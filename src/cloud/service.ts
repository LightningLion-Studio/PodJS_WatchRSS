import {withV3Changes} from './v3-changes';
import type {SyncV3Head,createV3HeadCache} from './head-poll';
import type {WatchV3Runtime} from '../sync-v3/watch-runtime';
import type {Status as SyncV3Status} from '../sync-v3/http';
import type {NoteSyncTimes,SyncProgress} from './sync-progress';
import {isTransportFailure} from '../network/recovery';
import type {SyncV2RoundResult} from '../sync-v2/product-start';
import {isBookCompanion} from './book-companion';
import {idleHit} from '../diagnostics/idle-counters';
import {cloudChangeUnchanged,cloudRemoteUnchanged,cloudLocalUnchanged,type CloudChangeDetection,type CloudChangeRead,type CloudChangeStamp} from './change-detection';
import {emptyRestoreProgress,restoreProgressDiagnostic,type RestoreProgress} from './restore-progress';
import {snapshotDeferred,SNAPSHOT_DEFER_CODES} from './snapshot-deferral';
import {cloudSyncFailure,cloudFailureStage,type CloudSyncFailureStage} from './failure';
import {restoreSnapshots,openAppliedSnapshotInputs} from './snapshot-restore';
import {SnapshotRestoreCheckpoint} from './snapshot-checkpoint';
import {isLibraryOwnerMismatch} from '../account/store';
import {cloudFormatFailure,emitCloudFormat,type CloudFormatFailure} from './format-diagnostic';
import {PRIVATE_OVERLAY_NAME,PRIVATE_OVERLAY_FEATURE,hasPrivateOverlay,decodePrivateOverlay} from './private-overlay';
import {recordFailureDiagnostic,type RecordFailureStage} from './record-diagnostic';
import {cloudCompatibility,cloudHasUnknownData,emptyCompatibilityStatus,type CloudCompatibilityStatus} from './compatibility';
import {CLOUD_SYNC_SUSPENDED,CLOUD_HOST_CAPABILITY_UNAVAILABLE,CloudSyncBudget,CloudSyncDeadlineError} from './execution';
import {parseContentState,contentRecovery} from './content-lifecycle';
import type {WatchCloudRecords} from './records';
import {canonicalSpki} from './v2';
import type {WatchCloudClient} from './client';
import type {WatchCloudCodec,CloudManifest} from './codec';
import type {WatchCloudKeyManager} from './keys';
import type {WatchCloudCache} from './cache';
import {type WatchCloudStateStore} from './state';
import type {WatchCloudLibraryAdapter} from './library';
import {utf8Encode,utf8Decode,type CloudUploadObject,type CloudMemberState,type CloudSnapshotHead,type RssInventory} from './types';
import {cloudDisabled,type CloudGuard} from './guard';
export type WatchCloudPhase='idle'|'waiting'|'registering'|'waiting-approval'|'downloading'|'merging'|'uploading'|'complete'|'error';
export interface CloudSyncResult {readonly ok:boolean; readonly headObserved?:true; readonly resultSequence?:number; readonly networkFailure?:boolean; readonly continuationReady?:boolean; readonly retryable?:boolean; readonly retryAtMillis?:number}
export function followsV2Head(code:string|null|undefined){
 return code==='cloud_v2_pending'||code==='cloud_v2_read_only'||
  code==='body_channel_source_missing'||code==='body_channel_capacity_pending';
}
export type WatchV2Attention='choice_pending'|'cloud_v2_read_only'|'body_channel_write_disabled'|'body_channel_waiting_wifi'|'body_channel_source_missing'|'body_channel_capacity_pending'|'cloud_v2_pending'|'cloud_v2_repo_missing'|'feature_disabled';
export interface WatchCloudStatus {syncProtocol?:2|3;v2Failure?:true;v2Attention?:WatchV2Attention;resultSequence?:number;restoreProgress?:RestoreProgress;/** A soft deadline after a newly persisted restore unit, not begin/cycle counters. */continuationReady?:boolean;yieldedToWriter?:boolean;ownerChoiceRequired?:boolean;errorCode?:typeof SNAPSHOT_DEFER_CODES[number]|'cloud_host_capability_unavailable'|'cloud_format_upgrade_required'|'sync_upgrade_required'|'library_owner_mismatch'|'cloud_snapshot_progress_stalled'|'cloud_snapshot_unit_capacity';formatEvolution?:{writeV1Enabled:boolean;migrationV1Enabled:false;privateOverlayHeads:number;acceptedOutputObjects:number};formatCompatibility?:CloudCompatibilityStatus;phase:WatchCloudPhase;message:string;usedBytes:number;reservedBytes:number;quotaBytes:number;lastCompletedAt:number;member?:CloudMemberState;retryAtMillis?:number;pendingItems?:number;abandonedItems?:number;retryable?:boolean}
export interface CloudSession {
 userId:string;deviceId:string;displayName:string;
 syncV3?:Pick<WatchV3Runtime,'route'> & Partial<Pick<WatchV3Runtime,'sync3Enabled'>> & {
  sync(status:SyncV3Status,verifiedHead?:true):Promise<void>;
  store:Pick<WatchV3Runtime['store'],'resumeV2'> & Partial<Pick<WatchV3Runtime['store'],'incompleteWork'>> & {businessCommits?:number};
 };
 changes?:CloudChangeDetection;prepareRestore?():Promise<void>;
 restoreCheckpoint?:{receipt?:(id:number)=>void;guardVersion?:string;stalled?:(value:boolean)=>void;readBatch?:<T>(action:()=>Promise<T>)=>Promise<T>;assertCurrent?:()=>Promise<void>;state:WatchCloudStateStore;cache:WatchCloudCache;codec:WatchCloudCodec};
 client:Partial<Pick<WatchCloudClient,'recordsHead'|'refreshR48WriteGate'|'r48WriteEnabled'|'requiredFeatures'>>&Pick<WatchCloudClient,'setEpoch'|'setContentGeneration'|'registerDevice'|'bootstrap'|'snapshotHeads'|'snapshot'|'download'|'acknowledge'|'resolveRssSource'|'reserveSnapshot'|'completeSnapshot'>;
 keys:Pick<WatchCloudKeyManager,'publicKeySpki'|'currentKeyVersion'|'acceptBootstrap'|'accountKey'>&Partial<Pick<WatchCloudKeyManager,'prepareLegacyUpgrade'>>;
 codec:WatchCloudCodec;cache:WatchCloudCache;state:WatchCloudStateStore;uploader:{upload(target:CloudUploadObject,bytes:Uint8Array):Promise<void>};
 library:Partial<Pick<WatchCloudLibraryAdapter,'collectNoteAssets'|'observePrivateOverlay'|'readingInventoryMode'|'trackProgress'|'supportsBookFileRestore'>>&Pick<WatchCloudLibraryAdapter,'publicSources'|'mergeInventory'|'exportPayloads'|'restorePayloads'>;
 /** Account identity/revocation must be rechecked after asynchronous IO. */
 assertCurrent():Promise<void>;
 assertUpload?():Promise<void>;
 ownershipChecked?:true;
 assertOwnership?():Promise<void>;
 invalidate?():Promise<void>;
 records(bootstrap:import('./types').CloudBootstrap,current:()=>Promise<void>):Promise<WatchCloudRecords>;
}
export interface CloudSyncPorts {
 progress?:SyncProgress;
 v3Heads?:ReturnType<typeof createV3HeadCache>;
 snapshotDiagnostic?:(value:string)=>void;
 /** 26.4 P6-10: v1 account and keys verified ready. Only set when the Sync v2 product switch is on. */
 primaryV2?:boolean;
 syncV2?:(expectedScope?:string, migrationStatus?:SyncV3Status)=>Promise<SyncV2RoundResult|null>;
 keysReady?:(event:{userId:string;deviceId:string;keys:{currentKeyVersion(userId:string):Promise<number>;accountKey(userId:string,version?:number):Promise<Uint8Array|undefined>};syncV2:unknown;bootstrap:import('./types').CloudBootstrap})=>void|Promise<void>;
 recordDiagnostic?:(value:string)=>void;
 formatDiagnostic?:(value:string)=>void;
 open(check?:()=>void,expectedScope?:string,progress?:SyncProgress):Promise<CloudSession|undefined>;
 network():Promise<{active:boolean;validated:boolean;wifi:boolean;metered:boolean}>;
 hash(bytes:Uint8Array):Promise<string>;uuid():Promise<string>;
 adoptionCheckpoint?():{binding:string;after:string}|undefined;
 /** Host lease shared by foreground and background guests; release on close. */
 exclusive<T>(action:()=>Promise<T>):Promise<T>;
 now?:()=>number;onChanged?:()=>void|Promise<void>;report?:(value:{event:'snapshot-created';writeV1:boolean;newChunks:number;reusedChunks:number;uploadBytes:number;constructMillis:number})=>void;
}
function headValid(h:CloudSnapshotHead){if(!/^[A-Za-z0-9-]{1,128}$/.test(h.id)||!h.sourceDeviceId||!Number.isSafeInteger(h.deviceSequence)||h.deviceSequence<1||!Number.isSafeInteger(h.keyVersion)||h.keyVersion<1||!Number.isSafeInteger(h.manifestSizeBytes)||h.manifestSizeBytes<51||h.manifestSizeBytes>8*1024*1024||!/^[0-9a-f]{64}$/.test(h.manifestSha256))throw Error('无效云端 head');}
const headsToken=(heads:CloudSnapshotHead[],recordsFormat:number)=>JSON.stringify([recordsFormat,[...heads].sort((a,b)=>a.sourceDeviceId<b.sourceDeviceId?-1:a.sourceDeviceId>b.sourceDeviceId?1:0).map(h=>[h.sourceDeviceId,h.id,h.manifestSha256,h.deviceSequence])]);
const sameRecord=(a:Record<string,unknown>,b:Record<string,unknown>)=>Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>a[k]===b[k]);
export class WatchCloudSyncService {
 private migrationStatus?:SyncV3Status;
 private failureStage:CloudSyncFailureStage='lease_acquire';
 private durableProgress=false;private continuationExpected=false;private transportFailed=false;
 private recordFailure?:{code:string;stage:RecordFailureStage;category:CloudFormatFailure};
 private budget?:CloudSyncBudget;
 private usageRefresh:(()=>Promise<boolean>)|undefined;
 private statusEpoch=0;private runEpoch=0;
 private resultSequence=0;private networkFailure=false;private completion?:{message:string;at:number};
 private tail:Promise<unknown>=Promise.resolve();private listeners=new Set<()=>void>();
 private currentStatus:WatchCloudStatus={phase:'idle',message:'尚未同步',usedBytes:0,reservedBytes:0,quotaBytes:0,lastCompletedAt:0};
 private get value(){return this.currentStatus;}
 private set value(value:WatchCloudStatus){if(this.runEpoch===this.statusEpoch)this.currentStatus=value;}
 constructor(private ports:CloudSyncPorts,private guard:CloudGuard=cloudDisabled){}
 get status(){return {...this.value,...(this.value.restoreProgress?{restoreProgress:JSON.parse(JSON.stringify(this.value.restoreProgress)) as RestoreProgress}:{})};}
 subscribe(fn:()=>void){this.listeners.add(fn);return ()=>{this.listeners.delete(fn);};}
 reset(){this.ports.v3Heads?.clear();this.statusEpoch++;this.ports.progress?.reset();this.currentStatus={phase:'idle',message:'尚未同步',usedBytes:0,reservedBytes:0,quotaBytes:0,lastCompletedAt:0};this.emit();}
 /** Explicit display state. No user IDs, owner IDs or credentials. */
 requireOwnerChoice(){this.ports.v3Heads?.clear();this.currentStatus={...this.value,phase:'error',errorCode:'library_owner_mismatch',ownerChoiceRequired:true,retryable:false,retryAtMillis:undefined,message:'本机资料属于其他账号，请先选择清空或合并'};this.emit();}
 ownerResolved(){if(!this.value.ownerChoiceRequired)return;this.currentStatus={...this.value,phase:'idle',errorCode:undefined,ownerChoiceRequired:false,retryable:undefined,retryAtMillis:undefined,message:'资料归属已确认，等待继续同步'};this.emit();}
 private emit(){for(const fn of this.listeners)try{fn();}catch{}}
 /** Records replay reports how much of the cloud revision range is done; shown on the cloud sync page. */
 recordProgress(done:number,total:number){
  if(this.value.phase!=='downloading'||!(total>0)||!(done>=0))return;
  const percent=Math.min(99,Math.floor(done*100/total));
  this.set('downloading',`正在恢复收藏和阅读进度 ${percent}%`);
 }
 private set(phase:WatchCloudPhase,message:string,member?:CloudMemberState){
  if(this.runEpoch!==this.statusEpoch)return;
  if(phase==='downloading')this.ports.progress?.stage('download');
  if(phase==='merging')this.ports.progress?.stage('write');
  if(phase==='uploading')this.ports.progress?.stage('upload');
  if(member)this.value={...this.value,member,usedBytes:member.usedBytes,reservedBytes:member.reservedBytes,quotaBytes:member.quotaBytes};
  if(phase==='complete'){this.completion={message,at:(this.ports.now??Date.now)()};return;}
  this.value={...this.value,phase,message};this.emit();
 }
 syncNow(manual=false,mode:'all'|'recent128'='recent128',expectedScope?:string):Promise<boolean>{
  return this.syncNowResult(manual,mode,expectedScope).then(result=>result.ok);
 }
 private failV2(error:unknown, member?:CloudMemberState, chunked=false) {
  const failure=error as {code?:unknown;message?:unknown}|undefined;
  const code=failure?.code??failure?.message;
  this.networkFailure=code==='cloud_v2_offline'||code==='transport_error'||isTransportFailure(error);
  let message:string;
  let attention:WatchV2Attention|undefined;
  switch(code){
   case 'cloud_v2_offline': message='未连接网络，\n请联网后重试'; break;
   case 'cloud_v2_not_announced': message='云同步暂不可用，\n请稍后重试'; break;
   case 'cloud_v2_repo_missing': attention=code; message='请先在手机或小程序\n完成首次云同步'; break;
   case 'object_missing': message='云端资料暂缺，\n请稍后重试'; break;
   case 'feature_disabled': attention=code; message='云同步暂未开放，\n开放后自动同步'; break;
   case 'cloud_v2_start_unavailable': message='云同步未能启动，\n请重试'; break;
   case 'cloud_v2_read_only': attention=code; message='云端当前只读，\n本机修改已保留'; break;
   case 'first_follow_pending':
   case 'projection_preparing':
   case 'cloud_v2_pending': attention='cloud_v2_pending'; message='还有资料待同步'; break;
   case 'choice_pending': attention=code; message='请选择要保留的资料'; break;
   case 'body_channel_waiting_wifi': attention=code; message='正文等待 Wi-Fi，\n也可手动同步'; break;
   case 'body_channel_write_disabled': attention=code; message='正文上传暂未开放，\n本机正文已保留'; break;
   case 'body_channel_source_missing': attention=code; message='部分资料缺少正文原件，\n本机记录已保留'; break;
   case 'body_channel_capacity_pending': attention=code; message='部分正文超出同步大小上限，\n本机原件已保留'; break;
   case 'cloud_account_busy':
   case 'library_busy': message='云同步暂忙，\n请稍后重试'; break;
   case 'key_unavailable':
   case 'signing_state_unavailable': message='同步密钥暂不可用，\n请检查设备授权'; break;
   case 'upgrade_required':
   case 'unsupported_feature': message='云端协议需要更新，\n请更新腕上RSS'; break;
   case 'authentication_required':
   case 'authorization_required':
   case 'scope_mismatch': message='云同步授权未通过，\n请检查账号'; break;
   case 'service_key_changed':
   case 'signature_invalid': message='无法验证云同步服务，\n请稍后重试'; break;
   case 'temporarily_unavailable': message='云端暂不可用，\n请稍后重试'; break;
   case 'cloud_sync_deadline_exceeded':
   case 'network_timeout':
   case 'timeout':
   case 'ETIMEDOUT': message='连接云端超时，\n请重试'; break;
   default: message=this.networkFailure?'无法连接云端，\n请检查网络':'云同步未能完成，\n请重试';
  }
  const status=typeof (error as {status?:unknown}|undefined)?.status==='number'?(error as {status:number}).status:undefined;
  const fastContinue=chunked||code==='projection_preparing'||code==='first_follow_pending';
  const heldBody=code==='body_channel_source_missing'||code==='body_channel_capacity_pending';
  const clientRejected=status===400||code==='invalid_request'||code==='invalid_schema'||code==='upgrade_required'||code==='unsupported_feature';
  const terminal=heldBody||clientRejected||code==='replay_detected'||code==='cloud_v2_read_only'||code==='cloud_v2_pending'&&!chunked;
  const retryAtMillis=terminal||code==='choice_pending'||code==='cloud_v2_repo_missing'?undefined:(this.ports.now??Date.now)()+(fastContinue?1000:30_000);
  this.value={...this.value,v2Failure:attention?undefined:true,v2Attention:attention,continuationReady:fastContinue?true:undefined,retryable:!terminal,retryAtMillis};
  this.set(attention?'idle':'error',message,member);
 }
 syncNowResult(manual=false,mode:'all'|'recent128'='recent128',expectedScope?:string,note?:NoteSyncTimes,head?:SyncV3Head):Promise<CloudSyncResult>{
  try{this.guard.require();}catch(error){throw cloudSyncFailure(error,'guard');}const started=(this.ports.now??Date.now)(),epoch=this.statusEpoch;let confirmed=false,v2Chunked=false,headObserved=false,failure:CloudFormatFailure='none',failureCode:string|undefined,failureMethod:string|undefined,failureStatus:number|undefined,cleanupCode:string|undefined;const run=this.tail.then(async()=>{
   if(epoch!==this.statusEpoch)return false;
   this.ports.progress?.start(note);
   this.runEpoch=epoch;this.completion=undefined;this.networkFailure=false;this.durableProgress=false;this.continuationExpected=false;this.transportFailed=false;this.failureStage='lease_acquire';
   this.value={...this.value,restoreProgress:undefined,continuationReady:false,yieldedToWriter:false};
   this.migrationStatus=undefined;
   let prepared:boolean;
   for(;;){
    if(epoch!==this.statusEpoch)return false;
    const before=this.ports.adoptionCheckpoint?.();
    this.budget=new CloudSyncBudget(this.ports.now);this.recordFailure=undefined;
    try{
     prepared=await this.ports.exclusive(async()=>{
      const ready=await this.recover(manual,mode,expectedScope,head);
      if(!this.ports.primaryV2)confirmed=ready;
      return ready;
     });
     break;
    }catch(error){
     // A cold v3 adoption can spend a full work window authenticating the
     // legacy journal. Release the lease and resume in a fresh window only
     // when this run advanced its scoped checkpoint. Cached replay, network
     // failures and stalled local work must not start a retry loop.
     const after=this.ports.adoptionCheckpoint?.();
     if(!(error instanceof CloudSyncDeadlineError)||cloudFailureStage(error,this.failureStage)!=='sync_v3'||!after||
        (before&&(before.binding!==after.binding||after.after<=before.after)))throw error;
     head=undefined;
    }
   }
   if(!this.ports.primaryV2)return prepared;
   if(!prepared||epoch!==this.statusEpoch)return false;
   if(this.value.syncProtocol===3){headObserved=true;return true;}
   this.ports.progress?.stage('compare');
   this.failureStage='sync_v2';
   this.budget.check();
   const migration=this.migrationStatus as SyncV3Status|undefined;
   const result=await this.ports.syncV2?.(expectedScope,migration);
   if(epoch!==this.statusEpoch)return false;
   if(!result)throw Error('cloud_v2_start_unavailable');
   if(result.completionError){
    v2Chunked=result.chunked===true;
    // A returned terminal round observed the head. A thrown failure may not have.
    headObserved=!v2Chunked&&followsV2Head(result.completionError);
    throw Error(result.completionError);
   }
   if(result.migrationOutcome||migration?.migrationState==='migrating'){
    const attention=result.migrationOutcome==='needs_attention';
    this.value={...this.value,retryable:!attention,retryAtMillis:attention?undefined:(this.ports.now??Date.now)()+
     Math.max(1000,migration?.migration?.retryAfterMillis??5000)};
    if(attention)this.set('error','迁移尚未完成，请在手机上检查云同步');
    else this.set('waiting',result.migrationOutcome==='activated'?'迁移已激活，正在接入新资料库':'迁移尚未完成，稍后自动继续');
    return false;
   }
   this.set('complete','云同步完成');
   return true;
  }).catch(original=>{const error=cloudSyncFailure(original,this.failureStage);this.failureStage=cloudFailureStage(error,this.failureStage);failure=cloudFormatFailure(error);const diagnostic=JSON.parse(recordFailureDiagnostic(error));failureCode=diagnostic.code;failureMethod=diagnostic.method;failureStatus=diagnostic.status;const cleanup=(error as {cleanupCode?:unknown})?.cleanupCode;if(typeof cleanup==='string'&&JSON.parse(recordFailureDiagnostic(Error(cleanup))).code!=='unclassified')cleanupCode=cleanup;if(epoch!==this.statusEpoch)return false;
  if(confirmed)return true;
  if((original as {status?:number})?.status===426&&(original as {code?:string})?.code!=='cloud_format_upgrade_required'){
   this.value={...this.value,errorCode:'sync_upgrade_required',retryable:false,retryAtMillis:undefined};
   this.set('error','请升级腕上RSS以继续云同步');
   return false;
  }
  if(this.ports.primaryV2&&(this.failureStage==='sync_v2'||this.failureStage==='sync_v3'||isTransportFailure(original)||failure==='timeout')&&failure!=='suspended'&&!isLibraryOwnerMismatch(original)){
   this.failV2(original,undefined,v2Chunked);
   return false;
  }
  this.networkFailure=isTransportFailure(error);
  const reason=String(error);if(isLibraryOwnerMismatch(error)){this.requireOwnerChoice();}else if(contentRecovery(error)==='upgrade'&&(error as {code?:unknown})?.code==='cloud_format_upgrade_required'){this.value={...this.value,errorCode:'cloud_format_upgrade_required',retryable:false,formatCompatibility:{...(this.value.formatCompatibility??emptyCompatibilityStatus()),editPending:Math.max(1,this.value.formatCompatibility?.editPending??0),upgradeRequired:true}};this.set('error','请升级到最新版本以继续同步');}else if(reason.includes('cloud_snapshot_unit_capacity')){this.value={...this.value,errorCode:'cloud_snapshot_unit_capacity',retryable:false};this.set('error','旧快照单个对象超过本端连续解压上限，请在手机处理后重试');}else if(snapshotDeferred(error)){const abandoned=(error as {snapshotAbandonedItems?:number}).snapshotAbandonedItems;const abandonedItems=Number.isSafeInteger(abandoned)&&abandoned!>0?abandoned!:0;this.value={...this.value,abandonedItems,errorCode:failureCode as typeof SNAPSHOT_DEFER_CODES[number],pendingItems:Math.max(1,this.value.pendingItems??0),retryable:true,retryAtMillis:(this.ports.now??Date.now)()+30000};this.set('waiting',(abandonedItems?'部分私有条目结构不完整，已放弃（'+abandonedItems+'）；':'')+(this.recordFailure?'云记录待重试；':'')+(['cloud_snapshot_object_missing','cloud_snapshot_object_integrity'].includes(failureCode??'')?'私有条目缺少元数据或正文，等待重试':'云快照暂时无法恢复，等待重试'));}else if(reason.includes('cloud_snapshot_progress_stalled')){this.value={...this.value,errorCode:'cloud_snapshot_progress_stalled',retryable:true,retryAtMillis:(this.ports.now??Date.now)()+30000};this.set('waiting','云快照恢复暂未推进，稍后自动继续');}else if(failureCode===CLOUD_HOST_CAPABILITY_UNAVAILABLE){this.value={...this.value,errorCode:CLOUD_HOST_CAPABILITY_UNAVAILABLE,retryable:false,retryAtMillis:undefined};this.set('error','请升级腕上RSS以继续云同步');}else if(failure==='busy'){this.value={...this.value,yieldedToWriter:failureCode==='cloud_writer_busy',retryable:true,retryAtMillis:(this.ports.now??Date.now)()+30000};this.set('idle',failureCode==='cloud_account_busy'?'账号正在更新，稍后自动继续同步':'其他同步正在运行，稍后自动继续同步');}else if(failure==='timeout'||failure==='concurrent-library-change'||failure==='runtime'){this.value={...this.value,retryable:true,retryAtMillis:(this.ports.now??Date.now)()+30000};this.set('error','云同步暂时中断，本机编辑已保留，请稍后重试');}else if(failure==='storage'){this.value={...this.value,retryable:true};this.set('error','本机存储空间不足，请释放空间后重试；本机编辑已保留');}else if(failure==='suspended'){this.value={...this.value,retryable:true,retryAtMillis:Math.max(1,(this.ports.now??Date.now)())};this.set('waiting','等待继续，回到应用或系统后台接手后自动续做');}else if(failure==='gate'){this.value={...this.value,retryable:true,formatCompatibility:{...(this.value.formatCompatibility??emptyCompatibilityStatus()),editPending:1,upgradeRequired:false}};this.set('idle','新格式写入暂未开放，本机编辑已保留');}else if(reason.includes('cloud_format_overlay_resources_pending')){this.value={...this.value,retryable:false,pendingItems:1};this.set('idle','条目资源需要在支持的设备处理，本机编辑已保留');}else if(reason.includes('cloud_format_capacity')){this.value={...this.value,retryable:false};this.set('idle','云资料超过本端处理上限，请先在手机整理；本机编辑已保留');}else if(reason.includes('cloud_format_')){this.value={...this.value,retryable:false,formatCompatibility:{...(this.value.formatCompatibility??emptyCompatibilityStatus()),editPending:Math.max(1,this.value.formatCompatibility?.editPending??0),upgradeRequired:true}};this.set('idle','云资料包含只读格式，本机编辑已保留，请升级后继续');}else if(reason.includes('cloud_private_body_pending'))this.set('idle','正文仍在同步，请稍后重试');else if(contentRecovery(error)==='upgrade'||reason.includes('client_upgrade_required')||reason.includes('snapshot_content_layout_unsupported')){this.value={...this.value,retryable:false};this.set('error','请升级腕上RSS以继续云同步');}else if(['rebuild','plan'].includes(contentRecovery(error)??'')){this.value={...this.value,retryAtMillis:(this.ports.now??Date.now)()+30000};this.set('idle','云端内容正在重建，已排队重试；本机资料已保留');}else if(reason.includes('library_epoch_mismatch'))this.set('waiting-approval','资料库已重置，请重新批准');else if(reason.includes('rotation_proof_invalid')||reason.includes('device_attestation_invalid'))this.set('waiting-approval','密钥验证失败，请重新批准');else if(reason.includes('device_key_conflict'))this.set('waiting-approval','本机云设备公钥冲突，请重新登记本机');else if(reason.includes('library_owner_mismatch'))this.set('error','本机资料属于其他账号，请先选择清空或合并');else this.set('error','云同步失败，请稍后重试');return false;}).then(result=>{try{this.ports.snapshotDiagnostic?.(JSON.stringify(restoreProgressDiagnostic(this.value.restoreProgress??emptyRestoreProgress())));}catch{}if(epoch===this.statusEpoch)this.value={...this.value,continuationReady:!result&&(v2Chunked||this.durableProgress&&!this.transportFailed&&(failureCode==='cloud_sync_deadline_exceeded'||this.continuationExpected&&failure==='none'))};if(this.value.continuationReady&&!v2Chunked){idleHit(failureCode==='cloud_sync_deadline_exceeded'?88:89);this.value={...this.value,phase:'waiting',message:'等待继续，正在续接恢复',retryable:true,retryAtMillis:(this.ports.now??Date.now)()+1000};this.emit();}emitCloudFormat(this.ports.formatDiagnostic,{event:'format-sync',outcome:this.value.continuationReady?'deferred':epoch!==this.statusEpoch?'superseded':result?'complete':failure==='busy'||failure==='suspended'||snapshotDeferred({code:failureCode})||failureCode==='cloud_snapshot_progress_stalled'||failureCode==='cloud_sync_deadline_exceeded'?'deferred':failure==='none'&&this.value.phase!=='error'?'deferred':'failed',...(failureCode?{code:failureCode,stage:this.failureStage,...(failureMethod?{method:failureMethod}:{}),...(failureStatus!==undefined?{status:failureStatus}:{}),...(cleanupCode?{cleanupCode}:{})}:this.recordFailure?{code:this.recordFailure.code}:{}),...(this.recordFailure?{recordCode:this.recordFailure.code,recordStage:this.recordFailure.stage}:{}),category:failure==='none'&&this.recordFailure?this.recordFailure.category:(!result&&failure==='none'&&this.value.formatCompatibility?.upgradeRequired?'format':!result&&failure==='none'&&this.value.phase==='error'?'other':failure),durationMillis:Math.max(0,(this.ports.now??Date.now)()-started)});
  if(epoch!==this.statusEpoch)return {ok:false};
  const {continuationReady,retryable,retryAtMillis}=this.value;
  const outcome:CloudSyncResult={ok:result,resultSequence:++this.resultSequence,continuationReady,retryable,retryAtMillis,
   ...(headObserved?{headObserved:true}:{}),
   ...(!result&&this.networkFailure?{networkFailure:true}:{})};
  const completed=result?this.completion:undefined;
  this.value={...this.value,resultSequence:outcome.resultSequence,
   ...(completed?{phase:'complete',message:completed.message,lastCompletedAt:completed.at}:{})};
  this.ports.progress?.finish(result?'complete':'incomplete',completed?.at);
  this.emit();
  return outcome;
  });this.tail=run;return run;
 }
 private async refreshUsage(){return (await this.usageRefresh?.())!==false;}
 private async recover(manual:boolean,mode:'all'|'recent128',expectedScope?:string,head?:SyncV3Head){let recovery:string|undefined;for(let attempt=0;attempt<2;attempt++){this.completion=undefined;this.networkFailure=false;let refreshed=false;this.usageRefresh=undefined;try{const result=await this.run(manual,mode,attempt>0,recovery==='rebuild',expectedScope,attempt===0?head:undefined);refreshed=true;const announced=await this.refreshUsage();return result&&announced;}catch(original){if(isLibraryOwnerMismatch(original))throw original;if(String(original).includes('cloud_sync_deadline_exceeded')||cloudFormatFailure(original)==='suspended'||String(original).includes(CLOUD_HOST_CAPABILITY_UNAVAILABLE))throw original;let error=original;if(!refreshed)try{await this.refreshUsage();}catch(latest){if(contentRecovery(latest)==='rebuild'||String(latest).includes('library_epoch_mismatch'))error=latest;}const kind=contentRecovery(error);if(attempt||!['rebuild','plan'].includes(kind??''))throw error;recovery=kind;this.set('idle',kind==='rebuild'?'云端内容已清理，正在从本机重建同步':'云端上传计划已失效，正在重新准备');}}return false;}
 private async manifest(s:CloudSession,h:CloudSnapshotHead,bytes:Uint8Array){
  headValid(h);if(bytes.length!==h.manifestSizeBytes||await this.ports.hash(bytes)!==h.manifestSha256)throw Error('云 manifest 哈希或长度不符');
  const key=await s.keys.accountKey(s.userId,h.keyVersion);if(!key)throw Error('缺少账号密钥，请在手机端重新批准');
  try{const m=await s.codec.decryptManifest(key,h.id,bytes);
   if(!cloudCompatibility(m).opaque&&h.sourceDeviceId.startsWith('reader-migration-')&&m.objects.some(o=>!o.name.startsWith('reader/')||!!o.privateBook))throw Error('无效阅读器迁移对象');
   if(m.sourceDeviceId!==h.sourceDeviceId||m.deviceSequence!==h.deviceSequence||m.keyVersion!==h.keyVersion||!sameRecord(m.parentHeads,h.parentHeads)||!sameRecord(m.observedHeads,h.observedHeads))throw Error('云 manifest 身份不符');return m;
  }finally{key.fill(0);}
 }
 private async finishV3(s:CloudSession,status:SyncV3Status,member:CloudMemberState,current:()=>Promise<void>,verifiedHead?:true){
  this.failureStage='sync_v3';
  this.value={...this.value,syncProtocol:3};
  this.set('downloading','正在同步云端资料',member);
  const v3=s.syncV3!;
  await withV3Changes(v3.store,async()=>{await v3.sync(status,verifiedHead);await current();},()=>this.ports.onChanged?.());
  const work=await v3.store.incompleteWork?.(status.libraryId!);
  await current();
  if(work && (work.pending || work.deferred || work.quarantined)){
   this.value={...this.value,pendingItems:work.pending+work.deferred+work.quarantined};
   this.set('idle',work.quota?'云空间不足，部分资料待上传':'部分资料仍待同步，已保留本机内容',member);
   return false;
  }
  if(status.writable===false){this.set('idle','云端只读，未上传本机改动',member);return false;}
  this.set('complete','云同步完成',member);
  return true;
 }
 private async run(manual:boolean,mode:'all'|'recent128',freshPlan=false,forceContentReset=false,expectedScope?:string,head?:SyncV3Head){
  this.ports.progress?.stage('connecting');
  this.value={...this.value,v2Failure:undefined,v2Attention:undefined,retryAtMillis:undefined,pendingItems:undefined,abandonedItems:undefined,retryable:undefined,errorCode:this.value.ownerChoiceRequired?'library_owner_mismatch':undefined,formatCompatibility:undefined};this.failureStage='network';this.guard.require();const network=await this.ports.network();
  if(!network.active||!network.validated){
   if(this.ports.primaryV2)this.failV2(Error('cloud_v2_offline'));
   else {this.networkFailure=true;this.set('idle','等待网络连接');}
   return false;
  }
  // Unknown/cellular/ethernet transports do not silently authorize private bodies.
  const full=manual||(network.wifi&&!network.metered);
  this.failureStage='session_open';this.budget?.check();const s=await this.ports.open(()=>{this.budget?.check();if(this.runEpoch!==this.statusEpoch)throw Error('cloud_operation_superseded');},expectedScope,this.ports.progress);if(!s){if(this.runEpoch===this.statusEpoch)this.reset();return false;}
  const current=async()=>{this.budget?.check();this.guard.require();if(this.runEpoch!==this.statusEpoch)throw Error('cloud_operation_superseded');await s.assertCurrent();this.budget?.check();};
  this.failureStage='owner';
  await current();
  if(s.assertOwnership){await s.assertOwnership();await current();}
  if(s.ownershipChecked||s.assertOwnership)this.ownerResolved();
  const prepare=()=>this.set('registering',this.ports.primaryV2?'正在准备账号和密钥':'正在核对云空间');
  prepare();
  const cache=this.ports.v3Heads;
  const verified=!manual&&this.value.syncProtocol===3&&s.syncV3&&head&&
   cache?.match(head,expectedScope,s.deviceId,s.userId,(this.ports.now??Date.now)());
  if(verified&&head){
   try{return await this.finishV3(s,head.status,verified,current,true);}
   catch(error){
    cache?.clear();
    if(!cache?.fallback(error))throw error;
    await current();
    prepare();
   }
  }
  cache?.clear();
  this.ports.progress?.stage('keys');
  this.failureStage='bootstrap';let bootstrap=await s.client.bootstrap();await current();
  const continueWithAnnouncement=async(boot:typeof bootstrap)=>{
   if(boot.syncV2||s.syncV3&&boot.devices.some(device=>device.deviceId===s.deviceId&&!device.revokedAt))return true;
   await this.ports.keysReady?.({userId:s.userId,deviceId:s.deviceId,keys:s.keys,syncV2:boot.syncV2,bootstrap:boot});
   if(!this.ports.primaryV2)return true;
   this.completion=undefined;
   this.failV2(Error('cloud_v2_not_announced'),boot.member);
   return false;
  };
  if(!await continueWithAnnouncement(bootstrap))return false;
  this.failureStage='content';const content=parseContentState(bootstrap);
  s.client.setEpoch(bootstrap.libraryEpoch);s.client.setContentGeneration(content.contentGeneration);
  let changeRead:CloudChangeRead|undefined,changeContext='',checkedHeads:CloudSnapshotHead[]|undefined,checkedRecordsFormat:number|undefined,checkedRecordsRevision:string|undefined,remoteSame=false,remoteVerifiedAt:number|undefined;
  const probeDevice=bootstrap.devices.find(d=>d.deviceId===s.deviceId);
  if(!this.ports.primaryV2&&s.changes&&s.client.recordsHead&&probeDevice&&!probeDevice.revokedAt&&!forceContentReset&&!freshPlan){
   try{
    idleHit(80);changeContext=JSON.stringify([bootstrap.libraryEpoch,content.contentGeneration,content.contentEmpty,content.contentClearedAt,full,mode,bootstrap.keyVersionFloor,bootstrap.keyCommitments,bootstrap.keyEnvelopes.map(e=>[e.id,e.envelope.keyVersion]),probeDevice.attestationKeyVersion??null,probeDevice.publicKeySpki,probeDevice.attestation,bootstrap.member.plan,bootstrap.member.readable,bootstrap.member.writable,bootstrap.member.active]);
    changeRead=await s.changes.read(changeContext);checkedHeads=await s.client.snapshotHeads();checkedHeads.forEach(headValid);
    const page=await s.client.recordsHead(changeRead.remote?.recordsRevision??changeRead.checkpoint?.recordsRevision??'0',s.deviceId);
    if(![0,1].includes(page.formatVersion)||!/^(0|[1-9][0-9]*)$/.test(page.headRevision)||page.libraryEpoch!==bootstrap.libraryEpoch||page.keyVersionFloor!==bootstrap.keyVersionFloor||JSON.stringify(page.keyCommitments)!==JSON.stringify(bootstrap.keyCommitments))throw Error('cloud_change_remote_fence_changed');
    checkedRecordsFormat=page.formatVersion;checkedRecordsRevision=page.headRevision;
    remoteSame=!manual&&cloudRemoteUnchanged(changeRead,headsToken(checkedHeads,page.formatVersion),page.headRevision,(this.ports.now??Date.now)());
    if(remoteSame)remoteVerifiedAt=(changeRead.remote??changeRead.checkpoint)!.verifiedAt;
    if(!manual&&cloudChangeUnchanged(changeRead,headsToken(checkedHeads,page.formatVersion),page.headRevision,(this.ports.now??Date.now)())){await current();
     // P6 also starts after an idle v1 round (including a fresh app process).
     // The persisted idle witness never substitutes for account-key validation.
     if(this.ports.keysReady&&bootstrap.syncV2&&probeDevice&&probeDevice.revokedAt===null){const ready=await s.keys.acceptBootstrap(s.userId,s.deviceId,bootstrap.keyEnvelopes,bootstrap,probeDevice.attestation&&probeDevice.attestationKeyVersion?{keyVersion:probeDevice.attestationKeyVersion,mac:probeDevice.attestation}:undefined);await current();if(ready==='ready')await this.ports.keysReady({userId:s.userId,deviceId:s.deviceId,keys:s.keys,syncV2:bootstrap.syncV2,bootstrap});}
     idleHit(81);this.set('complete',full?'云同步完成':'阅读状态已同步；正文等待Wi-Fi',bootstrap.member);return true;}
    idleHit(82);
   }catch(error){await current();if(contentRecovery(error)==='upgrade')throw error;idleHit(84);changeRead=undefined;checkedHeads=undefined;checkedRecordsFormat=undefined;remoteSame=false;remoteVerifiedAt=undefined;}
  }
  if(!this.ports.primaryV2){
  await s.prepareRestore?.();
  const changedEpoch=await s.state.acceptEpoch(bootstrap.libraryEpoch);if(changedEpoch){await s.invalidate?.();this.set('waiting-approval','资料库已重置，请重新批准',bootstrap.member);return false;}
  const previousGeneration=await s.state.contentGeneration();
  if(forceContentReset||previousGeneration!==undefined&&previousGeneration!==content.contentGeneration||content.contentEmpty){await current();await s.cache.clear(s.userId);await s.state.clearContent();await current();this.set('registering','云端内容已清理，正在从本机重建同步',bootstrap.member);}
  await s.state.rememberContentGeneration(content.contentGeneration);s.client.setContentGeneration(content.contentGeneration);
  }
  this.usageRefresh=async()=>{const latest=await s.client.bootstrap();await current();if(this.ports.primaryV2&&!await continueWithAnnouncement(latest))return false;if(latest.libraryEpoch!==bootstrap.libraryEpoch)throw Error('library_epoch_mismatch');if(parseContentState(latest).contentGeneration!==content.contentGeneration)throw Object.assign(Error('cloud_content_rebuild_required'),{status:409,code:'cloud_content_rebuild_required'});this.value={...this.value,member:latest.member,usedBytes:latest.member.usedBytes,reservedBytes:latest.member.reservedBytes,quotaBytes:latest.member.quotaBytes};if(!this.completion)this.emit();return true;};
  this.failureStage='device';let device=bootstrap.devices.find(d=>d.deviceId===s.deviceId);
  if(device?.revokedAt){await s.invalidate?.();this.set('waiting-approval','云设备已撤销，请重新批准',bootstrap.member);return false;}
  const publicKey=await s.keys.publicKeySpki(s.userId,s.deviceId);
  // Reading cloud state does not depend on registration or subscription entitlement.
  if(!device){await current();await s.client.registerDevice(s.deviceId,s.displayName,publicKey,Math.max(bootstrap.keyVersionFloor+1,1));}
  const upgrade=await s.keys.prepareLegacyUpgrade?.(s.userId,s.deviceId,bootstrap);
  if(upgrade&&!device?.attestation){
   if(device&&canonicalSpki(device.publicKeySpki)!==canonicalSpki(publicKey))throw Error('device_key_conflict');
   await s.client.registerDevice(s.deviceId,s.displayName,publicKey,upgrade.keyVersion,upgrade.attestation);
   const epoch=bootstrap.libraryEpoch,generation=content.contentGeneration;bootstrap=await s.client.bootstrap();await current();if(parseContentState(bootstrap).contentGeneration!==generation)throw Object.assign(Error('cloud_content_rebuild_required'),{status:409,code:'cloud_content_rebuild_required'});if(bootstrap.libraryEpoch!==epoch){await s.invalidate?.();throw Error('library_epoch_mismatch');}if(!await continueWithAnnouncement(bootstrap))return false;device=bootstrap.devices.find(d=>d.deviceId===s.deviceId);
  }
  this.failureStage='keys';let ready:string;
  try{ready=await s.keys.acceptBootstrap(s.userId,s.deviceId,bootstrap.keyEnvelopes,bootstrap,device?.attestation&&device.attestationKeyVersion?{keyVersion:device.attestationKeyVersion,mac:device.attestation}:undefined);}
  catch(error){if(String(error).includes('library_epoch_mismatch'))await s.invalidate?.();throw error;}
  if(ready==='waiting-approval'){this.set('waiting-approval','请在已登录设备上批准此手表',bootstrap.member);return false;}
  await current();
  const member=bootstrap.member;
  const event={userId:s.userId,deviceId:s.deviceId,keys:s.keys,syncV2:bootstrap.syncV2,bootstrap};
  if(this.ports.primaryV2){
   this.failureStage='sync_v2';
   await this.ports.keysReady?.(event);
   const sync3V1Enabled=async()=>s.syncV3?.sync3Enabled?await s.syncV3.sync3Enabled().catch(()=>false):false;
   const route=member.readable?await s.syncV3?.route(member.writable?async()=>member.writable&&await sync3V1Enabled():false,member.writable):undefined;
   await current();
   if(route&&route.track!=='v2')this.usageRefresh=undefined;
   if(route?.track==='fenced'){
    if(route.status.libraryId&&member.writable&&bootstrap.syncV2&&this.ports.syncV2&&await sync3V1Enabled()){
     await current();
     this.value={...this.value,syncProtocol:2};
     this.migrationStatus=route.status;
     this.set('registering','正在继续资料迁移',member);
     return true;
    }
    this.value={...this.value,syncProtocol:3,retryable:true,retryAtMillis:(this.ports.now??Date.now)()+Math.max(1000,route.status.migration?.retryAfterMillis??5000)};
    this.set('waiting','云端正在迁移资料，稍后自动继续',member);
    return false;
   }
   if(route?.track==='read_only'){
    this.set('idle','云端只读，未上传本机改动',member);
    return false;
   }
   if(route?.track==='v3'){
    const checkedAt=(this.ports.now??Date.now)();
    const result=await this.finishV3(s,route.status,member,current);
    if(this.runEpoch===this.statusEpoch&&expectedScope){
     cache?.remember({scope:expectedScope,deviceId:s.deviceId,status:route.status,observedAt:checkedAt},member);
    }
    return result;
   }
   if(route?.track==='v2')await s.syncV3!.store.resumeV2();
   this.value={...this.value,syncProtocol:2};
   if(!bootstrap.syncV2){
    this.failV2(Error('cloud_v2_not_announced'),member);
    return false;
   }
   this.migrationStatus=route?.status.migrationState==='not_started'?route.status:undefined;
   this.set('registering','正在同步云端资料',member);
   return true;
  }
  try{await this.ports.keysReady?.(event);}catch{}
  this.failureStage='checkpoint';const restore=await new SnapshotRestoreCheckpoint(s,this.ports.hash,current,this.ports.now??Date.now,metric=>{try{this.ports.snapshotDiagnostic?.(JSON.stringify(metric));}catch{}}).open(bootstrap.libraryEpoch,content.contentGeneration);
  this.failureStage='run';const resumed=!remoteSame&&restore.active&&restore.phase!=='records';
  try{

  let records:WatchCloudRecords|undefined,recordFailure='',recordStage:RecordFailureStage='open',recordStarted=(this.ports.now??Date.now)();
  const recordStep=async<T>(stage:RecordFailureStage,run:()=>Promise<T>)=>{recordStage=stage;recordStarted=(this.ports.now??Date.now)();let success=false;try{await current();const result=await run();await current();success=true;return result;}finally{try{this.ports.recordDiagnostic?.(JSON.stringify({event:'records-stage',stage,outcome:success?'complete':'failed',durationMillis:Math.max(0,(this.ports.now??Date.now)()-recordStarted)}));}catch{}}};
  const recordError=(e:unknown)=>{this.networkFailure ||= isTransportFailure(e);if(cloudFormatFailure(e)==='transport')this.transportFailed=true;const diagnostic=recordFailureDiagnostic(e,recordStage,(this.ports.now??Date.now)()-recordStarted);const classified=JSON.parse(diagnostic);this.recordFailure={code:classified.code,stage:recordStage,category:cloudFormatFailure(e)};try{this.ports.recordDiagnostic?.(diagnostic);}catch{/* Diagnostics must not change sync. */}const text=String(e);if(isLibraryOwnerMismatch(e)||String(e).includes('cloud_sync_deadline_exceeded')||cloudFormatFailure(e)==='suspended'||contentRecovery(e)||text.includes(CLOUD_HOST_CAPABILITY_UNAVAILABLE))throw e;if(/library_epoch_mismatch|cloud_operation_superseded|账号|cloud_account_|client_upgrade_required|device_attestation|commitment|library_owner_mismatch/.test(text))throw e;recordFailure=text.includes('cloud_record_count_limit')?'云记录数量已达上限':text.includes('cloud_quota_exceeded')?'云记录空间不足':text.includes('cloud_records_consent_required')?'请先在手机启用云记录':'云记录待重试';};
  s.library.trackProgress?.(async unit=>restore.commit('library:'+unit));
  const openRecords=async()=>{const value=await s.records(bootstrap,current);value.trackProgress?.(unit=>restore.commit('records:'+restore.cycle+':'+unit));if(remoteSame&&(!checkedRecordsRevision||!value.openForPublish||!await value.openForPublish(checkedRecordsRevision))){remoteSame=false;remoteVerifiedAt=undefined;}return value;};
  // Account checks are done; say what the long part actually is.
  this.set('downloading','正在恢复收藏和阅读进度',member);
  if(!resumed)try{records=await recordStep('open',openRecords);if(!remoteSame){if(await recordStep('pull',()=>records!.pull()))await this.ports.onChanged?.();await recordStep('interactions',async()=>records!.flushInteractions?.());}}catch(e){recordError(e);}

  if(!restore.active)await restore.begin();
  await current();const heads=checkedHeads??await s.client.snapshotHeads();heads.forEach(headValid);
  if(new Set(heads.map(h=>h.sourceDeviceId)).size!==heads.length)throw Error('重复云设备 head');
  const supported=(o:import('./codec').CloudObject)=>isBookCompanion(o)||o.name==='notes-state.json'||o.name==='notes-assets.zip'||o.name===PRIVATE_OVERLAY_NAME||o.name.startsWith('private/articles/')||o.name==='rss-state.json'||o.name==='library-sync.json'||o.name==='private-library.wrss'||o.name.startsWith('reader/')||!!o.privateBook;
  const restored=await (remoteSame?openAppliedSnapshotInputs:restoreSnapshots)({session:s,heads,full,journal:restore,current,progress:value=>{if(this.runEpoch===this.statusEpoch){this.value={...this.value,restoreProgress:value};this.emit();}},manifest:(h,b)=>this.manifest(s,h,b),hash:this.ports.hash,supported,now:this.ports.now??Date.now,status:(percent,phase)=>this.set(phase==='apply'?'merging':'downloading',phase==='apply'?`正在落盘私有资料 ${percent}%`:`正在恢复云快照 ${percent}%`,member),changed:()=>this.ports.onChanged?.()});
  const {snapshots,compatibility}=restored;let {changed,pendingItems,abandonedItems,formatBlocked}=restored;
  // A different library owner needs an explicit choice before rebuilding the
  // previous account's public-source projection or issuing its RSS requests.
  // Keep read-only cloud recovery above and recheck again before every upload.
  await current();await s.assertUpload?.();
  const readingPlans:{unit:string;payloadKey:string;url:string;mode:'all'|'recent128'}[]=[];
  let inventoryFailures=0;
  if(restore.phase==='snapshots')await restore.phaseDone('inventory');
  if(!remoteSame){this.set('downloading','正在更新公共 RSS 库',member);const sources=await s.library.publicSources();let completed=0;for(const source of sources){
   const inventoryMode=full&&!manual?await s.library.readingInventoryMode?.(source.url,mode)??mode:mode;
   const unit='inventory:'+restore.cycle+':'+await restore.token(JSON.stringify([heads.map(h=>[h.id,h.manifestSha256]).sort((a,b)=>a[0].localeCompare(b[0])),inventoryMode,source.url])),payloadKey=await restore.token(unit);readingPlans.push({unit,payloadKey,url:source.url,mode:inventoryMode});if(restore.has(unit)){completed++;continue;}
   await current();try{const saved=await restore.read(payloadKey);const inventory:Awaited<ReturnType<CloudSession['client']['resolveRssSource']>>=saved?JSON.parse(utf8Decode(saved)):await restore.timed('inventory',0,()=>s.client.resolveRssSource(source.url,inventoryMode));if(!saved)await restore.write(payloadKey,utf8Encode(JSON.stringify(inventory)));await current();changed=(await s.library.mergeInventory({...inventory,url:source.url},{checkpoint:restore.apply(unit,(done,total)=>this.set('downloading',`正在更新公共 RSS 库 ${Math.floor((completed+(total?done/total:0))*100/Math.max(1,sources.length))}%`,member)),skipReading:true})>0)||changed;await restore.commit(unit);completed++;this.set('downloading',`正在更新公共 RSS 库 ${Math.floor(completed*100/Math.max(1,sources.length))}%`,member);}catch{this.transportFailed=true;await current();inventoryFailures++;}
  }}
  if(resumed){await restore.phaseDone('records');
   // Measured warm records cost ~120s on the watch. Do not start that lane in a
   // nearly exhausted snapshot window; never reset/extend the 300s budget.
   if((this.budget?.remainingMillis()??0)<150000){this.continuationExpected=true;this.value={...this.value,retryAtMillis:(this.ports.now??Date.now)()+1};this.set('idle','云快照检查点已保存，继续恢复阅读状态',member);return false;}
   try{records=await recordStep('open',openRecords);if(await recordStep('pull',()=>records!.pull()))await this.ports.onChanged?.();await recordStep('interactions',async()=>records!.flushInteractions?.());}catch(e){recordError(e);}
  }
  const recordScope='heads:'+await restore.token(JSON.stringify(heads.map(h=>[h.id,h.manifestSha256]).sort((a,b)=>a[0].localeCompare(b[0]))));
  if(!remoteSame&&records&&!recordFailure)try{if(await recordStep('reapply',()=>records!.reapply(recordScope,unit=>restore.commit('records-replay:'+recordScope+':'+unit))))changed=true;}catch(e){recordError(e);}
  if(records&&!recordFailure)try{for(const plan of readingPlans){const unit=plan.unit+':reading-v2';if(restore.has(unit)||!restore.has(plan.unit))continue;await current();let bytes=await restore.read(plan.payloadKey);let inventory:RssInventory;
   if(bytes)inventory={...JSON.parse(utf8Decode(bytes)),url:plan.url};else{inventory={...await s.client.resolveRssSource(plan.url,plan.mode),url:plan.url};await restore.write(plan.payloadKey,utf8Encode(JSON.stringify(inventory)));const repair=unit+':metadata:'+await restore.token(JSON.stringify(inventory));changed=(await s.library.mergeInventory(inventory,{checkpoint:restore.apply(repair),skipReading:true})>0)||changed;await restore.commit(repair);}
   changed=(await records.reapplyInventory?.(inventory)>0)||changed;await restore.commit(unit);
  }}catch(e){recordError(e);}
  if(changed)await this.ports.onChanged?.();await current();
  await s.assertUpload?.();
  // Certify remote application independently of publication. An interrupted
  // local export must not force the same remote journals to replay next time.
  if(!remoteSame&&s.changes&&changeRead&&checkedRecordsFormat!==undefined&&!recordFailure&&!inventoryFailures&&!pendingItems&&!abandonedItems&&!formatBlocked&&records?.fullyAppliedRevision!==undefined&&!records.compatibility?.upgradeRequired)try{
   const observed=await s.changes.read(changeContext),at=Math.floor((this.ports.now??Date.now)());
   if(await s.changes.commitRemote(observed.stamp,headsToken(heads,checkedRecordsFormat),records.fullyAppliedRevision,at))remoteVerifiedAt=at;
  }catch{/* Missing metadata forces the safe full path on the next attempt. */}
  // A new remote descriptor need not change canonical local data. Preserve the
  // successful publish witness and its original safety deadline in that case.
  if(!manual&&s.changes&&changeRead&&checkedRecordsFormat!==undefined&&!recordFailure&&!inventoryFailures&&!pendingItems&&!abandonedItems&&!formatBlocked){
   let reuse:CloudChangeRead|undefined;
   try{const observed=await s.changes.read(changeContext),recordCompat=records?.compatibility??emptyCompatibilityStatus();if(cloudLocalUnchanged(observed,(this.ports.now??Date.now)())&&!recordCompat.upgradeRequired&&records?.fullyAppliedRevision!==undefined)reuse=observed;}catch{}
   if(reuse&&records?.fullyAppliedRevision!==undefined){
    await restore.finish();try{const committed=await s.changes.commit(reuse.stamp,headsToken(heads,checkedRecordsFormat),records.fullyAppliedRevision,reuse.checkpoint!.verifiedAt,remoteVerifiedAt);idleHit(committed?83:99);}catch{}
    idleHit(64);this.set('complete',full?'云同步完成':'阅读状态已同步；正文等待Wi-Fi',member);return true;
   }
  }
  // Flush after all public refreshes and merges. Failures stay in the records lane.
  if(records&&!recordFailure)try{try{await recordStep('flush',()=>records!.flush());}catch(e){if(!String(e).includes('cloud_record_conflict'))throw e;await recordStep('pull',()=>records!.pull());await recordStep('flush',()=>records!.flush());}}catch(e){recordError(e);}
  let exportStamp:CloudChangeStamp|undefined;if(s.changes&&changeRead)try{exportStamp=(await s.changes.read(changeContext)).stamp;}catch{}
  let publishedHead:CloudSnapshotHead|undefined;
  const version=await s.keys.currentKeyVersion(s.userId);if(snapshots.some(v=>v.manifest.keyVersion!==version&&v.manifest.objects.some(isBookCompanion)))formatBlocked=true;const payload=await restore.timed('export',0,()=>s.library.exportPayloads(full,true));await current();
  const contentHash=await this.ports.hash(utf8Encode(`v3:${bootstrap.libraryEpoch}:${content.contentGeneration}:${version}:${payload.fingerprint}`));
  const fresh=await s.client.snapshotHeads();fresh.forEach(headValid);
  // Do not claim to have observed a head that arrived while we were merging.
  if(fresh.length!==heads.length||fresh.some(h=>!heads.some(old=>old.id===h.id&&old.manifestSha256===h.manifestSha256)))throw Error('云资料已更新，请重试');
  let previous:CloudManifest|undefined;
  const own=fresh.find(h=>h.sourceDeviceId===s.deviceId);
  if(own&&full){let cached=await s.cache.manifest(s.userId,own.id);if(cached&&(cached.length!==own.manifestSizeBytes||await this.ports.hash(cached)!==own.manifestSha256))cached=undefined;
   if(!cached){const remote=await s.client.snapshot(own.id);cached=await s.client.download(remote.manifestUrl,own.manifestSizeBytes,own.manifestSha256);}
   previous=snapshots.find(v=>v.h.id===own.id)?.manifest??await this.manifest(s,own,cached);await s.cache.storeManifest(s.userId,own.id,cached);
   if(own.keyVersion!==version&&(cloudHasUnknownData(previous)||previous.objects.some(o=>cloudCompatibility(o).readOnly||cloudHasUnknownData(o)||!supported(o)))){formatBlocked=true;compatibility.opaque++;}
  }
  const verifiedSequences=new Map(await Promise.all(snapshots.map(async v=>[v.h.sourceDeviceId,await s.state.applied(v.h.sourceDeviceId,true)] as const)));
  const verifiedParents=snapshots.filter(v=>v.h.deviceSequence<=(verifiedSequences.get(v.h.sourceDeviceId)??0));
  if(!previous&&full)previous=[...verifiedParents].reverse().find(v=>v.manifest.keyVersion===version&&!cloudCompatibility(v.manifest).readOnly&&Array.isArray(v.manifest.objects)&&v.manifest.objects.some(o=>o.name==='private-library.wrss'||o.name===PRIVATE_OVERLAY_NAME||o.name.startsWith('reader/')||!!o.privateBook))?.manifest;
  if(full&&s.client.refreshR48WriteGate)await s.client.refreshR48WriteGate();
  if(snapshots.some(v=>hasPrivateOverlay(v.manifest)||Array.isArray(v.manifest.objects)&&v.manifest.objects.some(o=>!!o.objectKeyEnvelope||!!o.entryRef))&&s.client.r48WriteEnabled!==true)formatBlocked=true;
  const writeBlockedByGate=snapshots.some(v=>hasPrivateOverlay(v.manifest)||Array.isArray(v.manifest.objects)&&v.manifest.objects.some(o=>!!o.objectKeyEnvelope||!!o.entryRef))&&s.client.r48WriteEnabled!==true;
  this.value={...this.value,formatEvolution:{writeV1Enabled:s.client.r48WriteEnabled===true,migrationV1Enabled:false,privateOverlayHeads:snapshots.filter(v=>hasPrivateOverlay(v.manifest)).length,acceptedOutputObjects:snapshots.reduce((n,v)=>n+(Array.isArray(v.manifest.objects)?v.manifest.objects.filter(o=>!!o.objectKeyEnvelope).length:0),0)}};
  const sameContent=!!own&&previous?.settings?.snapshotContentLayout===3&&previous.settings.libraryEpoch===bootstrap.libraryEpoch&&previous.settings.snapshotContentHashV3===contentHash;
  // Complete may have committed remotely before a crash/disk-full interrupted
  // latest/pending/cursor writes. Reconcile only a fully verified, applied own
  // head matching the CURRENT local export, without a new publish or write gate.
  if(full&&sameContent&&own&&own.deviceSequence<=(verifiedSequences.get(s.deviceId)??0)){
   const saved=await s.cache.pending(s.userId),latest=await s.cache.latest(s.userId);
   if(saved?.id===own.id||latest?.id!==own.id||await s.state.lastContentHash(true)!==contentHash){
    await current();const bytes=await s.cache.manifest(s.userId,own.id);if(!bytes||bytes.length!==own.manifestSizeBytes||await this.ports.hash(bytes)!==own.manifestSha256)throw Error('云 manifest 缓存缺失或校验失败');
    await s.cache.storeManifest(s.userId,own.id,bytes,true);await s.cache.clearPending(s.userId,own.id);await s.state.markUploaded(contentHash,true);
   }
  }
  const now=(this.ports.now??Date.now)();
  const throttled=!manual&&!!own&&previous&&now-previous.createdAtMillis<10*60*1000;
  let completedPrivateArticleIds:readonly string[]=full&&sameContent?payload.articleIds??[]:[];let completedBookIds:readonly string[]=full&&sameContent&&previous?.settings.privateBodyFingerprintV2===payload.fingerprint&&Array.isArray(previous.settings.privateBodyBookIds)?previous.settings.privateBodyBookIds.filter((id):id is string=>typeof id==='string'&&(payload.bookIds??[]).includes(id)):[];
  if(full&&!formatBlocked&&!records?.compatibility?.readOnly&&!records?.compatibility?.opaque&&!records?.compatibility?.editPending&&!recordFailure&&!sameContent&&!throttled&&(payload.objects.length>0||!!own&&!payload.pendingPrivateArticles)){
   const key=await s.keys.accountKey(s.userId,version);if(!key)throw Error('当前账号主密钥不存在');
   let attemptedId:string|undefined;
   try{
    await payload.materialize?.();await current();
    const saved=await s.cache.pending(s.userId);let pending:CloudManifest|undefined;
    if(saved)try{const m=await s.codec.decryptManifest(key,saved.id,saved.bytes);if(m.sourceDeviceId===s.deviceId&&m.keyVersion===version&&m.settings.libraryEpoch===bootstrap.libraryEpoch&&m.settings.snapshotContentLayout===3&&m.settings.contentGeneration===content.contentGeneration)pending=m;}catch{/* Authentication failure never licenses ciphertext reuse. */}
    if(pending)previous=pending;
    const createStarted=(this.ports.now??Date.now)();let snapshot=await s.codec.create({accountKey:key,keyVersion:version,sourceDeviceId:s.deviceId,sequence:await s.state.nextSequence(Math.max(bootstrap.devices.find(d=>d.deviceId===s.deviceId)?.lastSequence??0,...fresh.filter(h=>h.sourceDeviceId===s.deviceId).map(h=>h.deviceSequence))),snapshotId:await this.ports.uuid(),createdAtMillis:(this.ports.now??Date.now)(),objects:payload.objects,reuseManifests:verifiedParents.filter(v=>v.manifest.keyVersion===version&&!cloudCompatibility(v.manifest).readOnly).map(v=>v.manifest),removedPrivateArticleIds:payload.removedArticleIds,removedPrivateArticleUrls:payload.removedArticleUrls,removedObjectNames:payload.removedObjectNames,restoreInflate:restored.inflateArchive,readRestoreObject:(manifest,object,site)=>restored.readObject(manifest,object,site),readPreviousChunk:previous?.keyVersion!==version?undefined:async hash=>{let bytes=await s.cache.chunk(s.userId,hash);if(bytes)return bytes;const target=snapshots.flatMap(v=>v.remote.chunks).find(c=>c.sha256===hash);if(!target)throw Error('cloud_format_previous_missing');await current();bytes=await s.client.download(target.signedUrl,target.sizeBytes,hash);await s.cache.storeChunk(s.userId,hash,bytes);return bytes;},settings:{contentGeneration:content.contentGeneration,snapshotContentLayout:3,libraryEpoch:bootstrap.libraryEpoch,snapshotContentHashV3:contentHash,podjsPrivateBodyFingerprintV3:payload.fingerprint,privateBodyFingerprintV2:payload.fingerprint,privateBodyBookIds:payload.bookIds??[],privateBodyArticleIds:payload.articleIds??[]},parentHeads:Object.fromEntries(fresh.map(h=>[h.sourceDeviceId,h.id])),observedHeads:Object.fromEntries(await Promise.all(fresh.map(async h=>[h.sourceDeviceId,Math.min(h.deviceSequence,await s.state.applied(h.sourceDeviceId,full))]))),previous});
    if(!freshPlan&&pending&&saved&&JSON.stringify(pending.objects)===JSON.stringify(snapshot.manifest.objects)&&
      sameRecord(pending.parentHeads,snapshot.manifest.parentHeads)&&sameRecord(pending.observedHeads,snapshot.manifest.observedHeads)&&
      (this.ports.now??Date.now)()-pending.createdAtMillis>=0&&(this.ports.now??Date.now)()-pending.createdAtMillis<23*60*60*1000){
     snapshot={manifest:{...pending,allChunks:pending.objects.flatMap(o=>o.chunks??[])},encryptedManifest:saved.bytes,newChunks:new Map()};
    }
    try{this.ports.report?.({event:'snapshot-created',writeV1:!!snapshot.manifest.features?.incompat?.includes(PRIVATE_OVERLAY_FEATURE),newChunks:snapshot.newChunks.size,reusedChunks:new Set(snapshot.manifest.allChunks.map(c=>c.ciphertextSha256)).size-snapshot.newChunks.size,uploadBytes:snapshot.encryptedManifest.length+[...snapshot.newChunks.values()].reduce((n,b)=>n+b.length,0),constructMillis:Math.max(0,(this.ports.now??Date.now)()-createStarted)});}catch{}
    for(const [hash,bytes] of snapshot.newChunks)await s.cache.storeChunk(s.userId,hash,bytes);
    await current();await s.assertUpload?.();attemptedId=snapshot.manifest.snapshotId;await s.cache.storePending(s.userId,attemptedId,snapshot.encryptedManifest);await current();await s.assertUpload?.();this.set('uploading','正在上传手表状态',member);
    const reservation=await s.client.reserveSnapshot(snapshot,30);if(reservation.snapshotId!==snapshot.manifest.snapshotId)throw Error('云预留 ID 不匹配');
    const allowed=new Map(snapshot.manifest.allChunks.map(c=>[c.ciphertextSha256,c.ciphertextBytes]));
    const manifestHash=await this.ports.hash(snapshot.encryptedManifest);
    for(const target of reservation.missingObjects){
     await current();if(target.kind==='manifest'?(target.sha256!==manifestHash||target.sizeBytes!==snapshot.encryptedManifest.length):(target.kind!=='chunk'||allowed.get(target.sha256)!==target.sizeBytes))throw Error('无效上传目标');
     const bytes=target.kind==='manifest'?snapshot.encryptedManifest:await s.cache.chunk(s.userId,target.sha256);if(!bytes)throw Error('待上传中继块缺失');await s.uploader.upload(target,bytes);
    }
    await current();await s.assertUpload?.();await s.client.completeSnapshot(snapshot.manifest.snapshotId,[...allowed.keys()]);publishedHead={id:snapshot.manifest.snapshotId,sourceDeviceId:s.deviceId,deviceSequence:snapshot.manifest.deviceSequence,keyVersion:version,manifestSha256:manifestHash,manifestSizeBytes:snapshot.encryptedManifest.length,parentHeads:snapshot.manifest.parentHeads,observedHeads:snapshot.manifest.observedHeads};completedPrivateArticleIds=payload.articleIds??[];completedBookIds=payload.bookIds??[];
    await current();await s.cache.storeManifest(s.userId,snapshot.manifest.snapshotId,snapshot.encryptedManifest,true);
    await s.cache.clearPending(s.userId,snapshot.manifest.snapshotId);
    await s.state.markApplied(s.deviceId,snapshot.manifest.deviceSequence,false);
    if(full){await s.state.markApplied(s.deviceId,snapshot.manifest.deviceSequence,true);await s.state.markUploaded(contentHash,true);}
   }catch(error){
    if(attemptedId&&!contentRecovery(error)&&/invalid_snapshot|invalid_device_sequence/.test(error instanceof Error?error.message:''))await s.cache.clearPending(s.userId,attemptedId);
    throw error;
   }finally{key.fill(0);}
  }
  if(records&&!recordFailure&&(completedPrivateArticleIds.length||completedBookIds.length))try{await recordStep('confirm',()=>records!.flush(completedPrivateArticleIds,completedBookIds));}catch(e){recordError(e);}
  const recordCompat=records?.compatibility??emptyCompatibilityStatus();compatibility.opaque+=recordCompat.opaque;compatibility.readOnly+=recordCompat.readOnly;compatibility.editPending+=recordCompat.editPending;if(formatBlocked&&!sameContent)compatibility.editPending++;if(s.client.requiredFeatures?.length)compatibility.requiredFeatures=s.client.requiredFeatures;compatibility.upgradeRequired=!!(compatibility.requiredFeatures?.length||compatibility.opaque||compatibility.readOnly||compatibility.editPending&&!writeBlockedByGate);
  this.value={...this.value,formatCompatibility:compatibility,...(compatibility.upgradeRequired?{retryable:false}:{}),...(compatibility.requiredFeatures?.length?{errorCode:'cloud_format_upgrade_required' as const}:{})};
  const deferred=!!(full&&!sameContent&&throttled);
  pendingItems+=(payload.pendingPrivateArticles??0)+(payload.pendingNotes??0);
  this.value={...this.value,pendingItems,abandonedItems,...(deferred?{retryAtMillis:previous!.createdAtMillis+10*60*1000}:{})};
  const abandonedMessage=abandonedItems?`已放弃 ${abandonedItems} 个结构不完整、无法恢复的私有条目`:'';
  const messages=[recordFailure,...(writeBlockedByGate&&compatibility.editPending?['新格式写入暂未开放，本机编辑已保留']:[]),...(compatibility.upgradeRequired?['部分云资料需升级后使用，未应用的原数据和本机编辑已保留']:[]),...(deferred?['稍后合并备份']:[]),...(pendingItems?[`部分私有条目缺少元数据或正文（${pendingItems}），等待重试`]:[])].filter(Boolean);
  if(recordFailure)idleHit(93);if(compatibility.upgradeRequired)idleHit(94);if(inventoryFailures)idleHit(95);if(pendingItems)idleHit(96);if(deferred)idleHit(97);if(abandonedItems)idleHit(98);
  if(messages.length){await restore.finish();this.set(recordFailure?'error':'idle',[...messages,...(abandonedMessage?[abandonedMessage]:[])].join('；'),member);return false;}
  await restore.finish();
  if(s.changes&&exportStamp&&checkedRecordsFormat!==undefined&&!inventoryFailures&&!abandonedItems&&records?.fullyAppliedRevision!==undefined)try{
   const finalHeads=publishedHead?[...heads.filter(h=>h.sourceDeviceId!==s.deviceId),publishedHead]:heads;
   const committed=await s.changes.commit(exportStamp,headsToken(finalHeads,checkedRecordsFormat),records.fullyAppliedRevision,Math.floor((this.ports.now??Date.now)()),remoteVerifiedAt);idleHit(committed?83:99);
  }catch{/* A missing optimization receipt never changes a committed sync result. */}
  this.set('complete',(inventoryFailures?'云状态已同步；部分公共 RSS 待重试':full?'云同步完成':'阅读状态已同步；正文等待Wi-Fi')+(abandonedMessage?'；'+abandonedMessage:''),member);return true;
  }catch(error){if(this.recordFailure?.code==='cloud_sync_deadline_exceeded')throw error;throw await restore.noProgress(error);}finally{this.durableProgress ||= restore.committed;s.library.trackProgress?.();restore.close();}
 }
}
