import {expect,test} from 'bun:test';
import {fillFirstWindow,hasShapedPrefix,prepareFirstText,takeFirstText} from '../../src/reader/first-text';
import {prepareReaderFirstBatch} from '../../src/reader/platform-layout';
import type {ContentBlock} from '../../src/reader/content';
import {defaultReaderPreset} from '../../src/reader/preset';
import type {SystemTextLineOptions} from '@podjs/framework/text';

test('a shaped preview never crosses an unmeasured paragraph or media',()=>{
 const blocks:ContentBlock[]=['a','b','c'].map(text=>({type:'text',text,style:'body'}));
 const line={start:0,end:1,visibleEnd:1};
 const lines=new Map([[blocks[0]!,[line]],[blocks[2]!,[line]]]);
 expect(hasShapedPrefix(blocks,lines,1)).toBe(true);
 expect(hasShapedPrefix(blocks,lines,2)).toBe(false);
 lines.set(blocks[1]!,[line]);
 expect(hasShapedPrefix(blocks,lines,3)).toBe(true);
 expect(hasShapedPrefix(blocks,lines,4)).toBe(false);
 expect(hasShapedPrefix([blocks[0]!,{type:'image',url:'image'},blocks[2]!],lines,2)).toBe(false);
 expect(hasShapedPrefix([{...blocks[0]!}],lines,1)).toBe(false);
});

function fixture(){
 const blocks:ContentBlock[]=[{type:'text',text:'第一行二三四五六七八',style:'body'}];
 const preset=defaultReaderPreset();
 let close=0,cancel=0,release=0,expire!:()=>void;
 const lines:SystemTextLineOptions[]=[];
 const cache={close(){close++;},stats:()=>({retained:0,retainedBytes:0,entries:0})};
 const deps={
  create:()=>cache,
  prefetch:(options:readonly SystemTextLineOptions[])=>{lines.push(...options);return ()=>{release++;};},
  timeout:()=>({result:new Promise<void>(resolve=>{expire=resolve;}),cancel(){cancel++;}}),
 };
 function start(){
  return prepareReaderFirstBatch(blocks,195,2,preset,args=>({result:Promise.resolve({results:args.map(arg=>({
   lines:Array.from(arg.text,(_,i)=>({start:i,end:i+1,visibleEnd:i+1,topPx:i*44,bottomPx:i*44+44,baselinePx:i*44+37})),
  }))}),cancel(){}}),layouts=>prepareFirstText(blocks,layouts,195,2,preset,deps));
 }
 return {blocks,cache,deps,lines,start,counts:()=>[close,cancel,release],expire:()=>expire()};
}
test('only a small native prefix is prefetched and the same article adopts it once',async()=>{
 const f=fixture(),done=f.start();
 await Promise.resolve();
 expect(f.lines.length).toBe(4);
 expect(f.lines[0]).toMatchObject({text:'第',widthPx:390,heightPx:44,baselinePx:37,paragraph:{lineIndex:0}});
 expect(takeFirstText(f.blocks)).toBeUndefined();
 done?.(true);
 expect(takeFirstText([...f.blocks])).toBeUndefined();
 expect(takeFirstText(f.blocks)).toBe(f.cache);
 expect(takeFirstText(f.blocks)).toBeUndefined();
 f.expire();await Promise.resolve();
 expect(f.counts()).toEqual([0,1,0]);
 f.cache.close();
});
test('first text stays within the process share, padded texture bytes and six rows',async()=>{
 const root=globalThis as {pod?:{memoryBudgetBytes?:()=>number}};
 const previous=root.pod;
 try{
  for(const [mb,rows] of [[16,0],[64,2],[128,4],[256,6],[512,6]] as const){
   root.pod={...previous,memoryBudgetBytes:()=>mb*1024*1024};
   const f=fixture(),done=f.start();
   await Promise.resolve();
   expect(f.lines).toHaveLength(rows);
   done?.(false);
  }
 }finally{if(previous)root.pod=previous;else delete root.pod;}
});
test('a dropped, replaced or unclaimed handoff releases its resources exactly once',async()=>{
 const f=fixture(),done=f.start();await Promise.resolve();done?.(false);done?.(true);
 expect(f.counts()).toEqual([1,0,1]);expect(takeFirstText(f.blocks)).toBeUndefined();
 const g=fixture(),ready=g.start();await Promise.resolve();ready?.(true);
 g.expire();await Promise.resolve();
 expect(takeFirstText(g.blocks)).toBeUndefined();expect(g.counts()).toEqual([1,0,1]);
 const h=fixture(),first=h.start();await Promise.resolve();first?.(true);
 const next=h.start();await Promise.resolve();next?.(true);
 expect(h.counts()).toEqual([1,1,1]);h.expire();await Promise.resolve();
 expect(h.counts()).toEqual([2,1,2]);
});
test('unavailable raster, errors and pre-layout cancellation leave no pending ownership',async()=>{
 const f=fixture();f.deps.prefetch=()=>{throw Error('not supported');};
 const done=f.start();await Promise.resolve();done?.(true);
 expect(f.counts()).toEqual([1,0,0]);expect(takeFirstText(f.blocks)).toBeUndefined();
 const g=fixture();g.start()?.(true);await Promise.resolve();expect(g.lines).toHaveLength(0);
 expect(takeFirstText(g.blocks)).toBeUndefined();
 const h=fixture();h.deps.timeout=()=>{throw Error('timer unavailable');};
 const ready=h.start();await Promise.resolve();ready?.(true);
 expect(h.counts()).toEqual([1,0,1]);expect(takeFirstText(h.blocks)).toBeUndefined();
});

test('first paint keeps edge rows and fills one spare row at a time',()=>{
 const scheduled=new Set<()=>void>(),sizes:(number|undefined)[]=[];
 const host={publish:(size:number|undefined)=>sizes.push(size),request:(fn:()=>void)=>scheduled.add(fn),cancel:(fn:()=>void)=>scheduled.delete(fn)};
 const entries=Array.from({length:16},(_,i)=>({top:24*i}));
 const tick=()=>{const fn=[...scheduled][0]!;scheduled.delete(fn);fn();};
 // Two header entries, with the fifth body line exactly on the overscan edge.
 const stop=fillFirstWindow(entries,2,92,10,host);
 expect(sizes).toEqual([7]);
 for(let i=0;i<3;i++)tick();
 expect(sizes).toEqual([7,8,9,undefined]);
 expect(scheduled.size).toBe(0);
 stop?.();
 expect(fillFirstWindow(entries,2,92,7,host)).toBeUndefined();
 expect(fillFirstWindow(entries,2,92,99,host)).toBeUndefined();
 expect(scheduled.size).toBe(0);
});

test('an article closed before the second frame leaves no scheduled padding or stale publication',()=>{
 const scheduled=new Set<()=>void>(),sizes:(number|undefined)[]=[];
 const stop=fillFirstWindow([{top:0},{top:32}],1,-10,9,{
  publish:n=>sizes.push(n),request:fn=>scheduled.add(fn),cancel:fn=>scheduled.delete(fn),
 });
 const [late]=scheduled;
 expect(sizes).toEqual([1]);
 stop!();stop!();late!();
 expect(scheduled.size).toBe(0);
 expect(sizes).toEqual([1]);
});
