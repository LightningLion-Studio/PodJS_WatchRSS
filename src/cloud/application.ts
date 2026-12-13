import {bindNoteReader} from '../sync-v3/note-reader';
import {coalescedRead} from "../core/coalesced-read";
import {inheritSqlIdentity} from "../core/schema-memo";
import {invalidateOfflineStatus} from '../reader/offline-download';
import {projectionSql} from '../sync-v2/host';
import {isLibraryOwnerMismatch} from '../account/store';
import {canMigrateOnWatch} from '../sync-v3/migration';
import {bindWatchV3Books, createSyncV3ReaderKeyResolver, WatchV3Books} from '../sync-v3/book-reader';
import type {WatchBlockCache} from '../sync-v3/block-cache';
import {WatchCloudCodec} from './codec';
import {uuidAccount} from '../sync-v3/crypto';
import {createWatchSyncV3,type WatchV3Runtime} from '../sync-v3/watch-runtime';
import {SyncV3ReaderHttp} from '../sync-v3/reader-http';
import {SyncV3Http} from '../sync-v3/http';
import type {CloudHostRequest} from './host-ports';
import {utf8Encode,type HttpTransport} from './types';
import {bindWrb3} from '../sync-v3/bluetooth-binding';
import {teenModeEnabled} from '../settings/teen-mode.ts';
import {TEEN_CLOUD_DISABLED} from '../settings/teen-mode-policy.ts';
import {cloudModeLifecycle} from './teen-mode.ts';
import {createSignal} from 'solid-js';
import {withAccountLease} from '../account/lease';
import {WatchTokenManager} from '../account/token';
import {watchAppVersion} from '../core/app-version';
import {playbackWork} from '../core/playback-work';
import {cloudStatePort} from './state-sql';
import {appLogger} from '../logs/app-logger';
import {recordFailureDiagnostic} from './record-diagnostic';
import {CloudVisibility} from './visibility';
import {CloudManualHandoff,manualEpochKey,sameManualIntent} from './manual-handoff';
import {localTransferActivity} from '../sync/local-transfer';
import {cloudAccountIdentity} from './identity';
import {CloudForegroundExecution,CloudSyncBudget,CLOUD_SYNC_BUDGET_MILLIS,cloudRunHost} from './execution';
import {bookFileWork} from '../sync/library-binary/book-import';
import {NoteAssetFileIndex} from '../notes/asset-files';
import {prepareArchivedNoteAsset} from '../notes/archive-restore';
import {prepareArchivedBook} from '../books/archive-restore';
import {hostOperation,delay,onNetworkChange,displayPower,onSqlChanged,fileChunks} from '@podjs/framework/services';
import {lifecycle,onLifecycleChange} from '@podjs/framework/watch';
import {SyncProgress} from './sync-progress';
import {subscribeLibraryMutations} from '../core/library-mutations';
import {initializeCloudHost} from './host';
import {cloudGate} from './gate';
import {summaryAccountStore} from '../llm/runtime';
import {getLibrarySyncRepository,notifyLibraryChanged,notifyNotesChanged,services} from '../services';
import {createCloudRuntime} from './runtime';
import {WatchCloudScheduler} from './scheduler';
import {idleApproval,type CloudApprovalController} from './approval-controller';
import {idleApprover,CloudApproverController} from './approver-controller';
import {createApproverCrypto} from './approver-crypto';
import {connectCloudAccountStatus,notifyCloudAccountStatus} from './status';
import {SYNC_V2_PRODUCT} from '../sync-v2/gate';
import {watchSyncV2Product,leasedSyncV2Session} from '../sync-v2/product-start';
import {createCloudAccountTransport,createCloudTransport} from './transport';
import {createV3HeadCache,requestAccountHead,requestHeadPollConfig,requestWatchFeature,WatchHeadPoll} from './head-poll';
import {syncV2Origin} from '../sync-v2/http';
import config from '../../pod.config.json';
import {followsV2Head,type CloudSyncResult} from './service';
import type {WatchAccountIdentity} from '../account/store';
let owner:ReturnType<typeof start>|undefined;let approvalPageActive=false;
const CLOUD_CHOICE_BUDGET_MILLIS=15*60*1000;
const CLOUD_CHOICE_RECOVERY_BUDGET_MILLIS=30*60*1000;
let nextAccountGeneration=0;
const progressListeners=new Set<(snapshot:import('./sync-progress').SyncProgressSnapshot|undefined)=>void>();
const approvalListeners=new Set<()=>void>(),approverListeners=new Set<()=>void>(),handoffListeners=new Set<()=>void>();
const notifyApproval=()=>{for(const fn of approvalListeners)try{fn();}catch{}};
function start(){
 let handoff:CloudManualHandoff|undefined;
 let identity='',accountGeneration=0;
 const schedule=(ms:number,fn:()=>void)=>{const timer=delay(ms);void timer.result.then(fn).catch(()=>{});return()=>timer.cancel();};
 let headPoll:WatchHeadPoll|undefined;
 let v2Writers=0;
 let drainV2=()=>Promise.resolve<unknown>(undefined);
 const progress=new SyncProgress(Date.now,schedule,value=>appLogger.i('CloudSyncRound',value));
 let stopProgress:(()=>void)|undefined;
 const observeProgress=()=>{
  if(progressListeners.size)stopProgress??=progress.subscribe(snapshot=>{for(const fn of progressListeners)try{fn(snapshot);}catch{}});
  else {stopProgress?.();stopProgress=undefined;}
 };
 observeProgress();
 let v2Progress:SyncProgress|undefined;
 let prepareAccount=():boolean|Promise<boolean>=>false;
 const visibility=new CloudVisibility(lifecycle());
 const execution=new CloudForegroundExecution(lifecycle()==='active'&&!localTransferActivity.active&&!playbackWork.active);
 let disposed=false,initialized=false,accountReady=false,scheduler:WatchCloudScheduler|undefined,runtime:ReturnType<typeof createCloudRuntime>|undefined,approvals:CloudApprovalController|undefined,pageActive=approvalPageActive,polling=false,cancelPoll=()=>{};
 let approver:CloudApproverController|undefined,cancelApproverPoll=()=>{};
 let syncV2:ReturnType<typeof watchSyncV2Product<import('../ui/sync-v2-view.ts').SyncV2UiPort>>|undefined,syncV2Ready:Parameters<NonNullable<import('./service').CloudSyncPorts['keysReady']>>[0]|undefined;
 const workerChanges=new Set<Promise<unknown>>();
 let invalidateReaderCache = () => {};
 const libraryChanged = () => {invalidateReaderCache();notifyLibraryChanged('remote');notifyNotesChanged();};
 const cleanups:(()=>void)[]=[onSqlChanged('watchrss-library',libraryChanged)];
 function armApprover(){cancelApproverPoll();cancelApproverPoll=()=>{};if(disposed||!pageActive||!approver?.active)return;const timer=delay(5000);cancelApproverPoll=()=>timer.cancel();void timer.result.then(async()=>{if(disposed||!pageActive||!approver?.active)return;await approver.poll();armApprover();}).catch(()=>{});}
 let updatePrefetch: (() => void) | undefined;
 const updateExecution=()=>{
  execution.foreground(visibility.active&&!localTransferActivity.active&&!playbackWork.active);
  updatePrefetch?.();
 };
 const updateVisibility=()=>{updateExecution();approver?.setForeground(visibility.active&&!localTransferActivity.active);armApprover();scheduler?.foreground(initialized&&visibility.active);handoff?.foregroundChanged(visibility.active);};
 cleanups.push(onLifecycleChange(state=>{visibility.lifecycle(state);updateVisibility();}),localTransferActivity.subscribe(active=>{updateExecution();approver?.setForeground(visibility.active&&!active);armApprover();scheduler?.hold(active||playbackWork.active);handoff?.localTransferChanged(active);}));
 cleanups.push(playbackWork.subscribe(active=>{updateExecution();scheduler?.hold(active||localTransferActivity.active);}));
 const arm=()=>{cancelPoll();cancelPoll=()=>{};if(disposed||!approvals?.active||!['pending','code'].includes(approvals.state.phase))return;const timer=delay(1500);cancelPoll=()=>timer.cancel();void timer.result.then(async()=>{if(polling||disposed||!approvals?.active)return;polling=true;try{await approvals.poll();}finally{polling=false;arm();}}).catch(()=>{});};
 const foreground=()=>{approvals?.setForeground(pageActive&&lifecycle()==='active');approver?.setForeground(visibility.active&&!localTransferActivity.active);arm();armApprover();};
 const ready=(async()=>{
  if(!await initializeCloudHost()||disposed)return;
  const guard={require(){cloudGate.require();if(disposed)throw Error('Cloud runtime disposed');}};
  const rawAccountHost=<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result;
  const host=<T>(method:string,args:Record<string,unknown>)=>{
   if(method!=='cloud.release'&&method!=='secure.release'&&method!=='file.delete'&&method!=='file.closeText'&&method!=='crypto.closeSealedGzip'&&!(method==='cloud.localTransfer'&&args.active===false))guard.require();
   const result=hostOperation<T>(method,args).result;
   if(method==='cloud.schedule'||method==='cloud.cancel'||method==='cloud.enqueue'||method==='cloud.localTransfer'){
    workerChanges.add(result);
    void result.finally(()=>workerChanges.delete(result)).catch(()=>{});
   }
   return result;
  };
  // 26.4 P6-10: off by default. Off => no keysReady hook, no v2 request, no UI port.
  let heldKeys=new Map<number,Uint8Array>(),v2Tail:Promise<unknown>=Promise.resolve(),v2Current:(()=>void)|undefined,v2Budget:CloudSyncBudget|undefined;
  const v2Guard={require(){guard.require();if(!v2Current)throw Error('feature_disabled');v2Current();}};
  const v2Exclusive=<T>(work:()=>Promise<T>,localChoice=false)=>{
   v2Writers++;
   headPoll?.update();
   const next=v2Tail.then(async()=>{
    const reading=headPoll?.drainRead();
    if(reading)await reading;
    guard.require();
    // A choice can scan both libraries and stage local recovery files.
    // Network requests and automatic rounds retain their own existing limits.
    const current=execution.begin(),budget=new CloudSyncBudget(undefined,localChoice?CLOUD_CHOICE_BUDGET_MILLIS:CLOUD_SYNC_BUDGET_MILLIS);
    if(!(await host<{acquired:boolean}>('cloud.acquire',{})).acquired)throw Error('cloud_account_busy');
    v2Budget=budget;v2Current=()=>{current();budget.check();};
    try {
     v2Current();
     const result=await work();
     v2Current();
     return result;
    } catch(error) {
     if(localChoice||(error as {recoveryKind?:unknown})?.recoveryKind)appLogger.w('CloudChoice',recordFailureDiagnostic(error));
     throw error;
    } finally {
     v2Current=undefined;v2Budget=undefined;
     await host('cloud.release',{});
    }
   }).finally(()=>{v2Writers--;headPoll?.update();});
   v2Tail=next.catch(()=>{});
   drainV2=()=>v2Tail;
   return next;
  };
  const clearV2Keys=()=>{for(const key of heldKeys.values())key.fill(0);heldKeys.clear();};cleanups.push(clearV2Keys);
  let reader: {scope:string; enableTransport():void; cancelPending():void; books:WatchV3Books; runtime:WatchV3Runtime;deviceId:string;cache:WatchBlockCache}|undefined;
  invalidateReaderCache = () => reader?.cache.invalidateVerification();
  const catalogSyncActive = () => {
    const phase = runtime?.service.status.phase;
    return phase === 'downloading' || phase === 'merging';
  };
  let readerTransport:{scope:string;caps:import('../sync-v3/http').BlobTransport}|undefined;
  const clearReader=()=>{const previous=reader;reader=undefined;readerTransport=undefined;previous?.books.close();previous?.cancelPending();invalidateOfflineStatus();};
  cleanups.push(clearReader);
  const createReader=async(generation:number)=>{
   const account=await summaryAccountStore.read(),scope=cloudAccountIdentity(account);
   if(!account||!accountReady||disposed||generation!==accountGeneration||identity!==scope||!SYNC_V2_PRODUCT.syncV2||!uuidAccount.test(account.userId))return;
   if(reader?.scope===scope)return reader;
   const requireCurrent=()=>{guard.require();if(identity!==scope||generation!==accountGeneration||!accountReady)throw Error('cloud_account_busy');};
   const current=coalescedRead(async()=>{
    requireCurrent();
    const latest=await summaryAccountStore.read();
    if(!latest||cloudAccountIdentity(latest)!==scope)throw Error('cloud_account_busy');
    await summaryAccountStore.assertLibraryOwner(latest);
    requireCurrent();
    return latest;
   });
   try{await current();}catch(error){if(isLibraryOwnerMismatch(error))return;throw error;}
   const deviceId=await (await getLibrarySyncRepository()).deviceId();
   await current();
   if(reader?.scope===scope)return reader;
   const downloads = new Set<() => void>();
   const download=<T>(args:Record<string,unknown>,lifetime?:import('./types').RequestLifetime)=>{
    requireCurrent();
    if(lifetime&&!lifetime.isCurrent())throw Error('client_preload_cancelled');
    const operation=hostOperation<T>('http.download',args);
    const cancel=()=>operation.cancel();
    downloads.add(cancel);
    const off=lifetime?.onCancel(cancel);
    return operation.result.finally(()=>{off?.();downloads.delete(cancel);});
   };
   const request:CloudHostRequest=inheritSqlIdentity(<T>(method:string,args:Record<string,unknown>)=>{
    if(method!=='file.delete'&&method!=='file.closeText')requireCurrent();
    return method==='http.download'?download<T>(args):host<T>(method,args);
   },host);
   const [{createCloudHostPorts},{createWatchBlockCache,watchCacheInvalidation}]=await Promise.all([
    import('./host-ports'),import('../sync-v3/block-cache'),
   ]);
   await current();
   if(reader?.scope===scope)return reader;
   const ports=createCloudHostPorts(request,{require:requireCurrent});
   const transport=createCloudTransport(request,{require:requireCurrent},{callTimeoutMs:30_000});
   const tokens=new WatchTokenManager(summaryAccountStore,{backendBaseUrl:account.backendBaseUrl,transport,appVersion:watchAppVersion});
   const backendOrigin=account.backendBaseUrl.replace(/\/+$/,'');
   const withReaderAuth=(http:HttpTransport):HttpTransport=>({request:async req=>{
    if(!req.url.startsWith(backendOrigin+'/')||!Object.keys(req.headers).some(k=>k.toLowerCase()==='authorization'))
     return http.request(req);
    const latest=await current();
    const fresh=latest.watchRefreshToken?await tokens.freshAccount():latest;
    await current();
    return http.request({...req,headers:{...req.headers,Authorization:'Bearer '+fresh.watchDeviceToken}});
   }});
   const authedTransport=withReaderAuth(transport);
   const foundation=ports.foundation(account.userId,deviceId,authedTransport,{baseUrl:account.backendBaseUrl,accessToken:account.watchDeviceToken,appVersion:watchAppVersion,assertCurrent:async()=>{await current();}});
   const cloudKeys=foundation.keys;
   const readReaderKey=createSyncV3ReaderKeyResolver({
    userId:account.userId,
    check:current,
    heldKey:version=>heldKeys.get(version),
    readVerifiedKey:(userId,version)=>cloudKeys.offlineAccountKey(userId,version),
    bootstrapKeys:async()=>{
     const bootstrap=await foundation.client.bootstrap();
     await current();
     const device=bootstrap.devices.find(d=>d.deviceId===deviceId);
     await cloudKeys.acceptBootstrap(account.userId,deviceId,bootstrap.keyEnvelopes,bootstrap,
      device?.attestation&&device.attestationKeyVersion?{keyVersion:device.attestationKeyVersion,mac:device.attestation}:undefined);
    },
   });
   const v3=createWatchSyncV3({account,deviceId,host:request,guard:{require:requireCurrent},session:current,
    transport:authedTransport,key:readReaderKey},SyncV3ReaderHttp);
   // Inspecting a title-only note's local projection must not initiate HTTP.
   let transportStarted=false;
   const enableTransport=()=>{
    if(transportStarted)return;
    transportStarted=true;
    if(readerTransport?.scope===scope)v3.api.setBlobTransport(readerTransport.caps);
    else void v3.api.status().then(meta=>{
     if(meta.accountId===account.userId.toLowerCase()&&meta.blobTransport&&identity===scope&&generation===accountGeneration){
      readerTransport={scope,caps:meta.blobTransport};
      v3.api.setBlobTransport(meta.blobTransport);
     }
    }).catch(()=>{});
   };
   const invalidation=watchCacheInvalidation(invalidateOfflineStatus);
   const cache=createWatchBlockCache(request,{require:requireCurrent},scope,current,invalidation.schedule);
   let prefetchApi:{lifetime:import('./types').RequestLifetime;api:SyncV3ReaderHttp}|undefined;
   const backgroundApi=(lifetime:import('./types').RequestLifetime)=>{
    const requirePrefetch=()=>{
     requireCurrent();
     if(!lifetime.isCurrent())throw Error('client_preload_cancelled');
    };
    requirePrefetch();
    if(prefetchApi?.lifetime===lifetime)return prefetchApi.api;
    const transport=withReaderAuth(createCloudTransport(
     <T>(method:string,args:Record<string,unknown>)=>method==='http.download'?download<T>(args,lifetime):request<T>(method,args),
     {require:requirePrefetch},{callTimeoutMs:30_000},
    ));
    const api=new SyncV3ReaderHttp(transport,backendOrigin,async()=>({
     token:(await current()).watchDeviceToken,deviceId,appVersionCode:config.versionCode,appVersion:watchAppVersion,
    }));
    api.setBlobTransport(v3.api.blobTransport);
    prefetchApi={lifetime,api};
    return api;
   };
   const books=new WatchV3Books(v3,request,cache,new WatchCloudCodec(ports.crypto,{require:requireCurrent}),deviceId,current,()=>{scheduler?.trigger('library');},()=>!!prefetchEligible(),backgroundApi);
   requireCurrent();
   return reader={scope,enableTransport,books,runtime:v3,deviceId,cache,cancelPending(){invalidation.close();for(const cancel of downloads)cancel();}};
  };
  let openingReader: {generation:number; task:ReturnType<typeof createReader>}|undefined;
  const localReader=()=>{
   const generation=accountGeneration;
   if(openingReader?.generation===generation)return openingReader.task;
   const task=createReader(generation).finally(()=>{
    if(openingReader?.task===task)openingReader=undefined;
   });
   openingReader={generation,task};
   return task;
  };
  const openReader=async()=>{
   const session=await localReader();
   session?.enableTransport();
   return session;
  };
  cleanups.push(bindNoteReader(async download=>(await (download?openReader():localReader()))?.runtime));
  cleanups.push(bindWatchV3Books(async()=> (await openReader())?.books),bindWrb3(async()=>{
   const session=await openReader();
   if(session)return {context:session.runtime.context,deviceId:session.deviceId,cache:session.cache};
  }));
  syncV2=watchSyncV2Product({enabled:SYNC_V2_PRODUCT.syncV2,drainOnStop:true,announced:async()=>!!syncV2Ready?.syncV2,install:installApplicationSyncV2Ui,open:async (lifetime,resumeOnly)=>{
   const v2Host=inheritSqlIdentity(cloudRunHost((async<T>(method:string,args:Record<string,unknown>)=>{
    const cleanup=['file.delete','file.closeText','secure.release','cloud.release','crypto.closeSealedGzip'].includes(method);
    if(!cleanup)guard.require();
    // Native cancellation for read/crypto/HTTP waits. SQL and secure mutations
    // settle under their original lease before another account can open.
    const operation=hostOperation<T>(method,args),off=method.startsWith('sql.')||method.startsWith('secure.')||cleanup?()=>{}:lifetime.onCancel(()=>operation.cancel());
    try{return await operation.result;}finally{off();}
   }),()=>v2Guard.require()),host);
   const ready=syncV2Ready,account=await summaryAccountStore.read();
   if(!ready||!account||account.userId!==ready.userId)throw Error('cloud_v2_start_unavailable');
   const {accountBoundCasHost}=await import('../sync-v2/product'),accountHost=accountBoundCasHost(v2Host,account,()=>summaryAccountStore.read());
   const transport=createCloudTransport(accountHost,v2Guard,{progress:()=>v2Progress,callTimeoutMs:45_000,reuseInputName:true}),tokens=new WatchTokenManager(summaryAccountStore,{backendBaseUrl:account.backendBaseUrl,transport:createCloudAccountTransport(rawAccountHost,()=>v2Guard.require(),{progress:()=>v2Progress,callTimeoutMs:45_000,reuseInputName:true})});
   let cachedSession:{account:Awaited<ReturnType<typeof tokens.freshAccount>>;at:number}|undefined;
   const offSession=summaryAccountStore.subscribe(()=>{cachedSession=undefined;});
   lifetime.onCancel(()=>{cachedSession=undefined;offSession();});
   const session=async()=>{
    const now=Date.now();
    if(cachedSession&&now-cachedSession.at<1000&&!cachedSession.account.needsRelogin&&(!cachedSession.account.tokenExpiresAtMillis||cachedSession.account.tokenExpiresAtMillis>now+90_000))return cachedSession.account;
    const current=await tokens.freshAccount();if(cloudAccountIdentity(current)!==cloudAccountIdentity(account))throw Error('cloud_account_busy');await summaryAccountStore.assertLibraryOwner(current);
    cachedSession={account:current,at:Date.now()};
    return current;
   };
   const {openApplicationSyncV2}=await import('../sync-v2/application-open');
   const trackV2=async<T>(work:()=>Promise<T>)=>{
    v2Progress=progress;
    try{return await work();}finally{v2Progress=undefined;}
   };
   const extendCloudChoiceBudget=(originals?:ReadonlyMap<string,{size:number}>)=>{
    if(!originals){v2Budget?.extendTo(CLOUD_CHOICE_BUDGET_MILLIS);return;}
    let bytes=0;
    for(const original of originals.values())bytes+=original.size;
    // Reserve time for local proof checks, one archive at a time, and byte verification.
    const estimate=CLOUD_CHOICE_BUDGET_MILLIS+originals.size*1000+Math.ceil(bytes/16384)*1000;
    const durationMillis=Math.max(CLOUD_CHOICE_RECOVERY_BUDGET_MILLIS,estimate);
    v2Budget?.extendRemaining(durationMillis);
    appLogger.i('CloudChoiceRecovery',JSON.stringify({event:'recovery-budget',rows:originals.size,durationMillis}));
   };
   const opened=await v2Exclusive(()=>trackV2(async()=>openApplicationSyncV2({resumeOnly,sync3Enabled:async()=>{const latest=await session();return (await requestWatchFeature(transport,account.backendBaseUrl.replace(/\/+$/,''),config.versionCode,latest.installId,'sync3_v1'))?.enabled===true;},progress:()=>v2Progress,remainingMillis:()=>v2Budget?.remainingMillis()??0,extendCloudChoiceBudget,lifetime,host:accountHost,cleanupHost:<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,transport,account,session,legacyDeviceId:ready.deviceId,keys:{verifiedFirstVersion:user=>user===ready.userId?heldFirstVersion():undefined,currentKeyVersion:async()=>Math.max(0,...heldKeys.keys()),accountKey:async(_u,v)=>{const key=heldKeys.get(v??Math.max(0,...heldKeys.keys()));return key?new Uint8Array(key):undefined;}},repository:await getLibrarySyncRepository(),prepareArchivedAsset:(key,archive)=>prepareArchivedNoteAsset(new NoteAssetFileIndex(projectionSql(accountHost)),fileChunks,key,archive,()=>v2Guard.require()),prepareArchivedBook:async(book,archive,native)=>{
    const books=(await getLibrarySyncRepository()).books;
    if(!books)throw Error('book_storage_unavailable');
    const check=()=>v2Guard.require(),work=bookFileWork(fileChunks,hostOperation,check);
    try{return await (native?prepareArchivedBook(books,work.files,book,archive,check,true):prepareArchivedBook(books,work.files,book,archive,check));}finally{work.stop();}
   },bodyInstall:work=>withAccountLease(host,async()=>{const current=await summaryAccountStore.read();if(cloudAccountIdentity(current)!==cloudAccountIdentity(account))throw Error('cloud_account_busy');await summaryAccountStore.assertLibraryOwner(current!);return work();}),allowBodies:async()=>{if(await handoff?.authorized(cloudAccountIdentity(account)))return true;const n=await accountHost<{active:boolean;validated:boolean;wifi:boolean;metered:boolean}>('discovery.networkSnapshot',{});return n.active&&n.validated&&n.wifi&&n.metered===false;},bootstrap:async()=>{await session();const latest=syncV2Ready;if(!latest||latest.userId!==account.userId||!latest.syncV2)throw Error('feature_disabled');return {accountId:(await import('../sync-v2/signing')).accountIdFromUserId(account.userId),syncV2:latest.syncV2,devices:latest.bootstrap.devices,libraryEpoch:latest.bootstrap.libraryEpoch,contentGeneration:latest.bootstrap.contentGeneration};}})));
   return opened?leasedSyncV2Session({...opened,sync:opened.sync?()=>trackV2(()=>opened.sync!()):undefined},v2Exclusive):null;
  }});
  const keysReady=SYNC_V2_PRODUCT.syncV2?async(event:NonNullable<typeof syncV2Ready>)=>{
   const expected=await summaryAccountStore.read();if(!expected||expected.userId!==event.userId)throw Error('cloud_operation_superseded');
   const captured=new Map<number,Uint8Array>();try{for(const c of event.bootstrap.keyCommitments){const key=await event.keys.accountKey(event.userId,c.keyVersion);if(key)captured.set(c.keyVersion,key);}const latest=await summaryAccountStore.read();if(disposed||cloudAccountIdentity(latest)!==cloudAccountIdentity(expected)){for(const key of captured.values())key.fill(0);return;}clearV2Keys();heldKeys=captured;syncV2Ready=event;}catch(error){for(const key of captured.values())key.fill(0);throw error;}
  }:undefined;
  const syncV2Round:NonNullable<import('./service').CloudSyncPorts['syncV2']>=async(scope=identity,migration)=>{
   const prepared=syncV2Ready;
   const account=await summaryAccountStore.read();
   const current=()=>!disposed&&scope===identity&&syncV2Ready===prepared;
   if(!prepared||!syncV2||!current()||cloudAccountIdentity(account)!==scope)return null;
   const key=JSON.stringify([scope,prepared.bootstrap.libraryEpoch,prepared.bootstrap.contentGeneration,Math.max(0,...heldKeys.keys())]);
   const resume=migration?.migrationState==='migrating';
   const result:import('../sync-v2/product-start').SyncV2RoundResult|null=resume
    ?(await syncV2.start(key,true)?{completionError:null}:null):await syncV2.sync(key);
   if(!current())throw Error('cloud_operation_superseded');
   if(!result)throw Error('cloud_v2_repo_missing');
   if(migration&&!result.chunked&&!result.completionError){
    const [level,conditions]=await Promise.all([host<number|null>('battery.percent',{}).catch(()=>null),host<{charging:boolean|null}>('content.conditions',{}).catch(()=>null)]);
    const power={charging:conditions?.charging===true,batteryPercent:level??0};
    const outcome=canMigrateOnWatch(power)&&current()?await syncV2.migrateV3(migration,power):'ineligible';
    if(!current())throw Error('cloud_operation_superseded');
    if(outcome==='active'||outcome==='already_active'){
     await syncV2.stop();
     scheduler?.trigger('library');
     return {...result,migrationOutcome:'activated'};
    }
    if(outcome==='needs_attention')return {...result,migrationOutcome:'needs_attention'};
    if(resume||outcome==='deferred'||outcome==='busy'||outcome==='backoff')return {...result,migrationOutcome:'waiting'};
   }
   return result;
  };
  function heldFirstVersion(){
   const first=syncV2Ready?.bootstrap.keyCommitments.find(c=>c.rotationProof===null);
   return first&&heldKeys.has(first.keyVersion)?first.keyVersion:undefined;
  }
  const v3HeadKey=(scope:string,deviceId:string,version:number)=>{
   if(disposed||scope!==identity||syncV2Ready?.deviceId!==deviceId)return;
   const key=heldKeys.get(version);
   if(key)return new Uint8Array(key);
  };
  runtime=createCloudRuntime(host,getLibrarySyncRepository,guard,summaryAccountStore,libraryChanged,execution,{progress,v3Heads:createV3HeadCache(),v3HeadKey,v3HeadFirstVersion:heldFirstVersion,onApprovalComplete:()=>scheduler?.approvalCompleted(),approver:(open,crypto)=>new CloudApproverController({open,crypto:createApproverCrypto(crypto)}),recordDiagnostic:value=>appLogger.i('CloudRecords',value),formatDiagnostic:value=>appLogger.i('CloudFormat',value),primaryV2:SYNC_V2_PRODUCT.syncV2,createSyncV3:createWatchSyncV3,tokenTransport:createCloudAccountTransport(rawAccountHost,()=>guard.require(),{progress:()=>progress}),keysReady,syncV2:syncV2Round});approvals=runtime.approvals;approver=runtime.approver;foreground();if(approver)cleanups.push(approver.subscribe(()=>{for(const fn of approverListeners)try{fn();}catch{}armApprover();}));cleanups.push(approvals.subscribe(()=>{notifyApproval();arm();}));
  const prefetchEligible = () => !disposed && accountReady && visibility.active &&
    !localTransferActivity.active && !playbackWork.active && runtime?.service.status.syncProtocol === 3 &&
    runtime.service.status.phase === 'complete' && runtime.service.status.member?.readable;
  let prefetchActive = false;
  let wasCatalogSyncActive = false;
  updatePrefetch = () => {
    const syncActive = catalogSyncActive();
    if (wasCatalogSyncActive && !syncActive) reader?.books.revalidateOfflineDownload();
    wasCatalogSyncActive = syncActive;
    const eligible = !!prefetchEligible();
    if (eligible === prefetchActive) return;
    prefetchActive = eligible;
    if (!eligible) { reader?.books.cancelPrefetch(); return; }
    void openReader().then(session => {
      if (session && session === reader && prefetchEligible()) return session.books.startPrefetch();
    }).catch(() => {});
  };
  cleanups.push(runtime.clearAdoptionScan,runtime.service.subscribe(updatePrefetch));
  let accountId='',accountScope='',accountRead=0;
  const pollEligible=()=>{
   const status=runtime!.service.status;
   if(!initialized||!cloudGate.allowed||!accountReady||!accountId||v2Writers||!scheduler?.headPollIdle||
     (!syncV2Ready?.syncV2&&status.syncProtocol!==3)||!heldKeys.size)return false;
   // Pending local work may be terminal for this attempt while the account
   // can still receive an independent head change.
   const canFollow=followsV2Head(status.v2Attention);
   return status.member?.readable===true&&status.phase!=='waiting-approval'&&!status.ownerChoiceRequired&&(status.retryable!==false||canFollow);
  };
  let pollWifi=false,pollNetworkRevision=0;
  const refreshPollNetwork=async()=>{
   const revision=++pollNetworkRevision;
   const network=await host<{active:boolean;validated:boolean;wifi:boolean;metered?:boolean}>('discovery.networkSnapshot',{}).catch(()=>undefined);
   if(disposed||revision!==pollNetworkRevision)return;
   const wifi=!!(network?.active&&network.validated&&network.wifi&&network.metered===false);
   if(wifi!==pollWifi){pollWifi=wifi;headPoll?.cadenceChanged();}
  };
  headPoll=new WatchHeadPoll({
   fastCadence:()=>pollWifi&&runtime!.service.status.syncProtocol===3,
   eligible:pollEligible,
   now:Date.now,
   delay:schedule,
   observeHead:head=>scheduler!.syncFromHead(head),
   onPolicyChanged:()=>scheduler?.headPolicyChanged(),
   async read(kind,lifetime){
    const ready=syncV2Ready,scope=identity;
    const check=()=>{
     guard.require();
     lifetime.require();
     if(!pollEligible()||syncV2Ready!==ready||identity!==scope)throw Error('head_poll_suspended');
    };
    check();
    const account=await summaryAccountStore.read();
    check();
    if(!account||cloudAccountIdentity(account)!==scope)return;
    const base=account.backendBaseUrl.replace(/\/+$/,'');
    const origin=syncV2Origin(base,{accountBaseUrl:base,allowLoopback:false});
    const transport=createCloudTransport(async<T>(method:string,args:Record<string,unknown>)=>{
     if(method!=='file.delete')check();
     const task=hostOperation<T>(method,args);
     const off=method==='http.download'?lifetime.onCancel(()=>task.cancel()):undefined;
     try{return await task.result;}finally{off?.();}
    },{require:check},{callTimeoutMs:10_000,maxResponseBytes:kind==='head'?16_384:262_144});
    if(kind==='config')return requestHeadPollConfig(transport,origin,config.versionCode,account.installId);
    // The writer lease keeps the head GET out of a WorkManager writer's round.
    // A foreground writer cancels this request and drains its cleanup first.
    if(!(await host<{acquired:boolean}>('cloud.acquire',{})).acquired)return;
    const head=async(token:string)=>{
     const upgrade={status:200,headers:{},body:utf8Encode(JSON.stringify({etag:'upgrade-required'}))};
     if(runtime!.service.status.syncProtocol!==3){
      const response=await requestAccountHead(transport,origin,token,ready!.deviceId);
      return response.status===426?upgrade:response;
     }
     try{
      const meta=await new SyncV3Http(transport,origin,async()=>({token,deviceId:ready!.deviceId,appVersionCode:config.versionCode,appVersion:watchAppVersion})).status();
      if(meta.accountId!==account.userId.toLowerCase())throw Error('cloud_account_busy');
      if(meta.blobTransport&&identity===scope){
       readerTransport={scope,caps:meta.blobTransport};
       if(reader?.scope===scope)reader.runtime.api.setBlobTransport(meta.blobTransport);
      }
      return {status:200,headers:{},body:utf8Encode(JSON.stringify({etag:JSON.stringify([meta.libraryId,meta.migrationState,meta.headSeq,meta.activeKeyVersion,meta.writable])})),
       v3Head:{status:meta,scope,deviceId:ready!.deviceId,observedAt:Date.now()}};
     }catch(error){
      const status=(error as {status?:number}).status;
      if(status===401)return {status,headers:{},body:new Uint8Array()};
      if(status===426)return upgrade;
      if(status===429)return {status,headers:{},body:utf8Encode(JSON.stringify({pollAfterMs:(error as {retryAfterMillis?:number}).retryAfterMillis}))};
      throw error;
     }
    };
    try{
     if(!account.needsRelogin&&!(account.tokenExpiresAtMillis>0&&account.tokenExpiresAtMillis<=Date.now())){
      const result=await head(account.watchDeviceToken);
      if(result.status!==401)return result;
     }
     // Once dispatched, rotation must settle under the account lease even if
     // the foreground ends. The next head GET still obeys the poll lifetime.
     const authTransport=createCloudTransport(
      <T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,
      cloudGate,{callTimeoutMs:10_000,maxResponseBytes:16_384});
     const tokens=new WatchTokenManager(summaryAccountStore,{backendBaseUrl:origin,appVersion:watchAppVersion,
      transport:authTransport});
     const refreshed=await tokens.refreshAccount(account,{beforeDispatch:check});
     check();
     return await head(refreshed.watchDeviceToken);
    }
    finally{await host('cloud.release',{});}
   },
  });
  scheduler=new WatchCloudScheduler({
   headPoll,
   prepare:()=>headPoll?.drainRead()?.then(()=>prepareAccount())??prepareAccount(),
   mayHavePendingIntent:()=>!accountReady||!!handoff?.state.mode,
   async sync(requestedManual,requestedMode,run){
    const scope=identity;
    if(!run.current||run.intent&&run.intent.scope!==scope)return false;
    const grant=await handoff?.authorized(scope);
    if(!run.current||identity!==scope||
      run.intent&&!sameManualIntent(grant,run.intent)||requestedManual&&!grant)return false;
    run.bindIntent(grant);
    // Approval retains the initial recent sync when no durable grant exists.
    const manual=!!grant||run.afterApproval,mode=grant?.mode??requestedMode;
    const outcome=await runtime!.service.syncNowResult(manual,mode,scope,run.note,run.head);
    // Report whether the writer finished for scheduling purposes. Only a
    // current writer may deliver its result or touch a grant.
    if(!run.current||identity!==scope)return false;
    run.publish(outcome);
    const success=outcome.ok;
    // The exact grant read by this run is the only record it can complete.
    try{
     if(success&&grant)await handoff?.completeExecuted(grant);
     if(!run.current||identity!==scope)return success;
     if(success&&approver?.active)void approver.poll();
     if(grant&&outcome.continuationReady)await handoff?.progress(grant);
     if(!run.current||identity!==scope)return success;
     if(runtime!.service.status.syncProtocol===3)await syncV2?.stop();
     if(runtime!.service.status.errorCode==='sync_upgrade_required'||outcome.retryable===false&&!syncV2Ready)await scheduler?.setUpgradeRequired(true);
     else if(success||outcome.continuationReady)await scheduler?.setUpgradeRequired(false);
     if(run.current&&identity===scope&&outcome.retryAtMillis)scheduler?.deferUntil(outcome.retryAtMillis,grant?.mode);
    }catch{appLogger.w('CloudSync','Foreground sync follow-up failed');}
    return success;
   },
   now:Date.now,
   delay:schedule,
   scheduleWorker:()=>host<void>('cloud.schedule',{}),cancelWorker:()=>host<void>('cloud.cancel',{}),
  },guard);
  const epochStore=cloudStatePort(host);
  handoff=new CloudManualHandoff(host,async()=>{const account=await summaryAccountStore.read();return account?cloudAccountIdentity(account):undefined;},{
   dispatch:(intent,restored,observe)=>scheduler!.manual(intent.mode,restored,intent,observe),
  },Date.now,async()=>{const account=await summaryAccountStore.read();if(!account)return;return epochStore.get(manualEpochKey(account));});
  cleanups.push(handoff.subscribe(()=>{for(const fn of handoffListeners)try{fn();}catch{}}));
  handoff.foregroundChanged(visibility.active);
  handoff.localTransferChanged(localTransferActivity.active);
  scheduler.hold(localTransferActivity.active||playbackWork.active);
  cleanups.push(connectCloudAccountStatus(()=>cloudGate.allowed&&!disposed?{...runtime!.service.status,accountId,accountScope,accountRevision:accountGeneration}:undefined),runtime.service.subscribe(notifyCloudAccountStatus));
  let accountInitialization:{generation:number;task:Promise<void>}|undefined;
  const initializeAccount=()=>{
   const generation=accountGeneration;
   if(accountInitialization?.generation===generation)return accountInitialization.task;
   const current=()=>!disposed&&generation===accountGeneration;
   const task=(async()=>{
    await syncV2?.stop();
    await headPoll?.drainRead();
    if(!current())return;
    await runtime!.inspectOwner();
    if(!current())return;
    await handoff?.restore(false);
    if(!current())return;
    accountReady=true;
    if(SYNC_V2_PRODUCT.syncV2&&uuidAccount.test(accountId))notifyLibraryChanged('remote');
   })().finally(()=>{
    if(accountInitialization?.task===task)accountInitialization=undefined;
   });
   accountInitialization={generation,task};
   return task;
  };
  const account=async(observed?:WatchAccountIdentity|null)=>{
   const read=++accountRead,state=observed===undefined?await summaryAccountStore.read():observed;
   const next=cloudAccountIdentity(state);
   if(disposed||read!==accountRead)return;
   const changed=next!==identity;
   if(changed){
    const hadBookShelf=accountReady&&SYNC_V2_PRODUCT.syncV2&&uuidAccount.test(accountId);
    accountGeneration=++nextAccountGeneration;
    accountReady=false;
    clearReader();
    scheduler?.fenceAccount();
    handoff?.accountChanged();
    identity=next;
    accountId=state?.userId??'';
    accountScope=JSON.stringify([state?.backendBaseUrl.replace(/\/+$/,''),state?.userId]);
    runtime!.clearAdoptionScan();
    runtime!.service.reset();
    approvals?.reset();approver?.reset();
    syncV2Ready=undefined;clearV2Keys();
    if(hadBookShelf)notifyLibraryChanged('remote');
   }
   const generation=accountGeneration;
   if(!changed){
    scheduler?.wakePending();
    if(!accountReady)await initializeAccount();
    return;
   }
   if(!accountReady)await initializeAccount();
   if(disposed||generation!==accountGeneration)return;
   scheduler?.scheduleAccount();
   if(visibility.active)void handoff?.restore().catch(()=>{});
  };
  prepareAccount=()=>{
   if(disposed)return false;
   if(accountReady)return true;
   return (accountGeneration?initializeAccount():account()).then(()=>accountReady);
  };
  cleanups.push(summaryAccountStore.subscribe(state=>{void account(state).catch(()=>{});}),subscribeLibraryMutations(kind=>{
   if(kind==='local-memo'&&accountId)scheduler?.noteSaved();
   else scheduler?.trigger('library');
  }),services.subscribeChannel(e=>{if(e.kind!=='notes'&&e.origin!=='remote')scheduler?.trigger('channel');}),onNetworkChange(()=>{void refreshPollNetwork();scheduler?.trigger("network");}),onLifecycleChange(state=>{foreground();if(state==='active')libraryChanged();}));
  let displayRevision=0;cleanups.push(displayPower.onChange(state=>{displayRevision++;visibility.display(state);updateVisibility();}));
  const revision=displayRevision,display=await displayPower.state();if(disposed)return;if(revision===displayRevision){visibility.display(display);updateVisibility();}
  await account().catch(()=>{});if(disposed)return;void refreshPollNetwork();initialized=true;scheduler.foreground(visibility.active);if(pageActive&&approver?.active)void approver.poll();await scheduler.start(true);
 })();void ready.catch(()=>{});
 return {ready,progress,observeProgress,get approvalState(){return approvals?.state??idleApproval();},get approverState(){return approver?.state??idleApprover();},async pollApprover(){await ready;return !disposed&&!!approver&&approver.poll();},async acceptApprover(id:string){await ready;return !disposed&&!!approver&&approver.accept(id);},async confirmApprover(match:boolean){return !disposed&&!!approver&&approver.confirm(match);},async cancelApprover(){return !disposed&&!!approver&&approver.cancel();},setApprovalForeground(active:boolean){const opened=active&&!pageActive;pageActive=active;foreground();if(opened&&approver?.active)void approver.poll();},async requestApproval(){await ready;return !disposed&&!!approvals&&approvals.request();},async confirmApproval(matches:boolean){return !disposed&&!!approvals&&approvals.confirmMatches(matches);},async cancelApproval(){return !disposed&&!!approvals&&approvals.cancel();},resetApproval(){approvals?.reset();approver?.reset();},notifyKeyDelivered(){if(disposed)return;if(scheduler){approvals?.reset();scheduler.approvalCompleted();return;}void ready.then(()=>{if(disposed)return;approvals?.reset();scheduler?.approvalCompleted();}).catch(()=>{});},async reregister(confirmed:boolean){
  await ready;
  if(disposed)throw Error('cloud_operation_superseded');
  if(!runtime)throw Error('cloud_sync_unavailable');
  const scope=identity,generation=accountGeneration;
  v2Writers++;
  headPoll?.update();
  try{
   await headPoll?.drainRead();
   if(disposed||generation!==accountGeneration)throw Error('cloud_operation_superseded');
   const result=await runtime.reregister(confirmed);
   if(disposed||generation!==accountGeneration)throw Error('cloud_operation_superseded');
   runtime.service.reset();
   void handoff?.manual('recent128',{scope}).catch(()=>{});
   return result;
  }finally{v2Writers--;headPoll?.update();}
 },async ownerResolved(scope:string){
  await ready;
  if(disposed||!runtime||identity!==scope)return;
  const generation=accountGeneration;
  v2Writers++;
  headPoll?.update();
  try{
   await headPoll?.drainRead();
   if(!disposed&&generation===accountGeneration){
    await runtime.inspectOwner();
    if(!disposed&&generation===accountGeneration)await scheduler?.setUpgradeRequired(false);
   }
  }finally{v2Writers--;headPoll?.update();}
 },get handoffState(){return handoff?.state??{phase:'idle' as const};},manual:async(mode:'all'|'recent128'='recent128',scope?:string,retry=false,generation?:number)=>{
  await ready;
  const expected=generation??(accountGeneration||undefined);
  const current=()=>!disposed&&(expected===undefined||expected===accountGeneration)&&(scope===undefined||scope===identity||!accountGeneration);
  if(!current())return;
  if(!accountReady&&!await prepareAccount())return;
  if(!current())return;
  let result:CloudSyncResult|undefined;
  const options={scope,observe:(outcome:CloudSyncResult)=>{result=outcome;}};
  if(retry)await handoff?.restore(true,options);
  else await handoff?.manual(mode,options);
  return result;
 },dispose(){
  handoff?.localTransferChanged(false);
  disposed=true;
  progress.reset();stopProgress?.();
  syncV2Ready=undefined;
  const stoppedV2=syncV2?.stop();
  handoff?.dispose();cancelPoll();cancelApproverPoll();approvals?.reset();approver?.reset();scheduler?.dispose();
  for(const off of cleanups)off();
  return {
   scheduling:Promise.allSettled(workerChanges),
   drained:Promise.allSettled([headPoll?.drainRead(), stoppedV2, drainV2(), ready, scheduler?.drain()]),
  };
 }};
}
const cloudMode = cloudModeLifecycle({
 teenMode: teenModeEnabled,
 start: () => { owner ??= start(); },
 stop: () => {
  const previous=owner;
  owner=undefined;
  return previous?.dispose()??{scheduling:Promise.resolve(),drained:Promise.resolve()};
 },
 cancelWorker: () => hostOperation<void>('cloud.cancel',{}).result,
});
export function startApplicationCloudSync(){cloudMode.start();return owner??{ready:Promise.resolve()};}
export function stopApplicationCloudSync(){cloudMode.stop();}
export function refreshApplicationCloudMode(){cloudMode.refresh();}
export function manualCloudSync(mode:'all'|'recent128'='recent128',scope?:string,retry=false,generation?:number){
 if(teenModeEnabled())return Promise.reject(Error(TEEN_CLOUD_DISABLED));
 cloudGate.require();return owner?.manual(mode,scope,retry,generation)??Promise.resolve(undefined);
}
export function notifyCloudKeyDelivered(){if(!cloudGate.allowed)return;owner?.notifyKeyDelivered();}
export const applicationCloudProgress:import('./sync-progress').SyncProgressPort={
 get snapshot(){return owner?.progress.snapshot;},
 subscribe(fn){
  progressListeners.add(fn);owner?.observeProgress();
  return ()=>{progressListeners.delete(fn);owner?.observeProgress();};
 },
};
export const applicationCloudApproval={get state(){return owner?.approvalState??idleApproval();},subscribe(fn:()=>void){approvalListeners.add(fn);return()=>{approvalListeners.delete(fn);};},request(){return owner?.requestApproval()??Promise.resolve(false);},confirmMatches(matches:boolean){return owner?.confirmApproval(matches)??Promise.resolve(false);},cancel(){return owner?.cancelApproval()??Promise.resolve(false);},setForeground(active:boolean){approvalPageActive=active;owner?.setApprovalForeground(active);}};
export const applicationCloudApprover={get state(){return owner?.approverState??idleApprover();},subscribe(fn:()=>void){approverListeners.add(fn);return()=>{approverListeners.delete(fn);};},poll(){return owner?.pollApprover()??Promise.resolve(false);},accept(requestId:string){return owner?.acceptApprover(requestId)??Promise.resolve(false);},confirm(match:boolean){return owner?.confirmApprover(match)??Promise.resolve(false);},cancel(){return owner?.cancelApprover()??Promise.resolve(false);},setForeground(active:boolean){applicationCloudApproval.setForeground(active);}};
/** Local confirmation is mandatory; a clear action must supply the complete local-library cleanup. */
export const applicationCloudActions={async logout(){owner?.resetApproval();await summaryAccountStore.clear();},async resolveOwner(choice:'clear'|'merge',confirmed:boolean,clearLocal?:()=>Promise<void>){if(teenModeEnabled())throw Error(TEEN_CLOUD_DISABLED);if(!confirmed)throw Error('explicit_owner_choice_required');const account=await summaryAccountStore.read();if(!account)throw Error('account_missing');await summaryAccountStore.resolveLibraryOwner(account,choice,clearLocal,true);const scope=cloudAccountIdentity(account);await owner?.ownerResolved(scope);void owner?.manual('recent128',scope).catch(()=>{});},async reregister(confirmed:boolean){
 if(!confirmed)throw Error('device_reregistration_requires_confirmation');
 if(teenModeEnabled())throw Error(TEEN_CLOUD_DISABLED);
 if(!owner)throw Error('cloud_sync_unavailable');
 return owner.reregister(true);
}};

/** UI hook: OS scheduling is best effort; queued does not claim worker completion. */
export const applicationCloudHandoff={subscribe(fn:()=>void){handoffListeners.add(fn);return()=>{handoffListeners.delete(fn);};},get state(){return owner?.handoffState??{phase:'idle' as const};},async workerState(){cloudGate.require();return hostOperation<{state:string}>('cloud.workState',{}).result;}};

/** Sync v2 UI port. Undefined until the runtime is wired (write gates closed today), so 云同步 shows no Sync v2 notices. */
const [syncV2Ui,setSyncV2Ui]=createSignal<import('../ui/sync-v2-view.ts').SyncV2UiPort>();
let syncV2OwnDeviceId:string|null=null;
/** Every snapshot refreshes the cached v2 signing deviceId (26.1 P6-7). */
export function installApplicationSyncV2Ui(port:import('../ui/sync-v2-view.ts').SyncV2UiPort|undefined){
 syncV2OwnDeviceId=null;
 if(!port){setSyncV2Ui(undefined);return;}
 const snapshot=port.snapshot.bind(port);
 const wrapped:typeof port=Object.assign(Object.create(port),{async snapshot(){
  const value=await snapshot();
  if(syncV2Ui()===wrapped)syncV2OwnDeviceId=value.ownDeviceId??null;
  return value;
 }});
 setSyncV2Ui(wrapped);
 if(wrapped.choiceSummary)void wrapped.choiceSummary().then(value=>{
  if(syncV2Ui()===wrapped)syncV2OwnDeviceId=value.ownDeviceId;
 }).catch(()=>{});
 else void wrapped.snapshot().catch(()=>{});
}
export function applicationSyncV2Ui(){return syncV2Ui();}
export function applicationSyncV2OwnDeviceId(){return syncV2OwnDeviceId;}
