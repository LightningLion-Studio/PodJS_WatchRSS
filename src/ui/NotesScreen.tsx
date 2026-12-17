import {missingMemoBody} from '../notes/body';
import {phoneNotePlainText} from '../notes/phone-text';
import {ContentDownloadingScreen} from './ContentDownloadingScreen.tsx';
import {classifyContentDownloadError,CONTENT_DOWNLOAD_INTERRUPTED,CONTENT_FAST_OPEN_MS,type ContentDownloadProgress} from './content-downloading';
import {createNoteCardLayouts} from "./note-card-layout";
import {coalescedRead} from "../core/coalesced-read";
import {subscribeNotesChanged} from '../notes/changes.ts';
import {traceServiceWork} from '@podjs/framework/service-trace';
import {prepareTextLayout} from '@podjs/framework/text-layout';
import {prepareNotePreviewSteps,noteBlockSourceOffsets,type NotePreviewBlock} from '../notes/preview.ts';
import {noteInputKey} from "../notes/editor-blocks";
import {modalInputKey} from './modal-input.ts';
import {restoredSignal,booleanState} from './route-activity.tsx';
import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('NotesScreen');
import {notePreviewEntrySteps,type NotePreviewEntry} from './NotePreview.tsx';
import {createKeyedMemo} from '@podjs/framework/keyed-memo';
import {noteImageDisplayHeight,noteTextRows} from '../notes/presentation.ts';
import type {ModalInput,ModalInputRecovery} from './service.ts';
import {noteBodyLayoutSteps} from '../notes/native-layout-input.ts';
import { For, Show, createEffect, createMemo, createSignal, untrack, onMount, onCleanup, on } from "solid-js";
import { Image, Text, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { onFrame } from "@pocketjs/framework/lifecycle";
import { rectInsideCircle, safeTopBlock } from "@podjs/framework/watch-ui";
import { VariableList } from "@podjs/framework/variable-list";
import { createScroller, type Scroller } from "@pocketjs/framework/kinetics";
import { createListHitSlop } from "@podjs/framework/list-hit-slop";
import { ScrollEntries, type ScrollEntry } from "./ScrollEntries.tsx";
import { centredBounds, textWidthBound } from "./round-bounds.ts";
import { headerAlignment, headerOffsetX, headerTitleMaxWidth, listVerticalPadding } from "./responsive-layout.ts";
import { DownloadPhoneAppDialog } from "./DownloadPhoneAppDialog.tsx";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog.tsx";
import { NOTE_LIST_LAYOUT, noteAtLongPress } from "./note-list-hit.ts";
import { measuredLines, watchTitleLines } from "../reader/measured-text.ts";
import { getOps } from "@pocketjs/framework/host";
import { NoteInlineEditor, type NoteInlineEditorHandle } from "./NoteInlineEditor.tsx";
import type { MemoFolder, MemoNote } from "../notes/types.ts";
import type { MemoRepository, MemoSummary } from "../notes/repository.ts";
import { noteMetadata } from "../notes/metadata.ts";
import { noteEditorAnchor } from "../notes/editor-anchor.ts";
import { ReaderBackground } from "./ReaderBackground.tsx";
import { presetContentFont, readerColor } from "../reader/content-layout.ts";
import { getDisplayMetrics, hasCapability } from "@podjs/framework/watch";
import { delay, textLayout } from "@podjs/framework/services";
import { requestReaderLayoutBatched } from "../reader/platform-layout.ts";
import type { NativeBlockLayouts, ParagraphLine } from "../reader/content-layout.ts";
import { useReaderFonts } from "./reader-fonts.ts";
import { SystemTextLine } from "@podjs/framework/text";
import { defaultReaderPreset, resolvedReaderStyle, type ReaderPreset } from "../reader/preset.ts";
import type { ReaderBackgroundSnapshot } from "../reader/background-assets.ts";

export type NotesInput = ModalInput;
interface BaseProps { repository: MemoRepository; height:number; width:number; onError?:(message:string)=>void }
const fail = (props: BaseProps, error: unknown) => props.onError?.(error instanceof Error ? error.message : String(error));

export interface NotesListScreenProps extends BaseProps {
  onOpenNote:(noteId:string)=>void; onCreateNote:()=>void; onOpenActions:(noteId:string)=>void;
  refreshKey?:number;
  onBrowseReady?:(ready:()=>boolean)=>void;
  ref?:(value:{scroller:Scroller})=>void;
}
export function NotesListScreen(props: NotesListScreenProps) {
  const [notes,setNotes]=createSignal<MemoSummary[]>([]), [loaded,setLoaded]=createSignal(false);
  const [download,setDownload]=createSignal(false);
  props.onBrowseReady?.(()=>!download());
  let scroller:Scroller|undefined;let roundStart=()=>0;
  const {padding, verticalPadding, gap, headerHeight, promptHeight}=NOTE_LIST_LAYOUT;
  const addSize=promptHeight-1;
  const promptLines=["下载手机端可在","手机编辑和同步"];
  let disposed=false;
  onCleanup(()=>{disposed=true;});
  const readNotes=coalescedRead(()=>props.repository.listSummaries());
  let loading:ReturnType<typeof readNotes>|undefined;
  const load=(changed=true)=>{
    const task=readNotes(changed);
    if(task===loading)return;
    loading=task;
    void task.then(value=>{if(!disposed)setNotes(value);})
      .catch(error=>{if(!disposed)fail(props,error);})
      .finally(()=>{
        if(loading!==task)return;
        loading=undefined;
        if(!disposed)setLoaded(true);
      });
  };
  onMount(() => {
    const unsubscribe = subscribeNotesChanged(load);
    onCleanup(unsubscribe);
    load(false);
  });
  createEffect(on(()=>props.refreshKey,()=>load(),{defer:true}));
  const layoutNoteCards=createNoteCardLayouts((text,slot)=>getOps().measureText(text,slot));
  const cardLayouts=createMemo(()=>layoutNoteCards(notes(),props.width-2*padding-24));
  type CardLayout=ReturnType<typeof cardLayouts>[number];
  const card=(data:CardLayout):ScrollEntry=>({key:data.key,data,height:data.height,render:current=>{
    const layout=()=>(current?.().data??data) as CardLayout;
    return <View onPress={()=>props.onOpenNote(data.note.noteId)} focusable accessibilityRole="button" accessibilityLabel={`备忘录：${layout().note.title||"未命名笔记"}`} accessibilityHint="长按打开操作" class={layout().note.pinned?"absolute inset-0 rounded-[16] bg-[#333333]":"absolute inset-0 rounded-[16] bg-[#1c1f21]"}>
      <Text class="absolute left-[14] right-[10] top-[13] overflow-hidden text-[17px] leading-[21] text-[#f5f5f5]" style={{height:layout().title.length*21}}>{layout().title.join("\n")}</Text>
      <Text class="absolute left-[14] right-[10] overflow-hidden text-sm leading-[19] text-[#b6b6b6]" style={{insetT:15+layout().title.length*21,height:layout().summary.length*19}}>{layout().summary.join("\n")}</Text>
    </View>;
  }});
  const phoneActions=createMemo<ScrollEntry>(()=>{
    const visual={x:props.width-2*padding-addSize,y:0,width:addSize,height:addSize};
    const hitSlop=createListHitSlop(visual,3);
    const promptWidth=visual.x-gap;
    const fontSlot=22,lineHeight=20;
    const textWidth=Math.max(...promptLines.map(line=>getOps().measureText(line,fontSlot)));
    const textScale=Math.min(1,Math.max(1,promptWidth-16)/Math.max(1,textWidth));
    return {key:`phone:${props.width}`,height:promptHeight,hitSlop,render:()=> <View class="absolute inset-0">
      <View onPress={()=>setDownload(true)} focusable accessibilityRole="button" accessibilityLabel={promptLines.join("")} style={{insetT:0,width:promptWidth,height:addSize}} class="absolute left-[0] rounded-[16] bg-[#2a2a2a] active:scale-96">
        {promptLines.map((line,index)=><Text class="absolute text-center text-[#f5f5f5]" accessibilityHidden style={{insetL:0,insetT:(addSize-2*lineHeight)/2+index*lineHeight,width:promptWidth/textScale,fontSlot,scale:textScale,originX:-.5,originY:-.5,lineHeight:lineHeight/textScale}}>{line}</Text>)}
      </View>
      <View ref={hitSlop.ref} onPress={props.onCreateNote} focusable accessibilityRole="button" accessibilityLabel="新建备忘录" style={{insetL:visual.x,insetT:visual.y,width:visual.width,height:visual.height}} class="absolute rounded-[16] bg-[#2a2a2a] items-center justify-center active:scale-96"><Image src="../assets/icons/speech-plus.svg" class="w-[24] h-[24]"/></View>
    </View>};
  });
  const align = headerAlignment();
  const entries=createMemo<ScrollEntry[]>(()=>[
    {key:"header",height:headerHeight,bounds:align.round?centredBounds(props.width-2*padding,Math.max(textWidthBound("备忘录",21),textWidthBound(`${notes().length} 条备忘录`,9)),9,45):undefined,render:()=> <View class="absolute inset-0"><Text class={align.round ? "absolute top-[9] text-[21px] leading-[26] text-center text-[#f5f5f5]" : "absolute top-[9] text-[21px] leading-[26] text-left text-[#f5f5f5]"} style={{width:props.width-2*padding}}>备忘录</Text><Text class={align.round ? "absolute top-[37] text-[9px] leading-[17] text-center text-[#b6b6b6]" : "absolute top-[37] text-[9px] leading-[17] text-left text-[#b6b6b6]"} style={{width:props.width-2*padding}}>{notes().length} 条备忘录</Text></View>},
    phoneActions(),
    ...(!notes().length?[{key:"empty",height:30,render:()=> <Text class="absolute left-[0] right-[0] top-[20] text-sm text-center text-[#b6b6b6]">暂无内容</Text>}]:[]),
    ...cardLayouts().map(card)
  ]);
  const onLongPress=(screenX:number,screenY:number)=>{
    const note=noteAtLongPress(notes(),screenX,screenY-roundStart(),props.width,scroller?.offset()??0,cardLayouts().map(card=>card.height));
    if(note)props.onOpenActions(note.noteId);
  };
  const onTap=(screenX:number,screenY:number)=>{
    const note=noteAtLongPress(notes(),screenX,screenY-roundStart(),props.width,scroller?.offset()??0,cardLayouts().map(card=>card.height));
    if(!note)return false;
    queueMicrotask(()=>props.onOpenNote(note.noteId));
    return true;
  };
  return <Show when={loaded()} fallback={<View class="absolute inset-0 items-center justify-center"><Text class="text-sm text-[#b6b6b6]">加载中…</Text></View>}><View class="absolute inset-0 bg-black">
    <ScrollEntries height={props.height} entries={entries()} gap={gap} padding={padding} verticalPadding={verticalPadding} inputActive={()=>!download()} onTap={contact=>onTap(contact.x,contact.y)} onLongPress={contact=>onLongPress(contact.x,contact.y)} ref={handle=>{scroller=handle.scroller;roundStart=()=>handle.roundInsets?.().start??0;props.ref?.(handle);}}/>
    <Show when={download()}><DownloadPhoneAppDialog width={props.width} height={props.height} operation="同步备忘录" onDismiss={()=>setDownload(false)} onError={message=>props.onError?.(message)}/></Show>
  </View></Show>;
}

export interface NoteDetailHandle { scroller?:Scroller; goBack:()=>boolean; editorClose?:()=>void }
export interface NoteDetailScreenProps extends BaseProps {
  lookupBody?:(note:MemoNote)=>Promise<(()=>Promise<string>)|undefined>;
  onNoteIdentity?:(id:string)=>void; noteId?:string; refreshKey?:number; input:NotesInput; inputRecovery?:ModalInputRecovery; onImage?:(path:string)=>void; backOffset?:()=>number; transitionIdle?:()=>boolean; onCloseStart?:()=>void; onBack:()=>void; preset?:ReaderPreset; backgroundSnapshot?:ReaderBackgroundSnapshot; active?:boolean; ref?:(value:NoteDetailHandle)=>void }

function NoteEditButton(props:{width:number;height:number;active:()=>boolean;visible:()=>boolean;backOffset?:()=>number;onEdit:()=>void;background:string;color:string}) {
  const metrics=getDisplayMetrics();
  const circle={cx:props.width/2,cy:props.height/2,radius:Math.min(props.width,props.height)/2};
  const target={x:(props.width-60)/2,y:props.height-52,width:60,height:48};
  while(metrics.shape==="round"&&target.width>48&&!rectInsideCircle(target,circle)){
    target.x+=.5;
    target.width--;
  }
  const slop=metrics.scrollConfiguration
    ? metrics.scrollConfiguration.touchSlopPx*metrics.logicalHeight/metrics.physicalHeight
    : 8;
  let downAt=0;
  createGesture({
    region:{rect:()=>props.active()&&props.visible()?{x:target.x+(props.backOffset?.()??0),y:target.y,w:target.width,h:target.height}:null},
    onDown:()=>{downAt=Date.now();},
    onLongPress:()=>{},
    onTap:contact=>{
      if(props.active()&&Date.now()-downAt<500&&Math.hypot(contact.dx,contact.dy)<slop)props.onEdit();
    },
  });
  return <View onPress={props.onEdit} focusable={props.visible()} accessibilityRole="button" accessibilityLabel="编辑备忘录"
    class="absolute items-center justify-center active:scale-96"
    style={{insetL:target.x,insetT:target.y,width:target.width,height:target.height,opacity:props.visible()?1:0}}>
    <View class="w-[44] h-[32] rounded-[47] items-center justify-center" style={{bgColor:props.background}}>
      <Text class="text-sm" style={{textColor:props.color}}>编辑</Text>
    </View>
  </View>;
}

interface NoteHeaderLayout {title:number;subtitle:number;titleLines:readonly ParagraphLine[];subtitleLines:readonly ParagraphLine[]}
export function NoteDetailScreen(props: NoteDetailScreenProps) {
  const [createMode,setCreateMode]=restoredSignal('retained','note-create-mode',!props.noteId,booleanState);
  const createdHere=createMode(),inputKey=modalInputKey("note");
  const [note,setNote]=createSignal<MemoNote|null>(null), [loaded,setLoaded]=createSignal(!props.noteId), [editing,setEditing]=createSignal(!props.noteId),[editorSeed,setEditorSeed]=createSignal<MemoNote|null>(null);
  const [download,setDownload]=createSignal(false);
  const [imageHeights,setImageHeights]=createSignal<ReadonlyMap<string,number>>(new Map());
  const fonts=useReaderFonts();
  const [nativeBody,setNativeBody]=createSignal<ReadonlyMap<string,readonly ParagraphLine[]>>(new Map());
  const [nativeHeader,setNativeHeader]=createSignal<NoteHeaderLayout|undefined>();
  const previewCache=createKeyedMemo<string>();
  const [progress,setProgress]=createSignal<ContentDownloadProgress>();
  const [previewComplete,setPreviewComplete]=createSignal(false);
  const [downloadTitle,setDownloadTitle]=createSignal('');
  const [previewRows,setPreviewRows]=createSignal<NotePreviewEntry[]>([]);
  const preparing=()=>!!note()?.markdown&&!previewRows().length&&!previewComplete();
  const previewIndexed=createMemo(()=>{let top=0;const indices=new Map<unknown,number>();const entries=previewRows().map((entry,index)=>{const key=entry.key??entry;indices.set(key,index);const row={...entry,key,top};top+=entry.height;return row;});return {entries,indices,scope:previewCache};});
  const [preparedSource,setPreparedSource]=createSignal<string>();
  const [sourcePrefix,setSourcePrefix]=createSignal<{source:string;blocks:NotePreviewBlock[];offsets:(number|null)[]}>();
  let previewSource:string|undefined,previewReady=false;
  const openDownload=()=>setDownload(true);
  const imageSize=(path:string,width:number,height:number)=>{const next=noteImageDisplayHeight(props.width-28,width,height);if(imageHeights().get(path)!==next)setImageHeights(previous=>new Map(previous).set(path,next));};
  onCleanup(()=>previewCache.clear());
  createEffect(()=>{
    const current=note(),active=props.active!==false&&!editing();
    if(previewSource!==current?.markdown){previewSource=current?.markdown;previewReady=false;setPreviewComplete(false);previewCache.clear();setPreviewRows([]);setPreparedSource(undefined);setSourcePrefix(undefined);}
    if(!current||!active||previewReady)return;
    let work=0;
    const task=prepareTextLayout(prepareNotePreviewSteps(current.markdown,1200,blocks=>traceServiceWork('note.sourcePrefix',()=>setSourcePrefix({source:current.markdown,blocks,offsets:noteBlockSourceOffsets(current.markdown,blocks)}),blocks.length)),{key:()=>work++,entry:()=>undefined,publish:snapshot=>{
      previewReady=true;const blocks=snapshot.layout;previewCache.get('parse',[current.markdown],()=>({blocks,offsets:noteBlockSourceOffsets(current.markdown,blocks)}));setPreparedSource(current.markdown);
    }},{traceLabel:'note.sourceSlice',budgetMs:2});
    void task.done.catch(error=>layoutFailed(current,error));onCleanup(()=>task.cancel());
  });
  createEffect(()=>{
    const current=note(),prepared=preparedSource(),prefix=sourcePrefix(),native=nativeBody(),heights=imageHeights(),preset=props.preset;
    if(!current||(prepared!==current.markdown&&prefix?.source!==current.markdown)||props.active===false||editing())return;
    const task=prepareTextLayout(notePreviewEntrySteps(current.markdown,props.width-28,props.onImage,preset,native,openDownload,heights,imageSize,previewCache,prepared===current.markdown?undefined:prefix),{key:entry=>entry,entry:entry=>entry,preview:{rows:16,publish:snapshot=>{if(!untrack(previewRows).length)traceServiceWork('note.previewPrefix',()=>setPreviewRows(snapshot.entries),snapshot.entries.length);}},
      publish:snapshot=>traceServiceWork('note.previewComplete',()=>{
        setPreviewRows(snapshot.entries);
        if(prepared===current.markdown)setPreviewComplete(true);
      },snapshot.entries.length)},{traceLabel:'note.previewSlice'});
    void task.done.catch(error=>layoutFailed(current,error));
    onCleanup(()=>task.cancel());
  });
  createEffect(()=>{
    const current=note(),prepared=preparedSource(),preset=props.preset,width=props.width-28,resolveFont=fonts();
    setNativeBody(new Map());
    if(!current||prepared!==current.markdown||!preset||props.active===false||editing()||!hasCapability('text.layout'))return;
    const metrics=getDisplayMetrics(),scale=metrics.physicalWidth/metrics.logicalWidth;
    let bodyTask:ReturnType<typeof requestReaderLayoutBatched>|undefined,cancelled=false;
    let completeLayouts:NativeBlockLayouts|undefined;
    const steps=(function*(){
      const prepared=previewCache.peek<{blocks:NotePreviewBlock[]}>('parse',[current.markdown])!;
      yield* noteBodyLayoutSteps(current.markdown,prepared.blocks,(block,index)=>previewCache.get('text:'+index,[block],()=>noteTextRows(block.markup,block.html,block.htmlContext)));
    })();
    const bodyPrepare=prepareTextLayout(steps,{key:block=>block.text,entry:block=>block,publish:({entries:bodyBlocks})=>{
      if(!bodyBlocks.length)return;
      bodyTask=requestReaderLayoutBatched(bodyBlocks,width,preset.body.fontSizeSp,scale,preset,args=>textLayout.layoutBatch(args),layouts=>{
        completeLayouts=layouts;
      },error=>logConsole.warn('Note body layout',String(error)),resolveFont,{firstBlocks:4,batchBlocks:16});
      // Keep the first fallback preview running while host batches arrive.
      // Reflow once at completion, including valid neighbors of failed inputs.
      void bodyTask.done.then(()=>{
        if(cancelled||!completeLayouts)return;
        const byText=new Map<string,readonly ParagraphLine[]>();
        for(const block of bodyBlocks){const lines=completeLayouts.get(block);if(lines?.length)byText.set(block.text,lines);}
        setNativeBody(byText);
      });
    }},{traceLabel:'note.bodyInputSlice'});
    void bodyPrepare.done.catch(error=>logConsole.warn('Note body prepare',String(error)));
    onCleanup(()=>{cancelled=true;bodyPrepare.cancel();bodyTask?.cancel();});
  });
  createEffect(()=>{
    const current=note(),preset=props.preset,width=props.width-28,resolveFont=fonts();
    setNativeHeader(undefined);
    if(!current||!preset||props.active===false||editing()||!hasCapability('text.layout'))return;
    const titleStyle=presetContentFont(preset,'title');
    const titleLines=watchTitleLines(current.title||'未命名笔记',width,value=>getOps().measureText(value,titleStyle.fontSlot)*titleStyle.scale);
    const titleBlock={type:'text' as const,style:'title' as const,text:titleLines.join('\n')};
    const subtitleBlock={type:'text' as const,style:'subtitle' as const,text:noteMetadata(current)};
    const metrics=getDisplayMetrics(),scale=metrics.physicalWidth/metrics.logicalWidth,alignment=headerAlignment(metrics),titleW=headerTitleMaxWidth(width,metrics);
    const headerTask=requestReaderLayoutBatched([titleBlock,subtitleBlock],width,preset.body.fontSizeSp,scale,preset,args=>{args[0]!.widthPx=Math.ceil(titleW*scale);args[0]!.align=alignment.textAlign;return textLayout.layoutBatch(args);},layouts=>{
      const title=layouts.get(titleBlock),subtitle=layouts.get(subtitleBlock);
      if(title?.every(line=>line.height!==undefined)&&subtitle?.every(line=>line.height!==undefined))setNativeHeader({title:title.reduce((sum,line)=>sum+line.height!,0),subtitle:subtitle.reduce((sum,line)=>sum+line.height!,0),titleLines:title,subtitleLines:subtitle});
    },error=>logConsole.warn('Note header layout',String(error)),resolveFont,{firstBlocks:2,batchBlocks:2});
    onCleanup(()=>headerTask.cancel());
  });
  const [editButtonVisible,setEditButtonVisible]=createSignal(true);
  const [editorAnchor,setEditorAnchor]=createSignal<number|undefined>();
  const titleColor=()=>props.preset?readerColor(resolvedReaderStyle(props.preset,"title").colorArgb):"#f5f5f5";
  const subtitleColor=()=>props.preset?readerColor(resolvedReaderStyle(props.preset,"subtitle").colorArgb):"#b6b6b6";
  const bodyColor=()=>props.preset?readerColor(props.preset.body.colorArgb):"#ffffff";
  const editBackground=()=>bodyColor().slice(0,7)+"24";
  const titleFont=()=>props.preset?presetContentFont(props.preset,"title"):{fontSlot:23,scale:1,lineHeight:25};
  const subtitleFont=()=>props.preset?presetContentFont(props.preset,"subtitle"):{fontSlot:0,scale:1,lineHeight:22};
  let editorClose=()=>{};
  let readVersion=0,disposed=false,deadline:ReturnType<typeof delay>|undefined;
  onCleanup(()=>{disposed=true;readVersion++;stopDownload();});
  function layoutFailed(current:MemoNote,error:unknown){
    logConsole.warn('Note preview',String(error));
    if(!disposed&&note()===current&&preparing())setProgress({stage:'error',message:'正文排版失败，请重试'});
  }
  const visible=()=>props.active!==false;
  let openedAt=Date.now(),resumeRead=false;
  // Fast local reads (including empty notes) never mount the animated page.
  const waitingForRead=()=>visible()&&!loaded()&&!progress();
  onFrame(()=>{
    if(waitingForRead()&&Date.now()-openedAt>=CONTENT_FAST_OPEN_MS)setProgress({stage:'preparing'});
  },waitingForRead);
  function startDownload(){
    setProgress({stage:'body'});
    if(deadline)return;
    const timer=deadline=delay(60000);
    const timeout=()=>{
      if(disposed||deadline!==timer)return;
      deadline=undefined;readVersion++;
      setProgress({stage:'error',message:CONTENT_DOWNLOAD_INTERRUPTED});
    };
    void timer.result.then(timeout,timeout);
  }
  function stopDownload(){
    const timer=deadline;deadline=undefined;timer?.cancel();
  }
  async function reload(id:string){
    const version=++readVersion;
    const current=()=>!disposed&&version===readVersion&&props.noteId===id&&!editing();
    try{
      let value=await traceServiceWork('note.readRequest',()=>props.repository.get(id));
      if(!current())return;
      if(value&&!value.markdown){
        if(!visible()){resumeRead=true;return;}
        const missing=missingMemoBody(value);
        setDownloadTitle(value.title);
        if(missing)startDownload();
        else {
          // Never block an empty memo on a cloud session or a metadata probe.
          stopDownload();setNote(value);setLoaded(true);setProgress(undefined);
        }
        const lookup=props.lookupBody?.(value);
        const load=await (missing?lookup:lookup?.catch(()=>undefined));
        if(!current())return;
        if(!visible()){resumeRead=true;return;}
        if(!load){
          if(missing)throw Error('client_note_body_unavailable');
          return;
        }
        startDownload();
        const markdown=await load();
        if(!current())return;
        if(!markdown)throw Error('client_note_body_unavailable');
        // A local edit or the background writer may have won before its
        // change notification reached this route. Prefer the durable row.
        const latest=await props.repository.get(id);
        if(!current())return;
        if(!latest||latest.markdown)value=latest;
        else if(latest.updatedAt!==value.updatedAt||latest.contentHash!==value.contentHash){
          void reload(id);return;
        }else value={...latest,markdown,plainText:phoneNotePlainText(markdown)};
      }
      stopDownload();
      traceServiceWork('note.setNote',()=>setNote(value));
      setProgress(undefined);setLoaded(true);
    }catch(error){
      if(!current())return;
      stopDownload();
      setProgress({stage:'error',message:classifyContentDownloadError(error).message});
    }
  }
  const retry=()=>{
    if(props.active===false||!props.noteId||progress()?.stage!=='error')return;
    setNote(null);setProgress({stage:'connecting'});void reload(props.noteId);
  };
  const detailVerticalPadding = listVerticalPadding(22, 10);
  const edit=()=>{const current=note();if(!current||editing())return;readerScroller.stop();setEditorSeed(current);setEditorAnchor(current?noteEditorAnchor(entries(),current.markdown,readerScroller.offset(),props.width,props.height,(text,slot)=>getOps().measureText(text,slot),{top:detailVerticalPadding,gap:0,horizontalInset:14}):undefined);setEditing(true);};
  let editPending=false;
  const requestEdit=()=>{
    if(props.active===false||download()||editing()||progress())return;
    if(props.transitionIdle?.()===false){editPending=true;return;}
    edit();
  };
  onFrame(()=>{
    if(!editPending||props.transitionIdle?.()===false)return;
    editPending=false;
    if(props.active!==false)requestEdit();
  },()=>editPending);
  const goBack=()=>{if(!editing())return false;editorClose();return true;};
  let modalRecoveryChecked=false;
  onMount(()=>setCreateMode(createdHere));
  createEffect(on(()=>props.noteId,id=>{
    if(editing())return;
    readVersion++;stopDownload();editPending=false;openedAt=Date.now();modalRecoveryChecked=false;resumeRead=false;
    setNote(null);setLoaded(false);setProgress(undefined);setDownloadTitle('');
    if(id)void reload(id);
  }));
  createEffect(on(()=>props.active,active=>{
    if(active===false&&deadline){
      readVersion++;stopDownload();resumeRead=true;
    }else if(active!==false&&resumeRead&&props.noteId&&!editing()){
      resumeRead=false;void reload(props.noteId);
    }
  },{defer:true}));
  createEffect(()=>{
    if(!loaded()||progress()||editing()||props.active===false||!note()||!inputKey||!props.inputRecovery||modalRecoveryChecked)return;
    modalRecoveryChecked=true;const recoveryId=props.noteId;
    const key=noteInputKey(inputKey,note());
    void Promise.all(['title','body'].map(part=>props.inputRecovery!.pending(`${key}:${part}`))).then(pending=>{
      if(!disposed&&props.noteId===recoveryId&&props.active!==false&&!editing()&&!progress()&&note()&&pending.some(Boolean)){setEditorSeed(note());setEditing(true);}
    }).catch(()=>{});
  });
  createEffect(on(()=>props.refreshKey,()=>{if(!editing()&&props.noteId)void reload(props.noteId);},{defer:true}));
  const entries=createMemo<ScrollEntry[]>(()=>{ const n=note(); if(!n)return[]; const metrics=getDisplayMetrics(),alignment=headerAlignment(metrics),titleStyle=titleFont(),subtitleStyle=subtitleFont(),contentWidth=props.width-28,titleWidth=headerTitleMaxWidth(contentWidth,metrics),titleLeft=headerOffsetX(contentWidth,titleWidth,metrics);const titleLines=watchTitleLines(n.title||"未命名笔记",contentWidth,value=>getOps().measureText(value,titleStyle.fontSlot)*titleStyle.scale);const measured=nativeHeader(),titleHeight=Math.max(32,measured?.title??titleLines.length*titleStyle.lineHeight),subtitleHeight=Math.max(22,measured?.subtitle??subtitleStyle.lineHeight),pixelScale=metrics.physicalWidth/metrics.logicalWidth;return [
    {height:titleHeight,render:()=>measured?.titleLines.length&&hasCapability('text.raster')?<View class="absolute top-[0] bottom-[0]" style={{insetL:titleLeft,width:titleWidth}}>{measured.titleLines.map((line,index)=>{const text=titleLines.join('\n').slice(line.start,line.visibleEnd),top=measured.titleLines.slice(0,index).reduce((sum,value)=>sum+(value.height??0),0),height=line.height??titleStyle.lineHeight;return <View class="absolute left-[0] right-[0]" style={{insetT:top,height}}><SystemTextLine pixelScale={pixelScale} options={{...line.paragraph,text,widthPx:Math.ceil(titleWidth*pixelScale),heightPx:Math.ceil(height*pixelScale),baselinePx:Math.ceil((line.baseline??height*.8)*pixelScale),fontSizePx:line.paragraph?.fontSizePx??titleStyle.scale*21.7*pixelScale,align:alignment.textAlign,paragraph:line.paragraph}} fallback={<Text class={alignment.round ? "absolute text-center" : "absolute text-left"} style={{width:titleWidth/titleStyle.scale,height:height/titleStyle.scale,fontSlot:titleStyle.fontSlot,scale:titleStyle.scale,originX:-.5,originY:-.5,lineHeight:height/titleStyle.scale,textColor:titleColor()}}>{text}</Text>}/></View>;})}</View>:<Text class={alignment.round ? "absolute text-center" : "absolute text-left"} style={{insetL:titleLeft,width:titleWidth/titleStyle.scale,height:titleHeight/titleStyle.scale,fontSlot:titleStyle.fontSlot,scale:titleStyle.scale,originX:-.5,originY:-.5,lineHeight:titleStyle.lineHeight/titleStyle.scale,textColor:titleColor()}}>{titleLines.join("\n")}</Text>},
    {height:10,render:()=>null},
    {height:subtitleHeight,render:()=>measured?.subtitleLines.length&&hasCapability('text.raster')?<View class="absolute inset-0">{measured.subtitleLines.map((line,index)=>{const text=noteMetadata(n).slice(line.start,line.visibleEnd),top=measured.subtitleLines.slice(0,index).reduce((sum,value)=>sum+(value.height??0),0),height=line.height??subtitleStyle.lineHeight;return <View class="absolute left-[0] right-[0]" style={{insetT:top,height}}><SystemTextLine pixelScale={pixelScale} options={{...line.paragraph,text,widthPx:Math.ceil(contentWidth*pixelScale),heightPx:Math.ceil(height*pixelScale),baselinePx:Math.ceil((line.baseline??height*.8)*pixelScale),fontSizePx:line.paragraph?.fontSizePx??subtitleStyle.scale*18*pixelScale,paragraph:line.paragraph}} fallback={<Text class="absolute" style={{width:contentWidth/subtitleStyle.scale,height:height/subtitleStyle.scale,fontSlot:subtitleStyle.fontSlot,scale:subtitleStyle.scale,originX:-.5,originY:-.5,lineHeight:height/subtitleStyle.scale,textColor:subtitleColor()}}>{text}</Text>}/></View>;})}</View>:<Text class="absolute" style={{width:contentWidth/subtitleStyle.scale,height:subtitleHeight/subtitleStyle.scale,fontSlot:subtitleStyle.fontSlot,scale:subtitleStyle.scale,originX:-.5,originY:-.5,lineHeight:subtitleStyle.lineHeight/subtitleStyle.scale,textColor:subtitleColor()}}>{noteMetadata(n)}</Text>},
    {height:10,render:()=>null},
    ...previewRows(),
    {height:42,render:()=>null}
  ]; });
  const readerScroller=createScroller({max:()=>Math.max(0,detailVerticalPadding*2+entries().reduce((sum,row)=>sum+row.height,0)-props.height)});
  const status=createMemo(()=>progress()??(preparing()&&!editing()?{stage:'preparing' as const}:undefined));
  return <Show when={!status()} fallback={<ContentDownloadingScreen preset={props.preset??defaultReaderPreset()} width={props.width} height={props.height}
    title={note()?.title||downloadTitle()||'备忘录'} progress={status()!} active={props.active!==false} onRetry={retry} onBack={props.onBack}/>}>
    <Show when={loaded()} fallback={<View class="absolute inset-0 items-center justify-center"><Text class="text-sm text-[#b6b6b6]">加载中…</Text></View>}><Show when={editing()} fallback={<Show when={note()} fallback={<View class="absolute inset-0 items-center justify-center"><Text class="text-sm text-[#b6b6b6]">备忘录不存在</Text></View>}><View class="absolute inset-0">{props.preset&&props.backgroundSnapshot&&<ReaderBackground background={props.preset.background} snapshot={props.backgroundSnapshot} width={props.width} height={props.height} active={props.active??true}/>}<ScrollEntries controller={readerScroller} height={props.height} entries={entries().slice(0,4)} indexedEntries={previewIndexed()} footerEntries={entries().slice(-1)} padding={14} verticalPadding={detailVerticalPadding} gap={0} inputActive={()=>!download()} onOffsetChange={(previous,current)=>setEditButtonVisible(current<=0||current<previous)} ref={value=>props.ref?.({...value,goBack})}/><NoteEditButton width={props.width} height={props.height} active={()=>props.active!==false&&!download()} visible={editButtonVisible} backOffset={props.backOffset} onEdit={requestEdit} background={editBackground()} color={bodyColor()}/><Show when={download()}><DownloadPhoneAppDialog width={props.width} height={props.height} operation="同步备忘录" onDismiss={()=>setDownload(false)} onError={message=>props.onError?.(message)}/></Show></View></Show>}>
    <NoteInlineEditor width={props.width} height={props.height} repository={props.repository} initial={editorSeed()} initialSelection={editorAnchor()} active={props.active} fallbackInput={props.input} inputRecovery={props.inputRecovery} onSaved={saved=>{setNote(saved);props.onNoteIdentity?.(saved.noteId);}} onCloseStart={props.onCloseStart} onClose={saved=>{if(saved)setNote(saved);readerScroller.scrollTo(readerScroller.offset(),{immediate:true});setEditorAnchor(undefined);if(!createdHere){setEditButtonVisible(true);setEditing(false);}else props.onBack();}} onError={message=>props.onError?.(message)} ref={(value:NoteInlineEditorHandle)=>{editorClose=value.close;props.ref?.({goBack,editorClose});}}/>
  </Show></Show></Show>;
}

export interface NoteActionsHandle { scroller:Scroller; goBack:()=>boolean }
export interface NoteActionsScreenProps extends BaseProps { noteId:string; refreshKey?:number; onDone:()=>void; ref?:(value:NoteActionsHandle)=>void }

function MoveNoteDialog(props:{
  width:number; height:number; busy:boolean; note:MemoNote; folders:MemoFolder[];
  onMove:(folderId:string|null)=>void; onCancel:()=>void; ref:(scroller:Scroller)=>void;
}) {
  const scale=()=>Math.min(1,props.width/233,props.height/233);
  const heading=()=>28*scale(), rowHeight=()=>42*scale(), gap=()=>4*scale(), footer=()=>34*scale();
  const listHeight=()=>rowHeight()+(props.folders.length?rowHeight()+gap():0);
  const panel=()=>{
    const height=heading()+listHeight()+footer();
    return safeTopBlock(props.width,props.height,()=>height,{
      minTop:(props.height-height)/2,maxWidth:168*scale(),
    })!;
  };
  const option=(folderId:string|null,name:string):ScrollEntry=>{
    const selected=folderId===props.note.folderId;
    const label=selected?`${name}（当前位置）`:name;
    return {height:rowHeight(),render:()=>(
      <View class="absolute inset-0 rounded-[14] bg-[#2a2a2a] items-center justify-center overflow-hidden active:scale-96"
        onPress={selected||props.busy?undefined:()=>props.onMove(folderId)}
        focusable={!selected&&!props.busy} accessibilityRole="button" accessibilityLabel={label}
        accessibilityState={{selected,disabled:selected||props.busy}}>
        <Text class="text-sm" style={{textColor:selected?"#999999":"#f5f5f5"}}>{label}</Text>
      </View>
    )};
  };
  const entries=createMemo(()=>[option(null,"未分类"),...props.folders.map(folder=>option(folder.folderId,folder.name))]);
  return <View class="absolute inset-0 bg-black" onPress={()=>{}}>
    <View debugName="MoveNoteDialog" class="absolute rounded-[16] bg-[#1c1f21]"
      style={{insetL:panel().x,insetT:panel().y,width:panel().width,height:panel().height}}>
      <View class="absolute left-[0] right-[0] top-[0] items-center justify-center" style={{height:heading()}}>
        <Text class="text-sm text-[#f5f5f5]" accessibilityRole="header">移动到</Text>
      </View>
      <View class="absolute left-[0] right-[0]" style={{insetT:heading(),height:listHeight()}}>
        <VariableList height={listHeight()} gap={gap()} padding={8*scale()} verticalPadding={0} entries={entries()}
          accessibilityLabel="备忘录文件夹" inputActive={()=>!props.busy} ref={value=>props.ref(value.scroller)}/>
      </View>
      <View class="absolute left-[8] right-[8] bottom-[0] items-center justify-center active:scale-96"
        style={{height:footer()}} onPress={props.busy?undefined:props.onCancel}
        focusable={!props.busy} accessibilityRole="button" accessibilityLabel="返回">
        <Text class="text-sm text-[#b6b6b6]">返回</Text>
      </View>
    </View>
  </View>;
}

export function NoteActionsScreen(props: NoteActionsScreenProps) {
  const [note,setNote]=createSignal<MemoNote|null>(null), [folders,setFolders]=createSignal<MemoFolder[]>([]), [selectingFolder,setSelectingFolder]=createSignal(false), [confirmDelete,setConfirmDelete]=createSignal(false), [busy,setBusy]=createSignal(false);
  const actionsActive=()=>!selectingFolder()&&!confirmDelete()&&!busy();
  let folderScroller:Scroller|undefined;
  let readVersion=0,disposed=false;
  onCleanup(()=>{disposed=true;readVersion++;});
  const reload=async()=>{const version=++readVersion;try{const [value,groups]=await Promise.all([props.repository.get(props.noteId),props.repository.listFolders()]);if(disposed||version!==readVersion)return;setNote(value);setFolders(groups);if(!value){setSelectingFolder(false);setConfirmDelete(false);}}catch(e){if(!disposed&&version===readVersion)fail(props,e);}};
  onMount(()=>void reload());
  createEffect(on(()=>props.refreshKey,()=>void reload(),{defer:true}));
  const act=async(operation:()=>Promise<unknown>)=>{if(busy())return;setBusy(true);try{await operation();props.onDone();}catch(e){fail(props,e);}finally{if(!disposed)setBusy(false);}};
  const button=(label:string,onPress:()=>void,danger=false,enabled=true)=><View onPress={enabled&&actionsActive()?onPress:undefined} focusable={enabled&&actionsActive()} accessibilityHidden={!actionsActive()} accessibilityRole="button" accessibilityLabel={label} style={{insetL:(props.width-160)/2-9}} class="absolute top-[0] w-[160] h-[48] rounded-[47] bg-[#2a2a2a] items-center justify-center active:scale-96"><Text class={danger?"text-[17px] leading-[23px] text-[#e54d4d]":enabled?"text-[17px] leading-[23px] text-[#f5f5f5]":"text-[17px] leading-[23px] text-[#999999]"}>{label}</Text></View>;
  // Visible content is the centred 160-wide pill, not the full 215-wide row.
  const pill={x:(props.width-160)/2-9,y:0,width:160,height:48};
  const entries:ScrollEntry[]=[
    {height:48,bounds:pill,render:()=>button(note()?.pinned?"取消置顶":"置顶",()=>void act(()=>props.repository.setPinned(props.noteId,!note()?.pinned)),false,!!note())},
    {height:48,bounds:pill,render:()=>button("移动到…",()=>setSelectingFolder(true),false,!!note())},
    {height:48,bounds:pill,render:()=>button("删除",()=>setConfirmDelete(true),true,!!note())},
    {height:48,bounds:pill,render:()=>button("取消",props.onDone)},
  ];
  const goBack=()=>{if(confirmDelete()){setConfirmDelete(false);return true;}if(selectingFolder()){setSelectingFolder(false);return true;}return false;};
  return <View class="absolute inset-0 bg-black">
    <ScrollEntries height={props.height} entries={entries} gap={8} padding={9} verticalPadding={22}
      inputActive={actionsActive} ref={value=>props.ref?.({
        get scroller(){return selectingFolder()&&folderScroller?folderScroller:value.scroller;},goBack,
      })}/>
    <Show when={selectingFolder()&&note()}>
      {current=><MoveNoteDialog width={props.width} height={props.height} busy={busy()} note={current()} folders={folders()}
        ref={value=>{folderScroller=value;}} onCancel={()=>setSelectingFolder(false)}
        onMove={folderId=>void act(()=>props.repository.move(props.noteId,folderId))}/>}
    </Show>
    <Show when={confirmDelete()}><DeleteConfirmDialog width={props.width} height={props.height} title="删除备忘录" message="删除后会从本机和下次同步中移除此备忘录" busy={busy()} onCancel={()=>setConfirmDelete(false)} onConfirm={()=>void act(()=>props.repository.delete(props.noteId))}/></Show>
  </View>;
}

export const NotesScreen = NotesListScreen;
export default NotesListScreen;
