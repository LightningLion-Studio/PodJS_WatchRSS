import {isLibraryOwnerMismatch,LibraryOwnerMismatchError,LIBRARY_OWNER_MISMATCH} from '../account/store';
import {NOTE_PART_PHASES, NOTE_PARTS_FEATURE} from './note-parts';
import {bluetoothCapability} from '../sync-v3/bluetooth';
import {BOOK_STATE_ACTION} from './library-binary/book-state';
import type {SqlCancellationCheck} from '../core/types';
import {knownRecordValue} from '../cloud/compatibility';
import {normalizeSourceUrl} from './source-store';
import {bytesToBase64} from '@podjs/framework/bytes';
import {applyLegacyTransfer,type BoundLocalTransferIntake} from '../sync-v2/local-transfer-intake';
import {SYNC_V2_PRODUCT} from '../sync-v2/gate';
import {rejectionTitle} from '../debug/book-rejections';
import {iterateRequestItems,type SyncHistory,type SyncTrace} from '../debug/sync-diagnostics';
import {checkedStateRoots,checkedStateReceipts,checkedProjectionVersions,type AckedStateVector} from '@podjs/framework/acked-state-vector';
import {SYNC_DOMAINS,DOMAIN_FAST_PATH_PROFILE,type DomainVectorProvider} from './domain-fast-path';
import {LIBRARY_CHECKPOINT_FEATURE,libraryBatchAck,requireLibraryBatchAck,wantsLibraryCheckpoint} from './checkpoints.ts';
import type {FrameTiming} from '@podjs/framework/frame-stream';
import type {RequestFilter} from '@podjs/framework/request-policy';
import {SyncEventLog} from '../logs/sync-events.ts';
import {ACTION_SYNC_LIBRARY,PROTOCOL_VERSION,MIN_SUPPORTED_PHONE_PROTOCOL_VERSION,buildProbeResponse,type JsonObject,type ProbeCapabilities} from './protocol.ts';
import {ArticleBatchReceiver,wireFields,type ReceivedArticle,type RequestedArticleBody} from './article-batches.ts';
import {parseArticleManifest,selectArticleBodyRequests,type ArticleManifest} from './manifest.ts';
import {buildCursorResponse,buildManifestResponse,buildManifestFrames,buildChunkedResponseFrames,combineManifestFrames,manifestBatchCount,parseCursor,parseChangeSequence,parseResponseAck,parseSources,type SyncCursor,type ChangeSequence,type ResponseAck,type SyncedSource} from './library-wire.ts';
import type {PreparedArticle} from './article-export.ts';
import {LibrarySnapshotBusyError} from './manifest-contention';
import type {WatchLocalObjectSession} from '../sync-v2/local-session';
import type {BinarySessionPort} from './library-binary/host';
import type {SyncByteStream} from './stream';
import type {ResumeSessionPort} from './library-resume/host';
function withoutChunkData(frame:JsonObject):JsonObject {
 if(frame.data===undefined&&frame.dataBase64===undefined)return frame;
 const {data,dataBase64,...summary}=frame;
 return summary;
}
const {string,trim,bool,optLong}=wireFields;
/** Byte deltas, including the four-byte prefix; never article/resource counts. */
export interface TransferByteProgress {direction:'read'|'write';bytes:number}
export interface SyncFrameConnection {
 setFrameTiming?(listener:((sample:FrameTiming)=>void)|undefined):void;
 setTransferProgress?(listener:((progress:TransferByteProgress)=>void)|undefined):void;
 readFrame(timeoutMs:number):Promise<JsonObject>;
 writeFrame(frame:JsonObject):Promise<void>;
 detachStream?():SyncByteStream;
 close(reason?:'transfer'):Promise<void>;
}
export interface LibraryWindow extends ChangeSequence {projectionGeneration?:string;fullRssSources?:readonly SyncedSource[];articleManifest:readonly ArticleManifest[];fullArticleManifest:readonly ArticleManifest[];rssSources:readonly SyncedSource[];peerAckedSeq:number}
export interface PendingSyncSuccess {remoteDeviceId:string;localSeqToInclusive:number;remoteSeqToInclusive:number;remoteProtocolVersion:number;fullSnapshot:boolean;projectionGeneration?:string;receivedArticleManifest?:readonly ArticleManifest[];receivedSources?:readonly SyncedSource[]}
/** All mutation methods must resolve only after durable application. Applied
 * counts are native state-operation counts, not the number of article rows. */
export interface LibrarySessionRepository {
 deviceId():Promise<string>;
 cursor(peer:string,check?:()=>void):Promise<SyncCursor>;
 /** R47.1 peers always exchange manifest windows; this cursor reads published journal state only. */
 exchangeCursor?(peer:string):Promise<SyncCursor>;
 mergeSources(sources:readonly SyncedSource[],remote:string,authoritative:boolean,check?:SqlCancellationCheck):Promise<number>;
 prepareWindow(peer:string,peerAppliedLocalSeq:number,check?:()=>void):Promise<LibraryWindow>;
 exportSources(peer?:string,check?:()=>void):Promise<readonly SyncedSource[]>;
 receiveArticle(article:ReceivedArticle,remote:string,authoritative:boolean,check?:SqlCancellationCheck):Promise<number>;
 configurePeer?(peer:string,capabilities:ProbeCapabilities):void;
 exportRequested(requests:readonly RequestedArticleBody[],peer?:string):Promise<readonly PreparedArticle[]>;
 finalizeSnapshot(articleIds:readonly string[],sourceUrls:readonly string[],peer?:string,check?:SqlCancellationCheck):Promise<void>;
 resetPeerState(check?:SqlCancellationCheck):Promise<void>;
 markSuccess(pending:PendingSyncSuccess,check?:SqlCancellationCheck):Promise<void>;
}
export interface SyncSessionStatus {phase:'request'|'cursor'|'manifest'|'receiving'|'sending'|'ack'|'handoff'|'complete'|'error';applied?:boolean;message?:string;receivedArticles?:number;sentArticles?:number;totalArticles?:number}
export interface SessionTransferEvent {operationId?:string;sessionId:number;action:string;phase:string;bytes:number;items:number;terminal?:boolean;receiptId?:string}
let nextTransferSession=0;
export interface SessionActionResult {sessionId?:number;persistent?:boolean;request:JsonObject;response:JsonObject;ack:ResponseAck|null;libraryApplied:boolean}
/** Opaque connection identity generated locally; never taken from wire fields. */
export interface SyncActionContext {readonly session:object;legacyChunkResume?:()=>boolean;operationId?:()=>string|undefined; checkCancelled?:()=>void; onCancel?:(cancel:()=>void)=>()=>void; progress?:(phase:string,bytes:number,items:number,receiptId?:string)=>void; afterAppliedAck?:(commit:()=>Promise<void>)=>void}
export interface WatchBleFeatures {
 noteParts:boolean;
 chunkResume:boolean;
 syncOperation:boolean;
}
export interface LibrarySessionOptions {
 history?:SyncHistory;
 diagnosticBookTitle?:(id:string)=>Promise<unknown>;
 diagnosticChannel?:'RFCOMM'|'IP';
 diagnosticReconnects?:number;
 binary?:BinarySessionPort;
 resume?:ResumeSessionPort;
 localObjects?:WatchLocalObjectSession;
 wrb3?: ()=>Promise<((stream:SyncByteStream,progress?:(bytes:number,items:number)=>void,strictControl?:boolean)=>Promise<void>)|undefined>;
 actionSession?:object;
 acquireSession?:()=>()=>void;
 filterRequest?:RequestFilter<JsonObject,JsonObject>;
 diagnosticLog?:SyncEventLog;
 now?:()=>number;
 monotonic?:()=>number;
 onTransferProgress?:(progress:TransferByteProgress)=>void;
 onStatus?:(status:SyncSessionStatus)=>void;
 onTransferEvent?:(event:SessionTransferEvent)=>void;
 onActionCompleted?:(result:SessionActionResult)=>void;
 onSessionClosed?:(results:readonly SessionActionResult[])=>void;
 readBleFeatures?:()=>WatchBleFeatures;
 capabilities?:ProbeCapabilities;
 watchCapabilities?:JsonObject;
 handleAction?:((request:JsonObject,diagnostic?:SyncEventLog,context?:SyncActionContext)=>Promise<JsonObject>) & {checkTransferOwner?:(expectedUserId?:string)=>Promise<string>;capabilities?:ProbeCapabilities;accountBinding?:(noteContext?:SyncActionContext)=>Promise<JsonObject>;confirmNoteAccount?:(context:SyncActionContext)=>Promise<unknown>;domainVectors?:DomainVectorProvider;legacyIntake?:BoundLocalTransferIntake;closeSession?:(session:object)=>Promise<void>|undefined};
 offerIpEndpoint?:(descriptor:JsonObject,operationId?:string)=>Promise<boolean>;
 initialOperationId?:string;
 initialRequestTimeoutMs?:number;
 responseAckTimeoutMs?:number;
}
const persistentFields={supportsPersistentSession:true,persistentSessionAccepted:true};
/** Watch-side phase coordinator shared by Bluetooth and IP byte transports.
 * One instance owns and closes one connection. There are no automatic retries. */
export class LibrarySyncSession {
 private readonly transferSession=++nextTransferSession;
 private operationId?:string;private businessAck=false;
 private transferAction='';private transferPhase='';private transferBytes=0;private transferItems=0;
 private transfer(phase:string,bytes=0,items=0,terminal=false,receiptId?:string){
  this.transferPhase=phase;this.transferBytes+=bytes;this.transferItems+=items;
  if(this.operationId&&this.transferAction)this.options.onTransferEvent?.({operationId:this.operationId,sessionId:this.transferSession,action:this.transferAction,phase,bytes:this.transferBytes,items:this.transferItems,terminal,receiptId});
 }
 private diagnosticStartedAt=0;private diagnosticTick=0;
 private trace?:SyncTrace;private diagnosticBytes=0;private diagnosticTitles=new Map<string,string>();private diagnosticFailed=false;private diagnosticRequest:JsonObject={};
 private readonly actionContext:SyncActionContext;
 private readonly cancelObservers=new Set<()=>void>();
 private appliedAckJobs:(()=>Promise<void>)[]=[];
 private readonly log:SyncEventLog;
 private peerCapabilities:ProbeCapabilities={};
 private bleFeatures?:WatchBleFeatures;
 private domainVector?:AckedStateVector;
 private domainPeer?:string;
 private accountCompletedInSession=false;
 private extensionCapabilities(){const all={...this.options.handleAction?.capabilities,...this.options.capabilities};if(this.options.readBleFeatures){
  if(!this.bleFeatures?.noteParts)delete all.supportsNotePartsV1;
  if(!this.bleFeatures?.chunkResume)delete all.supportsLegacyChunkResumeV1;
 }return Object.fromEntries(["supportsDomainFastPathV2","supportsBookSyncV1","supportsBookReadingDeltaV1","supportsNoteManifestV2","supportsNotePartsV1","supportsLegacyChunkResumeV1","supportsNoteAssetInventory","supportsRssCanonicalIds","supportsFullMetadataOnlyArticles","supportsTokenUsageCursor"].filter(k=>all[k as keyof ProbeCapabilities]!==undefined&&(!['supportsNotePartsV1','supportsLegacyChunkResumeV1'].includes(k)||this.peerCapabilities[k as keyof ProbeCapabilities]===true)).map(k=>[k,all[k as keyof ProbeCapabilities]===true]));}
 private capabilities(request:JsonObject,probe=false){if(request.supportsDomainFastPathV2!==undefined){if(request.supportsDomainFastPathV2===true){const id=trim(string(request.deviceId));if(!id||id.length>512)throw Error('invalid_domain_peer');if(this.domainPeer&&this.domainPeer!==id)throw Error('domain_peer_changed');this.domainPeer=id;}else{this.domainVector?.abort();this.domainVector=undefined;this.domainPeer=undefined;}}for(const key of ["supportsDomainFastPathV2","supportsBookSyncV1","supportsBookReadingDeltaV1","supportsRssCanonicalIds","supportsFullMetadataOnlyArticles","supportsNotePartsV1","supportsLegacyChunkResumeV1"] as const)if(request[key]!==undefined&&(probe||key!==NOTE_PARTS_FEATURE&&key!=='supportsLegacyChunkResumeV1'))this.peerCapabilities[key]=request[key]===true;this.repository.configurePeer?.(trim(string(request.deviceId))||"phone",this.peerCapabilities);}
 private async domainAction(request:JsonObject,persistent:boolean,localId:string):Promise<JsonObject>{
  const local=this.extensionCapabilities();
  if(!persistent||!this.options.handleAction?.domainVectors||!this.domainPeer||request.deviceId!==this.domainPeer||['supportsDomainFastPathV2','supportsBookSyncV1','supportsBookReadingDeltaV1','supportsRssCanonicalIds'].some(k=>local[k]!==true||this.peerCapabilities[k as keyof ProbeCapabilities]!==true))throw Error('domain_fast_path_not_negotiated');
  if(request.version!==2)throw Error('invalid_domain_version');
  const roots=checkedStateRoots(request.roots,SYNC_DOMAINS),projectionVersions=checkedProjectionVersions(request.projectionVersions,SYNC_DOMAINS,roots),base={success:true,action:'syncDomains',version:2,phase:request.phase,deviceId:localId};
  if(request.phase==='summary'){
   if(request.profile!==DOMAIN_FAST_PATH_PROFILE||request.forceFull===true||request.libraryMode!==undefined&&request.libraryMode!=='merge')throw Error('invalid_domain_profile');
   const known=checkedStateReceipts(request.known??{},SYNC_DOMAINS);
   // The phone reads the watch's account root before granting credentials on the B2 connection.
   if(Object.keys(roots).length||Object.keys(known).length)this.options.binary?.business?.(this.actionContext);
   this.domainVector?.abort();this.domainVector=await this.options.handleAction.domainVectors.open(this.domainPeer,DOMAIN_FAST_PATH_PROFILE);
   const result=await this.timed('domains.summary.prepared',()=>this.domainVector!.summary(roots,known,projectionVersions));
   if(this.accountCompletedInSession)this.domainVector.completed('account');
   this.log.event('domains.summary.complete',{rootCount:Object.keys(result.roots).length,skipCount:result.skipDomains.length});return {...base,...result};
  }
  if(request.phase!=='commit'||!this.domainVector||typeof request.windowId!=='string'||!Array.isArray(request.completedDomains)||request.completedDomains.some(d=>typeof d!=='string'))throw Error('invalid_domain_window');
  this.options.binary?.business?.(this.actionContext);
  const result=await this.timed('domains.commit.prepared',()=>this.domainVector!.stage(request.windowId as string,roots,request.completedDomains as string[],projectionVersions));
  this.log.event('domains.commit.complete',{committedCount:result.committedDomains.length,retryCount:result.retryDomains.length});return {...base,...result};
 }
 private domainCompleted(request:JsonObject,response:JsonObject,libraryApplied:boolean){
  if(request.action==='syncAccount')this.accountCompletedInSession=true;
  if(!this.domainVector)return;
  if(libraryApplied&&request.action==='syncLibrary'&&(!request.libraryMode||request.libraryMode==='merge'))this.domainVector.completed('library');
  if(request.action==='syncBooks'&&request.phase==='manifest'&&Array.isArray(response.missingBookIds)&&response.missingBookIds.length===0)this.domainVector.completed('books');
  if(request.action==='syncBooks'&&request.phase==='readingCommit'&&response.committed===true)this.domainVector.completed('bookReading');
  if(request.action==='syncReader'&&request.phase==='manifest'&&Array.isArray(response.missingResources)&&response.missingResources.length===0)this.domainVector.completed('reader');
  if(request.action==='syncNotes'&&(request.phase==='delta'||request.phase==='notesComplete'))this.domainVector.completed('notes');
  if(request.action==='syncAccount')this.domainVector.completed('account');
  if(request.action==='syncLlmTokenUsage')this.domainVector.completed('usage');
 }
 private persistentSession=false;
 private checkpointRequested=false;private checkpointed=false;
 private used=false;
 private cancelled:Error|null=null;
 private closed=false;private closeJob:Promise<void>|undefined;
 private aborting=false;
 private readonly now:()=>number;
 private readonly monotonic:()=>number;
 constructor(private readonly connection:SyncFrameConnection,private readonly repository:LibrarySessionRepository,private readonly options:LibrarySessionOptions={}){this.operationId=options.initialOperationId;this.actionContext={session:options.actionSession??{},legacyChunkResume:()=>this.extensionCapabilities().supportsLegacyChunkResumeV1===true,operationId:()=>this.operationId,checkCancelled:()=>this.check(),onCancel:cancel=>{if(this.cancelled)cancel();else this.cancelObservers.add(cancel);return()=>{this.cancelObservers.delete(cancel);};},progress:(phase,bytes,items,receiptId)=>this.transfer(phase,bytes,items,phase==='routeReceived',receiptId),afterAppliedAck:commit=>this.appliedAckJobs.push(commit)};this.log=options.diagnosticLog??new SyncEventLog();this.now=options.now??Date.now;this.monotonic=options.monotonic??(()=>globalThis.performance?.now?.()??Date.now());if(options.history){this.diagnosticStartedAt=this.now();this.diagnosticTick=this.monotonic();}this.connection.setTransferProgress?.(progress=>{this.diagnosticBytes+=progress.bytes;this.trace?.bytes(progress.bytes);if(!this.operationId)options.onTransferProgress?.(progress);if(this.transferAction)this.transfer(this.transferPhase,progress.bytes);});this.connection.setFrameTiming?.(sample=>{this.log.event(sample.direction==='read'?'frame.read.complete':'frame.write.complete',{frameBytes:sample.bytes,readMs:sample.readMs,decodeMs:sample.decodeMs,encodeMs:sample.encodeMs,writeMs:sample.writeMs});});}
 cancel():void {this.cancelled??=new Error('Sync session cancelled');for(const cancel of this.cancelObservers)cancel();this.cancelObservers.clear();void this.close().catch(()=>{});}
 private async timed<T>(event:string,action:()=>Promise<T>):Promise<T>{const start=this.monotonic();try{return await action();}finally{this.log.event(event,{elapsedMs:Math.max(0,Math.round(this.monotonic()-start))});}}
 get currentOperationId(){return this.operationId;}
 private check():void {if(this.cancelled)throw this.cancelled;}
 private status(status:SyncSessionStatus):void {if(this.operationId){if(this.transferAction==='syncLibrary'&&status.phase!=='error'&&status.phase!=='request')this.transfer(status.phase,0,Math.max(0,(status.receivedArticles??0)+(status.sentArticles??0)-this.transferItems));}else this.options.onStatus?.(status);}
 private close(transfer=false):Promise<void>{if(this.closeJob)return this.closeJob;this.closed=true;return this.closeJob=(async()=>{try{await this.options.localObjects?.close();await this.connection.close(transfer?'transfer':undefined);}catch(error){if(this.aborting)this.log.event("server.exchange.abort.close.failed",{},"W");throw error;}finally{await this.options.handleAction?.closeSession?.(this.actionContext.session);}})();}
 private async read(timeout:number):Promise<JsonObject>{this.check();try{const f=await this.connection.readFrame(timeout);this.check();if(this.options.history){this.diagnosticRequest=withoutChunkData(f);if(f.action==='syncBooks'&&Array.isArray(f.books))for(const raw of f.books.slice(0,257)){if(raw&&typeof raw==='object'){const row=raw as JsonObject,title=rejectionTitle(row.title);if(title&&typeof row.bookId==='string'&&(this.diagnosticTitles.has(row.bookId)||this.diagnosticTitles.size<256))this.diagnosticTitles.set(row.bookId,title);}}}if(this.options.history&&!this.trace&&['syncDomains','syncLibrary','syncBooks','syncNotes','syncNoteAsset','syncLibraryResume'].includes(String(f.action))&&f.phase!=='probe'){this.trace=this.options.history?.begin(this.options.diagnosticChannel??'RFCOMM',this.now,this.monotonic,{at:this.diagnosticStartedAt,tick:this.diagnosticTick,reconnects:this.options.diagnosticReconnects??0});this.trace?.bytes(this.diagnosticBytes);}return f;}catch(error){this.log.event("frame.read.failed",{message:"<redacted>"},"E");throw error;}}
 private async write(frame:JsonObject):Promise<void>{
  this.check();
  if(this.ownerRequest&&frame.success!==false&&this.options.handleAction?.checkTransferOwner)await this.verifyTransferOwner();
  try{await this.connection.writeFrame(frame);this.check();await this.diagnosticResponse(frame);}catch(error){this.log.event("frame.write.failed",{message:"<redacted>"},"E");throw error;}}
 private async diagnosticResponse(frame:JsonObject){
  if(frame.success===false){this.diagnosticFailed=true;for(const item of iterateRequestItems(this.diagnosticRequest)){let title:unknown=item.title??(item.id?this.diagnosticTitles.get(item.id):null);if(item.kind==='book'&&item.id&&this.options.diagnosticBookTitle){try{title=rejectionTitle(await this.options.diagnosticBookTitle(item.id))??title;}catch{/* Diagnostic reads never change the outcome. */}}this.trace?.item({...item,title,reason:frame.reason,reasonCode:this.diagnosticRequest.phase==='manifest'&&this.diagnosticRequest.action==='syncBooks'?'book_batch_rejected':frame.errorCode??(this.diagnosticRequest.action==='syncBooks'?'book_request_invalid':'peer_rejected'),result:'rejected'});}}
 }
 private async ack(minimumWaitMs=0):Promise<ResponseAck|null>{
  const initialWait=Math.max(this.options.responseAckTimeoutMs??10000,minimumWaitMs);
  this.status({phase:'ack'});this.log.event('ack.read.start',{timeoutMs:initialWait});
  const readAck=async(timeout:number)=>{try{return parseResponseAck(await this.read(timeout));}catch(error){this.check();this.log.event("ack.read.failed",{message:"<redacted>"},"W");return null;}};
  let ack=await readAck(initialWait);
  if(ack?.success&&!ack.applied&&ack.phase==='received'){this.log.event('ack.received.waitApplied',{timeoutMs:120000});ack=(await readAck(120000))??ack;}
  this.log.event(ack?'ack.read.success':'ack.read.missing',ack?{ackApplicationSucceeded:ack.success&&ack.applied}:{},ack?'I':'W');
  return ack;
 }
 private requiresAccountSync=false;
 private transferOwner?:string;
 private ownerRequest?:JsonObject;
 private async confirmTransferOwner(userId:string){
  try{
   this.transferOwner=await this.options.handleAction?.checkTransferOwner?.(userId);
   this.requiresAccountSync=false;
  }catch(error){
   if(!isLibraryOwnerMismatch(error))throw error;
   this.requiresAccountSync=true;
  }
 }
 private ownerFailure(action:unknown){return {success:false,action,errorCode:LIBRARY_OWNER_MISMATCH,message:'本机资料属于其他账号',fatalSession:true};}
 private async verifyTransferOwner(){
  const owner=await this.options.handleAction?.checkTransferOwner?.();
  if(this.requiresAccountSync||this.transferOwner!==undefined&&owner!==this.transferOwner)throw new LibraryOwnerMismatchError();
  this.transferOwner=owner;
 }
 private async ownerRejection(request:JsonObject):Promise<JsonObject|undefined>{
  this.ownerRequest=undefined;
  const action=String(request.action);
  if(!['syncLibrary','syncLibraryBinary','syncLibraryResume','syncDomains',BOOK_STATE_ACTION,'syncNotes',
       'syncNoteAsset','syncBooks','clearLibrary','pullSavedItems','syncReader','syncLlmTokenUsage'].includes(action)
     &&!action.startsWith('syncObjectsV2.'))return;
  if(!(action==='syncLibrary'&&request.phase==='probe'))this.ownerRequest=request;
  try{
   await this.verifyTransferOwner();
   return;
  }catch(error){
   if(!isLibraryOwnerMismatch(error))throw error;
   this.requiresAccountSync=true;
  }
  return this.ownerFailure(action);
 }
 async run():Promise<SessionActionResult[]> {
  if(this.used)throw new Error('Sync session already started');this.used=true;
  const results:SessionActionResult[]=[];let releaseSession:(()=>void)|undefined,persistent=false,timeout=this.options.initialRequestTimeoutMs??120000;
  try{
   const localId=await this.repository.deviceId();this.check();
   while(true){
    this.status({phase:'request'});let request=await this.read(timeout);releaseSession??=this.options.acquireSession?.();
    const blocked=this.options.handleAction?.checkTransferOwner&&await this.ownerRejection(request);
    const probe=request.action===ACTION_SYNC_LIBRARY&&request.phase==='probe';
    if(blocked&&!probe){
     await this.write(blocked);
     results.push({request,response:blocked,ack:null,libraryApplied:false});
     return results;
    }
    if(['syncLibraryBinary','syncLibraryResume','syncLibrary','syncBooks','syncNotes','syncReader','syncNoteAsset'].includes(String(request.action))&&request.phase!=='probe'){
     this.transferAction=String(request.action);this.transfer(String(request.phase??'receiving'));
    }
    if(request.action==='syncLibraryBinary'){
     if(!this.options.binary||this.options.filterRequest?.(request))throw Error('CAPABILITY_MISMATCH');
     try{await this.options.binary.run(request,this.connection,this.actionContext);}
     catch(error){
      if(this.operationId&&error&&typeof error==='object'&&'code' in error&&error.code==='USER_CANCELLED'){
       this.transfer('cancelled',0,0,true);return results;
      }
      throw error;
     }
     return results;
    }
    if(!['syncLibrary','syncAccount','syncDomains','ack','syncSession',BOOK_STATE_ACTION].includes(String(request.action))||request.action==='syncLibrary'&&request.phase!=='probe')this.options.binary?.business?.(this.actionContext);
    if(request.action==='syncLibraryResume'){
     if(!this.options.resume||this.options.filterRequest?.(request))throw Error('CAPABILITY_MISMATCH');
     await this.options.resume.run(request,{readFrame:timeout=>this.read(timeout),writeFrame:frame=>this.write(frame),close:()=>this.close(!!this.operationId)},this.actionContext);
     if(this.transferPhase==='durableComplete')this.transfer('complete',0,0,true);return results;
    }
    if(typeof request.action==='string'&&request.action.startsWith('syncObjectsV2.')&&this.options.localObjects){if(await this.options.localObjects.handle(request,this.connection))return results;continue;}
    const accepted=!persistent&&bool(request.requestPersistentSession)&&bool(request.supportsPersistentSession);
    if(accepted){persistent=true;this.persistentSession=true;timeout=15*60*1000;this.log.event("server.session.accepted");}
    if(string(request.action)==='syncSession'){
     const phase=string(request.phase);if(phase==='abort')this.diagnosticFailed=true;if(!persistent||!['complete','abort'].includes(phase))throw new Error('Invalid persistent session control');
     if(this.operationId&&phase==='abort'){
      this.transferAction||='syncLibrary';
      this.transfer(request.operationResult==='failed'?'failed':'cancelled',0,0,true);
     }
     const plannedRoutes=this.operationId&&phase==='complete'&&request.operationResult==='applied'
      ?Math.min(8,Math.max(0,Math.trunc(Number(request.pendingBinaryRoutes)||0))):0;
     if(plannedRoutes)this.transfer('handoff:'+plannedRoutes);
     else if(this.operationId&&phase==='complete'&&request.operationResult==='handoff')this.transfer('handoff');
     const response={version:PROTOCOL_VERSION,action:'syncSession',phase,success:true,...persistentFields};await this.write(response);const ack=await this.ack();if(!ack?.success||!ack.applied)this.diagnosticFailed=true;
     if(phase==='complete'&&ack?.success&&ack.applied){try{const published=await this.domainVector?.applied();this.log.event('domains.receipts.published',{publishedCount:published??0});}catch{this.log.event('domains.receipts.publish.failed',{},'W');}}else this.domainVector?.abort();
     if(this.operationId&&phase==='complete'){
      if(plannedRoutes)this.transfer('handoff:'+plannedRoutes);
      else if(ack?.success&&ack.applied&&request.operationResult==='applied'&&this.businessAck)this.transfer('complete',0,0,true);
      else this.transfer('handoff');
     }
     const result={request,response,ack,libraryApplied:false,sessionId:this.operationId?this.transferSession:undefined,persistent};results.push(result);this.log.event("server.session.complete",{phase,completedActions:results.length,elapsedMs:this.log.elapsed()});return results;
    }
    let rejection=this.options.filterRequest?.(request);
    if(!rejection&&request.action==='syncBooks'&&(!this.peerCapabilities.supportsBookSyncV1||this.extensionCapabilities().supportsBookSyncV1!==true))rejection={success:false,action:'syncBooks',version:1,message:'书籍能力未在本连接协商',errorCode:'book_sync_not_negotiated'};
    if(!rejection&&request.action==='syncNotes'&&NOTE_PART_PHASES.includes(String(request.phase))&&
       (request[NOTE_PARTS_FEATURE]!==true||this.peerCapabilities[NOTE_PARTS_FEATURE]!==true||this.extensionCapabilities()[NOTE_PARTS_FEATURE]!==true))rejection={success:false,action:'syncNotes',errorCode:'note_parts_not_negotiated'};
    if(!rejection&&(request.action==='syncBooks'&&['missingChunks','packageInfo'].includes(String(request.phase))||
       request.action==='syncReader'&&(request.phase==='missingResourceChunks'||
        request.phase==='pushResource'&&request.supportsLegacyChunkResumeV1===true))&&
       (!this.peerCapabilities.supportsLegacyChunkResumeV1||this.extensionCapabilities().supportsLegacyChunkResumeV1!==true))rejection={success:false,action:request.action,errorCode:'legacy_chunk_resume_not_negotiated'};
    this.appliedAckJobs=[];
    if(!rejection&&request.action==='syncBooks'&&['readingSummary','readingDelta','readingCommit'].includes(String(request.phase))&&(!this.peerCapabilities.supportsBookReadingDeltaV1||this.extensionCapabilities().supportsBookReadingDeltaV1!==true))rejection={success:false,action:'syncBooks',version:1,errorCode:'book_reading_delta_not_negotiated'};
    if(!rejection&&string(request.action)==='previewReader'&&bool(request.stream)){
     const result=await this.previewStream(request);results.push(result);this.options.onActionCompleted?.(result);this.status({phase:'complete',applied:false});return results;
    }
    const unsupported=()=>string(request.action)===ACTION_SYNC_LIBRARY&&optLong(request.version)<MIN_SUPPORTED_PHONE_PROTOCOL_VERSION;
    if(!rejection&&!unsupported()&&string(request.action)===ACTION_SYNC_LIBRARY&&string(request.phase)==='cursor'){
     this.capabilities(request);this.checkpointRequested=request[LIBRARY_CHECKPOINT_FEATURE]===true;this.status({phase:'cursor'});const peer=trim(string(request.deviceId))||'phone';const response={...this.extensionCapabilities(),...buildCursorResponse(localId,await this.timed('library.cursor.prepared',()=>persistent&&this.peerCapabilities.supportsDomainFastPathV2===true&&this.extensionCapabilities().supportsDomainFastPathV2===true&&this.repository.exchangeCursor?this.repository.exchangeCursor(peer):this.repository.cursor(peer,()=>this.check())),this.now)};
     this.log.event("library.cursor.exchanged",{remoteDeviceId:peer});await this.write({...response,...(this.checkpointRequested?{[LIBRARY_CHECKPOINT_FEATURE]:true}:{}),...(accepted?persistentFields:{})});request=await this.read(timeout);rejection=this.options.filterRequest?.(request)??await this.ownerRejection(request);
     if(!rejection&&request.action==='syncBooks'&&(!this.peerCapabilities.supportsBookSyncV1||this.extensionCapabilities().supportsBookSyncV1!==true))rejection={success:false,action:'syncBooks',version:1,errorCode:'book_sync_not_negotiated'};
     if(!rejection&&request.action==='syncBooks'&&['readingSummary','readingDelta','readingCommit'].includes(String(request.phase))&&(!this.peerCapabilities.supportsBookReadingDeltaV1||this.extensionCapabilities().supportsBookReadingDeltaV1!==true))rejection={success:false,action:'syncBooks',version:1,errorCode:'book_reading_delta_not_negotiated'};
    }
    let strictWrb3=false;
    let wrb3: ((stream:SyncByteStream,progress?:(bytes:number,items:number)=>void,strictControl?:boolean)=>Promise<void>)|undefined;
    let response:JsonObject,pending:PendingSyncSuccess|null=null,ackIntake:BoundLocalTransferIntake|undefined,legacySubset=false;
    if(rejection){response=accepted?{...rejection,...persistentFields}:rejection;await this.write(response);}
    else if(!unsupported()&&string(request.action)===ACTION_SYNC_LIBRARY&&string(request.phase)==='manifest'){
     try{
      const capture=await this.options.handleAction?.legacyIntake?.capture?.();this.check();
      this.log.event('library.manifest.handle.start');this.status({phase:'manifest'});const count=manifestBatchCount(request);if(count>512)throw new Error('Manifest batch limit exceeded');const frames=[request];for(let i=1;i<count;i++)frames.push(await this.read(180000));request=combineManifestFrames(frames);
      const exchange=await this.exchange(request,localId,accepted,capture);response=exchange.response;pending=exchange.pending;ackIntake=exchange.ackIntake;legacySubset=exchange.legacySubset;
     }catch(error){
      this.check();const busy=error instanceof LibrarySnapshotBusyError;this.log.event('library.manifest.handle.failed',{message:'<redacted>',retryable:busy},busy?'W':'E');response={success:false,action:ACTION_SYNC_LIBRARY,version:PROTOCOL_VERSION,message:error instanceof Error?error.message:String(error),errorCode:isLibraryOwnerMismatch(error)?LIBRARY_OWNER_MISMATCH:(error as Error).message==='BUSINESS_REJECTED'?'BUSINESS_REJECTED':busy?'library_busy':'library_exchange_failed',fatalSession:!busy,...(busy?{retryable:true,retryAfterMillis:error.retryAfterMillis}:{})};
      if(this.operationId)this.transfer(busy?'handoff':'failed',0,0,!busy);
      try{await this.write(response);}catch{this.log.event('library.errorResponse.write.failed',{},'W');}this.aborting=true;this.log.event("server.exchange.aborted",{persistentSession:persistent,completedActions:results.length,elapsedMs:this.log.elapsed()});this.status({phase:'error',message:String(response.message)});
      results.push({request,response,ack:null,libraryApplied:false,...(this.operationId?{sessionId:this.transferSession,persistent}:{})});return results;
     }
    }else{
     this.log.event("request.handle.start");
     if(unsupported())response={success:false,version:PROTOCOL_VERSION,minimumPhoneProtocolVersion:MIN_SUPPORTED_PHONE_PROTOCOL_VERSION,action:ACTION_SYNC_LIBRARY,message:`手机版版本过低，请升级到最新版后再同步（最低蓝牙协议 v${MIN_SUPPORTED_PHONE_PROTOCOL_VERSION}，当前 v${optLong(request.version)}）`};
     else if(string(request.action)===ACTION_SYNC_LIBRARY&&string(request.phase)==='probe'){
      const operation=typeof request.syncOperationId==='string'&&/^[a-f0-9-]{36}$/.test(request.syncOperationId)?request.syncOperationId:undefined;
      if(this.options.readBleFeatures){
       const offersOptional=operation||request[NOTE_PARTS_FEATURE]===true||request.supportsLegacyChunkResumeV1===true;
       const snapshot=offersOptional?this.options.readBleFeatures():undefined;
       this.bleFeatures??=snapshot??{noteParts:false,chunkResume:false,syncOperation:false};
      }
      this.capabilities(request,true);let ipUpgradeAccepted=false;
      if(operation&&this.bleFeatures?.syncOperation!==false&&(!this.operationId||operation===this.operationId)){this.operationId=operation;this.transferAction='syncLibrary';this.transfer('probe');}const descriptor=wireFields.object(request.ipEndpointDescriptor);
      const offered=wireFields.object(request.syncV3);
      if(!blocked&&offered?.version===3&&offered.framing==='WRB3'&&offered.maxChunkWireBytes===bluetoothCapability.maxChunkWireBytes&&this.connection.detachStream)
       wrb3=await this.options.wrb3?.();
      strictWrb3=!!this.operationId&&wireFields.object(request.syncV3)?.maxControlBytes===4096;
      if(!blocked&&!wrb3&&descriptor&&this.options.offerIpEndpoint)try{ipUpgradeAccepted=await this.options.offerIpEndpoint(descriptor,this.operationId);}catch{}
      this.log.event("request.syncLibrary.probe",{remoteDeviceId:request.deviceId,ipUpgradeAccepted});
      const noteContext=!blocked&&this.extensionCapabilities()[NOTE_PARTS_FEATURE]===true?this.actionContext:undefined;
      const account=await this.options.handleAction?.accountBinding?.(noteContext);this.check();
      const extensions=blocked?{}:{
       ...await this.options.localObjects?.probe(request),
       ...await this.options.resume?.probe(request,this.actionContext),
       ...await this.options.binary?.probe(request,this.actionContext),
      };
      const advertised={...this.options.handleAction?.capabilities,...this.options.capabilities,
       supportsNotePartsV1:!blocked&&this.extensionCapabilities().supportsNotePartsV1,
       supportsLegacyChunkResumeV1:this.extensionCapabilities().supportsLegacyChunkResumeV1,
       supportsManifestBatches:true,supportsPersistentSession:true,supportsTransferByteProgress:true,
       ...(blocked?{supportsDomainFastPathV2:false}:{}),
      };
      response={...buildProbeResponse(localId,advertised,this.options.watchCapabilities),...extensions,...(account?{account}:{}),sentAt:this.now(),ipUpgradeAccepted,...(this.operationId?{supportsSyncOperationV1:true}:{}),...(wrb3?{syncV3:strictWrb3?{...bluetoothCapability,maxControlBytes:4096}:bluetoothCapability}:{})};
     }
     else if(request.action===BOOK_STATE_ACTION&&persistent&&this.options.binary?.bookState)response=await this.options.binary.bookState(request,this.actionContext);
     else if(request.action==='syncDomains')response=await this.domainAction(request,persistent,localId);
     else if(this.options.handleAction){
      try{response=await this.options.handleAction(request,this.log,this.actionContext);}catch(error){this.log.event("request.handle.failed",{message:"<redacted>"},"E");throw error;}
      if(response.success===true){
       if(request.action==="pullSavedItems")this.log.event("request.pullSavedItems.built",{items:Array.isArray(response.items)?response.items.length:0});
       else if(request.action==="syncAccount")this.log.event("request.syncAccount.saved",{userId:"<redacted>",plan:"<redacted>"});
       else if(request.action==="syncLlmTokenUsage")this.log.event("request.syncLlmTokenUsage.built",{records:Array.isArray(response.records)?response.records.length:0});
      }
     }
     else response={success:false,version:PROTOCOL_VERSION,action:string(request.action),message:'当前同步操作尚未接入',errorCode:'unsupported_action'};
     if(request.action==='syncBooks')this.log.event('books.phase.complete',{incomingBooks:Array.isArray(request.books)?request.books.length:0,outgoingBooks:Array.isArray(response.books)?response.books.length:0,missingBooks:Array.isArray(response.missingBookIds)?response.missingBookIds.length:0,incomingStates:Array.isArray(request.states)?request.states.length:0,outgoingStates:Array.isArray(response.states)?response.states.length:0,booksApplied:Number(response.applied)||0,bookManifest:request.phase==='manifest',bookBody:request.phase==='body',bookPull:request.phase==='pull',bookReading:request.phase==='reading',bookReadingSummary:request.phase==='readingSummary',bookReadingDelta:request.phase==='readingDelta',bookReadingCommit:request.phase==='readingCommit',readingEntriesIn:Array.isArray(request.entries)?request.entries.length:0,readingEntriesOut:Array.isArray(response.entries)?response.entries.length:0,readingRootEqual:response.equal===true,readingCommitted:response.committed===true,readingRetry:response.retry===true});
     this.log.event("request.handle.complete",{responseSuccess:response.success===true});if(accepted)response={...response,...persistentFields};await this.write(response);
    }
    // A legacy batch peer may durably merge the last buffered frames before
    // its first/direct applied ACK. Use the existing applied-stage budget for
    // multi-frame replies; small actions retain the ordinary response deadline.
    const ack=await this.ack((pending||legacySubset)&&!this.checkpointed&&Number(response.batchCount)>1?120000:0);let libraryApplied=false;
    if(pending&&ack?.success&&ack.applied){
     const exchange=pending,check=Object.assign(()=>this.check(),{onCancel:this.actionContext.onCancel});
     const mark=()=>{check();return this.repository.markSuccess(exchange,check);};
     try{
      await (ackIntake?ackIntake(mark):mark());this.check();libraryApplied=true;
      this.log.event('library.peerState.mark.success',{remoteDeviceId:pending.remoteDeviceId,localSeqMax:pending.localSeqToInclusive,remoteSeqApplied:pending.remoteSeqToInclusive,remoteProtocolVersion:pending.remoteProtocolVersion,fullSnapshot:pending.fullSnapshot});
     }catch(error){
      this.log.event('library.peerState.mark.failed',{message:'<redacted>'},'E');
      if(!ackIntake||!['BUSINESS_REJECTED','AUTH_REVOKED'].includes((error as Error).message))throw error;
      this.diagnosticFailed=true;
     }
    }
    else if(legacySubset||request.action==='syncBooks'){
     const stagedBook=SYNC_V2_PRODUCT.syncV2&&request.action==='syncBooks'&&request.phase==='body'&&response.complete!==true;
     libraryApplied=!stagedBook&&!!(response.success&&ack?.success&&ack.applied);
    }
    else if(pending)this.log.event("library.peerState.mark.skipped",{ackSuccess:ack?.success??null,ackApplied:ack?.applied??null,localSeqMax:pending.localSeqToInclusive,remoteSeqPendingAck:pending.remoteSeqToInclusive},"W");
    if(request.action===BOOK_STATE_ACTION&&(!ack?.success||!ack.applied))throw Error('AUTH_REVOKED');
    if(response.success===true&&ack?.success&&ack.applied){if(request.action==='syncAccount'){await this.confirmTransferOwner(String(response.boundUserId));if(!this.requiresAccountSync&&this.extensionCapabilities()[NOTE_PARTS_FEATURE]===true)await this.options.handleAction?.confirmNoteAccount?.(this.actionContext);await this.options.resume?.accountConfirmed(request,this.actionContext);await this.options.binary?.accountConfirmed(request,this.actionContext);}if(!legacySubset)this.domainCompleted(request,response,libraryApplied);for(const commit of this.appliedAckJobs){this.check();await commit();this.check();}}
    this.appliedAckJobs=[];
    this.log.event("server.exchange.complete",{persistentSession:persistent,completedActions:results.length+1,elapsedMs:this.log.elapsed()});
    if(!ack?.success||!ack.applied){this.diagnosticFailed=true;for(const item of iterateRequestItems(request))this.trace?.item({...item,reasonCode:'ack_missing',result:'rejected'});}
    if(request.action==='syncBooks'&&response.success===true&&ack?.success&&ack.applied&&response.complete===true)this.trace?.item({kind:'book',id:request.bookId,result:'applied',reasonCode:'none'});
    if(this.operationId&&response.success&&ack?.success&&ack.applied&&(
     libraryApplied||request.action==='syncNotes'&&request.phase==='notesComplete'||
     request.action==='syncDomains'&&request.phase==='commit'))this.businessAck=true;
    const result={request,response,ack,libraryApplied,sessionId:this.operationId?this.transferSession:undefined,persistent};
    const chunkFrame=request.action==='syncBooks'&&['body','pull'].includes(String(request.phase))||
     request.action==='syncReader'&&['pushResource','pullResource'].includes(String(request.phase))||
     request.action==='syncNoteAsset';
    const summary=chunkFrame?{...result,request:withoutChunkData(request),response:withoutChunkData(response)}:result;
    if(chunkFrame){
     // Session summary consumers use scalar fields and never need the buffered Base64.
     if(response.applied||response.complete||!response.success)results.push(summary);
    }else if(request.action!=='syncNotes'||!NOTE_PART_PHASES.includes(String(request.phase))||request.phase==='notesComplete')results.push(result);
    if(response.success&&ack?.applied&&this.transferAction&&request.phase!=='probe'&&request.action!=='syncLibrary'){
     const done=request.action==='syncNotes'
      ? request.phase==='noteApply'||request.phase==='noteReceived'
      : response.committed===true||response.applied===true||response.complete===true;
     const count=done?1:Math.max(0,Number(response.applied)||0);
     this.transfer(String(request.phase??'applied'),0,request.phase==='noteStatus'?0:count);
    }
    this.options.onActionCompleted?.(summary);
    if(!this.operationId||request.action==='syncLibrary'&&request.phase!=='probe'&&!persistent)this.status(legacySubset&&libraryApplied?{phase:'handoff',message:'请在手机查看整次同步结果'}:{phase:'complete',applied:libraryApplied});
    if(wrb3&&ack?.success&&ack.applied){
     this.check();
     if(this.operationId){this.transferAction='WRB3';this.transfer('receiving');}
     else this.status({phase:'receiving'});
     const stream=this.connection.detachStream!();
     try{await wrb3(stream,this.operationId?(bytes,items)=>this.transfer('receiving',bytes,items):undefined,strictWrb3);this.transfer('handoff');}finally{await stream.close();}
     return results;
    }
    if(!persistent)return results;
   }
  }catch(error){
   if(this.ownerRequest&&isLibraryOwnerMismatch(error)){
    const request=this.ownerRequest,response=this.ownerFailure(request.action);
    this.diagnosticFailed=true;await this.write(response);
    results.push({request,response,ack:null,libraryApplied:false});return results;
   }
   this.diagnosticFailed=true;this.status({phase:'error',message:error instanceof Error?error.message:String(error)});const failure=this.options.binary?.failed?.(error,this.actionContext)??error;
   if(this.operationId&&(failure as {routeHandoff?:boolean})?.routeHandoff===true)this.transfer('handoff');
   throw failure;}
  finally{try{this.domainVector?.abort();await this.close();this.options.onSessionClosed?.(results);}finally{this.trace?.finish(!this.diagnosticFailed);releaseSession?.();}}
 }
 /** Preview peers send frames continuously, never response ACKs. Retain only
  * the final result, so an arbitrarily long stream has bounded bookkeeping. */
 private async previewStream(initial:JsonObject):Promise<SessionActionResult>{
  let request=initial,lastAcknowledgedAt:number|undefined;
  while(true){
   const response=this.options.filterRequest?.(request)??(this.options.handleAction?await this.options.handleAction(request,undefined,this.actionContext):{success:false,applied:false,message:'当前同步操作尚未接入'});
   this.check();const phase=string(request.phase),terminal=phase==='stop'||phase==='resourceHandoff',handledAt=this.monotonic();
   if(lastAcknowledgedAt===undefined||terminal||!bool(response.applied,true)||response.success===false||handledAt-lastAcknowledgedAt>=50){await this.write(response);lastAcknowledgedAt=this.monotonic();}
   if(terminal)return {request:initial,response,ack:null,libraryApplied:false};
   request=await this.read(30000);
   if(string(request.action)!=='previewReader')throw new Error('实时预览连接收到了其他蓝牙动作');
  }
 }
 private async exchange(request:JsonObject,localId:string,accepted:boolean,captured?:BoundLocalTransferIntake):Promise<{response:JsonObject;pending:PendingSyncSuccess|null;ackIntake?:BoundLocalTransferIntake;legacySubset:boolean}>{
  this.capabilities(request);const peer=trim(string(request.deviceId))?string(request.deviceId):'phone',mode=string(request.libraryMode)||'merge';
  if(!['merge','phoneToWatchReplace','watchToPhoneReplace'].includes(mode))throw new Error('Invalid library mode');
  const target=mode==='phoneToWatchReplace',source=mode==='watchToPhoneReplace';this.checkpointed=this.checkpointRequested&&mode==='merge'&&request[LIBRARY_CHECKPOINT_FEATURE]===true;
  if(!bool(request.supportsChunkedBodies)||optLong(request.version)<=4)throw new Error('Chunked article protocol required by this receiver');
  const remoteCursor=parseCursor(request),remoteRange=parseChangeSequence(request),remoteManifest=parseArticleManifest(request),sources=parseSources(request);
  const legacySubset=remoteRange.fallbackReason==='binarySubset'&&this.options.binary?.acceptsLegacySubset?.(peer,this.actionContext)===true;
  if(legacySubset&&(mode!=='merge'||remoteRange.fromSeqExclusive!==0||remoteRange.toSeqInclusive!==0||remoteRange.fullSnapshot||remoteCursor.lastRemoteSeqApplied!==0||remoteCursor.lastLocalSeqAckedByPeer!==0||!bool(request.forceFull)))throw Error('CAPABILITY_MISMATCH');
  this.log.event("library.manifest.parsed",{remoteManifest:remoteManifest.length,incomingSources:sources.length,remoteSeqToInclusive:remoteRange.toSeqInclusive,remoteFullSnapshot:remoteRange.fullSnapshot});
  const intake=this.options.handleAction?.legacyIntake;
  const check:SqlCancellationCheck=Object.assign(()=>this.check(),{onCancel:this.actionContext.onCancel});
  const write=captured??intake;
  const ackIntake=legacySubset?undefined:captured;check();
  const sourceRecords=sources.map(value=>{const url=normalizeSourceUrl(value.url);return {kind:'source' as const,logicalId:url,value:{...value,url}};});
  let sourcesApplied=mode==='merge'?await this.timed('library.sources.applied',()=>applyLegacyTransfer(write,peer,'mergeSources',sourceRecords,()=>this.repository.mergeSources(sources,peer,false,check),check)):0;this.check();
  if(mode==="merge")this.log.event("library.sources.merged",{incomingSources:sources.length,sourcesApplied});
  const prepared=await this.timed('library.window.prepared',()=>this.repository.prepareWindow(peer,remoteCursor.lastRemoteSeqApplied,()=>this.check()));this.check();
  const force=bool(request.forceFull),full=force||mode!=='merge'||!bool(request.supportsChangeSequences)||optLong(request.version)<8;
  const legacyWindow:LibraryWindow=full?{...prepared,articleManifest:prepared.fullArticleManifest,rssSources:prepared.fullRssSources??await this.repository.exportSources(peer,()=>this.check()),fullSnapshot:true,fromSeqExclusive:0,fallbackReason:force?'forcedFull':'peerProtocol'}:prepared;
  const window=legacySubset?{...legacyWindow,fromSeqExclusive:0,toSeqInclusive:0,fullSnapshot:false,fallbackReason:'binarySubset'}:legacyWindow;
  this.log.event("library.local.exported",{outgoingArticles:window.articleManifest.length,fullArticles:window.fullArticleManifest.length,outgoingSources:window.rssSources.length,chunked:true,localSeqMax:window.toSeqInclusive,peerAckedSeq:window.peerAckedSeq,fullSnapshot:window.fullSnapshot});
  this.capabilities(request);
  const selected=source?[]:selectArticleBodyRequests(window.fullArticleManifest,remoteManifest,{supportsMetadataOnly:bool(request.supportsMetadataOnlyArticles)&&optLong(request.version)>=8,supportsFullMetadataOnly:this.peerCapabilities.supportsFullMetadataOnlyArticles===true});
  let manifest={...this.extensionCapabilities(),...buildManifestResponse(localId,window.articleManifest,selected,window.rssSources,sourcesApplied,window,this.now,this.persistentSession&&this.peerCapabilities.supportsDomainFastPathV2===true&&this.extensionCapabilities().supportsDomainFastPathV2===true)};if(accepted)manifest={...manifest,...persistentFields};if(this.checkpointed)manifest={...manifest,[LIBRARY_CHECKPOINT_FEATURE]:true};
  for(const frame of bool(request.supportsManifestBatches)?buildManifestFrames(manifest):[manifest])await this.write(frame);
  this.status({phase:'receiving'});let applied=0;
  const receiver=new ArticleBatchReceiver(selected,async entry=>{
   check();if(source)return;
   const apply=()=>this.repository.receiveArticle(entry,peer,target,check);
   if(!intake||!SYNC_V2_PRODUCT.syncV2){applied+=await apply();return;}
   // The cloud row cannot attest a v1 body's delta, article alias, or
   // book-chapter rewrite. Save the received form before resolving any of them.
   const {article,body}=entry,wire=()=>({operation:'receiveArticle',target,article,body:{...body,chunks:body.chunks.map(chunk=>({...chunk,bytes:bytesToBase64(chunk.bytes)}))}});
   applied+=await applyLegacyTransfer(write,peer,'receiveArticle',[{kind:'article',logicalId:article.articleId,value:knownRecordValue('article',article)}],apply,check,wire);
   check();
  },{ignoreIncoming:source,flushCompleteArticles:this.checkpointed});
  let receipt,mergeMs=0;do{const incoming=await this.read(180000),mergeStart=this.monotonic();receipt=await receiver.consume(incoming);this.status({phase:'receiving',receivedArticles:receiver.committedArticles});mergeMs+=this.monotonic()-mergeStart;if(this.checkpointed&&incoming.libraryCheckpoint===true){if(!receiver.checkpointReady)throw new Error('Library checkpoint splits an incomplete article');await this.write(libraryBatchAck('phoneToWatch',Number(incoming.batchIndex??0),receiver.committedArticles));this.log.event('library.batch.applied',{confirmedArticles:receiver.committedArticles,batchIndex:Number(incoming.batchIndex??0)});}}while(!receipt);receiver.finish();this.log.event("library.articles.parsed",{incomingArticles:receipt.receivedArticles});this.log.event("library.articles.merged",{incomingArticles:receipt.receivedArticles,articlesApplied:applied,chunked:true,elapsedMs:Math.max(0,Math.round(mergeMs))});
  if(target){
   await applyLegacyTransfer(write,peer,'replaceSnapshot',sourceRecords,async()=>{
    sourcesApplied=await this.repository.mergeSources(sources,peer,true,check);check();
    this.log.event('library.sources.merged',{incomingSources:sources.length,sourcesApplied});
    await this.repository.finalizeSnapshot(remoteManifest.map(a=>a.articleId),[...sources.map(s=>s.url),'watchrss://phone-imports'],peer,check);
   },check,()=>({operation:'replaceSnapshot',manifest:remoteManifest}));
   check();
  }
  this.status({phase:'sending',receivedArticles:receipt.receivedArticles});
  const outgoing=await this.timed('library.bodies.materialized',()=>this.repository.exportRequested(receipt.bodyRequests,peer));this.check();
  this.log.event("library.response.articles.exported",{bodyRequests:receipt.bodyRequests.length,outgoingArticles:outgoing.length});
  const frameBuildStarted=this.monotonic();const responses=buildChunkedResponseFrames(localId,outgoing,receipt.bodyRequests,applied,sourcesApplied,bool(request.supportsArticleBatches),this.now);
  this.log.event("library.response.frames.built",{libraryResponseFrames:responses.length,elapsedMs:Math.max(0,Math.round(this.monotonic()-frameBuildStarted))});
  const sentIds=new Set<string>();
  for(let index=0;index<responses.length;index++){
   const frame=responses[index]!,checkpoint=this.checkpointed&&wantsLibraryCheckpoint(responses,index);
   await this.write(this.checkpointed?{...frame,libraryCheckpoint:checkpoint}:frame);
   if(Array.isArray(frame.articles))for(const article of frame.articles)sentIds.add(String((article as JsonObject).articleId));
   this.status({phase:'sending',receivedArticles:receipt.receivedArticles,sentArticles:sentIds.size,totalArticles:outgoing.length});
   if(checkpoint){requireLibraryBatchAck(await this.read(120000),'watchToPhone',index);this.log.event('library.batch.confirmed',{batchIndex:index});}
  }
  if(source){const reset=()=>this.repository.resetPeerState(check);await (write?write(reset):reset());this.check();}
  // Keep the same response summary as native without retaining body byte arrays.
  const first=responses[0]!,response:JsonObject={success:responses.every(f=>bool(f.success,true)),version:optLong(first.version,14),action:ACTION_SYNC_LIBRARY,phase:string(first.phase)||'complete',deviceId:string(first.deviceId),sentAt:optLong(first.sentAt),batchCount:responses.length,totalArticles:responses.reduce((n,f)=>n+(Array.isArray(f.articles)?f.articles.length:0),0)};if(first.stats)response.stats=first.stats;
  this.log.event("library.manifest.handle.complete",{incomingArticles:receipt.receivedArticles,outgoingSources:window.rssSources.length,localSeqMax:window.toSeqInclusive,peerAckedSeq:window.peerAckedSeq,remoteSeqPendingAck:remoteRange.toSeqInclusive,fullSnapshot:window.fullSnapshot,peerStatePendingAck:true});
  return {response,legacySubset,ackIntake,pending:legacySubset?null:{remoteDeviceId:peer,localSeqToInclusive:target?0:window.toSeqInclusive,remoteSeqToInclusive:source?0:remoteRange.toSeqInclusive,remoteProtocolVersion:optLong(request.version),fullSnapshot:window.fullSnapshot,...(window.projectionGeneration?{projectionGeneration:window.projectionGeneration}:{}),receivedArticleManifest:source?[]:remoteManifest,receivedSources:source?[]:sources}};
 }
}
