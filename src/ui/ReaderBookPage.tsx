import {createMemo,createSignal,Index,Show} from 'solid-js';
import {createWindowValue} from '@podjs/framework/windowed-list';
import {View,Text,Image,type NodeMirror} from '@pocketjs/framework/components';
import {createGesture} from '@pocketjs/framework/gesture';
import {hitNode,pressNode} from '@pocketjs/framework/input';
import type {BookPage,PageLine} from '../reader/pagination.ts';
import type {ContentBlock} from '../reader/content.ts';
import type {ReaderPreset} from '../reader/preset.ts';
import type {ReaderFontResolver} from '../reader/font-assets.ts';
import type {ScrollEntry} from './ScrollEntries.tsx';
import {ReaderTextRow,type ReaderTextEnvironment} from './ReaderTextRow.tsx';
import {RemoteImage} from './RemoteImage.tsx';
import {resolveUrl} from '../core/parser.ts';
import {novelPageDirection} from '../reader/novel.ts';
import {getOps} from '@pocketjs/framework/host';
import {lineHighlightRect} from '../reader/speech-highlight-layout.ts';
import type {ReaderRow} from '../reader/content-layout.ts';
import type {SpeechHighlight} from '../reader/speech-highlight.ts';
import {registerReaderRasterInput,type ChapterRing} from "./reader-raster-input.ts";
import {hasNativeRasterPager,RasterTextLayerImage,type RasterTextLayer,type SystemTextCache} from '@podjs/framework/text';

/** Prepared pages pan as retained layers. Non-raster pages keep their line and control owners. */
export function ReaderBookPage(props:{rasterTaps?:boolean;staged?:boolean;ring?:ChapterRing;page:BookPage;visiblePage?:()=>BookPage;neighborLayer?:(direction:1|-1,registered?:boolean)=>RasterTextLayer|undefined;onNativeTurn?:(direction:1|-1,composited?:boolean,input?:number)=>void;nativeLayer?:RasterTextLayer;layer?:RasterTextLayer;width:number;height:number;round:boolean;active:boolean;touchOrigin?:{left:number;top:number};header:ScrollEntry[];footer:ScrollEntry[];blocks:ContentBlock[];preset?:ReaderPreset;fontSize:number;fonts?:ReaderFontResolver;environment:ReaderTextEnvironment;highlight?:SpeechHighlight;highlightColor?:string;cache?:SystemTextCache;offlineMedia?:Record<string,string>;baseUrl?:string;onImageSize?:(index:number,width:number,height:number)=>void;onTap:(direction:number)=>void;swipePages?:boolean;onMedia:(block:Exclude<ContentBlock,{type:'text'}>)=>void;onLongPress?:(line?:PageLine)=>void}){
 let viewport:NodeMirror|undefined;
 const safe=()=>props.round?Math.floor((Math.min(props.width,props.height)-16)/Math.SQRT2):props.width-28;
 const controls=createMemo(()=>{let top=(props.height-(props.page.controls??[]).reduce((sum,part)=>sum+part.height,0))/2;return (props.page.controls??[]).map(part=>{const value={...part,top};top+=part.height;return value;});});
 const [slide,setSlide]=createSignal(0);
 const nativePan=props.swipePages&&hasNativeRasterPager();
 const visibleNeighbor=(direction:1|-1)=>{
  if(nativePan&&slide()*direction>=0)return;
  return props.neighborLayer?.(direction);
 };
 const follow=(contact:{x:number;startX:number})=>{
  const dx=Math.max(-props.width,Math.min(props.width,contact.x-contact.startX));
  if(props.active&&props.layer&&props.neighborLayer?.(dx<0?1:-1))setSlide(dx);
  else setSlide(0);
 };
 if(props.swipePages)registerReaderRasterInput(()=>props.active,()=>{
  if(!props.active&&!props.staged)return;
  const x=props.touchOrigin?.left??0,y=props.touchOrigin?.top??0;
  return {ring:props.ring,tapZones:props.ring&&props.rasterTaps?[x,x+props.width/3,x+props.width*2/3,x+props.width] as const:undefined,current:props.nativeLayer??props.layer,previous:props.neighborLayer?.(-1,true),next:props.neighborLayer?.(1,true),
   width:props.width,scale:props.environment.pixelScale,left:x+props.width*.2,right:x+props.width*.8,
   top:y,bottom:y+props.height-32,y,canHold:!!props.onLongPress};
 },(direction,composited,input)=>(props.onNativeTurn??props.onTap)(direction,composited,input),props.onLongPress?y=>props.onLongPress?.((props.visiblePage?.()??props.page).lines.find(line=>y>=line.top&&y<line.top+line.row.height)):undefined);
 if(props.swipePages)createGesture({
  region:{rect:()=>props.active?{x:(props.touchOrigin?.left??0)+props.width*.2,
   y:props.touchOrigin?.top??0,w:props.width*.6,h:props.height}:null},
  axis:'x',onPanMove:follow,onPanStart:follow,onCancel:()=>setSlide(0),
  onPanEnd:contact=>{
   const distance=contact.x-contact.startX;setSlide(0);
   if(props.active&&Math.abs(distance)>=28)props.onTap(distance<0?1:-1);
  },
 });
 createGesture({region:{node:()=>props.active?viewport:undefined},onTap:contact=>{
  if(!props.active)return;
  // Real buttons keep their own actions; blank areas and text use the paging gesture.
  const hit=props.layer?null:hitNode(contact.x,contact.y,contact.surface);
  if(hit){let node:NodeMirror|null=hit;while(node&&node!==viewport){if(node.focusable&&node.onPress){pressNode(hit);return;}node=node.parent;}}
  props.onTap(novelPageDirection(contact.x-(props.touchOrigin?.left??0),props.width));
 },onLongPress:props.onLongPress?contact=>{const y=contact.startY-(props.touchOrigin?.top??0);props.onLongPress?.((props.visiblePage?.()??props.page).lines.find(line=>y>=line.top&&y<line.top+line.row.height));}:undefined});
 return <View ref={node=>{viewport=node;}} debugName="ReaderBookPage" class="absolute inset-0 overflow-hidden">
  {controls().map(part=><View class="absolute overflow-hidden" style={{insetL:(props.width-safe())/2,insetT:part.top,width:safe(),height:part.height}}><View class="absolute left-[0] right-[0]" style={{insetT:-part.offset,height:(props.page.anchor.section==='header'?props.header:props.footer)[part.index]?.height}}>{(props.page.anchor.section==='header'?props.header:props.footer)[part.index]?.render()}</View></View>)}
  <Show when={props.layer} fallback={<Index each={props.page.lines}>{current=>{
   const line=createWindowValue(current);
   const [carets,setCarets]=createSignal<{row:ReaderRow;positions:readonly number[]}>();
   const highlight=createMemo(()=>{
    const selected=props.highlight,row=line.row;
    if(!selected||selected.isTitle||row.kind!=='text'||row.blockIndex!==(selected.importedChunkIndex??selected.contentBlockIndex))return;
    const start=row.sourceStart??0;
    const positions=carets();
    return lineHighlightRect(row.text,line.width,row,selected.sourceStart-start,selected.sourceEnd-start,
      (value,slot)=>getOps().measureText(value,slot),positions?.row===row?positions.positions:undefined);
   });
   return <View debugName="ReaderPageLine" class="absolute overflow-hidden" style={{insetL:line.left,insetT:line.top,width:line.width,height:line.row.height}}>
   <Show when={highlight()}>{rect=><View debugName="SpeechBodyHighlight" class="absolute" style={{insetL:rect().left,insetT:rect().top,width:rect().width,height:rect().height,bgColor:props.highlightColor??"#ff651557"}}/>}</Show>
   {line.row.kind==='text'?<ReaderTextRow onCarets={(positions,row)=>setCarets(positions?{row,positions}:undefined)} cache={props.cache} row={line.row} width={line.width} environment={props.environment} style={props.blocks[line.row.blockIndex]?.type==='text'?(props.blocks[line.row.blockIndex] as ContentBlock&{type:'text'}).style:'body'} fontSize={props.fontSize} preset={props.preset} fonts={props.fonts}/>:<View onPress={()=>{if(line.row.kind!=='text')props.onMedia(line.row.block);}} focusable class="absolute inset-0">
    {line.row.kind==='image'?<RemoteImage inline url={resolveUrl(line.row.block.url,props.baseUrl)??''} filePath={props.offlineMedia?.[line.row.block.url]} width={line.width} height={line.row.height} fit="contain" onSize={(width,height)=>props.onImageSize?.(line.row.blockIndex,width,height)}/>:<><Text class="absolute inset-0 text-center text-sm text-white">视频</Text><Image src="../assets/icons/play-circle.svg" class="absolute w-[24] h-[24]" style={{insetL:(line.width-24)/2,insetT:(line.row.height-24)/2}}/></>}
   </View>}
  </View>;}}</Index>}>{layer=><><Show when={visibleNeighbor(-1)}>{previous=><RasterTextLayerImage layer={previous()} scale={props.environment.pixelScale} translateX={slide()-props.width} visible={slide()>0} hiddenFromAccessibility/>}</Show><Show when={visibleNeighbor(1)}>{next=><RasterTextLayerImage layer={next()} scale={props.environment.pixelScale} translateX={slide()+props.width} visible={slide()<0} hiddenFromAccessibility/>}</Show><RasterTextLayerImage layer={layer()} scale={props.environment.pixelScale} translateX={slide()}/></>}</Show>
  {props.page.loading!==undefined?<Text class="absolute text-xs text-center text-[#aaaaaa]" style={{insetL:(props.width-100)/2,insetT:props.height/2-7,width:100}}>正在排版…</Text>:null}
 </View>;
}
