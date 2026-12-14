import {OfflineBadge, OFFLINE_BADGE_SPACE} from "./OfflineBadge.tsx";
import {DeleteConfirmDialog} from "./DeleteConfirmDialog.tsx";
import {isDeletableLocalContentChannel} from "../core/imported-content.ts";
import {shareActionEnabled} from "../sharing/policy.ts";
import { getOps } from "@pocketjs/framework/host";
import { RemoteImage } from "./RemoteImage.tsx";
import { measuredLines, watchTitleLines } from "../reader/measured-text.ts";
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Image, Text, View } from "@pocketjs/framework/components";
import type { Scroller } from "@pocketjs/framework/kinetics";
import { ScrollEntries, type ScrollEntry, type IndexedScrollEntries } from "./ScrollEntries.tsx";
import { SwipeCard } from "./SwipeCard.tsx";
import { headerAlignment, headerOffsetX, headerTitleMaxWidth, listVerticalPadding, responsivePillWidth } from "./responsive-layout.ts";
import {createFeedCardLayouts, type FeedCardGeometry} from "./feed-card-layout.ts";
import {createFontGeometryRevision} from "@podjs/framework/font-geometry";
import {onMemoryTrim} from "@podjs/framework/memory";
import {delay} from "@podjs/framework/services";
import {hasCapability} from "@podjs/framework/watch";
import type { Article } from "./service.ts";

const fontSlot=(size:number)=>size===21?23:size===14?1:size===9?19:size===12?0:20;
const measureFor=(size:number)=>(text:string)=>getOps().measureText(text,fontSlot(size));
/** Native EmptyStateCard: 14dp surface card, titleLarge 21/26 + bodySmall 12/14 subtitle. */
export function feedEmptyStateEntry(title:string,subtitle:string,width:number):ScrollEntry {
  const wrapped=measuredLines(subtitle,width-36-24,measureFor(12));
  return {height:10+26+4+wrapped.length*14+10,render:()=> <View class="absolute inset-0 rounded-[14] bg-[#1c1f21]">
    <Text class="absolute left-[12] right-[12] top-[10] text-[21px] leading-[26] text-[#f5f5f5]">{title}</Text>
    <Text class="absolute left-[12] right-[12] top-[40] text-xs leading-[14] text-[#b6b6b6]">{wrapped.join("\n")}</Text>
  </View>};
}
/** Native FeedPillButton: 17sp, 9dp horizontal padding, 44dp tall surfaceVariant pill; 0.5 alpha disabled. */
export function feedPillEntry(label:string,width:number,onPress?:()=>void,prominent=false):ScrollEntry {
  return {height:52,render:()=>{
    const buttonWidth=Math.min(width-44,getOps().measureText(label,22)+18);
    return <View class="absolute inset-0"><View onPress={onPress} focusable={!!onPress} accessibilityRole="button" accessibilityLabel={label} class={prominent?"absolute top-[4] h-[44] rounded-[47] bg-[#fe2c55] items-center justify-center active:scale-96":"absolute top-[4] h-[44] rounded-[47] bg-[#23272a] items-center justify-center active:scale-96"} style={{insetL:(width-36-buttonWidth)/2,width:buttonWidth,opacity:onPress?1:.5}}>
      <Text class={prominent?"text-[17px] leading-[21] font-bold text-white":"text-[17px] leading-[21] text-[#f5f5f5]"}>{label}</Text>
    </View></View>;
  }};
}
export function RssFeedScreen(props:{width:number;height:number;title:string;active?:boolean;originalEnabled?:boolean;readOnly?:boolean;onOriginalPaused?:(paused:boolean)=>void;onOriginalContents?:(ids:string[])=>void;onPrepareVisible?:(items:Article[])=>void|(()=>void);onInfo?:()=>void;items:Article[];refreshing:boolean;loadingMore:boolean;canNext:boolean;onOpen:(article:Article)=>void;onActions:(article:Article)=>void;onFavorite:(article:Article)=>void;onWatchLater:(article:Article)=>void;onRefresh:()=>void;onNext:()=>void;leading?:ScrollEntry[];empty?:ScrollEntry[];onBrowseReady?:(ready:()=>boolean)=>void;ref?:(value:{scroller:Scroller})=>void}) {
  const requested=new Set<string>();
  const [openSwipeId,setOpenSwipeId]=createSignal<string|null>(null);
  const [scrolling,setScrolling]=createSignal(false);
  props.onBrowseReady?.(()=>!openSwipeId());
  createEffect(()=>{const id=openSwipeId();if(id&&!props.items.some(item=>item.id===id))setOpenSwipeId(null);});
  let lastAutoLoadCount=-1;
  let afterScroll=false;
  const [settled,setSettled]=createSignal<{items:Article[];visible:Article[]}>();
  createEffect(()=>{
    const range=settled();
    if(!range||scrolling()||props.active===false||range.items!==props.items||!range.visible.length)return;
    const prepare=props.onPrepareVisible;
    if(!prepare)return;
    // The first viewport can start immediately. Between swipes wait for
    // a quiet interval before opening SQLite or launching the rasterizer.
    let cancelled=false,stop:(()=>void)|undefined;
    const start=()=>{
      if(cancelled)return;
      afterScroll=false;
      const dispose=prepare(range.visible);
      // Some service adapters supply an async no-op for unknown operations.
      if(typeof dispose==='function')stop=dispose;
    };
    const timer=afterScroll&&hasCapability('runtime.timer')?delay(220):undefined;
    onCleanup(()=>{cancelled=true;timer?.cancel();stop?.();});
    if(timer)void timer.result.then(start,()=>{});
    else start();
  });
  function requestVisible(first:number,last:number) {
    const start=entries().length;
    const visible=props.items.slice(Math.max(0,first-start),Math.max(0,last+1-start));
    if(props.onPrepareVisible)setSettled({items:props.items,visible});
    if(!props.originalEnabled||!props.onOriginalContents)return;
    const ids=visible.filter(a=>!requested.has(a.id)).map(a=>a.id);
    if(!ids.length)return;ids.forEach(id=>requested.add(id));props.onOriginalContents(ids);
  }
  // Native FeedHeader formats "$title ⓘ" when the title opens channel info.
  // Native hint: bold #BDBDBD "ⓘ" at 19sp: 16dp circle, ~2.5dp after the text (measured on OWW242).
  const INFO_ADVANCE=18.5,INFO_BOX=19.2;
  // watchTitleLines drops spaces in CJK titles, so the hint is measured as its own unit ("ⓘ" = space + icon).
  const titleMeasure=(text:string)=>text.endsWith("ⓘ")?measureFor(21)(text.slice(0,-1).trimEnd())+INFO_ADVANCE:measureFor(21)(text);
  const align = headerAlignment();
  const fontRevision=createFontGeometryRevision([1,19,23]);
  const header=createMemo(()=>{
    fontRevision();
    const contentWidth = props.width - 36;
    const maxW = headerTitleMaxWidth(contentWidth);
    const preferredW = align.round ? Math.min(150, maxW) : maxW;
    return watchTitleLines(props.onInfo?`${props.title}ⓘ`:props.title,contentWidth,titleMeasure,preferredW,maxW,props.onInfo?"ⓘ":undefined,2);
  });
  const headerText=(line:string)=>line.endsWith("ⓘ")?line.slice(0,-1).trimEnd():line;
  const entries=createMemo<ScrollEntry[]>(()=>[
    {key:"feed-header",retain:true,height:18+header().length*27+16,render:()=> <View onPress={()=>{if(openSwipeId())setOpenSwipeId(null);else props.onInfo?.();}} focusable={!!props.onInfo} class={align.round ? "absolute inset-0 items-center" : "absolute inset-0 items-start"}><For each={header()}>{(line,index)=>{const text=headerText(line),icon=line.endsWith("ⓘ"),textWidth=()=>measureFor(21)(text),width=()=>textWidth()+(icon?INFO_ADVANCE:0),left=()=>headerOffsetX(props.width-36,width());
        return icon?<><Text class="absolute top-[0] text-[21px] leading-[27] text-[#f5f5f5]" style={{insetL:left(),insetT:9.5+index()*27}}>{text}</Text><Image src="../assets/icons/info-hint.svg" class="absolute w-[18.6] h-[18.6]" style={{insetL:left()+textWidth()-0.6,insetT:9.5+index()*27+4.65}}/></>
          :<Text class={align.round ? "absolute left-[0] right-[0] text-[21px] leading-[27] text-center text-[#f5f5f5]" : "absolute left-[0] right-[0] text-[21px] leading-[27] text-left text-[#f5f5f5]"} style={{insetT:9.5+index()*27}}>{text}</Text>;}}</For><Text class={align.round ? "absolute left-[0] right-[0] text-[9px] leading-[12] text-center text-[#b6b6b6]" : "absolute left-[0] right-[0] text-[9px] leading-[12] text-left text-[#b6b6b6]"} style={{insetT:11+header().length*27}}>{props.refreshing?"正在刷新中...":"下拉刷新"}</Text></View>},
    ...(props.leading??[]),
  ]);
  type ArticleRowData = {article: Article; geometry: FeedCardGeometry; imageUrl: Article["imageUrl"]};
  const articleGeometry=createFeedCardLayouts(measureFor,fontSlot);
  const articleGap=8;
  const articleScope={};
  onCleanup(onMemoryTrim(4,level=>{if(level>0)articleGeometry.clear();}));
  const articles=createMemo<IndexedScrollEntries>(previous=>{
    const width=props.width-36, font=fontRevision();
    const unreadIndent=articleGeometry.unreadIndent();
    const indices=new Map<string,number>();
    let top=0;
    const rows=props.items.map((article,index)=>{
      const geometry=articleGeometry.get(article,width,font,unreadIndent,article.offlineCandidate?OFFLINE_BADGE_SPACE:0);
      const previousRow=previous?.entries[index];
      const previousData=previousRow?.data as ArticleRowData|undefined;
      const sameData=previousData?.article===article && previousData.geometry===geometry && previousData.imageUrl===article.imageUrl;
      const row=sameData && previousRow?.top===top ? previousRow : {
        key:article.id, retain:true, data:sameData ? previousData : {article,geometry,imageUrl:article.imageUrl},
        top, height:geometry.height, render:renderArticle,
      };
      indices.set(article.id,index);
      top+=geometry.height+articleGap;
      return row;
    });
    articleGeometry.retain(indices);
    return {entries:rows,indices,scope:articleScope,trailingGap:articleGap};
  });
  function renderArticle(current?:()=>ScrollEntry){
    const data=()=>current!().data as ArticleRowData;
    const article=()=>data().article, geometry=()=>data().geometry, id=()=>article().id;
    const image=()=>data().imageUrl;
    const content = <>
      <Show when={image()}>{url=><RemoteImage url={url()} width={props.width-36} height={geometry().height} fit="cover" class="absolute left-[0] top-[0]"/>}</Show>
      <Show when={image()}><View class="absolute inset-0 bg-gradient-to-b from-transparent to-[#0b1211b3]"/></Show>
      <Show when={!article().read}><View class="absolute w-[7] h-[7] rounded-full bg-[#ff6026]" style={{insetL:geometry().padding,insetT:geometry().top+6}}/></Show>
      <Index each={geometry().title}>{(line,index)=><Text class="absolute text-sm leading-[18] text-[#f5f5f5]" style={{insetL:geometry().padding+(index===0?geometry().firstIndent:0),insetR:geometry().rightPadding,insetT:geometry().top+index*18}}>{line()}</Text>}</Index>
      <Text class={image()?"absolute text-[9px] leading-[9.9] text-[#b6b6b6cc]":"absolute text-[9px] leading-[9.9] text-[#b6b6b6b3]"} style={{insetL:geometry().padding,insetR:geometry().rightPadding,insetT:geometry().top+2+geometry().title.length*18}}>{geometry().summary}</Text>
      <OfflineBadge kind="article" id={article().offlineCandidate ? id() : undefined} scrolling={scrolling()}/>
    </>;
    if(props.readOnly){
      return <View onPress={()=>props.onOpen(article())} focusable class="absolute inset-0 rounded-[16] overflow-hidden bg-[#1c1f21]">{content}</View>;
    }
    return <SwipeCard onOpen={()=>{if(openSwipeId())setOpenSwipeId(null);else props.onOpen(article());}} onActions={()=>props.onActions(article())} onFavorite={()=>{setOpenSwipeId(null);props.onFavorite(article());}} onWatchLater={()=>{setOpenSwipeId(null);props.onWatchLater(article());}} open={openSwipeId()===id()} swipeEnabled={(props.active??true)&&!scrolling()} onStartSwipe={()=>{if(openSwipeId()!==id())setOpenSwipeId(null);}} onOpenSwipe={()=>setOpenSwipeId(id())} onCloseSwipe={()=>{if(openSwipeId()===id())setOpenSwipeId(null);}}>
      {content}
    </SwipeCard>;
  }
  const footer=createMemo<ScrollEntry[]>(()=>[
    ...(!props.items.length?props.empty??[{key:"feed-empty",height:48,render:()=> <Text class="text-sm text-center text-[#b6b6b6]">暂无内容</Text>}]:[]),
    ...(props.items.length?[{key:"feed-more",retain:true,height:52,render:()=> {
      const label=props.loadingMore?"加载中...":props.canNext?"加载更多":"没有更多";
      const enabled=props.canNext&&!props.loadingMore;
      // Native FeedPillButton: 17sp text, 9dp horizontal padding, 44dp height, surfaceVariant, 0.5 alpha when disabled.
      const buttonWidth=Math.min(props.width-44,getOps().measureText(label,22)+18);
      return <View class="absolute inset-0">
        <View onPress={enabled?props.onNext:undefined} focusable={enabled} class="absolute top-[4] h-[44] rounded-[47] bg-[#23272a] items-center justify-center active:scale-96" style={{insetL:(props.width-36-buttonWidth)/2,width:buttonWidth,opacity:enabled?1:.5}}>
          <Text class="text-[17px] leading-[21] text-[#f5f5f5]">{label}</Text>
        </View>
      </View>;
    }}]:[])
  ]);
  const recycleArticleKey=(entry:ScrollEntry)=>(entry.data as ArticleRowData|undefined)?.article?(props.readOnly?"rss-readonly":"rss-article"):undefined;
  const articleEntryEquals=(a:ScrollEntry&{top:number},b:ScrollEntry&{top:number})=>a===b||(!!a.data&&!!b.data&&a.key===b.key&&a.top===b.top&&a.height===b.height&&a.data===b.data);
  return <ScrollEntries height={props.height} entries={entries()} indexedEntries={articles()} footerEntries={footer()} retainRows={6} recycleKey={recycleArticleKey} entryEquals={articleEntryEquals} verticalPadding={12} gap={articleGap} inputActive={()=>props.active??true} settleKey={props.originalEnabled} onSettledRange={(first,last)=>{
    requestVisible(first,last);
    if(props.canNext&&!props.loadingMore&&last>=props.items.length+(props.leading?.length??0)&&lastAutoLoadCount!==props.items.length){lastAutoLoadCount=props.items.length;props.onNext();}
  }} onScrollStateChange={value=>{setScrolling(value);if(value){afterScroll=true;setSettled(undefined);setOpenSwipeId(null);}props.onOriginalPaused?.(value);}} onRefresh={props.onRefresh} ref={props.ref}/>;
}
export function RssActionsScreen(props:{width:number;height:number;article:Article;channelUrl?:string;onDelete:()=>void;onMarkUnread:()=>void;systemShare?:boolean;busy:boolean;onSave:(type:"favorite"|"watchLater",saved:boolean)=>void;onShare:()=>void;onBack:()=>void;ref?:(value:{scroller:Scroller;goBack:()=>boolean})=>void}) {
  const [confirm,setConfirm]=createSignal(false);
  const goBack=()=>{if(!confirm())return false;if(props.busy)return true;setConfirm(false);return true;};
  const entries=()=>[
    {label:props.article.saved?"取消收藏":"收藏",act:()=>props.onSave("favorite",!props.article.saved),enabled:!props.busy},
    {label:props.article.watchLater?"取消稍后再看":"稍后再看",act:()=>props.onSave("watchLater",!props.article.watchLater),enabled:!props.busy},
    ...(props.article.read?[{label:"标为未读",act:props.onMarkUnread,enabled:!props.busy}]:[]),
    {label:"分享",act:props.onShare,enabled:!props.busy&&shareActionEnabled(props.article.title,props.article.link,!!props.systemShare)},
    ...(isDeletableLocalContentChannel(props.channelUrl)?[{label:"删除",act:()=>setConfirm(true),enabled:!props.busy}]:[]),
    {label:"取消",act:props.onBack,enabled:!props.busy}
  ].map(item=>{const pill=responsivePillWidth(props.width-44,160,240);return {height:48,render:()=> <View onPress={item.enabled?item.act:undefined} focusable={item.enabled} class="absolute top-[0] h-[48] rounded-[47] bg-[#2a2a2a] items-center justify-center active:scale-96" style={{width:pill,insetL:Math.max(0,(props.width-44-pill)/2)}}><Text class={item.enabled?"text-[17px] leading-[23] text-[#f5f5f5]":"text-[17px] leading-[23] text-[#939393]"}>{item.label}</Text></View>};});
  return <><ScrollEntries height={props.height} entries={entries()} padding={22} verticalPadding={listVerticalPadding(22,10)} gap={8} inputActive={()=>!confirm()&&!props.busy} ref={value=>props.ref?.({...value,goBack})}/><Show when={confirm()}><DeleteConfirmDialog width={props.width} height={props.height} title="删除内容" message="删除后会从本机和下次同步中移除此内容" busy={props.busy} onCancel={()=>setConfirm(false)} onConfirm={props.onDelete}/></Show></>;
}
