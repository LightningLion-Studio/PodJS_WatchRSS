import {progressiveReaderAllowed,refreshWatchClientFeatures} from '../cloud/client-features-host';
import {debugGate} from '../debug/gate';
import frameworkLock from '../../framework.lock.json';
import {watchAppVersion} from '../core/app-version';
import {resolvedReaderStyle,type TypographyRole} from '../reader/preset';
import {localPageIndex} from '../reader/book-page-index';
import {atlasWidthBatch} from '@podjs/framework/progressive-pages';
import {ProgressiveBook,type BookPosition} from '../reader/progressive-book';
import type {ReadingProgress} from '../reader/types';
import {isSyncV3Book} from '../sync-v3/book-id';
import {onMemoryTrim,memoryPressureLevel} from '@podjs/framework/memory';
import {WindowedReaderDocument,needsReaderWindows} from '../reader/windowed-document';
import {rectInsideCircle} from "./safe-qr-layout.ts";
import {readerMediaRatio} from '../reader/media-geometry.ts';
import {AutoPageClock} from "../reader/auto-page.ts";
import {ReaderBookPage} from "./ReaderBookPage.tsx";
import {createBookPaginator,bookPageForAnchor,type PageAnchor} from "../reader/pagination.ts";
import {contentRows} from "../reader/content-layout.ts";
import {AutoScrollAwakeLease} from "../reader/keep-awake.ts";
import {displayPower} from "@podjs/framework/services";
import {lifecycle} from "@podjs/framework/watch";
import {traceServiceWork} from "@podjs/framework/service-trace";
import {createWindowValue} from "@podjs/framework/windowed-list";
import {createSystemTextCache,createSystemTextPrefetch} from "@podjs/framework/text";
import {createFontGeometryRevision} from "@podjs/framework/font-geometry";
import {adjacentPageTextOptions} from '../reader/page-text-prefetch.ts';
import {prepareTextLayout} from "@podjs/framework/text";
import {readerRowKey} from "../reader/content-layout.ts";
import {readerWindowEntries} from "../reader/window-entries.ts";
import {updateSystemCarets} from "../reader/system-carets.ts";
import {appLogger} from '../logs/app-logger.ts';
import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('ReaderBody');
import {ReaderBackground,useReaderBackgrounds} from "./ReaderBackground.tsx";
import {useReaderFonts} from "./reader-fonts.ts";
import type {ReaderRow} from "../reader/content-layout.ts";
import { ImportedReaderDocument, importedByteTarget, importedCharForByte } from "../reader/imported-document.ts";
import type { ImportedTextHandle } from "../reader/imported-text.ts";
import type {SpeechHighlight} from "../reader/speech-highlight.ts";
import {contentHighlightRects,highlightCenter} from "../reader/speech-highlight-layout.ts";
import type { ReaderPreset } from "../reader/preset.ts";
import { readerColor } from "../reader/content-layout.ts";
import { requestReaderLayout, requestReaderLayoutBatched } from "../reader/platform-layout.ts";
import type { NativeBlockLayouts } from "../reader/content-layout.ts";
import { delay, textLayout } from "@podjs/framework/services";
import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack, batch, Show } from "solid-js";
import { Image, Text, View } from "@pocketjs/framework/components";
import { ScrollEntries, type ScrollEntry, type PositionedScrollEntry } from "./ScrollEntries.tsx";
import { RemoteImage } from "./RemoteImage.tsx";
import { getOps } from "@pocketjs/framework/host";
import { resolveUrl } from "../core/parser.ts";
import type { ContentBlock } from "../reader/content.ts";
import { createContentLayouter } from "../reader/content-layout.ts";
import { documentAnchorAt, offsetForDocumentAnchor } from "../reader/document-layout.ts";
import { createScroller, type Scroller } from "@pocketjs/framework/kinetics";
import { onFrame } from "@pocketjs/framework/lifecycle";
import { kv, onLifecycleCheckpoint, __onHostEvent, getDisplayMetrics, getFontMetrics, hasCapability } from "@podjs/framework/watch";
import { AutoScrollController, ReadingProgressStore } from "../reader/index.ts";
import { pressedSpeechAnchor, type SpeechAnchor } from "../reader/speech-segments.ts";
import {readerReachedBottom} from "../reader/watch-later-completion.ts";
import {legacyProgressWithPreciseRecovery,PreciseLifecycleReadingProgressStore,type ProgressSaveMode} from "../reader/precise-lifecycle-progress.ts";
import {normalizeReadingProgress} from "../reader/progress.ts";
import {ReadingProgressWriteQueue} from "../reader/progress-write-queue.ts";
import {ReaderTextRow,createReaderTextEnvironment} from "./ReaderTextRow.tsx";


export interface ReaderBodyHandle {
  tap:()=>void;
  ready?:()=>boolean;
  scroller:Scroller;
  playing:()=>boolean;
  setPlaying:(value:boolean)=>void;
  pause:()=>void;
  manualScroll:()=>void;
  reachedBottom:()=>boolean;
  flushProgress:()=>Promise<void>;
}
type ReaderBodyProps={
  pageMode?:boolean;
  progressivePagination?:boolean;
  fitRoundText?:boolean;
  touchOrigin?:{left:number;top:number};
  onMoving?:(moving:boolean)=>void;
  syncV3ReadingProgress?:import('./service').AppServices['syncV3ReadingProgress'];
  progressStore?:Pick<ReadingProgressStore,"load"|"save">;
  imported?:{handle:ImportedTextHandle;read:(index:number)=>Promise<string|null>};
  onImportedError?:()=>void;
  preset?:ReaderPreset;
  highlight?:SpeechHighlight; speechPlaying?:boolean; speechTitleCenter?:number; highlightColor?:string;
  header?:ScrollEntry[]; footer?:ScrollEntry[];
  articleId:string; top?:number; text:string; blocks:ContentBlock[]; baseUrl?:string; width:number; height:number; lineHeight:number;
  offlineMedia?:Record<string,string>;
  fontSize:number; onMedia:(block:Exclude<ContentBlock,{type:"text"}>)=>void; active:boolean; autoStart:boolean; keepAwake?:boolean; speed:number; pageSeconds?:number;
  onControls:(handle:ReaderBodyHandle)=>void; onError:(message:string)=>void;
  onSpeechControls?:(anchor?:SpeechAnchor)=>void;
  ref:(handle:ReaderBodyHandle)=>void;
};
function ReaderBodyImpl(props:ReaderBodyProps&{
  progressiveReader?:boolean;
  initialProgress?:ReadingProgress;
  progressWrites?:ReadingProgressWriteQueue;
  onProgressUnmount?:(progress:ReadingProgress|undefined)=>void;
}) {
  const progressivePage=props.progressiveReader===true&&props.pageMode===true;
  const textCache=createSystemTextCache();
  const fontGeometry=createFontGeometryRevision([0,1,2,3,7,8,10,33,34,35,36,37]);
  const textEnvironment=createMemo(()=>{
    // Re-read host facts when the reader configuration changes.
    props.width;props.fontSize;props.preset;
    return Object.assign(createReaderTextEnvironment(),{revision:fontGeometry()});
  });
  const normalizedTextLength=createMemo(()=>props.text.replace(/\r\n?/g,"\n").length);
  const fonts=useReaderFonts();const backgrounds=useReaderBackgrounds();
  const [ratios,setRatios]=createSignal<Record<number,number>>({});
  const layoutContent=createContentLayouter((text,slot)=>getOps().measureText(text,slot),(text,slot,width)=>getOps().wrapText?.(text,slot,width),getFontMetrics);
  const [nativeLayouts,setNativeLayouts]=createSignal<NativeBlockLayouts>(new Map());
  const [nativeReady,setNativeReady]=createSignal(false);
  const [progressLoaded,setProgressLoaded]=createSignal(false);
  let latestNativeLayouts:NativeBlockLayouts=new Map(),prefixPreparing=false,preparationRevision=0;
  const [importedRevision,setImportedRevision]=createSignal(0);
  const importedTasks=new Set<{cancel():void}>();
  let importedReadFailed=false;
  const reportImportedError=(error:unknown)=>{
    if(importedReadFailed&&props.onImportedError)props.onImportedError();
    else props.onError(String(error));
  };
  const imported=props.imported?new ImportedReaderDocument(props.imported.handle,async index=>{
    try{const text=await props.imported!.read(index);if(text===null)throw new Error("加载失败可重试");return text;}
    catch{importedReadFailed=true;throw new Error("加载失败可重试");}
  },async block=>{
    if(progressivePage)return {rows:[],height:0,textLength:0};
    const width=props.width-28,size=props.fontSize,preset=props.preset;
    let lines:NativeBlockLayouts= new Map();
    if(hasCapability("text.layout")){
      const metrics=getDisplayMetrics();
      const task=requestReaderLayout([block],width,size,metrics.physicalWidth/metrics.logicalWidth,preset,args=>textLayout.layout(args),value=>{lines=value;},error=>logConsole.warn("Imported paragraph layout",String(error)),fonts());
      importedTasks.add(task);try{await task.done;}finally{importedTasks.delete(task);}
    }
    return layoutContent([block],width,size,{},preset,lines);
  },()=>setImportedRevision(value=>value+1)):undefined;
  let previousWindowed:WindowedReaderDocument|undefined;
  const windowed=createMemo(()=>{
    const source=props.blocks,enabled=!props.imported&&!props.pageMode&&needsReaderWindows(source);
    const previous=previousWindowed;
    const anchor=previous?untrack(()=>documentAnchorAt(previous.layout(),scroller.offset(),headerHeight())):undefined;
    previous?.close();
    const document=enabled?new WindowedReaderDocument(source,async parts=>{
      const width=props.width-28,size=props.fontSize,preset=props.preset,values=parts.map(part=>part.block);
      let lines:NativeBlockLayouts=new Map();
      if(hasCapability('text.layout')){
        const metrics=getDisplayMetrics();
        const task=requestReaderLayoutBatched(values,width,size,metrics.physicalWidth/metrics.logicalWidth,preset,args=>textLayout.layoutBatch(args),value=>{lines=value;},error=>logConsole.warn('Reader window layout',String(error)),fonts());
        importedTasks.add(task);try{await task.done;}finally{importedTasks.delete(task);}
      }
      return parts.map(part=>{const ratio=ratios()[part.blockIndex];return layoutContent([part.block],width,size,ratio===undefined?{}:{0:ratio},preset,lines,props.height);});
    },()=>setImportedRevision(value=>value+1)):undefined;
    previousWindowed=document;
    if(previous&&document&&anchor){setRestored(false);void Promise.resolve().then(async()=>{await document.ensureAnchor(anchor);if(disposed||windowed()!==document)return;scroller.scrollTo(offsetForDocumentAnchor(document.layout(),anchor,headerHeight(),max()),{immediate:true});setRestored(true);}).catch(error=>props.onError(String(error)));}
    return document;
  });
  // Paging and a speech hit test can request a full block snapshot. Continuous
  // imported text has one known style and needs only the visible chunk rows.
  const blockSnapshot=createMemo(()=>{importedRevision();return {value:undefined as ContentBlock[]|undefined};});
  const blocks=()=>imported?(blockSnapshot().value??=imported.blocks()):props.blocks;
  const styleForText=(row:ReaderRow)=>{
    const block=!imported&&props.blocks[row.blockIndex];
    return block&&block.type==="text"?block.style:"body";
  };
  let initialImportedLayout=true;
  createEffect(()=>{
    const configuration=[props.width,props.fontSize,props.preset,fonts(),ratios()];const document=windowed();
    if(initialImportedLayout){initialImportedLayout=false;return;}
    if(imported)void imported.relayout().catch(error=>props.onError(String(error)));
    if(document)void document.relayout().catch(error=>props.onError(String(error)));
  });
  createEffect(()=>{
    if(progressivePage||imported||windowed())return;
    const blocks=props.blocks,width=props.width-28,size=props.fontSize,preset=props.preset;
    latestNativeLayouts=new Map();
    batch(()=>{setNativeReady(false);setNativeLayouts(new Map());});
    if(!hasCapability("text.layout")){setNativeReady(true);return;}
    const metrics=getDisplayMetrics(),pixelScale=metrics.physicalWidth/metrics.logicalWidth;
    let cancelled=false,first=true,complete:NativeBlockLayouts=new Map();
    const task=requestReaderLayoutBatched(blocks,width,size,pixelScale,preset,args=>textLayout.layoutBatch(args),value=>{
      complete=value;latestNativeLayouts=value;
      if(first){first=false;setNativeLayouts(value);}
    },error=>logConsole.warn("Reader paragraph layout",String(error)),fonts());
    void task.done.then(()=>{if(!cancelled)batch(()=>{setNativeLayouts(complete);setNativeReady(true);});});
    onCleanup(()=>{cancelled=true;task.cancel();});
  });
  const [prepared,setPrepared]=createSignal<{layout:ReturnType<typeof layoutContent>;entries:PositionedScrollEntry[];indices:ReadonlyMap<string,number>;complete:boolean;scope:ContentBlock[]}|undefined>();
  createEffect(()=>{
    if(progressivePage||imported||windowed())return;
    if(!progressLoaded())return;
    const native=nativeLayouts(),source=props.blocks,width=props.width-28,size=props.fontSize,preset=props.preset,ratio=ratios(),complete=nativeReady(),viewportHeight=props.height;
    // Native-capable hosts can show their first shaped paragraphs without
    // wrapping the unseen tail in the atlas first. Saved anchors wait for the
    // complete document; portable hosts and failed paragraphs use Rust wrap.
    let input=source;
    if(!complete){
      if(!native.size||pendingProgress&&(pendingProgress.textAnchor||pendingProgress.progress>0))return;
      const end=source.findIndex(block=>block.type==='text'&&!native.has(block));
      input=end<0?source:source.slice(0,end);
      if(!input.length)return;
    }
    const publishPrefix=(snapshot:{entries:PositionedScrollEntry[];indices:ReadonlyMap<string,number>;layout?:ReturnType<typeof layoutContent>})=>{
      if(pendingProgress&&(pendingProgress.textAnchor||pendingProgress.progress>0))return;
      const rows=snapshot.entries.map(entry=>entry.data as ReaderRow),last=rows.at(-1);
      const geometry=snapshot.layout??{rows,height:last?last.top+last.height:0,textLength:0};
      // A replacement preparation can start at row zero while the reader is
      // already farther down. Never shrink the published window to that prefix.
      if(geometry.height<(untrack(prepared)?.layout.height??0))return;
      setPrepared({...snapshot,layout:geometry,complete:false,scope:source});
    };
    const first=!untrack(prepared),revision=++preparationRevision;prefixPreparing=true;
    const task=prepareTextLayout(layoutContent.steps(input,width,size,ratio,preset,native,viewportHeight),{key:readerRowKey,entry:makeEntry,
      preview:first?{rows:16,publish:publishPrefix}:undefined,
      progress:!props.pageMode?{rows:64,publish:publishPrefix}:undefined,
      publish:snapshot=>{
        const progress=pendingProgress;
        if(complete&&progress&&(progress.textAnchor||progress.progress>0)){
          pendingProgress=undefined;
          const anchor=progress.textAnchor??{character:progress.progress*normalizedTextLength(),fraction:0};
          const maximum=Math.max(0,headerHeight()+snapshot.layout.height+footerHeight()-props.height);
          const offset=offsetForDocumentAnchor(snapshot.layout,anchor,headerHeight(),maximum);
          // Commit geometry and saved position together, so the window mounts
          // only the saved viewport. Later native/image reflows retain its keys.
          batch(()=>{setPrepared({...snapshot,complete,scope:source});scroller.scrollTo(offset,{immediate:true});});
          lastOffset=scroller.offset();setRestored(true);setPlaying(props.autoStart,false);
        }else if(complete)setPrepared({...snapshot,complete,scope:source});else publishPrefix(snapshot);
      }});
    void task.done.then(()=>{if(revision===preparationRevision)prefixPreparing=false;},error=>{if(revision===preparationRevision)prefixPreparing=false;logConsole.warn("Reader layout preparation",String(error));});
    onCleanup(()=>task.cancel());
  });
  const layout=createMemo(()=>{importedRevision();return imported?.layout()??windowed()?.layout()??prepared()?.layout??{rows:[],height:0,textLength:0};});

  const [pageAnchor,setPageAnchor]=createSignal<PageAnchor>();
  const [initialPagePosition,setInitialPagePosition]=createSignal<BookPosition>();
  const [progressiveBook,setProgressiveBook]=createSignal<ProgressiveBook>();
  const [bookRevision,setBookRevision]=createSignal(0);
  const bookPosition=()=>pageAnchor()??initialPagePosition();
  const [pageDirection,setPageDirection]=createSignal<1|-1>(1);
  const [memoryPressure,setMemoryPressure]=createSignal(memoryPressureLevel());
  const [pageForeground,setPageForeground]=createSignal(lifecycle()==="active");
  const round=()=>getDisplayMetrics().shape==='round';
  const measurePageText=(text:string,slot:number)=>getOps().measureText(text,slot);
  const measureBatch=atlasWidthBatch(measurePageText);
  const paginateCached=createBookPaginator(measurePageText);
  onCleanup(onMemoryTrim(5,level=>{setMemoryPressure(level);const document=windowed();if(document)document.trimMemory(documentAnchorAt(document.layout(),scroller.offset(),headerHeight()),level);if(level>0){layoutContent.trimMemory();paginateCached.trimMemory();}}));
  let previousFontGeometry=fontGeometry(),previousBookFonts=fonts();
  createEffect(()=>{
    if(!progressivePage)return;
    const revision=fontGeometry(),resolveFont=fonts(),preset=props.preset;
    const roles:TypographyRole[]=['title','subtitle','quote','code','link'];
    const fontVersion=JSON.stringify([watchAppVersion,frameworkLock.revision,revision,getDisplayMetrics(),
      [0,1,2,3,7,8,10,33,34,35,36,37].map(getFontMetrics),
      preset&&[resolveFont(preset.body),...roles.map(role=>resolveFont(resolvedReaderStyle(preset,role)))]]);
    const book=new ProgressiveBook(blocks(),{
      width:props.width,height:props.height,round:round(),fontSize:props.fontSize,preset:props.preset,
      ratios:ratios(),header:props.header?.map(entry=>entry.height),footer:props.footer?.map(entry=>entry.height),
      unloaded:imported?index=>imported.text(index)===undefined:undefined,
      measure:measurePageText,measureBatch,pageIndex:localPageIndex(kv,props.articleId,fontVersion),
    },()=>setBookRevision(value=>value+1),reportImportedError);
    setProgressiveBook(book);
    onCleanup(()=>book.close());
  });
  const pageWarm=()=>props.active&&pageForeground()&&memoryPressure()===0;
  createEffect(()=>{
    const book=progressiveBook(),position=bookPosition(),direction=pageDirection(),warm=pageWarm();
    bookRevision();
    if(book&&position)book.focus(position,normalizedTextLength(),direction,warm);
  });
  createEffect(()=>{
    const book=progressiveBook();
    if(!book||!bookPosition()||!pageWarm()||playing())return;
    const idle=delay(1500);
    void idle.result.then(()=>book.setFarPreparation(true),()=>{});
    onCleanup(()=>{idle.cancel();book.setFarPreparation(false);});
  });
  const failedPageLayout=()=>{bookRevision();return progressiveBook()?.layoutFailed===true;};
  const pagePreview=createMemo(()=>{
    const target=bookPosition();
    if(target)return progressiveBook()?.preview(target,normalizedTextLength());
  });
  const totalBookPages=()=>{bookRevision();return progressiveBook()?.totalPages;};
  const progressiveViewport=createMemo(()=>{
    const book=progressiveBook(),position=bookPosition();
    bookRevision();
    if(book&&position)return book.viewport(position,normalizedTextLength(),pageWarm());
  });
  const bookPages=createMemo(()=>{
    if(progressivePage)return progressiveViewport()?.pages??[];
    if(!props.pageMode)return [];
    const revision=fontGeometry(),resolver=fonts();
    if(revision!==previousFontGeometry||resolver!==previousBookFonts){
      paginateCached.trimMemory();
      previousFontGeometry=revision;previousBookFonts=resolver;
    }
    return paginateCached(blocks(),{width:props.width,height:props.height,ratios:ratios(),round:round(),fontSize:props.fontSize,preset:props.preset,header:props.header?.map(entry=>entry.height),footer:props.footer?.map(entry=>entry.height),unloaded:imported?index=>imported.text(index)===undefined:undefined});
  });
  const bookPageIndex=createMemo(()=>progressivePage?progressiveViewport()?.index??0:bookPageForAnchor(bookPages(),pageAnchor()??{section:'header',character:0,blockIndex:0,sourceStart:0,sectionOffset:0}));
  const bookPage=()=>bookPages()[bookPageIndex()];
  const bookAtEnd=()=>progressivePage?progressiveViewport()?.atEnd===true:bookPageIndex()===bookPages().length-1;
  let lastBookAnchor:PageAnchor|undefined;
  createEffect(()=>{if(props.pageMode&&bookPage())lastBookAnchor=bookPage()!.anchor;});
  const [systemCarets,setSystemCarets]=createSignal<ReadonlyMap<ReaderRow,readonly number[]>>(new Map());
  const highlightRects=createMemo(()=>{
    const highlight=props.highlight;
    // Caret delivery must not invalidate every mounted row when speech is absent.
    if(!highlight)return new Map<ReaderRow,{left:number;top:number;width:number;height:number}>();
    return contentHighlightRects(layout(),imported&&highlight.importedChunkIndex!==undefined?{...highlight,contentBlockIndex:highlight.importedChunkIndex}:highlight,props.width-28,(text,slot)=>getOps().measureText(text,slot),systemCarets());
  });
  const headerHeight=()=>props.header?.reduce((sum,row)=>sum+row.height,0)??0;
  const footerReady=()=>!!imported||!!windowed()||!!props.pageMode||prepared()?.complete===true;
  const footerHeight=()=>footerReady()?(props.footer?.reduce((sum,row)=>sum+row.height,0)??0):0;
  const max=()=>Math.max(0,headerHeight()+layout().height+footerHeight()-props.height);
  const scroller=createScroller({max});
  const controller=new AutoScrollController(0,offset=>scroller.scrollTo(offset,{immediate:true}));
  const [playing,setPlayingState]=createSignal(false),[restored,setRestored]=createSignal(false),[feedback,setFeedback]=createSignal("");
  const localProgress=props.progressStore??new ReadingProgressStore({get:async key=>kv.get<string>(key)??null,set:async(key,value)=>{kv.set(key,value);}});
  const versionedProgress=localProgress as typeof localProgress&{
    loadVersioned?:(id:number)=>Promise<ReadingProgress>;
    saveVersionedSnapshot?:(id:number,value:ReadingProgress,mode:ProgressSaveMode)=>Promise<boolean>;
  };
  const precise=new PreciseLifecycleReadingProgressStore<string>({
    load:id=>isSyncV3Book(id)&&props.syncV3ReadingProgress?props.syncV3ReadingProgress.load(id):
      versionedProgress.loadVersioned?versionedProgress.loadVersioned(Number(id)):localProgress.load(Number(id)),
    saveSnapshot:async(id,value,mode,recoverForLegacy)=>{
      if(isSyncV3Book(id)&&props.syncV3ReadingProgress){
        if(mode==='anchor'&&!recoverForLegacy)return false;
        // Sync v3 persists a progress ratio. Convert an old local anchor to
        // that ratio when opening with the legacy reader.
        if(props.syncV3ReadingProgress.saveSnapshotConfirmed)return props.syncV3ReadingProgress.saveSnapshotConfirmed(id,value);
        await props.syncV3ReadingProgress.saveSnapshot(id,value);
        const saved=await props.syncV3ReadingProgress.load(id);
        return saved.updatedAt===value.updatedAt&&saved.progress===Math.round(value.progress*1_000_000)/1_000_000;
      }
      if(mode&&versionedProgress.saveVersionedSnapshot)return versionedProgress.saveVersionedSnapshot(Number(id),value,mode);
      const local=localProgress as typeof localProgress & Partial<Pick<ReadingProgressStore,'saveSnapshot'>>;
      if(local.saveSnapshot)await local.saveSnapshot(Number(id),value);
      else await local.save(Number(id),value.offset,value.progress,value.textAnchor,value.importedAnchor);
      return true;
    },
  },kv);
  const legacy=legacyProgressWithPreciseRecovery<string>({
    load:id=>isSyncV3Book(id)&&props.syncV3ReadingProgress?props.syncV3ReadingProgress.load(id):localProgress.load(Number(id)),
    saveSnapshot:(id,value)=>{
      if(isSyncV3Book(id)&&props.syncV3ReadingProgress)return props.syncV3ReadingProgress.saveSnapshot(id,value);
      const local=localProgress as typeof localProgress & Partial<Pick<ReadingProgressStore,'saveSnapshot'>>;
      return local.saveSnapshot?local.saveSnapshot(Number(id),value):local.save(Number(id),value.offset,value.progress,value.textAnchor,value.importedAnchor);
    },
  },kv,props.articleId,()=>precise.load(props.articleId,true));
  const writes=props.progressWrites??new ReadingProgressWriteQueue();
  let initialBookProgress:ReadingProgress|undefined;
  const [lastManualScroll,setLastManualScroll]=createSignal(-Infinity);
  const [scrolling,setScrolling]=createSignal(false);
  let followingSpeech=false;
  const manualScroll=()=>{followingSpeech=false;setLastManualScroll(Date.now());handle.pause();};
  let disposed=false,foreground=lifecycle()==="active",lastFrame=0,lastSave=0,lastOffset=-1,pageTurnAt=0;
  const autoPages=new AutoPageClock();
  let pageTimer:ReturnType<typeof delay>|undefined;
  function resetPageClock(){
    autoPages.reset();
    const timer=pageTimer;pageTimer=undefined;timer?.cancel();
  }
  const awake=new AutoScrollAwakeLease((owner,active)=>hasCapability("display.power")?displayPower.keepAwake(owner,active):Promise.resolve(),()=>appLogger.w("ReaderAutoScroll","Display lease update failed"));
  const syncAwake=()=>awake.update({enabled:props.keepAwake===true,scrolling:playing()&&restored(),active:props.active,foreground});
  createEffect(()=>{void syncAwake();});
  let tapTimer:(()=>void)|undefined,feedbackTimer:(()=>void)|undefined;
  const schedule=(milliseconds:number,callback:()=>void)=>{const timer=delay(Math.max(1,milliseconds));void timer.result.then(callback,()=>{});return ()=>timer.cancel();};
  createSystemTextPrefetch(()=>{
    if(!props.pageMode||!props.active||!restored()||!pageForeground()||memoryPressure()>0)return;
    return adjacentPageTextOptions(bookPages(),bookPageIndex(),blocks(),props.fontSize,props.preset,fonts(),textEnvironment(),pageDirection());
  },textCache);
  let loadedStateVersion:string|undefined;
  let lastPageProgress:ReadingProgress|undefined;
  let movementSequence=0,pageMovement=0,lastPageProgressMovement=0,confirmedMovement=0;
  const hasValidPage=()=>!!bookPage()&&bookPage()?.loading===undefined;
  let observedScrollOffset=0;
  createEffect(()=>{
    if(props.progressiveReader&&!progressivePage&&restored())observedScrollOffset=untrack(scroller.offset);
  });
  const currentMovement=()=>{
    if(progressivePage)return hasValidPage()?pageMovement:lastPageProgressMovement;
    const offset=scroller.offset();
    if(offset!==observedScrollOffset){observedScrollOffset=offset;pageMovement=++movementSequence;}
    return pageMovement;
  };
  const saveMode=(movement=currentMovement()):ProgressSaveMode=>
    movement>confirmedMovement?'movement':'anchor';
  const legacyCurrentProgress=()=>{
    if(importedReadFailed)return;
    if(!restored()||disposed)return;
    const offset=scroller.offset();
    if(props.pageMode&&bookPage()){
      const start=bookPage()!.anchor;
      const section=start.section==='body'?{}:{section:start.section,sectionOffset:start.sectionOffset};
      if(imported){
        const importedAnchor={marker:imported.handle.marker,chunkIndex:start.blockIndex,charOffset:start.sourceStart,fraction:0,...section};
        return normalizeReadingProgress({offset,progress:imported.progress(importedAnchor),updatedAt:Date.now(),importedAnchor});
      }
      const textAnchor={character:start.character,fraction:0,...section};
      return normalizeReadingProgress({offset,progress:start.section==='footer'?1:start.character/Math.max(1,normalizedTextLength()),updatedAt:Date.now(),textAnchor});
    }
    if(imported){
      const importedAnchor=imported.anchor(offset,headerHeight());if(!importedAnchor)return;
      return normalizeReadingProgress({offset,progress:imported.progress(importedAnchor),updatedAt:Date.now(),importedAnchor});
    }
    const textAnchor=documentAnchorAt(layout(),offset,headerHeight());
    return normalizeReadingProgress({offset,progress:Math.min(1,textAnchor.character/Math.max(1,normalizedTextLength())),updatedAt:Date.now(),textAnchor});
  };
  const preciseCurrentProgress=()=>{
    if(!restored()||disposed)return;
    if(importedReadFailed)return progressivePage?lastPageProgress:undefined;
    const offset=scroller.offset();
    const page=props.pageMode?bookPage():undefined;
    if(progressivePage&&(!page||page.loading!==undefined))return lastPageProgress;
    if(page){
      const start=page.anchor;
      const section=start.section==='body'?{}:{section:start.section,sectionOffset:start.sectionOffset};
      if(imported){
        const importedAnchor={marker:imported.handle.marker,chunkIndex:start.blockIndex,charOffset:start.sourceStart,fraction:0,...section};
        return normalizeReadingProgress({offset,progress:imported.progress(importedAnchor),updatedAt:Date.now(),importedAnchor,stateVersion:loadedStateVersion});
      }
      const media=progressivePage&&start.section==='body'&&!!blocks()[start.blockIndex]&&blocks()[start.blockIndex]!.type!=='text'?{mediaIndex:start.blockIndex}:{};
      const textAnchor={character:start.character,fraction:0,...section,...media};
      return normalizeReadingProgress({offset,progress:start.section==='footer'?1:start.character/Math.max(1,normalizedTextLength()),updatedAt:Date.now(),textAnchor,stateVersion:loadedStateVersion});
    }
    if(imported){
      const importedAnchor=imported.anchor(offset,headerHeight());if(!importedAnchor)return;
      return normalizeReadingProgress({offset,progress:imported.progress(importedAnchor),updatedAt:Date.now(),importedAnchor,stateVersion:loadedStateVersion});
    }
    const textAnchor=documentAnchorAt(layout(),offset,headerHeight());
    return normalizeReadingProgress({offset,progress:Math.min(1,textAnchor.character/Math.max(1,normalizedTextLength())),updatedAt:Date.now(),textAnchor,stateVersion:loadedStateVersion});
  };
  const currentProgress=props.progressiveReader?preciseCurrentProgress:legacyCurrentProgress;
  createEffect(()=>{
    if(progressivePage&&bookPage()?.loading===undefined&&bookPage()){
      const value=currentProgress();if(value){lastPageProgress=value;lastPageProgressMovement=pageMovement;}
    }
  });
  let lastSavedPage:PageAnchor|undefined;
  const legacyProgressChanged=()=>{
    if(scroller.offset()!==lastOffset)return true;
    const page=props.pageMode?bookPage()?.anchor:undefined;
    if(page===lastSavedPage)return false;
    if(!page||!lastSavedPage)return true;
    return page.section!==lastSavedPage.section||page.sectionOffset!==lastSavedPage.sectionOffset
      ||page.character!==lastSavedPage.character||page.blockIndex!==lastSavedPage.blockIndex||page.sourceStart!==lastSavedPage.sourceStart;
  };
  const legacySave=():Promise<void>=>{
    if(!restored()||disposed||!legacyProgressChanged())return writes.flush();
    const value=currentProgress();if(!value)return writes.flush();
    const {offset}=value;
    lastOffset=offset;lastSavedPage=props.pageMode?bookPage()?.anchor:undefined;lastSave=value.updatedAt;
    const task=writes.enqueue(legacy.store.prepareSave(props.articleId,value));
    void task.catch(error=>{if(lastOffset===offset)lastOffset=-1;if(!disposed)props.onError(String(error));});return task;
  };
  const preciseProgressChanged=()=>{
    if(scroller.offset()!==lastOffset)return true;
    const page=progressivePage?bookPage()?.anchor??lastBookAnchor:undefined;
    if(page===lastSavedPage)return false;
    if(!page||!lastSavedPage)return true;
    return page.section!==lastSavedPage.section||page.sectionOffset!==lastSavedPage.sectionOffset
      ||page.character!==lastSavedPage.character||page.blockIndex!==lastSavedPage.blockIndex||page.sourceStart!==lastSavedPage.sourceStart;
  };
  const preciseSave=():Promise<void>=>{
    if(!restored()||disposed||!preciseProgressChanged())return writes.flush();
    const value=currentProgress();if(!value)return writes.flush();
    const {offset}=value;
    const anchor=progressivePage?bookPage()?.anchor??lastBookAnchor:undefined;
    lastOffset=offset;lastSavedPage=anchor;lastSave=value.updatedAt;
    const movement=currentMovement(),mode=saveMode(movement);
    const persist=precise.prepareSave(props.articleId,value,mode);
    const task=writes.enqueue(async()=>{
      const confirmed=await persist();
      if(mode!=='movement')return;
      if(confirmed)confirmedMovement=Math.max(confirmedMovement,movement);
      else if(lastOffset===offset&&lastSavedPage===anchor)lastOffset=-1;
    });
    void task.catch(error=>{
      if(lastOffset===offset&&lastSavedPage===anchor)lastOffset=-1;
      if(!disposed)props.onError(String(error));
    });
    return task;
  };
  const progressChanged=props.progressiveReader?preciseProgressChanged:legacyProgressChanged;
  const save=props.progressiveReader?preciseSave:legacySave;
  // After the last input the host can sleep. Arm one trailing save for a dirty
  // location that is still inside the normal progress-write throttle.
  let cancelProgressTimer:(()=>void)|undefined;
  const saveAfterMovement=(now:number)=>{
    if(cancelProgressTimer||!foreground||!props.active||!restored()||props.pageMode&&tapTimer||!progressChanged())return;
    const wait=Math.max(lastSave+1000-now,props.pageMode?pageTurnAt+100-now:0);
    if(wait<=0){void save();return;}
    cancelProgressTimer=schedule(wait,()=>{
      cancelProgressTimer=undefined;
      if(!disposed&&(!props.pageMode||!tapTimer))void save();
    });
  };
  const removeCheckpoint=onLifecycleCheckpoint(()=>{
    const value=currentProgress();
    if(!value)return;
    if(props.progressiveReader)precise.checkpoint(props.articleId,value,saveMode());
    else legacy.store.checkpoint(props.articleId,value);
  });
  const setPlaying=(value:boolean,notify=true)=>{
    resetPageClock();
    if(!value)clearPendingTurn();
    if(props.pageMode){controller.pause();setPlayingState(value&&!bookAtEnd());}
    else {
      if(value){const offset=scroller.offset();controller.setBounds(max());controller.setOffset(offset);controller.start();}
      else controller.pause();
      setPlayingState(controller.isRequested());
    }
    lastFrame=0;
    if(notify){
      setFeedback(`${props.pageMode?"自动翻页":"自动滚动"}${playing()?"已开始":"已暂停"}`);
      if(feedbackTimer)feedbackTimer();
      feedbackTimer=schedule(1500,()=>setFeedback(""));
    }
  };
  const handle:ReaderBodyHandle={ready:()=>restored()&&(!progressivePage||!failedPageLayout()&&!!bookPage()&&bookPage()?.loading===undefined),manualScroll,tap:()=>tap(),scroller,playing,setPlaying:value=>setPlaying(value),pause:()=>{clearPendingTurn();if(playing())setPlaying(false);},reachedBottom:()=>restored()&&(props.pageMode?bookAtEnd()&&(!progressivePage||bookPage()?.loading===undefined):!!(imported||windowed()||prepared()?.complete)&&readerReachedBottom(headerHeight()+layout().height+footerHeight(),props.height,scroller.offset())),flushProgress:save};
  props.ref(handle);
  let tapOrigin:PageAnchor|undefined,tapOriginMovement=0;
  const tap=(direction=0)=>{
    if(!props.active||!restored()||progressivePage&&(!bookPage()||failedPageLayout()))return;
    if(tapTimer){
      tapTimer();tapTimer=undefined;
      clearPendingTurn();
      if(props.pageMode&&tapOrigin){pageMovement=tapOriginMovement;setPageAnchor(tapOrigin);}
      tapOrigin=undefined;props.onControls(handle);return;
    }
    if(props.pageMode){
      if(playing())setPlaying(false);tapOrigin=bookPage()?.anchor;tapOriginMovement=pageMovement;
      if(direction)turnBookPage(direction,true,false);
    }
    tapTimer=schedule(300,()=>{tapTimer=undefined;tapOrigin=undefined;if(!props.active)return;if(props.pageMode)void save();else setPlaying(!playing());});
  };
  let pendingTurn:{direction:1|-1;manual:boolean;persist:boolean;book:ProgressiveBook;origin:PageAnchor}|undefined;
  function clearPendingTurn(){
    pendingTurn?.book.cancelAdjacent();
    pendingTurn=undefined;
  }
  const turnBookPage=(direction:number,manual=true,persist=true):boolean=>{
    const index=bookPageIndex();
    if(progressivePage&&!bookPages()[index+direction]){
      if(direction>0&&!bookAtEnd()||direction<0&&progressiveBook()?.hasPreviousWindow){
        const book=progressiveBook(),origin=bookPage()?.anchor;
        if(!book||!origin)return false;
        const step=direction<0?-1:1;
        pendingTurn={direction:step,manual,persist,book,origin};
        book.requestAdjacent(step);setBookRevision(value=>value+1);
        return true;
      }
      return false;
    }
    const next=Math.max(0,Math.min(bookPages().length-1,bookPageIndex()+direction));
    if(next===bookPageIndex())return false;
    if(manual)manualScroll();
    const destination=bookPages()[next]!.anchor;
    clearPendingTurn();
    if(progressivePage)pageMovement=++movementSequence;
    pageTurnAt=Date.now();batch(()=>{setPageDirection(direction<0?-1:1);setPageAnchor(destination);});
    // Persist source anchors after paint, without walking/positioning the continuous document on input.
    if(persist)lastSave=0;
    return true;
  };
  createEffect(()=>{
    const pages=bookPages(),index=bookPageIndex(),book=progressiveBook(),active=props.active&&pageForeground(),automatic=playing(),layoutFailed=failedPageLayout();
    untrack(()=>{
      const pending=pendingTurn;
      if(layoutFailed){
        if(automatic)setPlaying(false,false);else clearPendingTurn();
        return;
      }
      if(!pending)return;
      if(!active||book!==pending.book||pages[index]?.anchor!==pending.origin||!pending.manual&&!automatic){
        clearPendingTurn();return;
      }
      if(pages[index+pending.direction]){
        turnBookPage(pending.direction,pending.manual,pending.persist);
        if(pending.manual&&!tapTimer)void save();
      }
    });
  });
  const restoreContinuousAnchor=(start:PageAnchor)=>{
    const section=start.section==='body'?{}:{section:start.section,sectionOffset:start.sectionOffset};
    const target=imported?imported.offset({marker:imported.handle.marker,chunkIndex:start.blockIndex,charOffset:start.sourceStart,fraction:0,...section},headerHeight(),max()):offsetForDocumentAnchor(layout(),{character:start.character,fraction:0,...section},headerHeight(),max());
    scroller.scrollTo(target,{immediate:true});
  };
  let previousPageMode=props.pageMode;
  createEffect(()=>{
    if(progressivePage)return;
    const enabled=props.pageMode,ready=restored();
    untrack(()=>{
      if(previousPageMode!==enabled){setPlaying(false,false);if(!enabled&&lastBookAnchor)restoreContinuousAnchor(lastBookAnchor);}
      previousPageMode=enabled;
      if(!enabled){setPageAnchor(undefined);initialBookProgress=undefined;return;}
      if(!ready)return;
      if(pageAnchor())return;
      const saved=initialBookProgress?.importedAnchor??imported?.anchor(scroller.offset(),headerHeight());
      const document=initialBookProgress?.textAnchor??documentAnchorAt(layout(),scroller.offset(),headerHeight());
      let blockIndex=0,base=0;
      if(!imported&&!document.section){for(let i=0;i<blocks().length;i++){const block=blocks()[i]!;if(document.mediaIndex===i||block.type==='text'&&document.character<base+block.text.replace(/\r\n?/g,'\n').length+1){blockIndex=i;break;}if(block.type==='text')base+=block.text.replace(/\r\n?/g,'\n').length+1;}}
      let sourceStart=0,normalized=0;const block=blocks()[blockIndex];
      if(block?.type==='text')while(normalized<document.character-base&&sourceStart<block.text.length){if(block.text[sourceStart]==='\r'&&block.text[sourceStart+1]==='\n')sourceStart++;sourceStart++;normalized++;}
      setPageAnchor({section:saved?.section??document.section??'body',character:document.character,blockIndex:saved?.chunkIndex??blockIndex,sourceStart:saved?.charOffset??sourceStart,sectionOffset:saved?.sectionOffset??document.sectionOffset??0});
      initialBookProgress=undefined;
    });
  });
  let loadingBookChunk:Promise<void>|undefined,failedBookChunk:number|undefined;
  const [bookLoadRevision,setBookLoadRevision]=createSignal(0);
  createEffect(()=>{
    bookLoadRevision();
    const page=props.pageMode&&restored()&&props.active?bookPage():undefined;
    if(page?.loading===undefined||!imported||loadingBookChunk||failedBookChunk===page.loading)return;
    const index=page.loading;let failed=false;
    loadingBookChunk=imported.ensure(index).catch(error=>{failed=true;failedBookChunk=index;if(!disposed)reportImportedError(error);}).finally(()=>{loadingBookChunk=undefined;if(!disposed&&!failed)setBookLoadRevision(value=>value+1);});
  });
  createEffect(()=>{
    const highlight=props.highlight,enabled=props.active&&props.speechPlaying&&restored()&&!props.pageMode,manualAt=lastManualScroll();
    const rectangles=highlightRects();
    const center=highlight?.isTitle?props.speechTitleCenter:highlightCenter(Array.from(rectangles,([row,rect])=>({top:headerHeight()+row.top+rect.top,height:rect.height})));
    const maximum=max();
    let cancelWait:(()=>void)|undefined,cancelSettle:(()=>void)|undefined;
    if(enabled&&highlight&&center!==undefined){
      cancelWait=schedule(Math.max(0,3000-(Date.now()-manualAt)),()=>{
        followingSpeech=true;
        scroller.scrollTo(Math.max(0,Math.min(maximum,center-props.height/2)));
        cancelSettle=schedule(320,()=>{followingSpeech=false;});
      });
    }
    onCleanup(()=>{cancelWait?.();cancelSettle?.();if(followingSpeech){followingSpeech=false;scroller.stop();}});
  });
  let previousLayout=layout(),previousHeaderHeight=headerHeight();
  createEffect(()=>{
    const nextLayout=layout(),nextHeaderHeight=headerHeight(),maximum=max();
    untrack(()=>{
      if(restored()){
        const importedAnchor=imported?.anchor(scroller.offset(),previousHeaderHeight,previousLayout);
        const offset=importedAnchor?imported!.offset(importedAnchor,nextHeaderHeight,maximum):imported?scroller.offset():
          offsetForDocumentAnchor(nextLayout,documentAnchorAt(previousLayout,scroller.offset(),previousHeaderHeight),nextHeaderHeight,maximum);
        batch(()=>{controller.setBounds(maximum);controller.setOffset(offset);});lastFrame=0;
      }
      previousLayout=nextLayout;previousHeaderHeight=nextHeaderHeight;
    });
  });
  createEffect(()=>{
    const active=props.active;
    untrack(()=>{lastFrame=0;controller.setBackground(!active||!foreground);if(!active){save();if(tapTimer){tapTimer();tapTimer=undefined;}}});
  });
  createEffect(()=>{
    const ready=restored(),active=props.active,moving=scrolling(),automatic=playing(),width=props.width,height=props.height,size=props.fontSize,preset=props.preset;
    lastManualScroll(); // A new input cancels speculative preparation.
    // Only article readers expose a switch from continuous to paged reading.
    if(props.progressiveReader||!ready||!active||moving||automatic||props.pageMode!==false||windowed()||imported&&imported.handle.chunkCount>1||memoryPressure()>0)return;
    const source=blocks();
    if(source.reduce((sum,block)=>sum+(block.type==='text'?block.text.length:0),0)>8192)return;
    const task=delay(1500);let preparation:ReturnType<typeof paginateCached.prepare>|undefined;
    void task.result.then(()=>{if(!disposed){
      preparation=paginateCached.prepare(source,{width,height,round:round(),fontSize:size,preset,unloaded:imported?index=>imported.text(index)===undefined:undefined});
      void preparation.done.catch(error=>logConsole.warn("Reader page preparation",String(error)));
    }},()=>{});
    onCleanup(()=>{task.cancel();preparation?.cancel();});
  });
  let pendingProgress:ReadingProgress|undefined;
  let restoreTimer:ReturnType<typeof delay>|undefined;
  const canRestore=()=>!!prepared()&&(!(pendingProgress?.textAnchor||pendingProgress&&pendingProgress.progress>0)||prepared()!.complete);
  const restoreProgress=()=>{
    if(!pendingProgress||disposed||imported||windowed()||!canRestore()||restoreTimer)return;
    if(!pendingProgress.textAnchor&&pendingProgress.progress<=0){
      pendingProgress=undefined;lastOffset=scroller.offset();setRestored(true);setPlaying(props.autoStart,false);return;
    }
    // A fresh document accepts touch with its first prefix. Saved source anchors
    // still wait for complete geometry before mounting their window.
    restoreTimer=delay(1);
    void restoreTimer.result.then(()=>{
      restoreTimer=undefined;
      if(!pendingProgress||disposed||!canRestore())return;
      const progress=pendingProgress;pendingProgress=undefined;
      const anchor=progress.textAnchor??{character:progress.progress*normalizedTextLength(),fraction:0};
      scroller.scrollTo(!progress.textAnchor&&progress.progress<=0?0:offsetForDocumentAnchor(layout(),anchor,headerHeight(),max()),{immediate:true});
      lastOffset=scroller.offset();setRestored(true);setPlaying(props.autoStart,false);
    },()=>{restoreTimer=undefined;});
  };
  createEffect(()=>{prepared();untrack(restoreProgress);});
  onMount(()=>{
    const load=props.initialProgress?Promise.resolve(props.initialProgress):props.progressiveReader?precise.load(props.articleId):legacy.load();
    void load.then(async progress=>{
      if(disposed)return;
      loadedStateVersion=props.progressiveReader?progress.stateVersion:undefined;
      if(progressivePage){
        lastPageProgress=progress;
        if(imported&&progress.importedAnchor?.marker!==imported.handle.marker)progress={...progress,importedAnchor:undefined};
        if(imported&&!progress.importedAnchor&&progress.progress>0){
          const target=importedByteTarget(imported.handle,progress.progress);
          await imported.ensure(target.chunkIndex);
          if(disposed)return;
          progress={...progress,importedAnchor:{marker:imported.handle.marker,chunkIndex:target.chunkIndex,
            charOffset:importedCharForByte(imported.text(target.chunkIndex)??'',target.byteOffset),fraction:0}};
        }
        setInitialPagePosition({progress});lastOffset=scroller.offset();setRestored(true);setPlaying(props.autoStart,false);
        return;
      }
      initialBookProgress=props.pageMode?progress:undefined;
      if(imported){
        const saved=progress.importedAnchor?.marker===imported.handle.marker?progress.importedAnchor:undefined;
        const target=importedByteTarget(imported.handle,progress.progress),index=Math.min(imported.handle.chunkCount-1,saved?.chunkIndex??target.chunkIndex);
        await imported.ensure(index);if(disposed)return;
        const anchor=saved?{...saved,chunkIndex:index}:{marker:imported.handle.marker,chunkIndex:index,charOffset:importedCharForByte(imported.text(index)??"",target.byteOffset),fraction:0};
        scroller.scrollTo(!saved&&progress.progress<=0?0:imported.offset(anchor,headerHeight(),max()),{immediate:true});
        lastOffset=scroller.offset();setRestored(true);setPlaying(props.autoStart,false);return;
      }
      const document=windowed();
      if(document){
        const anchor=progress.textAnchor??{character:progress.progress*normalizedTextLength(),fraction:0};
        if(!progress.textAnchor&&progress.progress<=0)await document.ensure(0);else await document.ensureAnchor(anchor);
        if(disposed||windowed()!==document)return;
        scroller.scrollTo(!progress.textAnchor&&progress.progress<=0?0:offsetForDocumentAnchor(document.layout(),anchor,headerHeight(),max()),{immediate:true});
        lastOffset=scroller.offset();setProgressLoaded(true);setRestored(true);setPlaying(props.autoStart,false);return;
      }
      pendingProgress=progress;setProgressLoaded(true);restoreProgress();
    }).catch(error=>{if(!disposed){if(!importedReadFailed){if(progressivePage)setInitialPagePosition({progress:normalizeReadingProgress({})});setProgressLoaded(true);setRestored(true);}reportImportedError(error);}});
  });
  const windowViewport=createMemo(()=>{
    const document=imported??windowed();
    if(!document||props.pageMode||!props.active||!restored())return;
    const revision=importedRevision(), offset=scroller.offset()-headerHeight();
    return {document,revision,offset,height:props.height};
  });
  let inspectedViewport:ReturnType<typeof windowViewport>,inspectedHighlight:SpeechHighlight|undefined;
  const updateVisibleWindow=(now:number)=>{
    const viewport=windowViewport();
    if(!viewport||viewport.document.loading)return;
    const highlight=props.speechPlaying&&now-lastManualScroll()>=3000?props.highlight:undefined;
    if(viewport===inspectedViewport&&highlight===inspectedHighlight)return;
    inspectedViewport=viewport;inspectedHighlight=highlight;
    let load:Promise<void>;
    if(imported&&highlight?.importedChunkIndex!==undefined&&imported.text(highlight.importedChunkIndex)===undefined){
      load=imported.ensure(highlight.importedChunkIndex);
    }else if(!imported&&highlight?.contentBlockIndex!==undefined){
      load=windowed()!.ensureSource(highlight.contentBlockIndex,highlight.sourceStart);
    }else load=viewport.document.visible(viewport.offset,viewport.height);
    void load.catch(error=>{if(!disposed){if(imported)reportImportedError(error);else props.onError(String(error));}});
  };
  // If the user stopped dragging outside the spoken chunk, the highlight can
  // have no geometry yet. Resume its load when the manual override expires.
  createEffect(()=>{
    if(!props.active||!props.speechPlaying||!props.highlight||!(imported||windowed())||!restored()||props.pageMode)return;
    const wait=lastManualScroll()+3000-Date.now();
    if(wait>0){const cancel=schedule(wait,()=>{if(foreground&&!disposed)updateVisibleWindow(Date.now());});onCleanup(cancel);}
  });
  const autoPageSeconds=createMemo(()=>{
    if(!props.pageMode||!props.active||!restored()||!playing())return 0;
    const page=bookPage(),seconds=props.pageSeconds??5;
    return page&&page.loading===undefined&&Number.isFinite(seconds)&&seconds>0?seconds:0;
  });
  createEffect(()=>{autoPageSeconds();resetPageClock();});
  // A frame from an input or service result can reach the deadline before the
  // host timer. Whichever arrives first invalidates the other path.
  const stepAutoPage=(now:number,timerElapsed=false)=>{
    const seconds=autoPageSeconds();
    if(!seconds||!foreground||disposed)return;
    if(autoPages.tick(now,true,seconds)||timerElapsed){
      resetPageClock();
      if(!turnBookPage(1,false)||bookAtEnd()&&bookPage()?.loading===undefined)setPlaying(false);
      saveAfterMovement(now);
      if(!autoPageSeconds())return;
      autoPages.tick(now,true,seconds);
    }
    if(pageTimer)return;
    const timer=delay(seconds*1000);
    pageTimer=timer;
    void timer.result.then(()=>{
      if(pageTimer!==timer)return;
      pageTimer=undefined;
      stepAutoPage(Date.now(),true);
    },()=>{if(pageTimer===timer)pageTimer=undefined;});
  };
  onCleanup(resetPageClock);
  onFrame(()=>{
    const now=Date.now();
    if(!restored()||!props.active||!foreground){lastFrame=0;return;}
    // Publish another shaped prefix before the drag reaches its current end.
    // Only one prefix preparation runs; later native replies remain available.
    if(!imported&&!windowed()&&!props.pageMode&&!nativeReady()&&!prefixPreparing&&latestNativeLayouts.size>nativeLayouts().size&&scroller.offset()+props.height+80>=headerHeight()+layout().height)setNativeLayouts(latestNativeLayouts);
    if(props.pageMode){
      stepAutoPage(now);
      saveAfterMovement(now);
      return;
    }
    updateVisibleWindow(now);
    // A user drag, fling, d-pad chase or crown tween cancels automatic movement.
    if(scroller.state()!=="idle")handle.pause();
    if(followingSpeech&&["tracking","chase","fling"].includes(scroller.state()))manualScroll();
    controller.setBackground(false);
    if(playing()){
      controller.setSpeed(props.speed*props.lineHeight);
      if(lastFrame)controller.tick(Math.max(0,now-lastFrame));
      if(!controller.isRequested())setPlayingState(false);
    }
    lastFrame=now;
    saveAfterMovement(now);
  },()=>{
    if(!foreground||!props.active||!restored())return false;
    if(props.pageMode)return !!autoPageSeconds()&&!pageTimer;
    if(playing())return true;
    const viewport=windowViewport();
    return !!viewport&&viewport!==inspectedViewport&&!viewport.document.loading;
  });
  const removeLifecycle=__onHostEvent(event=>{
    if(event.t!=="lifecycle")return;
    foreground=event.state==="active";setPageForeground(foreground);lastFrame=0;resetPageClock();controller.setBackground(!foreground||!props.active);
    void syncAwake();
    if(!foreground)void save();
  });
  onCleanup(()=>{props.onProgressUnmount?.(currentProgress());cancelProgressTimer?.();textCache.close();void awake.close();void save();disposed=true;restoreTimer?.cancel();imported?.close();windowed()?.close();for(const task of importedTasks)task.cancel();removeLifecycle();removeCheckpoint();controller.pause();scroller.stop();if(tapTimer)tapTimer();if(feedbackTimer)feedbackTimer();});
  function makeEntry(initial:ReaderRow):PositionedScrollEntry {
    return {top:initial.top,key:readerRowKey(initial),data:initial,height:initial.height,retain:initial.kind==="text",onPress:initial.kind==="text"?tap:undefined,
      render:(current?:()=>ScrollEntry)=>{
        const raw=()=>current?.().data as ReaderRow??initial;
        if(initial.kind==="text"){
          const row=createMemo(()=>raw() as Extract<ReaderRow,{kind:"text"}>);
          const visible=createMemo(()=>{
            if(!props.fitRoundText)return true;
            const line=row();
            const top=(current?.() as PositionedScrollEntry|undefined)?.top??headerHeight()+line.top;
            // Use the full column so a short continuation cannot appear below a hidden line.
            return rectInsideCircle({x:14,y:(props.top??40)+top+line.gap-scroller.offset(),
              width:props.width-28,height:line.lineHeight},
              {cx:props.width/2,cy:props.height/2,radius:Math.min(props.width,props.height)/2},3);
          });
          const highlight=()=>{const rect=highlightRects().get(row());return rect?<View debugName="SpeechBodyHighlight" class="absolute" style={{insetL:rect.left,insetT:rect.top,width:rect.width,height:rect.height,bgColor:props.highlightColor??"#ff651557"}}/>:null;};
          const text=<ReaderTextRow cache={textCache} top={row().gap} environment={textEnvironment()} row={row()} style={styleForText(row())} fontSize={props.fontSize} width={props.width-28} preset={props.preset} fonts={fonts()} onCarets={(positions,owner)=>setSystemCarets(previous=>updateSystemCarets(previous,owner,positions))}/>;
          return <View class="absolute inset-0" accessibilityHidden={!visible()}
            style={{opacity:visible()?1:0}}>{highlight()}{text}</View>;
        }
        return (()=>{const row=createWindowValue(()=>raw() as Exclude<ReaderRow,{kind:"text"}>);return <View onPress={()=>{if(props.active){handle.pause();props.onMedia(row.block);}}} focusable class="absolute left-[0] right-[0] bg-[#161616]" style={{insetT:row.gap,height:row.height-row.gap}}>
      {row.kind==="image"?<RemoteImage inline url={resolveUrl(row.block.url,props.baseUrl)??""} filePath={props.offlineMedia?.[row.block.url]} width={props.width-28} height={row.height-row.gap} fit="contain" onSize={(width,height)=>untrack(()=>{const ratio=width/height;if(Number.isFinite(ratio)&&ratio>0&&readerMediaRatio(row.block,ratios()[row.blockIndex])!==ratio)setRatios({...ratios(),[row.blockIndex]:ratio});})}/>:<>{row.block.type==="video"&&row.block.poster?<RemoteImage url={resolveUrl(row.block.poster,props.baseUrl)??""} filePath={props.offlineMedia?.[row.block.poster]} width={props.width-28} height={row.height-row.gap} fit="contain" onSize={(width,height)=>untrack(()=>{const ratio=width/height;if(Number.isFinite(ratio)&&ratio>0&&readerMediaRatio(row.block,ratios()[row.blockIndex])!==ratio)setRatios({...ratios(),[row.blockIndex]:ratio});})}/>:null}<Image src="../assets/icons/play-circle.svg" class="absolute w-[24] h-[24]" style={{insetL:(props.width-28-24)/2,insetT:(row.height-row.gap-24)/2}}/></>}
    </View>;})();}};}
  const indexedEntries=createMemo(()=>{
    const snapshot=prepared();
    if(snapshot&&!imported&&!windowed())return snapshot;
    return readerWindowEntries(contentRows(layout()),makeEntry,imported??windowed()??props.blocks);
  });
  return <View debugName="ReaderViewport" accessibilityHint={totalBookPages()===undefined?undefined:`共 ${totalBookPages()} 页`} class="absolute left-[0] right-[0]" style={{insetT:props.top??40,height:props.height,bgColor:props.preset?readerColor(props.preset.background.colorArgb):"#000000"}}>
    {props.preset&&<ReaderBackground background={props.preset.background} snapshot={backgrounds()} width={props.width} height={props.height} active={props.active}/>}
    <Show when={props.pageMode} fallback={<>
    <ScrollEntries onOffsetChange={()=>saveAfterMovement(Date.now())} retainRows={0} minRows={Math.ceil((props.height+160)/Math.max(1,props.fontSize*(props.preset?.body.lineHeightEm??1.35)))+4} recycleKey={entry=>(entry.data as ReaderRow|undefined)?.kind==="text"?"reader-text":undefined} entryEquals={(a,b)=>!!a.data&&!!b.data&&a.key===b.key&&a.top===b.top&&a.height===b.height&&a.data===b.data&&a.onPress===b.onPress} onManualScroll={manualScroll} onScrollStateChange={moving=>{setScrolling(moving);props.onMoving?.(moving);if(moving&&!followingSpeech)manualScroll();}} controller={scroller} height={props.height} padding={14} verticalPadding={0} gap={0} inputActive={()=>props.active&&restored()} onLongPress={props.onSpeechControls?contact=>{if(tapTimer){tapTimer();tapTimer=undefined;}handle.pause();const anchor=pressedSpeechAnchor(layout(),blocks(),contact.startX-(props.touchOrigin?.left??0),contact.startY-(props.touchOrigin?.top??0)-(props.top??40),scroller.offset(),headerHeight(),props.width,(text,slot)=>getOps().measureText(text,slot),14,systemCarets());if(anchor?.contentBlockIndex!==undefined)appLogger.d("ReadAloudTouch",`${imported?"imported chunk":"content block"}=${anchor.contentBlockIndex} position=Offset(${contact.startX}, ${contact.startY-(props.top??40)}) offset=${anchor.contentCharOffset??null} text=<redacted>`);props.onSpeechControls?.(imported&&anchor?.contentBlockIndex!==undefined?{importedChunkIndex:anchor.contentBlockIndex,importedCharOffset:anchor.contentCharOffset??0}:anchor);}:undefined} entries={props.header??[]} footerEntries={footerReady()?props.footer??[]:[]} indexedEntries={indexedEntries()}/>
    </>}><Show when={restored()&&!failedPageLayout()?bookPage():undefined} fallback={progressivePage?<View class="absolute inset-0 items-center justify-center">
      <Show when={failedPageLayout()} fallback={<>
        <Show when={pagePreview()}>{excerpt=><Text class="text-sm text-[#f5f5f5] text-center" style={{width:Math.floor(props.width*.62),height:Math.floor(props.height*.45)}}>{excerpt()}</Text>}</Show>
        <Text class="text-sm text-[#b6b6b6]">正在排版…</Text>
      </>}><View onPress={()=>progressiveBook()?.retry()} focusable accessibilityRole="button" class="h-[48] items-center justify-center">
        <Text class="text-sm text-[#f5f5f5]">排版失败，点此重试</Text>
      </View></Show>
    </View>:undefined}>{page=><ReaderBookPage cache={textCache} page={page()} width={props.width} height={props.height} round={round()} active={props.active&&restored()} touchOrigin={props.touchOrigin} header={props.header??[]} footer={props.footer??[]} blocks={blocks()} preset={props.preset} fontSize={props.fontSize} fonts={fonts()} environment={textEnvironment()} highlight={props.highlight} highlightColor={props.highlightColor} offlineMedia={props.offlineMedia} baseUrl={props.baseUrl} onImageSize={(index,width,height)=>untrack(()=>{const block=blocks()[index];if(!block||block.type==="text")return;const ratio=width/height;if(Number.isFinite(ratio)&&ratio>0&&readerMediaRatio(block,ratios()[index])!==ratio)setRatios({...ratios(),[index]:ratio});})} onTap={direction=>tap(direction)} onMedia={props.onMedia} onLongPress={props.onSpeechControls?line=>{if(tapTimer){tapTimer();tapTimer=undefined;}handle.pause();const start=line?{blockIndex:line.row.blockIndex,sourceStart:line.row.sourceStart??0}:bookPage()!.anchor;props.onSpeechControls?.(imported?{importedChunkIndex:start.blockIndex,importedCharOffset:start.sourceStart}:{contentBlockIndex:start.blockIndex,contentCharOffset:start.sourceStart});}:undefined}/>}</Show></Show>

    <View class="absolute h-[18] items-center justify-center" style={{insetL:(props.width-Math.min(160,props.width-24))/2,width:Math.min(160,props.width-24),...(props.pageMode?{insetT:props.height/2-9}:{insetB:0}),opacity:feedback()?1:0}}><Text class="text-xs text-[#45d6a7]">{feedback()}</Text></View>
  </View>;
}

export const progressiveReaderKey='watchrss.reader.progressive-pagination.enabled';

export function ReaderBody(props:ReaderBodyProps) {
  return traceServiceWork("reader.ReaderBody",()=>{
    if(!props.progressivePagination)return ReaderBodyImpl(props);
    void refreshWatchClientFeatures();
    if(!progressiveReaderAllowed()&&!(debugGate.allowed&&kv.get<boolean>(progressiveReaderKey)===true))return ReaderBodyImpl(props);

    // Freeze the mode for each child. Its cleanup samples the source anchor
    // before the next mode mounts, and its owned geometry dies with the child.
    const mode=createMemo(()=>({pageMode:props.pageMode,id:props.articleId}));
    const writes=new ReadingProgressWriteQueue();
    let position:{id:string;progress:ReadingProgress}|undefined;
    return <Show when={mode()} keyed>{current=>{
      const {id,pageMode}=current;
      return <ReaderBodyImpl {...props} articleId={id} pageMode={pageMode} progressiveReader
        initialProgress={position?.id===id?position.progress:undefined} progressWrites={writes}
        onProgressUnmount={progress=>{if(progress)position={id,progress};}}/>;
    }}</Show>;
  });
}
