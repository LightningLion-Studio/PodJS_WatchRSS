import {expect,test} from 'bun:test';
import {breakUnitEnds} from '@podjs/framework/text-lines';
import {paginateBook,streamBookPages} from '../../src/reader/pagination';
import {ProgressiveBook,type BookPosition,type BookViewport} from '../../src/reader/progressive-book';
import type {ContentBlock} from '../../src/reader/content';
import {readerFixtures} from '../../scripts/bench/reader-100k-fixture';

const options={width:233,height:233,round:true,fontSize:14,measure:(text:string)=>Array.from(text).length*10};

test('book fixtures use the same 100,000 Chinese characters',()=>{
 const continuous=readerFixtures.unbroken[0]!;
 expect(continuous.length).toBe(100_000);
 expect(continuous.replace(/[\p{Script=Han}，。]/gu,'')).toBe('');
 expect(readerFixtures.paragraphs[0]!.replaceAll('\n','')).toBe(continuous);
 expect(readerFixtures.chapters).toHaveLength(20);
 expect(readerFixtures.chapters.every(text=>text.length===5000)).toBe(true);
 expect(readerFixtures.chapters.join('')).toBe(continuous);
 expect(readerFixtures.mixed[0]).toHaveLength(100_000);
});

test('paged windows restore a deep raw source offset, warm in both directions and keep source intact',async()=>{
 // Spans many windows with no English break opportunity and mixes CRLF,
 // combining marks and supplementary code points near window edges.
 const text='a'.repeat(5350)+'\r\n'+'山👩‍👩‍👧‍👦 é 🇨🇳，'.repeat(105)+'。';
 const block:ContentBlock={type:'text',style:'body',text};
 let book:ProgressiveBook|undefined;
 let checkpoint=0;
 let changed=()=>{};
 const measureBatch=(texts:readonly string[])=>{
  for(const candidate of texts)expect(candidate.length).toBeLessThanOrEqual(512);
  return texts.map(options.measure);
 };
 book=new ProgressiveBook([block],{...options,measureBatch},()=>changed(),error=>{throw error;});
 const awaitView=(position:BookPosition,condition:(view:BookViewport)=>boolean)=>new Promise<BookViewport>(resolve=>{
  const evaluate=()=>{
   const view=book!.viewport(position,text.length);
   if(view&&condition(view))resolve(view);
   else book!.focus(position,text.length,1,true);
  };
  changed=evaluate;evaluate();
 });
 try{
  const target={section:'body',blockIndex:0,character:5840,sourceStart:5841,sectionOffset:0} as const;
  const deep=await awaitView(target,view=>view.index>0&&view.index<view.pages.length-1);
  expect(deep.pages[deep.index]!.anchor.sourceStart).toBeLessThanOrEqual(target.sourceStart);
  expect(deep.pages[deep.index+1]!.anchor.sourceStart).toBeGreaterThan(target.sourceStart);

  const totalPages=await new Promise<number>(resolve=>{
   changed=()=>{const total=book!.totalPages;if(total!==undefined)resolve(total);};
   book!.setFarPreparation(true);
   changed();
  });
  const first={section:'body',blockIndex:0,character:0,sourceStart:0,sectionOffset:0} as const;
  expect(book.viewport(first,text.length)).toBeUndefined();
  let position=first as BookPosition,visited=0;
  const parts:string[]=[];
  for(;;){
   const view=await awaitView(position,view=>view.atEnd||!!view.pages[view.index+1]);
   const page=view.pages[view.index]!;visited++;
   expect(page.anchor.sourceStart).toBeGreaterThanOrEqual(checkpoint);
   checkpoint=page.anchor.sourceStart+1;
   for(const {row} of page.lines)if(row.kind==='text'){
    expect(text.slice(row.sourceStart!,row.sourceStart!+row.text.length)).toBe(row.text);
    parts.push(row.text);
   }
   if(view.atEnd)break;
   position=view.pages[view.index+1]!.anchor;
  }
  expect(parts.join('')).toBe(text.replaceAll('\r\n',''));
  expect(visited).toBe(totalPages);
  expect(book.viewport(first,text.length)).toBeUndefined();
 }finally{book.close();}
});

const long='甲'.repeat(1024);
const image:ContentBlock={type:'image',url:'https://example.test/a.png',alt:'书图'};
const mixed:ContentBlock[]=[
 {type:'text',style:'body',text:"简短段落"},
 {type:'text',style:'body',text:'山路有雨，行人入林。 hello 👩‍👩‍👧‍👦 é 🇨🇳\r\n'.repeat(120)},
 image,
 {type:'text',style:'body',text:'未加载'},
 {type:'text',style:'body',text:'英文长词 '+'a'.repeat(1500)+' 装订。'},
];
for(const round of [true,false]){
 for(const unloaded of [undefined,(i:number)=>i===3]){
  test(`stream agrees page by page with legacy geometry round=${round} unloaded=${!!unloaded}`,()=>{
   const geometry={...options,width:192,height:192,fontSize:16,round,unloaded,
    measure:(text:string)=>Array.from(text).length*16,header:[35,170],footer:[35,60],ratios:{2:1.5}};
   for(const blocks of [[{type:'text',style:'body',text:long}] as const,mixed]){
    const exact=paginateBook(blocks,geometry);
    expect([...streamBookPages(blocks,geometry)].filter(Boolean)).toEqual(exact);
   }
  });
 }
}

test('memory pressure disables warming while explicit next and previous requests still load',async()=>{
 const block:ContentBlock={type:'text',style:'body',text:long};
 const pages=paginateBook([block],options);
 const target=pages[4]!.anchor;
 let changed=()=>{};
 const book=new ProgressiveBook([block],options,()=>changed(),error=>{throw error;});
 const wait=(when:()=>boolean)=>new Promise<void>(resolve=>{
  changed=()=>{if(when())resolve();};changed();
 });
 try{
  book.focus(target,long.length,1,false);
  await wait(()=>!!book.viewport(target,long.length,false));
  expect(book.viewport(target,long.length,false)?.pages).toEqual([pages[4]]);
  book.requestAdjacent(1);
  await wait(()=>book.viewport(target,long.length,false)?.pages.length===2);
  expect(book.viewport(target,long.length,false)?.pages).toEqual(pages.slice(4,6));
  book.cancelAdjacent();
  const next=pages[5]!.anchor;
  book.focus(next,long.length,1,false);
  expect(book.viewport(next,long.length,false)?.pages).toEqual([pages[5]]);
  book.requestAdjacent(-1);
  await wait(()=>book.viewport(next,long.length,false)?.pages.length===2);
  expect(book.viewport(next,long.length,false)?.pages).toEqual(pages.slice(4,6));
 }finally{book.close();}
});

test('a later 100,000-character token cannot reach the width provider in a candidate',()=>{
 const text='甲'.repeat(8)+'A'.repeat(100_000);
 let longest=0;
 const run=streamBookPages([{type:'text',style:'body',text}],{...options,measure:value=>{
  longest=Math.max(longest,value.length);return value.length*10;
 }});
 for(let i=0;i<2000&&!run.next().done;i++);
 run.return(undefined);
 expect(longest).toBeGreaterThan(0);
 expect(longest).toBeLessThanOrEqual(512);
});

test('restarting at checkpoints preserves every subsequent row, including inside a long unit',()=>{
 const blocks=[...mixed,{type:'text' as const,style:'body' as const,text:'（先）\r\n'+'甲乙'.repeat(350)}];
 const states:import('../../src/reader/pagination').PageResume[]=[];
 const geometry={...options,header:[35],footer:[50],unloaded:(index:number)=>index===3};
 const pages=[...streamBookPages(blocks,geometry,undefined,state=>states.push(state))].filter(Boolean);
 expect(states.length).toBeGreaterThan(10);
 for(const state of states.filter((_,index)=>index%4===0)){
  const index=pages.findIndex(page=>page!.anchor.blockIndex===state.blockIndex&&page!.anchor.sourceStart===state.sourceStart&&page!.anchor.section==='body');
  expect(index).toBeGreaterThanOrEqual(0);
  expect([...streamBookPages(blocks,geometry,state)].filter(Boolean)).toEqual(pages.slice(index));
 }
});

test('saved checkpoints survive reopening, bound reverse replay, and reject a changed font identity',async()=>{
 const {localPageIndex}=await import('../../src/reader/book-page-index');
 const text=readerFixtures.unbroken[0]!;
 const block:ContentBlock={type:'text',style:'body',text};
 const data=new Map<string,unknown>();
 const storage={get:<T>(key:string)=>data.get(key) as T|undefined,set:(key:string,value:unknown)=>{data.set(key,value);},delete:(key:string)=>{data.delete(key);}};
 const target={progress:{offset:0,progress:.85,updatedAt:0,textAnchor:{character:85000,fraction:0}}};
 let changed=()=>{},measurements=0;
 const make=(font:string)=>new ProgressiveBook([block],{...options,measure:value=>{measurements++;return options.measure(value);},
  pageIndex:localPageIndex(storage,'book',font),slices:{yieldTurn:()=>({result:Promise.resolve(),cancel(){}})}},
  ()=>changed(),error=>{throw error;});
 const until=(ready:()=>boolean)=>new Promise<void>(resolve=>{changed=()=>{if(ready())resolve();};changed();});
 let book=make('font-1');
 try{
  book.focus(target,text.length,-1,false);
  await until(()=>!!book.viewport(target,text.length,false));
  const center=book.viewport(target,text.length,false)!.pages[0]!.anchor;
  book.close();
  const snapshot=localPageIndex(storage,'book','font-1').read()!;
  expect(snapshot.checkpoints.length).toBeGreaterThan(1);
  book=make('font-1');measurements=0;
  book.focus(target,text.length,-1,false);
  await until(()=>!!book.viewport(target,text.length,false));
  expect(book.viewport(target,text.length,false)!.pages[0]!.anchor).toEqual(center);
  expect(measurements).toBeLessThan(2000);
  for(let i=0;i<2;i++){
   book.requestAdjacent(-1);
   await until(()=>book.viewport(target,text.length,false)?.index===1);
   const previous=book.viewport(target,text.length,false)!.pages[0]!.anchor;
   expect(previous.character).toBeLessThan(center.character);
   book.cancelAdjacent();
   book.focus(previous,text.length,-1,false);
   Object.assign(target.progress.textAnchor,{character:previous.character});
  }
  expect(measurements).toBeLessThan(3000);
  book.close();
  book=make('font-2');measurements=0;
  book.focus(target,text.length,-1,false);
  await until(()=>!!book.viewport(target,text.length,false));
  expect(measurements).toBeGreaterThan(3000);
 }finally{book.close();}
});

test('cancelled demand retains the page and failed preparation can retry',async()=>{
 const text='原文列车'.repeat(420),block:ContentBlock={type:'text',style:'body',text};
 const target=paginateBook([block],options)[4]!.anchor;
 let changed=()=>{},failOnce=false;
 const book=new ProgressiveBook([block],{...options,slices:{yieldTurn:()=>{
  const result=failOnce?Promise.reject(new Error('temporary scheduler failure')):Promise.resolve();
  failOnce=false;
  return {result,cancel(){}};
 }}},()=>changed(),()=>{});
 const until=(ready:()=>boolean)=>new Promise<void>(resolve=>{changed=()=>{if(ready())resolve();};changed();});
 try{
  book.focus(target,text.length,1,false);
  await until(()=>!!book.viewport(target,text.length,false));
  book.focus(target,text.length,1,false);
  book.requestAdjacent(-1);book.cancelAdjacent();
  await Bun.sleep(5);
  expect(book.viewport(target,text.length)?.pages).toHaveLength(1);
  failOnce=true;book.requestAdjacent(-1);
  await until(()=>book.layoutFailed);
  expect(book.viewport(target,text.length,false)?.pages[0]?.anchor).toEqual(target);
  book.retry();book.requestAdjacent(-1);
  await until(()=>book.viewport(target,text.length,false)?.index===1);
  expect(book.layoutFailed).toBe(false);
 }finally{book.close();}
});

test('tokenization yields on the deadline before a single long word ends',()=>{
 let checks=0;
 const tokens=breakUnitEnds('A'.repeat(100_000),0,()=>++checks===2);
 expect(tokens.next()).toEqual({done:false,value:undefined});
 // The fixed work checkpoint lies farther away than these two clock checks.
 expect(checks).toBe(2);
 tokens.return(undefined);
});

test('expired budget interrupts consecutive empty blocks and controls within a page',()=>{
 let visited=0,checks=0;
 const empty={get type(){visited++;return 'text' as const;},style:'body' as const,text:''};
 const steps=streamBookPages(Array.from({length:100000},()=>empty),options,undefined,undefined,()=>{checks++;return true;});
 expect(steps.next()).toEqual({done:false,value:undefined});
 expect(visited).toBeLessThanOrEqual(1);
 expect(checks).toBe(1);
 steps.return(undefined);
 const controls=streamBookPages([],{...options,header:Array(100000).fill(0)},undefined,undefined,()=>true);
 expect(controls.next()).toEqual({done:false,value:undefined});
 controls.return(undefined);
});

test('review cases preserve graphemes, legacy pages and checkpoint continuation',()=>{
 const measure=(s:string)=>Array.from(s).length*16;
 const opts={width:192,height:192,round:true,fontSize:16,measure};
 for(const text of ['甲'.repeat(1024),'甲\u200d\n乙','（\r\n甲','甲\r\n'.repeat(400),
  '甲 '+ '🇦🇧'.repeat(100),'xxxxx'.repeat(44)+'\u200d文','甲'+'A'.repeat(530)]){
  const blocks=[{type:'text',style:'body',text}] as const;
  const pages:import('../../src/reader/pagination').BookPage[]=[];
  const checkpoints:Array<[number,import('../../src/reader/pagination').PageResume]>=[];
  let maxCandidate=0;
  for(const page of streamBookPages(blocks,{...opts,measure:s=>{maxCandidate=Math.max(maxCandidate,s.length);return measure(s);}},
   undefined,resume=>checkpoints.push([pages.length,resume])))if(page)pages.push(page);
  expect(pages).toEqual(paginateBook(blocks,opts));
  expect(maxCandidate).toBeLessThanOrEqual(512);
  for(const [i,resume] of checkpoints)expect([...streamBookPages(blocks,opts,resume)].filter(Boolean)).toEqual(pages.slice(i));
 }
});

test('oversized combining graphemes use exact scalar widths and preserve legacy pages',()=>{
 const marks='\u0301'.repeat(600),cluster='甲'+marks;
 const withoutMarks=(s:string)=>s.replace(/\p{M}/gu,'').length*16;
 const opts={width:192,height:192,round:true,fontSize:16};
 for(const [text,measure] of [
  [cluster,(s:string)=>s.length*.19],
  ['乙'+cluster+'丙',withoutMarks],
  ['ab'+marks+'c',withoutMarks],
  [('乙'+cluster+'丙\r\n').repeat(20),withoutMarks],
 ] as const){
  const blocks=[{type:'text',style:'body',text}] as const;
  const expected=paginateBook(blocks,{...opts,measure});
  const actual:import('../../src/reader/pagination').BookPage[]=[];
  const checkpoints:Array<[number,import('../../src/reader/pagination').PageResume]>=[];
  for(const page of streamBookPages(blocks,{...opts,measure,measureBatch:texts=>{
   for(const candidate of texts)expect(candidate.length).toBeLessThanOrEqual(512);
   return texts.map(measure);
  }},undefined,resume=>checkpoints.push([actual.length,resume])))if(page)actual.push(page);
  expect(actual.map(page=>page.anchor)).toEqual(expected.map(page=>page.anchor));
  expect(actual).toEqual(expected);
  for(const [index,resume] of checkpoints)expect([...streamBookPages(blocks,{...opts,measure},resume)].filter(Boolean)).toEqual(expected.slice(index));
 }
});

test('an isolated oversized grapheme yields during scanning and measures the whole grapheme once',()=>{
 const text='甲'+'\u0301'.repeat(100_000);
 let checks=0,calls=0,yields=0;
 const pages=streamBookPages([{type:'text',style:'body',text}],{...options,measure(value){
  expect(value).toBe(text);
  calls++;
  return 16;
 }},undefined,undefined,()=>++checks===8||calls>0);
 for(;;){
  checks=0;
  const step=pages.next();
  if(step.done)break;
  if(step.value)expect(step.value.lines[0]!.row).toMatchObject({text,character:0,sourceStart:0});
  else yields++;
 }
 expect(yields).toBeGreaterThan(100);
 expect(calls).toBe(1);
});

test('corrupt cached index starts over instead of reporting end of chapter',async()=>{
 const {bookPageKey,localPageIndex}=await import('../../src/reader/book-page-index');
 const blocks=[{type:'text',style:'body',text:'甲'.repeat(1024)}] as const;
 const opts={width:192,height:192,round:true,fontSize:16,measure:(s:string)=>Array.from(s).length*16};
 const pages=paginateBook(blocks,opts);
 const rows=new Map<string,unknown>();
 const storage={get:<T>(key:string)=>rows.get(key) as T|undefined,set:(key:string,value:unknown)=>{rows.set(key,value);},delete:(key:string)=>rows.delete(key)};
 const port=localPageIndex(storage,'x','f');
 const keySteps=bookPageKey(blocks,[192,192,true,16,undefined,undefined,undefined,undefined,'f']);
 let key=keySteps.next();while(!key.done)key=keySteps.next();
 const checkpointsAtStart:import('../../src/reader/book-page-index').IndexedPageResume[]=[];
 streamBookPages(blocks,opts,undefined,state=>checkpointsAtStart.push({...state,index:0})).next();
 expect(checkpointsAtStart).toHaveLength(1);
 for(const [anchors,checkpoints] of [
  [[pages[0]!.anchor],checkpointsAtStart],
  [[{section:'body',character:90000,blockIndex:77,sourceStart:80000,sectionOffset:0}],[]],
  [[pages[1]!.anchor,pages[0]!.anchor],[]],
  [pages.map(page=>page.anchor),[{index:0,blockIndex:0,sourceStart:1,character:1,unitEnd:2,lastCount:8}]],
 ] as const){
  port.write({key:key.value,anchors:[...anchors] as typeof pages[number]['anchor'][],checkpoints:[...checkpoints],finished:true});
  const target={progress:{offset:0,updatedAt:0,progress:.8}};
  let book:ProgressiveBook|undefined;
  try{
   const view=await new Promise<NonNullable<ReturnType<ProgressiveBook['viewport']>>>((resolve,reject)=>{
    book=new ProgressiveBook(blocks,{...opts,pageIndex:port},()=>{
     const result=book!.viewport(target,1024,false);
     if(result&&book!.totalPages!==undefined)resolve(result);
    },reject);
    book.focus(target,1024,1,true);
    book.setFarPreparation(true);
   });
   expect(book?.totalPages).toBe(pages.length);
   expect(view.atEnd).toBe(false);
   expect(view.pages[view.index]?.anchor).toEqual(pages.filter(page=>page.anchor.character<=Math.round(1024*.8)).at(-1)!.anchor);
  }finally{book?.close();}
 }
});

test('cached pages with a missing start or invented tail cannot publish a wrong source position',async()=>{
 const {bookPageKey,localPageIndex}=await import('../../src/reader/book-page-index');
 const text='甲'.repeat(1024),blocks=[{type:'text',style:'body',text}] as const;
 const opts={...options,width:192,height:192,fontSize:16,measure:(s:string)=>s.length*16};
 const pages=paginateBook(blocks,opts),anchors=pages.map(page=>page.anchor);
 const checkpoints:import('../../src/reader/book-page-index').IndexedPageResume[]=[];
 let index=0;
 for(const page of streamBookPages(blocks,opts,undefined,state=>{
  if(index%4===0)checkpoints.push({...state,index});
 }))if(page)index++;
 const steps=bookPageKey(blocks,[192,192,true,16,undefined,undefined,undefined,undefined,'f']);
 let key=steps.next();while(!key.done)key=steps.next();
 const data=new Map<string,unknown>(),storage={
  get:<T>(k:string)=>data.get(k) as T|undefined,set:(k:string,v:unknown)=>{data.set(k,v);},delete:(k:string)=>data.delete(k),
 };
 const port=localPageIndex(storage,'book','f'),last=anchors.at(-1)!;
 const invented=[1,2].map(n=>({...last,character:last.character+n,sourceStart:last.sourceStart+n}));
 const cases=[
  {anchors:anchors.slice(4),checkpoints:checkpoints.slice(1).map(state=>({...state,index:state.index-4})),character:0,expected:anchors[0]},
  {anchors:[...anchors,...invented],checkpoints:[...checkpoints,{...invented[1]!,index:22,unitEnd:1023,lastCount:1}],
   character:invented[0]!.character,expected:last},
 ];
 for(const fixture of cases){
  port.write({key:key.value,finished:true,anchors:fixture.anchors,checkpoints:fixture.checkpoints});
  const target={progress:{offset:0,progress:fixture.character/text.length,updatedAt:0,textAnchor:{character:fixture.character,fraction:0}}};
  let book:ProgressiveBook|undefined,slices=0;
  try{
   await new Promise<void>((resolve,reject)=>{
    book=new ProgressiveBook(blocks,{...opts,pageIndex:port,slices:{onSlice(){if(++slices>100)reject(Error('replayed the same absent page'));}}},()=>{
     const view=book!.viewport(target,text.length);
     if(view){
      try{expect(view.pages[view.index]?.anchor).toEqual(fixture.expected);}catch(error){reject(error);}
      if(book!.totalPages===pages.length)resolve();
     }
    },reject);
    book.focus(target,text.length,1,true);book.setFarPreparation(true);
   });
  }finally{book?.close();}
 }
 // A valid JSON edit to the stored page sequence must still fail integrity.
 const storageKey='watchrss.reader.page-index.v3:book';
 const actual=data.get(storageKey) as string;
 const damaged=JSON.parse(actual.slice(9));
 damaged.anchors.splice(4,1);
 data.set(storageKey,actual.slice(0,9)+JSON.stringify(damaged));
 expect(port.read()).toBeUndefined();
});

test('corrupt index eviction cannot delete settings',async()=>{
 const {localPageIndex}=await import('../../src/reader/book-page-index');
 const data=new Map<string,unknown>(),setting='watchrss.reader.progressive-pagination.enabled';
 let commits=0;
 const storage={get:<T>(key:string)=>data.get(key) as T|undefined,set:(key:string,value:unknown)=>{data.set(key,value);},delete:(key:string)=>data.delete(key),
  batch:<T>(write:()=>T)=>{commits++;return write();}};
 data.set(setting,true);
 const prefix='watchrss.reader.page-index.v3:';
 for(const key of ['a','b','c','d'])data.set(prefix+key,'cached');
 data.set('watchrss.reader.page-index.catalog.v3',['x',prefix+'a',prefix+'b',prefix+'c',setting,prefix+'d',7,null]);
 localPageIndex(storage,'1','f').write({key:'x',anchors:[],checkpoints:[],finished:false});
 expect(data.get(setting)).toBe(true);
 expect(commits).toBe(1);
 expect(data.has(prefix+'d')).toBe(false);
});

test('synthetic clock retains checkpoints inside long candidate scanning',()=>{
 let clock=0,callbacks=0,maxCallbacks=0,maxCandidate=0;
 const blocks=[{type:'text',style:'body',text:'甲'.repeat(8)+'A'.repeat(100004)}] as const;
 const pages=streamBookPages(blocks,{...options,measure:s=>{clock+=.11;maxCandidate=Math.max(maxCandidate,s.length);return s.length*16;}},
  undefined,undefined,()=>{clock+=.03;callbacks++;return clock>=.75;});
 for(let step=0;step<2500;step++){
  clock=0;callbacks=0;
  if(pages.next().done)break;
  maxCallbacks=Math.max(maxCallbacks,callbacks);
 }
 pages.return(undefined);
 expect(maxCandidate).toBeLessThanOrEqual(512);
 expect(maxCallbacks).toBeGreaterThan(1);
 expect(maxCallbacks).toBeLessThanOrEqual(26);
});
