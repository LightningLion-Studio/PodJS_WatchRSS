import {PageWindowCache,preparePageWindow,type PageWorkBudget,type PageWorkSlices} from '@podjs/framework/progressive-pages';
import type {ContentBlock} from './content';
import {streamBookPages,type BookPage,type PageAnchor,type PaginationOptions} from './pagination';
import {bookPageKey,maxIndexedPages,type IndexedPageResume,type PageIndexPort,type SavedPageIndex} from './book-page-index';
import type {ReadingProgress} from './types';

export type BookPosition=PageAnchor|{progress:ReadingProgress};
export type PageWorkPhase='hash'|'layout'|'measure'|'index-read'|'index-install'|'index-write'|'publish';
export type PageWorkProfiler=<T>(phase:PageWorkPhase,work:()=>T)=>T;
type BookWindowOptions=PaginationOptions&{slices?:PageWorkSlices;pageIndex?:PageIndexPort;profile?:PageWorkProfiler};
const rank=(section:PageAnchor['section'])=>section==='header'?0:section==='body'?1:2;
const sameAnchor=(a:PageAnchor,b:PageAnchor)=>a.section===b.section&&a.sectionOffset===b.sectionOffset&&
 a.blockIndex===b.blockIndex&&a.sourceStart===b.sourceStart&&a.character===b.character;

function startsBefore(page:PageAnchor,target:BookPosition,length:number){
 if(!('progress' in target)){
  return page.section!==target.section?rank(page.section)<rank(target.section):
   page.section!=='body'?page.sectionOffset<=target.sectionOffset:
   page.blockIndex<target.blockIndex||page.blockIndex===target.blockIndex&&page.sourceStart<=target.sourceStart;
 }
 const {progress}=target,saved=progress.importedAnchor,text=progress.textAnchor;
 const section=saved?.section??text?.section??(!saved&&!text&&!progress.progress?'header':'body');
 if(page.section!==section)return rank(page.section)<rank(section);
 if(section!=='body')return page.sectionOffset<=(saved?.sectionOffset??text?.sectionOffset??0);
 const block=saved?.chunkIndex??text?.mediaIndex;
 if(block!==undefined)return page.blockIndex<block||page.blockIndex===block&&page.sourceStart<=(saved?.charOffset??0);
 return page.character<=(text?.character??Math.round(progress.progress*length));
}

export interface BookViewport {pages:readonly BookPage[];index:number;atEnd:boolean}
interface Cursor {index:number;steps:Generator<BookPage|undefined>}
export class ProgressiveBook {
 private readonly anchors:PageAnchor[]=[];
 private readonly cache=new PageWindowCache<BookPage>();
 private readonly widths=new Map<string,number>();
 private readonly wideWidths=new Map<string,number>();
 private readonly options:BookWindowOptions;
 private forward:Cursor;
 private readonly checkpoints:IndexedPageResume[]=[];
 private hashTask?:ReturnType<typeof preparePageWindow<string>>;
 private key?:string;
 private awaitingIndex=false;
 private savedLength=0;
 private savedFinished=false;
 private error?:unknown;
 private replay?:Cursor;
 private task?:ReturnType<typeof preparePageWindow<void>>;
 private target?:BookPosition;
 private length=0;
 private direction:1|-1=1;
 private demand?:1|-1;
 private warm=false;
 private far=false;
 private finished=false;
 private closed=false;
 private planRevision=0;
 private publishPending=false;
 private readonly budget:PageWorkBudget={deadline:Infinity,clock:Date.now};
 private readonly expired=()=>this.budget.clock()>=this.budget.deadline;

 constructor(private readonly blocks:readonly ContentBlock[],options:BookWindowOptions,
  private readonly changed:()=>void,private readonly failed:(error:unknown)=>void){
  const scalar=options.profile?(text:string,slot:number)=>options.profile!('measure',()=>options.measure(text,slot)):options.measure;
  const batch=options.measureBatch
   ?options.profile?(texts:readonly string[],slot:number)=>options.profile!('measure',()=>options.measureBatch!(texts,slot)):options.measureBatch
   :(texts:readonly string[],slot:number)=>texts.map(text=>scalar(text,slot));
  const remember=(key:string,width:number)=>{
   if(this.widths.size>=2048)this.widths.delete(this.widths.keys().next().value!);
   this.widths.set(key,width);
  };
  // Large exact probes must not occupy the ordinary width cache. One
  // oversized run still fits as the sole entry and can be reused on replay.
  const wideWidths=this.wideWidths;
  let wideUnits=0;
  const measure=(text:string,slot:number)=>{
   const key=slot+':'+text;
   if(text.length>512){
    const known=wideWidths.get(key);
    if(known!==undefined)return known;
    const value=scalar(text,slot);
    while(wideWidths.size&&wideUnits+key.length>16384){
     const oldest=wideWidths.keys().next().value!;
     wideWidths.delete(oldest);wideUnits-=oldest.length;
    }
    wideWidths.set(key,value);wideUnits+=key.length;
    return value;
   }
   const known=this.widths.get(key);
   if(known!==undefined)return known;
   const value=scalar(text,slot);
   remember(key,value);return value;
  };
  const hints=['',''];
  const measureWithHint=(first:string,hint:string,slot:number)=>{
   const firstKey=slot+':'+first,hintKey=slot+':'+hint;
   const firstWidth=this.widths.get(firstKey),hintWidth=this.widths.get(hintKey);
   if(firstWidth!==undefined){if(hintWidth===undefined)remember(hintKey,scalar(hint,slot));return firstWidth;}
   if(hintWidth!==undefined)return measure(first,slot);
   hints[0]=first;hints[1]=hint;
   const widths=batch(hints,slot);
   remember(firstKey,widths[0]!);remember(hintKey,widths[1]!);
   return widths[0]!;
  };
  this.options={...options,measure,measureWithHint};
  this.forward=this.cursor(undefined,true);
  const port=options.pageIndex;
  // Imported placeholders do not describe the immutable chapter. Keep their
  // checkpoints in the live reader only, until every source block is known.
  if(port&&!options.unloaded){
   let saved:SavedPageIndex|undefined;
   try{saved=this.runPhase('index-read',()=>port.read());}catch{/* A failed cache read must not block reading. */}
   this.awaitingIndex=!!saved;
   const layout=[options.width,options.height,options.round,options.fontSize,options.preset,
    options.ratios,options.header,options.footer,port.fontVersion];
   this.hashTask=preparePageWindow(this.profileSteps(this.verifyIndexKey(layout,saved),'hash'),({key,first})=>{
    if(this.closed)return;
    this.key=key;this.awaitingIndex=false;
    if(saved&&first&&this.runPhase('index-install',()=>this.useIndex(saved!,first))){
     this.forward.steps.return?.(undefined);
     this.forward=this.cursor(this.checkpointFor(this.checkpoints.at(-1)!.index-1),true);
    }
    this.pump();
   },{...options.slices,rowLimit:16,budget:this.budget});
   void this.hashTask.done.catch(()=>{
    this.awaitingIndex=false;if(!this.closed)this.pump();
   });
  }
 }
 private *verifyIndexKey(layout:unknown,saved?:SavedPageIndex):Generator<void,{key:string;first?:PageAnchor}>{
  const key=yield* bookPageKey(this.blocks,layout);
  if(saved?.key!==key||!saved.anchors?.length)return {key};
  const pages=streamBookPages(this.blocks,this.options,undefined,undefined,this.expired);
  try{
   for(const page of pages){
    if(page)return {key,first:page.anchor};
    yield;
   }
  }finally{pages.return(undefined);}
  return {key};
 }
 private runPhase<T>(phase:PageWorkPhase,work:()=>T){
  return this.options.profile?this.options.profile(phase,work):work();
 }
 private profileSteps<T>(steps:Generator<void,T>,phase:PageWorkPhase):Iterator<void,T>{
  if(!this.options.profile)return steps;
  const next=()=>steps.next();
  return {next:()=>this.options.profile!(phase,next),return:()=>steps.return(undefined as T)};
 }
 private validAnchors(anchors:readonly PageAnchor[]){
  const header=this.options.header?.reduce((total,height)=>total+height,0)??0;
  const footer=this.options.footer?.reduce((total,height)=>total+height,0)??0;
  let previous:PageAnchor|undefined,blockIndex=-1,raw=0,character=0,nextCR=-1;
  const advance=(text:string,end:number)=>{
   character+=end-raw;raw=end;
   while(nextCR>=0&&nextCR<end){
    // No persisted page may start between the two code units of CRLF.
    if(nextCR+1===end)return false;
    character--;nextCR=text.indexOf('\r\n',nextCR+2);
   }
   return true;
  };
  for(const anchor of anchors){
   if(!anchor||!(anchor.section==='header'||anchor.section==='body'||anchor.section==='footer')||
    !Number.isSafeInteger(anchor.blockIndex)||anchor.blockIndex<0||
    !Number.isSafeInteger(anchor.sourceStart)||anchor.sourceStart<0||
    !Number.isSafeInteger(anchor.character)||anchor.character<0||
    !Number.isFinite(anchor.sectionOffset)||anchor.sectionOffset<0)return false;
   if(previous&&startsBefore(anchor,previous,0))return false;
   if(anchor.section!=='body'){
    if(anchor.blockIndex||anchor.sourceStart||anchor.character||anchor.sectionOffset>=(anchor.section==='header'?header:footer))return false;
   }else{
    if(anchor.sectionOffset||anchor.blockIndex>=this.blocks.length)return false;
    while(blockIndex<anchor.blockIndex){
     const old=this.blocks[blockIndex];
     if(old?.type==='text'){advance(old.text,old.text.length);character++;}
     const block=this.blocks[++blockIndex]!;
     raw=0;nextCR=block.type==='text'?block.text.indexOf('\r\n'):-1;
    }
    const block=this.blocks[blockIndex]!;
    if(block.type==='text'){
     const at=anchor.sourceStart;
     if(at>=block.text.length||at>0&&/[\uD800-\uDBFF]/.test(block.text[at-1]!)&&/[\uDC00-\uDFFF]/.test(block.text[at]!)||
       !advance(block.text,at))return false;
    }else if(anchor.sourceStart)return false;
    if(anchor.character!==character)return false;
   }
   previous=anchor;
  }
  return anchors.length>0;
 }
 private useIndex(saved:SavedPageIndex,first:PageAnchor){
  if(!Array.isArray(saved.anchors)||!Array.isArray(saved.checkpoints)||saved.anchors.length>maxIndexedPages||
   saved.checkpoints.length>maxIndexedPages/4||!saved.checkpoints.length||this.anchors.length||
   typeof saved.finished!=='boolean'||!this.validAnchors(saved.anchors)||!sameAnchor(first,saved.anchors[0]!))return false;
  let last=-1;
  for(const state of saved.checkpoints){
   const block=this.blocks[state?.blockIndex];
   if(!state||!block||block.type!=='text'||!Number.isInteger(state.index)||state.index<=last||
    state.index>=saved.anchors.length||!Number.isInteger(state.sourceStart)||state.sourceStart<0||
    !Number.isInteger(state.unitEnd)||state.unitEnd<=state.sourceStart||state.unitEnd>block.text.length||
    !Number.isInteger(state.lastCount)||state.lastCount<1||state.lastCount>256||
    !Number.isSafeInteger(state.character)||state.character<0)return false;
   const anchor=saved.anchors[state.index]!;
   if(anchor.section!=='body'||anchor.blockIndex!==state.blockIndex||
    anchor.sourceStart!==state.sourceStart||anchor.character!==state.character)return false;
   last=state.index;
  }
  this.anchors.push(...saved.anchors);this.checkpoints.push(...saved.checkpoints);
  // Page anchors mark starts. A cached last start does not prove that the
  // remaining source and footer fit on that page. Only the resumed cursor
  // reaching the end at the advertised index can confirm completion.
  this.savedLength=this.anchors.length;this.savedFinished=saved.finished;
  return true;
 }
 private saveIndex(){
  const port=this.options.pageIndex,key=this.key;
  if(!port||!key||!this.checkpoints.length||this.anchors.length>maxIndexedPages||
    this.savedLength===this.anchors.length&&(this.savedFinished||!this.finished))return;
  try{
   this.runPhase('index-write',()=>port.write({key,anchors:this.anchors,checkpoints:this.checkpoints.filter(state=>state.index<this.anchors.length),finished:this.finished}));
   this.savedLength=this.anchors.length;this.savedFinished=this.finished;
  }
  catch{/* Cache quota and storage failures must not interrupt reading. */}
 }
 private cursor(resume?:IndexedPageResume,record=false):Cursor{
  const cursor:Cursor={index:resume?.index??0,steps:streamBookPages(this.blocks,this.options,resume,value=>{
   if(!record||cursor.index%4||cursor.index>=maxIndexedPages||cursor.index<=(this.checkpoints.at(-1)?.index??-1))return;
   this.checkpoints.push({...value,index:cursor.index});
  },this.expired)};
  return cursor;
 }
 private checkpointFor(index:number){
  let lo=0,hi=this.checkpoints.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(this.checkpoints[mid]!.index<=index)lo=mid+1;else hi=mid;}
  return this.checkpoints[lo-1];
 }
 private indexFor(target:BookPosition,length:number){
  let lo=0,hi=this.anchors.length;
  while(lo<hi){
   const mid=(lo+hi)>>>1;
   if(startsBefore(this.anchors[mid]!,target,length))lo=mid+1;else hi=mid;
  }
  return Math.max(0,lo-1);
 }
 private known(target:BookPosition,length:number,center:number){
  const anchor=this.anchors[center];
  // Exact page anchors can publish immediately, including the first page.
  return !!anchor&&(this.finished||center+1<this.anchors.length||target===anchor||
   !('progress' in target)&&startsBefore(target,anchor,length)||
   'progress' in target&&!target.progress.textAnchor&&!target.progress.importedAnchor&&target.progress.progress===0);
 }
 viewport(target:BookPosition,length:number,neighbors=true):BookViewport|undefined{
  const center=this.indexFor(target,length),current=this.cache.get(center);
  if(!current||!this.known(target,length,center))return;
  // A demanded result must be visible even if speculative work is paused.
  const previous=neighbors||this.demand===-1?this.cache.get(center-1)??[]:[];
  const next=neighbors||this.demand===1?this.cache.get(center+1)??[]:[];
  return {pages:[...previous,...current,...next],index:previous.length,
   atEnd:this.finished&&center===this.anchors.length-1};
 }
 /** A source excerpt has no page anchor and cannot be turned or saved. */
 preview(target:BookPosition,length:number){
  let blockIndex=0,offset:number,raw=false;
  if('progress' in target){
   const {progress}=target,saved=progress.importedAnchor,text=progress.textAnchor;
   if(saved?.section||text?.section||text?.mediaIndex!==undefined)return;
   if(saved){blockIndex=saved.chunkIndex;offset=saved.charOffset;raw=true;}
   else offset=text?.character??Math.round(progress.progress*length);
  }else{
   if(target.section!=='body')return;
   blockIndex=target.blockIndex;offset=target.sourceStart;raw=true;
  }
  if(!offset&&!blockIndex)return;
  let pairs=0;
  for(let index=blockIndex;index<Math.min(blockIndex+64,this.blocks.length);index++){
   if(this.options.unloaded?.(index))return;
   const block=this.blocks[index]!;
   if(block.type!=='text')continue;
   const value=block.text;
   let start=offset;
   if(!raw){
    for(let pair=value.indexOf('\r\n');pair>=0&&pair<start;pair=value.indexOf('\r\n',pair+2)){
     if(++pairs>64)return;
     start++;
    }
   }
   if(start<=value.length){if(start>0&&/[\udc00-\udfff]/.test(value[start]??''))start--;return value.slice(start,start+160);}
   offset=start-value.length-1;
  }
 }
 get totalPages(){return !this.options.unloaded&&this.finished?this.anchors.length:undefined;}
 get hasPreviousWindow(){return !!this.target&&this.indexFor(this.target,this.length)>0;}
 setFarPreparation(enabled:boolean){if(this.far!==enabled){this.far=enabled;this.planRevision++;}this.pump();}
 requestAdjacent(direction:1|-1){if(this.demand!==direction){this.demand=direction;this.planRevision++;}this.pump();}
 cancelAdjacent(){if(this.demand!==undefined){this.demand=undefined;this.planRevision++;}}
 focus(target:BookPosition,length:number,direction:1|-1,warm:boolean){
  if(this.target!==target||this.length!==length||this.direction!==direction||this.warm!==warm)this.planRevision++;
  this.target=target;this.length=length;this.direction=direction;this.warm=warm;
  const center=this.indexFor(target,length);
  if(!warm&&!this.demand&&this.cache.get(center))this.cache.trim(center);
  this.pump();
 }
 private needed(){
  if(this.closed||this.awaitingIndex||this.error!==undefined||!this.target)return;
  const center=this.indexFor(this.target,this.length);
  if(!this.known(this.target,this.length,center))return Math.max(this.forward.index,this.anchors.length);
  const candidates=[center];
  if(this.demand)candidates.push(center+this.demand);
  if(this.warm)candidates.push(center+this.direction,center-this.direction);
  for(const index of candidates){
   if(index<0||this.finished&&index>=this.anchors.length||this.cache.get(index))continue;
   return index;
  }
  if(this.far&&this.warm&&!this.options.unloaded&&!this.finished)return this.forward.index;
 }
 private rebuildIndex(){
  this.forward.steps.return?.(undefined);this.replay?.steps.return?.(undefined);
  this.anchors.length=0;this.checkpoints.length=0;this.cache.trim(-1);this.replay=undefined;
  this.savedLength=0;this.savedFinished=false;this.finished=false;
  this.forward=this.cursor(undefined,true);this.publishPending=true;
 }
 private *work():Generator<void>{
  for(;;){
   const needed=this.needed();
   if(needed===undefined)return;
   const forward=needed>=this.forward.index;
   const checkpoint=forward?undefined:this.checkpointFor(needed-1);
   if(!forward&&(!this.replay||needed<this.replay.index||(checkpoint?.index??0)>this.replay.index)){
    this.replay?.steps.return?.(undefined);
    this.replay=this.cursor(checkpoint);
   }
   const cursor=forward?this.forward:this.replay!;
   const plan=this.planRevision;
   // Re-plan at the next page or when focus changes. Tokenizer and width
   // checkpoints need only test the integer revision before yielding again.
   while(plan===this.planRevision){
    const step=cursor.steps.next();
    if(step.done){
     if(!forward||cursor.index!==this.anchors.length)this.rebuildIndex();
     else{this.finished=true;this.publishPending=true;}
     yield;break;
    }
    if(step.value){
     const index=cursor.index++;
     const saved=this.anchors[index];
     if(saved?!sameAnchor(saved,step.value.anchor):this.savedFinished&&index>=this.savedLength){
      this.rebuildIndex();yield;break;
     }
     if(forward&&!saved)this.anchors.push(step.value.anchor);
     const center=this.indexFor(this.target!,this.length);
     if(index===center||
       Math.abs(index-center)<=1&&(this.warm||this.demand))this.cache.set(index,[step.value],center);
     if(this.known(this.target!,this.length,center)&&Math.abs(index-center)<=1)this.publishPending=true;
     yield;break;
    }
    yield;
   }
  }
 }
 private pump(){
  if(this.task||this.needed()===undefined)return;
  const task=preparePageWindow(this.profileSteps(this.work(),'layout'),()=>{},{
   ...this.options.slices,budget:this.budget,
   onSlice:(ms,rows)=>{
    this.options.slices?.onSlice?.(ms,rows);
    if(!this.closed&&this.publishPending){
     this.publishPending=false;this.runPhase('publish',this.changed);
    }
   },
  });
  this.task=task;
  void task.done.then(()=>{
   if(this.task!==task)return;
   this.task=undefined;if(this.finished)this.saveIndex();this.pump();
  },error=>{
   if(this.task!==task)return;
   this.task=undefined;this.error=error??new Error('page layout failed');this.demand=undefined;this.failed(error);this.changed();
  });
 }
 get layoutFailed(){return this.error!==undefined;}
 retry(){
  if(!this.layoutFailed||this.closed)return;
  this.error=undefined;this.replay=undefined;
  this.forward=this.cursor(this.checkpoints.at(-1),true);
  this.changed();this.pump();
 }
 close(){
  this.saveIndex();this.hashTask?.cancel();
  this.closed=true;this.task?.cancel();this.forward.steps.return?.(undefined);this.replay?.steps.return?.(undefined);
  this.cache.trim(-1);this.widths.clear();this.wideWidths.clear();this.anchors.length=0;
 }
}
