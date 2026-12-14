import type {ContentBlock} from './content';
import {indexedReaderLayout} from "./indexed-layout.ts";
import {contentRows,rowAtOffset,type ContentLayout,type ContentAnchor,type ReaderRow} from './content-layout';
import {readerTextChunks} from './platform-layout';
export interface ReaderWindowPart {block:ContentBlock;blockIndex:number;sourceStart:number;character:number;continues:boolean}
interface Part {blockIndex:number;start:number;end:number;character:number}
interface Group {parts:Part[];character:number}
export function needsReaderWindows(blocks:readonly ContentBlock[]):boolean {
 return blocks.length>256||blocks.reduce((n,b)=>n+(b.type==='text'?b.text.length:0),0)>32768;
}
/** Only three measured windows retain rows, raster descriptions and native layouts.
 * Other windows retain source ranges and previously measured heights, not lines. */
export class WindowedReaderDocument {
 private groups:Group[]=[];
 private windows=new Map<number,ContentLayout>();
 private heights=new Map<number,number>();
 private cached:ContentLayout|undefined;
 private epoch=0;private closed=false;private busy=false;
 private length=0;private maximum=3;
 // Most blocks fit in one group. Only split blocks need a source-offset index.
 private ranges:(number|{start:number;group:number}[])[]=[];
 constructor(private source:readonly ContentBlock[],private readonly measure:(parts:readonly ReaderWindowPart[])=>Promise<readonly ContentLayout[]>,private readonly changed:()=>void){
  let parts:Part[]=[],units=0;
  const flush=()=>{
   if(parts.length)this.groups.push({parts,character:parts[0]!.character});
   parts=[];units=0;
  };
  const append=(blockIndex:number,start:number,text:string)=>{
   if(parts.length&&(parts.length>=16||units+text.length>2048))flush();
   const group=this.groups.length;
   if(!start)this.ranges[blockIndex]=group;
   else{
    const previous=this.ranges[blockIndex]!;
    const ranges=typeof previous==='number'?[{start:0,group:previous}]:previous;
    ranges.push({start,group});
    this.ranges[blockIndex]=ranges;
   }
   parts.push({blockIndex,start,end:start+text.length,character:this.length});
   units+=text.length;
   // Only CRLF changes the UTF-16 length when line endings are normalized.
   this.length+=text.length;
   for(let cr=text.indexOf('\r\n');cr>=0;cr=text.indexOf('\r\n',cr+2))this.length--;
  };
  source.forEach((block,blockIndex)=>{
   if(block.type!=='text'){append(blockIndex,0,'');return;}
   if(block.text.length<=2048)append(blockIndex,0,block.text);
   else for(const chunk of readerTextChunks(block.text,2048))append(blockIndex,chunk.offset,chunk.text);
   this.length++;
  });
  flush();this.length=Math.max(0,this.length-1);
 }
 get loading(){return this.busy;}
 get retainedWindows(){return this.windows.size;}
 get windowCount(){return this.groups.length;}
 private parts(index:number):ReaderWindowPart[]{return this.groups[index]!.parts.map(part=>{
  const source=this.source[part.blockIndex]!;
  return {block:source.type==='text'?{...source,text:source.text.slice(part.start,part.end)}:source,blockIndex:part.blockIndex,sourceStart:part.start,character:part.character,continues:source.type==='text'&&part.end<source.text.length};
 });}
 private async measured(index:number):Promise<ContentLayout>{
  const parts=this.parts(index),layouts=await this.measure(parts);
  if(layouts.length!==parts.length)throw Error('Invalid reader window layouts');
  const rows:ReaderRow[]=[];let top=0;
  parts.forEach((part,index)=>{
   const measured=layouts[index]!,values=measured.rows;let height=measured.height,count=values.length;
   const last=values.at(-1);
   if(part.continues&&part.block.type==='text'&&part.block.text.endsWith('\n')&&last?.kind==='text'&&last.sourceStart===part.block.text.length&&last.text===''){count--;height-=last.height;}
   const gap=part.blockIndex>0&&part.sourceStart===0?6:0;
   for(let line=0;line<count;line++){
    const row=values[line]!;
    rows.push({...row,blockIndex:part.blockIndex,sourceStart:part.sourceStart+(row.sourceStart??0),
     character:part.character+row.character,top:top+row.top+(line?gap:0),height:row.height+(line?0:gap),gap:row.gap+(line?0:gap)});
   }
   top+=height+(count?gap:0);
  });return {rows,height:top,textLength:this.length};
 }
 private publish(){this.cached=undefined;this.changed();}
 layout():ContentLayout {
  if(this.cached)return this.cached;
  // Keep the source offsets for this revision, even if close() replaces
  // the live groups. Unvisited groups form uniform runs until first shaped.
  const groups=this.groups;
  return this.cached=indexedReaderLayout(groups.length,this.length,this.heights,{
   measured:index=>this.windows.get(index)?.rows,
   retainEmptySlots:false,
   place:(row,top)=>({...row,top:top+row.top}),
   placeholder(index,top,height){
    const first=groups[index]!.parts[0]!;
    return {kind:'text',text:'',fontSlot:1,scale:1,color:'#00000000',lineHeight:height,
     blockIndex:first.blockIndex,sourceStart:first.start,character:first.character,top,height,gap:0};
   },
  });
 }
 async ensure(index:number):Promise<void>{
  if(this.closed||index<0||index>=this.groups.length)return;
  const known=this.windows.get(index);if(known){this.windows.delete(index);this.windows.set(index,known);return;}
  if(this.busy)return;const epoch=this.epoch;this.busy=true;
  try{const value=await this.measured(index);if(this.closed||epoch!==this.epoch)return;
   this.windows.set(index,value);this.heights.set(index,value.height);
   while(this.windows.size>this.maximum)this.windows.delete(this.windows.keys().next().value!);
   this.publish();
  }finally{if(epoch===this.epoch)this.busy=false;}
 }
 private groupFor(anchor:ContentAnchor&{section?:'header'|'footer'}):number {
  if(anchor.section==='header')return 0;if(anchor.section==='footer')return this.groups.length-1;
  if(anchor.mediaIndex!==undefined){const first=this.groupForSource(anchor.mediaIndex,0);if(first>=0)return first;}
  let low=0,high=this.groups.length;
  while(low<high){const mid=(low+high)>>>1;if(this.groups[mid]!.character<=anchor.character)low=mid+1;else high=mid;}
  return Math.max(0,low-1);
 }
 private groupForSource(blockIndex:number,offset:number):number{
  const ranges=this.ranges[blockIndex];
  if(typeof ranges==='number')return ranges;
  if(!ranges?.length)return -1;
  let low=0,high=ranges.length;
  while(low<high){
   const mid=(low+high)>>>1;
   if(ranges[mid]!.start<=offset)low=mid+1;else high=mid;
  }
  return ranges[Math.max(0,low-1)]!.group;
 }
 ensureSource(blockIndex:number,offset:number){return this.ensure(this.groupForSource(blockIndex,offset));}
 ensureAnchor(anchor:ContentAnchor&{section?:'header'|'footer'}){return this.ensure(this.groupFor(anchor));}
 async visible(offset:number,height:number):Promise<void>{
  if(this.closed||this.busy)return;
  const rows=contentRows(this.layout()),first=rowAtOffset(rows,Math.max(0,offset));
  for(let i=first;i<rows.length;i++){
   const row=rows.at(i)!;
   if(row.top>offset+height+80)break;
   const index=this.groupForSource(row.blockIndex,row.sourceStart??0);
   if(index>=0&&!this.windows.has(index)){await this.ensure(index);return;}
  }
 }
 trimMemory(anchor:ContentAnchor&{section?:'header'|'footer'},level:number){
  this.maximum=level>0?2:3;const keep=this.groupFor(anchor);let changed=false;
  while(this.windows.size>this.maximum){const victim=[...this.windows.keys()].filter(index=>index!==keep).sort((a,b)=>Math.abs(b-keep)-Math.abs(a-keep))[0];if(victim===undefined)break;this.windows.delete(victim);changed=true;}
  if(changed)this.publish();
 }
 async relayout():Promise<void>{
  const epoch=++this.epoch;this.busy=true;
  try{const next=new Map<number,ContentLayout>(),heights=new Map<number,number>();
   for(const index of this.windows.keys()){const value=await this.measured(index);if(this.closed||epoch!==this.epoch)return;next.set(index,value);heights.set(index,value.height);}
   if(this.closed||epoch!==this.epoch)return;this.windows=next;this.heights=heights;this.publish();
  }finally{if(epoch===this.epoch)this.busy=false;}
 }
 close(){this.closed=true;this.epoch++;this.windows.clear();this.heights.clear();this.groups=[];this.ranges=[];this.source=[];this.length=0;this.cached=undefined;}
}
