import {createEffect,createMemo,createSignal,For,on,Show} from "solid-js";
import {Text,View} from "@pocketjs/framework/components";
import {getOps} from "@pocketjs/framework/host";
import {onFrame} from "@pocketjs/framework/lifecycle";
import {getDisplayMetrics} from "@podjs/framework/watch";
import {watchProgressArc} from "@podjs/framework/watch-ui";
import {readerChrome} from "../reader/chrome.ts";
import {readerColor} from "../reader/content-layout.ts";
import {wrapFieldText} from "../reader/field-wrap.ts";
import type {ReaderPreset} from "../reader/preset.ts";
import {
 clampLines,contentDownloadActions,contentDownloadBlocks,contentDownloadHint,contentDownloadMetrics,contentDownloadPercent,
 contentDownloadStageLabel,contentDownloadSweep,safeBandWidth,stackBlocks,
 CONTENT_ACTION_GAP,CONTENT_FAILED_LINE,CONTENT_HINT_LINE,CONTENT_SLOW_HINT_MS,CONTENT_STAGE_LINE,CONTENT_TITLE_LINE,
 type ContentDownloadProgress,
} from "./content-downloading.ts";

export type {ContentDownloadProgress,ContentDownloadStage} from "./content-downloading.ts";

/** Font slots of `text-sm font-bold` (title) and `text-xs` (hint), used to wrap before drawing. */
const SLOT={title:8,hint:0} as const;
/** Indeterminate arc angles snap to this step; smaller changes write nothing. */
const ARC_STEP=2;
const snap=(degrees:number)=>Math.round(degrees/ARC_STEP)*ARC_STEP;

/**
 * Full-page state shown while a reader body downloads. It follows the reader
 * preset (background, body and accent colors), keeps every element inside the
 * round display, and only animates while it is the active, downloading page.
 */
export function ContentDownloadingScreen(props:{
 preset:ReaderPreset;width:number;height:number;title:string;
 progress:ContentDownloadProgress;active:boolean;onRetry?:()=>void;onBack?:()=>void;
}){
 const chrome=()=>readerChrome(props.preset);
 const accent=()=>chrome().active.slice(0,7);
 const ink=()=>chrome().content.slice(0,7);
 const danger=()=>chrome().dark?"#ff8a80":"#c62828";
 const round=()=>getDisplayMetrics().shape==="round";
 const metrics=createMemo(()=>contentDownloadMetrics(props.width,props.height,round()));
 const failed=()=>props.progress.stage==="error";
 const percent=()=>contentDownloadPercent(props.progress);
 const measure=(slot:number)=>(text:string)=>getOps().measureText(text,slot);

 // Frames run only while this page is visible and downloading. Every value a
 // node reads is quantized, so a frame that changes nothing visible writes nothing.
 let started=Date.now(),eased=percent()??0;
 const [arcStart,setArcStart]=createSignal(0);
 const [arcSweep,setArcSweep]=createSignal(percent()===undefined?72:contentDownloadSweep(eased));
 const [shown,setShown]=createSignal(Math.round(eased));
 const [slow,setSlow]=createSignal(false);
 createEffect(on(failed,value=>{if(!value){started=Date.now();setSlow(false);}}));
 onFrame(()=>{
  const time=Date.now(),target=percent();
  if(target===undefined){
   // Unknown size: the native head/tail spinner. A retry that loses its size starts from empty again.
   eased=0;
   const arc=watchProgressArc(time-started,metrics().stroke);
   setArcStart(snap(arc.arcStart)%360);setArcSweep(Math.max(ARC_STEP,snap(arc.arcSweep)));
  }else{
   eased=Math.abs(target-eased)<.2?target:eased+(target-eased)*.14;
   setArcStart(0);setArcSweep(contentDownloadSweep(eased));
  }
  setShown(Math.round(eased));
  if(!slow()&&time-started>CONTENT_SLOW_HINT_MS)setSlow(true);
 },()=>props.active&&!failed());

 const stageText=()=>contentDownloadStageLabel(props.progress.stage);
 const hintText=()=>contentDownloadHint(props.progress,slow());
 const actions=createMemo(()=>failed()?[
  ...(props.onBack?[{label:"返回",accessibilityLabel:"返回",primary:false,press:()=>props.onBack?.()}]:[]),
  ...(props.onRetry?[{label:"重试",accessibilityLabel:"重新下载",primary:true,press:()=>props.onRetry?.()}]:[]),
 ]:[]);
 const bandWidth=(top:number,height:number)=>
  Math.min(metrics().textCap,safeBandWidth(props.width,props.height,top,height,round(),metrics().margin));
 // Wrap against the tallest stack first; shorter text only moves bands toward the center.
 const layout=createMemo(()=>{
  const m=metrics(),bad=failed(),count=actions().length;
  const titleMax=bad?0:m.titleLines,hintMax=bad?2:1;
  const draft=stackBlocks(props.height,contentDownloadBlocks(m,bad,titleMax,hintMax,count));
  const titleWidth=titleMax?bandWidth(draft.title,titleMax*CONTENT_TITLE_LINE):0;
  const hintWidth=bandWidth(draft.hint,hintMax*CONTENT_HINT_LINE);
  const title=titleMax?clampLines(wrapFieldText(props.title.trim()||"正文",titleWidth,measure(SLOT.title)),titleMax,titleWidth,measure(SLOT.title)):[];
  const hint=clampLines(wrapFieldText(hintText(),hintWidth,measure(SLOT.hint)),hintMax,hintWidth,measure(SLOT.hint));
  const tops=stackBlocks(props.height,contentDownloadBlocks(m,bad,title.length,hint.length,count));
  const stageLine=bad?CONTENT_FAILED_LINE:CONTENT_STAGE_LINE;
  return {
   tops,title,hint,titleWidth,hintWidth,
   stageWidth:bandWidth(tops.stage,stageLine),
   buttons:contentDownloadActions(count?bandWidth(tops.button,m.button):0,count),
  };
 });
 const centered=(width:number)=>(props.width-width)/2;
 const ringSize=()=>failed()?metrics().badge:metrics().ring;
 const label=()=>`${props.title}，${stageText()}${percent()!==undefined?`，${Math.round(percent()!)}%`:""}`;

 return <View debugName="ContentDownloading" accessibilityLabel={label()} class="absolute inset-0"
  style={{bgColor:readerColor(props.preset.background.colorArgb)}}>
  <View accessibilityHidden class="absolute" style={{insetL:centered(ringSize()),insetT:layout().tops.ring,width:ringSize(),height:ringSize()}}>
   <Show when={!failed()} fallback={<>
    <View class="absolute inset-0 rounded-[9999]" style={{bgColor:`${danger()}1f`}}/>
    <View class="absolute inset-0" style={{arcStart:0,arcSweep:360,arcWidth:2,bgColor:`${danger()}b3`}}/>
    <Text class="absolute text-center text-lg font-bold" style={{insetL:0,insetT:(ringSize()-24)/2,width:ringSize(),lineHeight:24,textColor:danger()}}>!</Text>
   </>}>
    <View class="absolute inset-0" style={{arcStart:0,arcSweep:360,arcWidth:metrics().stroke,bgColor:`${ink()}${chrome().dark?"24":"1f"}`}}/>
    <View class="absolute inset-0" style={{arcStart:arcStart(),arcSweep:arcSweep(),arcWidth:metrics().stroke,bgColor:accent()}}/>
    <Show when={percent()!==undefined}>
     <Text class={metrics().ring>=70?"absolute text-center text-lg font-bold":"absolute text-center text-base font-bold"}
      style={{insetL:0,insetT:(ringSize()-24)/2,width:ringSize(),lineHeight:24,textColor:ink()}}>{`${shown()}%`}</Text>
    </Show>
   </Show>
  </View>

  <Show when={layout().title.length>0}>
   <Text accessibilityHidden class="absolute text-center text-sm font-bold"
    style={{insetL:centered(layout().titleWidth),insetT:layout().tops.title,width:layout().titleWidth,lineHeight:CONTENT_TITLE_LINE,textColor:ink()}}>{layout().title.join("\n")}</Text>
  </Show>
  <Show when={failed()} fallback={
   <Text accessibilityHidden class="absolute text-center text-sm"
    style={{insetL:centered(layout().stageWidth),insetT:layout().tops.stage,width:layout().stageWidth,lineHeight:CONTENT_STAGE_LINE,textColor:`${ink()}cc`}}>{stageText()}</Text>}>
   <Text accessibilityHidden class="absolute text-center text-base font-bold"
    style={{insetL:centered(layout().stageWidth),insetT:layout().tops.stage,width:layout().stageWidth,lineHeight:CONTENT_FAILED_LINE,textColor:ink()}}>{stageText()}</Text>
  </Show>
  <Text accessibilityHidden class="absolute text-center text-xs"
   style={{insetL:centered(layout().hintWidth),insetT:layout().tops.hint,width:layout().hintWidth,lineHeight:CONTENT_HINT_LINE,textColor:`${ink()}${failed()?"a6":"80"}`}}>{layout().hint.join("\n")}</Text>

  <For each={actions()}>{(action,index)=>
   <View onPress={action.press} focusable accessibilityRole="button" accessibilityLabel={action.accessibilityLabel}
    class="absolute rounded-[9999] items-center justify-center active:scale-96"
    style={{insetL:centered(layout().buttons.total)+index()*(layout().buttons.width+CONTENT_ACTION_GAP),insetT:layout().tops.button,
     width:layout().buttons.width,height:metrics().button,
     bgColor:action.primary?accent():chrome().action,borderWidth:action.primary?0:1,borderColor:action.primary?"#00000000":chrome().border}}>
    <Text class="text-sm font-bold" style={{textColor:action.primary?(chrome().dark?"#000000":"#ffffff"):ink()}}>{action.label}</Text>
   </View>}
  </For>
 </View>;
}
