import {expect,test} from 'bun:test';
import {readerFontResolver} from '../src/reader/font-assets.ts';
import {defaultReaderPreset,resolvedReaderStyle} from '../src/reader/preset.ts';
import {requestReaderLayout} from '../src/reader/platform-layout.ts';
import {systemTextOptions,requiresReaderSystemText} from '../src/reader/system-text.ts';
import {requestWatchTitleLines} from '../src/reader/platform-title.ts';
import {watchTitleLines} from '../src/reader/measured-text.ts';
import type {ContentBlock} from '../src/reader/content.ts';
const assets={fonts:[{id:'serif',fileName:'serif.ttc',sha256:'one',updatedAt:1,deleted:false},{id:'gone',fileName:'gone.ttf',deleted:true},{id:'bad',fileName:'../outside.ttf',deleted:false}],backgrounds:[],deletions:[]};
test('live fonts resolve safely by asset identity and resource changes invalidate line caching',()=>{
 const p=defaultReaderPreset();p.body.fontAssetId='serif';p.body.fontFaceIndex=2;p.body.variationSettings="'wght' 650";
 const resolve=readerFontResolver({assets});expect(resolve(p.body)).toMatchObject({fontPath:'reader_assets/fonts/serif.ttc',fontFaceIndex:2,variationSettings:"'wght' 650"});
 expect(readerFontResolver({assets},1)(p.body).fontRevision).not.toBe(resolve(p.body).fontRevision);
 for(const id of ['gone','bad','missing'])expect(resolve({...p.body,fontAssetId:id}).fontPath).toBeUndefined();
 p.categoryTypographyEnabled=true;p.title={useOwnFont:true,fontAssetId:null};expect(resolve(resolvedReaderStyle(p,'title')).fontPath).toBeUndefined();
});
test('native paragraph and pixel requests select identical category font properties',async()=>{
 const p=defaultReaderPreset();p.body.fontAssetId='serif';p.body.fontFaceIndex=1;p.body.variationSettings="'wght' 600";p.body.underline=true;p.body.strikethrough=true;p.categoryTypographyEnabled=true;p.title={fontWeight:650,fontSizeSp:22};
 const resolve=readerFontResolver({assets}),block:ContentBlock={type:'text',style:'title',text:'Font title'},requests:any[]=[];
 await requestReaderLayout([block],200,14,2,p,args=>{requests.push(args);return {result:Promise.resolve({lines:[{start:0,end:10,visibleEnd:10}]}),cancel(){}};},()=>{},error=>{throw error;},resolve).done;
 expect(requests).toHaveLength(1);expect(requests[0]).toMatchObject({fontPath:'reader_assets/fonts/serif.ttc',fontFaceIndex:1,variationSettings:"'wght' 600",fontWeight:650,fontSizePx:44});
 const pixels=systemTextOptions({kind:'text',text:'Font title',top:0,height:30,lineHeight:30,gap:0,blockIndex:0,character:0,fontSlot:1,scale:1,color:'#ffffffff'},'title',14,200,2,p,undefined,resolve);
 expect(pixels).toMatchObject({underline:true,strikethrough:true});
 for(const key of ['fontPath','fontFaceIndex','variationSettings','fontWeight','fontSizePx'] as const)expect(pixels[key]).toBe(requests[0][key]);
 expect(requiresReaderSystemText('plain Latin',p,'title')).toBe(true);p.body.fontAssetId=null;p.body.variationSettings='';expect(requiresReaderSystemText('plain Latin',p)).toBe(true);expect(requiresReaderSystemText('plain Latin')).toBe(false);
});
test('asynchronous title font measurements preserve synchronous native-title planning',async()=>{
 for(const text of ['阅读 让时间慢下来','Variable Font WWW iii','A😀B👩‍💻 title','甲乙丙丁戊己庚辛壬癸']){
  const measure=(s:string)=>Array.from(s).reduce((n,c)=>n+(c==='W'?21:c==='i'?4:13),0);let result:string[]=[];
  await requestWatchTitleLines(text,180,2,t=>({result:Promise.resolve({widthPx:measure(t)*2}),cancel(){}}),v=>result=v,error=>{throw error;}).done;
  expect(result).toEqual(watchTitleLines(text,180,measure));
 }
});
test('cancelled title measurement cannot publish or continue its plan',async()=>{
 let resolve!:(value:{widthPx:number})=>void,cancelled=0,calls=0,published=0;
 const task=requestWatchTitleLines('ABCDEFGHIJKLMN',100,1,()=>{calls++;return {result:new Promise(r=>resolve=r),cancel(){cancelled++;}};},()=>published++,()=>{});
 task.cancel();resolve({widthPx:20});await task.done;expect([calls,cancelled,published]).toEqual([1,1,0]);
});

test('custom title speech highlights use shaped caret coordinates',async()=>{
 const {titleHighlightRects}=await import('../src/reader/speech-highlight-layout.ts');
 const highlight={isTitle:true,sourceStart:1,sourceEnd:3} as import('../src/reader/speech-highlight.ts').SpeechHighlight;
 expect(titleHighlightRects('ABCD',['ABCD'],highlight,200,{fontSlot:1,scale:1,lineHeight:20},()=>1,[{top:5,height:24}],[[40,51,78,93,130]])).toEqual([{left:51,top:5,width:42,height:24}]);
});

test('native title hints avoid service round trips without deciding any line break',async()=>{
 const measure=(s:string)=>Array.from(s).reduce((n,c)=>n+(c.codePointAt(0)!%17)+6.25,0);
 for(let i=0;i<160;i++){
  const text=Array.from('标题 🧑🏽‍💻 A e\u0301 — 测试 １２,Ⅲ'.repeat(12)).slice(0,2+i).join('');
  const w=53+i%141,scale=1.625,expected=watchTitleLines(text,w,measure);
  const candidates=new Set<string>();
  watchTitleLines(text,w,t=>{candidates.add(t);return measure(t)*(i%3===0?1:1.23);});
  let calls=0,batches=0,result:string[]=[];
  await requestWatchTitleLines(text,w,scale,(t,samples)=>{
   calls++;
   if(samples){
    batches++;
    expect(samples.includes(t)).toBeFalse();
    expect(samples.length).toBeLessThanOrEqual(32);
    expect(samples.join('').length).toBeLessThanOrEqual(4096);
   }
   return {result:Promise.resolve({widthPx:measure(t)*scale,sampleWidthsPx:samples?.map(s=>measure(s)*scale)}),cancel(){}};
  },value=>result=value,e=>{throw e;},candidates).done;
  expect(result).toEqual(expected);
  expect(batches).toBeLessThanOrEqual(1);
  if(i%3===0&&candidates.size<=32)expect(calls).toBe(1);
 }
});
test('older native measurers and incomplete or invalid sample arrays fall back to exact probes',async()=>{
 const text='较长文本副标题与一行额外文本 ABCD',width=86;
 const measure=(s:string)=>s.length*14,candidates=new Set<string>();
 const expected=watchTitleLines(text,width,t=>{candidates.add(t);return measure(t);});
 for(const mode of ['missing','partial','negative','nan','invalid','sparse']){
  let result:string[]=[],calls=0;
  await requestWatchTitleLines(text,width,1,(t,samples)=>{
   calls++;
   const bad=samples?.map(()=>0);
   if(bad)bad[bad.length-1]=mode==='negative'?-1:NaN;
   const sampleWidthsPx=mode==='sparse'?Array<number>(samples?.length??0):mode==='missing'?undefined:mode==='partial'?[0]:mode==='invalid'?{} as number[]:bad;
   return {result:Promise.resolve({widthPx:measure(t),sampleWidthsPx}),cancel(){}};
  },value=>result=value,e=>{throw e;},candidates).done;
  expect(result).toEqual(expected);
  expect(calls).toBe(candidates.size);
 }
});
test('batching does not hide a font failure or retry a cancelled host operation',async()=>{
 for(const code of [undefined,'cancelled','io','internal']){
  const error=Object.assign(Error('title measurement failed'),{code});
  const failures:unknown[]=[];
  let calls=0,updates=0;
  const task=requestWatchTitleLines('Measure title',42,1,(_text,samples)=>{
   calls++;
   return {result:samples?Promise.reject(error):Promise.resolve({widthPx:9}),cancel(){}};
  },()=>updates++,failure=>failures.push(failure),new Set(['Measure','title']));
  await task.done;
  expect(calls).toBe(1);
  expect(failures).toEqual([error]);
  expect(updates).toBe(0);
 }
});
test('a host rejecting samples gets one ordinary retry, cancellation suppresses it',async()=>{
 const text='A headline that needs several measurements',w=91,measure=(s:string)=>s.length*8.5;
 const candidates=new Set<string>();
 const expected=watchTitleLines(text,w,t=>{candidates.add(t);return measure(t);});
 for(const mode of ['async','sync','cancel']){
  let ordinary=0,batches=0;
  let result:string[]|undefined;
  const task=requestWatchTitleLines(text,w,1,(t,samples)=>{
   if(samples){
    batches++;
    if(mode==='sync')throw Object.assign(Error('unknown argument'),{code:'invalid_argument'});
    return {result:Promise.reject(Object.assign(Error('optional field unsupported'),{code:'unsupported'})),cancel(){}};
   }
   ordinary++;
   return {result:Promise.resolve({widthPx:measure(t)}),cancel(){}};
  },v=>result=v,error=>{throw error;},candidates);
  if(mode==='cancel')task.cancel();
  await task.done;
  expect(result).toEqual(mode==='cancel'?undefined:expected);
  expect(batches).toBe(1);
  expect(ordinary).toBe(mode==='cancel'?0:candidates.size);
 }
});
