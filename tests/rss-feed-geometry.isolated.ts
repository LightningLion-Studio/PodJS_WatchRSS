import {expect,mock,test} from 'bun:test';
import {plugin} from 'bun';
import {createRequire} from 'node:module';
import * as solid from 'solid-js';
const {createComponent,createMemo,createRenderEffect,createRoot,createSignal,mergeProps}=solid;

const require=createRequire(import.meta.url);
plugin({name:'rss-geometry',setup(builder){
 builder.onLoad({filter:/\/RssScreens\.tsx$/},async({path})=>({
  loader:'js',
  contents:require('@babel/core').transformSync(await Bun.file(path).text(),{
   filename:path,babelrc:false,configFile:false,
   presets:[[require('babel-preset-solid'),{generate:'universal',moduleName:'@pocketjs/framework/renderer'}],
    [require('@babel/preset-typescript'),{isTSX:true,allExtensions:true}]]
  }).code
 }));
}});
let calls=0, fontScale=1, space=8, list:any;
const metrics=()=>({cellWidth:14,cellHeight:18,baseline:14,lineHeight:18,rasterDensity:2});
const watchers=new Set<(state:string)=>void>();
const measureText=(s:string)=>{calls++;return s===' '?space:s.length*8*fontScale;};
const framework=Bun.resolveSync('@podjs/framework/text-environment',import.meta.dir);
for(const base of [import.meta.dir,framework]){
 mock.module(Bun.resolveSync('solid-js',base),()=>solid);
}
mock.module('@pocketjs/framework/renderer',()=>({createComponent,mergeProps,memo:createMemo,effect:createRenderEffect}));
mock.module('@pocketjs/framework/host',()=>({getOps:()=>({measureText})}));
type TextProps={class?:string;children?:unknown};
const titles:TextProps[]=[];
mock.module('@pocketjs/framework/components',()=>({Text:(p:TextProps)=>{if(p.class?.includes('leading-[18]'))titles.push(p);return p;},View:(p:unknown)=>p,Image:(p:unknown)=>p}));
mock.module('../src/ui/OfflineBadge.tsx',()=>({OfflineBadge:()=>null,OFFLINE_BADGE_SPACE:40}));
mock.module('@podjs/framework/watch',()=>({getDisplayMetrics:()=>({density:2,logicalWidth:233,physicalWidth:466}),getFontMetrics:metrics,hasCapability:()=>true,lifecycle:()=> 'active',onLifecycleChange:(cb:(state:string)=>void)=>{watchers.add(cb);return()=>watchers.delete(cb);}}));
const timers:{wait:number;cancelled:boolean;finish():void}[]=[];
mock.module('@podjs/framework/services',()=>({
 textLayout:{environment:async()=>({density:2,fontScale})},
 delay:(wait:number)=>{
  let finish!:()=>void;
  const result=new Promise<void>(accept=>{finish=accept;});
  const task={wait,cancelled:false,finish};timers.push(task);
  return {result,cancel(){task.cancelled=true;}};
 },
}));
for(const path of ['DeleteConfirmDialog','RemoteImage','SwipeCard']){
 mock.module('../src/ui/'+path+'.tsx',()=>({[path]:(props:any)=>props}));
}
mock.module('../src/ui/ScrollEntries.tsx',()=>({ScrollEntries:(props:any)=>{
 list=props;
 createRenderEffect(()=>{props.entries;props.indexedEntries;props.footerEntries;});
 return null;
}}));
const {RssFeedScreen}=await import('../src/ui/RssScreens.tsx');
const {measuredLines}=await import('../src/reader/measured-text.ts');
const fixtures=Array.from({length:300},(_,i)=>({
 id:String(i),content:'',title:'离线阅读标题'+i+'文本'.repeat(18),excerpt:'离线摘要'+i+'内容'.repeat(63),read:false,
}));
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
test('RSS geometry only measures new or changed cards and invalidates with host geometry',async()=>{
 const [items,setItems]=createSignal(fixtures.slice(0,270)),[width,setWidth]=createSignal(233);
 const stop=createRoot(dispose=>{
  RssFeedScreen({get items(){return items();},get width(){return width();},height:193,title:'离线',
   refreshing:false,loadingMore:false,canNext:false,onOpen(){},onActions(){},onFavorite(){},onWatchLater(){},onRefresh(){},onNext(){}});
  return dispose;
 });
 await settle();
 const measure=(update:()=>void)=>{const start=performance.now();calls=0;update();return {calls,ms:performance.now()-start};};
 // Recompute each card without sharing widths or geometries. A minimum call
 // count cannot tell a stale line from a correctly cached measurement.
 function checkGeometry(){
  const probe=(text:string)=>text===' '?space:text.length*8*fontScale;
  const available=width()-36-2*9;
  let top=0;
  expect(list.indexedEntries.entries.length).toBe(items().length);
  for(const [i,article] of items().entries()){
   const row=list.indexedEntries.entries[i];
   const firstIndent=article.read?0:7+space;
   const title=measuredLines(article.title,available,probe,2,firstIndent);
   const summary=measuredLines(article.excerpt,available,probe,2);
   const height=title.length*18+2+summary.length*9.9+18;
   expect(row.data.geometry).toEqual({padding:9,rightPadding:9,firstIndent,title,summary:summary.join('\n'),height,top:9});
   expect(row.top).toBe(top);expect(row.height).toBe(height);
   top+=height+8;
  }
 }
 try{
  const retained=list.indexedEntries.entries[51];
  const append=measure(()=>setItems(fixtures));
  expect(list.indexedEntries.entries[51]===retained).toBe(true);
  const unchanged=measure(()=>setItems(fixtures.map(a=>({...a}))));
  const oneRead=measure(()=>setItems(items().map((a,i)=>i===51?{...a,read:true}:a)));
  checkGeometry();
  const changedWidth=measure(()=>setWidth(225));
  checkGeometry();
  fontScale=1.2;calls=0;watchers.forEach(cb=>cb('active'));await settle();const changedFont=calls;
  checkGeometry();
  space=12;const changedIndent=measure(()=>setItems(items().slice()));
  checkGeometry();
  console.log(JSON.stringify({append,unchanged,oneRead,changedWidth,changedFont,changedIndent}));
  expect(append.calls).toBeLessThan(4000);
  expect(unchanged.calls).toBeLessThan(20);
  expect(oneRead.calls).toBeGreaterThan(20);expect(oneRead.calls).toBeLessThan(200);
  expect(changedWidth.calls).toBeLessThan(15000);
  expect(changedFont).toBeLessThan(15000);
  expect(changedIndent.calls).toBeLessThan(5000);
  expect(list.indexedEntries).toBeDefined();
  const replacement={...items()[51]!,title:'刷新后的标题'};
  const changedTitle=measure(()=>setItems(items().map((a,i)=>i===51?replacement:a)));
  expect(changedTitle.calls).toBeGreaterThan(0);expect(changedTitle.calls).toBeLessThan(20);
  checkGeometry();
  const row=list.indexedEntries.entries[51];
  expect(row.data.article).toBe(replacement);expect(row.data.geometry.title.join('')).toBe(replacement.title);
 }finally{stop();}
});

test('only visible articles request originals when the list has a continue-reading header',()=>{
 const requested:string[][]=[];
 const stop=createRoot(dispose=>{
  RssFeedScreen({items:fixtures.slice(0,3),width:233,height:193,title:'文章',
   leading:[{height:54,render:()=>null}],originalEnabled:true,onOriginalContents:ids=>requested.push(ids),
   refreshing:false,loadingMore:false,canNext:false,onOpen(){},onActions(){},onFavorite(){},onWatchLater(){},onRefresh(){},onNext(){}});
  return dispose;
 });
 try {
  list.onSettledRange(0,1);
  expect(requested).toEqual([]);
  list.onSettledRange(2,2);
  expect(requested).toEqual([['0']]);
  list.onSettledRange(3,4);
  expect(requested).toEqual([['0'],['1','2']]);
 } finally { stop(); }
});

test('settling between swipes cancels speculative reads without delaying original requests',async()=>{
 const prepared:string[][]=[],released:string[][]=[],originals:string[][]=[];
 timers.length=0;
 const [active,setActive]=createSignal(true);
 const items=fixtures.slice(0,3);
 const stop=createRoot(dispose=>{
  RssFeedScreen({items,width:233,height:193,title:'文章',get active(){return active();},
   originalEnabled:true,onOriginalContents:ids=>originals.push(ids),
   onPrepareVisible:rows=>{const ids=rows.map(row=>row.id);prepared.push(ids);return ()=>released.push(ids);},
   refreshing:false,loadingMore:false,canNext:false,onOpen(){},onActions(){},onFavorite(){},onWatchLater(){},onRefresh(){},onNext(){}});
  return dispose;
 });
 try{
  list.onSettledRange(1,1);
  expect(prepared).toEqual([['0']]);
  list.onScrollStateChange(true);
  expect(released).toEqual([['0']]);
  list.onScrollStateChange(false);list.onSettledRange(2,2);
  expect(originals).toEqual([['0'],['1']]);
  expect(prepared).toEqual([['0']]);
  list.onScrollStateChange(true);
  expect(timers[0]!.cancelled).toBe(true);
  list.onScrollStateChange(false);list.onSettledRange(3,3);
  timers[0]!.finish();await settle();
  expect(prepared).toEqual([['0']]);
  timers[1]!.finish();await settle();
  expect(prepared).toEqual([['0'],['2']]);
  list.onScrollStateChange(true);list.onScrollStateChange(false);list.onSettledRange(1,2);
  setActive(false);timers[2]!.finish();await settle();
  expect(released).toEqual([['0'],['2']]);
  expect(prepared).toHaveLength(2);
 }finally{stop();}
});

test('recycling a card updates its text and action target without remounting existing title lines',()=>{
 const items=['甲','乙','丙'].map((value,i)=>({...fixtures[i]!,title:value.repeat(i===2?2:50)}));
 const opened:string[]=[];
 let cycle!:(index:number)=>void;
 titles.length=0;
 const stop=createRoot(dispose=>{
  RssFeedScreen({items,width:233,height:193,title:'文章',refreshing:false,loadingMore:false,
   canNext:false,onOpen:item=>opened.push(item.id),onActions(){},onFavorite(){},onWatchLater(){},onRefresh(){},onNext(){}});
  const rows=list.indexedEntries.entries;
  const [current,setCurrent]=createSignal(rows[0]);
  const card=rows[0].render(current);
  // Read the same child accessors a mounted renderer would observe.
  const visit=(x:unknown):void=>{if(typeof x==='function')visit(x());else if(Array.isArray(x))x.forEach(visit);};
  createRenderEffect(()=>visit(card.children));
  cycle=(i:number)=>{setCurrent(rows[i]);card.onOpen();};
  return dispose;
 });
 try{
  const rows=list.indexedEntries.entries;
  expect(titles.length).toBe(2);
  expect(titles.map(line=>line.children)).toEqual(rows[0].data.geometry.title);
  cycle(1);
  expect(titles.length).toBe(2);
  expect(titles.map(line=>line.children)).toEqual(rows[1].data.geometry.title);
  cycle(2);
  expect(titles[0].children).toBe('丙丙');
  cycle(0);
  expect(titles).toHaveLength(3);
  expect([titles[0].children,titles[2].children]).toEqual(rows[0].data.geometry.title);
  expect(opened).toEqual(['1','2','0']);
 }finally{stop();}
});
