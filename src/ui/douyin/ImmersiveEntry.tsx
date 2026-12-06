import {useNetworkRecovery,useCachedNetworkContent} from '../../network/context.ts';
import {benchmark} from '@podjs/framework/benchmark';
import {douyinBench} from '../../douyin/bench.ts';
import {observeDouyinAuth} from './auth-state.ts';
import * as hostServices from '@podjs/framework/services';
import {DOUYIN_NETWORK_TIMEOUT_MS} from '../../douyin/client.ts';
import {DOUYIN_AUTH403_MAX_COOLDOWN_MS} from '../../douyin/auth403.ts';
import {traceServiceWork} from "@podjs/framework/service-trace";
import { createSignal, createMemo, createEffect, untrack, onCleanup, Show } from "solid-js";
import { View, Text, Image } from "@pocketjs/framework/components";
import { getOps } from "@pocketjs/framework/host";
import { createGesture } from "@pocketjs/framework/gesture";
import type { DouyinScreenProps } from "./index.tsx";
import { isDouyinTemporaryFailure,isDouyinRetryableFailure,formatDouyinError } from "../../douyin/errors.ts";
import { appLogger } from "../../logs/app-logger.ts";
import type { DouyinItem } from "../../douyin/types.ts";
import { platformNoticeEntry } from "../PlatformNotice.tsx";
import { platformNotice } from "../../announcement/platform.ts";
import {lifecycle,onLifecycleChange} from '@podjs/framework/watch';
import {WatchProgressIndicator} from '../WatchProgressIndicator.tsx';

import {douyinEntryLayout,douyinEntrySubtitle,entrySubtitleLine,entryRectStyle,type DouyinEntryState} from './entry-layout.ts';

export const DOUYIN_ENTRY_SLOW_MS=1500;
export const DOUYIN_ENTRY_LOCAL_WAIT_MS=200;

/** Entry restores local data; only an explicit user action starts playback. */
function ImmersiveEntryImpl(props: DouyinScreenProps) {
 const network=useNetworkRecovery();
  const guestEntryMs=Date.now();
  traceServiceWork('douyin.entry.guest',()=>{},guestEntryMs);
  const [stockPending,setStockPending]=createSignal(!!props.restoreStock);
  let entrySeq=(props.active??true)?douyinBench.entry(props.client):0,lastActive=props.active??true;
  const [items,setItems]=createSignal<DouyinItem[]>([]),[busy,setBusy]=createSignal(false),[error,setError]=createSignal(""),[slow,setSlow]=createSignal(false);
  useCachedNetworkContent(()=>items().length>0);
  const auth=observeDouyinAuth(props.client),logged=()=>auth()==='logged-in';
  let cursor:string|null=null,hasMore=false,anchor:string|null=null,disposed=false,generation=0;
  const [opening,setOpening]=createSignal(false);
  let failures=0,refreshSeq=0,presentedRefresh=0;
  const finishRefresh=(failed=false,failure?:unknown)=>{if(refreshSeq){douyinBench.refreshDone(refreshSeq,failed,failure);presentedRefresh=refreshSeq;refreshSeq=0;}};
  let loadTimer:{cancel():void}|undefined;
  const [foreground,setForeground]=createSignal(lifecycle()==='active');
  onCleanup(onLifecycleChange(state=>setForeground(state==='active')));
  const active=()=>!disposed&&(props.active??true)&&foreground();
  let retryTimer:{cancel():void}|undefined,retry:{deadline:number;playback:boolean}|undefined;
  const stopRetryTimer=()=>{retryTimer?.cancel();retryTimer=undefined;};
  const cancelRetry=()=>{stopRetryTimer();retry=undefined;};
  let retryPlayback=false,playbackFailed=false;
  // The PodJS timer accepts at most two minutes. Only the final wake can retry.
  function armRetry(remaining?:number) {
    const task=retry;
    if(!task||retryTimer||!active())return;
    const wait=Math.max(0,Math.min(remaining??Infinity,task.deadline-Date.now()));
    const chunk=Math.min(120_000,Math.max(1,wait));
    const timer=hostServices.delay(chunk);retryTimer=timer;
    void timer.result.then(()=>{
      if(retryTimer!==timer||retry!==task||!active())return;
      retryTimer=undefined;
      if(wait>chunk){armRetry(wait-chunk);return;}
      retry=undefined;
      void (task.playback?enter('retry'):load(true));
    },()=>{if(retryTimer===timer)retryTimer=undefined;});
  }
  const scheduleRetry=(result:{code:import('../../douyin/types.ts').DouyinErrorCode;retryAfterMs?:number},current:()=>boolean)=>{
    if(!current()||!isDouyinRetryableFailure(result.code))return;
    setError(formatDouyinError(result.code));cancelRetry();
    const backoff=Math.min(30000,1000*2**Math.min(5,failures++));
    const wait=Number.isFinite(result.retryAfterMs)?Math.max(1000,Math.min(DOUYIN_AUTH403_MAX_COOLDOWN_MS,result.retryAfterMs!)):isDouyinTemporaryFailure(result.code)?Math.min(DOUYIN_AUTH403_MAX_COOLDOWN_MS,30000*2**Math.min(5,failures-1)):backoff;
    retry={deadline:Date.now()+wait,playback:retryPlayback};armRetry(wait);
  };
  const requireLogin=async(current:()=>boolean)=>{
    if(!current())return;cancelRetry();setItems([]);anchor=null;cursor=null;hasMore=false;setError(formatDouyinError('NOT_LOGGED_IN'));
    // Only the client may expire verified authentication. A screen never infers it.
  };
  const load=async(refresh=false,measureRefresh=false)=>{
    if(!active()||busy()||opening())return;
    cancelRetry();
    const own=++generation,authorization=props.client.playbackAuthorizationVersion();
    const current=()=>active()&&own===generation&&props.client.playbackAuthorizationVersion()===authorization;
    if(auth()==='logged-out')return;
    retryPlayback=false;
    if(measureRefresh){if(presentedRefresh)douyinBench.cancelPresented('refresh_done',presentedRefresh);presentedRefresh=0;refreshSeq=douyinBench.refreshStart();}
    setBusy(true);setError("");setSlow(false);
    // A slow notice is not a failed request. Keep the refresh pending until
    // its feed settles or the full operation exceeds the transport budget.
    const notice=hostServices.delay(DOUYIN_ENTRY_SLOW_MS);
    void notice.result.then(()=>{if(current())setSlow(true);},()=>{});
    let deadline:ReturnType<typeof hostServices.delay>|undefined;
    const timer={cancel(){notice.cancel();deadline?.cancel();}};loadTimer=timer;
    let sealLocal=()=>{},choseStock=false;
    try{
      if(!refresh){
        // Inventory and SQL snapshots do not depend on a cookie/secure-store
        // read. One blocked restore must not serialize the other local sources.
        let stockDecided=false,stockChosen=false,queueReady=false,networkPublished=false;
        sealLocal=()=>{networkPublished=true;};
        let cached:ReturnType<DouyinScreenProps['client']['freshPlaybackSnapshot']>|undefined;
        const publishCached=()=>{if(current()&&stockDecided&&!stockChosen&&!networkPublished&&cached?.items.length){setItems(cached.items);anchor=cached.anchorAwemeId;cursor=cached.cursor;hasMore=cached.hasMore;}};
        const restore=(kind:'feed'|'queue')=>traceServiceWork(kind==='queue'?'douyin.entry.restoreQueue':'douyin.entry.restoreFeed',()=>kind==='queue'?props.client.restorePlaybackQueue():props.client.restoreFeed()).then(snapshot=>{
          if(!current())return;
          const value=props.client.freshPlaybackSnapshot(snapshot);
          if(value.items.length&&(kind==='queue'||!queueReady)){if(kind==='queue')queueReady=true;cached=value;publishCached();}
        }).catch(()=>{});
        const queue=restore('queue'),feed=restore('feed');
        const localDeadline=hostServices.delay(DOUYIN_ENTRY_LOCAL_WAIT_MS);
        let stockSettled=false;
        const stockWork=Promise.resolve().then(()=>props.restoreStock?.()??[]).catch(()=>[]).then(value=>{stockSettled=true;return value;});
        const showStock=async(stock:DouyinItem[])=>{
          if(!current())return;
          stockChosen=true;choseStock=true;
          // A complete offline file is data availability, not playback intent.
          // Live-session lifecycle resume belongs to VideoPlayerScreen.
          setStockPending(false);setItems(stock);anchor=stock[0].awemeId;cursor=null;hasMore=true;
        };
        const stock=await Promise.race([stockWork,localDeadline.result.then(()=>[] as DouyinItem[])]);
        stockDecided=true;if(!current()){localDeadline.cancel();return;}
        appLogger.i('DouyinEntry',`local_restore stock=${stockSettled?'settled':'timeout'} count=${stock.length}`);
        if(stock.length){localDeadline.cancel();await showStock(stock);return;}
        if(!stockSettled)void stockWork.then(late=>{if(current()&&!opening()&&late.length)return showStock(late);}).catch(()=>{});
        setStockPending(false);
        publishCached();
        await Promise.race([Promise.all([feed,queue]),localDeadline.result]);localDeadline.cancel();if(!current())return;
        // Stop late disk replies overwriting a newer background feed result.
        // Fresh feed URLs are sufficient for entry and both prewarm neighbours.
        // Replenish expired queues from feed; never probe detail from the title page.
        if(items().length>=3&&hasMore&&!!cursor?.trim()){setError('');return;}
      }
      // Local playback can proceed during credential restore. Only the network
      // fallback waits for the shared cookie read and starts a feed deadline.
      if(!logged()&&!await props.client.isLoggedIn())return;
      if(!current()||choseStock)return;
      deadline=hostServices.delay(DOUYIN_NETWORK_TIMEOUT_MS);
      void deadline.result.then(()=>{if(current()&&!choseStock){setBusy(false);setSlow(false);setError('内容加载超时');finishRefresh(true,{code:'timeout'});}},()=>{});
      appLogger.d('DouyinEntry',`feed requested reason=${refresh?'refresh':'bootstrap'}`);
      const result=await traceServiceWork("douyin.entry.fetch",()=>network.result(()=>props.client.fetchFeedPage({count:16,publishBeforeSave:true}),()=>items().length>0));if(!current()||choseStock)return;
      if(result.ok){sealLocal();cancelRetry();setError('');failures=0;traceServiceWork("douyin.entry.feedResult",()=>{setItems(result.data.items);cursor=result.data.nextCursor;hasMore=result.data.hasMore;anchor=null;});}
      else{
        setError(formatDouyinError(result.code));
        scheduleRetry(result,current);
        if(result.code==='NOT_LOGGED_IN'){
          await requireLogin(current);
        }
      }
    }catch{if(current()&&!choseStock){setError(formatDouyinError('REQUEST_FAILED'));scheduleRetry({code:'REQUEST_FAILED'},current);}}
    finally{if(current())setStockPending(false);timer.cancel();if(loadTimer===timer)loadTimer=undefined;if(current()){setBusy(false);setSlow(false);finishRefresh(!!error());appLogger.d('DouyinEntry',`feed settled items=${items().length} login=${logged()?'present':'required'}`);}}
  };
  const enter=async(trigger:'user'|'retry'='user')=>{
    if(!active()||auth()==='unknown'&&!items().length)return;if(auth()==='logged-out'){douyinBench.loginTap(props.client,logged,()=>props.onNavigate({name:'login'}));return;}if(opening())return;
    if(!items().length){await load(true);return;}
    // Keep failures on this entry until a source opens. Cached navigation never
    // waits for the feed refresh; the controller returns closed retry metadata.
    const requested=props.route.name==='entry'?props.route.resumeAwemeId:undefined;
    const index=Math.max(0,items().findIndex(item=>item.awemeId===(requested??anchor))),item=items()[index];
    if(playbackFailed){entrySeq=douyinBench.entry(props.client);playbackFailed=false;}
    // Retry retains playback intent, but must not impersonate a fresh input.
    if(trigger==='user')benchmark.mark('startup_stage',entrySeq,{startup_stage:'play_tap'});
    generation++;loadTimer?.cancel();loadTimer=undefined;setBusy(false);
    cancelRetry();setError("");setOpening(true);retryPlayback=true;
    const revision=generation,current=()=>active()&&revision===generation;
    const authorization=props.client.playbackAuthorizationVersion();
    let handedOff=false;
    props.onPlay({item,playback:item,playlist:items(),cursor:cursor??undefined,hasMore,immersive:true,entrySeq,
      // The cover stops being active when its preview player opens. The exact
      // player/queue identity then guards late source completion in the route.
      isCurrent:()=>props.client.playbackAuthorizationVersion()===authorization&&(handedOff||current()),
      onSourcePublished:()=>{handedOff=true;},
      onFailure:failure=>{if(!current())return;setOpening(false);playbackFailed=true;douyinBench.entryError(entrySeq,failure);setError(formatDouyinError(failure.code));scheduleRetry(failure,current);},
    });
    props.onNavigate({name:"player",awemeId:item.awemeId});
  };
  const enterFromCover = async () => {
    const resume = props.resumePlayback;
    if (!resume || !logged()) return enter();
    if (!active() || opening()) return;
    const authorization = props.client.playbackAuthorizationVersion(), revision = generation;
    const current = () => active() && revision === generation && authorization === props.client.playbackAuthorizationVersion();
    setOpening(true);
    let restored = false;
    try {
      restored = await resume(current);
    } catch {
      if (current()) setError('无法恢复上次播放');
    } finally {
      if (current()) setOpening(false);
    }
    if (!restored && current()) await enter();
  };
  benchmark.mark('startup_stage',entrySeq,{startup_stage:'entry_mounted'});
  const preloadOwner={};
  createEffect(()=>{const list=items(),enabled=active();if(enabled&&logged()&&list.length)props.onPreloadWindow?.(preloadOwner,list,anchor,entrySeq);else props.onPreloadStop?.(preloadOwner);});
  onCleanup(()=>props.onPreloadStop?.(preloadOwner));
  // Local inventory and external intents only select an anchor. A tap/swipe
  // enters the player. Ignore legacy debugAutoEnterFlow, including in debug builds.
  createEffect(()=>{const enabled=props.active??true;if(auth()==='logged-out')setStockPending(false);if(enabled&&!lastActive)entrySeq=douyinBench.entry(props.client);lastActive=enabled;const code=auth()==='logged-out'?'needs_login':auth()==='logged-in'&&busy()&&!items().length?'refreshing':undefined;if(enabled&&code){douyinBench.presentEntry(props.client,entrySeq,code);onCleanup(()=>douyinBench.cancelPresented(code,entrySeq));}});
  const gesture=createGesture({region:{rect:()=>active()?{x:0,y:0,w:props.width,h:props.height}:null},axis:"y",panSlop:8,onPanEnd:c=>{if(c.dy< -30||c.dy< -12&&(c.vy??0)< -400)void enterFromCover();else if(c.dy>50)void load(true,true);}});
  // Back on the cover after the stream: a stale opening flag must never swallow the next enter.
  createEffect(()=>{if(props.route.name==='entry'&&(props.active??true))untrack(()=>setOpening(false));});
  createEffect(()=>{
    const routeActive=props.active??true,authenticated=auth()!=='logged-out',resumed=foreground();
    if(routeActive&&authenticated&&resumed){
      untrack(()=>{if(retry)armRetry();else void load();});
      return;
    }
    generation++;loadTimer?.cancel();loadTimer=undefined;
    if(routeActive&&authenticated)stopRetryTimer();else cancelRetry();
    if(refreshSeq||presentedRefresh)douyinBench.cancelPresented('refresh_done',refreshSeq||presentedRefresh);
    refreshSeq=0;presentedRefresh=0;setBusy(false);setOpening(false);
  });
  onCleanup(()=>{disposed=true;if(refreshSeq||presentedRefresh)douyinBench.cancelPresented('refresh_done',refreshSeq||presentedRefresh);generation++;loadTimer?.cancel();cancelRetry();gesture.dispose();});
  // Submit no guest scene while restoring: frame zero is the first page content.
  return <Show when={(props.active??true)&&!stockPending()}><ImmersiveEntryContent width={props.width} height={props.height}
   auth={auth()} hasItems={items().length>0 || logged() && !!props.resumePlayback} busy={busy()} slow={slow()} error={error()}
   onInfo={()=>props.onNavigate({name:"channel-info"})} onRetry={()=>void (retryPlayback?enter():load(true,true))} onEnter={()=>void enterFromCover()}/></Show>;
}

/** Presentation shared by the real entry and the offline screenshot fixture. */
export function ImmersiveEntryContent(props:DouyinEntryState&{
 width:number;height:number;showNotice?:boolean;onInfo:()=>void;onRetry:()=>void;onEnter:()=>void;
}) {
 const titleWidth=getOps().measureText("抖音",23);
 const noticeEntry=createMemo(()=>{
  const bounds=douyinEntryLayout(titleWidth,width=>platformNoticeEntry(width,platformNotice("抖音",true)).height,props.showNotice!==false);
  return {bounds,entry:bounds.notice?platformNoticeEntry(bounds.notice.width,platformNotice("抖音",true)):undefined};
 });
 const bounds=()=>noticeEntry().bounds;
 // Native origins offset the centre: -0.5 anchors the composition at its top-left.
 const scale=()=>Math.min(props.width,props.height)/233;
 const enabled=()=>props.auth!=='unknown'||props.hasItems;
 const subtitle=()=>douyinEntrySubtitle(props);
 const line=()=>entrySubtitleLine(subtitle(),bounds().subtitle.width,text=>getOps().measureText(text,0));
 return <View class="absolute inset-0 bg-black"><View class="absolute" style={{insetL:(props.width-233*scale())/2,insetT:(props.height-233*scale())/2,width:233,height:233,scale:scale(),originX:-0.5,originY:-0.5}}>
  <Show when={props.busy&&!props.error&&props.auth!=='logged-out'}><View class="absolute" style={{insetL:108.5,insetT:1,width:16,height:16}}><WatchProgressIndicator size={16} strokeWidth={2} color="#ffffff" active={()=>lifecycle()==='active'} accessibilityLabel="正在刷新抖音内容"/></View></Show>
  <View class="absolute active:scale-96" style={entryRectStyle(bounds().title)} onPress={props.onInfo} focusable accessibilityRole="button" accessibilityLabel="抖音频道信息">
   <Text class="absolute left-[0] top-[0] text-[21px] leading-[26] text-[#f5f5f5]">抖音</Text>
   <Image src="../assets/icons/info-hint.svg" class="absolute top-[3.4]" style={{insetL:titleWidth+7-3.6,width:19.2,height:19.2}}/>
  </View>
  <Text class="absolute text-xs leading-[14] text-center" style={{...entryRectStyle(bounds().subtitle),textColor:props.error?'#ff5a5f':'#b6b6b6'}} accessibilityLabel={subtitle()}>{line()}</Text>
  <Show when={bounds().notice}><View class="absolute" style={entryRectStyle(bounds().notice!)}>{noticeEntry().entry?.render()}</View></Show>
  <Show when={props.error}><View class="absolute rounded-[18] items-center justify-center bg-[#2a2a2a] active:scale-96" style={entryRectStyle(bounds().retry)} onPress={props.onRetry} focusable accessibilityRole="button" accessibilityLabel="重试"><Text class="text-sm text-[#f5f5f5]">重试</Text></View></Show>
  <View class="absolute w-[72] h-[50] rounded-full items-center justify-center active:scale-96" style={entryRectStyle(bounds().arrow)} onPress={enabled()?props.onEnter:undefined} focusable={enabled()} accessibilityRole="button" accessibilityLabel={!enabled()?"正在读取登录状态…":props.auth==='logged-out'?"登录":props.hasItems?"向上进入视频流":"刷新抖音内容"}>
   <View class={props.auth==='logged-out'?"w-[50] h-[50] rounded-full items-center justify-center bg-[#fe2c55]":"w-[44] h-[44] rounded-full items-center justify-center"} style={props.auth==='logged-out'?undefined:{bgColor:"#2a2a2aeb"}}><Show when={props.auth==='logged-in'||props.auth==='unknown'&&props.hasItems} fallback={<Text class="text-base font-bold text-white">{props.auth==='unknown'?"…":"登录"}</Text>}><Image src="../assets/icons/arrow-upward.svg" class="w-[16] h-[16]"/></Show></View>
  </View>
 </View></View>;
}

export function ImmersiveEntry(props:Parameters<typeof ImmersiveEntryImpl>[0]) {return traceServiceWork("navigation.ImmersiveEntry",()=>ImmersiveEntryImpl(props));}
