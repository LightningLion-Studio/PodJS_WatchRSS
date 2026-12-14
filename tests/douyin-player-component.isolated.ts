let compactTick:(v:any)=>void=()=>{};
let jankStateChanged:(v:any)=>void=()=>{};
import { afterEach, expect, mock, test } from 'bun:test';
import { plugin } from 'bun';
import { createRequire } from 'node:module';
import { createComponent, createMemo, createRenderEffect, createRoot, createSignal, getListener, mergeProps, batch, For, type JSX } from 'solid-js';
import { dispatchMemoryPressure } from '@podjs/framework/memory';
import type { InternetStatus } from '../src/onboarding/state.ts';
import type { DouyinItem } from '../src/douyin/types.ts';
import { DouyinClient } from '../src/douyin/client.ts';
import type { DouyinScreenProps } from '../src/ui/douyin/index.tsx';
import type { Channel } from '../src/ui/service.ts';
import type { RouteEntry } from '../src/ui/routes/types.ts';
import type { PlaybackSource, VideoPlayerHandle } from '../src/ui/VideoPlayerScreen.tsx';
const require=createRequire(import.meta.url),{transformSync}=require('@babel/core');
plugin({name:'d2-player-solid',setup(builder){builder.onLoad({filter:/\/ui\/(?:VideoPlayerScreen|HomeScreen|douyin\/ImmersiveEntry|routes\/(?:home|media))\.tsx$/},async args=>({contents:transformSync(await Bun.file(args.path).text(),{filename:args.path,babelrc:false,configFile:false,presets:[[require('babel-preset-solid'),{generate:'universal',moduleName:'@pocketjs/framework/renderer'}],[require('@babel/preset-typescript'),{isTSX:true,allExtensions:true}]]}).code,loader:'js'}));}});
type Node={kind:string;props:Record<string,any>};
const element=(kind:string,props:Node['props']):Node=>({kind,props});
mock.module('@pocketjs/framework/renderer',()=>({createComponent,mergeProps,memo:createMemo,effect:createRenderEffect}));
let spinnerMounts=0;mock.module('@pocketjs/framework/components',()=>({View:(p:any)=>element('View',p),Text:(p:any)=>element('Text',p),Image:(p:any)=>{if(p.src?.includes('player-loading'))spinnerMounts++;return element('Image',p);}}));
const gestures:any[]=[];
const contact=(value:Record<string,unknown>={})=>({id:1,surface:'primary',x:100,y:100,startX:100,startY:100,dx:0,dy:0,fdx:0,fdy:0,vx:0,vy:0,downFrame:0,frames:0,...value});
mock.module('@pocketjs/framework/gesture',()=>({createGesture:(options:any)=>{
 // The real recognizer always supplies a full contact, including on cancel.
 // Preserve option getters while filling the older body-test shorthand.
 const handle=Object.create(options);
 for(const key of ['onDown','onMove','onUp','onCancel','onTap','onLongPress','onPanStart','onPanMove','onPanEnd'])if(options[key])handle[key]=(c?:Record<string,unknown>)=>options[key](contact({frames:key==='onPanEnd'?6:0,...c}));
 gestures.push(handle);return {dispose(){}};
}}));
let trackTimeWidths=false,timeWidthReads=0;
mock.module('@pocketjs/framework/host',()=>({getHost:()=>({}),hostViewport:()=>null,getOps:()=>({measureText:(text:string,slot:number)=>{
 if(trackTimeWidths&&slot===19)timeWidthReads++;
 return text.length*8;
}})}));
let occludingHit:any=null;
mock.module('@pocketjs/framework/input',()=>({hitNode:()=>null,resolveTouchHit:()=>occludingHit,pressNode(){}}));
const frames:Array<()=>void>=[];mock.module('@pocketjs/framework/lifecycle',()=>({onFrame(fn:()=>void){frames.push(fn);}}));
mock.module('../src/ui/RemoteImage.tsx',()=>({RemoteImage:(props:any)=>element('Poster',props)}));
mock.module('../src/logs/app-logger.ts',()=>({appLogger:{d(){},i(){},w(){},e(){}}}));
const frameEvents=new Set<(value:any)=>void>();
let sessionPrepareError:unknown;
let pressureLimit:number|undefined;
let replacementPrepareGate:Promise<void>|undefined;
const sessionCalls:any[]=[];const sessionStates=new Map<string,any>();
const sessionValue=(id:string)=>sessionStates.get(id)??{...state("ready"),sessionId:id};
const sessionPort={
 prepare:(options:any)=>{expect(options.respectSilentMode).toBe(true);if(options.prewarm&&pressureLimit)decoderLimit=pressureLimit;sessionCalls.push({method:"prepare",...options});const value={...state(options.prewarm?"prewarmed":options.autoplay?"playing":"ready"),sessionId:options.sessionId,hasRenderedFirstFrame:!options.keyframeOnly,hasCachedFirstFrame:options.keyframeOnly===true,presented:!options.prewarm};sessionStates.set(options.sessionId,value);return {result:options.prewarm&&sessionPrepareError?Promise.reject(sessionPrepareError):(!options.prewarm&&sessionCalls.filter(c=>c.method==="prepare"&&!c.prewarm).length>1&&replacementPrepareGate?replacementPrepareGate.then(()=>value):Promise.resolve(value)),cancel(){}};},
 play:async(id:string)=>{const v={...sessionValue(id),state:"playing"};sessionStates.set(id,v);return v;},
 retire:async(id:string)=>{const v={...sessionValue(id),state:"prewarmed",muted:true};sessionStates.set(id,v);return v;},
 pause:async(id:string)=>{const v={...sessionValue(id),state:"paused"};sessionStates.set(id,v);return v;},
 state:async(id:string)=>sessionValue(id),setTransform:async(id:string)=>sessionValue(id),setBounds:async(id:string)=>sessionValue(id),setLoop:async(id:string)=>sessionValue(id),
 promote:async(id:string,options:any)=>{sessionCalls.push({method:"promote",id,...options});const old=sessionValue(options.replaceSessionId);sessionStates.set(options.replaceSessionId,{...old,state:"prewarmed",muted:true});const v={...sessionValue(id),state:"playing",presented:true};sessionStates.set(id,v);return v;},
 transition:async(options:any)=>{sessionCalls.push({method:"transition",...options});return {...options,composited:true};},
 release:async()=>{sessionReleases++;return {released:true};}
};
let sessionsCapable=false,decoderLimit=1,independentKeyframes=false,lifecycleState='active';const lifecycleListeners=new Set<(value:string)=>void>();
mock.module('@podjs/framework/watch',()=>({bindRoundVideoVolume:()=>()=>{},kv:{get:()=>undefined,set(){}},hasCapability:()=>sessionsCapable,lifecycle:()=>lifecycleState,onLifecycleChange:(listener:(value:string)=>void)=>{lifecycleListeners.add(listener);return()=>lifecycleListeners.delete(listener);},normalizedRelativeAxisStep:(n:number)=>Math.sign(n)}));
let debugAllowed=false,diagnosticBindings=0,diagnosticDisposals=0,diagnosticReader:(()=>Promise<unknown>)|undefined;
mock.module('../src/debug/douyin-host.ts',()=>({douyinDebug:{get allowed(){return debugAllowed;},playbackUrl:(_id:string,url:string)=>url,bindSessions(reader:()=>Promise<unknown>){diagnosticBindings++;diagnosticReader=reader;return ()=>{diagnosticDisposals++;};}}}));
let network:(s:InternetStatus)=>void=()=>{},initial:InternetStatus='available';
mock.module('../src/onboarding/network-host.ts',()=>({observeHostInternet:(fn:typeof network)=>{network=fn;fn(initial);return()=>{};}}));
let prepares:any[]=[],plays=0,retries=0,failures=0,nextError:unknown,current:any;
let heldPrepare:Promise<any>|undefined;
let retires=0;let pauses=0,legacyStops=0,sessionReleases=0;const boundsCalls:any[]=[];
let ticks:(()=>void)[]=[];
const state=(name:string)=>({ok:true,state:name,positionMs:321,durationMs:1000,width:100,height:100,volume:.2,volumeMax:15,hasRenderedFirstFrame:name==='ready'||name==='playing'});
let captured=0,sampled=0;mock.module('@podjs/framework/render-checkpoint',()=>({renderCheckpoint:()=>++sampled}));
const defaultMusicVolume = async () => ({ min: 0, max: 15, current: 3, fixed: false });
const defaultSetMusicVolume = async (index: number) => ({ ...await defaultMusicVolume(), current: index });
let readMusicVolume = defaultMusicVolume, setMusicVolume = defaultSetMusicVolume;
const video={captureBackdrop:async()=>{},captureFrame:async()=>{captured++;return {available:true};},retire:async()=>{retires++;return current=state("paused");},prepare:(options:any)=>{expect(options.respectSilentMode).toBe(true);prepares.push(options);const error=nextError;nextError=undefined;const held=heldPrepare;heldPrepare=undefined;return {result:error?Promise.reject(error):held??Promise.resolve(current=state('ready')),cancel(){}};},
 play:async()=>{plays++;return current=state('playing');},pause:async()=>{pauses++;return current=state('paused');},state:async()=>current,seek:async()=>current,stop:async()=>{legacyStops++;current=state('stopped');},setBounds:async(b:any)=>{boundsCalls.push(b);},setTransform:async()=>{},setVolume:async(target:number)=>({...current,volume:target}),setLoop:async()=>current};
const sessionFacade=Object.fromEntries(Object.keys(sessionPort).map(method=>[method,(...args:any[])=>(sessionPort as any)[method](...args)]));
mock.module('@podjs/framework/services',()=>({video,mediaVolume:{state:()=>readMusicVolume(),setIndex:(index:number)=>setMusicVolume(index)},onNetworkChange:()=>()=>{},onVideoProgress:(fn:any)=>{compactTick=fn;return ()=>{if(compactTick===fn)compactTick=()=>{};};},onVideoAudioChanged:()=>()=>{},onVideoStateChanged:(fn:any)=>{jankStateChanged=fn;return()=>{if(jankStateChanged===fn)jankStateChanged=()=>{};};},onVideoFirstFrame:(fn:any)=>{frameEvents.add(fn);return()=>frameEvents.delete(fn);},videoSessions:sessionFacade,hostOperation:(method:string)=>{if(method==='runtime.afterPaint')return {result:Promise.resolve({committed:true}),cancel(){}};if(method!=='video.session.capabilities')throw Error('unexpected session operation');return {result:Promise.resolve({decoderLimit,maxSessions:independentKeyframes?3:decoderLimit,independentKeyframes,surfacePromotion:true,verticalTransition:true}),cancel(){}};},delay:()=>{let release!:()=>void;const result=new Promise<void>(resolve=>release=resolve);ticks.push(release);return{result,cancel(){ticks=ticks.filter(t=>t!==release);}};}}));
const {VideoPlayerScreen}=await import('../src/ui/VideoPlayerScreen.tsx');
const stops:(()=>void)[]=[];afterEach(()=>{stops.splice(0).forEach(stop=>stop());ticks=[];frames.length=0;sessionPrepareError=undefined;replacementPrepareGate=undefined;sessionsCapable=false;decoderLimit=1;independentKeyframes=false;lifecycleState='active';});
let deliveredNativeState:any;
const flush=async()=>{if(current!==deliveredNativeState){deliveredNativeState=current;jankStateChanged(current);}for(let n=0;n<30;n++)await Promise.resolve();};
function nodes(value:any):Node[]{if(typeof value==='function')return nodes(value());if(Array.isArray(value))return value.flatMap(nodes);if(!value||typeof value!=='object'||!('props'in value))return[];return[value,...nodes(value.props.children)];}
function mount(status:InternetStatus,url='https://video/current',immersive=false,platform:'douyin'|'bili'='douyin',recoveryDeadlineMs?:number){
 initial=status;prepares=[];plays=0;retries=0;failures=0;ticks=[];current=state('idle');
 const activeEvents:Array<{source:string|undefined;active:boolean}>=[];
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform,url,title:'current',immersive,recoveryDeadlineMs},width:233,height:233,active:true,offset:0,round:true,onRetry:async()=>{retries++;},onPlaybackFailure:()=>{failures++;},onPlaybackActiveChanged:(source,active)=>activeEvents.push({source,active})});});
 return {activeEvents,text:()=>nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join('\n'),press:(label:string)=>{const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Text'&&c.props.children===label));expect(button).toBeDefined();button!.props.onPress();}};
}
test('D2 offline status alone permits native prepare and cached playback',async()=>{
 const f=mount('unavailable');await flush();expect(prepares).toHaveLength(1);expect(plays).toBe(1);
 network('available');network('unavailable');await flush();expect(f.text()).not.toContain('未检测到可用互联网');expect(plays).toBe(1);expect(retries).toBe(0);
});
test('D2 Bluetooth permits playback and preserves a user pause',async()=>{
 const f=mount('bluetooth');await flush();expect(prepares).toHaveLength(1);expect(plays).toBe(1);expect(f.text()).not.toContain('继续');
 current=state('paused');jankStateChanged(current);await flush();network('bluetooth');await flush();
 expect(prepares).toHaveLength(1);expect(plays).toBe(1);expect(retries).toBe(0);
});
test('D2 typed network prepare error with available WiFi keeps original error and manual retry',async()=>{
 nextError={code:'network_error'};const f=mount('available');await flush();expect(f.text()).toContain('播放失败');expect(f.text()).not.toContain('请连接 WiFi 或移动网络');expect(failures).toBe(0);
 f.press('重试');await flush();expect(prepares).toHaveLength(2);expect(prepares[1].url).toBe('https://video/current');expect(retries).toBe(0);expect(plays).toBe(1);
});
test('D2 terminal network failure with available WiFi preserves the selected source',async()=>{
 const f=mount('available');await flush();current={...state('error'),errorCode:'network_error'};jankStateChanged(current);await flush();expect(f.text()).toContain('播放失败');expect(f.text()).not.toContain('未检测到可用互联网');expect(failures).toBe(0);
 f.press('重试');await flush();expect(prepares).toHaveLength(2);expect(retries).toBe(0);
});
test('D2 local video remains playable while offline',async()=>{
 const f=mount('unavailable','file:///cache/video.mp4');await flush();expect(prepares).toHaveLength(1);expect(plays).toBe(1);expect(f.text()).not.toContain('未检测到可用互联网');
});

test('Bili network prepare failure waits for manual retry without invalidating the source',async()=>{
 nextError={code:'network_error'};const f=mount('available','https://video/current',false,'bili');await flush();
 expect(failures).toBe(0);expect(prepares).toHaveLength(1);expect(f.text()).toContain('播放失败');
 f.press('重试');await flush();expect(retries).toBe(1);expect(failures).toBe(0);
});
test('Bili terminal network failure preserves source while actual source failure advances recovery',async()=>{
 const f=mount('available','https://video/current',false,'bili');await flush();
 current={...state('error'),errorCode:'network_error'};jankStateChanged(current);await flush();expect(failures).toBe(0);
 f.press('重试');await flush();expect(retries).toBe(1);
 stops.pop()!();nextError={code:'prepare_failed'};mount('available','https://video/current',false,'bili');await flush();expect(failures).toBe(1);
});

test('D2 immersive paused and buffering frames remain intact across status-only route changes',async()=>{
 const f=mount('available','https://video/current',true);await flush();
 expect(f.activeEvents.at(-1)).toEqual({source:'douyin',active:true});
 current={...state('paused'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();network('unavailable');await flush();
 expect(f.text()).not.toContain('未检测到可用互联网');expect(plays).toBe(1);expect(f.activeEvents.at(-1)?.active).toBe(false);
 network('available');await flush();current={...state('buffering'),hasRenderedFirstFrame:true};jankStateChanged(current);await flush();
 network('unavailable');await flush();expect(current.state).toBe('buffering');expect(plays).toBe(1);
 network('available');await flush();expect(plays).toBe(1);expect(prepares).toHaveLength(1);expect(retries).toBe(0);expect(pauses).toBe(0);
 stops.pop()!();expect(f.activeEvents.at(-1)).toEqual({source:undefined,active:false});
});

test('DBG2 slot diagnostics bind only active debug immersive ownership and dispose with the screen',async()=>{
 debugAllowed=false;diagnosticBindings=0;diagnosticDisposals=0;mount('available','https://video/current',true);await flush();expect(diagnosticBindings).toBe(0);stops.pop()!();
 debugAllowed=true;mount('available','https://video/current',false);await flush();expect(diagnosticBindings).toBe(0);stops.pop()!();
 mount('available','https://video/current',true);await flush();expect(diagnosticBindings).toBe(1);expect(await diagnosticReader!()).toBeUndefined();stops.pop()!();expect(diagnosticDisposals).toBe(1);debugAllowed=false;
});

test('legacy one-decoder drag never waits on unresolved adjacent playback and hides old frame through READY',async()=>{
 initial='available';prepares=[];gestures.length=0;boundsCalls.length=0;pauses=0;ticks=[];
 const now=Date.now;let time=1000;Date.now=()=>time;
 try {
  const a={platform:'douyin' as const,immersive:true,awemeId:'a',url:'managed-cache/douyin-preload/a.mp4',posterUrl:'https://cover/a',title:'a'},b={...a,awemeId:'b',url:'managed-cache/douyin-preload/b.mp4',posterUrl:'https://cover/b',title:'b'};
  let setSource!:(source:typeof a)=>void,adjacentCalls=0,moveStarted=false,releaseMove!:()=>void;const moveGate=new Promise<void>(resolve=>releaseMove=resolve);
  const root=createRoot(stop=>{stops.push(stop);const [source,set]=createSignal(a);setSource=set;return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true,onAdjacentPoster:()=>b.posterUrl,onPrepareAdjacent:()=>{adjacentCalls++;return new Promise(()=>{});},onNext:async()=>{moveStarted=true;await moveGate;setSource(b);}});});
  await flush();const surface=gestures[0];surface.onPanStart({dy:-1});surface.onPanMove({dy:-110});await flush();
  expect(pauses).toBe(0);expect(boundsCalls.at(-1).translateY).toBe(-110);expect(adjacentCalls).toBe(1);
  surface.onPanEnd({vy:-2});await flush();
  for(let i=0;i<15&&!moveStarted;i++){time+=60;const pending=ticks.splice(0);pending.forEach(t=>t());await flush();}
  expect(moveStarted).toBe(true);expect(prepares).toHaveLength(1);expect(boundsCalls.at(-1).visible).toBe(false);
  expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
  releaseMove();await flush();expect(prepares).toHaveLength(2);expect(prepares[1].bounds).toMatchObject({visible:true,translateY:0});
  // Native video calls are ordered: once the new prepare is queued the surface stays transparent until its own first frame, so handoff ends here.
  expect(boundsCalls.at(-1).visible).toBe(true);
  current={...state('playing'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();
  expect(boundsCalls.at(-1).visible).toBe(true);expect(boundsCalls.at(-1).translateY).toBe(0);
 } finally {Date.now=now;}
});

test('immersive legacy never substitutes a cover while waiting for its decoded frame',async()=>{
 const source={platform:'douyin' as const,immersive:true,awemeId:'c',url:'https://video/c',posterUrl:'https://cover/c',title:'c'};
 let settle!:(value:any)=>void;heldPrepare=new Promise(resolve=>settle=resolve);current=state('buffering');
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true});});
 await flush();const posters=()=>nodes(root).filter(n=>n.kind==='Poster').length;
 expect(posters()).toBe(0);ticks.splice(0).forEach(t=>t());await flush();expect(posters()).toBe(0);
 current={...state('buffering'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();
 expect(posters()).toBe(0);settle(current=state('ready'));await flush();expect(posters()).toBe(0);
});

for(const direction of ['up','down'] as const)test(`legacy ${direction} 403 pauses the selected video, removes the adjacent poster and offers explicit retry`,async()=>{
 initial='available';prepares=[];gestures.length=0;boundsCalls.length=0;pauses=0;ticks=[];
 const now=Date.now;let time=1000;Date.now=()=>time;
 try{
  let attempts=0;const move=async()=>{attempts++;throw Error('HTTP 403');};
  const source={platform:'douyin' as const,immersive:true,awemeId:'current',url:'https://video/current',posterUrl:'https://cover/current',title:'current'};
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true,onAdjacentPoster:()=> 'https://cover/adjacent',onNext:move,onPrevious:move});});
  await flush();const surface=gestures[0];surface.onPanStart({dy:-1});surface.onPanMove({dy:direction==='up'?-110:110});await flush();expect(pauses).toBe(0);
  surface.onPanEnd({vy:direction==='up'?-2:2});await flush();
  for(let i=0;i<15&&attempts===0;i++){time+=60;ticks.splice(0).forEach(t=>t());await flush();}
  expect(attempts).toBe(1);expect(pauses).toBe(2);expect(current.state).toBe('paused');
  expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
  expect(nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join(' ')).toContain('播放失败');
  expect(boundsCalls.at(-1)).toMatchObject({translateY:0,visible:true});
  const retry=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Text'&&c.props.children==='重试'));
  expect(retry).toBeDefined();retry!.props.onPress();await flush();expect(attempts).toBe(2);expect(current.state).toBe('paused');expect(prepares).toHaveLength(1);
 }finally{Date.now=now;}
});

test('ready without a decoded frame never displays a cover',async()=>{
 initial='available';heldPrepare=Promise.resolve({...state('ready'),hasRenderedFirstFrame:false});
 const originalPlay=video.play;video.play=async()=>({...state('playing'),hasRenderedFirstFrame:false});current={...state('buffering'),hasRenderedFirstFrame:false};
 try{
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://video/late-frame',title:'late frame',posterUrl:'https://cover/late-frame'},width:233,height:233,active:true,offset:0,round:true});});
  await flush();expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
  current={...state('playing'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
 }finally{video.play=originalPlay;}
});

// Run the real component with the production capability advertised but the
// watch's one-decoder response, rather than bypassing the session probe.
function mountRetained(platform:'douyin'|'bili'|'rss'='douyin',backgroundPlayback=false,recoveryDeadlineMs?:number){
 const source={platform,immersive:platform==='douyin',url:'https://video/retained',title:'retained',backgroundPlayback,recoveryDeadlineMs};
 initial='available';prepares=[];plays=0;legacyStops=0;sessionReleases=0;gestures.length=0;
 let setActive!:(active:boolean)=>void,dispose!:()=>void;
 const root=createRoot(stop=>{dispose=stop;stops.push(stop);const [active,set]=createSignal(true);setActive=set;
  return VideoPlayerScreen({source,width:233,height:233,get active(){return active();},offset:0,round:true});
 });
 return {setActive,dispose,root,source};
}
test('one-decoder fallback stops the legacy player when its screen is disposed',async()=>{
 sessionsCapable=true;const f=mountRetained();await flush();expect(plays).toBe(1);
 f.dispose();await flush();expect(legacyStops).toBe(1);
});
test('leaving Douyin before prepare completes stops immediately and ignores the late result',async()=>{
 let resolve!:(value:any)=>void;heldPrepare=new Promise(r=>resolve=r);
 const f=mountRetained();await flush();expect(prepares).toHaveLength(1);expect(plays).toBe(0);
 f.setActive(false);await flush();expect(legacyStops).toBe(1);
 resolve(state('ready'));await flush();expect(plays).toBe(0);
 f.setActive(true);await flush();expect(prepares).toHaveLength(2);expect(plays).toBe(1);
});
test('leaving a ready Douyin player releases playback rather than retaining a paused session',async()=>{
 const f=mountRetained('douyin',true);await flush();expect(plays).toBe(1);
 f.setActive(false);await flush();expect(legacyStops).toBe(1);
 network('unavailable');network('available');ticks.splice(0).forEach(t=>t());await flush();expect(plays).toBe(1);
});
test('leaving during an outstanding play stops and cannot resume from its late completion',async()=>{
 const original=video.play;let resolve!:(value:any)=>void;
 video.play=()=>{plays++;return new Promise(r=>resolve=r);};
 try{const f=mountRetained();await flush();expect(plays).toBe(1);f.setActive(false);await flush();expect(legacyStops).toBe(1);
 resolve(state('playing'));await flush();expect(plays).toBe(1);expect(legacyStops).toBe(1);
 }finally{video.play=original;}
});
test('an old screen cleanup cannot stop a new legacy owner',async()=>{
 sessionsCapable=true;const old=mountRetained();await flush();const next=mountRetained('bili');await flush();
 old.dispose();await flush();expect(legacyStops).toBe(0);next.dispose();await flush();expect(legacyStops).toBe(1);
});
for(const platform of ['bili','rss'] as const)test(`${platform} retains its existing background-capable inactive path`,async()=>{
 const f=mountRetained(platform,true);await flush();expect(plays).toBe(1);const before=pauses;
 f.setActive(false);await flush();expect(legacyStops).toBe(0);expect(pauses).toBe(before+1);
 f.setActive(true);await flush();expect(plays).toBe(2);expect(prepares).toHaveLength(1);
});
test('handoff failure arriving after exit cannot pause the next screen player',async()=>{
 initial='available';gestures.length=0;legacyStops=0;const now=Date.now;let time=1000;Date.now=()=>time;
 let reject!:(e:Error)=>void,started=false,dispose!:()=>void;
 try{
  createRoot(stop=>{dispose=stop;stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://video/handoff',title:'handoff'},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{started=true;return new Promise((_,r)=>reject=r);}});});await flush();
  const surface=gestures[0];surface.onPanStart({dy:-1});surface.onPanMove({dy:-110});surface.onPanEnd({vy:-2});await flush();
  for(let i=0;i<15&&!started;i++){time+=60;ticks.splice(0).forEach(t=>t());await flush();}expect(started).toBe(true);
  dispose();await flush();mountRetained('bili');await flush();const before=pauses;
  reject(Error('HTTP 403'));await flush();expect(pauses).toBe(before);expect(current.state).toBe('playing');
 }finally{Date.now=now;}
});

for(const platform of ['bili','rss'] as const)test(`${platform} background permission survives host lifecycle background`,async()=>{
 mountRetained(platform,true);await flush();const before=pauses;lifecycleState='background';
 lifecycleListeners.forEach(listener=>listener('background'));await flush();expect(pauses).toBe(before);expect(legacyStops).toBe(0);expect(current.state).toBe('playing');
});
test('fallback disposal cancels pending prepare and ignores its late completion',async()=>{
 sessionsCapable=true;let resolve!:(value:any)=>void;heldPrepare=new Promise(r=>resolve=r);const f=mountRetained();await flush();
 f.dispose();await flush();expect(legacyStops).toBe(1);resolve(state('ready'));await flush();expect(plays).toBe(0);
});
test('an old prepare completing after a new owner cannot start or stop that owner',async()=>{
 let resolve!:(value:any)=>void;heldPrepare=new Promise(r=>resolve=r);const f=mountRetained();await flush();f.setActive(false);await flush();
 mountRetained('bili');await flush();resolve(state('ready'));await flush();expect(plays).toBe(1);expect(legacyStops).toBe(0);
});
test('real session playback releases sessions without stopping the shared legacy player',async()=>{
 sessionsCapable=true;decoderLimit=2;sessionCalls.length=0;
 const release=sessionPort.release,released:string[]=[];
 sessionPort.release=async(...args:string[])=>{released.push(args[0]);return release();};
 try{
  const f=mountRetained();await flush();expect(prepares).toHaveLength(0);
  const owned=sessionCalls.filter(c=>c.method==='prepare').map(c=>c.sessionId);
  expect(owned).toHaveLength(1);
  f.dispose();await flush();expect(released).toEqual(owned);expect(legacyStops).toBe(0);
 }finally{sessionPort.release=release;}
});
test('returning to the retained Douyin page prepares again at the observed position',async()=>{
 const f=mountRetained();await flush();f.setActive(false);await flush();f.setActive(true);await flush();
 expect(prepares).toHaveLength(2);expect(prepares[1].resumePositionMs).toBe(321);expect(plays).toBe(2);
});


test('recovery deadline stops hanging prepare and late READY cannot restart it',async()=>{
 let finish!:(v:any)=>void;heldPrepare=new Promise(r=>finish=r);const before=legacyStops;mount('available','https://video/current',false,'bili',Date.now()+1000);await flush();
 const timers=[...ticks];for(const tick of timers)tick();await flush();expect(legacyStops).toBeGreaterThan(before);expect(plays).toBe(0);
 finish(state('ready'));await flush();expect(plays).toBe(0);
});
test('rendered first frame disarms recovery deadline without stopping successful playback',async()=>{
 mount('available','https://video/current',false,'bili',Date.now()+1000);await flush();const before=legacyStops;for(const tick of [...ticks])tick();await flush();expect(legacyStops).toBe(before);expect(plays).toBe(1);
});


test('successful recovery is not expired again when returning to its retained screen',async()=>{
 const f=mountRetained('douyin',false,Date.now()+1000);await flush();f.setActive(false);await flush();const before=legacyStops;
 f.source.recoveryDeadlineMs=Date.now()-1000;f.setActive(true);await flush();for(const tick of [...ticks])tick();await flush();expect(legacyStops).toBe(before);expect(plays).toBe(2);
});

for(const code of ['restricted','decode_error'])test(`DYFIX immersive ${code} reaches queue recovery while ordinary playback stays local`,async()=>{
 nextError={code};const immersive=mount('available','https://fixture/rejected',true);await flush();expect(failures).toBe(1);expect(immersive.text()).toContain('重试');
 stops.splice(0).forEach(stop=>stop());nextError={code};mount('available','https://fixture/rejected',false);await flush();expect(failures).toBe(0);
});
test('DYFIX first-frame callback waits for a decoded frame after prepare and after source changes',async()=>{
 initial='available';const originalPlay=video.play;video.play=async()=>({...state('playing'),hasRenderedFirstFrame:false});heldPrepare=Promise.resolve({...state('ready'),hasRenderedFirstFrame:false});current={...state('buffering'),hasRenderedFirstFrame:false};
 let frames=0,setSource!:(source:any)=>void;
 try{
  createRoot(stop=>{stops.push(stop);const [source,set]=createSignal<any>({platform:'douyin',immersive:true,url:'https://fixture/a',title:'a'});setSource=set;return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true,onFirstFrame:()=>frames++});});
  await flush();expect(frames).toBe(0);current={...state('playing'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();expect(frames).toBe(1);
  heldPrepare=Promise.resolve({...state('ready'),hasRenderedFirstFrame:false});current={...state('buffering'),hasRenderedFirstFrame:false};setSource({platform:'douyin',immersive:true,url:'https://fixture/b',title:'b'});await flush();expect(frames).toBe(1);
  current={...state('playing'),hasRenderedFirstFrame:true};ticks.splice(0).forEach(t=>t());await flush();expect(frames).toBe(2);
 }finally{video.play=originalPlay;}
});

test('DYFIX standby failures retain foreground sessions while capacity one degrades them',async()=>{
 for(const [code,limit] of [['decode_error',2],['video_decoder_limit',2],['video_decoder_limit',1],['resource_exhausted',2],['resource_exhausted',1]] as const){
  pressureLimit=limit;
  sessionsCapable=true;decoderLimit=2;sessionPrepareError={code};prepares=[];sessionReleases=0;current=state('ready');initial='available';
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,awemeId:'active',url:'https://fixture/active',title:'active'},width:233,height:233,active:true,offset:0,round:true,onPrepareAdjacent:async()=>({key:'next',source:{platform:'douyin',immersive:true,awemeId:'next',url:'https://fixture/next',title:'next'}})});});
  for(let i=0;i<6;i++)await flush();
  expect(prepares).toHaveLength(limit===1?1:0);expect(sessionReleases).toBeGreaterThan(0);
  stops.splice(0).forEach(stop=>stop());await flush();pressureLimit=undefined;
 }
});


// Production component with real reactive publication and a blocked persistence reply.
test('SWIPEFEED prewarmed handoff never prepares again while publication persistence is blocked',async()=>{
 sessionsCapable=true;decoderLimit=2;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const a={platform:'douyin' as const,immersive:true,awemeId:'a',url:'managed/a',posterUrl:'cover/a',title:'a'};
  const b={...a,awemeId:'b',url:'managed/b',posterUrl:'cover/b',title:'b'};
  let prepareRelease!:()=>void;replacementPrepareGate=new Promise<void>(r=>prepareRelease=r);
  let published=false,release!:()=>void;const persistence=new Promise<void>(r=>release=r);
  const root=createRoot(stop=>{stops.push(stop);const [source,setSource]=createSignal(a);return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrepareAdjacent:async()=>({key:'b',source:b}),onPromoteAdjacent:async prepared=>{published=true;setSource(prepared.source as typeof a);await persistence;return true;}});});
  await flush();const preparedBefore=sessionCalls.filter(c=>c.method==='prepare').length;const spinnerBefore=spinnerMounts;
  const g=gestures[0];g.onPanStart({dy:-1});g.onPanMove({dy:-1});await flush();
  expect(sessionCalls.filter(c=>c.method==='transition').at(-1)?.progress).toBeCloseTo(1/233);
  g.onPanMove({dy:-120});const releasedAt=time;g.onPanEnd({vy:-500});await flush();
  for(let i=0;i<20&&!published;i++){time+=16;ticks.splice(0).forEach(t=>t());await flush();}
  expect(published).toBe(true);
  const extra=sessionCalls.filter(c=>c.method==='prepare').length-preparedBefore;nodes(root);
  const extraSpinners=spinnerMounts-spinnerBefore;if(extra>0)time+=100;prepareRelease();await flush();
  console.log('SWIPEFEED_SESSION',JSON.stringify({extraPrepareAtSettle:extra,spinnerMountsAtSettle:extraSpinners,persistPending:true,simulatedPrepareMs:100,releaseToPlayedFrameMs:time-releasedAt,framesAt16ms:Math.ceil((time-releasedAt)/16)}));
  expect(extra).toBe(0);
  expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
  release();await flush();
 }finally{Date.now=realNow;}
});

test('the cold immersive drag presents only the adjacent video’s verified local frame',async()=>{
 sessionsCapable=false;initial='available';gestures.length=0;ticks=[];
 const source={platform:'douyin' as const,immersive:true,awemeId:'current',url:'managed/current',title:'current'};
 const preview={entryId:'next',frame:{available:true as const,kind:'actual_frame' as const,path:'next-frame.png',width:320,height:180,positionMs:0,capturedAt:0,capturedGeneration:1}};
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({
  source,width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},
  onPrepareAdjacent:async()=>({key:'next',source:{...source,awemeId:'next',url:'managed/next',previewFrame:preview}})
 });});
 await flush();
 const g=gestures[0];g.onPanStart({dy:-10});g.onPanMove({dy:-80});
 expect(nodes(root).find(node=>node.kind==='Poster')?.props.filePath).toBe('next-frame.png');
 g.onCancel?.({});await flush();
});

test('SWIPEFEED legacy settle retires outgoing before a contended route result',async()=>{
 initial='available';gestures.length=0;ticks=[];pauses=0;legacyStops=0;
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  let moved=false,release!:()=>void;const restore=new Promise<void>(r=>release=r);
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,awemeId:'a',url:'managed/a',posterUrl:'cover/a',title:'a'},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{moved=true;await restore;},onAdjacentPoster:()=> 'cover/b'});});
  await flush();const g=gestures[0];g.onPanStart({dy:-1});g.onPanMove({dy:-120});g.onPanEnd({vy:-500});await flush();
  for(let i=0;i<20&&!moved;i++){time+=16;ticks.splice(0).forEach(t=>t());await flush();}
  expect(moved).toBe(true);
  console.log('SWIPEFEED_LEGACY',JSON.stringify({outgoingPaused:retires>0,restorePending:true,elapsedMs:time-1000}));
  expect(retires).toBeGreaterThan(0);
  release();await flush();
 }finally{Date.now=realNow;}
});


test('SWIPEFEED spinner waits from settle and decoded frame event removes it without a state poll',async()=>{
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  initial='available';current={...state('buffering'),hasRenderedFirstFrame:false,bufferedMs:0,networkStalled:true};heldPrepare=new Promise(()=>{});
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'managed/late',posterUrl:'cover/late',title:'late'},width:233,height:233,active:true,offset:0,round:true});});
  await flush();const spinner=()=>nodes(root).filter(n=>n.kind==='Image'&&n.props.src?.includes('player-loading')).length;
  time+=999;frames.forEach(f=>f());expect(spinner()).toBe(0);
  time++;ticks.splice(0).forEach(t=>t());await flush();frames.forEach(f=>f());expect(spinner()).toBe(1);
  frameEvents.forEach(f=>f({...current,hasRenderedFirstFrame:true}));expect(spinner()).toBe(0);expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
  console.log('SWIPEFEED_SPINNER',JSON.stringify({before1000ms:0,at1000ms:1,afterFrameEvent:0}));
 }finally{Date.now=realNow;}
});

test('SWIPEFEED cancelled session drag preserves both frames and two fast flings promote in place',async()=>{
 sessionsCapable=true;decoderLimit=2;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const source=(key:string)=>({platform:'douyin' as const,immersive:true,awemeId:key,url:'managed/'+key,posterUrl:'cover/'+key,title:key});let selected='a';
  createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source('a'));return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrepareAdjacent:async()=>{const key=selected==='a'?'b':'c';return {key,source:source(key)};},onPromoteAdjacent:async prepared=>{selected=prepared.key;setCurrent(prepared.source as ReturnType<typeof source>);return true;}});});
  await flush();const g=gestures[0];g.onPanStart({dy:-1});g.onPanMove({dy:-80});g.onCancel();await flush();for(let i=0;i<16;i++){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  expect(selected).toBe('a');expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(0);expect(sessionCalls.filter(c=>c.method==='transition').at(-1)?.progress).toBe(0);
  for(const key of ['b','c']){g.onPanStart({dy:-1});g.onPanMove({dy:-2});g.onPanEnd({vy:-1000});await flush();for(let i=0;i<16&&selected!==key;i++){time+=16;ticks.splice(0).forEach(f=>f());await flush();}expect(selected).toBe(key);}
  expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(2);expect(sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm)).toHaveLength(1);
 }finally{Date.now=realNow;}
});


test('SWIPEFEED DYBENCH action correlation reaches the native promotion without content fields',async()=>{
 const original=(globalThis as any).pod;const marks:any[]=[];let nextSeq=100;
 (globalThis as any).pod={benchmark:(line:string)=>{const event=JSON.parse(line);marks.push(event);return event.seq??++nextSeq;}};
 sessionsCapable=true;decoderLimit=2;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  let selected='a';const source=(key:string)=>({platform:'douyin' as const,immersive:true,awemeId:key,url:'managed/'+key,posterUrl:'cover/'+key,title:key});
  createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source('a'));return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrepareAdjacent:async()=>({key:'b',source:source('b')}),onPromoteAdjacent:async prepared=>{selected=prepared.key;setCurrent(prepared.source as ReturnType<typeof source>);return true;}});});
  await flush();const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-500});await flush();
  for(let i=0;i<16&&selected==='a';i++){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  const begin=marks.find(e=>e.code==='gesture_down'),release=marks.find(e=>e.code==='gesture_release');expect(begin.direction).toBe('next');expect(release).toMatchObject({seq:marks.find(e=>e.code==='gesture_release').seq,direction:'next',prewarmed:true,generation:2});
  expect(sessionCalls.find(c=>c.method==='promote').benchmark).toMatchObject({seq:release.seq,generation:2});expect(marks.some(e=>e.code==='incoming_first_frame'||e.code==='previous_audio_stopped')).toBe(false);
  expect(JSON.stringify(marks)).not.toMatch(/managed|cover|awemeId|Cookie|mono_ms/);
 }finally{Date.now=realNow;(globalThis as any).pod=original;}
});


test('PREWARM keeps one next neighbour, propagates active background preference, and promotes forward/backward swipes without a foreground prepare at settle',async()=>{
 sessionsCapable=true;decoderLimit=3;sessionCalls.length=0;sessionStates.clear();gestures.length=0;initial='available';ticks=[];
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const source=(id:number)=>({platform:'douyin' as const,immersive:true,backgroundPlayback:true,awemeId:String(id),url:'managed/'+id,posterUrl:'cover/'+id,title:String(id)});
  let selected=10;const requests:string[]=[];
  const root=createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source(selected));
   return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrevious:async()=>{},
    onPrepareAdjacent:async direction=>{const id=selected+(direction==='next'?1:-1);requests.push(String(id));return {key:String(id),source:source(id)};},
    onPromoteAdjacent:async target=>{selected=Number(target.key);setCurrent(target.source as ReturnType<typeof source>);return true;}});
  });await flush();await flush();
  expect(requests).not.toContain('9');expect(requests).toContain('11');
  expect(sessionStates.size).toBe(2);expect([...sessionStates.values()].filter(v=>v.presented)).toHaveLength(1);
  expect(sessionCalls.filter(c=>c.method==='prepare')).toHaveLength(2);
  expect(sessionCalls.find(c=>c.method==='prepare'&&!c.prewarm)?.backgroundPlayback).toBe(true);
  expect(sessionCalls.filter(c=>c.method==='prepare'&&c.prewarm).every(c=>c.backgroundPlayback===undefined)).toBe(true);
  const gesture=gestures[0];
  for(const sign of [1,1,1,1,1,-1,-1,-1,-1,-1]){
   const from=selected,before=sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm).length;
   gesture.onPanStart({dy:-sign*12});gesture.onPanMove({dy:-sign*120});await flush();gesture.onPanEnd({vy:-sign*500});await flush();
   for(let i=0;i<20&&selected===from;i++){time+=16;ticks.splice(0).forEach(t=>t());await flush();}
   await flush();expect(selected).toBe(from+sign);expect(sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm)).toHaveLength(before);
   expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);
   expect(sessionStates.size).toBe(2); // Hidden layers retain leases; normal rest must still be two.
  }
  expect(selected).toBe(10);expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(10);
 }finally{Date.now=realNow;}
});

test('PREWARM transient failure waits for the same-item candidate recovery before exposing an error page',async()=>{
 initial='available';current=state('idle');gestures.length=0;nextError={code:'cdn_error'};
 let recover!:()=>void,calls=0;const gate=new Promise<void>(r=>recover=r);
 const root=createRoot(stop=>{stops.push(stop);const [source,setSource]=createSignal({platform:'douyin' as const,immersive:true,awemeId:'same',url:'https://fixture/cdn-a',title:'same'});
  return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true,onPlaybackFailure:async()=>{calls++;await gate;setSource({...source(),url:'https://fixture/cdn-b'});}});
 });await flush();expect(calls).toBe(1);expect(nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join(' ')).not.toContain('播放失败');
 recover();await flush();expect(prepares.at(-1).url).toBe('https://fixture/cdn-b');expect(current.state).toBe('playing');
});

test('PREWARM no ring for CPU wait, unknown buffer, positive buffer, or healthy network',async()=>{
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  for(const [bufferedMs,networkStalled] of [[undefined,true],[1,true],[0,false],[0,true]] as const){
   initial='available';current={...state('buffering'),hasRenderedFirstFrame:false,bufferedMs,networkStalled};heldPrepare=new Promise(()=>{});ticks=[];
   const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://fixture/wait',title:'wait'},width:233,height:233,active:true,offset:0,round:true});});await flush();
   time+=1000;ticks.splice(0).forEach(t=>t());await flush();frames.forEach(f=>f());expect(nodes(root).filter(n=>n.kind==='Image'&&n.props.src?.includes('player-loading')).length).toBe(bufferedMs===0&&networkStalled?1:0);
   stops.pop()!();await flush();
  }
 }finally{Date.now=realNow;}
});

test('DYFIX one fast fling skips one item and prewarms both target neighbours',async()=>{
 const original=(globalThis as any).pod,marks:any[]=[];let seq=100;
 (globalThis as any).pod={benchmark:(line:string)=>{const e=JSON.parse(line);marks.push(e);return e.seq??++seq;}};
 sessionsCapable=true;decoderLimit=3;sessionCalls.length=0;sessionStates.clear();gestures.length=0;initial='available';ticks=[];
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const source=(id:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(id),url:'managed/'+id,title:String(id)});
  let selected=10;const requests:number[]=[];
  createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source(selected));return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrevious:async()=>{},
   onPrepareAdjacent:async(direction,distance=1)=>{const id=selected+(direction==='next'?distance:-distance);requests.push(id);return {key:String(id),source:source(id)};},
   onPromoteAdjacent:async target=>{selected=Number(target.key);setCurrent(target.source as ReturnType<typeof source>);return true;}});});await flush();await flush();
  const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-2400});await flush();
  for(let i=0;i<20&&selected===10;i++){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  await flush();expect(selected).toBe(12);expect(requests).toContain(11);expect(requests).toContain(13);
  expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(1);
  expect(sessionCalls.find(c=>c.method==='promote').benchmark.delta).toBe(2);
  expect(marks.find(e=>e.code==='gesture_release')).toMatchObject({direction:'fling',delta:2});
  expect(sessionCalls.filter(c=>c.method==='prepare').map(c=>c.url)).toContain('managed/11');
  expect(sessionCalls.filter(c=>c.method==='prepare').map(c=>c.url)).toContain('managed/13');
 }finally{Date.now=realNow;(globalThis as any).pod=original;}
});

test('DYFIX slow two-item resolution includes the wait in release timing and stale exit cannot promote',async()=>{
 sessionsCapable=true;decoderLimit=3;sessionCalls.length=0;sessionStates.clear();gestures.length=0;initial='available';ticks=[];
 const original=(globalThis as any).pod,marks:any[]=[];let seq=100;
 (globalThis as any).pod={benchmark:(line:string)=>{const e=JSON.parse(line);marks.push(e);return e.seq??++seq;}};
 let resolve!:(v:any)=>void;const gate=new Promise<any>(r=>resolve=r);
 try{
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,awemeId:'a',url:'managed/a',title:'a'},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrepareAdjacent:async(_direction,distance=1)=>distance===2?gate:{key:'b',source:{platform:'douyin',immersive:true,awemeId:'b',url:'managed/b',title:'b'}}});});
  await flush();const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-2400});await flush();
  expect(marks.find(e=>e.code==='gesture_release')).toMatchObject({direction:'fling',delta:2});
  stops.pop()!();resolve({key:'c',source:{platform:'douyin',immersive:true,awemeId:'c',url:'managed/c',title:'c'}});await flush();
  expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(0);
 }finally{(globalThis as any).pod=original;}
});

// Runs the real component and pool with a frame clock and decoded-frame host
// acknowledgements. These counts are offline model evidence, not codec/PCM proof.
async function swipeClock(){
 sessionsCapable=true;decoderLimit=3;sessionCalls.length=0;sessionStates.clear();gestures.length=0;initial='available';ticks=[];
 const originalNow=Date.now,originalPort={...sessionPort};let time=1000,selected=100;
 Date.now=()=>time;
 const jobs:Array<{at:number;run:()=>void}>=[],stopsAt:Array<{id:string;at:number}>=[],presentations:Array<{key:string;decoded:boolean;at:number}>=[];
 let rings=0,posters=0;
 const source=(id:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(id),url:'managed/'+id,posterUrl:'cover/'+id,title:String(id)});
 sessionPort.prepare=(options:any)=>{
  sessionCalls.push({method:'prepare',...options});let cancelled=false;
  const value={...state(options.prewarm?'prewarmed':options.autoplay?'playing':'ready'),key:String(options.url).split('/').at(-1),sessionId:options.sessionId,hasRenderedFirstFrame:false,presented:!options.prewarm,bufferedMs:1500,networkStalled:false};
  sessionStates.set(options.sessionId,value);
  const result=new Promise<any>((resolve,reject)=>{const run=()=>{if(cancelled){reject(Error('cancelled'));return;}value.hasRenderedFirstFrame=true;resolve(value);};if(options.prewarm)jobs.push({at:time+32,run});else run();});
  return {result,cancel(){cancelled=true;}};
 };
 sessionPort.pause=async(id:string)=>{stopsAt.push({id,at:time});return originalPort.pause(id);};
 sessionPort.retire=async(id:string)=>{stopsAt.push({id,at:time});return originalPort.retire(id);};
 sessionPort.promote=async(id:string,options:any)=>{
  const value=sessionValue(id);presentations.push({key:String(value.key??''),decoded:value.hasRenderedFirstFrame===true,at:time});
  stopsAt.push({id:options.replaceSessionId,at:time});const valueAfter=await originalPort.promote(id,options);sessionStates.get(options.replaceSessionId).presented=false;return valueAfter;
 };
 sessionPort.release=async(id?:string)=>{if(id)sessionStates.delete(id);return {released:true};};
 let dispose!:()=>void;
 const root=createRoot(stop=>{dispose=stop;const [current,setCurrent]=createSignal(source(selected));return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrevious:async()=>{},
  onPrepareAdjacent:async(direction,distance=1)=>{const id=selected+(direction==='next'?distance:-distance);return {key:String(id),source:source(id)};},
  onPromoteAdjacent:async target=>{selected=Number(target.key);setCurrent(target.source as ReturnType<typeof source>);return true;}});});
 const sample=()=>{const all=nodes(root);rings+=all.filter(n=>n.kind==='Image'&&n.props.src?.includes('player-loading')).length;posters+=all.filter(n=>n.kind==='Poster').length;};
 const advance=async(ms:number)=>{const end=time+ms;do{time=Math.min(end,time+16);for(const job of jobs.filter(j=>j.at<=time)){jobs.splice(jobs.indexOf(job),1);job.run();}ticks.splice(0).forEach(t=>t());await flush();frames.forEach(frame=>frame());await flush();sample();}while(time<end);};
 await flush();await advance(64);
 const release=async(sign:number,cancel=false,fling=false)=>{const g=gestures[0];g.onPanStart({dy:-sign*12});g.onPanMove({dy:-sign*116});await flush();const at=time;if(cancel)g.onCancel();else g.onPanEnd({vy:-sign*(fling?2400:500)});await flush();return at;};
 return {advance,release,stopsAt,presentations,get selected(){return selected;},get rings(){return rings;},get posters(){return posters;},get now(){return time;},close(){dispose();Date.now=originalNow;Object.assign(sessionPort,originalPort);}};
}

test('DYSWIPE old player stops within 100ms of release, before any settle animation completes',async()=>{
 const f=await swipeClock();try{const at=await f.release(1);await f.advance(100);expect(f.stopsAt.some(s=>s.at-at<=100)).toBe(true);}finally{f.close();}
});

for(const scenario of ['next','prev','rapid_forward','rapid_alternate','fling','cancel'] as const)test(`DYSWIPE deterministic ${scenario}: decoded surfaces, no cover/ring, correct anchor`,async()=>{
 const f=await swipeClock();const count=scenario==='fling'?10:scenario==='cancel'?15:30,interval=scenario.startsWith('rapid_')?200:320;
 try{
  let expected=100;const stopLatency:number[]=[];const before=sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm).length;
  for(let i=0;i<count;i++){
   const sign=scenario==='prev'?-1:scenario==='rapid_alternate'||scenario==='fling'?i%2===0?1:-1:1;
   const cancelled=scenario==='cancel',at=await f.release(sign,cancelled,scenario==='fling');
   await f.advance(interval);if(!cancelled)expected+=sign*(scenario==='fling'?2:1);
   expect(f.selected,`${scenario} sample ${i+1}`).toBe(expected);
   if(!cancelled){const latency=Math.min(...f.stopsAt.filter(s=>s.at>=at).map(s=>s.at-at));stopLatency.push(latency);expect(latency,`old stop ${i+1}`).toBeLessThanOrEqual(100);}
   const active=sessionCalls.filter(c=>c.method==='promote').at(-1)?.id??sessionCalls.find(c=>c.method==='prepare'&&!c.prewarm).sessionId;
   const neighbours=[...sessionStates.entries()].filter(([id])=>id!==active).map(([,v])=>v);
   expect(neighbours).toHaveLength(1);expect(neighbours.map(v=>Number(v.key))).toContain(expected+1);
   expect(neighbours.every(v=>v.hasRenderedFirstFrame)).toBe(true);if(cancelled)expect(sessionStates.get(active).state).toBe('playing');
  }
  expect(f.rings).toBe(0);expect(f.posters).toBe(0);expect(f.presentations.every(p=>p.decoded)).toBe(true);
  expect(f.presentations.length).toBe(scenario==='cancel'?0:count);
  expect(sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm)).toHaveLength(before);
  if(scenario==='cancel')expect(f.stopsAt).toHaveLength(0);
  const active=sessionCalls.filter(c=>c.method==='promote').at(-1)?.id??sessionCalls.find(c=>c.method==='prepare'&&!c.prewarm).sessionId;
  const warm=[...sessionStates.entries()].filter(([id])=>id!==active).map(([,value])=>Number(value.key));
  expect(warm).toHaveLength(1);expect(warm).toContain(f.selected+1);
  console.log('DYSWIPE_MODEL '+JSON.stringify({scenario,attempts:count,committed:f.presentations.length,intervalMs:interval,ringSamples:f.rings,coverSamples:f.posters,decoded:f.presentations.filter(p=>p.decoded).length,maxOldStopMs:stopLatency.length?Math.max(...stopLatency):null,deviceProof:false}));
 }finally{f.close();}
},30000);

test('DYSWIPE loading ring requires empty buffer and measured network stall, never CPU/decoder wait',async()=>{
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const cases=[
   {name:'healthy_throughput',bufferedMs:0,networkStalled:false,throughputBps:5000000,ring:0},
   {name:'buffered_network_stall',bufferedMs:1000,networkStalled:true,throughputBps:0,ring:0},
   {name:'unknown_buffer',bufferedMs:undefined,networkStalled:true,throughputBps:0,ring:0},
   {name:'empty_network_stall',bufferedMs:0,networkStalled:true,throughputBps:0,ring:1},
  ];
  for(const c of cases){
   initial='available';current={...state('buffering'),hasRenderedFirstFrame:false,bufferedMs:c.bufferedMs,networkStalled:c.networkStalled,metrics:{throughputBps:c.throughputBps}};heldPrepare=new Promise(()=>{});ticks=[];
   const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://fixture/stall',title:'stall'},width:233,height:233,active:true,offset:0,round:true});});await flush();
   time+=1000;ticks.splice(0).forEach(t=>t());await flush();frames.forEach(f=>f());expect(nodes(root).filter(n=>n.kind==='Image'&&n.props.src?.includes('player-loading')).length,c.name).toBe(c.ring);
   console.log('DYSWIPE_STALL_MODEL '+JSON.stringify({scenario:c.name,ring:c.ring,bufferedMs:c.bufferedMs,throughputBps:c.throughputBps,networkStalled:c.networkStalled,deviceProof:false}));stops.pop()!();await flush();
  }
 }finally{Date.now=realNow;}
});

test('DYSWIPE a first frame overdue by 1.5 s shows the ring without stall evidence and clears with the frame',async()=>{
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  initial='available';current={...state('buffering'),hasRenderedFirstFrame:false,bufferedMs:0,networkStalled:false};heldPrepare=new Promise(()=>{});ticks=[];
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://fixture/overdue',title:'overdue'},width:233,height:233,active:true,offset:0,round:true});});await flush();
  const rings=()=>nodes(root).filter(n=>n.kind==='Image'&&n.props.src?.includes('player-loading')).length;
  time+=1000;ticks.splice(0).forEach(t=>t());await flush();frames.forEach(f=>f());expect(rings()).toBe(0);
  time+=500;ticks.splice(0).forEach(t=>t());await flush();frames.forEach(f=>f());expect(rings()).toBe(1);
  stops.pop()!();await flush();
 }finally{Date.now=realNow;}
});

test('DYSWIPE3 pending publication retains a second swipe and a later cancellation exactly once',async()=>{
 sessionsCapable=false;initial='available';gestures.length=0;ticks=[];prepares=[];
 const realNow=Date.now,originalPod=(globalThis as any).pod;let time=1000,seq=1,selected=100,calls=0;Date.now=()=>time;
 const marks:any[]=[];(globalThis as any).pod={benchmark:(line:string)=>{const value=JSON.parse(line);marks.push(value);return value.seq??++seq;}};
 let publish!:()=>void;const gate=new Promise<void>(r=>publish=r);
 const source=(n:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(n),url:'local/'+n,title:'fixture'});
 try{
  createRoot(stop=>{stops.push(stop);const [value,set]=createSignal(source(selected));return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,onPrepareAdjacent:async()=>undefined,onNext:async()=>{if(++calls===1)await gate;set(source(++selected));}});});await flush();
  const g=gestures[0],advance=async(ms:number)=>{for(let n=0;n<ms;n+=16){time+=16;ticks.splice(0).forEach(t=>t());await flush();}};
  g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-500});await advance(128);expect(calls).toBe(1);
  g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-500});await flush();
  g.onPanStart({dy:-12});g.onPanMove({dy:-10});g.onPanEnd({vy:0});await flush();
  publish();await advance(800);expect(selected).toBe(102);expect(calls).toBe(2);expect(marks.filter(v=>v.code==='gesture_release')).toHaveLength(3);expect(marks.filter(v=>v.code==='gesture_release'&&v.direction==='cancel')).toHaveLength(1);
 }finally{Date.now=realNow;(globalThis as any).pod=originalPod;}
});


test('DYINTENT 50 cold releases select immediately without decoder or publication backlog',async()=>{
 initial='available';sessionsCapable=false;current=state('idle');gestures.length=0;ticks=[];prepares=[];plays=0;
 const realNow=Date.now,originalPod=(globalThis as any).pod;let time=1000,seq=1,selected=100;Date.now=()=>time;
 const marks:any[]=[];(globalThis as any).pod={benchmark:(line:string)=>{const value=JSON.parse(line);marks.push(value);return value.seq??++seq;}};
 const pending:Array<(value:any)=>void>=[];
 const source=(n:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(n),url:'local/'+n,posterUrl:'cover/'+n,title:'fixture'});
 const hold=()=>{heldPrepare=new Promise(resolve=>pending.push(resolve));};hold();
 try{
  const root=createRoot(stop=>{stops.push(stop);const [value,set]=createSignal(source(selected));return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onSelectTarget:(direction,distance)=>{selected+=(direction==='next'?distance:-distance);hold();set(source(selected));}});});await flush();
  for(let n=0;n<50;n++){
   const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-120});g.onPanEnd({vy:-500});await flush();
   expect(selected).toBe(101+n);expect(prepares.at(-1).awemeId).toBe(String(selected));
   expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);time+=500;
  }
  expect(marks.filter(v=>v.code==='gesture_release')).toHaveLength(50);expect(marks.filter(v=>v.reason==='capacity')).toHaveLength(0);
  expect(prepares).toHaveLength(51);
  pending.slice(0,-1).forEach(resolve=>resolve(state('ready')));await flush();expect(plays).toBe(0);
  current=state('ready');pending.at(-1)!(current);await flush();expect(plays).toBe(1);expect(selected).toBe(150);
 }finally{Date.now=realNow;(globalThis as any).pod=originalPod;heldPrepare=undefined;}
});


test('DYINTENT connectivity alone does not cancel a drag release',async()=>{
 initial='available';sessionsCapable=false;gestures.length=0;current={...state('buffering'),hasRenderedFirstFrame:false};heldPrepare=new Promise(()=>{});ticks=[];
 const original=(globalThis as any).pod,marks:any[]=[];let seq=1;
 (globalThis as any).pod={benchmark:(line:string)=>{const value=JSON.parse(line);marks.push(value);return value.seq??++seq;}};
 try{
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://fixture/cold',title:'cold'},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onSelectTarget:()=>{}});});await flush();
  const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-120});network('unavailable');await flush();g.onPanEnd({vy:-500});await flush();
  expect(marks.filter(v=>v.code==='gesture_down')).toHaveLength(1);expect(marks.filter(v=>v.code==='gesture_release')).toMatchObject([{direction:'next',delta:1}]);
 }finally{(globalThis as any).pod=original;heldPrepare=undefined;}
});

test('DYLOSS reverse boundary records each release and snaps back without retiring a cold source',async()=>{
 initial='available';sessionsCapable=false;gestures.length=0;ticks=[];prepares=[];retires=0;pauses=0;
 const realNow=Date.now,originalPod=(globalThis as any).pod;let time=1000,seq=1,selected=0;Date.now=()=>time;
 const marks:any[]=[];(globalThis as any).pod={benchmark:(line:string)=>{const value=JSON.parse(line);marks.push(value);return value.seq??++seq;}};
 heldPrepare=new Promise(()=>{});
 try{
  let atEnd=false;const requested:string[]=[];
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'local/0',title:'boundary'},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},canSelectTarget:direction=>direction==='next'?!atEnd:selected>0,onBoundaryRelease:direction=>requested.push(direction),onSelectTarget:()=>{selected++;}});});await flush();
  const before=retires,g=gestures[0];
  for(let n=0;n<50;n++){
   g.onPanStart({dy:12});g.onPanMove({dy:100});g.onPanEnd({vy:500});
   for(let t=0;t<280;t+=16){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  }
  expect(selected).toBe(0);expect(pauses).toBe(0);expect(retires).toBe(before);expect(prepares).toHaveLength(1);
  const releases=marks.filter(v=>v.code==='gesture_release');expect(releases).toHaveLength(50);expect(releases.every(v=>v.direction==='cancel'&&v.delta===0&&v.reason==='boundary')).toBe(true);
  atEnd=true;requested.length=0;
  for(const dy of [-12,-100]){
   g.onPanStart({dy:-9});g.onPanMove({dy});g.onPanEnd({vy:0});
   for(let t=0;t<280;t+=16){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  }
  expect(requested).toEqual(['next']);expect(pauses).toBe(0);expect(retires).toBe(before);
 }finally{Date.now=realNow;(globalThis as any).pod=originalPod;heldPrepare=undefined;}
});

test('DYLOSS a new swipe interrupts boundary settling without losing either direction',async()=>{
 initial='available';sessionsCapable=false;gestures.length=0;ticks=[];prepares=[];
 const original=(globalThis as any).pod,marks:any[]=[];let seq=1,index=0;
 (globalThis as any).pod={benchmark:(line:string)=>{const v=JSON.parse(line);marks.push(v);return v.seq??++seq;}};
 const source=(n:number)=>({platform:'douyin' as const,immersive:true,url:'local/'+n,awemeId:String(n),title:'fixture'});
 try{
  createRoot(stop=>{stops.push(stop);const [value,set]=createSignal(source(index));return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},canSelectTarget:d=>d==='next'||index>0,onSelectTarget:(d,n)=>{index+=d==='next'?n:-n;set(source(index));}});});await flush();
  const g=gestures[0];g.onPanStart({dy:12});g.onPanMove({dy:100});g.onPanEnd({vy:500});await flush();
  // The boundary rebound is still in its first await. Neither following
  // selection may be swallowed by the obsolete settling guard.
  g.onPanStart({dy:-12});g.onPanMove({dy:-100});g.onPanEnd({vy:-500});await flush();
  g.onPanStart({dy:12});g.onPanMove({dy:100});g.onPanEnd({vy:500});await flush();
  expect(index).toBe(0);expect(marks.filter(v=>v.code==='gesture_release')).toMatchObject([{direction:'cancel',reason:'boundary'},{direction:'next',reason:'release'},{direction:'prev',reason:'release'}]);
 }finally{(globalThis as any).pod=original;}
});

for(const [reverse,gap] of [[false,620],[true,620],[false,1000],[false,-1]] as const)
test(`interrupted cold selections schedule speculative work by cadence, reverse=${reverse}, gap=${gap}`,async()=>{
 const realNow=Date.now;let now=3000;Date.now=()=>now;
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const source=(id:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(id),url:'managed/'+id,title:String(id)});
 let selected=10,finish!:()=>void;
 const neighbour=(direction:'next'|'previous',distance=1)=>selected+(direction==='next'?distance:-distance);
 replacementPrepareGate=new Promise<void>(resolve=>{finish=resolve;});
 try{
  createRoot(stop=>{
   stops.push(stop);
   const [value,set]=createSignal(source(selected));
   return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,
    onPrevious:()=>{},onNext:()=>{},canSelectTarget:()=>true,
    onAdjacentKey:(direction,distance)=>String(neighbour(direction,distance)),
    onPrepareAdjacent:async(direction,distance)=>{const id=neighbour(direction,distance);return {key:String(id),source:source(id)};},
    onSelectTarget:(direction,distance)=>{selected=neighbour(direction,distance);set(source(selected));},
   });
  });
  const prepared=(warm:boolean)=>sessionCalls.filter(c=>c.method==='prepare'&&!!c.prewarm===warm).map(c=>c.awemeId);
  const fling=async(sign=-1)=>{
   const g=gestures[0];g.onPanStart({dy:sign*12});g.onPanMove({dy:sign*120});g.onPanEnd({vy:sign*2400});await flush();await flush();
  };
  await flush();await flush();
  expect(prepared(true)).toContain('11');
  await fling();expect(selected).toBe(12);
  expect(prepared(true)).toContain('13');
  now+=gap;
  await fling();expect(selected).toBe(14);
  expect(prepared(false)).toEqual(['10','12','14']);
  const deferred=gap===620;
  if(deferred)expect(prepared(true)).not.toContain('15');
  else expect(prepared(true)).toContain('15');
  if(reverse){
   await fling(1);expect(selected).toBe(12);
   expect(prepared(false)).toEqual(['10','12','14','12']);
  }
  const count=prepared(true).length;
  finish();await flush();await flush();
  const resumed=prepared(true).slice(count);
  expect(resumed.filter(key=>key===String(selected+1))).toHaveLength(deferred?1:0);
  if(reverse)expect(resumed).not.toContain('15');
 }finally{Date.now=realNow;replacementPrepareGate=undefined;}
});

test('DYSWAP release publishes the decoded neighbour in the immediate-selection path',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
 let selected='a',decodedSelection:any;
 createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source('a'));return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},
  onPrepareAdjacent:async direction=>({key:direction==='next'?'b':'z',source:source(direction==='next'?'b':'z')}),
  onSelectTarget:(direction,distance,decoded)=>{expect(direction).toBe('next');expect(distance).toBe(1);decodedSelection=decoded;selected='b';setCurrent(decoded!.source as ReturnType<typeof source>);},
 });});await flush();await flush();
 const before=sessionCalls.filter(c=>c.method==='prepare').length;
 const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-116});await flush();g.onPanEnd({vy:-500});await flush();
 expect(selected).toBe('b');expect(decodedSelection?.key).toBe('b');
 expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(1);
 expect(sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm)).toHaveLength(1);
 expect(sessionCalls.filter(c=>c.method==='promote')[0].autoplay).toBe(true);
});

for(const direction of ['next','previous'] as const)test(`DYDRAG ${direction} pan start predicts and draws before another move or release`,async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
 createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:source('a'),width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onSelectTarget:()=>{},
  onPrepareAdjacent:async d=>({key:d==='next'?'b':'z',source:source(d==='next'?'b':'z')})});});
 await flush();await flush();sessionCalls.length=0;
 const sign=direction==='next'?-1:1;
 gestures[0].onPanStart({dy:sign*12});await flush();
 const transitions=sessionCalls.filter(c=>c.method==='transition');
 expect(transitions.length).toBeGreaterThan(0);
 expect(transitions.at(-1)).toMatchObject({direction:direction==='next'?'up':'down',progress:12/233,trackPointer:true});
 expect(sessionStates.get(transitions.at(-1).fromSessionId).state).toBe('playing');
 expect(sessionStates.get(transitions.at(-1).toSessionId).state).toBe('prewarmed');
 expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(0);
});

test('DYDRAG native strip owns bounds during drag, including adoption of a late neighbour',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const saved=sessionPort.setBounds;sessionPort.setBounds=async(id:string)=>{sessionCalls.push({method:'setBounds',id});return sessionValue(id);};
 try{
  const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:source('a'),width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onSelectTarget:()=>{},onPrepareAdjacent:async d=>({key:d==='next'?'b':'z',source:source(d==='next'?'b':'z')})});});
  await flush();await flush();const g=gestures[0];sessionCalls.length=0;
  g.onPanStart({dy:-12});g.onPanMove({dy:-90});await flush();
  expect(sessionCalls.filter(c=>c.method==='setBounds')).toHaveLength(0);
  sessionCalls.length=0;g.onPanMove({dy:-120});await flush();
  expect(sessionCalls.some(c=>c.method==='transition'&&c.progress===120/233)).toBe(true);
  expect(sessionCalls.filter(c=>c.method==='setBounds')).toHaveLength(0);
 }finally{sessionPort.setBounds=saved;}
});

test('DYDRAG a cold neighbour joins the strip before release without a late bounds reset',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const savedPrepare=sessionPort.prepare,savedBounds=sessionPort.setBounds;let ready!:()=>void;const gate=new Promise<void>(r=>ready=r);
 sessionPort.prepare=(options:any)=>{const op=savedPrepare(options);return options.prewarm?{...op,result:gate.then(()=>op.result)}:op;};
 sessionPort.setBounds=async(id:string)=>{sessionCalls.push({method:'setBounds',id});return sessionValue(id);};
 try {
  const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:source('a'),width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onSelectTarget:()=>{},onPrepareAdjacent:async d=>({key:d==='next'?'b':'z',source:source(d==='next'?'b':'z')})});});
  await flush();const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-100});await flush();
  expect(sessionCalls.filter(c=>c.method==='transition')).toHaveLength(0);sessionCalls.length=0;
  ready();await flush();await flush();
  const index=sessionCalls.findIndex(c=>c.method==='transition');expect(index).toBeGreaterThanOrEqual(0);
  expect(sessionCalls[index]).toMatchObject({progress:100/233,direction:'up',trackPointer:true});
  expect(sessionCalls.slice(index+1).some(c=>c.method==='setBounds')).toBe(false);
 } finally {sessionPort.prepare=savedPrepare;sessionPort.setBounds=savedBounds;}
});

test('DYHIT release adopts an already decoded slot while neighbour resolution remains pending',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const {DouyinVideoSessionPool}=await import('../src/ui/douyin/video-sessions.ts');
 const pool=new DouyinVideoSessionPool({...sessionPort,capabilities:async()=>({decoderLimit:3,maxSessions:3,surfacePromotion:true,verticalTransition:true})}as any);
 const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
 let decodedSelection:any;
 createRoot(stop=>{stops.push(stop);const [current,setCurrent]=createSignal(source('a'));return VideoPlayerScreen({initialPool:pool,get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},
  onAdjacentKey:d=>d==='next'?'b':'z',onPrepareAdjacent:()=>new Promise(()=>{}),
  onSelectTarget:(_d,_n,decoded)=>{decodedSelection=decoded;if(decoded)setCurrent(decoded.source as ReturnType<typeof source>);},
 });});await flush();
 await pool.prewarm({key:'b',source:source('b')},{...source('b'),respectSilentMode:true,bounds:{x:0,y:0,width:233,height:233}},'next');
 const g=gestures[0];g.onPanStart({dy:-12});g.onPanMove({dy:-116});g.onPanEnd({vy:-500});await flush();
 expect(decodedSelection?.key).toBe('b');expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(1);expect(sessionCalls.filter(c=>c.method==='prepare'&&!c.prewarm)).toHaveLength(1);
});

test('DYFRAME decoded-cache receipt uncovers the selected video before its live decoder is ready',async()=>{
 initial='available';current={...state('buffering'),hasRenderedFirstFrame:false,sourceGeneration:71};heldPrepare=new Promise(()=>{});
 let presented=0;
 createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'https://fixture/cached',title:'cached'},width:233,height:233,active:true,offset:0,round:true,onFirstFrame:()=>presented++});});
 await flush();expect(presented).toBe(0);
 for(const listener of frameEvents)listener({...current,hasCachedFirstFrame:true,presented:true});
 await flush();expect(presented).toBe(1);expect(current.hasRenderedFirstFrame).toBe(false);
});


test('DYFRAME cached frame keeps the live decoder recovery deadline active',async()=>{
 heldPrepare=new Promise(()=>{});
 mount('available','https://fixture/cached',true,'douyin',Date.now()+1000);await flush();
 for(const listener of frameEvents)listener({...current,hasCachedFirstFrame:true,presented:true});
 await flush();const before=legacyStops;
 for(const tick of [...ticks])tick();await flush();
 expect(legacyStops).toBeGreaterThan(before);expect(plays).toBe(0);
});


for(const sessions of [false,true])test(`DYBACK committed downward boundary exits once and stops ${sessions?'session':'legacy'} playback`,async()=>{
 sessionsCapable=sessions;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];legacyStops=0;sessionReleases=0;pauses=0;plays=0;
 let exits=0;let isActive!:()=>boolean;
 createRoot(stop=>{stops.push(stop);const [active,setActive]=createSignal(true);isActive=active;return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'local/first',awemeId:'first',title:'first'},width:233,height:233,get active(){return active();},offset:0,round:true,
  canSelectTarget:()=>true,onPrevious:()=>{},onNext:()=>{},onAdjacentKey:()=>undefined,onSelectTarget:(direction)=>{expect(direction).toBe('previous');exits++;setActive(false);},
 });});await flush();const g=gestures[0],playing=plays;
 for(let n=0;n<50;n++){g.onPanStart({dy:12});g.onPanMove({dy:116});g.onPanEnd({vy:500});await flush();}
 expect(exits).toBe(1);expect(isActive()).toBe(false);
 if(sessions)expect(sessionReleases).toBeGreaterThan(0);else expect(legacyStops).toBeGreaterThan(0);
 ticks.splice(0).forEach(t=>t());await flush();expect(plays).toBe(playing);
});

for(const cancel of [true,false])test(`DYBACK ${cancel?'cancelled':'below-threshold'} downward drag keeps the first item playing`,async()=>{
 sessionsCapable=false;initial='available';gestures.length=0;ticks=[];legacyStops=0;pauses=0;retires=0;let exits=0;
 const realNow=Date.now;let now=1000;Date.now=()=>now;
 try{
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'local/first',title:'first'},width:233,height:233,active:true,offset:0,round:true,canSelectTarget:()=>true,onPrevious:()=>{},onSelectTarget:()=>{exits++;}});});await flush();
  const g=gestures[0],stopped=legacyStops;g.onPanStart({dy:12});g.onPanMove({dy:cancel?116:30});if(cancel)g.onCancel();else g.onPanEnd({vy:0});
  for(let n=0;n<300;n+=16){now+=16;ticks.splice(0).forEach(t=>t());await flush();}
  expect(exits).toBe(0);expect(pauses).toBe(0);expect(legacyStops).toBe(stopped);expect(retires).toBe(0);expect(current.state).toBe('playing');
 }finally{Date.now=realNow;}
});

test('DYFIT sends the current mode to cached neighbours without preparing them again',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';sessionCalls.length=0;sessionStates.clear();gestures.length=0;ticks=[];
 const saved=sessionPort.setTransform;const transforms:any[]=[];
 sessionPort.setTransform=async(id:string,...rest:any[])=>{transforms.push({id,...rest[0]});return sessionValue(id);};
 try{
  const source={platform:'douyin' as const,immersive:true,title:'a',awemeId:'a',url:'https://video/a'};
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true,onNext(){},onPrevious(){},onPrepareAdjacent:async direction=>({key:direction,source:{...source,url:'https://video/'+direction,awemeId:direction}})});});
  await flush();await flush();const before=sessionCalls.filter(c=>c.method==='prepare').length;expect(before).toBe(2);
  for(const [icon,mode] of [['fullscreen','expanded'],['panorama','shrunk'],['fullscreen-exit','standard']]){
   const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src===`../assets/icons/player-${icon}.svg`));expect(button).toBeDefined();button!.props.onPress();await flush();
   const ids=sessionCalls.filter(c=>c.method==='prepare').map(c=>c.sessionId);for(const id of ids)expect(transforms.filter(t=>t.id===id).at(-1)?.scaleMode).toBe(mode);
   expect(sessionCalls.filter(c=>c.method==='prepare')).toHaveLength(before);
  }
 }finally{sessionPort.setTransform=saved;}
});

test('DYWAIT-B a failed hidden transform stays silent while the active video plays',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';sessionCalls.length=0;sessionStates.clear();
 const saved=sessionPort.setTransform;let hiddenFailures=0;
 sessionPort.setTransform=async(id:string)=>{const value=sessionValue(id);if(value.prewarming||value.state==='prewarmed'){hiddenFailures++;throw {code:'transport'};}return value;};
 try{
  let handle:any;const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,awemeId:'active',url:'https://fixture/active',title:'active'},width:233,height:233,active:true,offset:0,round:true,ref:h=>handle=h,onPrepareAdjacent:async()=>({key:'next',source:{platform:'douyin',immersive:true,awemeId:'next',url:'https://fixture/next',title:'next'}})});});
  for(let i=0;i<6;i++)await flush();const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-fullscreen.svg'));expect(button).toBeDefined();button!.props.onPress();await flush();
  expect(hiddenFailures).toBeGreaterThan(0);expect(nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join(' ')).not.toContain('播放失败');
  expect([...sessionStates.values()].some(v=>v.state==='playing')).toBe(true);
 }finally{sessionPort.setTransform=saved;}
});
test('DYWAIT-B foreground retry recreates an unchanged source when its route callback resolves',async()=>{
 nextError={code:'decode_error'};const f=mount('available','https://fixture/foreground',true);await flush();expect(f.text()).toContain('播放失败');
 const before=prepares.length;f.press('重试');await flush();expect(retries).toBe(1);expect(prepares.length).toBe(before+1);expect(current.state).toBe('playing');expect(f.text()).not.toContain('播放失败');
});

test('DYWAIT foreground preparation failure stays on the player with a working retry',async()=>{
 initial='available';prepares=[];current=state('idle');let retried=0;
 const actual={platform:'douyin' as const,immersive:true,title:'ready',url:'https://fixture/ready'};
 const root=createRoot(stop=>{stops.push(stop);const [source,setSource]=createSignal<any>({...actual,url:undefined,previewOnly:true,preparationError:{code:'decode_error'}});return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true,onRetry:async()=>{retried++;setSource(actual);}});});
 await flush();expect(nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join(' ')).toContain('播放失败');expect(prepares).toHaveLength(0);
 const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Text'&&c.props.children==='重试'));expect(button).toBeDefined();button!.props.onPress();await flush();expect(retried).toBe(1);expect(prepares).toHaveLength(1);expect(current.state).toBe('playing');
});

function mountVolumePlayer(startVolumeLimit?: number | null) {
 initial = 'available'; prepares = []; plays = 0; current = state('idle');
 const [source, setSource] = createSignal<PlaybackSource>({
  platform: 'douyin', immersive: true, url: 'https://fixture/volume/a', title: 'A',
  startVolumeLimit, digitalCrownVolume: true,
 });
 let handle!: VideoPlayerHandle;
 const root = createRoot(stop => {
  stops.push(stop);
  return VideoPlayerScreen({
   get source() { return source(); }, width: 233, height: 233,
   active: true, offset: 0, round: false, pauseOnDetail: false, ref: value => { handle = value; },
  });
 });
 return {
  next: () => setSource({ ...source(), url: 'https://fixture/volume/b', title: 'B' }),
  crown: (step: number) => handle.onCrown(step * 15_000),
  render: () => nodes(root),
  press: (label: string, scope: unknown = root) => {
   const buttons = nodes(scope).filter(node => node.props.onPress);
   const button = buttons.find(node => node.props.accessibilityLabel === label || node.props.debugName === label)
    ?? buttons.find(node => nodes(node.props.children).some(child => child.kind === 'Text' && child.props.children === label));
   expect(button).toBeDefined();
   button!.props.onPress();
  },
 };
}

for (const transition of ['next video', 'weak-network retry']) {
 test(`video volume drops the queued zero write across ${transition}`, async () => {
  const f = mountVolumePlayer();
  await flush();
  const writes: number[] = [];
  let finish!: (value: typeof current) => void;
  const original = video.setVolume;
  video.setVolume = async (target: number) => {
   writes.push(target);
   return new Promise(resolve => {
    if (writes.length === 1) finish = resolve;
   });
  };
  try {
   const firstTarget = 2 / 15;
   for (let step = 0; step < 10; step++) f.crown(-1);
   expect(writes).toEqual([firstTarget]);
   if (transition === 'weak-network retry') {
    current = { ...current, state: 'error', errorCode: 'network_error' };
    jankStateChanged(current);
    await flush();
   }
   let finishPrepare!: (value: typeof current) => void;
   heldPrepare = new Promise(resolve => { finishPrepare = resolve; });
   if (transition === 'next video') f.next();
   else f.press('重试');
   await flush();
   expect(prepares).toHaveLength(2);
   finish({ ...state('playing'), volume: firstTarget });
   await flush();
   expect(writes).toEqual([firstTarget]);
   finishPrepare(current = { ...state('ready'), volume: undefined });
   await flush();
   expect(writes).toEqual([firstTarget]);
  } finally {
   heldPrepare = undefined;
   video.setVolume = original;
  }
 });
}

test('cold video ignores crown and detail steppers until it knows the system volume', async () => {
 let finishPrepare!: (value: typeof current) => void;
 heldPrepare = new Promise(resolve => { finishPrepare = resolve; });
 const writes: number[] = [];
 const original = video.setVolume, originalPlay = video.play, now = Date.now;
 let time = 1000;
 Date.now = () => time;
 video.play = async () => current = { ...current, state: 'playing' };
 video.setVolume = async (target: number) => {
  writes.push(target);
  return current = { ...current, volume: target };
 };
 try {
  const f = mountVolumePlayer();
  await flush();
  f.crown(1);
  await flush();
  const gestureCount = gestures.length;
  f.press('详情与播放控制');
  time += 400; frames.slice().forEach(frame => frame());
  const detail = f.render().filter(node => node.props.debugName === 'PlayerDetailPanel').at(-1);
  const panel = gestures.slice(gestureCount).filter(gesture => gesture.axis === 'any' && gesture.onPanStart).at(-1);
  expect(detail).toBeDefined();
  expect(panel).toBeDefined();
  panel.onPanStart({ dy: -100 });
  panel.onPanMove({ dy: -250, fdy: -250 });
  await flush();
  f.press('PlayerDetail-volume-plus', detail);
  await flush();
  expect(writes).toEqual([]);
  finishPrepare(current = { ...state('ready'), volume: 0 });
  await flush();
  f.press('PlayerDetail-volume-minus', detail);
  await flush();
  f.press('PlayerDetail-volume-plus', detail);
  await flush();
  expect(writes).toEqual([1 / 15]);
 } finally {
  heldPrepare = undefined;
  video.setVolume = original; video.play = originalPlay; Date.now = now;
 }
});

for (const useSessions of [false, true]) {
 for (const [limit, initialIndex, expectedIndex] of [[0, 8, 0], [10, 8, 2], [30, 8, 5], [30, 2, 2], [null, 8, 8]] as const) {
  test(`video start limit ${limit}, initial volume ${initialIndex}, sessions=${useSessions}`, async () => {
   sessionsCapable = useSessions; decoderLimit = useSessions ? 3 : 1; sessionCalls.length = 0;
   const writes: number[] = [];
   let index: number = initialIndex;
   let reads = 0;
   let playedAt: number | undefined;
   let finishRead!: () => void, finishWrite!: () => void;
   const pendingRead = new Promise<void>(resolve => { finishRead = resolve; });
   const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve; });
   readMusicVolume = async () => { reads++; await pendingRead; return { min: 0, max: 15, current: index, fixed: false }; };
   setMusicVolume = async value => { writes.push(value); await pendingWrite; index = value; return { min: 0, max: 15, current: index, fixed: false }; };
   const legacyPlay = video.play, sessionPlay = sessionPort.play;
   video.play = async () => { playedAt = index; return legacyPlay(); };
   sessionPort.play = async id => { playedAt = index; return sessionPlay(id); };
   try {
    const f = mountVolumePlayer(limit);
    for (let turn = 0; turn < 4; turn++) await flush();
    expect(reads).toBe(limit === null ? 0 : 1);
    expect(writes).toEqual([]);
    if (limit !== null) {
     expect(playedAt).toBeUndefined();
     expect(plays).toBe(0);
     expect(sessionCalls.filter(call => call.method === 'prepare' && !call.prewarm).every(call => !call.autoplay)).toBe(true);
    }
    finishRead();
    for (let turn = 0; turn < 4; turn++) await flush();
    expect(writes).toEqual(initialIndex === expectedIndex ? [] : [expectedIndex]);
    if (initialIndex !== expectedIndex) expect(playedAt).toBeUndefined();
    finishWrite();
    await flush();
    if (!useSessions || limit !== null) expect(playedAt).toBe(expectedIndex);
    else expect(sessionCalls.find(call => call.method === 'prepare' && !call.prewarm)?.autoplay).toBe(true);
    f.next();
    await flush();
    expect(reads).toBe(limit === null ? 0 : 1);
   } finally {
    video.play = legacyPlay; sessionPort.play = sessionPlay;
    readMusicVolume = defaultMusicVolume; setMusicVolume = defaultSetMusicVolume;
   }
  });
 }
}

test('DYSILENT all platforms opt in and crown carries explicit up/down intent',async()=>{
 for(const platform of ['douyin','bili'] as const){
  initial='available';current=state('idle');const calls:any[]=[];let handle:any;
  const previous=video.setVolume;video.setVolume=async(...args:any[])=>{calls.push(args);return current;};
  try{
   createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform,url:'local-complete.mp4',title:'local',digitalCrownVolume:true,resumePositionMs:100},width:233,height:233,active:true,offset:0,round:true,ref:v=>handle=v});});
   await flush();expect(prepares.at(-1).respectSilentMode).toBe(true);
   expect(handle.onCrown(45_000)).toBe(true);await flush();expect(calls.at(-1)[1]).toBe(1);
   expect(handle.onCrown(-45_000)).toBe(true);await flush();expect(calls.at(-1)[1]).toBe(-1);
  }finally{stops.pop()!();video.setVolume=previous;}
 }
});

for(const platform of ['douyin','bili','rss'] as const)test(`DYBACK ${platform} expanded landscape back gate matches horizontal pan ownership`,async()=>{
 initial='available';sessionsCapable=false;gestures.length=0;
 const savedPlay=video.play;video.play=async()=>current={...state('playing'),width:1920,height:1080};
 try{
  let handle:any;const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform,immersive:platform==='douyin',title:'local',url:'file:///fixture.mp4'},width:233,height:233,active:true,offset:0,round:true,ref:h=>handle=h});});
  await flush();expect(handle.canSwipeBack()).toBe(true);
  const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-fullscreen.svg'));
  expect(button).toBeDefined();button!.props.onPress();await flush();
  const panGesture=gestures.find(g=>g.axis==='x');
  expect(!!panGesture.region.rect()).toBe(platform!=='douyin');
  expect(handle.canSwipeBack()).toBe(platform==='douyin');
  if(platform!=='douyin'){panGesture.onPanStart();panGesture.onPanMove({dx:10000});expect(handle.canSwipeBack()).toBe(true);}
 }finally{video.play=savedPlay;}
});

for(const useSessions of [false,true])test(`DYZOOM mode survives source replacement sessions=${useSessions}`,async()=>{
 sessionsCapable=useSessions;decoderLimit=3;initial='available';sessionCalls.length=0;sessionStates.clear();
 const transforms:any[]=[];const saved=video.setTransform,sessionSaved=sessionPort.setTransform;
 video.setTransform=async(v?:any)=>{transforms.push(v);};sessionPort.setTransform=async(id:string,v?:any)=>{transforms.push(v);return sessionValue(id);};
 try {
  let select!:(v:any)=>void;
  const root=createRoot(stop=>{stops.push(stop);const [source,set]=createSignal({platform:'douyin' as const,immersive:true,url:'local/a.mp4',title:'a'});select=set;return VideoPlayerScreen({get source(){return source();},width:233,height:233,active:true,offset:0,round:true});});
  await flush();
  const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-fullscreen.svg'));expect(button).toBeDefined();button!.props.onPress();await flush();
  expect(transforms.at(-1).scaleMode).toBe('expanded');
  select({platform:'douyin',immersive:true,url:'local/b.mp4',title:'b'});await flush();await flush();expect(transforms.at(-1).scaleMode).toBe('expanded');
 } finally {video.setTransform=saved;sessionPort.setTransform=sessionSaved;}
});

for(const useSessions of [false,true])test(`DYZOOM rotation sends destination geometry before the first angle frame sessions=${useSessions}`,async()=>{
 sessionsCapable=useSessions;decoderLimit=3;initial='available';const saved=video.setTransform,sessionSaved=sessionPort.setTransform;const transforms:any[]=[];video.setTransform=async(v?:any)=>{transforms.push(v);};sessionPort.setTransform=async(id:string,v?:any)=>{transforms.push({...v,sessionId:id});return sessionValue(id);};
 const realNow=Date.now;let now=1000;Date.now=()=>now;
 try {
  const source={platform:'douyin' as const,immersive:true,awemeId:'a',url:'local/a.mp4',title:'a'};
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:200,active:true,offset:0,round:true,onNext(){},onPrepareAdjacent:async()=>({key:'b',source:{...source,awemeId:'b',url:'local/b.mp4'}})});});await flush();await flush();
  const adjacent=useSessions?sessionCalls.filter(c=>c.method==='prepare'&&c.prewarm).at(-1)?.sessionId:undefined;
  if(useSessions)expect(adjacent).toBeDefined();
  for(const [from,target] of [[0,90],[90,180],[180,270],[270,0]]) {
   transforms.length=0;
   const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-rotate.svg'));button!.props.onPress();await flush();
   expect(transforms[0]?.scaleRotationDeg).toBe(target);expect(transforms[0]?.rotationDeg).toBe(from);
   for(let i=0;i<21;i++){now+=15;frames.forEach(fn=>fn());await flush();}
   expect(transforms.length).toBeGreaterThan(2);expect(transforms.every(v=>v.scaleRotationDeg===target)).toBe(true);expect(transforms.at(-1).rotationDeg).toBe(target);
   if(useSessions){
    const hidden=transforms.filter(t=>t.sessionId===adjacent);
    expect(hidden.map(t=>t.rotationDeg)).toEqual([target]);
   }
  }
 }finally {Date.now=realNow;video.setTransform=saved;sessionPort.setTransform=sessionSaved;}
});

for(const useSessions of [false,true])test(`RVDYZOOM settled scaled playback never prepares or transforms on idle guest frames sessions=${useSessions}`,async()=>{
 sessionsCapable=useSessions;decoderLimit=3;initial='available';prepares=[];sessionCalls.length=0;sessionStates.clear();
 const saved=video.setTransform,sessionSaved=sessionPort.setTransform;let transforms=0;
 video.setTransform=async()=>{transforms++;};sessionPort.setTransform=async(id:string)=>{transforms++;return sessionValue(id);};
 try {
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,url:'local/review.mp4',title:'local'},width:233,height:200,active:true,offset:0,round:true});});await flush();
  for(const icon of ['fullscreen','panorama','fullscreen-exit']) {
   const button=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src===`../assets/icons/player-${icon}.svg`));expect(button).toBeDefined();button!.props.onPress();await flush();
   const prepared=prepares.length+sessionCalls.filter(c=>c.method==='prepare').length,before=transforms;
   for(let frame=0;frame<120;frame++){frames.forEach(fn=>fn());await flush();}
   expect(transforms).toBe(before);expect(prepares.length+sessionCalls.filter(c=>c.method==='prepare').length).toBe(prepared);
  }
 } finally {video.setTransform=saved;sessionPort.setTransform=sessionSaved;}
});

for(const allowed of [false,true])test(`R09 sessions honor background permission ${allowed} and release only disallowed active playback`,async()=>{
 sessionsCapable=true;decoderLimit=3;sessionCalls.length=0;sessionStates.clear();initial='available';
 mountRetained('douyin',allowed);await flush();await flush();
 const active=sessionCalls.find(c=>c.method==='prepare'&&!c.prewarm);expect(active?.backgroundPlayback).toBe(allowed);
 const releases=sessionReleases;
 lifecycleState='background';lifecycleListeners.forEach(fn=>fn('background'));await flush();
 if(allowed)expect(sessionReleases).toBe(releases);else expect(sessionReleases).toBeGreaterThan(releases);
});

for(const direction of ['up','down'] as const)test(`DYSWIPE ghost guest preview is absent throughout ${direction} drag and settle`,async()=>{
 sessionsCapable=false;initial='available';gestures.length=0;ticks=[];current=state('idle');
 const realNow=Date.now;let time=1000;Date.now=()=>time;
 try{
  const source={platform:'douyin' as const,immersive:true,previewOnly:true,awemeId:'offline-a',title:'offline',posterUrl:'file:///cover.png',videoWidth:320,videoHeight:180,
   previewFrame:{entryId:'offline-a',frame:{available:true as const,kind:'actual_frame' as const,path:'offline-frame.png',width:320,height:180,positionMs:0,capturedAt:0,capturedGeneration:1}}};
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{}});});
  await flush();expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(1);
  const g=gestures[0],sign=direction==='up'?-1:1;g.onPanStart({dy:sign});
  for(let i=1;i<=20;i++){g.onPanMove({dy:sign*i*8});await flush();expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);}
  g.onCancel();for(let i=0;i<20;i++){time+=10;ticks.splice(0).forEach(t=>t());await flush();if(i<10)expect(nodes(root).filter(n=>n.kind==='Poster')).toHaveLength(0);}
 }finally{Date.now=realNow;}
});
test('NOPLAY native video swipe uses the active viewport when the guest hit belongs to another scene node',async()=>{
 const base=Bun.resolveSync('@pocketjs/framework/gesture',import.meta.dir).replace(/gesture\.ts$/,'');
 mock.module(base+'input.ts',()=>({resolveTouchHit:()=>occludingHit}));
 const core=await import(base+'gesture-core.ts'),touch=await import(base+'touch.ts'),clock=await import(base+'clock.ts');
 core.resetGestures();touch.__resetTouches();clock.resetClock();gestures.length=0;initial='available';prepares=[];current=state('idle');
 let root:any;createRoot(stop=>{stops.push(stop);root=VideoPlayerScreen({source:{platform:'douyin',awemeId:'fixture',url:'https://video/current',title:'fixture',immersive:true},width:233,height:233,active:true,offset:0,round:true});});
 root.props.ref({id:101,parent:null});await flush();occludingHit={id:202,parent:null};let starts=0;
 const options=gestures[0];const observed=Object.create(options);observed.onPanStart=(c:any)=>{starts++;options.onPanStart(c);};core.attachGesture(observed);
 const pump=(y?:number)=>{clock.__advanceClock();touch.__setTouches(y===undefined?[]:[touch.__packTouch(1,116,y)]);core.__runGestures();};
 try{pump(165);pump(140);pump(100);pump();expect(starts).toBe(1);}
 finally{occludingHit=null;core.resetGestures();touch.__resetTouches();}
});
test('NOPLAY a missing replacement session falls back to legacy playback of the selected video',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();prepares=[];
 const savedPromote=sessionPort.promote;sessionPort.promote=async()=>{throw Object.assign(new Error('unknown_replace_session'),{code:'invalid_argument'});};
 const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
 try{
  createRoot(stop=>{stops.push(stop);const [value,setValue]=createSignal(source('a'));return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onPrepareAdjacent:async()=>({key:'b',source:source('b')}),onSelectTarget:(_d,_n,decoded)=>{if(decoded)setValue(decoded.source as ReturnType<typeof source>);}});});
  await flush();await flush();const gesture=gestures[0];gesture.onPanStart({dy:-12});gesture.onPanMove({dy:-116});await flush();gesture.onPanEnd({vy:-500});
  for(let n=0;n<5;n++)await flush();expect(prepares.at(-1)?.url).toBe('managed/b');
 }finally{sessionPort.promote=savedPromote;}
});

test('a rejected adjacent metadata promise does not poison later explicit paging intent',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});let calls=0;
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:source('a'),width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},onAdjacentKey:(direction,distance=1)=>direction==='next'&&distance===1?'b':undefined,
  onPrepareAdjacent:async(direction,distance=1)=>{if(direction!=='next'||distance!==1)return;if(++calls===1)throw Error('optional metadata unavailable');return {key:'b',source:source('b')};},
 });});
 for(let i=0;i<5;i++)await flush();gestures[0].onPanStart({dy:-12});gestures[0].onPanMove({dy:-80});for(let i=0;i<5;i++)await flush();
 expect(calls).toBeGreaterThanOrEqual(2);expect(nodes(root).filter(n=>n.kind==='Text').map(n=>n.props.children).join(' ')).not.toContain('播放失败');
});


test('NOPLAY terminal-only displacement commits one page without inventing a two-page fling',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();ticks=[];
 const original=Date.now;let time=1000;Date.now=()=>time;
 try{
  const source=(key:string)=>({platform:'douyin' as const,immersive:true,awemeId:key,url:'managed/'+key,title:key});let selected='a';
  createRoot(stop=>{stops.push(stop);const [value,setValue]=createSignal(source('a'));return VideoPlayerScreen({get source(){return value();},width:233,height:233,active:true,offset:0,round:true,onNext:async()=>{},onPrepareAdjacent:async(_direction,distance=1)=>({key:distance===2?'c':'b',source:source(distance===2?'c':'b')}),onPromoteAdjacent:async target=>{selected=target.key;setValue(target.source as ReturnType<typeof source>);return true;}});});
  await flush();const g=gestures[0];g.onPanStart({dy:-12,frames:1});g.onPanMove({dy:-100,frames:1});g.onPanEnd({vy:-6000,frames:1});await flush();
  for(let i=0;i<20&&selected==='a';i++){time+=16;ticks.splice(0).forEach(f=>f());await flush();}
  expect(selected).toBe('b');expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(1);
 }finally{Date.now=original;}
});

const rotatedSwipes = [
 {angle:0, turns:0, width:233, height:200, up:[0,-1]},
 {angle:90, turns:1, width:233, height:200, up:[1,0]},
 {angle:180, turns:2, width:233, height:200, up:[0,1]},
 {angle:270, turns:3, width:233, height:200, up:[-1,0]},
 {angle:0, turns:4, width:233, height:200, up:[0,-1]},
] as const;

for(const [immersive,useSessions] of [[true,false],[true,true],[false,false]] as const)for(const {angle,turns,width,height,up} of rotatedSwipes)
for(const direction of ['next','previous'] as const){
 test(`DYROTATE ${angle}° after ${turns} turns ${direction} keeps the rotation immersive=${immersive} sessions=${useSessions}`,async()=>{
  sessionsCapable=useSessions;decoderLimit=3;initial='available';gestures.length=0;
  sessionCalls.length=0;sessionStates.clear();boundsCalls.length=0;prepares=[];
  const savedNow=Date.now;let now=1000;Date.now=()=>now;
  try{
   const source=(id:string)=>({platform:'douyin' as const,immersive,awemeId:id,url:'managed/'+id,title:id});
   const adjacent={next:source('b'),previous:source('z')};
   let selection:string|undefined;
   let handle!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
   const root=createRoot(stop=>{
    stops.push(stop);
    const [activeSource,setSource]=createSignal(source('a'));
    return VideoPlayerScreen({
     get source(){return activeSource();},width,height,active:true,offset:0,round:true,
     ref:value=>{handle=value;},onNext:()=>{},onPrevious:()=>{},
     onPrepareAdjacent:async d=>({key:adjacent[d].awemeId,source:adjacent[d]}),
     onSelectTarget:(d,distance,decoded)=>{
      expect(distance).toBe(1);selection=d;
      setSource((decoded?.source ?? adjacent[d]) as ReturnType<typeof source>);
     },
    });
   });
   await flush();await flush();
   const rotateButton=nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children)
    .some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-rotate.svg'));
   for(let step=0;step<turns;step++){
    rotateButton!.props.onPress();await flush();now+=300;frames.forEach(fn=>fn());await flush();
   }
   const sign=direction==='next'?1:-1;
   const dx=up[0]*sign*100,dy=up[1]*sign*100;
   const gesture=gestures[0];
   gesture.onDown();gesture.onPanStart({dx,dy});gesture.onPanMove({dx,dy});await flush();
   const dragBounds=boundsCalls.at(-1);
   const transition=sessionCalls.filter(c=>c.method==='transition').at(-1);
   gesture.onUp({dx,dy});gesture.onPanEnd({dx,dy,vx:up[0]*sign*500,vy:up[1]*sign*500});await flush();await flush();
   expect(selection).toBe(direction);
   if(useSessions)expect(transition).toMatchObject({direction:direction==='next'?'up':'down',rotationDeg:angle,progress:100/(up[0]?width:height)});
   else{
    expect(dragBounds.translateX).toBeCloseTo(dx);
    expect(dragBounds.translateY).toBeCloseTo(dy);
    expect(dragBounds.pagerOffset.x).toBeCloseTo(dx);
    expect(dragBounds.pagerOffset.y).toBeCloseTo(dy);
    expect(dragBounds.roundClip).toEqual({cx:width/2,cy:height/2,radius:height/2});
   }
   expect(handle.gestureRotation()).toBe(angle);
   const replacement=useSessions?sessionCalls.find(c=>c.method==='promote'):prepares.at(-1);
   expect(replacement?.transform?.rotationDeg).toBe(angle);
   expect(replacement?.bounds).toMatchObject({translateX:0,translateY:0});
   stops.pop()!();await flush();
   createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:source('a'),width,height,active:true,offset:0,round:true,ref:value=>{handle=value;}});});
   await flush();expect(handle.gestureRotation()).toBe(0);
  }finally{Date.now=savedNow;}
 });
}

test('DYROTATE switching during a rotation tween uses its destination on both surfaces',async()=>{
 sessionsCapable=true;decoderLimit=3;initial='available';gestures.length=0;sessionCalls.length=0;sessionStates.clear();
 const savedNow=Date.now;let now=1000;Date.now=()=>now;
 try{
  const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
  const next=source('b');
  let handle!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
  const root=createRoot(stop=>{
   stops.push(stop);const [activeSource,setSource]=createSignal(source('a'));
   return VideoPlayerScreen({
    get source(){return activeSource();},width:233,height:233,active:true,offset:0,round:true,
    ref:value=>{handle=value;},onNext:()=>{},
    onPrepareAdjacent:async()=>({key:'b',source:next}),
    onSelectTarget:()=>{setSource(next);},
   });
  });
  await flush();await flush();
  nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children)
   .some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-rotate.svg'))!.props.onPress();
  await flush();now+=60;frames.forEach(fn=>fn());await flush();
  const intermediate=handle.gestureRotation();expect(intermediate).toBeGreaterThan(0);expect(intermediate).toBeLessThan(90);
  const radians=intermediate*Math.PI/180;
  const dx=100*Math.sin(radians),dy=-100*Math.cos(radians);
  const gesture=gestures[0];
  gesture.onDown();gesture.onPanStart({dx,dy});gesture.onPanMove({dx,dy});await flush();
  expect(sessionCalls.filter(c=>c.method==='transition').at(-1)).toMatchObject({rotationDeg:90,trackPointer:false});
  expect(handle.gestureRotation()).toBe(90);
  gesture.onUp({dx,dy});gesture.onPanEnd({dx,dy});await flush();await flush();
  expect(sessionCalls.find(c=>c.method==='promote')?.transform?.rotationDeg).toBe(90);
  now+=300;frames.forEach(fn=>fn());await flush();expect(handle.gestureRotation()).toBe(90);
 }finally{Date.now=savedNow;}
});

for(const useSessions of [false,true])for(const {angle:start,up} of rotatedSwipes.slice(0,3)){
 test(`DYROT2 cancelled outgoing transform preserves the latest angle from ${start}° sessions=${useSessions}`,async()=>{
  initial='available';sessionsCapable=useSessions;decoderLimit=3;gestures.length=0;sessionCalls.length=0;sessionStates.clear();
  const savedTransform=video.setTransform,savedSessionTransform=sessionPort.setTransform,savedNow=Date.now;
  let now=1000;Date.now=()=>now;
  const angles:number[]=[];
  let block=false,rejectOld!:(error:unknown)=>void;
  const record=async(options?:any)=>{
   if(block){block=false;await new Promise<void>((_,reject)=>{rejectOld=reject;});}
   angles.push(options.rotationDeg);
  };
  video.setTransform=record;
  sessionPort.setTransform=async(id:string,options?:any)=>{
   if(sessionValue(id).presented)await record(options);
   return sessionValue(id);
  };
  try{
   const source=(id:string)=>({platform:'douyin' as const,immersive:true,awemeId:id,url:'managed/'+id,title:id});
   const next=source('b');
   let selected='a';
   let handle!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
   const root=createRoot(dispose=>{
    stops.push(dispose);
    const [activeSource,setSource]=createSignal(source('a'));
    return VideoPlayerScreen({get source(){return activeSource();},width:233,height:233,round:true,active:true,offset:0,
     ref:value=>{handle=value;},onNext:()=>{},onPrepareAdjacent:async()=>({key:'b',source:next}),
     onSelectTarget:(_direction,_distance,prepared)=>{
      selected='b';setSource((prepared?.source??next) as ReturnType<typeof source>);
     }});
   });
   await flush();await flush();
   const rotate=()=>nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&nodes(n.props.children)
    .some(c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-rotate.svg'))!.props.onPress();
   const settle=async()=>{now+=320;frames.forEach(fn=>fn());await flush();};
   for(let i=0;i<start;i+=90){rotate();await settle();}
   expect(angles.at(-1)).toBe(start);
   block=true;rotate();await flush();
   const swipe={dx:up[0]*100,dy:up[1]*100,vx:up[0]*500,vy:up[1]*500};
   const gesture=gestures[0];
   gesture.onDown();gesture.onPanStart(swipe);gesture.onPanMove(swipe);await flush();
   gesture.onUp(swipe);gesture.onPanEnd(swipe);await flush();await flush();
   expect(selected).toBe('b');expect(handle.gestureRotation()).toBe(start+90);
   if(useSessions)expect(sessionCalls.filter(c=>c.method==='promote')).toHaveLength(1);
   rotate();await settle();
   const latest=(start+180)%360;
   expect(handle.gestureRotation()%360).toBe(latest);
   rejectOld({code:'cancelled'});await flush();
   expect(angles.at(-1)).toBe(latest);
  }finally{
   video.setTransform=savedTransform;sessionPort.setTransform=savedSessionTransform;Date.now=savedNow;
  }
 });
}

test('GEMINI scaled picture controls and playback overlays share the tween pivot',async()=>{
 initial='available';prepares=[];current=state('idle');
 const savedNow=Date.now;let now=1000;Date.now=()=>now;
 try{
  let handle!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
  const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({
   source:{platform:'douyin',url:'file:///mock.mp4',title:'mock'},
   width:466,height:466,active:true,offset:0,round:false,ref:value=>{handle=value;},onNext:()=>{},
   onPrepareAdjacent:async()=>undefined,
  });});
  await flush();
  const findIcon=(icon:string)=>nodes(root).find(n=>n.kind==='View'&&n.props.onPress&&
   nodes(n.props.children).some(c=>c.kind==='Image'&&c.props.src===`../assets/icons/player-${icon}.svg`));
  findIcon('loop-off')!.props.onPress();
  current={...state('buffering'),buffered:false};await flush();
  const contains=(node:Node,predicate:(node:Node)=>boolean)=>nodes(node.props.children).some(predicate);
  for(let turn=0;turn<4;turn++){
   findIcon('rotate')!.props.onPress();
   for(const delta of [60,240]){
    now+=delta;frames.forEach(fn=>fn());await flush();
    const visible=nodes(root),angle=handle.gestureRotation();
    const controls=visible.find(n=>n.props.style?.scale===2&&contains(n,c=>c.props.debugName==='VideoPlayerRotate'));
    expect(controls?.props.style).toMatchObject({insetL:116.5,insetT:116.5,width:233,height:233,rotate:angle});
    const overlays=visible.find(n=>n.props.style?.rotate===angle&&
     contains(n,c=>c.kind==='Text'&&c.props.children==='单视频循环')&&
     contains(n,c=>c.kind==='Image'&&c.props.src==='../assets/icons/player-loading.svg'));
    expect(overlays?.props.style).toMatchObject({rotate:angle});
   }
  }
 }finally{Date.now=savedNow;}
});

test('playback control layout reuses unchanged time label widths across native state pushes',async()=>{
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'rss',title:'local',url:'file:///fixture.mp4'},width:233,height:233,active:true,offset:0,round:true});});
 await flush();
 trackTimeWidths=true;timeWidthReads=0;
 try{
  current={...state('playing'),positionMs:1100,durationMs:240000};
  jankStateChanged(current);
  const visible=nodes(root);
  const elapsed=visible.find(node=>node.kind==='Text'&&node.props.children==='0:01');
  const duration=visible.find(node=>node.kind==='Text'&&node.props.children==='4:00');
  const bar=visible.find(node=>node.kind==='View'&&node.props.class?.includes('bg-[#ff6700]'));
  expect(elapsed).toBeDefined();expect(duration).toBeDefined();expect(bar).toBeDefined();
  for(let n=0;n<10;n++){
   const positionMs=1100+n*50;
   current={...current,positionMs};
   jankStateChanged(current);
   expect(elapsed!.props.style.width).toBe(32);expect(duration!.props.style.width).toBe(32);
   expect(bar!.props.style.width).toBeCloseTo(positionMs/240000*106,5);
  }
  expect(timeWidthReads).toBe(2);
  jankStateChanged({...current,positionMs:3600000,durationMs:7200000});
  expect(elapsed!.props.children).toBe('1:00:00');
  expect(duration!.props.children).toBe('2:00:00');
  expect(elapsed!.props.style.width).toBe(56);expect(duration!.props.style.width).toBe(56);
  expect(timeWidthReads).toBe(4);
 }finally{trackTimeWidths=false;}
});

test('256 MB keeps a pixel-only reverse neighbour and presents it on the first down move',async()=>{
 const globals=globalThis as typeof globalThis & {pod?:{memoryBudgetBytes?:()=>number}};
 const savedPod=globals.pod,savedRelease=sessionPort.release;
 globals.pod={...savedPod,memoryBudgetBytes:()=>256_000_000};
 sessionsCapable=true;decoderLimit=2;independentKeyframes=true;
 sessionCalls.length=0;sessionStates.clear();gestures.length=0;initial='available';ticks=[];
 sessionPort.release=async (id?:string)=>{
  if(id)sessionStates.delete(id);
  return savedRelease();
 };
 try{
  const source=(index:number)=>({platform:'douyin' as const,immersive:true,awemeId:String(index),url:`local/${index}.mp4`,title:String(index)});
  let selected=2;
  createRoot(stop=>{
   stops.push(stop);
   const [current,setCurrent]=createSignal(source(selected));
   const adjacent=(direction:'next'|'previous')=>selected+(direction==='next'?1:-1);
   return VideoPlayerScreen({get source(){return current();},width:233,height:233,active:true,offset:0,round:true,onNext:()=>{},onPrevious:()=>{},
    onAdjacentKey:direction=>String(adjacent(direction)),
    onPrepareAdjacent:async direction=>({key:String(adjacent(direction)),source:source(adjacent(direction))}),
    onSelectTarget:(_direction,_distance,target)=>{
     expect(target?.key).toBe('1');
     selected=1;setCurrent(target!.source as ReturnType<typeof source>);
    },
   });
  });await flush();await flush();
  const previous=()=>sessionCalls.filter(x=>x.method==='prepare'&&x.url==='local/1.mp4').at(-1);
  expect(previous()).toMatchObject({prewarm:true,keyframeOnly:true,retainKeyframe:true});
  expect(sessionStates.size).toBe(3);
  expect([...sessionStates.values()].filter(s=>s.hasRenderedFirstFrame)).toHaveLength(2);

  dispatchMemoryPressure({t:'memory.pressure',level:2});await flush();
  expect(sessionStates.size).toBe(2);
  dispatchMemoryPressure({t:'memory.pressure',level:0});await flush();
  expect(sessionStates.size).toBe(3);

  const before=sessionCalls.length;
  const finger=gestures[0];
  finger.onPanStart({dy:12});await flush();
  expect(sessionCalls.slice(before).find(x=>x.method==='transition')).toMatchObject({
   direction:'down',progress:12/233,toSessionId:previous().sessionId,
  });
  expect(sessionStates.get(previous().sessionId)).toMatchObject({hasCachedFirstFrame:true,hasRenderedFirstFrame:false});
  finger.onPanMove({dy:120});finger.onPanEnd({vy:500});await flush();
  expect(selected).toBe(1);
  expect(sessionCalls.slice(before).find(x=>x.method==='promote')).toMatchObject({id:previous().sessionId});
 }finally{
  stops.pop()?.();
  sessionPort.release=savedRelease;
  globals.pod=savedPod;
 }
});

test('duplicate first frames make one functional capture, with a new exit frame after progress and no release diagnostics',async()=>{
 debugAllowed=false;captured=0;sampled=0;
 const source={platform:'douyin' as const,immersive:true,awemeId:'capture',title:'capture',url:'https://video/capture',previewFrame:{entryId:'capture',frame:{available:true as const,kind:'actual_frame' as const,path:'frame.png',width:200,height:200,positionMs:0,capturedAt:0,capturedGeneration:1}}};
 current=state('buffering');
 let finish!:(s:any)=>void;heldPrepare=new Promise(resolve=>finish=resolve);
 createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true});});
 const cached={...state('playing'),sourceGeneration:5,hasCachedFirstFrame:true};
 await flush();finish(cached);await flush();jankStateChanged(current=cached);await flush();expect(captured).toBe(0);
 jankStateChanged(current={...cached,hasCachedFirstFrame:false});await flush();expect(captured).toBe(1);
 jankStateChanged({...state('buffering'),sourceGeneration:5,hasRenderedFirstFrame:false});
 jankStateChanged({...state('playing'),sourceGeneration:5});await flush();
 expect(captured).toBe(1);
 current={...state('playing'),sourceGeneration:5,positionMs:3200};jankStateChanged(current);
 lifecycleState='background';lifecycleListeners.forEach(fn=>fn('background'));await flush();
 expect(captured).toBe(2);stops.pop()!();expect(sampled).toBe(0);expect(captured).toBe(2);
});

test('hidden controls consume progress without invalidating player effects and reveal the latest time',async()=>{
 const source={platform:'douyin' as const,immersive:true,title:'tick',url:'file:///tick'};
 const history:number[]=[],checkpoints:number[]=[];
 let reactiveReads=0;
 const before=gestures.length;
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({
  get source(){if(getListener())reactiveReads++;return source;},
  width:233,height:233,active:true,offset:0,round:true,onProgress:pos=>history.push(pos),
  onCheckpoint:(kind,pos)=>{if(kind==='pause_or_exit')checkpoints.push(pos);},
 });});
 await flush();
 current={...state('playing'),sourceGeneration:4,positionMs:1000,durationMs:60000};
 await flush();
 const tap=gestures.slice(before).find(g=>g.onLongPress&&g.onTap);
 const toggle=async()=>{tap.onTap();ticks.splice(0).forEach(release=>release());await flush();};
 const elapsed=()=>nodes(root).find(n=>n.kind==='Text'&&n.props.class?.includes('text-right'))?.props.children;
 expect(elapsed()).toBe('0:01');
 await toggle();expect(elapsed()).toBeUndefined();
 reactiveReads=0;
 for(const positionMs of [2200,3600,4800]){
  compactTick({sourceGeneration:4,positionMs,durationMs:60000,bufferedMs:5000,networkStalled:false});
 }
 expect(history.slice(-3)).toEqual([2200,3600,4800]);
 expect(reactiveReads).toBe(0);
 await toggle();expect(elapsed()).toBe('0:04');
 compactTick({sourceGeneration:4,positionMs:5200,durationMs:60000,bufferedMs:5000,networkStalled:false});
 expect(elapsed()).toBe('0:05');
 await toggle();
 compactTick({sourceGeneration:4,positionMs:6700,durationMs:60000,bufferedMs:1200,networkStalled:false});
 compactTick({sourceGeneration:3,positionMs:7000,durationMs:60000,bufferedMs:200,networkStalled:false});
 compactTick({sourceGeneration:4,sessionId:'other',positionMs:8900,durationMs:60000,bufferedMs:200,networkStalled:false});
 stops.pop()!();
 expect(checkpoints.at(-1)).toBe(6700);
 expect(prepares.at(-1).compactProgress).toBe(true);
});

test('PERFVIDEO cached preview disappears when selected playback fails',async()=>{
 initial='available';
 heldPrepare=Promise.reject({code:'decode_error'});
 const source={platform:'douyin' as const,immersive:true,awemeId:'failed-preview',url:'local/fixture',title:'fixture',
  previewFrame:{entryId:'failed-preview',frame:{available:true as const,kind:'actual_frame' as const,path:'video-frames/fixture.jpg',width:320,height:180,positionMs:0,capturedAt:0,capturedGeneration:1}}};
 const root=createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source,width:233,height:233,active:true,offset:0,round:true});});
 await flush();
 const visible=nodes(root);
 expect(visible.some(n=>n.kind==='Text'&&n.props.children==='重试')).toBe(true);
 const previewCount=visible.filter(n=>n.kind==='Poster').length;
 console.info('PERFVIDEO preview count over failure',previewCount);
 expect(previewCount).toBe(0);
});

test('PERFVIDEO reports the real frame for its native generation after cached pixels',async()=>{
 const globals=globalThis as typeof globalThis & {pod?:{benchmark?:(line:string)=>number}};
 const saved=globals.pod,rows:any[]=[];
 globals.pod={...saved,benchmark:line=>{rows.push(JSON.parse(line));return 17;}};
 try{
  initial='available';captured=0;current={...state('buffering'),hasRenderedFirstFrame:false,sourceGeneration:71};
  heldPrepare=new Promise(()=>{});
  let presented=0;
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({source:{platform:'douyin',immersive:true,awemeId:'actual-frame',startupSeq:17,url:'file:///mock.mp4',title:'mock'},width:233,height:233,active:true,offset:0,round:true,onFirstFrame:()=>presented++});});
  await flush();
  const emit=(frame:Record<string,unknown>)=>{for(const listener of frameEvents)listener({...current,...frame});};
  const live=()=>rows.filter(row=>row.startup_stage==='playback_frame_adopted');
  emit({hasCachedFirstFrame:true,presented:true});await flush();
  expect(presented).toBe(1);expect(live()).toHaveLength(0);
  emit({sourceGeneration:70,hasRenderedFirstFrame:true});await flush();expect(live()).toHaveLength(0);
  emit({hasRenderedFirstFrame:true,hasCachedFirstFrame:true});await flush();expect(live()).toHaveLength(0);expect(captured).toBe(0);
  emit({hasRenderedFirstFrame:true,hasCachedFirstFrame:false});await flush();
  emit({hasRenderedFirstFrame:true,hasCachedFirstFrame:false});await flush();
  // The held prepare cannot complete the capture. Advance the fixture's
  // deferred startup work and verify duplicate receipts only capture once.
  expect(captured).toBe(0);
  for(const tick of [...ticks])tick();
  await flush();
  console.info('PERFVIDEO actual-frame receipts',live().length);
  expect(live()).toHaveLength(1);expect(captured).toBe(1);
  expect(live()[0]).toMatchObject({seq:17,source_generation:71});
  expect(presented).toBe(1);
 }finally{globals.pod=saved;}
});

for(const enabled of [true,false])for(const route of ['detail','actions'] as const)for(const manualPause of [false,true]){
 test(`Douyin pause on ${route}: setting ${enabled}, manual pause ${manualPause}`,async()=>{
  initial='available';prepares=[];plays=0;pauses=0;legacyStops=0;retires=0;
  boundsCalls.length=0;current=state('idle');
  const [overlay,setOverlay]=createSignal(false);
  let player!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
  const source={platform:'douyin' as const,url:'file:///cache/fixture.mp4',title:'mock'};
  createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({
   source,width:233,height:233,round:true,offset:0,pauseOnDetail:enabled,
   get active(){return !overlay();},get coveredByDouyinControls(){return overlay();},
   ref:value=>{player=value;},
  });});
  await flush();
  if(manualPause)await player.shellPlaying!(false);
  const originalPlay=video.play,originalPause=video.pause;
  current={...current,sourceGeneration:71,hasRenderedFirstFrame:true,bufferedMs:800};
  video.play=async()=>{plays++;return current={...current,state:'playing'};};
  video.pause=async()=>{pauses++;return current={...current,state:'paused'};};
  try {
   const pauseCount=pauses,playCount=plays,initial=await player.shellState!();
   setOverlay(true);await flush();
   expect(current.state).toBe(enabled||manualPause?'paused':'playing');
   expect(pauses-pauseCount).toBe(enabled&&!manualPause?1:0);
   expect(boundsCalls.at(-1).visible).toBe(false);
   setOverlay(false);await flush();
   const returned=await player.shellState!();
   expect(returned.state).toBe(manualPause?'paused':'playing');
   expect(returned.sourceGeneration).toBe(initial.sourceGeneration);
   expect(returned.hasRenderedFirstFrame).toBe(true);
   expect(returned.bufferedMs).toBe(initial.bufferedMs);
   expect(plays-playCount).toBe(enabled&&!manualPause?1:0);
   expect(boundsCalls.at(-1).visible).toBe(true);
   expect(prepares).toHaveLength(1);
   expect(legacyStops).toBe(0);
   expect(retires).toBe(0);
  } finally { video.play=originalPlay; video.pause=originalPause; }
 });
}

test('Douyin route opened during prepare delays autoplay without replacing the source',async()=>{
 initial='available';prepares=[];plays=0;pauses=0;legacyStops=0;current=state('idle');
 let finish!:()=>void;
 heldPrepare=new Promise(resolve=>{finish=()=>resolve(current=state('ready'));});
 const [overlay,setOverlay]=createSignal(false);
 const source={platform:'douyin' as const,url:'file:///cache/fixture.mp4',title:'mock'};
 createRoot(stop=>{stops.push(stop);return VideoPlayerScreen({
  source,width:233,height:233,round:true,offset:0,
  get active(){return !overlay();},get coveredByDouyinControls(){return overlay();},
 });});
 await flush();
 expect(prepares).toHaveLength(1);
 setOverlay(true);finish();await flush();
 expect(current.state).toBe('paused');
 expect(plays).toBe(0);
 setOverlay(false);await flush();
 expect(current.state).toBe('playing');
 expect(plays).toBe(1);
 expect(prepares).toHaveLength(1);
 expect(legacyStops).toBe(0);
});

for (const playing of [true, false]) test(`DYFAV local actions retain the selected decoder and ${playing ? 'playing' : 'paused'} state`, async () => {
  const { DouyinActionsController } = await import('../src/douyin/actions.ts');
  initial = 'available'; prepares = []; plays = 0; legacyStops = 0; gestures.length = 0; boundsCalls.length = 0;
  const source = { platform: 'douyin' as const, immersive: true, awemeId: 'favorite', url: 'https://mock.invalid/favorite', title: 'favorite' };
  const [covered, setCovered] = createSignal(false);
  let saved = false, detailRequests = 0;
  const item: DouyinItem = {
    awemeId: source.awemeId, playUrl: source.url, description: 'fixture', authorName: 'fixture',
    authorId: '', createdAtSeconds: 0, durationMs: 1000, variants: [],
    likeCount: 0, commentCount: 0, shareCount: 0, collectCount: 0,
  };
  const actions = new DouyinActionsController({
    fetchDetail: async () => { detailRequests++; return { ok: false, code: 'REQUEST_FAILED', message: 'offline' }; },
    getSavedState: async () => ({ favorite: saved, watchLater: false }),
    toggleSaved: async () => (saved = !saved),
  }, source.awemeId, item, () => {}, () => setCovered(false));
  let handle!: VideoPlayerHandle;
  createRoot(stop => {
    stops.push(stop);
    return VideoPlayerScreen({
      source, width: 233, height: 233, round: true, offset: 0,
      get active() { return !covered(); },
      get coveredByDouyinControls() { return covered(); },
      onActions: () => setCovered(true),
      ref: value => { handle = value; },
    });
  });
  await flush();
  if (!playing) await handle.shellPlaying(false);
  current = { ...current, positionMs: 4567 };
  jankStateChanged(current);
  const play = video.play, pause = video.pause;
  video.play = async () => { plays++; return current = { ...current, state: 'playing' }; };
  video.pause = async () => { pauses++; return current = { ...current, state: 'paused' }; };
  try {
    gestures[0].onLongPress();
    await flush();
    expect(boundsCalls.at(-1)?.visible).toBe(false);
    expect(current).toMatchObject({ state: 'paused', positionMs: 4567 });
    await actions.load();
    await actions.toggle('favorite');
    await flush();
    expect(saved).toBe(true);
    expect(prepares).toHaveLength(1);
    expect(legacyStops).toBe(0);
    expect(detailRequests).toBe(0);
    expect(boundsCalls.at(-1)?.visible).toBe(true);
    expect(await handle.shellState()).toMatchObject({ state: playing ? 'playing' : 'paused', positionMs: 4567 });
  } finally {
    video.play = play;
    video.pause = pause;
  }
});

test('DYFAV decoder release restores a paused position with a cover until a frame arrives', async () => {
  initial = 'available'; prepares = []; plays = 0;
  const source = { platform: 'douyin' as const, immersive: true, awemeId: 'resume', url: 'https://mock.invalid/resume', posterUrl: 'https://mock.invalid/cover', title: 'resume', resumePositionMs: 4321, resumePaused: true };
  let finish!: (value: ReturnType<typeof state>) => void;
  heldPrepare = new Promise(resolve => { finish = resolve; });
  const root = createRoot(stop => {
    stops.push(stop);
    return VideoPlayerScreen({ source, width: 233, height: 233, round: true, offset: 0, active: true });
  });
  await flush();
  expect(nodes(root).find(n => n.kind === 'Poster')?.props.url).toBe(source.posterUrl);
  current = { ...state('paused'), positionMs: 4321, hasRenderedFirstFrame: true };
  finish(current);
  await flush();
  expect(prepares[0].resumePositionMs).toBe(4321);
  expect(plays).toBe(0);
  expect(nodes(root).filter(n => n.kind === 'Poster')).toHaveLength(0);
});

test('DYFAV rejects a stale saved stream with a single detail reload', async () => {
  initial = 'available'; prepares = [];
  const a = { platform: 'douyin' as const, awemeId: 'saved', url: 'https://mock.invalid/stale', title: 'saved', detailPlayback: true, savedPlayback: true };
  const [source, setSource] = createSignal(a);
  const modes: unknown[] = [];
  nextError = { code: 'source_expired' };
  createRoot(stop => {
    stops.push(stop);
    return VideoPlayerScreen({
      get source() { return source(); }, width: 233, height: 233, round: true, offset: 0, active: true,
      onReload: (_position, _current, mode) => {
        modes.push(mode);
        setSource({ ...a, url: 'https://mock.invalid/fresh' });
      },
    });
  });
  await flush();
  for (let i = 0; i < 3; i++) { ticks.splice(0).forEach(tick => tick()); await flush(); }
  expect(modes).toEqual(['detail']);
  expect(prepares.map(value => value.url)).toEqual([a.url, 'https://mock.invalid/fresh']);
});


test('DYFAV session player keeps the active decoder under actions and evicts its neighbour', async () => {
  sessionsCapable = true;
  decoderLimit = 3;
  initial = 'available';
  sessionCalls.length = 0;
  const [covered, setCovered] = createSignal(false);
  const source = { platform: 'douyin' as const, immersive: true, awemeId: 'session', url: 'https://mock.invalid/session', title: 'session' };
  const next = { ...source, awemeId: 'next', url: 'https://mock.invalid/next' };
  const released: string[] = [], placements: { id: string; visible: boolean }[] = [];
  const release = sessionPort.release, bounds = sessionPort.setBounds;
  Object.assign(sessionPort, {
    release: async (id: string) => { released.push(id); return release(); },
    setBounds: async (id: string, value: { visible: boolean }) => { placements.push({ id, visible: value.visible }); return bounds(id); },
  });
  try {
    let handle!: VideoPlayerHandle;
    createRoot(stop => {
      stops.push(stop);
      return VideoPlayerScreen({
        source, width: 233, height: 233, round: true, offset: 0,
        get active() { return !covered(); },
        get coveredByDouyinControls() { return covered(); },
        onAdjacentKey: direction => direction === 'next' ? next.awemeId : undefined,
        onPrepareAdjacent: async () => ({ key: next.awemeId, source: next }),
        ref: value => { handle = value; },
      });
    });
    await flush();
    const prepares = () => sessionCalls.filter(value => value.method === 'prepare');
    const activeId = prepares().find(value => !value.prewarm).sessionId;
    const neighbourId = prepares().find(value => value.prewarm).sessionId;
    setCovered(true);
    await flush();
    expect(placements.at(-1)).toEqual({ id: activeId, visible: false });
    expect(released).toContain(neighbourId);
    expect(released).not.toContain(activeId);
    setCovered(false);
    await flush();
    expect(placements.at(-1)).toEqual({ id: activeId, visible: true });
    expect(prepares().filter(value => !value.prewarm)).toHaveLength(1);
    expect(await handle.shellState()).toMatchObject({ state: 'playing' });
  } finally {
    Object.assign(sessionPort, { release, setBounds: bounds });
  }
});

test('DYFAV pressure under actions can release and seek without starting a paused video', async () => {
  initial = 'available'; prepares = []; plays = 0; legacyStops = 0;
  const globals = globalThis as typeof globalThis & { pod?: { memoryBudgetBytes?: () => number } };
  const originalPod = globals.pod;
  globals.pod = { ...originalPod, memoryBudgetBytes: () => 256_000_000 };
  const source = { platform: 'douyin' as const, immersive: true, awemeId: 'trim', url: 'https://mock.invalid/trim', posterUrl: 'https://mock.invalid/cover', title: 'trim' };
  const [covered, setCovered] = createSignal(false);
  let handle!: VideoPlayerHandle;
  const root = createRoot(stop => {
    stops.push(stop);
    return VideoPlayerScreen({
      source, width: 233, height: 233, round: true, offset: 0,
      get active() { return !covered(); },
      get coveredByDouyinControls() { return covered(); },
      ref: value => { handle = value; },
    });
  });
  await flush();
  await handle.shellPlaying(false);
  current = { ...current, positionMs: 654 };
  jankStateChanged(current);
  setCovered(true);
  try {
    dispatchMemoryPressure({ t: 'memory.pressure', level: 2 });
    await flush();
    expect(legacyStops).toBe(1);
    let finish!: (value: ReturnType<typeof state>) => void;
    heldPrepare = new Promise(resolve => { finish = resolve; });
    setCovered(false);
    await flush();
    expect(nodes(root).find(n => n.kind === 'Poster')?.props.url).toBe(source.posterUrl);
    expect(prepares.at(-1).resumePositionMs).toBe(654);
    current = { ...state('paused'), positionMs: 654, hasRenderedFirstFrame: true };
    finish(current);
    await flush();
    expect(plays).toBe(1);
    expect(await handle.shellState()).toMatchObject({ state: 'paused', positionMs: 654 });
  } finally {
    dispatchMemoryPressure({ t: 'memory.pressure', level: 0 });
    globals.pod = originalPod;
  }
});

const routeItem = (awemeId: string): DouyinItem => ({
  awemeId, description: awemeId, authorName: 'fixture', authorId: '', createdAtSeconds: 0,
  likeCount: 0, commentCount: 0, shareCount: 0, collectCount: 0, durationMs: 1000, variants: [],
  playUrl: `https://mock.invalid/${awemeId}`, coverUrl: 'https://mock.invalid/cover',
});

async function productionRoutes() {
  const a = routeItem('route-a'), b = routeItem('route-b');
  const values = new Map<string, string>();
  const requests: string[] = [];
  let auth = 1;
  const client = new DouyinClient({
    secureStorage: { get: async key => values.get(key) ?? null, set: async (key, value) => { values.set(key, value); }, remove: async key => { values.delete(key); } },
    transport: { request: async () => { throw new Error('unexpected real transport'); } },
  });
  client.authState = () => 'logged-in';
  client.isLoggedIn = async () => true;
  client.playbackAuthorizationVersion = () => auth;
  let headers: () => Promise<Record<string, string>> = async () => ({});
  client.buildPlaybackHeaders = () => headers();
  client.fetchFeedPage = async () => ({ ok: true, data: { items: [a, b], nextCursor: null, hasMore: false } });

  mock.module('../src/media-services.ts', () => ({
    douyinClient: client, douyinStock: { restore: async () => [a,b], consume() {}, resume: async () => {}, suspend() {} },
    douyinPreload: {
      readySource: async () => undefined, lookup: async () => undefined, restoreFrame: async () => ({ available: false }),
      playback: async (item: DouyinItem) => item.playUrl, playbackResolved: async (item: DouyinItem) => item.playUrl,
      invalidate: async () => {}, start() {}, stop() {}, allowBluetooth() {},
    },
    biliClient: {}, biliPreviewCache: {}, loadLocalBiliDetail: async () => undefined,
  }));
  mock.module('../src/cache/host.ts', () => ({ managedCache: {} }));
  mock.module('../src/services.ts', () => ({ clearLocalPrivateLibrary: async () => {} }));
  mock.module('../src/cloud/application.ts', () => ({
    applicationCloudProgress: { subscribe: () => () => {} },
    applicationCloudActions: {}, manualCloudSync: async () => {},
    applicationCloudApproval: {}, applicationCloudApprover: {}, applicationCloudHandoff: {},
    applicationSyncV2Ui: {}, applicationSyncV2OwnDeviceId: () => undefined,
  }));
  mock.module('../src/cloud/status.ts', () => ({ readCloudAccountStatus: () => undefined, subscribeCloudAccountStatus: () => () => {} }));
  mock.module('../src/ui/PlatformNotice.tsx', () => ({ PendingDisclosure: () => null, platformNoticeEntry: () => ({ height: 45, render: () => null }) }));
  mock.module('../src/ui/entry-disclosure.ts', () => ({ entryDisclosure: () => ({ pending: () => undefined }) }));
  mock.module('../src/ui/ScrollEntries.tsx', () => ({
    ScrollEntries: (p: { entries: { render(): unknown }[] }) => element('List', { children: createMemo(() => p.entries.map(entry => entry.render())) }),
  }));
  for (const [path, name] of [
    ['../src/ui/AccountStatusScreen.tsx', 'AccountStatusScreen'],
    ['../src/ui/CloudSyncScreen.tsx', 'CloudSyncScreen'],
    ['../src/ui/SyncV2Screen.tsx', 'SyncV2Screen'],
    ['../src/ui/PhoneConnectionScreen.tsx', 'PhoneConnectionScreen'],
    ['../src/ui/ProfileScreen.tsx', 'ProfileScreen'],
    ['../src/ui/DeleteConfirmDialog.tsx', 'DeleteConfirmDialog'],
    ['../src/ui/WatchProgressIndicator.tsx', 'WatchProgressIndicator'],
    ['../src/ui/bili/index.tsx', 'BiliScreen'],
  ]) mock.module(path!, () => ({ [name!]: () => null }));

  const { ImmersiveEntry } = await import('../src/ui/douyin/ImmersiveEntry.tsx');
  mock.module('../src/ui/douyin/index.tsx', () => ({
    DouyinScreen: (props: DouyinScreenProps) => props.route.name === 'entry' ? createComponent(ImmersiveEntry, props)
      : element('View', { accessibilityLabel: '取消', onPress: props.onBack }),
  }));
  const { HomeRoutes } = await import('../src/ui/routes/home.tsx');
  const { MediaRoutes } = await import('../src/ui/routes/media.tsx');
  const { createMediaRouteController } = await import('../src/ui/routes/media-controller.ts');
  const { backStackSize, douyinControlsCoverPlayer } = await import('../src/navigation/back-target.ts');
  const channel: Channel = { id: 'douyin', title: '抖音', url: 'builtin:douyin' };

  initial = 'available'; prepares = []; plays = 0; legacyStops = 0; ticks = []; gestures.length = 0; current = state('idle');
  const [stack, setStack] = createSignal<RouteEntry[]>([{ page: 'home' }]);
  const [playingSource, setPlayingSource] = createSignal<PlaybackSource>();
  const [error, setError] = createSignal('');
  const telemetry: boolean[] = [];
  const activeRoute = () => stack().at(-1)!;
  const back = () => {
    const size = backStackSize(stack());
    for (const entry of stack().slice(size)) entry.queue?.cancel();
    batch(() => {
      setStack(before => before.slice(0, size));
      setPlayingSource(activeRoute().playback);
    });
    return true;
  };

  let controller!: ReturnType<typeof createMediaRouteController>;
  const root = createRoot(stop => {
    stops.push(stop);
    const [busy, setBusy] = createSignal(false);
    const [channels, setChannels] = createSignal([channel]), [, setOriginalModes] = createSignal<Record<string, boolean>>({});
    controller = createMediaRouteController({goHome:()=>{},
      services: {} as never, current: activeRoute, motion: { phase: 'idle' } as never,
      busy, setBusy, setError,
      settings: () => ({ mediaVolumeControl: true, mediaVolumeGuard: false, playbackStartVolumeLimit: null }) as never,
      playingSource, setPlayingSource, channels, setChannels, setOriginalModes, setStack, popPage: back,
      setPage: (page, data) => { setStack(previous => [...previous, { page, ...data }]); },
    });
    return createComponent(For<RouteEntry[], JSX.Element>, {
      get each() { return stack(); },
      children: entry => entry.page === 'home'
        ? createComponent(HomeRoutes, {
          entry, page: () => entry.page, active: () => activeRoute() === entry, width: 233, height: 233,
          channels: () => [channel], notesPlacement: { sortOrder: 0, isPinned: false },
          refreshing: () => false, busy: () => false, speechState: () => undefined,
          platformLoginState: () => ({ douyin: true, bili: false }), openDouyin: controller.douyinNavigate,
        } as Parameters<typeof HomeRoutes>[0])
        : createComponent(MediaRoutes, {
          ...controller, entry, page: () => entry.page, active: () => activeRoute() === entry, width: 233, height: 233,
          round: true, backOffset: () => 0, services: {}, channels: () => [channel],
          setError,
          createBatteryTelemetry: () => ({
            update: async (_source: string | undefined, active: boolean) => { telemetry.push(active); },
            stop: async () => {},
          }),
          coveredByDouyinControls: () => douyinControlsCoverPlayer(stack(), entry, controller.douyinPauseOnDetail()),
          playingSource, openDouyin: controller.douyinNavigate, playDouyin: controller.douyinPlay,
          douyinOriginal: () => true, popPage: back,
        } as unknown as Parameters<typeof MediaRoutes>[0]),
    });
  });
  const press = (label: string) => {
    const element = nodes(root).find(node => node.props.accessibilityLabel?.startsWith(label));
    expect(element?.props.onPress).toBeFunction();
    element!.props.onPress();
  };
  const settle = async (until: () => boolean = () => true) => {
    await flush();
    for (let turn = 0; turn < 100 && !until(); turn++) {
      await Bun.sleep(1);
      await flush();
    }
  };
  const enter = async () => {
    press('抖音，');
    await settle();
    expect(activeRoute().douyinRoute?.name).toBe('entry');
    press('向上进入视频流');
    await settle(() => activeRoute().page === 'video');
    expect(activeRoute().page).toBe('video');
  };
  return {
    a, b, client, requests, activeRoute, enter, press, settle, back, controller, stack, error, telemetry,
    finishActions: (actions: RouteEntry) => setStack(entries => entries.filter(entry => entry !== actions)),
    setHeaders: (handler: typeof headers) => { headers = handler; },
    changeAuth: () => { auth++; },
  };
}

test('DYFAV FIX1 Home click enters through the real cover and restores playback after route disposal', async () => {
  const f = await productionRoutes();
  await f.enter();
  const first = f.activeRoute(), handle = first.player!;
  current = { ...current, positionMs: 654 };
  const pause = video.pause;
  video.pause = async () => (current = { ...current, state: 'paused' });
  try {
    await handle.shellPlaying!(false);
  } finally {
    video.pause = pause;
  }
  f.back();
  await f.settle();
  expect(f.activeRoute().page).toBe('home');
  expect(legacyStops).toBe(1);
  await f.enter();
  expect(f.activeRoute()).not.toBe(first);
  expect(f.activeRoute().playback).toMatchObject({ awemeId: f.a.awemeId, resumePositionMs: 654, resumePaused: true });
  expect(prepares.at(-1)?.resumePositionMs).toBe(654);
  expect(plays).toBe(1);

  f.back();
  f.press('抖音，');
  await f.settle();
  const cover = f.activeRoute();
  let allowHeaders!: () => void;
  f.setHeaders(() => new Promise(resolve => { allowHeaders = () => resolve({}); }));
  f.press('向上进入视频流');
  await f.settle(() => !!allowHeaders);
  expect(allowHeaders).toBeFunction();
  f.changeAuth();
  allowHeaders();
  await f.settle();
  expect(f.activeRoute()).toBe(cover);
  expect(prepares).toHaveLength(2);
});

test('DYFAV FIX1 actions resume the same item without preparing its rejected source', async () => {
  const f = await productionRoutes();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.client.resolvePlayback = async (id) => {
    if (id === f.b.awemeId) return { ok: true, data: f.b };
    f.requests.push(id);
    if (f.requests.length === 1) {
      await pending;
      return { ok: true, data: { ...f.a, playUrl: 'https://mock.invalid/late' } };
    }
    return { ok: true, data: { ...f.a, playUrl: 'https://mock.invalid/recovered' } };
  };
  nextError = { code: 'source_expired' };
  await f.enter();
  ticks.splice(0).forEach(tick => tick());
  await f.settle();
  expect(f.requests).toEqual([f.a.awemeId]);
  expect(current.state).toBe('stopped');
  gestures.find(gesture => gesture.onLongPress)?.onLongPress();
  await f.settle();
  expect(f.activeRoute().douyinRoute?.name).toBe('actions');
  f.press('取消');
  await f.settle(() => current.state === 'playing');
  expect(current.state).toBe('playing');
  release();
  await f.settle();
  expect((await f.activeRoute().player!.shellState!()).state).toBe('playing');
  expect(f.requests).toEqual([f.a.awemeId, f.a.awemeId]);
  expect(prepares.map(value => value.url)).toEqual([f.a.playUrl, 'https://mock.invalid/recovered']);
});

for (const route of ['actions', 'detail', 'actions-removed'] as const) {
  test(`FIX1 QR share from ${route} retains the decoder with pause enabled`, async () => {
    const f = await productionRoutes();
    f.controller.setDouyinPauseOnDetail(true);
    await f.enter();
    const player = f.activeRoute();
    const initial = { ...current, positionMs: 456, sourceGeneration: 71, bufferedMs: 800 };
    const playCount = plays, pauseCount = pauses;
    const play = video.play, pause = video.pause;
    video.play = async () => { plays++; return current = { ...current, state: 'playing' }; };
    video.pause = async () => { pauses++; return current = { ...current, state: 'paused' }; };
    try {
      current = initial;
      await f.settle();
      if (route === 'detail') {
        await f.controller.douyinNavigate({ name: 'detail', awemeId: f.a.awemeId });
      } else {
        f.controller.douyinActions(player);
      }
      await f.settle();
      const overlay = f.activeRoute();
      expect(overlay.douyinRoute?.name).toBe(route === 'detail' ? 'detail' : 'actions');
      expect(current.state).toBe('paused');

      await f.controller.douyinNavigate({ name: 'share', awemeId: f.a.awemeId });
      if (route === 'actions-removed') f.finishActions(overlay);
      await f.settle();
      expect(f.activeRoute().douyinRoute?.name).toBe('share');
      expect(f.stack().at(-2)).toBe(route === 'actions-removed' ? player : overlay);
      expect(legacyStops).toBe(0);
      expect(pauses - pauseCount).toBe(1);
      expect(plays).toBe(playCount);
      expect(current).toMatchObject({ ...initial, state: 'paused' });
      expect(prepares).toHaveLength(1);

      f.back();
      await f.settle();
      if (f.activeRoute() !== player) {
        expect(f.activeRoute()).toBe(overlay);
        expect(current.state).toBe('paused');
        f.back();
        await f.settle();
      }
      expect(f.activeRoute()).toBe(player);
      expect(await player.player!.shellState!()).toMatchObject({ ...initial, state: 'playing' });
      expect(plays - playCount).toBe(1);
      expect(legacyStops).toBe(0);
      expect(prepares).toHaveLength(1);
    } finally {
      video.play = play;
      video.pause = pause;
    }
  });
}

for (const route of ['actions', 'actions-share', 'detail-share'] as const) {
  test(`FIX2 disabled pause matches master for ${route}`, async () => {
    const f = await productionRoutes();
    f.controller.setDouyinPauseOnDetail(false);
    await f.enter();
    const player = f.activeRoute();
    current = { ...current, sourceGeneration: 71, bufferedMs: 800 };
    await f.settle();
    expect(f.telemetry.at(-1)).toBe(true);
    const pauseCount = pauses;

    if (route === 'detail-share') {
      await f.controller.douyinNavigate({ name: 'detail', awemeId: f.a.awemeId });
    } else {
      f.controller.douyinActions(player);
    }
    await f.settle();
    const overlay = f.activeRoute();
    expect(overlay.douyinRoute?.name).toBe(route === 'detail-share' ? 'detail' : 'actions');
    expect(current.state).toBe(route === 'detail-share' ? 'stopped' : 'playing');
    expect(legacyStops).toBe(route === 'detail-share' ? 1 : 0);
    const overlayTelemetry = f.telemetry.at(-1);

    if (route !== 'actions') {
      await f.controller.douyinNavigate({ name: 'share', awemeId: f.a.awemeId });
      await f.settle();
      expect(f.activeRoute().douyinRoute?.name).toBe('share');
      expect(current.state).toBe('stopped');
      expect(legacyStops).toBe(1);
      expect(prepares).toHaveLength(1);
      if (route === 'actions-share') {
        f.finishActions(overlay);
        await f.settle();
        expect(f.stack().at(-2)).toBe(player);
        expect(current.state).toBe('stopped');
        expect(legacyStops).toBe(1);
      }
    }
    expect(overlayTelemetry).toBe(false);

    f.back();
    await f.settle();
    if (route === 'detail-share') {
      expect(f.activeRoute()).toBe(overlay);
      expect(current.state).toBe('stopped');
      f.back();
      await f.settle();
    }
    expect(f.activeRoute()).toBe(player);
    const returned = await player.player!.shellState!();
    expect(returned.state).toBe('playing');
    expect(f.telemetry.at(-1)).toBe(true);
    expect(pauses).toBe(pauseCount);
    expect(prepares).toHaveLength(route === 'actions' ? 1 : 2);
    if (route === 'actions') expect(returned.sourceGeneration).toBe(71);
  });
}

test('FIX2 covered pause failure reaches the route notice without replacing the current source', async () => {
  const f = await productionRoutes();
  f.controller.setDouyinPauseOnDetail(true);
  await f.enter();
  const player = f.activeRoute(), source = player.playback;
  const pause = video.pause;
  let resolutions = 0;
  f.client.resolvePlayback = async () => {
    resolutions++;
    return { ok: true, data: { ...f.a, playUrl: 'https://mock.invalid/recovered' } };
  };
  video.pause = async () => { throw Object.assign(new Error('pause-fail'), { code: 'pause-fail' }); };
  try {
    f.controller.douyinActions(player);
    await f.settle();
    expect(f.activeRoute().douyinRoute?.name).toBe('actions');
    expect(f.error()).toBe('暂停视频失败');
    expect(player.playback).toBe(source);
    expect(current.state).toBe('playing');
    expect(legacyStops).toBe(0);
    expect(prepares).toHaveLength(1);
    expect(resolutions).toBe(0);
    f.back();
    await f.settle();
    expect(f.activeRoute()).toBe(player);
    expect((await player.player!.shellState!()).state).toBe('playing');
    expect(prepares).toHaveLength(1);
    expect(resolutions).toBe(0);
  } finally {
    video.pause = pause;
  }
});

test('FIX1 reports a rejected pause while the route covers the player', async () => {
  initial = 'available'; prepares = []; legacyStops = 0; current = state('idle');
  const [covered, setCovered] = createSignal(false);
  const reports: [number, unknown][] = [];
  const error = Object.assign(new Error('pause-fail'), { code: 'pause-fail' });
  const source: PlaybackSource = { platform: 'douyin', url: 'file:///cache/fixture.mp4', title: 'mock' };
  createRoot(stop => {
    stops.push(stop);
    return VideoPlayerScreen({
      source, width: 233, height: 233, round: true, offset: 0,
      get active() { return !covered(); },
      get coveredByDouyinControls() { return covered(); },
      onPlaybackFailure: (position, failure) => { reports.push([position, failure]); },
    });
  });
  await flush();
  const pause = video.pause;
  video.pause = async () => { throw error; };
  try {
    setCovered(true);
    await flush();
    expect(reports).toEqual([[321, error]]);
    expect(current.state).toBe('playing');
    expect(legacyStops).toBe(0);
  } finally {
    video.pause = pause;
  }
});
