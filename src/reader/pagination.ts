import {preparePageWindow,type MeasureAtlasBreaks,type MeasureTextBatch} from '@podjs/framework/progressive-pages';
import type {TextLayoutSliceOptions} from '@podjs/framework/text-layout';
import {readerMediaRatio} from './media-geometry.ts';
import type {ContentBlock} from './content.ts';
import {contentFont,presetContentFont,type ReaderRow} from './content-layout.ts';
import {breakUnits,breakUnitEnds} from '@podjs/framework/text-lines';
import type {ReaderPreset} from './preset.ts';

export interface PageAnchor {section:'header'|'body'|'footer';character:number;blockIndex:number;sourceStart:number;sectionOffset:number}
export interface PageLine {row:ReaderRow;left:number;top:number;width:number}
export interface BookPage {anchor:PageAnchor;lines:PageLine[];controls?:{index:number;offset:number;height:number}[];loading?:number;sourceByteStart?:number}
export interface PaginationOptions {width:number;height:number;round:boolean;fontSize:number;preset?:ReaderPreset;measure:(text:string,slot:number)=>number;measureBatch?:MeasureTextBatch;measureBreaks?:MeasureAtlasBreaks;measureWithHint?:(first:string,hint:string,slot:number)=>number;ratios?:Readonly<Record<number,number>>;header?:readonly number[];footer?:readonly number[];unloaded?:(index:number)=>boolean}
/** The entire line rectangle, including its top and bottom corners, fits the circle. */
export function circleLineBounds(width:number,height:number,top:number,lineHeight:number,round:boolean,margin=6){
 if(!round)return {left:14,width:Math.max(1,width-28)};
 const radius=Math.min(width,height)/2-margin,dy=Math.max(Math.abs(top-height/2),Math.abs(top+lineHeight-height/2));
 const half=Math.sqrt(Math.max(0,radius*radius-dy*dy));
 return {left:width/2-half,width:2*half};
}
const anchor=(section:PageAnchor['section'],character=0,blockIndex=0,sourceStart=0,sectionOffset=0):PageAnchor=>({section,character,blockIndex,sourceStart,sectionOffset});
const MARK=/[\p{M}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]/u,FLAG=/[\u{1F1E6}-\u{1F1FF}]/u;
function graphemes(text:string){
 if(!MARK.test(text)&&!FLAG.test(text))return Array.from(text);
 const out:string[]=[];let regional=false;
 for(const cp of text){const last=out.at(-1),mark=MARK.test(cp),flag=FLAG.test(cp);
  if(last&&(mark||last.endsWith('\u200D')||flag&&regional))out[out.length-1]+=cp;else out.push(cp);
  regional=flag&&!regional;
 }
 return out;
}
const probeLimit=512;

// Match the legacy grapheme fallback, while keeping only a source offset
// and checking the deadline inside a cluster of arbitrary length.
function* graphemeEnd(source:string,start:number,end:number,expired?:()=>boolean):Generator<undefined,number>{
 let cp=String.fromCodePoint(source.codePointAt(start)!),at=start+cp.length;
 let join=cp==='\u200d',regional=FLAG.test(cp),checks=0;
 while(at<end){
  cp=String.fromCodePoint(source.codePointAt(at)!);
  const flag=FLAG.test(cp);
  if(!join&&!MARK.test(cp)&&!(flag&&regional))break;
  at+=cp.length;join=cp==='\u200d';regional=flag&&!regional;
  if(++checks%8===0&&expired?.())yield undefined;
 }
 return at;
}

function* controlPages(width:number,height:number,round:boolean,section:'header'|'footer',heights:readonly number[],expired?:()=>boolean):Generator<BookPage|undefined>{
  const safe=round?Math.floor((Math.min(width,height)-16)/Math.SQRT2):height-28;
  if(safe<=0)return;
 let page:BookPage|undefined,y=0,sectionOffset=0;
  for(let index=0;index<heights.length;index++){
   if(expired?.())yield undefined;
   const total=heights[index]!;let offset=0;
   while(offset<total){
    if(expired?.())yield undefined;
    if(!page||y>=safe||offset===0&&total<=safe&&y+total>safe){if(page)yield page;page={anchor:anchor(section,0,0,0,sectionOffset+offset),lines:[],controls:[]};y=0;}
    const part=Math.min(total-offset,safe-y);page.controls!.push({index,offset,height:part});y+=part;offset+=part;
   }
   sectionOffset+=total;
  }
 if(page)yield page;
}
// A block may start partway down a page. Measure that suffix once, then
// repeat the same chord widths as each new page starts. The paginator still
// owns every anchor, paragraph gap and cooperative yield.
function atlasBreaks(text:string,startY:number,font:{lineHeight:number;fontSlot:number;scale:number;tracking:number},options:PaginationOptions){
 const {measureBreaks,width,height,round}=options;
 if(!measureBreaks||text.length<16||text.length>1024||!(font.lineHeight>=1))return;
 const widths:number[]=[];
 const add=(top:number)=>{
  for(;top+font.lineHeight<=height-34&&widths.length<=64;top+=font.lineHeight)
   widths.push(circleLineBounds(width,height,top,font.lineHeight,round).width);
 };
 if(startY!==12)add(startY);
 const restart=widths.length;
 add(12);
 if(widths.length===restart||widths.length>64)return;
 return measureBreaks(text,font.fontSlot,font.scale,font.tracking,widths,restart);
}

/** Build discrete pages from source text. No continuous-scroll offsets or viewport cropping. */
export function* paginateBookSteps(blocks:readonly ContentBlock[],options:PaginationOptions):Generator<void,BookPage[]>{
 const {width,height,round}=options,pages:BookPage[]=[];
 for(const control of controlPages(width,height,round,'header',options.header??[]))if(control)pages.push(control);
 let page:BookPage|undefined,y=12,character=0;
 const newPage=(start:PageAnchor)=>{page={anchor:start,lines:[]};pages.push(page);y=12;};
 for(let blockIndex=0;blockIndex<blocks.length;blockIndex++){
  const block=blocks[blockIndex]!;
  // Imported chunks paginate independently, so loading the next chunk cannot rewrite a page already read.
  if(options.unloaded)page=undefined;
  if(options.unloaded?.(blockIndex)){page=undefined;pages.push({anchor:anchor('body',character,blockIndex),lines:[],loading:blockIndex});continue;}
  if(block.type!=='text'){
   const side=round?Math.floor((Math.min(width,height)-16)/Math.SQRT2):width-28;
   const ratio=readerMediaRatio(block,options.ratios?.[blockIndex]);
   const mediaHeight=Math.min(side,side/ratio,height-28),mediaWidth=Math.min(side,mediaHeight*ratio);
   newPage(anchor('body',character,blockIndex));
   page!.lines.push({row:{kind:block.type,block,blockIndex,character,top:0,height:mediaHeight,gap:0},left:(width-mediaWidth)/2,top:(height-mediaHeight)/2,width:mediaWidth});page=undefined;continue;
  }
  const text=block.text.replace(/\r\n?/g,'\n'),font=options.preset?presetContentFont(options.preset,block.style):{...contentFont(options.fontSize,block.style),tracking:0,textAlign:0};
  const lineHeight=font.lineHeight;
  // Progress addresses the original UTF-16 text. Output rows advance in
  // order, so only the next removed CR and the accumulated shift are needed.
  let nextPair=block.text.indexOf('\r\n'),removed=0;
  if(page?.lines.length)y+=6;
  const cuts=atlasBreaks(text,page?y:12,font,options);
  let cut=0;
  const units=cuts?[]:text.split(/(\n)/).flatMap(part=>part==='\n'?['\n']:breakUnits(part));
  // Each unit covers a contiguous range in the normalized source. The end
  // stays fixed even when only part of a long word fits on this row.
  let end=0;
  const ends=units.map(unit=>end+=unit.length);
  const simple=!!cuts||!/[\uD800-\uDFFF]/.test(text)&&!MARK.test(text);
  let unit=0,position=0,paragraphEnd=units.indexOf("\n"),lastCount=8;
  if(paragraphEnd<0)paragraphEnd=units.length;
  const scaled=(value:string,width:number)=>width*font.scale+(font.tracking?Math.max(0,(simple?value.length:graphemes(value).length)-1)*font.tracking:0);
  const measure=(value:string)=>scaled(value,options.measure(value,font.fontSlot));
  while(cuts?cut<cuts.length:unit<units.length){
   let sourceStart=position+removed;
   while(nextPair>=0&&nextPair<sourceStart){removed++;sourceStart++;nextPair=block.text.indexOf('\r\n',nextPair+2);}
   if(!page||y+lineHeight>height-34)newPage(anchor('body',character+position,blockIndex,sourceStart));
   let bounds=circleLineBounds(width,height,y,lineHeight,round);
   // A tall font can make the first polar chord too narrow. Move down to a usable chord.
   if(!cuts){
    const first=simple?text[position]!:(graphemes(units[unit]!)[0]??'');
    while(bounds.width<measure(first)&&y+lineHeight<height/2){y+=2;bounds=circleLineBounds(width,height,y,lineHeight,round);}
   }
   let line='',consumed=0;
   if(cuts){
    const end=cuts[cut++]!;
    line=text.slice(position,text[end-1]==='\n'?end-1:end);
    consumed=end-position;
   }else if(unit===paragraphEnd){unit++;consumed=1;}
   else {
    const fits=(count:number)=>measure(text.slice(position,ends[unit+count-1]))<=bounds.width;
    let low=0,high=Math.min(paragraphEnd-unit,256),estimated=Math.min(high,lastCount);
    if(fits(estimated)){
     low=estimated;
     while(low<high){const next=Math.min(high,Math.max(low+1,low*2));if(fits(next))low=next;else{high=next-1;break;}}
    }else high=estimated-1;
    while(low<high){const middle=Math.floor((low+high+1)/2);if(fits(middle))low=middle;else high=middle-1;}
    if(low){unit+=low;line=text.slice(position,ends[unit-1]);consumed=line.length;lastCount=low;}
    else {
     const value=units[unit]!,points=simple?undefined:graphemes(value);
     const prefix=(size:number)=>points?points.slice(0,size).join(''):value.slice(0,size);
     let lo=1,hi=points?.length??value.length;
     while(lo<hi){const middle=Math.floor((lo+hi+1)/2);if(measure(prefix(middle))<=bounds.width)lo=middle;else hi=middle-1;}
     line=prefix(lo);consumed=line.length;
     if(consumed===value.length)unit++;else units[unit]=value.slice(consumed);
    }
    if(unit===paragraphEnd&&units[unit]==='\n'){unit++;consumed++;}
   }
   if(unit>paragraphEnd){paragraphEnd=units.indexOf('\n',unit);if(paragraphEnd<0)paragraphEnd=units.length;}
   const row:ReaderRow={kind:'text',text:line,blockIndex,sourceStart,character:character+position,top:y,height:lineHeight,gap:0,...font,lineHeight};
   page!.lines.push({row,left:bounds.left,top:y,width:bounds.width});position+=consumed;y+=lineHeight;yield;
  }
  character+=text.length+1;
 }
 for(const control of controlPages(width,height,round,'footer',options.footer??[]))if(control)pages.push(control);
 return pages.length?pages:[{anchor:anchor('body'),lines:[]}];
}
export interface PageResume {
 blockIndex:number;sourceStart:number;character:number;unitEnd:number;lastCount:number;
}
/** Emit completed pages and cooperative checkpoints without retaining the
 * chapter. The line and paragraph state survives every scheduler yield. */
export function* streamBookPages(blocks:readonly ContentBlock[],options:PaginationOptions,resume?:PageResume,checkpoint?:(value:PageResume)=>void,expired?:()=>boolean):Generator<BookPage|undefined>{
 const {width,height,round}=options;
 let emitted=!!resume,page:BookPage|undefined,y=12,character=resume?.character??0;
 if(!resume)for(const control of controlPages(width,height,round,'header',options.header??[],expired)){if(control)emitted=true;yield control;}
 for(let blockIndex=resume?.blockIndex??0;blockIndex<blocks.length;blockIndex++){
  if(expired?.())yield undefined;
  const block=blocks[blockIndex]!,loading=options.unloaded?.(blockIndex);
  if(page&&(options.unloaded||block.type!=='text')){emitted=true;yield page;page=undefined;}
  if(loading){emitted=true;yield {anchor:anchor('body',character,blockIndex),lines:[],loading:blockIndex};continue;}
  if(block.type!=='text'){
   const side=round?Math.floor((Math.min(width,height)-16)/Math.SQRT2):width-28;
   const ratio=readerMediaRatio(block,options.ratios?.[blockIndex]);
   const h=Math.min(side,side/ratio,height-28),w=Math.min(side,h*ratio);
   emitted=true;yield {anchor:anchor('body',character,blockIndex),lines:[{
    row:{kind:block.type,block,blockIndex,character,top:0,height:h,gap:0},left:(width-w)/2,top:(height-h)/2,width:w,
   }]};
   continue;
  }
  const font=options.preset?presetContentFont(options.preset,block.style):{...contentFont(options.fontSize,block.style),tracking:0,textAlign:0};
  const source=block.text,saved=resume?.blockIndex===blockIndex?resume:undefined;
  const lineHeight=font.lineHeight,steps=breakUnitEnds(source,saved?.unitEnd,expired);
  const pending:number[]=saved?[saved.unitEnd]:[];
  let head=0,ended=false,position=0,sourceStart=saved?.sourceStart??0,lastCount=saved?.lastCount??8;
  const newline=(end:number|undefined)=>end!==undefined&&(source[end-1]==='\n'||source[end-1]==='\r');
  const available=()=>pending.length-head-(head<pending.length&&newline(pending.at(-1))?1:0);
  function* fill(count:number):Generator<undefined>{
   let work=0;
   while(!ended&&pending.length-head<count&&(head===pending.length||!newline(pending.at(-1)))){
    const step=steps.next();
    if(step.done)ended=true;
    else if(step.value===undefined)yield undefined;
    else pending.push(step.value);
    if(++work%8===0&&expired?.())yield undefined;
   }
  }
  // Units are adjacent spans. Check their end before creating a candidate.
  const shortCandidate=(count:number):string|undefined=>{
   const start=sourceStart,end=count?pending[head+count-1]!:start;
   return end-start<=probeLimit?source.slice(start,end):undefined;
  };
  const scaled=(value:string,w:number)=>w*font.scale+(font.tracking?Math.max(0,graphemes(value).length-1)*font.tracking:0);
  const measure=(value:string)=>scaled(value,options.measure(value,font.fontSlot));
  function* measureWide(start:number,end:number,single=false):Generator<undefined,number>{
   let count=1;
   if(font.tracking&&!single){
    count=0;
    for(let at=start;at<end;count++){
     at=yield* graphemeEnd(source,at,end,expired);
     if(expired?.())yield undefined;
    }
   }
   if(expired?.())yield undefined;
   const width=options.measure(source.slice(start,end),font.fontSlot)*font.scale+Math.max(0,count-1)*font.tracking;
   if(expired?.())yield undefined;
   return width;
  }
  let ordinaryLengths:Map<number,number>|undefined;
  // Only an indivisible grapheme can extend a probe. A long ordinary word
  // still stops at the normal budget, even when it follows a wide grapheme.
  function* ordinaryLength(start:number,end:number,first?:number):Generator<undefined,number>{
   if(end-start<=probeLimit)return end-start;
   const previous=ordinaryLengths?.get(start);
   if(previous!==undefined)return previous;
   // Pure ASCII words reach the limit before any special cluster can
   // occur. Include a lookahead so an extender at the boundary is seen.
   if(end-start>probeLimit+4&&/^[\x00-\x7f]+$/.test(source.slice(start,start+probeLimit+4)))return probeLimit+1;
   let at=first??start;
   let ordinary=at-start<=probeLimit?at-start:0;
   while(at<end&&ordinary<=probeLimit){
    const next=yield* graphemeEnd(source,at,end,expired),length=next-at;
    if(length<=probeLimit)ordinary+=length;
    at=next;
    if(expired?.())yield undefined;
   }
   ordinaryLengths??=new Map();
   if(ordinaryLengths.size>=16)ordinaryLengths.delete(ordinaryLengths.keys().next().value!);
   ordinaryLengths.set(start,ordinary);
   return ordinary;
  }
  function* fitsWide(count:number,width:number,firstEnd:number,firstWidth:number):Generator<undefined,boolean>{
   const end=pending[head+count-1]!;
   if(end===firstEnd)return firstWidth<=width;
   let ordinary=0,start=sourceStart;
   for(let i=0;i<count;i++){
    const next=pending[head+i]!;
    ordinary+=yield* ordinaryLength(start,next,i===0?firstEnd:undefined);
    if(ordinary>probeLimit)return false;
    start=next;
    if(expired?.())yield undefined;
   }
   return (yield* measureWide(sourceStart,end))<=width;
  }
  function* splitUnit(end:number,firstEnd:number,firstWidth:number,width:number):Generator<undefined,number>{
   if(firstEnd===end)return firstEnd;
   const points=[firstEnd];
   let at=firstEnd,ordinary=firstEnd-sourceStart<=probeLimit?firstEnd-sourceStart:0;
   // Grow the fallback by graphemes. A failed probe brackets the exact split
   // before scanning the suffix of an overlong word.
   for(let wanted=16;;wanted*=2){
    while(at<end&&points.length<wanted){
     const next=yield* graphemeEnd(source,at,end,expired),length=next-at;
     if(length<=probeLimit&&ordinary+length>probeLimit)break;
     if(length<=probeLimit)ordinary+=length;
     points.push(next);at=next;
     if(expired?.())yield undefined;
    }
    const last=points.length-1;
    const fits=function*(index:number):Generator<undefined,boolean>{
     const stop=points[index]!;
     if(index===0)return firstWidth<=width;
     if(stop-sourceStart>probeLimit)return (yield* measureWide(sourceStart,stop))<=width;
     if(expired?.())yield undefined;
     return measure(source.slice(sourceStart,stop))<=width;
    };
    if(yield* fits(last)){
     if(at===end||points.length<wanted)return at;
     continue;
    }
    let low=wanted===16?0:wanted/2-1,high=last-1;
    while(low<high){
     const middle=Math.floor((low+high+1)/2);
     if(yield* fits(middle))low=middle;else high=middle-1;
    }
    return points[low]!;
   }
  }
  if(page?.lines.length)y+=6;
  for(;;){
   if(head>=pending.length){head=0;pending.length=0;}
   // A consumed newline is no longer a lookahead barrier.
   yield* fill(1);
   const unitEnd=pending[head];
   if(unitEnd===undefined)break;
   const isNewline=newline(unitEnd);
   if(!page||y+lineHeight>height-34){
    if(page){emitted=true;yield page;}
    checkpoint?.({blockIndex,sourceStart,character:character+position,unitEnd,lastCount});
    page={anchor:anchor('body',character+position,blockIndex,sourceStart),lines:[]};y=12;
   }
   const long=unitEnd-sourceStart>probeLimit;
   const text=isNewline?'\n':long?'':source.slice(sourceStart,unitEnd);
   const first=isNewline||text.length===1?text:long?'':graphemes(text)[0]??'';
   const firstEnd=long?yield* graphemeEnd(source,sourceStart,unitEnd,expired):sourceStart+first.length;
   if(expired?.())yield undefined;
   let bounds=circleLineBounds(width,height,y,lineHeight,round);
   let firstWidth:number|undefined;
   if(!isNewline&&!long&&(options.measureWithHint||options.measureBatch)){
    if(available()<lastCount)yield* fill(lastCount);
    const probe=shortCandidate(Math.min(lastCount,available()));
    if(probe&&probe!==first){
     if(expired?.())yield undefined;
     firstWidth=scaled(first,options.measureWithHint?options.measureWithHint(first,probe,font.fontSlot):options.measureBatch!([first,probe],font.fontSlot)[0]!);
    }
   }
   if(firstWidth===undefined){
    if(expired?.())yield undefined;
    firstWidth=firstEnd-sourceStart>probeLimit?yield* measureWide(sourceStart,firstEnd,true):measure(long?source.slice(sourceStart,firstEnd):first);
   }
   while(bounds.width<firstWidth&&y+lineHeight<height/2){
    y+=2;bounds=circleLineBounds(width,height,y,lineHeight,round);
    if(expired?.())yield undefined;
   }
   let line='',consumed=0,raw=0;
   if(isNewline){head++;consumed=1;raw=unitEnd-sourceStart;}
   else {
    if(available()<lastCount)yield* fill(lastCount);
    let high=256,low=0;
    const fits=(n:number)=>{
     const value=shortCandidate(n);
     return value===undefined?undefined:measure(value)<=bounds.width;
    };
    const estimated=Math.min(lastCount,available());
    if(expired?.())yield undefined;
    const initialFit=fits(estimated)??(yield* fitsWide(estimated,bounds.width,firstEnd,firstWidth));
    if(expired?.())yield undefined;
    if(initialFit){
     low=estimated;
     while(low<high){
      const wanted=Math.min(high,Math.max(low+1,low*2));
      if(available()<wanted)yield* fill(wanted);
      const next=Math.min(wanted,available());
      if(next===low){high=low;break;}
      const valid=fits(next)??(yield* fitsWide(next,bounds.width,firstEnd,firstWidth));
      if(expired?.())yield undefined;
      if(valid)low=next;else{high=next-1;break;}
     }
    }else high=estimated-1;
    while(low<high){
     const middle=Math.floor((low+high+1)/2);
     if(fits(middle)??(yield* fitsWide(middle,bounds.width,firstEnd,firstWidth)))low=middle;else high=middle-1;
     if(expired?.())yield undefined;
    }
    if(low){
     line=source.slice(sourceStart,pending[head+low-1]!);head+=low;lastCount=low;
    }else{
     const end=yield* splitUnit(unitEnd,firstEnd,firstWidth,bounds.width);
     line=source.slice(sourceStart,end);
     if(end===unitEnd)head++;
    }
    raw=consumed=line.length;
    if(head===pending.length)yield* fill(1);
    if(newline(pending[head])){const br=pending[head++]!;consumed++;raw=br-sourceStart;}
   }
   const row:ReaderRow={kind:'text',text:line,blockIndex,sourceStart,character:character+position,top:y,height:lineHeight,gap:0,...font,lineHeight};
   page.lines.push({row,left:bounds.left,top:y,width:bounds.width});
   sourceStart+=raw;position+=consumed;y+=lineHeight;
   if(head>=256){
    pending.copyWithin(0,head);pending.length-=head;head=0;
   }
   yield undefined;
  }
  character+=position+1;
 }
 if(page){emitted=true;yield page;}
 for(const control of controlPages(width,height,round,'footer',options.footer??[],expired)){if(control)emitted=true;yield control;}
 if(!emitted)yield {anchor:anchor('body'),lines:[]};
}

/** Synchronous page mode and sliced speculative preparation consume identical steps. */
export function paginateBook(blocks:readonly ContentBlock[],options:PaginationOptions):BookPage[]{
 const steps=paginateBookSteps(blocks,options);for(;;){const next=steps.next();if(next.done)return next.value;}
}
export function bookPageForAnchor(pages:readonly BookPage[],target:PageAnchor):number{
 const rank=(section:PageAnchor['section'])=>section==='header'?0:section==='body'?1:2;
 const before=(start:PageAnchor)=>rank(start.section)!==rank(target.section)?rank(start.section)<rank(target.section):target.section==='body'?(start.blockIndex<target.blockIndex||start.blockIndex===target.blockIndex&&start.sourceStart<=target.sourceStart):start.sectionOffset<=target.sectionOffset;
 let low=0,high=pages.length;
 while(low<high){const middle=(low+high)>>>1;if(before(pages[middle]!.anchor))low=middle+1;else high=middle;}
 return Math.max(0,low-1);
}

/** Cache body geometry across mode switches and header/action updates. Native measurement is expensive. */
export function createBookPaginator(measure:PaginationOptions['measure'],measureBreaks?:MeasureAtlasBreaks){
 let resized=new WeakMap<BookPage[],{ratios:PaginationOptions["ratios"];pages:BookPage[]}>();
 let bodies=new WeakMap<readonly ContentBlock[],Map<string,BookPage[]>>(),compositions=new WeakMap<BookPage[],Map<string,BookPage[]>>();const widths=new Map<string,number>();
 const measured=(text:string,slot:number)=>{
  const key=slot+':'+text,cached=widths.get(key);if(cached!==undefined)return cached;
  const value=measure(text,slot);if(widths.size>=4096)widths.delete(widths.keys().next().value!);widths.set(key,value);return value;
 };
 const configurationKey=(options:Omit<PaginationOptions,'measure'>)=>JSON.stringify([options.width,options.height,options.round,options.fontSize,options.preset,!!options.unloaded]);
 const paginate=(blocks:readonly ContentBlock[],options:Omit<PaginationOptions,'measure'>)=>{
  const key=configurationKey(options);
  let configurations=bodies.get(blocks);if(!configurations){configurations=new Map();bodies.set(blocks,configurations);}
  let body=configurations.get(key);
  if(!body){body=paginateBook(blocks,{...options,ratios:undefined,measure:measured,measureBreaks,header:undefined,footer:undefined});if(configurations.size>=2)configurations.delete(configurations.keys().next().value!);configurations.set(key,body);}
  // Media occupy separate pages. Updating decoded ratios must not measure or
  // paginate the article text again, or change any source page anchor.
  const cached=resized.get(body);
  if(cached&&cached.ratios===options.ratios)body=cached.pages;
  else {
   const original=body;
   body=original.map(page=>{
    const line=page.lines[0];if(!line||line.row.kind==='text')return page;
    const side=options.round?Math.floor((Math.min(options.width,options.height)-16)/Math.SQRT2):options.width-28;
    const ratio=readerMediaRatio(line.row.block,options.ratios?.[line.row.blockIndex]);
    const height=Math.min(side,side/ratio,options.height-28),width=Math.min(side,height*ratio);
    return {...page,lines:[{...line,row:{...line.row,height},left:(options.width-width)/2,top:(options.height-height)/2,width}]};
   });resized.set(original,{ratios:options.ratios,pages:body});
  }
  const chromeKey=JSON.stringify([options.header??[],options.footer??[]]);
  let combined=compositions.get(body);if(!combined){combined=new Map();compositions.set(body,combined);}
  const existing=combined.get(chromeKey);if(existing)return existing;
  const chrome=paginateBook([],{...options,measure:measured,unloaded:undefined}).filter(page=>page.controls);
  const result=[...chrome.filter(page=>page.anchor.section==='header'),...body,...chrome.filter(page=>page.anchor.section==='footer')];
  if(combined.size>=2)combined.delete(combined.keys().next().value!);combined.set(chromeKey,result);return result;
 };
 /** Keep speculative pagination out of one indivisible service callback. */
 paginate.prepare=(blocks:readonly ContentBlock[],options:Omit<PaginationOptions,'measure'>,slices:TextLayoutSliceOptions={})=>{
  const key=configurationKey(options);let configurations=bodies.get(blocks);
  if(!configurations){configurations=new Map();bodies.set(blocks,configurations);}
  if(configurations.has(key))return {done:Promise.resolve(),cancel(){}};
  // Publish the complete page array only. Building a second index of void
  // step results and scheduling one timer per line both compete with input.
  const steps=paginateBookSteps(blocks,{...options,ratios:undefined,measure:measured,measureBreaks,header:undefined,footer:undefined});
  return preparePageWindow(steps,pages=>{
   if(configurations!.size>=2)configurations!.delete(configurations!.keys().next().value!);
   configurations!.set(key,pages);
  },{rowLimit:16,...slices});
 };
 paginate.trimMemory=()=>{resized=new WeakMap();bodies=new WeakMap();compositions=new WeakMap();widths.clear();};
 return paginate;
}
