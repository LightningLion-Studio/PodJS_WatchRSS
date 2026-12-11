import {afterEach,beforeEach,expect,mock,test} from 'bun:test';
import {plugin} from 'bun';
import {createRequire} from 'node:module';
import {createComponent,createMemo,createRenderEffect,createRoot,createSignal,mergeProps} from 'solid-js';
const require=createRequire(import.meta.url),{transformSync}=require('@babel/core');
plugin({name:'player-lifecycle-test',setup(b){b.onLoad({filter:/\/ui\/VideoPlayerScreen\.tsx$/},async args=>({contents:transformSync(await Bun.file(args.path).text(),{filename:args.path,babelrc:false,configFile:false,presets:[[require('babel-preset-solid'),{generate:'universal',moduleName:'@pocketjs/framework/renderer'}],[require('@babel/preset-typescript'),{isTSX:true,allExtensions:true}]]}).code,loader:'js'}));}});
mock.module('@pocketjs/framework/renderer',()=>({createComponent,mergeProps,memo:createMemo,effect:createRenderEffect}));
mock.module('@pocketjs/framework/components',()=>Object.fromEntries(['View','Text','Image'].map(kind=>[kind,(props:any)=>({kind,props})])));
mock.module('@pocketjs/framework/gesture',()=>({createGesture:()=>({dispose(){}})}));
mock.module('@pocketjs/framework/lifecycle',()=>({onFrame(){}}));
mock.module('@pocketjs/framework/host',()=>({getOps:()=>({measureText:()=>20})}));
mock.module('@pocketjs/framework/input',()=>({hitNode(){},pressNode(){}}));
mock.module('../src/ui/RemoteImage.tsx',()=>({RemoteImage:(props:any)=>props}));
mock.module('../src/debug/douyin-host.ts',()=>({douyinDebug:{allowed:false}}));
mock.module('../src/onboarding/network-host.ts',()=>({observeHostInternet:(set:any)=>{set('online');return()=>{};}}));
mock.module('../src/ui/route-activity.tsx',()=>({restoredSignal:(_kind:any,_key:any,value:any)=>createSignal(value),booleanState:(v:any)=>typeof v==='boolean'}));
let stateChanged: (value: any) => void, audioChanged: (value: any) => void;
let index = 8, muted = false, silenced = false, samples = 0, now = 0;
let pendingReply: Promise<void> | undefined;
const writes: [number, number][] = [];
const timers: {ms: number; fire(): void; cancelled: boolean}[] = [];
const realNow = Date.now;
let observation=0;
const snapshot = () => ({audioSequence:++observation,ok:true, state:'playing', positionMs:100, durationMs:10000, width:540, height:960,
 volume:index/16, volumeMax:16, volumeIndex:index, muted, silenced, hasRenderedFirstFrame:true, sourceGeneration:7, presented:true});
let lastReply: ReturnType<typeof snapshot>;
const port:any = {
 prepare: () => ({result:Promise.resolve(snapshot()),cancel(){}}),
 setVolume: async (target:number, direction:number) => {
   writes.push([target*16,direction]);
   index = Math.round(target*16);
   if (direction > 0 && index > 0) muted = silenced = false;
   const reply = lastReply = snapshot();
   await pendingReply;
   return reply;
 },
};
for(const method of ['state','play','pause','retire','seek','stop','setBounds','setTransform','setLoop'])port[method]=async()=>snapshot();
mock.module('../src/media/video-opt.ts',()=>({videoOptEnabled:()=>false,takeVideoResolution:()=>({event(){},sample(){samples++;}})}));
let binding:{guard:boolean;visible:(shown:boolean)=>void}|undefined;
mock.module('@podjs/framework/watch',()=>({bindRoundVideoVolume:(guard:boolean,visible:(shown:boolean)=>void)=>{
 binding={guard,visible};return()=>{binding=undefined;};
},kv:{get(){},set(){}},hasCapability:()=>true,lifecycle:()=>'active',onLifecycleChange:()=>()=>{}}));
mock.module('@podjs/framework/services',()=>({videoSessions:port,video:port,
 hostOperation:()=>({result:Promise.resolve({decoderLimit:1,maxSessions:1,surfacePromotion:false,verticalTransition:false}),cancel(){}}),
 onVideoAudioChanged:(fn:any)=>{audioChanged=fn;return()=>{};},onVideoStateChanged:(fn:any)=>{stateChanged=fn;return()=>{};},onVideoFirstFrame:()=>()=>{},
 delay:(ms:number)=>{
   let fire!:()=>void;
   const result = new Promise<void>(resolve=>fire=resolve);
   const timer = {ms,fire,cancelled:false};
   timers.push(timer);
   return {result,cancel(){timer.cancelled=true;}};
 },
}));
const {VideoPlayerScreen}=await import('../src/ui/VideoPlayerScreen.tsx');
const flush=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
let dispose:undefined|(()=>void);
beforeEach(()=>{index=8;muted=silenced=false;writes.length=timers.length=samples=0;pendingReply=undefined;now=1000;Date.now=()=>now;});
afterEach(()=>{dispose?.();dispose=undefined;Date.now=realNow;});
async function mount(guard=false,round=false) {
 let handle!:import('../src/ui/VideoPlayerScreen.tsx').VideoPlayerHandle;
 const tree=createRoot(stop=>{dispose=stop;return VideoPlayerScreen({source:{url:'file:///fixture',title:'fixture',digitalCrownVolume:true,volumeGuard:guard},width:233,height:233,offset:0,round,active:true,ref:v=>handle=v});});
 await flush();
 function labels(node:any):string {
   if(typeof node==='function')return labels(node());
   if(Array.isArray(node))return node.map(labels).join('');
   return node?.props ? labels(node.props.children) : String(node??'');
 }
 return {rotate:(units:number)=>handle.onCrown(units), text:()=>labels(tree)};
}

test('one physical unit per frame retains its remainder across native observations',async()=>{
 const f=await mount();
 for(let i=0;i<3;i++){
   now+=1000;
   expect(f.rotate(15_000)).toBe(true);
   await flush();
   stateChanged(snapshot());
   audioChanged(snapshot());
 }
 expect(index).toBe(9);
 expect(writes).toEqual([[9,1]]);
});
for(const parts of [[45_000], [15_000,15_000,15_000], [1,10_001,34_998]])
test(`frame grouping preserves steps and remainder for ${parts.join('+')} millidegrees`,async()=>{
 const f=await mount();
 for(const delta of parts) { f.rotate(delta); await flush(); }
 expect(writes).toEqual([[9,1]]);
 f.rotate(22_499); await flush();
 expect(writes).toHaveLength(1);
 f.rotate(1); await flush();
 expect(writes).toEqual([[9,1],[10,1]]);
});
test('guard coalesces capped writes and volume-up still overrides external silence at the same index',async()=>{
 index=1;
 const f=await mount(true);
 f.rotate(450_000); await flush();
 for(let i=0;i<10;i++)f.rotate(15_000);
 await flush();
 expect(writes).toEqual([[3,1]]);
 silenced=true;audioChanged(snapshot());
 f.rotate(1);f.rotate(1);await flush();
 expect(writes).toEqual([[3,1],[3,1]]);
 muted=true;audioChanged(snapshot());
 f.rotate(1);await flush();
 expect(writes).toEqual([[3,1],[3,1],[3,1]]);
 now+=601;f.rotate(45_000);await flush();
 expect(index).toBe(4);
});
test('external volume supersedes a queued adjustment and a late reply',async()=>{
 const f=await mount();
 let release!:()=>void;
 pendingReply=new Promise(resolve=>release=resolve);
 f.rotate(45_000);f.rotate(45_000);
 index=4;audioChanged(snapshot());release();await flush();
 expect(writes).toEqual([[9,1]]);
 expect(f.text()).toContain('25%');
 f.rotate(-45_000);await flush();
 expect(writes.at(-1)).toEqual([3,-1]);
});
test('reversing queued motion back to an in-flight target sends one write',async()=>{
 const f=await mount();
 let release!:()=>void;
 pendingReply=new Promise(resolve=>release=resolve);
 f.rotate(45_000);f.rotate(45_000);f.rotate(-45_000);
 audioChanged(snapshot());release();await flush();
 expect(writes).toEqual([[9,1]]);
 expect(f.text()).toContain('56%');
});
test('another session or source cannot replace the displayed volume or its remainder',async()=>{
 const f=await mount();
 f.rotate(15_000);await flush();
 const stale={...snapshot(),volume:.25,volumeIndex:4};
 audioChanged({...stale,sessionId:'standby'});
 audioChanged({...stale,sourceGeneration:6});
 expect(f.text()).toContain('50%');
 f.rotate(30_000);await flush();
 expect(writes).toEqual([[9,1]]);
});
test('overlay uses one deadline and audio changes leave player state subscribers idle',async()=>{
 const f=await mount();
 const publications=samples;
 expect(publications).toBeGreaterThan(0);
 timers.length=0;
 f.rotate(1);
 expect(f.text()).toContain('50%');
 for(let i=0;i<10;i++){now+=10;f.rotate(1);}
 expect(timers.map(t=>[t.ms,t.cancelled])).toEqual([[900,false]]);
 now=1900;timers[0].fire();await flush();
 expect(timers.map(t=>[t.ms,t.cancelled])).toEqual([[900,false],[100,false]]);
 now=1950;audioChanged(snapshot());await flush();
 now=2000;timers[1].fire();await flush();
 expect(f.text()).not.toContain('50%');
 index=4;audioChanged(snapshot());audioChanged(snapshot());await flush();
 expect(f.text()).toContain('25%');
 f.rotate(45_000);await flush();audioChanged(snapshot());await flush();
 expect(f.text()).toContain('31%');
 expect(samples).toBe(publications);
 stateChanged(snapshot());await flush();
 expect(samples).toBeGreaterThan(publications);
});

test('a delayed audio event or state cannot undo a newer system readback', async () => {
 const f=await mount();
 f.rotate(45_000); await flush();
 const old=lastReply;
 f.rotate(45_000); await flush();
 expect(f.text()).toContain('63%');
 audioChanged(old);
 expect(f.text()).toContain('63%');
 stateChanged(old);
 expect(f.text()).toContain('63%');
 f.rotate(45_000); await flush();
 expect(writes).toEqual([[9,1],[10,1],[11,1]]);
 // A genuine external adjustment to the same old index must still win.
 index=9; audioChanged(snapshot());
 expect(f.text()).toContain('56%');
});

test('a deferred frame carrying an old audio observation cannot cancel queued rotation', async () => {
 const f=await mount();
 f.rotate(45_000); await flush();
 const old=lastReply;
 f.rotate(45_000); await flush();
 let release!:()=>void;
 pendingReply=new Promise(resolve=>release=resolve);
 f.rotate(45_000); f.rotate(45_000);
 audioChanged(old);
 release(); await flush();
 expect(writes).toEqual([[9,1],[10,1],[11,1],[12,1]]);
 expect(f.text()).toContain('75%');
});

for (const direction of [1,-1]) test(`same-source delayed echoes preserve every low-volume step (${direction})`, async () => {
 index=direction===1?0:3;
 const f=await mount();
 const display:number[]=[];
 let prior:ReturnType<typeof snapshot>|undefined;
 for(let n=0;n<3;n++){
   for(let tick=0;tick<3;tick++) { now+=20; f.rotate(direction*15_000); await flush(); }
   if(prior)audioChanged(prior);
   prior=lastReply;
   display.push(Number(f.text().split('%')[0]));
 }
 expect(display).toEqual(direction===1?[6,13,19]:[13,6,0]);
 expect(writes.map(([target])=>target)).toEqual(direction===1?[1,2,3]:[2,1,0]);
});

test('round player binds the configured guard only while mounted', async()=>{
 await mount(false,true);
 expect(binding?.guard).toBe(false);
 binding!.visible(true);
 binding!.visible(false);
 dispose?.();
 expect(binding).toBeUndefined();
 await mount(true,true);
 expect(binding?.guard).toBe(true);
});
