import {douyinCacheUnavailable,directDouyinMediaUrl} from './cache-availability.ts';
import {douyinPrestoreConfig} from './prestore-policy.ts';
import {PlaybackCache,playbackPayloadBytes} from './cache-budget.ts';
import {douyinMediaExpiry,douyinPlaybackAddresses} from './media-expiry.ts';
import {douyinPlaybackMirrors} from './playback-mirrors.ts';
import {preserveSelectedDouyinItem,videoOptEnabled,takeVideoResolution,registerVideoResolution} from '../media/video-opt.ts';
import {kv} from '@podjs/framework/watch';
import {memoryPressureLevel,onMemoryTrim,processMemoryBudgetBytes} from '@podjs/framework/memory';
import {video} from '@podjs/framework/services';
import {DouyinPrefetchResults,type PrefetchFailure,type PrefetchBinding} from './prefetch-results.ts';
import type {MediaPrefetchResult} from '@podjs/framework/media-prefix-cache';
import {traceDouyinVariants} from './playback-diagnostics.ts';
import {mediaPrefixCache,localMediaStore} from '@podjs/framework/media-prefix-cache';
import {discovery,onNetworkChange} from '@podjs/framework/services';
import {managedCache} from '../cache/host.ts';
import {appLogger} from '../logs/app-logger.ts';
import type {DouyinClient} from './client.ts';
import type {DouyinItem} from './types.ts';
import {douyinPreloadAllowed} from './preload.ts';
import {DOUYIN_PROXY,douyinProxyWindow,douyinPrefetchBytes,douyinPreviewBytes} from './proxy-policy.ts';
import {DOUYIN_MAX_SHORT_EDGE,douyinPlaybackAudio,selectPreferredDouyinVariant} from './playback-selector.ts';
import {withoutDouyinSource} from './playback-ingress.ts';

export interface DouyinPrefetchHooks {
 isForeground(id:string):boolean;
 sourceRefreshed(id:string,previousUri:string,item:DouyinItem,uri:string,headers:Record<string,string>):void|Promise<void>;
 rejectSource?(binding:PrefetchBinding):boolean|Promise<boolean>;
 quarantine(id:string,failure:PrefetchFailure):boolean|Promise<boolean>;
}
type PlaybackBinding={url:string;item:DouyinItem};
type ReloadPublication={
 validateFallback:(binding:PlaybackBinding)=>void;
 publish:(binding:PlaybackBinding)=>void;
 retire:(reason:Error)=>void;
};
type ReloadBinding=PlaybackBinding&{commit:(publication:ReloadPublication)=>Promise<void>;discard:()=>Promise<void>;settled:Promise<void>};
type RegisteredBinding={uri:string;playUrl:string;mirrors:string[];audioUrl?:string;authorization:number;headersKey:string;expires:number};

type PreloadClient=Pick<DouyinClient,'resolvePlayback'|'buildPlaybackHeaders'>&
 Partial<Pick<DouyinClient,'playbackAuthorizationVersion'|'removePlaybackSource'|'subscribeAuth'|'resetPrefetchFailures'>>;

/** Business window/consent only. Range transport, storage bounds and cancellation live in PodJS. */
export function createHostDouyinPreload(client:PreloadClient,stock?:import('./stock.ts').DouyinStockService) {
 let owner:unknown,plan:{items:readonly DouyinItem[];anchor?:string;mode:'active'|'entry';hooks?:DouyinPrefetchHooks}|undefined;
 type Target={uri:string;prefetchBytes:number;captureBytes:number;itemToken:string;generation:number;preStore?:boolean};
 const published=new Map<string,Target>();
 let trafficStoppedUntil=0;let generation=0,lastAllowed:boolean|undefined,unsubscribe:(()=>void)|undefined,networkGeneration=0;
 let unsubscribeMemory:(()=>void)|undefined,trimmedGeneration=-1;
 let saved:PrefetchFailure[]=[];try{const value=kv.get<unknown>('watchrss.douyin.prefetch-failures');if(Array.isArray(value))saved=value;}catch{}
 const results=new DouyinPrefetchResults(Date.now,saved);let resultOff:(()=>void)|undefined,token=0;
 const foreground=(id:string)=>plan?.hooks?.isForeground(id)??(plan?.mode==='active'&&plan.anchor===id);
 const sources=new PlaybackCache<string,DouyinItem>(2*1024*1024,16,(item,key)=>playbackPayloadBytes(item)+key.length*2);
 const registered=new PlaybackCache<string,RegisteredBinding>(2*1024*1024,DOUYIN_PROXY.entryLimit,value=>2*(value.uri.length+value.playUrl.length+(value.audioUrl?.length??0)+value.headersKey.length+value.mirrors.reduce((n,url)=>n+url.length,0)));
 const remember=(uri:string,item:DouyinItem)=>{if(sources.get(uri)!==item)sources.set(uri,item);return uri;};
 const bluetoothOwners=new Set<unknown>();
 let ownerHeaders:{owner:unknown;authorization:number;value:Promise<Record<string,string>>}|undefined;
 const headersForOwner=()=>{const authorization=client.playbackAuthorizationVersion?.()??0;if(ownerHeaders&&ownerHeaders.owner===owner&&ownerHeaders.authorization===authorization)return ownerHeaders.value;
  const record={owner,authorization,value:client.buildPlaybackHeaders()};ownerHeaders=record;void record.value.catch(()=>{if(ownerHeaders===record)ownerHeaders=undefined;});return record.value;};
 let migration:Promise<void>|undefined,migrating=false;
 const cleanupOldFiles=()=>migration??=(async()=>{
  const before=await managedCache.stats();const bytes=before.bucketBytes['douyin-preload'];
  if(!(bytes>0))return;
  migrating=true;try{await managedCache.clearBucket('douyin-preload');}finally{migrating=false;}
  appLogger.i('DouyinProxy',`oldWholeFilesRemoved bytes=${bytes}`);
 })().catch(()=>{appLogger.w('DouyinProxy','legacy cache cleanup failed; playback continues');});
 const stats=async()=>{const s=await mediaPrefixCache.stats().result;appLogger.i('DouyinProxy',`cache files=${s.files} bytes=${s.bytes} downloadedBytes=${s.downloadedBytes} cacheReadBytes=${s.cacheReadBytes} networkReadBytes=${s.networkReadBytes} maxBytes=${s.maxBytes}`);return s;};
 // Only share the in-flight bridge read. Every later window rechecks the
 // network; Bluetooth consent belongs to the current route, not the snapshot.
 let networkRead:ReturnType<typeof discovery.networkSnapshot>|undefined;
 const allowed=async()=>{
  const pending=networkRead??=discovery.networkSnapshot();
  try{return douyinPreloadAllowed(await pending,bluetoothOwners.has(owner));}
  finally{if(networkRead===pending)networkRead=undefined;}
 };
 const playbackLookup=async(id:string)=>{
  if(!stock?.playbackReady)return stock?.lookup(id);
  const ready=await stock.playbackReady(id);
  if(ready?.item)remember(ready.uri,ready.item);
  return ready?.uri;
 };
 const optionalCache=async<T>(work:()=>Promise<T>):Promise<T|undefined>=>{try{return await work();}catch(error){if(!douyinCacheUnavailable(error))throw error;appLogger.w('DouyinProxy','optional cache unavailable');return undefined;}};
 const pending=new Map<string,Promise<void>>();
 const forget=(id:string,uri:string)=>{
  sources.delete(uri);
  if(registered.get(id)?.uri===uri)registered.delete(id);
  if(published.get(id)?.uri===uri)published.delete(id);
 };
 const releaseBinding=async(uri:string)=>{
  try{await mediaPrefixCache.remove(uri).result;}
  catch{appLogger.w('DouyinProxy','cache binding release failed');}
 };
 const publishBinding=(binding:PlaybackBinding,record:RegisteredBinding)=>{
  const {url,item}=binding;
  registered.delete(item.awemeId);registered.set(item.awemeId,record);
  registerVideoResolution(url,takeVideoResolution(item.playUrl,'douyin'));
  remember(url,item);
 };
 const stageBinding=(binding:PlaybackBinding,current:()=>boolean,authorization:number,previousUri:string|undefined,previous?:RegisteredBinding,record?:RegisteredBinding,stageId?:string):ReloadBinding=>{
  const id=binding.item.awemeId;
  const authorized=()=>authorization===(client.playbackAuthorizationVersion?.()??0);
  let open=true,finish!:()=>void;
  const settled=new Promise<void>(resolve=>finish=resolve);
  const discardStage=async()=>{
   if(!stageId)return;
   try{await mediaPrefixCache.discard(stageId).result;}
   catch{appLogger.w('DouyinProxy','cache stage discard failed');}
  };
  return {...binding,settled,
   async commit(publication){
    if(!open||!current()||!authorized())throw cancelled();
    let accepted=binding,acceptedRecord=record;
    let nativeCommitted=false;
    if(stageId){
     try{await mediaPrefixCache.commit(stageId).result;nativeCommitted=true;}
     catch(error){
      if(!current()||!authorized())throw cancelled();
      const direct=directBinding(binding.item,error,true);
      if(!direct)throw error;
      publication.validateFallback(direct);
      accepted=direct;
      acceptedRecord=undefined;
     }
    }
    const selected=current(),sameAuthorization=authorized();
    if(!nativeCommitted&&(!selected||!sameAuthorization))throw cancelled();
    open=false;
    try{
     const old=new Set([previousUri,previous?.uri].filter((uri):uri is string=>
       !!uri&&uri!==accepted.url&&uri.startsWith('podjs-media-cache:')));
     for(const uri of old)forget(id,uri);
     if(!sameAuthorization){
      const reason=cancelled();
      forget(id,accepted.url);
      // The host already retired the predecessor. Retire its guest references
      // and revoke this unpublished URI while the registration lane is held.
      try{publication.retire(reason);}
      finally{await mediaPrefixCache.remove(accepted.url).result;}
      throw reason;
     }
     if(acceptedRecord)publishBinding(accepted,acceptedRecord);
     else remember(accepted.url,accepted.item);
     // A successful host receipt has already retired the old URI. Publish
     // before releasing the per-item registration lane, even after cancellation.
     publication.publish(accepted);
     if(!acceptedRecord){
      // A direct fallback has no staged native entry to replace its old URI.
      for(const uri of old)await releaseBinding(uri);
     }
    }finally{
     if(stageId&&!acceptedRecord)await discardStage();
     finish();
    }
   },
   async discard(){
    if(!open)return;
    open=false;
    try{await discardStage();}finally{finish();}
   },
  };
 };
 const directBinding=(item:DouyinItem,error:unknown,reload=false):PlaybackBinding|undefined=>{
  const {audioUrl,expiresAtMs,directExpiresAtMs}=douyinPlaybackAddresses(item);
  const rejectedCacheDeadline=(error as {code?:string}|undefined)?.code==='source_expired'&&
   (expiresAtMs??Infinity)<=Date.now();
  if((douyinCacheUnavailable(error)||rejectedCacheDeadline)&&directDouyinMediaUrl(item.playUrl)&&
     (!audioUrl||directDouyinMediaUrl(audioUrl))&&(reload||directExpiresAtMs===undefined||Date.now()<directExpiresAtMs)){
   appLogger.w('DouyinProxy','cache registration unavailable; using authorized media source');
   return {url:item.playUrl,item};
  }
 };
 const sameMirrors=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((url,i)=>url===b[i]);
 const register=(item:DouyinItem,headers:Record<string,string>,current:()=>boolean=()=>true,speculative=false,reload?:{previousUri?:string})=>{
  const id=item.awemeId,prior=pending.get(id);
  const work=(async():Promise<PlaybackBinding|ReloadBinding|undefined>=>{
   if(prior)await prior.catch(()=>{});
   if(!current())return;
   const selected=preserveSelectedDouyinItem(item);
   if(!selected.playUrl)return;
   const {audioUrl,mirrors,expiresAtMs}=douyinPlaybackAddresses(selected);
   if(!reload&&expiresAtMs!==undefined&&expiresAtMs<=Date.now()){
    throw Object.assign(new Error('播放地址已过期'),{code:'source_expired'});
   }
   const authorization=client.playbackAuthorizationVersion?.()??0,headersKey=JSON.stringify(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]).sort()),previous=registered.get(id);
   if(previous&&previous.authorization===authorization&&previous.headersKey===headersKey&&Date.now()<previous.expires){
    if(previous.playUrl===selected.playUrl&&previous.audioUrl===audioUrl&&sameMirrors(previous.mirrors,mirrors)){
     const binding={url:previous.uri,item:selected};
     if(reload)return stageBinding(binding,current,authorization,reload.previousUri,previous,previous);
     remember(binding.url,selected);
     return binding;
    }
    if(speculative){
     // Changing the preferred tier for a future prepare cannot revoke a valid
     // capability that a current or warming player may already be reading.
     const variant=selected.variants?.find(v=>v.playUrl===previous.playUrl);
     if(variant&&selectPreferredDouyinVariant([variant])){
      const existing={...selected,playUrl:previous.playUrl};
      if(previous.audioUrl===douyinPlaybackAudio(existing)&&sameMirrors(previous.mirrors,douyinPlaybackMirrors(existing)))return {url:remember(previous.uri,existing),item:existing};
     }
    }
   }
   const expires=Math.min(expiresAtMs??Infinity,...[selected.playUrl,...mirrors].map(url=>douyinMediaExpiry(url,Date.now())));
   let uri:string,stageId:string|undefined;
   try{
    if(reload){
     const replacesUri=reload.previousUri?.startsWith('podjs-media-cache:')?reload.previousUri:previous?.uri??'';
     ({uri,stageId}=await mediaPrefixCache.stage(id,selected.playUrl,headers,false,mirrors,expiresAtMs,audioUrl,DOUYIN_MAX_SHORT_EDGE,replacesUri).result);
    }else{
     ({uri}=await mediaPrefixCache.register(id,selected.playUrl,headers,false,mirrors,expiresAtMs,audioUrl,DOUYIN_MAX_SHORT_EDGE,previous?.uri??'').result);
    }
   }catch(error){
    const direct=reload&&current()?directBinding(selected,error,true):undefined;
    if(direct)return stageBinding(direct,current,authorization,reload?.previousUri,previous);
    throw error;
   }
   const binding={url:uri,item:selected};
   const record={uri,playUrl:selected.playUrl,audioUrl,mirrors,authorization,headersKey,expires};
   if(reload){
    const candidate=stageBinding(binding,current,authorization,reload.previousUri,previous,record,stageId);
    if(current())return candidate;
    await candidate.discard();
    return;
   }
   if(previous&&previous.uri!==uri)forget(id,previous.uri);
   // Register is idempotent. A late reply can name the capability an active
   // player already holds. Only explicit invalidation may revoke that URI.
   if(!current())return;
   publishBinding(binding,record);
   return binding;
  })();
  const completion=work.then(binding=>binding&&'settled' in binding?binding.settled:undefined);
  pending.set(id,completion);
  void completion.finally(()=>{if(pending.get(id)===completion)pending.delete(id);}).catch(()=>{});
  return work;
 };
 const run=async(own:number,observed?:boolean):Promise<void>=>{
  if(!plan)return;
  const epoch=networkGeneration;
  const enabled=Date.now()>=trafficStoppedUntil&&(observed??await allowed());
  if(own!==generation)return;
  if(epoch!==networkGeneration)return run(own);
  lastAllowed=enabled;
  if(!enabled){published.clear();await mediaPrefixCache.window([]).result;return;}
  const cfg=douyinPrestoreConfig(kv.get('watchrss.douyin.prestore.v1'));
  await cleanupOldFiles();if(own!==generation||!plan)return;
  results.begin();const mode=plan.mode;
  const pressured=processMemoryBudgetBytes()>0&&memoryPressureLevel()>=2;
  const limit=videoOptEnabled('traffic')?2:pressured?(mode==='active'?3:2):undefined;
  const targets=douyinProxyWindow(plan.items,plan.anchor,mode,cfg.enabled?cfg.ahead:DOUYIN_PROXY.prefetchCount).slice(0,limit);
  const headers=await headersForOwner();if(own!==generation)return;
  // Foreground resolution stays independent: one rejected neighbour cannot block its prepare.
  const prepared=new Map<string,{target:Target;url:string;mirror?:string}>();
  let lastWindow:[string,Target][]|undefined,lastBitrate:number|undefined;
  const publish=async(foregroundBitrate:number)=>{
   const next:[string,Target][]=[];
   for(const {awemeId} of targets){
    const target=prepared.get(awemeId)?.target??published.get(awemeId);
    if(target)next.push([awemeId,target]);
   }
   const previous=lastWindow;
   if(previous&&lastBitrate===foregroundBitrate&&previous.length===next.length&&next.every(([,target],i)=>target===previous[i]![1]))return;
   await mediaPrefixCache.window(next.map(([,target])=>target),foregroundBitrate).result;
   if(own===generation){
    published.clear();for(const [id,target] of next)published.set(id,target);
    lastWindow=next;lastBitrate=foregroundBitrate;
   }
  };
  let foregroundBitrate=mode==='active'?selectPreferredDouyinVariant(targets[0]?.variants??[])?.bitrate??0:0;
  const prepareTarget=(item:DouyinItem,uri:string,stocked=false)=>{
   const id=item.awemeId,bitrate=(item.variants??[]).find(v=>v.playUrl===item.playUrl)?.bitrate??0;
   const prefetchBytes=stocked||mode==='active'&&id===plan?.anchor?0:douyinPrefetchBytes(undefined,item.durationMs,0,bitrate);
   const captureBytes=douyinPreviewBytes(undefined,item.durationMs,bitrate);
   const registration=registered.get(id);
   const url=registration?.uri===uri?registration.playUrl:item.playUrl;
   const mirror=registration?.uri===uri?registration.mirrors[0]:undefined;
   const prior=prepared.get(id);
   // Native results carry this token. Keep it until the source or byte policy changes.
   if(prior&&prior.target.uri===uri&&prior.url===url&&prior.mirror===mirror&&
      prior.target.prefetchBytes===prefetchBytes&&prior.target.captureBytes===captureBytes)return false;
   const itemToken=`p${++token}`;
   results.bind({id,itemToken,generation:own,uri,url,mirror});
   prepared.set(id,{url,mirror,target:{uri,itemToken,generation:own,preStore:cfg.enabled,prefetchBytes,captureBytes}});
   return true;
  };
  // A reverse gesture can return to a decoded source outside the last window.
  // Publish known, still-authorized registrations before serial stock/resolution
  // awaits. Native can reload its disk pixels while those unrelated reads wait.
  // The registration index covers the bounded proxy window within its byte budget.
  const authorization=client.playbackAuthorizationVersion?.()??0,headersKey=JSON.stringify(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]).sort());
  for(const item of targets){
   const known=registered.get(item.awemeId),selected=preserveSelectedDouyinItem(item);
   if(known&&known.authorization===authorization&&known.headersKey===headersKey&&known.playUrl===selected.playUrl&&known.audioUrl===douyinPlaybackAudio(selected)&&sameMirrors(known.mirrors,douyinPlaybackMirrors(selected))&&Date.now()<known.expires)
    prepareTarget(selected,known.uri);
  }
  if(prepared.size)await publish(foregroundBitrate);
  if(own!==generation)return;
  const complete=stock?.completeIds?await optionalCache(()=>stock.completeIds!())??new Set<string>():undefined;
  if(own!==generation)return;
  const center=Math.max(0,plan!.items.findIndex(value=>value.awemeId===plan!.anchor));
  const previousIds=new Set(mode==='active'?plan!.items.slice(Math.max(0,center-DOUYIN_PROXY.backwardCount),center).map(item=>item.awemeId):[]);
  let unpublished=0;
  for(const [order,item] of targets.entries()){
   if(own!==generation)return;
   // Backward entries register existing sources only. They never request detail.
   const backward=previousIds.has(item.awemeId);
   const stocked=complete?undefined:await playbackLookup(item.awemeId);if(own!==generation)return;
   if(complete?.has(item.awemeId)||stocked?.startsWith('file:')){
    prepared.delete(item.awemeId);published.delete(item.awemeId);continue;
   }
   // Background expiry never triggers a feed request. Foreground resolution owns bootstrap refresh.
   if(!stocked&&douyinMediaExpiry(preserveSelectedDouyinItem(item).playUrl,Date.now())<=Date.now())continue;
   const result=stocked||backward?{ok:true as const,data:item}:await client.resolvePlayback(item.awemeId,{prefetch:true,feedItem:item,allowDetail:false});if(own!==generation)return;
   if(!result.ok){published.delete(item.awemeId);prepared.delete(item.awemeId);appLogger.i('DouyinProxy',`resolve failed category=${result.code}`);continue;}
   const uri=stocked??(await register(result.data,headers,()=>own===generation,true))?.url;if(own!==generation)return;if(!uri)continue;
   const source=sources.get(uri)??result.data;
   if(mode==='active'&&item.awemeId===plan?.anchor)foregroundBitrate=(source.variants??[]).find(v=>v.playUrl===source.playUrl)?.bitrate??0;
   if(prepareTarget(source,uri,!!stocked))unpublished++;
   // Keep the near handoff immediate. Distant speculative registrations can
   // share a native window replacement, including its eligibility checks.
   if((order<4&&unpublished>0)||unpublished>=6||lastBitrate!==foregroundBitrate){
    await publish(foregroundBitrate);unpublished=0;
   }
  }
  if(own===generation){await publish(foregroundBitrate);stock?.offer?.(targets,plan?.anchor);await stats();}
 };
 const consume=async(event:MediaPrefetchResult)=>{
  if(event.httpStatus===403||event.httpStatus===429){trafficStoppedUntil=Date.now()+30_000;stock?.suspend?.();stop();return;}
  const action=results.result(event,foreground);
  if(action?.historyChanged)try{kv.set('watchrss.douyin.prefetch-failures',results.snapshot());}catch{}
  if(!action||action.action==='none')return;
  const {binding}=action,own=generation,currentPlan=plan;if(!currentPlan)return;
  if(action.action==='rejectSource'){
   if(binding.generation!==own)return;
   forget(binding.id,binding.uri);
   if(await currentPlan.hooks?.rejectSource?.(binding))return;
   const item=currentPlan.items.find(value=>value.awemeId===binding.id);
   const next=item&&withoutDouyinSource(item,binding.url);
   if(own!==generation||plan!==currentPlan)return;
   await client.removePlaybackSource?.(binding.id,binding.url);
   if(own!==generation||plan!==currentPlan)return;
   currentPlan.items=currentPlan.items.flatMap(value=>value.awemeId!==binding.id?[value]:next?[next]:[]);
   await run(++generation);
   return;
  }
  if(action.action==='refresh'){
   const item=currentPlan.items.find(value=>value.awemeId===binding.id);if(!item)return;
   const fresh=await client.resolvePlayback(binding.id,{forceRefresh:true,prefetch:!foreground(binding.id),feedItem:item,allowDetail:false});
   if(own!==generation||plan!==currentPlan||!results.current(binding)||!fresh.ok)return;
   const headers=await headersForOwner(),uri=(await register(fresh.data,headers,()=>own===generation&&plan===currentPlan&&results.current(binding)))?.url;
   if(!uri||own!==generation||plan!==currentPlan||!results.current(binding))return;
   currentPlan.items=currentPlan.items.map(item=>item.awemeId===binding.id?fresh.data:item);
   await currentPlan.hooks?.sourceRefreshed(binding.id,binding.uri,fresh.data,uri,headers);
   if(own===generation&&plan===currentPlan)await run(++generation);
  }else if(!foreground(binding.id)){
   const failure=results.snapshot().find(value=>value.id===binding.id)!;
   const removed=await currentPlan.hooks?.quarantine(binding.id,failure);
   if(own!==generation||plan!==currentPlan||foreground(binding.id)||!removed)return;
   currentPlan.items=currentPlan.items.filter(item=>item.awemeId!==binding.id);await run(++generation);
  }
 };
 const trimMemory=(level:number)=>{
  if(level<3||!plan||trimmedGeneration===generation)return;
  const anchor=plan.mode==='active'?plan.anchor:undefined;
  const current=anchor===undefined?undefined:published.get(anchor);
  trimmedGeneration=++generation;results.begin();published.clear();
  for(const [uri,item] of sources)if(item.awemeId!==anchor)sources.delete(uri);
  for(const key of registered.keys())if(key!==anchor)registered.delete(key);
  if(anchor!==undefined&&current)published.set(anchor,current);
  stock?.suspend?.();
  // Keep the current registration and its native reader. Reclaim speculative
  // work and guest metadata without deleting offline stock or changing consent.
  void mediaPrefixCache.window(current?[current]:[]).result.catch(()=>{});
 };
 const stop=(expected?:unknown)=>{
  if(expected!==undefined){bluetoothOwners.delete(expected);if(expected!==owner)return;}else bluetoothOwners.clear();
  unsubscribeMemory?.();unsubscribeMemory=undefined;
  stock?.suspend?.();sources.clear();registered.clear();published.clear();results.begin();resultOff?.();resultOff=undefined;generation++;networkGeneration++;networkRead=undefined;lastAllowed=undefined;ownerHeaders=undefined;owner=undefined;plan=undefined;unsubscribe?.();unsubscribe=undefined;
  void mediaPrefixCache.window([]).result.catch(()=>{});
 };
 const networkChanged=()=>{
  const op=++networkGeneration;networkRead=undefined;
  // Connectivity listeners may report loss and replacement in one turn.
  void Promise.resolve().then(async()=>{
   if(op!==networkGeneration||!plan)return;
   const value=await allowed();
   if(op!==networkGeneration||!plan||value===lastAllowed)return;
   void run(++generation,value).catch(()=>appLogger.w('DouyinProxy','window failed'));
  }).catch(()=>{});
 };
 managedCache.registerProducer('douyin-preload',{pins:()=>new Set<string>(),async clear(){if(migrating)return;trafficStoppedUntil=0;stop();await mediaPrefixCache.clear().result;await video.clearFrames?.();kv.delete?.('watchrss.douyin.prefetch-failures');stock?.clear();}});
 client.subscribeAuth?.(state=>{if(state!=='logged-in'){trafficStoppedUntil=0;stop();}});
 const cancelled=()=>Object.assign(new Error('播放来源已更换'),{code:'CANCELLED'});
 const playbackBinding=async(item:DouyinItem,headers:Record<string,string>,current:()=>boolean,speculative=false,reload?:{previousUri?:string}):Promise<PlaybackBinding|ReloadBinding>=>{
  try{
   const binding=await register(item,headers,current,speculative,reload);
   if(!current()){
    if(binding&&'discard' in binding)await binding.discard();
    throw cancelled();
   }
   if(!binding)throw Object.assign(new Error('没有可用的视频播放流'),{code:'UNSUPPORTED'});
   return binding;
  }catch(error){
   if(!current())throw cancelled();
   const direct=!reload?directBinding(preserveSelectedDouyinItem(item),error):undefined;
   if(direct){remember(direct.url,direct.item);return direct;}
   throw error;
  }
 };
 const playbackResolved=async(item:DouyinItem,headers:Record<string,string>,current:()=>boolean,speculative=false)=>
  (await playbackBinding(item,headers,current,speculative)).url;
 return {
  // A proxy is not a complete local file; queue resolution must continue enforcing URL TTL.
  capabilities:()=>({coverCache:true,actualFrame:true,prefixBytes:true,completeVideo:true}),
  async restoreFrame(item:DouyinItem,headers:Record<string,string>){return video.restoreFrame(`douyin:${item.awemeId}`,{url:preserveSelectedDouyinItem(item).playUrl,headers,maxVideoShortEdge:DOUYIN_MAX_SHORT_EDGE});},
  async readySource(item:DouyinItem,headers?:Record<string,string>){return optionalCache(async()=>{
   const ready=stock?.playbackReady?await stock.playbackReady(item.awemeId,headers):await stock?.ready?.(item.awemeId,headers);if(!ready)return undefined;
   const frame=ready.frame??await video.restoreFrame(`douyin:${item.awemeId}`,{url:ready.uri,maxVideoShortEdge:DOUYIN_MAX_SHORT_EDGE});
   return frame.available?{item:ready.item??item,url:remember(ready.uri,ready.item??item),previewFrame:{entryId:item.awemeId,frame}}:undefined;
  });},
  async previewFrame(item:DouyinItem,localUrl?:string){return optionalCache(async()=>{const uri=localUrl??await playbackLookup(item.awemeId);if(!uri)return undefined;const frame=await video.restoreFrame(`douyin:${item.awemeId}`,{url:uri,maxVideoShortEdge:DOUYIN_MAX_SHORT_EDGE});return frame.available?{entryId:item.awemeId,frame}:undefined;});},
  failures:()=>results.snapshot(),
  sourceFor:(uri:string)=>sources.get(uri),
  lookup:async(id:string):Promise<string|undefined>=>optionalCache(()=>playbackLookup(id)),
  playbackResolved,
  async playbackForReload(item:DouyinItem,headers:Record<string,string>,current:()=>boolean,previousUri?:string):Promise<ReloadBinding>{
   const binding=await playbackBinding(item,headers,current,false,{previousUri});
   if(!('commit' in binding))throw cancelled();
   return binding;
  },
  async playback(item:DouyinItem,headers:Record<string,string>,intent:'playback'|'prewarm'='playback'){
   const windowItem=()=>plan?.items.find(value=>value.awemeId===item.awemeId);
   const initial=windowItem(),current=()=>{const latest=windowItem();return latest===initial||!latest||latest.playUrl===initial?.playUrl;};
   const local=await optionalCache(()=>playbackLookup(item.awemeId));
   if(!current())throw cancelled();
   if(local)return sources.has(local)?local:remember(local,item);
   await cleanupOldFiles();
   const resolved=await client.resolvePlayback(item.awemeId,{feedItem:item,allowDetail:false});
   if(!current())throw cancelled();
   if(!resolved.ok){appLogger.i('DouyinProxy',`foreground resolve failed category=${resolved.code}`);throw Object.assign(new Error(resolved.message),{code:resolved.code,retryAfterMs:resolved.retryAfterMs});}
   traceDouyinVariants(resolved.data,'foreground',resolved.source==='feed-cache'?'feed-cache':'network');
   return playbackResolved(resolved.data,headers,current,intent==='prewarm');
  },
  forgetSource:forget,
  async invalidate(id:string){
   // Recovery owns one item. Revoking every registration also invalidates the
   // already prepared neighbour that the next gesture is about to promote.
   await pending.get(id)?.catch(()=>{});
   const uris=new Set<string>(),known=registered.get(id);
   if(known)uris.add(known.uri);
   for(const [uri,item]of sources)if(item.awemeId===id){sources.delete(uri);if(uri.startsWith('podjs-media-cache:'))uris.add(uri);}
   registered.delete(id);published.delete(id);
   for(const uri of uris)await mediaPrefixCache.remove(uri).result;
  },stop,stats,
  allowBluetooth(value:boolean,expected:unknown){if(bluetoothOwners.has(expected)===value)return;if(value)bluetoothOwners.add(expected);else bluetoothOwners.delete(expected);if(expected===owner)networkChanged();},
  start(next:unknown,items:readonly DouyinItem[],anchor:string|undefined,mode:'active'|'entry',hooks?:DouyinPrefetchHooks){
   if(next!==owner){networkGeneration++;networkRead=undefined;published.clear();client.resetPrefetchFailures?.();results.begin(true);unsubscribe?.();unsubscribe=undefined;lastAllowed=undefined;}owner=next;plan={items,anchor,mode,hooks};
   unsubscribeMemory??=onMemoryTrim(30,trimMemory);
   resultOff??=mediaPrefixCache.onResult?.(event=>{void consume(event).catch(()=>appLogger.w('DouyinProxy','prefetch result handling failed'));});
   unsubscribe??=onNetworkChange(networkChanged,networkChanged);void run(++generation).catch(()=>appLogger.w('DouyinProxy','window failed'));
  },
 };
}
