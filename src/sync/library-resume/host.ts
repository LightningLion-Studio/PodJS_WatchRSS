import type {SqlCancellationCheck} from '../../core/types';
import type {WatchAccountStore} from '../../account/store';
import type {WatchAccountState} from '../../account/types';
import type {SqlLibrarySessionRepository} from '../library-repository';
import type {SyncActionContext,SyncFrameConnection} from '../session';
import {delay} from '@podjs/framework/services';
import {VerifiedChunkStore} from '@podjs/framework/verified-chunk-store';
import {LibraryResumeConnection} from './coordinator';
import {ResumeStore,type Statement} from './store';
import {ResumeAssets,type AssetHost} from './assets';
import {D} from './digests';
import {applyResumeObject,sourcePlan,resumeInventoryDigest} from './repository';
import {noteAssetIntake,type LocalTransferIntake} from '../../sync-v2/local-transfer-intake';
import {HARD_LIMITS,capability,text,fail,envelope,utf8,ResumeError,resumeError,type Capability,type Row} from './wire';

export interface ResumeSessionPort {
 probe(request:Row,context:SyncActionContext):Promise<Row>;
 accountConfirmed(request:Row,context:SyncActionContext):Promise<void>;
 run(request:Row,connection:SyncFrameConnection,context:SyncActionContext):Promise<void>;
}
interface Negotiation {peer:string;capability:Capability;account?:WatchAccountState}
interface ResumeHostWork {
 chunks:VerifiedChunkStore;
 assetHost?:AssetHost;
 readFile(path:string,size:number):Promise<Uint8Array>;
 transactionChanges?(statements:Statement[],check:SqlCancellationCheck):Promise<number[]>;
 randomId?():Promise<string>;
}
/** Only production-supported transaction ports are advertised. Reader remains
 * v14 until its KV authority and every local editor migrate to this same DB.
 */
export class ResumeApplicationService implements ResumeSessionPort {
 private readonly sessions=new WeakMap<object,Negotiation>();
 constructor(private readonly ports:{store:ResumeStore;chunks:VerifiedChunkStore;account:WatchAccountStore;repository:()=>Promise<SqlLibrarySessionRepository>;randomId:()=>Promise<string>;localPermission:()=>boolean;assetHost?:AssetHost;sleep?:typeof delay;readFile:(path:string,size:number)=>Promise<Uint8Array>;intake?:LocalTransferIntake;scopedWork?:(check:SqlCancellationCheck)=>ResumeHostWork;changed?:()=>void;diagnostic?:(error:unknown)=>void}){}
 async probe(request:Row,context:SyncActionContext):Promise<Row>{
  this.sessions.delete(context.session);
  if(!Array.isArray(request.supportedLibraryResumeVersions)||!request.supportedLibraryResumeVersions.includes(1)||!this.ports.localPermission())return {};
  let peer:string;try{peer=text(request.deviceId,128);}catch{return {};}
  const runtime=await this.ports.chunks.runtime();if(!runtime)return {};
  try{await this.ports.store.initialize();await this.ports.store.observeClock(runtime.elapsedMillis);await this.ports.repository();}catch{return {};}
  const offered:Capability={version:1,kinds:[{kind:'articleBody',schemaVersion:1,send:true,receive:true},{kind:'articleMetadata',schemaVersion:1,send:true,receive:true},...(this.ports.assetHost?[{kind:'noteAsset' as const,schemaVersion:1 as const,send:true,receive:true}]:[]),{kind:'rssSource',schemaVersion:1,send:true,receive:true}],limits:{...HARD_LIMITS,maxObjectBytes:Math.min(HARD_LIMITS.maxObjectBytes,runtime.maxObjectBytes),maxInFlightObjects:Math.min(4,runtime.maxInFlightObjects),maxStagingBytes:Math.min(HARD_LIMITS.maxStagingBytes,runtime.maxStagingBytes)}};
  capability(offered);this.sessions.set(context.session,{peer,capability:offered});return {libraryResume:offered};
 }
 async accountConfirmed(request:Row,context:SyncActionContext):Promise<void>{
  const n=this.sessions.get(context.session);if(!n)return;
  const current=await this.ports.account.read(),supplied=request.account as Row|undefined;
  if(!current||!supplied||supplied.userId!==current.userId||request.deviceId!==undefined&&request.deviceId!==n.peer)fail('ACCOUNT_MISMATCH');
  n.account=current;
 }
 async run(first:Row,connection:SyncFrameConnection,context:SyncActionContext):Promise<void>{
  const n=this.sessions.get(context.session);if(!n?.account||!this.ports.localPermission()){
   const code=!this.ports.localPermission()?'AUTH_REVOKED':'ACCOUNT_REQUIRED',r=envelope(first),{payload,...base}=r;
   await connection.writeFrame({...base,type:'response',success:false,result:null,error:new ResumeError(code).wire()} as unknown as Row);fail(code);
  }
  const modern=!!context.operationId?.(),sleep=this.ports.sleep??delay;
  const start=globalThis.performance?.now?.()??Date.now();
  let stopped:Error|undefined;
  const cancels=new Set<()=>void>();
  const stopWork=(error=Error('USER_CANCELLED'))=>{
   if(stopped)return;stopped=error;
   for(const cancel of cancels)try{cancel();}catch{}
   cancels.clear();
  };
  const check:SqlCancellationCheck=Object.assign(()=>{
   context.checkCancelled?.();if(stopped)throw stopped;if(!this.ports.localPermission())fail('AUTH_REVOKED');
  },{onCancel:(cancel:()=>void)=>{
   if(stopped){cancel();return ()=>{};}
   cancels.add(cancel);return ()=>{cancels.delete(cancel);};
  }});
  const offWork=modern?context.onCancel?.(()=>stopWork()):undefined;
  const work=modern&&this.ports.scopedWork?this.ports.scopedWork(check):this.ports;
  const assets=work.assetHost?new ResumeAssets(work.assetHost,this.ports.store,work.chunks):undefined;
  const account=n.account,intake=this.ports.intake;
  const current=<T>(run:()=>Promise<T>)=>this.ports.account.withLibraryAccount(account,async()=>{
   check();const runtime=await work.chunks.runtime();if(modern)check();if(!runtime)fail('CAPABILITY_MISMATCH');
   await this.ports.store.observeClock(runtime.elapsedMillis);if(modern)check();
   try{return await run();}catch(e){this.ports.diagnostic?.(e);throw resumeError(e);}
  });
  const preparation=async()=>{
   const repository=await this.ports.repository();if(modern)check();
   const watch=await repository.deviceId();if(modern)check();
   const connectionId=await (work.randomId??this.ports.randomId)();if(modern)check();
   const accountScope=D('wrss.library-resume.v1/account',[account.backendBaseUrl,account.userId]);
   const scope=D('wrss.library-resume.v1/storage',[accountScope,n.peer,watch]);
   await current(()=>this.ports.store.exclusive(()=>{
    if(modern)check();
    return this.ports.store.collect(scope,job=>work.chunks.collect(D('wrss.library-resume.v1/native-scope',[scope,job.jobId]),true));
   }));
   if(modern)check();
   return {repository,watch,connectionId,accountScope,scope};
  };
  const timer=modern?sleep(120000):undefined;
  let rejectPreparation:(error:Error)=>void=()=>{};
  const abandoned=new Promise<never>((_,reject)=>{rejectPreparation=reject;});
  const offPreparation=modern?check.onCancel?.(()=>rejectPreparation(stopped??Error('USER_CANCELLED'))):undefined;
  try{
  const prepared=preparation();
  const {repository,watch,connectionId,accountScope,scope}=await (timer?Promise.race([
   prepared,abandoned,timer.result.then(()=>{
    const error=Error('library_resume_inbound_request_timeout');
    void connection.close().catch(()=>{});stopWork(error);throw error;
   }),
  ]):prepared);
  timer?.cancel();offPreparation?.();
  const protectAsset=intake?noteAssetIntake(run=>intake(account,watch,run),1,n.peer,check):undefined;
  const owner=new LibraryResumeConnection({store:this.ports.store,chunks:work.chunks,capability:n.capability,accountScope,phoneDeviceId:n.peer,watchDeviceId:watch,connectionId,authorize:current,check,enforceDeadlines:modern,stopWork:modern?stopWork:undefined,transactionChanges:modern&&'transactionChanges' in work?work.transactionChanges:undefined,initialElapsedMs:modern?(globalThis.performance?.now?.()??Date.now())-start:0,progress:context.progress,sleep,randomId:work.randomId??this.ports.randomId,
   protectNoteAsset:protectAsset?(job,object,stage,apply)=>{
    let original:Promise<Uint8Array>|undefined;
    const body={size:object.size,sha256:object.sha256,read:async(offset:number,length:number)=>{
     check();const bytes=await (original??=stage().then(({path})=>work.readFile(path,object.size)));
     return bytes.subarray(offset,offset+length);
    }};
    return protectAsset({cursor:job.jobId+':'+object.objectId,logicalId:object.businessId,body},apply);
   }:undefined,
   freeze:async(peer)=>{
    check();
    const maxObjects=Math.min(n.capability.limits.maxPlanObjects,peer?.limits.maxPlanObjects??HARD_LIMITS.maxPlanObjects);
    const maxManifestBytes=Math.min(n.capability.limits.maxManifestBytes,peer?.limits.maxManifestBytes??HARD_LIMITS.maxManifestBytes);
    const maxJournalBytes=Math.min(n.capability.limits.maxJournalBytes,peer?.limits.maxJournalBytes??HARD_LIMITS.maxJournalBytes);
    const peerReceive=peer?new Set(peer.kinds.filter(k=>k.receive).map(k=>k.kind)):undefined;
    const acked=await this.ports.store.ackedSourceVersions(scope);
    const frozen=assets&&(!peerReceive||peerReceive.has('noteAsset'))?await assets.freeze(acked,maxObjects):undefined;
    const frozenAssets=frozen?.assets;
    const assetBytes=frozenAssets?utf8(JSON.stringify(frozenAssets)).length:0;
    const budgetCap=Math.max(256*1024,Math.floor(Math.min(32*1024*1024,maxJournalBytes-16*1024*1024)/3));
    const inventory=await repository.resumeFreeze(check,{
     maxObjects:Math.max(0,maxObjects-(frozenAssets?.length??0)),
     maxManifestBytes,
     maxSnapshotBytes:Math.max(0,Math.min(maxManifestBytes,budgetCap)-assetBytes),
     ackedVersions:acked,
     includeArticleBody:!peerReceive||peerReceive.has('articleBody'),
     includeArticleMetadata:!peerReceive||peerReceive.has('articleMetadata'),
     includeRssSource:!peerReceive||peerReceive.has('rssSource'),
    });
    if(frozenAssets)inventory.assets=frozenAssets;
    if(frozen?.truncated)inventory.truncated=true;
    return {witness:{snapshotId:await (work.randomId??this.ports.randomId)(),manifestDigest:resumeInventoryDigest(inventory),fromExclusive:0,toInclusive:0},inventory};
   },
   source:(w,s)=>sourcePlan(repository,this.ports.store,scope,w,s,assets?.read.bind(assets)),
   publish:(lease,object,d)=>d.kind==='noteAsset'&&assets?assets.publish(lease,object,d):work.chunks.finalize(lease,object),
   apply:(job,object,path,boundary)=>{
    if(object.kind==='noteAsset'&&assets)return assets.apply(object,path,boundary);
    const files={read:work.readFile};
    return intake?intake(account,watch,protect=>applyResumeObject(repository,files,job,object,path,boundary,protect)):applyResumeObject(repository,files,job,object,path,boundary);
   },
   // This first product port freezes subplans (0/0). A kind list alone
   // cannot attest that every operation in a global sequence range is covered.
   supportsRange:async()=>false,
   applied:this.ports.changed,diagnostic:this.ports.diagnostic,
  },connection);
  const stop=context.onCancel?.(()=>{void owner.close();});try{await owner.run(first);}finally{stop?.();}
  }finally{timer?.cancel();offPreparation?.();offWork?.();this.sessions.delete(context.session);}
 }
}
