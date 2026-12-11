import {OfflineBadge, OFFLINE_BADGE_SPACE} from "./OfflineBadge.tsx";
import {isSyncV3Book} from "../sync-v3/book-id.ts";
import {idleHit} from '../diagnostics/idle-counters';
import { Index, Show, createMemo, createSignal } from "solid-js";
import { Text, View } from "@pocketjs/framework/components";
import { createListHitSlop } from "@podjs/framework/list-hit-slop";
import { ScrollEntries, type ScrollEntry } from "./ScrollEntries.tsx";
import { centredBounds, textWidthBound } from "./round-bounds.ts";
import { homeHeaderLayout, listVerticalPadding, responsivePillWidth } from "./responsive-layout.ts";
import type { Scroller } from "@pocketjs/framework/kinetics";
import type { Channel } from "./service.ts";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog.tsx";
import { homeEntryAtLongPress, movableHomeEntries, shouldShowHomeEmptyState, type HomeHitEntry, type HomeLongPressTarget, type NotesHomePlacement } from "./home-model.ts";
import { isDeletableLocalContentChannel } from "../core/imported-content.ts";
import { homeChannelSummary, homeSpeechCard, homeSpeechSpectrumBars, type HomePlatformLoginState } from "./home-extras.ts";
import type { SpeechPlaybackState } from "../reader/speech-playback.ts";
import {layoutAtlasText} from "@podjs/framework/atlas-text";
import { getOps } from "@pocketjs/framework/host";
import { measuredLines } from "../reader/measured-text.ts";

export interface HomeScreenProps {
  channels: Channel[]; notesPlacement: NotesHomePlacement; height: number; width: number;
  refreshing: boolean; busy: boolean;
  active?: boolean;
  platformLoginState: HomePlatformLoginState;
  speechState?: SpeechPlaybackState; speechSpectrum?: readonly number[];
  onProfile: () => void; onNotes: () => void; onRecommend: () => void;
  onSpeech: () => void;
  onAdd?: () => void; onChannel: (channel: Channel) => void; onBeian: () => void;
  onRefresh: () => void; onMoveChannelToTop: (channel: Channel) => Promise<void>;
  onToggleChannelPinned: (channel: Channel) => Promise<void>;
  onMarkChannelRead: (channel: Channel) => Promise<void>;
  onDeleteChannel: (channel: Channel) => Promise<void>;
  onClearChannel: (channel: Channel) => Promise<void>;
  onMoveNotesToTop: () => void;
  onToggleNotesPinned: () => void;
  onBrowseReady?: (ready: () => boolean) => void;
  ref?: (list: {scroller: Scroller}) => void;
}

function formatTime(timestamp: number): string {
  const d = new Date(timestamp), pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Native ActionDialogScreen/ActionButton: centred 160x48dp pill (narrower on round screens so the
 * ends stay inside the circle), 8dp gaps, 17sp label, disabled text at 60%. */
function actionEntry(width:number, label:string, action:()=>void, enabled=true, danger=false):ScrollEntry {
  const pill=responsivePillWidth(width-36-18,160,240);
  return {height:48,render:()=> <View onPress={enabled?action:undefined} focusable={enabled} accessibilityRole="button" accessibilityLabel={label} class="absolute top-[0] h-[48] rounded-[24] bg-[#2a2a2a] items-center justify-center active:scale-96" style={{insetL:(width-36-pill)/2,width:pill}}>
    <Text class={danger?"text-[17px] leading-[23] text-[#e54d4d]":enabled?"text-[17px] leading-[23] text-[#f5f5f5]":"text-[17px] leading-[23] text-[#f5f5f599]"}>{label}</Text>
  </View>};
}

/** Native ChannelActionsActivity: notes entry gets move/pin only; imported local channels add 清空. */
function ChannelActions(props:{width:number;height:number;target:HomeLongPressTarget;notesPinned:boolean;busy:boolean;onClose:()=>void;onMove:()=>Promise<void>;onPin:()=>Promise<void>;onRead:()=>Promise<void>;onClear:()=>Promise<void>;onDelete:()=>Promise<void>}) {
  const [confirm,setConfirm]=createSignal<"delete"|"clear">();
  const run=(operation:()=>Promise<void>)=>{if(props.busy)return;void operation().then(props.onClose);};
  const channel=()=>props.target.kind==="channel"?props.target.channel:undefined;
  const pinned=()=>channel()?.isPinned??props.notesPinned;
  const canRead=()=>{const c=channel();return !!c&&!c.url.startsWith("builtin:")&&(c.unreadCount??0)>0;};
  const entries=createMemo<ScrollEntry[]>(()=>{
    const c=channel();
    return [
      actionEntry(props.width,"移动到顶部",()=>run(props.onMove),!props.busy),
      actionEntry(props.width,pinned()?"取消置顶":"置顶",()=>run(props.onPin),!props.busy),
      ...(c?[actionEntry(props.width,"标记已读",()=>run(props.onRead),!props.busy&&canRead())]:[]),
      ...(c&&isDeletableLocalContentChannel(c.url)?[actionEntry(props.width,"清空",()=>setConfirm("clear"),!props.busy)]:[]),
      ...(c?[actionEntry(props.width,"删除",()=>setConfirm("delete"),!props.busy,true)]:[]),
      actionEntry(props.width,"取消",props.onClose,!props.busy),
    ];
  });
  return <View class="absolute inset-0 bg-[#000000]">
    <ScrollEntries height={props.height} entries={entries()} gap={8} inputActive={()=>!confirm()&&!props.busy}/>
    <Show when={confirm()==="clear"}><DeleteConfirmDialog width={props.width} height={props.height} title="清空内容" message="清空后将移除这个频道内的本地条目" busy={props.busy} onCancel={()=>setConfirm()} onConfirm={()=>run(props.onClear)}/></Show>
    <Show when={confirm()==="delete"}><DeleteConfirmDialog width={props.width} height={props.height} title="删除频道" message="删除后将移除本地缓存" busy={props.busy} onCancel={()=>setConfirm()} onConfirm={()=>run(props.onDelete)}/></Show>
  </View>;
}

// OWW242 round resource geometry: 18dp insets and 6dp gaps.
// Glyph origins include the measured difference between Compose and atlas baselines.
export default function HomeScreen(props: HomeScreenProps) {idleHit(3);
  const [selected,setSelected]=createSignal<HomeLongPressTarget>();
  const [scrolling,setScrolling]=createSignal(false);
  props.onBrowseReady?.(()=>!selected());
  let scroller:Scroller|undefined;let roundStart=()=>0;
  const wrappedTextCache = new Map<string, string>();
  const cachedWrap = (text: string, width: number, slot: number, maxLines: number): string => {
    const cacheKey = `${slot}\0${width}\0${maxLines}\0${text}`;
    const hit = wrappedTextCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const value = measuredLines(text, width, chunk => getOps().measureText(chunk, slot), maxLines).join("\n");
    if (wrappedTextCache.size >= 256) wrappedTextCache.delete(wrappedTextCache.keys().next().value!);
    wrappedTextCache.set(cacheKey, value);
    return value;
  };
  // Native HomeDefaultItem: 14dp start / 6dp end / 14.5dp vertical padding, title maxLines 1,
  // summary maxLines 2 (one Text, "\n"-separated), unread dot 6dp after a 4dp gap, offset -4dp.
  const cardWidth = () => props.width - 36;
  type Card = {title: string; summary: string; onPress?: () => void; summaryLines: 1 | 2;
    pinned?: boolean; titleSize: 16 | 17; dot?: boolean; offlineBook?: string};
  const renderCard = (fallbackData: Card) => (current?: () => ScrollEntry) => {
    const opts = () => (current?.().data ?? fallbackData) as Card;
    const rowHeight = () => 14.5 * 2 + 19 + 17 * opts().summaryLines;
    const columnWidth = createMemo(() => cardWidth() - 14 - 6 - (opts().dot ? 10 : 0) - (opts().offlineBook ? OFFLINE_BADGE_SPACE : 0));
    const titleSlot = createMemo(() => opts().titleSize === 16 ? 2 : 22);
    const titleText = createMemo(() => opts().title);
    const summaryText = createMemo(() => opts().summary);
    const summaryLines = createMemo(() => opts().summaryLines);
    const title = createMemo(() => cachedWrap(titleText(), columnWidth(), titleSlot(), 1));
    const summary = createMemo(() => cachedWrap(summaryText(), columnWidth(), 1, summaryLines()));
    return <View onPress={opts().onPress} focusable={!!opts().onPress} accessibilityRole={opts().onPress ? "button" : undefined}
      accessibilityLabel={`${titleText()}，${summaryText().replace("\n", "，")}`}
      class={opts().pinned ? "absolute inset-0 rounded-[16] bg-[#23272a]" : "absolute inset-0 rounded-[16] bg-[#1c1f21]"}>
      <Text style={{fontSlot: titleSlot(), width: columnWidth()}} class={opts().titleSize === 16 ? "absolute left-[14] top-[14.5] h-[19] overflow-hidden text-base leading-[19] text-[#f5f5f5]" : "absolute left-[14] top-[14.5] h-[19] overflow-hidden text-[17px] leading-[19] text-[#f5f5f5]"}>{title()}</Text>
      <Text style={{width: columnWidth(), height: 17 * summaryLines()}} class="absolute left-[14] top-[33.5] overflow-hidden text-sm leading-[17] text-[#b6b6b6]">{summary()}</Text>
      <Show when={opts().dot}><View class="absolute w-[6] h-[6] rounded-full bg-[#ff6026]" style={{insetL: cardWidth() - 10 - 6 - (opts().offlineBook ? OFFLINE_BADGE_SPACE : 0), insetT: (rowHeight() - 6) / 2}}/></Show>
      <OfflineBadge kind="book" id={opts().offlineBook} center scrolling={scrolling()}/>
    </View>;
  };
  const card = (key: string, data: Card): ScrollEntry => {
    const height = 14.5 * 2 + 19 + 17 * data.summaryLines;
    return {key, data, height, retain: true, render: renderCard(data)};
  };
  const channelCard=(channel:Channel):ScrollEntry=>{
    const builtin=channel.url==="builtin:bili"||channel.url==="builtin:douyin";
    return card("channel:"+channel.id,{title:channel.title,summary:homeChannelSummary(channel,props.platformLoginState,formatTime),onPress:()=>props.onChannel(channel),
      summaryLines:2,offlineBook:channel.offlineBook??(isSyncV3Book(channel.id)?channel.id:undefined),pinned:!!channel.isPinned,titleSize:16,dot:!builtin&&(channel.unreadCount??0)>0});
  };
  const speechModel=createMemo(()=>homeSpeechCard(props.speechState),undefined,{
    equals:(a,b)=>a?.title===b?.title&&a?.summary===b?.summary&&a?.playing===b?.playing,
  });
  const speechCard=createMemo<ScrollEntry|undefined>(()=>{
    const model=speechModel();
    if(!model)return undefined;
    return {key:"speech",height:84,data:model,render:current=>{
      const value=()=>(current?.().data??model) as typeof model;
      const summary=createMemo(()=>layoutAtlasText(value().summary,{width:cardWidth()-14-58,fontSlot:1,lineHeight:19,maxLines:2}));
      const playing=createMemo(()=>value().playing);
      const bars=createMemo(()=>homeSpeechSpectrumBars(props.speechSpectrum,playing()));
      return <View debugName="HomeSpeechCard" onPress={props.onSpeech} focusable accessibilityRole="button" accessibilityLabel={`${value().title}，${value().summary}`} class="absolute inset-0 rounded-[16] bg-[#252a2d] border-[#ff6026] border-[1]">
        <Text class="absolute left-[14] right-[58] top-[13] h-[21] overflow-hidden text-[17px] leading-[21] text-[#f5f5f5]">{value().title}</Text>
        <Text class="absolute left-[14] top-[32.5] overflow-hidden text-sm leading-[19] text-[#b6b6b6]" style={summary().style}>{summary().lines.join("\n")}</Text>
        <View debugName="HomeSpeechSpectrum" class="absolute right-[12] top-[25] w-[38] h-[34]">
          <Index each={bars()}>{bar=><View class="absolute rounded-[2.2] bg-[#ff6026]" style={bar()}/>}</Index>
        </View>
      </View>;
    }};
  });
  // Narrow centred rows declare what they draw, so the round list does not treat them as full-width boxes.
  const centred=(width:number,top:number,height:number)=>centredBounds(props.width-36,width,top,height);
  const addButton=():ScrollEntry=>{
    const bounds=centred(48,4,48);
    const hitSlop=createListHitSlop(bounds,3);
    return {key:`add:${props.width}`,height:56,bounds,hitSlop,render:() => <View class="absolute inset-0 items-center"><View ref={hitSlop.ref} onPress={props.onAdd} focusable style={{insetL:bounds.x,insetT:bounds.y,width:bounds.width,height:bounds.height}} class="absolute rounded-[47] bg-[#23272a] items-center justify-center active:scale-96"><Text class="text-base leading-[17] text-[#f5f5f5]">+</Text></View></View>};
  };
  const caption=(text:string)=>textWidthBound(text,9);
  const verticalPadding = listVerticalPadding(18, 10);
  const rows=createMemo<Array<{entry:ScrollEntry;channel?:Channel;notes?:boolean}>>(()=>{
    const header = homeHeaderLayout(cardWidth());
    const profileEntry: ScrollEntry = header.round
      ? {key:"profile",height: header.height, bounds:centred(Math.max(44,caption("点击进入我的")),4,65), render: () => <View class="absolute inset-0 items-center">
        <View onPress={props.onProfile} focusable style={{insetL:header.avatarX}} class="absolute top-[4] w-[44] h-[44] rounded-full bg-[#1c1f21] border-[#ff6026] border-[0.7] items-center justify-center active:scale-96">
          <Text class="text-sm leading-[17] text-[#f5f5f5]">我</Text>
        </View>
        <View class="absolute top-[52] left-[0] right-[0] items-center justify-center"><Text class="text-[9px] leading-[17] text-[#b6b6b6]">点击进入我的</Text></View>
      </View>}
      : {key:"profile",height: header.height, render: () => <View onPress={props.onProfile} focusable accessibilityRole="button" accessibilityLabel="我的，点击进入我的" class="absolute inset-0 active:scale-96">
        <View style={{insetL:header.avatarX,insetT:header.avatarY}} class="absolute w-[44] h-[44] rounded-full bg-[#1c1f21] border-[#ff6026] border-[0.7] items-center justify-center">
          <Text class="text-sm leading-[17] text-[#f5f5f5]">我</Text>
        </View>
        <Text style={{insetL:header.titleX,insetT:header.titleY}} class="absolute right-[0] text-[21px] leading-[26] text-left text-[#f5f5f5]">我的</Text>
        <Text style={{insetL:header.subtitleX,insetT:header.subtitleY}} class="absolute right-[0] text-xs leading-[14] text-left text-[#b6b6b6]">点击进入我的</Text>
      </View>};
    return [
      {entry:profileEntry},
      ...(speechCard()?[{entry:speechCard()!}]:[]),
      ...movableHomeEntries(props.channels,props.notesPlacement).map(item=>item.kind==="notes"
        ? {entry:card("notes",{title:"备忘录",summary:"纯文本编辑 · 手机同步",onPress:props.onNotes,summaryLines:1,pinned:item.isPinned,titleSize:16}),notes:true}
        : {entry:channelCard(item.channel),channel:item.channel}),
      ...(shouldShowHomeEmptyState(props.channels)?[{entry:card("empty",{title:"还没有 RSS 频道",summary:props.onAdd?"点击下方添加你的第一个订阅源":"点击 RSS推荐 添加频道",summaryLines:1,titleSize:17})}]:[]),
      {entry:card("recommend",{title:"RSS推荐",summary:"一键加入官方支持频道",onPress:props.onRecommend,summaryLines:1,titleSize:17})},
      ...(props.onAdd ? [{entry:addButton()}] : []),
      {entry:{key:"beian",height:25,bounds:centred(caption("浙ICP备2024111886号-5A"),4,17),render:() => <View onPress={props.onBeian} focusable class="absolute inset-0 items-center justify-center"><Text class="text-[9px] leading-[17] text-[#b6b6b6]">浙ICP备2024111886号-5A</Text></View>}},
    ];
  });
  const entries=createMemo(()=>rows().map(row=>row.entry));
  const hitEntries=()=>rows().map<HomeHitEntry>(row=>({height:row.entry.height,channel:row.channel,notes:row.notes}));
  const refreshBannerWidth = () => Math.min(props.width - 36, 120);
  const homeRecycleKey = (entry: ScrollEntry) => {
    const data = entry.data as Card | undefined;
    return data && "summaryLines" in data ? `home-card-${data.summaryLines}` : undefined;
  };
  return <View class="absolute inset-0 bg-[#000000]">
    <ScrollEntries height={props.height} verticalPadding={verticalPadding} retainRows={8} recycleKey={homeRecycleKey} entries={entries()} inputActive={()=>props.active!==false&&!selected()&&!props.busy} onScrollStateChange={setScrolling} onRefresh={props.onRefresh} onLongPress={contact=>{
      const target=homeEntryAtLongPress(hitEntries(),contact.x,contact.y-roundStart(),props.width,scroller?.offset()??0,18,6,verticalPadding);
      if(target){scroller?.stop();setSelected(target);}
    }} ref={handle=>{scroller=handle.scroller;roundStart=()=>handle.roundInsets?.().start??0;props.ref?.(handle);}}/>
    <Show when={props.refreshing}><View class="absolute top-[8] h-[24] rounded-[12] bg-[#214536] items-center justify-center" style={{insetL:(props.width-refreshBannerWidth())/2,width:refreshBannerWidth()}}><Text class="text-xs text-[#9ff0c9]">正在刷新全部…</Text></View></Show>
    <Show when={selected()}>{target=>{
      const forChannel=(action:(channel:Channel)=>Promise<void>)=>async()=>{const t=target();if(t.kind==="channel")await action(t.channel);};
      return <ChannelActions width={props.width} height={props.height} target={target()} notesPinned={props.notesPlacement.isPinned} busy={props.busy} onClose={()=>setSelected()}
        onMove={async()=>{const t=target();if(t.kind==="notes")props.onMoveNotesToTop();else await props.onMoveChannelToTop(t.channel);}}
        onPin={async()=>{const t=target();if(t.kind==="notes")props.onToggleNotesPinned();else await props.onToggleChannelPinned(t.channel);}}
        onRead={forChannel(props.onMarkChannelRead)} onClear={forChannel(props.onClearChannel)} onDelete={forChannel(props.onDeleteChannel)}/>;
    }}</Show>
  </View>;
}
