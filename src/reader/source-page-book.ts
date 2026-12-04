import {cachedPageWidths,preparePageWindow,type PageWorkBudget,type PageWorkSlices} from '@podjs/framework/progressive-pages';
import {textSourceWindows,type TextSourceWindow} from '@podjs/framework/text-lines';
import {importedBytesBefore} from './imported-document';
import type {ContentBlock} from './content';
import {streamBookPages,type BookPage,type PaginationOptions} from './pagination';
import {type BookPosition,type BookViewport} from './progressive-book';

type TextBlock=Extract<ContentBlock,{type:'text'}>;
type Window={pages:BookPage[];complete:boolean};
const reservedPages=2;
const windowUnits=512;

/** Standalone chapter text can be paginated in independent source windows.
 * A window boundary also starts a page, so revisiting a source anchor gives
 * identical lines without laying out any of the chapter's preceding windows. */
export class SourcePageBook {
 private readonly ranges:(TextSourceWindow&{bytes:number})[]=[];
 private scannedBytes=0;
 private readonly measurement:ReturnType<typeof cachedPageWidths>;
 private readonly scan:ReturnType<typeof textSourceWindows>;
 private readonly windows=new Map<number,Window>();
 private readonly budget:PageWorkBudget={clock:Date.now,deadline:Infinity};
 private readonly expired=()=>this.budget.clock()>=this.budget.deadline;
 private task?:ReturnType<typeof preparePageWindow<void>>;
 private target?:BookPosition;
 private offset=0;
 private percentage?:number;
 private raw=false;
 private center=0;
 private direction:1|-1=1;
 private demand?:1|-1;
 private warm=false;
 private ended=false;
 private failed=false;
 private closed=false;
 private revision=0;
 private dirty=false;

 constructor(private readonly block:TextBlock,private readonly options:PaginationOptions&{slices?:PageWorkSlices;lookahead?:number},
   private readonly changed:()=>void,private readonly onError:(error:unknown)=>void,private readonly blockIndex?:number){
  this.measurement=cachedPageWidths(options);
  this.scan=textSourceWindows(block.text,windowUnits);
 }

 focus(target:BookPosition,_length:number,direction:1|-1,warm:boolean){
  const changed=this.target!==target||this.direction!==direction||this.warm!==warm;
  if(this.target!==target){
   this.target=target;
   const progress='progress' in target?target.progress:undefined;
   const section=progress?.textAnchor?.section??('section' in target?target.section:undefined);
   this.raw='section' in target;
   this.percentage=progress&&!section&&!progress.textAnchor&&progress.progress>0?progress.progress:undefined;
   this.offset=section==='footer'?Infinity:section==='header'?0:'section' in target?target.sourceStart:
     progress?.textAnchor?.character??0;
   this.revision++;
  }
  if(this.direction!==direction||this.warm!==warm)this.revision++;
  this.direction=direction;this.warm=warm;
  if(!changed)return;
  // A page move inside a fully prepared source window changes only its
  // display index. Avoid a host timer, a scan and a second publication.
  if(warm&&!this.demand&&this.percentage===undefined&&this.ended&&this.center===this.position()){
   const current=this.windows.get(this.center);
   if(current?.complete){
    const index=this.pageIndex(current);
    const ready=(step:number)=>this.center+step<0||this.center+step>=this.ranges.length||this.windows.get(this.center+step)?.complete;
    const reverseRemaining=direction===1?index:current.pages.length-index-1;
    if(ready(direction)&&(reverseRemaining>=reservedPages||ready(-direction)))return;
   }
  }
  this.pump();
 }
 private position(offset=this.offset,raw=this.raw){
  let low=0,high=this.ranges.length;
  while(low<high){
   const mid=(low+high)>>>1,range=this.ranges[mid]!;
   if((raw?range.start:range.character)<=offset)low=mid+1;
   else high=mid;
  }
  return Math.max(0,low-1);
 }
 private pageIndex(window:Window,target=this.target!,offset=this.offset,raw=this.raw){
  const saved='progress' in target?target.progress.textAnchor:target;
  const section=saved?.section??(saved||offset?'body':'header');
  let index=0;
  for(const page of window.pages){
   const anchor=page.anchor;
   if(anchor.section==='footer'){
    if(section!=='footer'||anchor.sectionOffset>(saved?.sectionOffset??0))break;
   }else if(anchor.section==='body'){
    if(section==='header'&&this.options.header?.some(height=>height>0)||
      (raw?anchor.sourceStart:anchor.character)>offset)break;
   }else if(section==='header'&&anchor.sectionOffset>(saved?.sectionOffset??0))break;
   index++;
  }
  return Math.max(0,index-1);
 }
 viewport(target:BookPosition,_length:number,neighbors=true):BookViewport|undefined {
  const raw='section' in target;
  if(!raw&&target!==this.target)return;
  const offset=raw?(target.section==='footer'?Infinity:target.sourceStart):this.offset;
  const center=this.position(offset,raw);
  const window=this.windows.get(center);
  if(!window?.pages.length)return;
  const index=this.pageIndex(window,target,offset,raw);
  const anchor=window.pages[index]!.anchor;
  if(!window.complete&&index===window.pages.length-1&&anchor!==target&&offset>0&&
    (raw?anchor.sourceStart:anchor.character)!==offset)return;
  const ahead=this.options.lookahead??reservedPages;
  const left=neighbors||this.demand===-1?(this.direction<0?ahead:reservedPages):0;
  const right=neighbors||this.demand===1?(this.direction>0?ahead:reservedPages):0;
  const previous=this.windows.get(center-1),next=this.windows.get(center+1);
  const before=left?(previous?.complete?previous.pages:[]).concat(window.pages.slice(0,index)).slice(-left):[];
  const after=right?(window.complete?window.pages.slice(index+1).concat(next?.pages??[]):window.pages.slice(index+1)).slice(0,right):[];
  return {pages:[...before,window.pages[index]!,...after],index:before.length,
   atEnd:this.ended&&center===Math.max(0,this.ranges.length-1)&&window.complete&&index===window.pages.length-1};
 }
 get totalPages(){return undefined;}
 get atFinalSourceWindow(){return this.ended&&this.center>=this.ranges.length-1;}
 get normalizedLength(){return this.ended?this.ranges.at(-1)?.characterEnd:undefined;}
 get layoutFailed(){return this.failed;}
 get hasPreviousWindow(){
  const window=this.windows.get(this.center);
  return this.center>0||!!window&&this.pageIndex(window)>0;
 }
 requestAdjacent(direction:1|-1){if(this.demand!==direction){this.demand=direction;this.revision++;}this.pump();}
 cancelAdjacent(){if(this.demand!==undefined){this.demand=undefined;this.revision++;}}
 retry(){if(this.failed){this.failed=false;this.changed();this.pump();}}
 close(){this.closed=true;this.task?.cancel();this.scan.return(undefined);this.windows.clear();}

 private scanNext(){
  const step=this.scan.next();
  if(step.done)this.ended=true;
  else if(step.value){
   const range=step.value;
   this.ranges.push({...range,bytes:this.scannedBytes});
   if(this.blockIndex!==undefined)this.scannedBytes+=importedBytesBefore(this.block.text.slice(range.start,range.end),range.end-range.start);
   if(range.end===this.block.text.length)this.ended=true;
  }
 }
 private *work():Generator<void>{
  const revision=this.revision;
  while(!this.ended){
   const last=this.ranges.at(-1);
   if(this.percentage===undefined&&last&&this.offset<(this.raw?last.end:last.characterEnd))break;
   this.scanNext();
   yield;
   if(revision!==this.revision)return;
  }
  if(this.percentage!==undefined)this.offset=Math.round(this.percentage*(this.normalizedLength??0));
  this.center=this.position();
  this.dirty=true;
  for(const key of this.windows.keys())if(Math.abs(key-this.center)>1||!this.warm&&key!==this.center&&key!==this.center+(this.demand??0))this.windows.delete(key);
  yield* this.prepare(this.center);
  if(revision!==this.revision)return;
  const window=this.windows.get(this.center);
  if(!window)return;
  const index=this.pageIndex(window);
  const directions=[this.direction,-this.direction] as const;
  for(const direction of directions){
   const remaining=direction<0?index:window.pages.length-index-1;
   if((direction!==this.direction||!this.warm)&&remaining>=reservedPages||!this.warm&&this.demand!==direction)continue;
   const adjacent=this.center+direction;
   if(adjacent<0)continue;
   while(adjacent>=this.ranges.length&&!this.ended){
    this.scanNext();yield;
    if(revision!==this.revision)return;
   }
   if(adjacent>=this.ranges.length)continue;
   yield* this.prepare(adjacent);
   if(revision!==this.revision)return;
  }
  while(!this.ended&&this.warm&&revision===this.revision){
   this.scanNext();yield;
  }
  if(this.ended)this.dirty=true;
 }
 private *prepare(index:number):Generator<void>{
  if(this.windows.get(index)?.complete)return;
  const range=this.ranges[index]??{start:0,end:0,character:0,characterEnd:0,bytes:0};
  const window:Window={pages:[],complete:false};
  this.windows.set(index,window);
  const block={...this.block,text:this.block.text.slice(range.start,range.end)};
  const first=index===0,last=range.end===this.block.text.length;
  const steps=streamBookPages([block],{...this.options,...this.measurement,header:first?this.options.header:undefined,
   footer:last?this.options.footer:undefined},undefined,undefined,this.expired);
  try{
   for(const page of steps){
    if(page){
     if(this.blockIndex!==undefined){
      page.anchor.blockIndex=this.blockIndex;
      page.sourceByteStart=range.bytes+importedBytesBefore(block.text,page.anchor.sourceStart);
     }
     if(page.anchor.section==='body'){
      page.anchor.sourceStart+=range.start;page.anchor.character+=range.character;
      for(const line of page.lines){
       line.row.sourceStart=(line.row.sourceStart??0)+range.start;line.row.character+=range.character;
       if(this.blockIndex!==undefined)line.row.blockIndex=this.blockIndex;
      }
     }
     window.pages.push(page);this.dirty=true;
    }
    yield;
   }
   window.complete=true;this.dirty=true;
  }finally{
   if(!window.complete)this.windows.delete(index);
  }
 }
 private pump(){
  if(this.closed||this.failed||this.task||!this.target)return;
  const revision=this.revision;
  const task=preparePageWindow(this.work(),()=>{},{
   budgetMs:2,...this.options.slices,budget:this.budget,
   onSlice:(ms,rows)=>{
    this.options.slices?.onSlice?.(ms,rows);
    if(this.dirty&&!this.closed){this.dirty=false;this.changed();}
   },
  });
  this.task=task;
  void task.done.then(()=>{
   if(this.task!==task)return;
   this.task=undefined;
   if(revision!==this.revision)this.pump();
  },error=>{
   if(this.task!==task||this.closed)return;
   this.task=undefined;this.failed=true;this.onError(error);this.changed();
  });
 }
}
