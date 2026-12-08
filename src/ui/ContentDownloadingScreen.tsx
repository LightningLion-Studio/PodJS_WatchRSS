import {createEffect,createMemo,createSignal,For,on,Show} from "solid-js";
import {Text,View} from "@pocketjs/framework/components";
import {getOps} from "@pocketjs/framework/host";
import {onFrame} from "@pocketjs/framework/lifecycle";
import {getDisplayMetrics} from "@podjs/framework/watch";
import {readerChrome} from "../reader/chrome.ts";
import {readerColor} from "../reader/content-layout.ts";
import {wrapFieldText} from "../reader/field-wrap.ts";
import type {ReaderPreset} from "../reader/preset.ts";
import {
 clampLines,cometOpacity,contentDownloadHint,contentDownloadPercent,contentDownloadStageLabel,
 CONTENT_SLOW_HINT_MS,safeBandWidth,stackBlocks,type ContentDownloadBlock,type ContentDownloadProgress,
} from "./content-downloading.ts";

export type {ContentDownloadProgress,ContentDownloadStage} from "./content-downloading.ts";

const RING=66,DOTS=20,DOT=5,TAIL=9,SPIN_MS=1200,BREATH_MS=2400;
const BADGE=40,BUTTON_HEIGHT=32,BUTTON_WIDTH=120;
const TITLE_LINE=18,STAGE_LINE=18,HINT_LINE=15;
const SLOT={title:8,stage:1,hint:0} as const;

/**
 * Full-page state shown while a reader body downloads. It follows the reader
 * preset (background, body and accent colors), keeps every element inside the
 * round display, and only animates while it is the active, downloading page.
 */
export function ContentDownloadingScreen(props:{
 preset:ReaderPreset;width:number;height:number;title:string;
 progress:ContentDownloadProgress;active:boolean;onRetry?:()=>void;
}){
 const chrome=()=>readerChrome(props.preset);
 const accent=()=>chrome().active.slice(0,7);
 const ink=()=>chrome().content.slice(0,7);
 const danger=()=>chrome().dark?"#ff8a80":"#c62828";
 const round=()=>getDisplayMetrics().shape==="round";
 const margin=()=>round()?6:14;
 const failed=()=>props.progress.stage==="error";
 const percent=()=>contentDownloadPercent(props.progress);
 const measure=(slot:number)=>(text:string)=>getOps().measureText(text,slot);

 // Animation clock. Frames run only while this page is visible and downloading.
 const [now,setNow]=createSignal(Date.now());
 const [shown,setShown]=createSignal(percent()??0);
 const [slow,setSlow]=createSignal(false);
 let started=Date.now();
 createEffect(on(failed,value=>{if(!value){started=Date.now();setSlow(false);}}));
 const animating=()=>props.active&&!failed();
 onFrame(()=>{
  const time=Date.now();setNow(time);
  const target=percent();
  // Ease toward the reported percent; a retry that loses its size starts from empty again.
  setShown(value=>target===undefined?0:Math.abs(target-value)<.2?target:value+(target-value)*.14);
  if(!slow()&&time-started>CONTENT_SLOW_HINT_MS)setSlow(true);
 },animating);
 const cometHead=createMemo(()=>Math.floor((now()%SPIN_MS)/SPIN_MS*DOTS));
 const breath=()=>.5-.5*Math.cos((now()%BREATH_MS)/BREATH_MS*2*Math.PI);

 const stageText=()=>contentDownloadStageLabel(props.progress.stage);
 const hintText=()=>contentDownloadHint(props.progress,slow());
 const hintMax=()=>failed()?2:1,titleMax=()=>failed()?1:2;
 const blocks=(titleLines:number,hintLines:number):ContentDownloadBlock[]=>[
  {key:"title",height:titleLines*TITLE_LINE,gap:0},
  {key:"ring",height:failed()?BADGE:RING,gap:10},
  {key:"stage",height:STAGE_LINE,gap:failed()?8:10},
  {key:"hint",height:hintLines*HINT_LINE,gap:2},
  ...(failed()&&props.onRetry?[{key:"button" as const,height:BUTTON_HEIGHT,gap:10}]:[]),
 ];
 const bandWidth=(top:number,height:number)=>safeBandWidth(props.width,props.height,top,height,round(),margin());
 // Wrap against the tallest stack first; shorter text only moves bands toward the center.
 const layout=createMemo(()=>{
  const draft=stackBlocks(props.height,blocks(titleMax(),hintMax()));
  const titleWidth=Math.min(196,bandWidth(draft.title,titleMax()*TITLE_LINE));
  const hintWidth=Math.min(196,bandWidth(draft.hint,hintMax()*HINT_LINE));
  const title=clampLines(wrapFieldText(props.title.trim()||"正文",titleWidth,measure(SLOT.title)),titleMax(),titleWidth,measure(SLOT.title));
  const hint=clampLines(wrapFieldText(hintText(),hintWidth,measure(SLOT.hint)),hintMax(),hintWidth,measure(SLOT.hint));
  const tops=stackBlocks(props.height,blocks(title.length,hint.length));
  const buttonWidth=Math.min(BUTTON_WIDTH,bandWidth(tops.button??0,BUTTON_HEIGHT));
  const stageWidth=Math.min(160,bandWidth(tops.stage,STAGE_LINE));
  return {tops,title,hint,titleWidth,hintWidth,buttonWidth,stageWidth};
 });
 const centered=(width:number)=>(props.width-width)/2;

 const dots=Array.from({length:DOTS},(_,index)=>{
  const angle=index/DOTS*2*Math.PI-Math.PI/2,radius=(RING-DOT)/2-1;
  return {index,left:RING/2+radius*Math.cos(angle)-DOT/2,top:RING/2+radius*Math.sin(angle)-DOT/2};
 });
 const filled=createMemo(()=>Math.round(shown()/100*DOTS));
 const dotColor=(index:number)=>percent()!==undefined&&index<filled()?accent():(chrome().dark?ink():accent());
 const dotOpacity=(index:number)=>{
  if(percent()===undefined)return cometOpacity(index,DOTS,cometHead(),TAIL,chrome().dark?.14:.18);
  if(index<filled())return 1;
  return index===filled()?.35+.55*breath():chrome().dark?.16:.2;
 };
 const dotScale=(index:number)=>percent()===undefined?.8+.4*cometOpacity(index,DOTS,cometHead(),4,0):index===filled()?.9+.3*breath():1;
 const label=()=>`${props.title}，${stageText()}${percent()!==undefined?`，${Math.round(percent()!)}%`:""}`;

 return <View debugName="ContentDownloading" accessibilityLabel={label()} class="absolute inset-0"
  style={{bgColor:readerColor(props.preset.background.colorArgb)}}>
  <Text accessibilityHidden class="absolute text-center text-sm font-bold"
   style={{insetL:centered(layout().titleWidth),insetT:layout().tops.title,width:layout().titleWidth,lineHeight:TITLE_LINE,textColor:ink()}}>{layout().title.join("\n")}</Text>

  <Show when={!failed()} fallback={
   <View accessibilityHidden class="absolute rounded-[9999] items-center justify-center"
    style={{insetL:centered(BADGE),insetT:layout().tops.ring,width:BADGE,height:BADGE,bgColor:`${danger()}1f`,borderWidth:1.5,borderColor:`${danger()}99`}}>
    <Text class="text-lg font-bold" style={{textColor:danger()}}>!</Text>
   </View>}>
   <View accessibilityHidden class="absolute" style={{insetL:centered(RING),insetT:layout().tops.ring,width:RING,height:RING}}>
    <View class="absolute rounded-[9999]" style={{insetL:12,insetT:12,width:RING-24,height:RING-24,
     bgColor:`${accent()}${chrome().dark?"2e":"1f"}`,scale:.86+.12*breath(),opacity:.55+.45*breath()}}/>
    <For each={dots}>{dot=><View class="absolute rounded-[9999]" style={{insetL:dot.left,insetT:dot.top,width:DOT,height:DOT,
     bgColor:dotColor(dot.index),opacity:dotOpacity(dot.index),scale:dotScale(dot.index)}}/>}</For>
    <Show when={percent()!==undefined} fallback={
     <View class="absolute rounded-[9999]" style={{insetL:RING/2-4,insetT:RING/2-4,width:8,height:8,bgColor:accent(),scale:.75+.5*breath()}}/>}>
     <Text class="absolute text-center text-lg font-bold" style={{insetL:0,insetT:(RING-24)/2,width:RING,lineHeight:24,textColor:ink()}}>{`${Math.round(shown())}%`}</Text>
    </Show>
   </View>
  </Show>

  <Text accessibilityHidden class="absolute text-center text-sm"
   style={{insetL:centered(layout().stageWidth),insetT:layout().tops.stage,width:layout().stageWidth,lineHeight:STAGE_LINE,textColor:failed()?danger():accent()}}>{stageText()}</Text>
  <Text accessibilityHidden class="absolute text-center text-xs"
   style={{insetL:centered(layout().hintWidth),insetT:layout().tops.hint,width:layout().hintWidth,lineHeight:HINT_LINE,textColor:`${ink()}${chrome().dark?"99":"a6"}`}}>{layout().hint.join("\n")}</Text>

  <Show when={failed()&&props.onRetry}>
   <View onPress={()=>props.onRetry?.()} focusable accessibilityRole="button" accessibilityLabel="重新下载"
    class="absolute rounded-[16] items-center justify-center active:scale-96"
    style={{insetL:centered(layout().buttonWidth),insetT:layout().tops.button,width:layout().buttonWidth,height:BUTTON_HEIGHT,
     bgColor:`${accent()}${chrome().dark?"33":"1f"}`,borderWidth:1,borderColor:`${accent()}${chrome().dark?"80":"99"}`}}>
    <Text class="text-sm" style={{textColor:accent()}}>重新下载</Text>
   </View>
  </Show>
 </View>;
}
