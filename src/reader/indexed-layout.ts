import type {ContentLayout, ReaderRow, ReaderRows} from "./content-layout.ts";

interface WindowPlacement {
 measured(index:number):ReaderRow[]|undefined;
 /** Imported files retain a source slot for evicted blank chunks. RSS omits it. */
 retainEmptySlots:boolean;
 place(row:ReaderRow,top:number,index:number,line:number):ReaderRow;
 placeholder(index:number,top:number,height:number):ReaderRow;
}
interface RowSpan {
 first:number;chunkIndex:number;top:number;height:number;
 measured?:{source:ReaderRow[];placed:ReaderRow[]};
}
/** Each snapshot owns its offsets and measured rows. Only placement of
 * requested lines is lazy, so a previous layout survives eviction/reflow. */
export function indexedReaderLayout(count:number,textLength:number,heights:ReadonlyMap<number,number>,
 {measured,place,placeholder,retainEmptySlots}:WindowPlacement):ContentLayout {
 const spans:RowSpan[]=[];
 let length=0,top=0,chunkIndex=0;
 const blanks=(end:number,height:number)=>{
  while(chunkIndex<end){
   let size=end-chunkIndex;
   if(size>1&&!Number.isInteger(top)){
    // Adding the integer gap is exact until the next power of two changes
    // floating-point precision. Split there to preserve sequential row edges.
    let boundary=2**Math.ceil(Math.log2(top));if(boundary<=top)boundary*=2;
    size=Math.min(size,Math.max(1,Math.floor((boundary-top)/height)));
   }
   spans.push({first:length,chunkIndex,top,height});
   length+=size;top+=size*height;chunkIndex+=size;
  }
 };
 const unseen=(end:number)=>{
  if(chunkIndex===0&&end>0)blanks(1,1);
  blanks(end,6);
 };
 for(const index of [...heights.keys()].sort((a,b)=>a-b)){
  unseen(index);
  const source=measured(index),height=heights.get(index)!;
  if(!source){
   if(height||retainEmptySlots)blanks(index+1,height);
   else chunkIndex=index+1;
   continue;
  }
  if(source.length)spans.push({first:length,chunkIndex:index,top,height,measured:{source,placed:[]}});
  length+=source.length;top+=height;chunkIndex=index+1;
 }
 unseen(count);
 let dense:ReaderRow[]|undefined;
 const indexedRows:ReaderRows={length,at(index){
  index=Math.trunc(index)||0;if(index<0)index+=length;
  if(index<0||index>=length)return;
  if(dense)return dense[index];
  let low=0,high=spans.length;
  while(low+1<high){const mid=(low+high)>>>1;if(spans[mid]!.first<=index)low=mid;else high=mid;}
  const span=spans[low]!,line=index-span.first;
  if(span.measured){
   const {source,placed}=span.measured;
   if(placed[line])return placed[line];
   return placed[line]=place(source[line]!,span.top,span.chunkIndex,line);
  }
  return placeholder(span.chunkIndex+line,span.top+line*span.height,span.height);
 }};
 return {indexedRows,height:top,textLength,get rows(){return dense??=Array.from({length},(_,i)=>indexedRows.at(i)!);}};
}
