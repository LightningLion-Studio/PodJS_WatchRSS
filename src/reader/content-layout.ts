import {readerMediaHeight} from './media-geometry.ts';
import type {TextParagraphLine} from "@podjs/framework/services";
import type {ContentBlock, ContentStyle} from "./content.ts";
import {wrapAtlasText} from "@podjs/framework/text-wrap";
import {lineStarts, type TextAnchor} from "./text-anchor.ts";
import { resolvedReaderStyle, type ReaderPreset } from "./preset.ts";
export interface ContentAnchor extends TextAnchor {mediaIndex?:number}
export type ReaderRow = {top:number;height:number;gap:number;blockIndex:number;character:number;sourceStart?:number;nativeBaseline?:number;nativeParagraph?:TextParagraphLine} & ({kind:"text";text:string;fontSlot:number;scale:number;color:string;lineHeight:number;tracking?:number;textAlign?:number;textOffsetY?:number}|{kind:"image"|"video";block:Exclude<ContentBlock,{type:"text"}>});
export type ReaderRows=Pick<readonly ReaderRow[],"length"|"at">;
export interface ContentLayout {rows:ReaderRow[];indexedRows?:ReaderRows;height:number;textLength:number}
/** Windowed documents can provide random access without materializing the legacy row array. */
export function contentRows(layout:ContentLayout):ReaderRows {return layout.indexedRows??layout.rows;}
/** Uses existing baked atlases; fractional scaling preserves requested geometry. */
export function contentFont(size:number,style:ContentStyle){
 const target=size*(style==="title"?1.55:style==="subtitle"?1.12:style==="code"?.9:1);
 const choices=style==="title"?[[12,7],[14,8],[18,10]]:[[12,0],[14,1],[16,2],[18,3]];
 const nearest=choices.reduce((a,b)=>Math.abs(a[0]-target)<Math.abs(b[0]-target)?a:b);
 return {fontSlot:nearest[1],scale:target/nearest[0],lineHeight:target*1.35,color:style==="subtitle"?"#c1c1c1":style==="quote"?"#c5c5c5":"#f2f2f2"};
}
export function readerColor(argb:number):string { const hex=(argb>>>0).toString(16).padStart(8,"0");return `#${hex.slice(2)}${hex.slice(0,2)}`; }
/** Literal font classes also include dynamically selected bold atlases in the package. */
export function readerTextClass(slot:number):string {
 return slot===7?"absolute left-[0] right-[0] text-xs font-bold":slot===8?"absolute left-[0] right-[0] text-sm font-bold":slot===10?"absolute left-[0] right-[0] text-lg font-bold":"absolute left-[0] right-[0]";
}
export function presetContentFont(preset:ReaderPreset,style:ContentStyle){
 const spec=style==="body"?preset.body:resolvedReaderStyle(preset,style);
 const choices=spec.fontWeight>=600?[[12,7],[14,8],[18,10],[21.7,37]]:[[12,33],[14,34],[16,35],[18,36]];
 const nearest=choices.reduce((a,b)=>Math.abs(a[0]-spec.fontSizeSp)<Math.abs(b[0]-spec.fontSizeSp)?a:b);
 return {fontSlot:nearest[1],scale:spec.fontSizeSp/nearest[0],lineHeight:spec.fontSizeSp*spec.lineHeightEm,color:readerColor(spec.colorArgb),tracking:spec.fontSizeSp*spec.letterSpacingEm,textAlign:spec.alignment==="CENTER"?1:0};
}
export interface ParagraphLine { start:number; end:number; visibleEnd:number; height?:number; baseline?:number; paragraph?:TextParagraphLine }
export interface AtlasLineMetrics {cellHeight:number;baseline:number}
export type NativeBlockLayouts=ReadonlyMap<ContentBlock,readonly ParagraphLine[]>;
interface TextBlockLayout {native?:readonly ParagraphLine[];width:number;fontSize:number;fontKey:string;text:string;style:ContentStyle;normalized:string;lines:string[];starts:number[]}
/** Native atlas wrapping can return no breakpoints for a long unsupported run.
 * Binary-search each line using actual measured width, retaining code point
 * boundaries and bounding a line to the host's 4096-byte semantic limit. */
function measuredHardWrap(text:string,width:number,measure:(value:string)=>number):string[]{
 const offsets=[0];for(const point of text)offsets.push(offsets[offsets.length-1]!+point.length);
 const lines:string[]=[];let start=0,lastLength=1;
 const fits=(end:number)=>measure(text.slice(offsets[start],offsets[end]))<=width;
 while(start<offsets.length-1){
  let low=start,high=Math.min(offsets.length-1,start+1024);
  const estimated=Math.min(high,start+lastLength);
  if(fits(estimated)){
   low=estimated;let step=1;
   while(low<high){const next=Math.min(high,low+step);if(fits(next)){low=next;step*=2;}else{high=next-1;break;}}
  }else high=estimated-1;
  while(low<high){const middle=Math.floor((low+high+1)/2);if(fits(middle))low=middle;else high=middle-1;}
  const end=Math.max(start+1,low);lines.push(text.slice(offsets[start],offsets[end]));lastLength=end-start;start=end;
 }
 return lines;
}
/** Reuse text wrapping while image aspect ratios change; replaced blocks can be collected. */
export function createContentLayouter(measure:(text:string,slot:number)=>number,wrap?:(text:string,slot:number,width:number)=>number[]|undefined,atlasMetrics?:(slot:number)=>AtlasLineMetrics|undefined){
 let textCache=new WeakMap<object,TextBlockLayout>();const widths=new Map<string,number>();
 const measured=(text:string,slot:number)=>{if(text.length>128)return measure(text,slot);const key=slot+":"+text,hit=widths.get(key);if(hit!==undefined){widths.delete(key);widths.set(key,hit);return hit;}const value=measure(text,slot);if(widths.size>=4096)widths.delete(widths.keys().next().value!);widths.set(key,value);return value;};
 const steps=(blocks:readonly ContentBlock[],width:number,fontSize:number,ratios:Readonly<Record<number,number>>={},preset?:ReaderPreset,native?:NativeBlockLayouts,viewportHeight=width)=>contentLayoutSteps(blocks,width,fontSize,measured,ratios,textCache,wrap,preset,native,atlasMetrics,viewportHeight);
 return Object.assign((...args:Parameters<typeof steps>)=>finishContentLayout(steps(...args)),{steps,trimMemory(){textCache=new WeakMap();widths.clear();}});
}
export function layoutContent(blocks:readonly ContentBlock[],width:number,fontSize:number,measure:(text:string,slot:number)=>number,ratios:Readonly<Record<number,number>>={},textCache?:WeakMap<object,TextBlockLayout>,wrap?:(text:string,slot:number,width:number)=>number[]|undefined,preset?:ReaderPreset,native?:NativeBlockLayouts,atlasMetrics?:(slot:number)=>AtlasLineMetrics|undefined,viewportHeight=width):ContentLayout {
 return finishContentLayout(contentLayoutSteps(blocks,width,fontSize,measure,ratios,textCache,wrap,preset,native,atlasMetrics,viewportHeight));
}
function finishContentLayout(steps:Generator<ReaderRow,ContentLayout>):ContentLayout {
 let next=steps.next();while(!next.done)next=steps.next();return next.value;
}
/** The synchronous and sliced paths share every geometry calculation. */
export function* contentLayoutSteps(blocks:readonly ContentBlock[],width:number,fontSize:number,measure:(text:string,slot:number)=>number,ratios:Readonly<Record<number,number>>={},textCache?:WeakMap<object,TextBlockLayout>,wrap?:(text:string,slot:number,width:number)=>number[]|undefined,preset?:ReaderPreset,native?:NativeBlockLayouts,atlasMetrics?:(slot:number)=>AtlasLineMetrics|undefined,viewportHeight=width):Generator<ReaderRow,ContentLayout> {
 const rows:ReaderRow[]=[];let top=0,character=0;
 // Font slots and the preset are fixed for this layout pass. An unloaded
 // atlas can become available between slices, so never cache a miss.
 const fonts=new Map<ContentStyle,ReturnType<typeof presetContentFont>>();
 let atlases:Map<number,AtlasLineMetrics>|undefined;
 for(let blockIndex=0;blockIndex<blocks.length;blockIndex++){
  const block=blocks[blockIndex]!;
  const gap=blockIndex?6:0;
  if(block.type==="text"){
   let font=fonts.get(block.style);
   if(!font){
    font=preset?presetContentFont(preset,block.style):{...contentFont(fontSize,block.style),tracking:0,textAlign:0};
    fonts.set(block.style,font);
   }
   let cached=textCache?.get(block);
   const platformLines=native?.get(block);
   const fontKey=`${font.fontSlot}:${font.scale}:${font.tracking}`;
   const normalized=cached?.text===block.text?cached.normalized:block.text.replace(/\r\n?/g,"\n");
   if(!platformLines&&(!cached||cached.native!==platformLines||cached.width!==width||cached.fontSize!==fontSize||cached.fontKey!==fontKey||cached.text!==block.text||cached.style!==block.style)){const lines=normalized.split("\n").flatMap(paragraph=>{
     // For a single word without grapheme extenders, native hard wrapping is
     // identical to the existing grapheme loop. Keep that loop for spaced
     // text and combining/ZWJ clusters rather than changing their boundaries.
     if(wrap&&!font.tracking&&paragraph&&!/[\s\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\u200d\ufe0f]/u.test(paragraph)){
      const breaks=wrap(paragraph,font.fontSlot,Math.max(1,width)/font.scale);
      if(breaks?.length){const result:string[]=[];let start=0;for(const end of breaks){result.push(paragraph.slice(start,end));start=end;}result.push(paragraph.slice(start));return result;}
      return measuredHardWrap(paragraph,Math.max(1,width),value=>measure(value,font.fontSlot)*font.scale);
     }
     return wrapAtlasText(paragraph,{width:Math.max(1,width),fontSlot:font.fontSlot,scale:font.scale,tracking:font.tracking,measure:s=>measure(s,font.fontSlot)*font.scale+Math.max(0,Array.from(s).length-1)*font.tracking});
    });cached={width,fontSize,fontKey,text:block.text,style:block.style,normalized,lines,starts:lineStarts(block.text,lines),native:undefined};textCache?.set(block,cached);}
   const lines=cached?.lines??[],starts=cached?.starts??[];
   // Native line starts use normalized UTF-16. Each CRLF adds one raw
   // code unit. Seek directly between pairs instead of scanning each glyph.
   let rawOffset=0,normalizedOffset=0,cr=block.text.indexOf("\r\n");
   for(let i=0;i<(platformLines?.length??lines.length);i++){
    const metrics=platformLines?.[i],start=metrics?.start??starts[i],text=metrics?normalized.slice(metrics.start,metrics.visibleEnd):lines[i];
    if(start>normalizedOffset){
     rawOffset+=Math.ceil(start)-normalizedOffset;
     normalizedOffset=Math.ceil(start);
     while(cr>=0&&cr<rawOffset){rawOffset++;cr=block.text.indexOf("\r\n",cr+2);}
     rawOffset=Math.min(rawOffset,block.text.length);
    }
    const rowGap=i?0:gap,lineHeight=metrics?.height??font.lineHeight,height=rowGap+lineHeight;
    let atlas:AtlasLineMetrics|undefined;
    if(metrics?.baseline!==undefined&&atlasMetrics){
     atlas=atlases?.get(font.fontSlot);
     if(!atlas){
      atlas=atlasMetrics(font.fontSlot);
      if(atlas)(atlases??=new Map()).set(font.fontSlot,atlas);
     }
    }
    const textOffsetY=atlas?metrics!.baseline!-((lineHeight-atlas.cellHeight*font.scale)/2+atlas.baseline*font.scale):0;
    const row:ReaderRow={kind:"text",text,blockIndex,sourceStart:rawOffset,character:character+start,top,height,gap:rowGap,
     fontSlot:font.fontSlot,scale:font.scale,lineHeight,color:font.color,tracking:font.tracking,textAlign:font.textAlign,textOffsetY};
    if(metrics?.baseline!==undefined)row.nativeBaseline=metrics.baseline;
    if(metrics?.paragraph)row.nativeParagraph=metrics.paragraph;
    rows.push(row);top+=height;yield row;
   }
   character+=normalized.length+1;
  }else{
   const height=gap+readerMediaHeight(block,width,ratios[blockIndex],viewportHeight);
   rows.push({kind:block.type,block,blockIndex,character,top,height,gap});top+=height;yield rows[rows.length-1]!;
  }
 }
 return {rows,height:top,textLength:Math.max(0,character-1)};
}
export function rowAtOffset(rows:Pick<readonly {top:number;height:number}[],"length"|"at">,offset:number):number {
 let lo=0,hi=rows.length;while(lo<hi){const mid=(lo+hi)>>>1,row=rows.at(mid)!;if(row.top+row.height<=offset)lo=mid+1;else hi=mid;}return Math.min(lo,Math.max(0,rows.length-1));
}
export function contentAnchorAt(layout:ContentLayout,offset:number):ContentAnchor {
 const rows=contentRows(layout),row=rows.at(rowAtOffset(rows,Math.max(0,offset)));if(!row)return {character:0,fraction:0};
 const fraction=Math.max(0,Math.min(.999,(offset-row.top-row.gap)/Math.max(1,row.height-row.gap)));
 return {character:row.character,fraction,...(row.kind!=="text"?{mediaIndex:row.blockIndex}:{})};
}
export function offsetForContentAnchor(layout:ContentLayout,anchor:ContentAnchor,maximum:number):number {
 const rows=contentRows(layout);
 let row:ReaderRow|undefined;
 if(anchor.mediaIndex!==undefined){
  let low=0,high=rows.length;
  while(low<high){const mid=(low+high)>>>1;if(rows.at(mid)!.blockIndex<anchor.mediaIndex)low=mid+1;else high=mid;}
  for(let i=low;i<rows.length;i++){
   const candidate=rows.at(i)!;
   if(candidate.blockIndex!==anchor.mediaIndex)break;
   if(candidate.kind!=="text"){row=candidate;break;}
  }
 }
 if(!row){
  let lo=0,hi=rows.length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(rows.at(mid)!.character<=anchor.character)lo=mid+1;else hi=mid;}
  for(let i=lo-1;i>=0;i--){
   const candidate=rows.at(i)!;
   if(candidate.kind==="text"){row=candidate;break;}
  }
  if(!row)for(let i=0;i<rows.length;i++){const candidate=rows.at(i)!;if(candidate.kind==="text"){row=candidate;break;}}
 }
 if(!row)return 0;
 return Math.max(0,Math.min(maximum,row.top+row.gap+Math.max(0,Math.min(.999,anchor.fraction))*(row.height-row.gap)));
}

/** WatchRSS line identity follows the source block and raw UTF-16 offset. */
export function readerRowKey(row:ReaderRow):string {return `${row.kind}:${row.blockIndex}:${row.sourceStart??0}`;}
