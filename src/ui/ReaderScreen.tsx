import {isRestrictedMediaUrl} from '../settings/teen-mode-policy.ts';
import {resolveUrl} from '../core/parser.ts';
import {browserOpenFailureMessage} from "../browser/open-failure.ts";
import {readerBodyState} from '../reader/body-state.ts';
import {NovelReadingMenu} from "./NovelReadingMenu.tsx";
import {openNovelChapterAfterSave,isNovelChapter,novelBookSource,novelNavigation,type NovelChapter} from "../reader/novel.ts";
import {traceServiceWork} from "@podjs/framework/service-trace";
import {restoredSignal,booleanState} from './route-activity.tsx';
import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('ReaderScreen');
import { openBrowserUrl } from "../browser/open.ts";
import { OriginalWebConfirm } from "./OriginalWebConfirm.tsx";
import { createGesture } from "@pocketjs/framework/gesture";
import {managedCache} from "../cache/host.ts";
import {prefetchInlineImages} from "../cache/prefetch.ts";
import {readerHeaderView} from "./reader-header-view";
import {clampReaderTitle,useReaderTitle} from "./reader-title.ts";
import {headerAlignment,headerTitleMaxWidth,listVerticalPadding} from "./responsive-layout.ts";
import {useReaderFonts} from "./reader-fonts.ts";
import {SystemTextLine} from "@podjs/framework/text";
import {systemTextOptions,requiresReaderSystemText} from "../reader/system-text.ts";
import type {SpeechHighlight} from "../reader/speech-highlight.ts";
import {titleHighlightRects,highlightCenter} from "../reader/speech-highlight-layout.ts";
import { readerChrome } from "../reader/chrome.ts";
import type { ReaderPreset } from "../reader/preset.ts";
import { requestReaderLayout } from "../reader/platform-layout.ts";
import {getDisplayMetrics,getFontMetrics,hasCapability,kv} from "@podjs/framework/watch";
import type {NativeBlockLayouts,ReaderRow} from "../reader/content-layout.ts";
import { createContentLayouter, presetContentFont, readerColor } from "../reader/content-layout.ts";
import {onFrame} from "@pocketjs/framework/lifecycle";
import {delay,hostOperation,textLayout} from "@podjs/framework/services";
import {roundTextShift} from "../reader/round-text.ts";
import {wrapFieldText} from "../reader/field-wrap.ts";
import {measuredLines} from "../reader/measured-text.ts";
import {AI_DISCLOSURE_UNAVAILABLE} from "../llm/ai-disclosure.ts";
import {roundRowMaxHeight} from "./round-rows.tsx";
import {rectInsideCircle} from "./safe-qr-layout.ts";
import {summaryDisplayText,summaryTokenUsageText,type SummaryState} from "../llm/summary.ts";
import {createMemo,createSignal,createEffect,onCleanup,For,Show} from "solid-js";
import {Image,Text,View,type NodeMirror} from "@pocketjs/framework/components";
import {getOps} from "@pocketjs/framework/host";
import {ReaderBody,progressiveReaderEnabled,type ReaderBodyHandle} from "./ReaderBody.tsx";
import {ContentDownloadingScreen} from "./ContentDownloadingScreen.tsx";
import {CONTENT_DOWNLOAD_FAILED,contentDownloadProgressSource,createContentDownloadSession,type ContentDownloadProgress} from "./content-downloading.ts";
import {ArticleSource} from "./ArticleSource.tsx";
import type {PositionedScrollEntry,ScrollEntry} from "./ScrollEntries.tsx";
import type {Article,AppServices} from "./service.ts";
import type {ContentBlock} from "../reader/content.ts";
import {contentFont} from "../reader/content-layout.ts";
import {isImportedContentUrl} from "../core/imported-content.ts";
import type {SpeechAnchor} from "../reader/speech-segments.ts";

function ReaderScreenImpl(props:{
 chapterEdge?:1|-1;preparingChapter?:boolean;onPrepareChapter?:(chapter:NovelChapter,step:1|-1)=>void;capturePageInput?:boolean;onCrossChapter?:(chapter:NovelChapter,step:1|-1,queued:number[])=>void;
 pageMode?:boolean;onPageMode?:(value:boolean)=>void;touchOrigin?:{left:number;top:number};onOpenChapter?:(article:Article)=>Promise<void>;onBackHandler?:(handler:(()=>boolean)|undefined)=>void;
 highlight?:SpeechHighlight;mediaCacheMode?:string;teenMode?:boolean;
 preset:ReaderPreset;article:Article;services:AppServices;width:number;height:number;fontSize:number;lineHeight:number;
 llmEnabled:boolean;llmAutoSummarize:boolean;llmPromptPreset:number;llmShowTokenUsage?:boolean;
 active:boolean;autoStart:boolean;keepAwake?:boolean;speed:number;pageSeconds?:number;favorite:boolean;speaking:boolean;busy:boolean;
 onFavorite:()=>void;onShare:()=>void;onSpeak:(article:Article)=>void;
 onSpeechControls:(article:Article,anchor?:SpeechAnchor)=>void;
 onMedia:(article:Article,block:Exclude<ContentBlock,{type:"text"}>)=>void;
 onControls:(handle:ReaderBodyHandle)=>void;onError:(message:string)=>void;ref:(handle:ReaderBodyHandle)=>void;
}){
 const chromeWidth=()=>props.pageMode&&getDisplayMetrics().shape==='round'?Math.floor((Math.min(props.width,props.height)-16)/Math.SQRT2)+28:props.width;
 const fonts=useReaderFonts();
 const novel=()=>isNovelChapter(props.article.link);
 const pageMode=()=>props.pageMode===true;
 const setPageMode=(value:boolean)=>props.onPageMode?.(value);
 const [novelMenu,setNovelMenu]=restoredSignal('saved','novel-menu-expanded',false,booleanState);
 const [moving,setMoving]=createSignal(false),[chapters,setChapters]=createSignal<NovelChapter[]>([]),[switching,setSwitching]=createSignal(false);
 props.onBackHandler?.(()=>{if(!novelMenu())return false;setNovelMenu(false);return true;});
 onCleanup(()=>props.onBackHandler?.(undefined));
 createEffect(()=>{
  const source=novelBookSource(props.article.link);let cancelled=false;setChapters([]);
  if(novel()&&source&&props.services.listNovelChapters)void props.services.listNovelChapters(source,props.article.id).then(value=>{if(!cancelled)setChapters(value);}).catch(error=>{if(!cancelled)props.onError(String(error));});
  onCleanup(()=>{cancelled=true;});
 });
 const navigation=()=>novelNavigation(chapters(),props.article.id);
 const openChapter=async(chapter:NovelChapter|undefined)=>{
  const reader=handle();if(!chapter||!reader||reader.ready?.()===false||switching()||!props.onOpenChapter)return;
  setSwitching(true);
  try{await openNovelChapterAfterSave(reader,chapter,value=>props.onOpenChapter!(value),()=>props.active);}catch(error){props.onError(String(error));}finally{setSwitching(false);}
 };

 const [webWarning,setWebWarning]=createSignal(false);
 const chrome=createMemo(()=>readerChrome(props.preset));
 const [handle,setHandle]=createSignal<ReaderBodyHandle>();
 const [summary,setSummary]=createSignal<SummaryState>({status:"idle",text:""});
 const [offlineMedia,setOfflineMedia]=createSignal<Record<string,string>>(props.article.offlineMedia??{});
 const [offlineFailures,setOfflineFailures]=createSignal(props.article.offlineMediaFailures??0);
 const [retryingOffline,setRetryingOffline]=createSignal(false);
 const retryOffline=async()=>{
  if(retryingOffline()||!props.services.retryOfflineMedia)return;
  setRetryingOffline(true);
  try{const result=await props.services.retryOfflineMedia(props.article.id);setOfflineMedia(result.available);setOfflineFailures(result.failed);}
  catch(error){props.onError(String(error));}
  finally{setRetryingOffline(false);}
 };
 const [expanded,setExpanded]=restoredSignal('saved','reader-summary-expanded',false,booleanState),[rotation,setRotation]=createSignal(0);
 const loading=()=>summary().status==="waiting"||summary().status==="generating";
 const session=props.services.createSummary(props.article.id,()=>props.llmPromptPreset,state=>{setSummary(state);if(state.status==="error"&&state.error)void hostOperation("ui.toast",{message:state.error}).result.catch(()=>props.onError(state.error!));});
 let disposed=false,autoRequested=false;
 createEffect(()=>{if(novel()||!props.llmEnabled||!props.llmAutoSummarize||autoRequested)return;void props.services.hasSummaryAccount().then(ready=>{if(!disposed&&ready&&props.llmEnabled&&props.llmAutoSummarize&&!autoRequested){autoRequested=true;setExpanded(true);void session.start();}}).catch(props.onError);});
 onCleanup(()=>{disposed=true;session.dispose();});
 const animatingSummary = () => props.active && loading();
 onFrame(() => { if (animatingSummary()) setRotation((Date.now() % 1200) / 1200 * 360); }, animatingSummary);
 const toggleSummary=()=>{setExpanded(value=>!value);if(expanded()&&(summary().status==="idle"||summary().status==="error"))void session.start();};
 const [disclosure,setDisclosure]=createSignal(AI_DISCLOSURE_UNAVAILABLE);
 createEffect(()=>{
  if(novel()||!props.llmEnabled||!expanded())return;
  let current=true;
  void props.services.loadAiDisclosure?.().then(text=>{if(current)setDisclosure(text);}).catch(()=>{});
  onCleanup(()=>{current=false;});
 });
 const disclosureLineHeight=14;
 const disclosureEntries=createMemo<ScrollEntry[]>(()=>{
  // Match the header's visibility guard before measuring hidden text.
  if(novel()||!props.llmEnabled||!expanded())return [];
  const round=getDisplayMetrics().shape==='round';
  const diameter=Math.min(props.width,props.height);
  const safeSide=Math.floor((diameter-16)/Math.SQRT2);
  const contentWidth=chromeWidth()-28;
  const safeWidth=pageMode()?safeSide:Math.floor(diameter*.75);
  const width=Math.max(1,Math.min(contentWidth-8,round?safeWidth:contentWidth));
  const lines=wrapFieldText(disclosure(),width,text=>getOps().measureText(text,0));
  const maxHeight=round?Math.min(safeSide,roundRowMaxHeight(width)):props.height-28;
  const maxLines=Math.max(1,Math.floor(maxHeight/disclosureLineHeight));
  const entries:ScrollEntry[]=[];
  for(let start=0;start<lines.length;start+=maxLines){
   const chunk=lines.slice(start,start+maxLines);
   const height=chunk.length*disclosureLineHeight;
   const left=(contentWidth-width)/2;
   const visible=(row?:()=>ScrollEntry)=>{
    if(!round||!row)return true; // Paged headers are centered inside the safe square.
    const top=(row() as PositionedScrollEntry).top-(handle()?.scroller.offset()??0);
    return rectInsideCircle({x:(props.width-width)/2,y:top,width,height},
     {cx:props.width/2,cy:props.height/2,radius:diameter/2});
   };
   entries.push({height,render:row=><Show when={visible(row)}>
    <Text class="absolute text-center text-xs leading-[14]" style={{insetL:left,insetT:0,width,height,textColor:`${chrome().content.slice(0,7)}b8`}}>{chunk.join("\n")}</Text>
   </Show>});
  }
  return entries;
 });
 const summaryText=()=>summaryDisplayText(summary());
 const summaryLines=createMemo(()=>!novel()&&props.llmEnabled&&expanded()?measuredLines(summaryText(),chromeWidth()-36,text=>getOps().measureText(text,1)):[]);
 const fitRoundText=()=>expanded()&&props.llmEnabled&&!novel()&&!pageMode()&&getDisplayMetrics().shape==="round";
 const summaryBody:ScrollEntry={
  get height(){return summaryLines().length*17;},
  render:row=><View onPress={()=>{if(summary().status==="error")void session.start();}} focusable={summary().status==="error"} class="absolute inset-0">
   <For each={summaryLines()}>{(line,index)=>{
    const width=createMemo(()=>getOps().measureText(line,1));
    const shift=createMemo(()=>{
     if(!fitRoundText()||!row)return 0;
     const top=(row() as PositionedScrollEntry).top+index()*17-(handle()?.scroller.offset()??0);
     return roundTextShift(props.width,props.height,top,17,18,width());
    });
    return <Text class="absolute left-[4] right-[4] text-sm leading-[17]" accessibilityHidden={shift()===undefined}
     style={{insetT:index()*17,height:17,translateX:shift()??0,opacity:shift()===undefined?0:1,textColor:summary().status==="error"?"#ff8a80":`${chrome().content.slice(0,7)}eb`}}>{line}</Text>;
   }}</For>
  </View>,
 };
 const tokenUsageLines=createMemo(()=>{const text=summaryTokenUsageText(summary(),props.llmShowTokenUsage??false);return text?measuredLines(text,chromeWidth()-60,value=>getOps().measureText(value,0)):[];});
 const summaryIcon=(size:number)=>loading()?<Image src={chrome().dark?"../assets/icons/ai-loading.svg":"../assets/icons/ai-loading-light.svg"} style={{width:size,height:size,rotate:rotation()}}/>:<Image src={chrome().dark?"../assets/icons/ai-summary.svg":"../assets/icons/ai-summary-light.svg"} style={{width:size,height:size}}/>;
 const spacer=(height:number):ScrollEntry=>({height,render:()=>null});
 const titleFont=()=>presetContentFont(props.preset,"title");
 const bodyFont=createMemo(()=>presetContentFont(props.preset,"body"));
 const imported=()=>isImportedContentUrl(props.article.link);
 const [reloaded,setReloaded]=createSignal<Article>(),[bodyRetryFailed,setBodyRetryFailed]=createSignal(false);
 // A body still in the cloud keeps polling while this page is visible; a failed one waits for 重新下载.
 const progressSource=contentDownloadProgressSource(props.services);
 const bodyDownload=createContentDownloadSession<Article>({
  title:props.article.title,timer:delay,alive:()=>!disposed&&props.active,
  load:()=>props.services.getArticle(props.article.id),
  state:next=>readerBodyState(next)??"ready",
  subscribe:progressSource&&(listener=>progressSource(props.article.id,listener)),
  onReady:next=>{setReloaded(next);setBodyRetryFailed(false);},
 });
 onCleanup(()=>bodyDownload.cancel());
 return <ArticleSource article={reloaded()??props.article} services={props.services}>{(article,source)=>{
  const blocks=createMemo<ContentBlock[]>(()=>{
   const current=article();
   const content=current.contentBlocks??[{type:"text",text:current.content,style:"body"}];
   if(!props.teenMode)return content;
   return content.filter(block=>block.type==="text"||!isRestrictedMediaUrl(resolveUrl(block.url,current.link)??block.url));
  });
  const originalRestricted=()=>props.teenMode&&isRestrictedMediaUrl(article().link);
  let originalGesture:ReturnType<typeof createGesture>|undefined;
  const bindOriginalButton=(node:NodeMirror)=>createEffect(()=>{
   // Only a mounted, visible action should own long press. The effect is
   // cleaned up on hide, including while the detached controls are cached.
   if(!showActions())return;
   originalGesture?.dispose();
   originalGesture=createGesture({region:{node:()=>props.active&&!webWarning()?node:undefined},onTap:()=>source.toggle(),onLongPress:()=>{handle()?.pause();setWebWarning(true);}});
  });
  onCleanup(()=>originalGesture?.dispose());
  createEffect(()=>{
   if(!props.active||article().importedText)return;
   const task=prefetchInlineImages(managedCache,blocks(),article().link,props.mediaCacheMode??'前 4 项');
   onCleanup(()=>task.cancel());
  });
  const displayTitle=()=>clampReaderTitle(props.article.title);
  const title=useReaderTitle(displayTitle,()=>chromeWidth()-28,()=>props.preset,fonts);
  const titleBlock=createMemo<ContentBlock>(()=>({type:"text",text:title().join("\n"),style:"title"}));
  const [nativeTitle,setNativeTitle]=createSignal<NativeBlockLayouts>(new Map());
  const layOutTitle=createContentLayouter((text,slot)=>getOps().measureText(text,slot),undefined,getFontMetrics);
  createEffect(()=>{
    const metrics=getDisplayMetrics();
    const block=titleBlock(),width=headerTitleMaxWidth(chromeWidth()-28,metrics),size=props.fontSize,preset=props.preset;
    setNativeTitle(new Map());
    if(!hasCapability("text.layout"))return;
    const task=requestReaderLayout([block],width,size,metrics.physicalWidth/metrics.logicalWidth,preset,args=>{args.align=headerAlignment(metrics).textAlign;return textLayout.layout(args);},setNativeTitle,error=>logConsole.warn("Reader title layout",String(error)),fonts());
    onCleanup(()=>task.cancel());
  });
  const titleLayout=createMemo(()=>layOutTitle([titleBlock()],chromeWidth()-28,props.fontSize,{},props.preset,nativeTitle()));
  const [titleCarets,setTitleCarets]=createSignal<ReadonlyMap<ReaderRow,readonly number[]>>(new Map());
  const titleRows=createMemo(()=>titleLayout().rows.filter(row=>row.kind==="text"));
  const speechArticle=()=>({...article(),useOriginalContent:source.enabled()});
  const activeHighlight=()=>props.highlight?.articleId===props.article.id&&(imported()||props.highlight.useOriginalContent===source.enabled())?props.highlight:undefined;
  const titleRects=createMemo(()=>{
   const highlight=activeHighlight();
   if(!highlight?.isTitle)return [];
   const rows=titleRows();
   return titleHighlightRects(displayTitle(),rows.map(row=>row.text),highlight,chromeWidth()-28,titleFont(),
    (text,slot)=>getOps().measureText(text,slot),rows,rows.map(row=>titleCarets().get(row)));
  });
  const highlightColor=()=>readerColor(props.preset.accentColorArgb).slice(0,7)+(chrome().dark?"57":"38");
  const actionsHeight = 38;
  const summarySize = () => props.llmEnabled ? 32 : 0;
  const actionGap = 4;
  const chromeContentWidth = () => chromeWidth() - 28;
  // The circle and the header are fixed during a scroll. Only the chord
  // intersecting the moving action row changes with the scroll offset.
  const actionGeometry = createMemo(() => {
    const limit = chromeContentWidth();
    if (getDisplayMetrics().shape !== "round" || pageMode()) return { limit };
    const radius = Math.min(props.width, props.height) / 2 - 4;
    return { limit, top: 28 + titleLayout().height, mid: props.height / 2, radiusSquared: radius * radius };
  });
  const actionWidth = createMemo(() => {
    const geometry = actionGeometry();
    if (geometry.top === undefined) return geometry.limit;
    const top = geometry.top - (handle()?.scroller.offset() ?? 0);
    const distance = Math.max(Math.abs(top - geometry.mid), Math.abs(top + actionsHeight - geometry.mid));
    return Math.floor(Math.min(geometry.limit, 2 * Math.sqrt(Math.max(0, geometry.radiusSquared - distance * distance))));
  });
  const rawPillWidth = () => (actionWidth() - summarySize() - (props.llmEnabled ? 2 * actionGap : actionGap)) / 2;
  const showActions=createMemo(()=>rawPillWidth()>=32);
  // Detached text must never acquire a negative width or scale.
  const pillWidth=createMemo(()=>Math.max(32,rawPillWidth()));
  const originalLabel = () => source.enabled() ? "阅读RSS" : "阅读原文";
  const pill = (label: () => string, right: boolean, press: () => void) => {
    const labelWidth = createMemo(() => Math.max(1, getOps().measureText(label(), bodyFont().fontSlot)));
    const labelStyle = () => {
      const font = bodyFont(), width = pillWidth();
      const scale = Math.min(Math.min(1, 16 / props.fontSize) * font.scale, (width - 8) / labelWidth());
      const lineHeight = Math.min(16, 19 * scale);
      return {
        insetL:0, insetT:(actionsHeight - lineHeight) / 2, width:width / scale,
        fontSlot:font.fontSlot, scale, originX:-.5, originY:-.5,
        lineHeight:lineHeight / scale, textColor:right ? chrome().active : chrome().content,
      };
    };
    return <View ref={node=>{if(!right)bindOriginalButton(node);}} onPress={press} focusable
      accessibilityRole="button" accessibilityLabel={label()}
      class="absolute rounded-[20] active:scale-96"
      style={{ ...(right ? { insetR:0 } : { insetL:0 }), width:pillWidth(), height:actionsHeight,
        bgColor:right ? chrome().activeAction : chrome().action, borderWidth:chrome().dark ? 0 : 1,
        borderColor:right ? chrome().activeBorder : chrome().border }}>
      <Text class="absolute text-center" accessibilityHidden style={labelStyle()}>{label()}</Text>
    </View>;
  };
  const actionRow: ScrollEntry = {
    height: actionsHeight,
    render: () => {
     const draw=()=> <View class="absolute"
      style={{ insetL:(chromeContentWidth() - actionWidth()) / 2, width:actionWidth(), height:actionsHeight }}>
      {!imported() && !originalRestricted() && source.canRead() ? pill(originalLabel, false, source.toggle) : null}
      {props.llmEnabled ? <View onPress={toggleSummary} focusable
        class="absolute rounded-[16] items-center justify-center active:scale-96"
        style={{ insetL:(actionWidth() - summarySize()) / 2, insetT:(actionsHeight - summarySize()) / 2,
          width:summarySize(), height:summarySize(),
          bgColor:expanded() ? chrome().summaryAction : chrome().action,
          borderWidth:chrome().dark ? 0 : 1, borderColor:chrome().border }}>{summaryIcon(loading() ? 18 : 26)}</View> : null}
      {!imported() ? pill(() => "大声朗读", true, () => { handle()?.pause(); props.onSpeak(speechArticle()); }) : null}
    </View>;
     const view=props.pageMode?draw:readerHeaderView(draw);
     return <Show when={showActions()}>{visible=>visible()&&view()}</Show>;
    },
  };
  const titleHeader=createMemo<ScrollEntry[]>(()=>{
    const align=headerAlignment();
    const entry:ScrollEntry={height:titleLayout().height,render:()=> <View onPress={()=>handle()?.tap()} class="absolute inset-0">{titleRects().map(rect=><View debugName="SpeechTitleHighlight" class="absolute" style={{insetL:rect.left,insetT:rect.top,width:rect.width,height:rect.height,bgColor:highlightColor()}}/>)}{titleRows().map(row=><View class="absolute left-[0] right-[0]" style={{insetT:row.top,height:row.lineHeight}}>{requiresReaderSystemText(row.text,props.preset,"title")&&hasCapability("text.raster")?<SystemTextLine pixelScale={getDisplayMetrics().physicalWidth/getDisplayMetrics().logicalWidth} options={systemTextOptions({...row,textAlign:align.numericAlign},"title",props.fontSize,chromeWidth()-28,getDisplayMetrics().physicalWidth/getDisplayMetrics().logicalWidth,props.preset,getFontMetrics(row.fontSlot),fonts())} onCarets={positions=>setTitleCarets(previous=>{const next=new Map(previous);if(positions)next.set(row,positions);else next.delete(row);return next;})} fallback={<Text class={align.round ? "absolute text-center text-lg font-bold" : "absolute text-left text-lg font-bold"} style={{insetL:0,insetT:row.textOffsetY??0,width:(chromeWidth()-28)/row.scale,fontSlot:row.fontSlot,scale:row.scale,originX:-.5,originY:-.5,lineHeight:row.lineHeight/row.scale,textColor:row.color}}>{row.text}</Text>}/>:<Text class={align.round ? "absolute text-center text-lg font-bold" : "absolute text-left text-lg font-bold"} style={{insetL:0,insetT:row.textOffsetY??0,width:(chromeWidth()-28)/row.scale,fontSlot:row.fontSlot,scale:row.scale,originX:-.5,originY:-.5,lineHeight:row.lineHeight/row.scale,textColor:row.color}}>{row.text}</Text>}</View>)}</View>};
    return props.pageMode?titleRows().map(row=>({height:row.height,render:()=> <View class="absolute inset-0 overflow-hidden"><View class="absolute left-[0] right-[0]" style={{insetT:-row.top,height:entry.height}}>{entry.render()}</View></View>})):[{...entry,render:entry.height<=props.height?readerHeaderView(entry.render):entry.render}];
  });
  const header=createMemo<ScrollEntry[]>(()=>[
   spacer(listVerticalPadding(22,10)),
   ...titleHeader(),
   ...(!novel()&&(!imported()||props.llmEnabled)?[spacer(6),actionRow]:[]),
   ...(!novel()&&props.llmEnabled&&expanded()?[
    spacer(6),
    {height:20,render:()=> <View class="absolute inset-0"><View class="absolute left-[4] top-[0] h-[14] w-[14] items-center justify-center">{summaryIcon(14)}</View><Text class="absolute left-[24] top-[0] text-xs leading-[14]" style={{textColor:chrome().active}}>AI 总结</Text></View>},
    ...disclosureEntries(),
    spacer(4),
    {...summaryBody},
    ...(tokenUsageLines().length?[spacer(6),{height:36+tokenUsageLines().length*14,render:()=> <View class="absolute inset-0 rounded-[10]" style={{bgColor:chrome().action}}><Text class="absolute left-[12] right-[12] top-[8] text-xs leading-[14]" style={{textColor:`${chrome().content.slice(0,7)}b8`}}>Token 用量</Text><Text class="absolute left-[12] right-[12] top-[26] text-xs leading-[14]" style={{textColor:`${chrome().content.slice(0,7)}b8`}}>{tokenUsageLines().join("\n")}</Text></View>}]:[])]:[]),
   ...(source.notice()?[{height:40,render:()=> <Text class="absolute inset-0 text-xs leading-[16] text-[#aaa]">{source.notice()}</Text>}]:[]),
   ...(offlineFailures()||retryingOffline()?[{height:34,render:()=> <View onPress={()=>void retryOffline()} focusable={!retryingOffline()} class="absolute inset-0 items-center justify-center"><Text class="text-xs text-[#ffb88c]">{retryingOffline()?"重试中...":"离线媒体下载失败，点此重试"}</Text></View>}]:[]),spacer(6)
  ]);
  const footer=createMemo<ScrollEntry[]>(()=>[
   ...(novel()&&navigation()?[spacer(8),{height:42,render:()=> <View class="absolute inset-0">{[{chapter:navigation()?.previous,label:navigation()?.previous?'上一章':'已是首章'},{chapter:navigation()?.next,label:navigation()?.next?'下一章':'已是末章'}].map((item,index)=><View focusable={!!item.chapter&&!switching()} accessibilityRole="button" accessibilityLabel={item.label} onPress={()=>void openChapter(item.chapter)} class="absolute top-[0] h-[40] rounded-[20] items-center justify-center active:scale-96" style={{insetL:index*(chromeWidth()-28)/2,width:(chromeWidth()-28)/2-3,bgColor:chrome().action,opacity:item.chapter&&!switching()?1:.45}}><Text class="text-sm" style={{textColor:chrome().content}}>{item.label}</Text></View>)}</View>}]:[]),
   spacer(15),{height:32,render:()=> <View class="absolute top-[0] h-[32]" style={{insetL:(chromeWidth()-28-120)/2,width:120}}>
    <View onPress={()=>{if(!props.busy)props.onFavorite();}} focusable class="absolute left-[0] top-[0] w-[32] h-[32] rounded-[16] items-center justify-center active:scale-96" style={{bgColor:props.favorite?chrome().activeAction:chrome().action,borderWidth:chrome().dark?0:1,borderColor:props.favorite?chrome().activeBorder:chrome().border}}><Image src={props.favorite?(chrome().dark?"../assets/icons/star-active.svg":"../assets/icons/star-active-light.svg"):(chrome().dark?"../assets/icons/star.svg":"../assets/icons/star-light.svg")} class="w-[20] h-[20]"/></View>
    <View onPress={()=>{handle()?.pause();props.onShare();}} focusable class="absolute left-[44] top-[0] w-[32] h-[32] rounded-[16] items-center justify-center active:scale-96" style={{bgColor:chrome().action,borderWidth:chrome().dark?0:1,borderColor:chrome().border}}><Image src={chrome().dark?"../assets/icons/share.svg":"../assets/icons/share-light.svg"} class="w-[20] h-[20]"/></View>
    <View onPress={()=>{const value=handle();if(value)value.setPlaying(!value.playing());}} focusable class="absolute left-[88] top-[0] w-[32] h-[32] rounded-[16] items-center justify-center active:scale-96" style={{bgColor:chrome().action,borderWidth:chrome().dark?0:1,borderColor:chrome().border}}><Image src={handle()?.playing()?(chrome().dark?"../assets/icons/reader-pause.svg":"../assets/icons/reader-pause-light.svg"):(chrome().dark?"../assets/icons/reader-play.svg":"../assets/icons/reader-play-light.svg")} class="w-[20] h-[20]"/></View>
   </View>},spacer(15)
  ]);
  const rasterHeader=(page:import("../reader/pagination").BookPage,scale:number)=>{
   if(!novel()||!page.controls?.length||source.notice()||offlineFailures()||retryingOffline())return;
   const rows=titleRows(),safe=chromeWidth()-28;
   const lines=[];
   let top=(props.height-page.controls.reduce((sum,part)=>sum+part.height,0))/2;
   for(const part of page.controls){
    const row=rows[part.index-1];
    if(row){
     if(part.offset!==0||part.height!==row.height||!requiresReaderSystemText(row.text,props.preset,"title"))return;
     lines.push({...systemTextOptions({...row,textAlign:1},"title",props.fontSize,safe,scale,props.preset,getFontMetrics(row.fontSlot),fonts()),
      x:(props.width-safe)/2*scale,y:top*scale});
    }
    top+=part.height;
   }
   return lines.length?lines:undefined;
  };
  const bodyState=()=>bodyRetryFailed()?'failed':readerBodyState(article());
  createEffect(()=>{if(bodyState()==='restoring'&&props.active&&!bodyDownload.running()&&bodyDownload.progress().stage!=='error')bodyDownload.start();});
  const bodyProgress=():ContentDownloadProgress=>bodyDownload.running()||bodyDownload.progress().stage==='error'?bodyDownload.progress()
   :bodyState()==='failed'?{stage:'error',message:CONTENT_DOWNLOAD_FAILED}:{stage:'body'};
  return <><Show when={!bodyState()} fallback={<ContentDownloadingScreen preset={props.preset} width={props.width} height={props.height} title={props.article.title} progress={bodyProgress()} active={props.active} onRetry={()=>bodyDownload.retry()}/>}><ReaderBody rasterHeader={rasterHeader} previousChapter={navigation()?.previous?.id} nextChapter={navigation()?.next?.id} preparingChapter={props.preparingChapter} onApproachChapter={step=>{
    const chapter=step<0?navigation()?.previous:navigation()?.next;
    if(chapter)props.onPrepareChapter?.(chapter,step);
   }} chapterEdge={props.chapterEdge} capturePageInput={props.capturePageInput} onChapterEdge={(step,queued)=>{
    const chapter=step<0?navigation()?.previous:navigation()?.next;
    if(chapter)props.onCrossChapter?.(chapter,step,queued);
   }} progressivePagination={novel()||!!article().importedText} pageMode={pageMode()} fitRoundText={fitRoundText()} touchOrigin={props.touchOrigin} onMoving={setMoving} progressStore={props.services.readingProgress} syncV3ReadingProgress={props.services.syncV3ReadingProgress} imported={article().importedText&&props.services.loadImportedTextChunk?{handle:article().importedText!,read:index=>props.services.loadImportedTextChunk!(article().importedText!,index)}:undefined} highlight={activeHighlight()} speechPlaying={props.speaking} speechTitleCenter={titleRects().length?22+highlightCenter(titleRects())!:undefined} highlightColor={highlightColor()} onSpeechControls={anchor=>props.onSpeechControls(speechArticle(),anchor)} preset={props.preset} articleId={props.article.id} text={article().content} blocks={blocks()} offlineMedia={offlineMedia()} baseUrl={article().link} width={props.width} height={props.height} top={0} fontSize={props.fontSize} lineHeight={props.lineHeight} active={props.active&&!webWarning()&&!novelMenu()} autoStart={props.autoStart} keepAwake={props.keepAwake} speed={props.speed} pageSeconds={props.pageSeconds} header={header()} footer={footer()} onMedia={block=>props.onMedia({...article(),offlineMedia:offlineMedia()},block)} onControls={props.onControls} onImportedError={()=>{setHandle(undefined);setBodyRetryFailed(true);}} onError={props.onError} ref={value=>{setHandle(value);props.ref(value);}}/></Show><Show when={novel()}><NovelReadingMenu width={props.width} height={props.height} active={props.active} expanded={novelMenu()} moving={moving()} pageMode={pageMode()} preset={props.preset} onExpanded={value=>{handle()?.pause();setNovelMenu(value);}} onMode={value=>{setPageMode(value);if(value)void hostOperation("ui.toast",{message:"轻点左侧上一页，轻点右侧下一页"}).result.catch(()=>{});}} onSpeak={()=>props.onSpeechControls(speechArticle())}/></Show><Show when={webWarning()}><OriginalWebConfirm width={props.width} height={props.height} onCancel={()=>setWebWarning(false)} onConfirm={()=>{setWebWarning(false);void openBrowserUrl(props.article.link??"","article",props.preset).catch(error=>props.onError(browserOpenFailureMessage(error)));}}/></Show></>;
 }}</ArticleSource>;
}

export function ReaderScreen(props:Parameters<typeof ReaderScreenImpl>[0]) {
 const mount=()=>traceServiceWork("reader.ReaderScreen",()=>ReaderScreenImpl(props));
 if(!props.pageMode||!(isNovelChapter(props.article.link)||props.article.importedText)||!progressiveReaderEnabled())return mount();
 // Let navigation publish its surface before the reader creates its controls.
 const [ready,setReady]=createSignal(false);
 const timer=delay(1);
 void timer.result.then(()=>setReady(true),()=>{});
 onCleanup(()=>timer.cancel());
 return <Show when={ready()}>{(_ready)=>mount()}</Show>;
}
