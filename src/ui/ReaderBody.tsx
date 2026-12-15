import {FIRST_TEXT_OVERSCAN,fillFirstWindow,hasShapedPrefix,takeFirstText} from '../reader/first-text';
import {progressiveReaderAllowed,refreshWatchClientFeatures} from '../cloud/client-features-host';
import {debugGate} from '../debug/gate';
import {readerTextLineOptions,requiresReaderSystemText} from '../reader/system-text';
import frameworkLock from '../../framework.lock.json';
import {watchAppVersion} from '../core/app-version';
import {resolvedReaderStyle,type TypographyRole} from '../reader/preset';
import {localPageIndex} from '../reader/book-page-index';
import {framePreparationSlackMs,requestFramePreparation,cancelFramePreparation} from '@podjs/framework/text-layout';
import {atlasLineBreaks,atlasWidthBatch} from '@podjs/framework/progressive-pages';
import {ProgressiveBook,type BookPosition} from '../reader/progressive-book';
import {SourcePageBook} from '../reader/source-page-book';
import {ImportedPageBook} from '../reader/imported-page-book';
import type {ReadingProgress} from '../reader/types';
import {isSyncV3Book} from '../sync-v3/book-id';
import {onMemoryTrim,memoryPressureLevel} from '@podjs/framework/memory';
import {WindowedReaderDocument,needsReaderWindows} from '../reader/windowed-document';
import {readerMediaHeight,readerMediaRatio} from '../reader/media-geometry.ts';
import {AutoPageClock} from "../reader/auto-page.ts";
import {ReaderBookPage} from "./ReaderBookPage.tsx";
import {createBookPaginator,bookPageForAnchor,type BookPage,type PageAnchor} from "../reader/pagination.ts";
import {contentRows} from "../reader/content-layout.ts";
import {AutoScrollAwakeLease} from "../reader/keep-awake.ts";
import {displayPower} from "@podjs/framework/services";
import {lifecycle} from "@podjs/framework/watch";
import {serviceWorkTracing,traceServiceWork} from "@podjs/framework/service-trace";
import {createWindowValue} from "@podjs/framework/windowed-list";
import {createRasterTextLayers,createSystemTextCache,createSystemTextPrefetch} from "@podjs/framework/text";
import {createFontGeometryRevision} from "@podjs/framework/font-geometry";
import {adjacentPageTextOptions} from '../reader/page-text-prefetch.ts';
import {prepareTextLayout} from "@podjs/framework/text";
import {readerRowKey} from "../reader/content-layout.ts";
import {readerWindowEntries} from "../reader/window-entries.ts";
import {appLogger} from '../logs/app-logger.ts';
import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('ReaderBody');
const RECYCLE_ROWS=2;
// Two slots can stay on the previous edge. Also cover one partially visible line.
const TEXT_WINDOW_SLACK=RECYCLE_ROWS+1;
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
  activatePreparedChapter?:()=>Promise<void>;
  tap:()=>void;
  turnPage?:(direction:number)=>void;
  ready?:()=>boolean;
  failed?:()=>boolean;
  scroller:Scroller;
  playing:()=>boolean;
  setPlaying:(value:boolean)=>void;
  pause:()=>void;
  manualScroll:(crownMoved?:boolean)=>void;
  reachedBottom:()=>boolean;
  flushProgress:()=>Promise<void>;
}
type ReaderBodyProps={
  pageMode?:boolean;
  progressivePagination?:boolean;
  chapterEdge?:1|-1;
  preparingChapter?:boolean;previousChapter?:string;nextChapter?:string;
  rasterHeader?:(page:BookPage,scale:number)=>import('@podjs/framework/text').RasterLayerLayout['lines']|undefined;
  onApproachChapter?:(step:1|-1)=>void;
  onChapterEdge?:(direction:1|-1,queued:number[])=>void;
  capturePageInput?:boolean;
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
let nextRingScope=1;
function ReaderBodyImpl(props:ReaderBodyProps&{
  progressiveReader?:boolean;
  initialProgress?:ReadingProgress;
  progressWrites?:ReadingProgressWriteQueue;
  onProgressUnmount?:(progress:ReadingProgress|undefined)=>void;
}) {
  const progressivePage=props.progressiveReader===true&&props.pageMode===true;
  const useRing=progressivePage&&!(debugGate.allowed&&kv.get<boolean>("watchrss.reader.disable-native-ring")===true);
  const textCache=props.pageMode?createSystemTextCache({maxEntries:48,maxBytes:6*1024*1024}):takeFirstText(props.blocks)??createSystemTextCache();
  const fontGeometry=createFontGeometryRevision([0,1,2,3,7,8,10,33,34,35,36,37]);
  const textEnvironment=createMemo(()=>{
    // Re-read host facts when the reader configuration changes.
    props.width;props.fontSize;props.preset;
    return Object.assign(createReaderTextEnvironment(),{revision:fontGeometry()});
  });
  const [progressiveBook,setProgressiveBook]=createSignal<ProgressiveBook|SourcePageBook|ImportedPageBook>();
  const [bookRevision,setBookRevision]=createSignal(0);
  const normalizedTextLength=createMemo(()=>{
    if(progressivePage){
      const book=progressiveBook();
      if(book instanceof SourcePageBook){bookRevision();return book.normalizedLength??0;}
      if(!book||book instanceof ImportedPageBook)return 0;
    }
    return props.text.replace(/\r\n?/g,"\n").length;
  });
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
  const pageLayoutPlaceholder={rows:[],height:0,textLength:0},noBlocks:ContentBlock[]=[];
  const blocks=()=>imported?progressivePage?noBlocks:(blockSnapshot().value??=imported.blocks()):props.blocks;
  const styleForText=(row:ReaderRow)=>{
    const block=!imported&&props.blocks[row.blockIndex];
    return block&&block.type==="text"?block.style:"body";
  };
  let initialImportedLayout=true;
  createEffect(()=>{
    const configuration=[props.width,props.fontSize,props.preset,fonts(),ratios()];const document=windowed();
    if(initialImportedLayout){initialImportedLayout=false;return;}
    if(imported&&!progressivePage)void imported.relayout().catch(error=>props.onError(String(error)));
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
      batch(()=>{
        // Infinity denotes a host with no frame budget. Keep synchronous
        // overscan there, including QuickJS hosts without browser timers.
        if(ready&&!untrack(prepared)&&!hasMedia()&&!props.autoStart&&!props.preparingChapter&&props.active&&
           scroller.offset()===0&&Number.isFinite(framePreparationSlackMs())){
          cancelFirstWindow=fillFirstWindow(snapshot.entries,props.header?.length??0,viewportHeight-headerHeight(),fullWindow()+untrack(headerReserve),{
            publish:setFirstWindow,request:requestFramePreparation,cancel:cancelFramePreparation,
          });
        }
        setPrepared({...snapshot,layout:geometry,complete:false,scope:source});
      });
    };
    const first=!untrack(prepared),revision=++preparationRevision;prefixPreparing=true;
    const previewRows=16;
    const ready=first&&!props.pageMode&&!!pendingProgress&&!pendingProgress.textAnchor&&
      pendingProgress.progress<=0&&hasShapedPrefix(input,native,previewRows);
    // A host timer per millisecond leaves the document incomplete for many
    // more turns than the geometry itself needs. Keep the primed prefix's
    // 4 ms budget, then group already measured rows in short slices.
    const slices=native.size&&!props.pageMode?{budgetMs:ready?4:3}:undefined;
    const task=prepareTextLayout(layoutContent.steps(input,width,size,ratio,preset,native,viewportHeight),{key:readerRowKey,entry:makeEntry,
      preview:first?{rows:previewRows,ready,publish:publishPrefix}:undefined,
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
      }},slices);
    void task.done.then(()=>{if(revision===preparationRevision)prefixPreparing=false;},error=>{if(revision===preparationRevision)prefixPreparing=false;logConsole.warn("Reader layout preparation",String(error));});
    onCleanup(()=>task.cancel());
  });
  const layout=createMemo(()=>{if(progressivePage)return pageLayoutPlaceholder;importedRevision();return imported?.layout()??windowed()?.layout()??prepared()?.layout??{rows:[],height:0,textLength:0};});

  const [pageAnchor,setPageAnchor]=createSignal<PageAnchor>();
  const [initialPagePosition,setInitialPagePosition]=createSignal<BookPosition>();
  const [acknowledgedInput,setAcknowledgedInput]=createSignal(0);
  const [producer,setProducer]=createSignal<BookPage>();
  const bookPosition=()=>pageAnchor()??initialPagePosition();
  const [pageDirection,setPageDirection]=createSignal<1|-1>(1);
  const [memoryPressure,setMemoryPressure]=createSignal(memoryPressureLevel());
  const [pageForeground,setPageForeground]=createSignal(lifecycle()==="active");
  const round=()=>getDisplayMetrics().shape==='round';
  const measurePageText=(text:string,slot:number)=>getOps().measureText(text,slot);
  const measureBatch=atlasWidthBatch(measurePageText);
  const paginateCached=createBookPaginator(measurePageText,atlasLineBreaks());
  onCleanup(onMemoryTrim(5,level=>{setMemoryPressure(level);const document=windowed();if(document)document.trimMemory(documentAnchorAt(document.layout(),scroller.offset(),headerHeight()),level);if(level>0){layoutContent.trimMemory();paginateCached.trimMemory();}}));
  let previousFontGeometry=fontGeometry(),previousBookFonts=fonts();
  createEffect(()=>{
    if(!progressivePage)return;
    const revision=fontGeometry(),preset=props.preset;
    const input=imported?[]:blocks(),plain=input.length===1&&input[0]?.type==='text'?input[0]:undefined;
    const geometry={
      lookahead:useRing?4:2,width:props.width,height:props.height,round:round(),fontSize:props.fontSize,preset,
      ratios:ratios(),header:props.header?.map(entry=>entry.height),footer:props.footer?.map(entry=>entry.height),
      unloaded:imported?(index:number)=>imported.text(index)===undefined:undefined,
      measure:measurePageText,measureBatch,
    };
    const changed=()=>setBookRevision(value=>value+1);
    const book=imported?new ImportedPageBook(imported,geometry,changed,reportImportedError):
      plain&&plain.text.length>512?new SourcePageBook(plain,geometry,changed,reportImportedError):(()=>{
      const roles:TypographyRole[]=['title','subtitle','quote','code','link'],resolveFont=fonts();
      const fontVersion=JSON.stringify([watchAppVersion,frameworkLock.revision,revision,getDisplayMetrics(),
        [0,1,2,3,7,8,10,33,34,35,36,37].map(getFontMetrics),
        preset&&[resolveFont(preset.body),...roles.map(role=>resolveFont(resolvedReaderStyle(preset,role)))]]);
      return new ProgressiveBook(input,{...geometry,pageIndex:localPageIndex(kv,props.articleId,fontVersion)},changed,reportImportedError);
    })();
    setProgressiveBook(book);
    onCleanup(()=>book.close());
  });
  let activated = !props.preparingChapter;
  createEffect(()=>{if(props.active)activated=true;});
  const pageWarm=()=>(props.active||props.preparingChapter===true)&&pageForeground()&&
    memoryPressure()<(progressiveBook() instanceof ProgressiveBook?1:3);
  createEffect(()=>{
    const book=progressiveBook(),position=producer()?.anchor??bookPosition(),direction=pageDirection(),warm=pageWarm();
    if(book&&position)book.focus(position,normalizedTextLength(),direction,warm);
  });
  createEffect(()=>{
    const book=progressiveBook();
    if(!(book instanceof ProgressiveBook)||!bookPosition()||!pageWarm()||playing())return;
    const idle=delay(1500);
    void idle.result.then(()=>book.setFarPreparation(true),()=>{});
    onCleanup(()=>{idle.cancel();book.setFarPreparation(false);});
  });
  const failedPageLayout=()=>{bookRevision();return progressiveBook()?.layoutFailed===true;};
  const totalBookPages=()=>{bookRevision();return progressiveBook()?.totalPages;};
  const progressiveViewport=createMemo((previous:import("../reader/progressive-book").BookViewport|undefined)=>{
    if(producer()&&previous)return previous;
    const book=progressiveBook(),position=bookPosition();
    bookRevision();
    if(book&&position)return book.viewport(position,normalizedTextLength(),pageWarm());
  },undefined,{equals:(before,after)=>before===after||!!before&&!!after&&before.index===after.index&&
    before.atEnd===after.atEnd&&before.pages.length===after.pages.length&&before.pages.every((page,index)=>page===after.pages[index])});
  const producerViewport=createMemo(()=>{
    const page=producer();if(!page)return;
    bookRevision();return progressiveBook()?.viewport(page.anchor,normalizedTextLength(),pageWarm());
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
  if(progressivePage)createEffect(()=>{
    if(!props.active||!props.onApproachChapter||!pageWarm()||memoryPressure()>0)return;
    const page=producer()??bookPage(),direction=pageDirection();
    if(!page||page.loading!==undefined)return;
    const anchor=page.anchor;
    if(anchor.section==='footer'&&direction>0||anchor.section==='header'&&direction<0){
      props.onApproachChapter(direction);return;
    }
    if(anchor.section!=='body')return;
    if(imported){
      if(anchor.blockIndex!==(direction>0?imported.handle.chunkCount-1:0))return;
      const length=imported.text(anchor.blockIndex)?.length;
      if(length!==undefined&&(direction>0?length-anchor.sourceStart:anchor.sourceStart)<1400)
        props.onApproachChapter(direction);
    }else if((direction>0?normalizedTextLength()-anchor.character:anchor.character)<1400)
      props.onApproachChapter(direction);
  });
  const [hotPage,setHotPage]=createSignal<BookPage>();
  const [hotPages,setHotPages]=createSignal<readonly BookPage[]>([]);
  let hotIndex=0,hotDirection:1|-1=1;
  let hotBook:ReturnType<typeof progressiveBook>;
  // A hot input selects an immutable texture. Update the pagination window
  // on an input-free frame; a save can read the displayed anchor immediately.
  const displayedPage=()=>untrack(producer)??(hotBook===progressiveBook()?untrack(hotPage)??bookPage():bookPage());
  const flushProducer=()=>{
    const page=untrack(producer);
    if(page)batch(()=>{setProducer(undefined);setPageAnchor(page.anchor);});
  };
  const flushHotPage=()=>{
    flushProducer();
    const page=untrack(hotPage);
    if(!page)return;
    const book=hotBook;
    hotBook=undefined;
    batch(()=>{
      setHotPage(undefined);
      if(progressiveBook()===book){setPageDirection(hotDirection);setPageAnchor(page.anchor);}
    });
  };
  const publishHotPage=()=>{
    const page=untrack(hotPage),book=hotBook;
    if(!page)return;
    // Advance the two-page raster window without notifying every observer
    // of the persisted reading position. A cold edge still moves the real
    // pagination cursor so it can prepare a new source window or chapter.
    if(directionSaveAt&&props.active&&book===progressiveBook()&&
        (book instanceof SourcePageBook||book instanceof ImportedPageBook)){
      const view=book.viewport(page.anchor,normalizedTextLength(),true);
      const far=view?.pages[view.index+2*hotDirection];
      const home=bookPage()?.anchor;
      if(view&&view.pages[view.index]===page&&far?.anchor.section==='body'&&
          home?.blockIndex===page.anchor.blockIndex&&Math.abs(home.sourceStart-page.anchor.sourceStart)<512){
        hotIndex=view.index;
        setHotPages(view.pages);
        return;
      }
    }
    traceServiceWork("reader.publishPosition",flushHotPage);
  };
  if(progressivePage)onCleanup(()=>cancelFramePreparation(publishHotPage));
  const bookAtEnd=()=>progressivePage?progressiveViewport()?.atEnd===true:bookPageIndex()===bookPages().length-1;
  let lastBookAnchor:PageAnchor|undefined;
  createEffect(()=>{if(props.pageMode&&bookPage())lastBookAnchor=bookPage()!.anchor;});
  const EMPTY_HIGHLIGHT_RECTS:ReadonlyMap<ReaderRow,{left:number;top:number;width:number;height:number}>=new Map();
  const systemCaretsMap=new Map<ReaderRow,readonly number[]>();
  const [systemCaretsRevision,setSystemCaretsRevision]=createSignal(0);
  const updateRowCarets=(positions:readonly number[]|undefined,owner:ReaderRow)=>{
    const previous=systemCaretsMap.get(owner);
    if(!positions?.length){
      if(previous===undefined)return;
      systemCaretsMap.delete(owner);
    }else{
      if(previous&&previous.length===positions.length&&previous.every((value,index)=>value===positions[index]))return;
      systemCaretsMap.set(owner,positions);
    }
    if(props.highlight)setSystemCaretsRevision(value=>value+1);
  };
  const highlightRects=createMemo(()=>{
    const highlight=props.highlight;
    // Caret delivery must not invalidate every mounted row when speech is absent.
    if(!highlight)return EMPTY_HIGHLIGHT_RECTS;
    systemCaretsRevision();
    return contentHighlightRects(layout(),imported&&highlight.importedChunkIndex!==undefined?{...highlight,contentBlockIndex:highlight.importedChunkIndex}:highlight,props.width-28,(text,slot)=>getOps().measureText(text,slot),systemCaretsMap);
  });
  const headerHeight=createMemo(()=>props.header?.reduce((sum,row)=>sum+row.height,0)??0);
  const footerReady=()=>!!imported||!!windowed()||!!props.pageMode||prepared()?.complete===true;
  const footerHeight=createMemo(()=>footerReady()?(props.footer?.reduce((sum,row)=>sum+row.height,0)??0):0);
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
  // Direct crown input updates the offset before VariableList runs its frame
  // callback. Mark it moving now so the earlier reader hook cannot persist
  // the first position or start speculative pagination in that gap.
  const manualScroll=(crownMoved=false)=>{
    followingSpeech=false;
    if(crownMoved&&props.active&&restored()&&!props.pageMode)setScrolling(true);
    setLastManualScroll(Date.now());
    handle.pause();
  };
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
  const eligibleLayers=createMemo(()=>{
    if(!progressivePage)return (_page:BookPage)=>false;
    const preset=props.preset,source=blocks(),eligible=new WeakMap<BookPage,boolean>();
    return (page:BookPage)=>{
      const existing=eligible.get(page);
      if(existing!==undefined)return existing;
      const result=useRing&&page.anchor.section==="header"&&!!props.rasterHeader?.(page,textEnvironment().pixelScale)||page.anchor.section==='body'&&page.lines.length>0&&
    page.lines.length<=64&&!page.controls?.length&&page.loading===undefined&&page.lines.every(line=>line.row.kind==='text'&&
      requiresReaderSystemText(line.row.text,preset,source[line.row.blockIndex]?.type==='text'?
        (source[line.row.blockIndex] as Extract<ContentBlock,{type:'text'}>).style:'body'));
      eligible.set(page,result);return result;
    };
  });
  const layerEligible=(page:BookPage)=>eligibleLayers()(page);
  const canLayer=createMemo(()=>progressivePage&&textEnvironment().rasterSupported&&!props.highlight&&
    Math.ceil(props.width*textEnvironment().pixelScale)<=512&&Math.ceil(props.height*textEnvironment().pixelScale)<=512);
  const layerFor=createRasterTextLayers(()=>{
    if(!progressivePage||!pageWarm()||memoryPressure()>0||!canLayer())return [];
    // Replenish the page window as soon as its visible layer moves. The
    // reading-position checkpoint can be published on a later idle turn.
    const staged=hotPage() && hotBook===progressiveBook();
    const view=producerViewport();
    const pages=view?.pages??(staged?hotPages():bookPages()),index=view?.index??(staged?hotIndex:bookPageIndex()),d=staged?hotDirection:pageDirection();
    const desired=(useRing?[0,d,-d,2*d,3*d,4*d,-2*d]:[0,d,2*d,-d,-2*d]).map(delta=>pages[index+delta]);
    if(view)desired.push(bookPage());
    return desired.filter((page):page is BookPage=>!!page&&layerEligible(page));
  },page=>{
    const env=textEnvironment(),scale=env.pixelScale,lines=page.anchor.section==="header"?props.rasterHeader?.(page,scale)??[]:[];
    for(const line of page.lines){
      const row=line.row;if(row.kind!=='text')return;
      const block=blocks()[row.blockIndex],style=block?.type==='text'?block.style:'body';
      lines.push({...readerTextLineOptions(row,style,props.fontSize,line.width,scale,props.preset,env.fontMetrics(row.fontSlot),fonts(),undefined,0,env.revision),x:line.left*scale,y:line.top*scale});
    }
    const bg=props.preset?.background;
    const pagerBackground=useRing&&(!bg||bg.type==="SOLID"&&!bg.overlayOpacity&&(bg.colorArgb>>>24)===255)?bg?.colorArgb??0xff000000:undefined;
    return {pagerBackground,widthPx:Math.ceil(props.width*scale),heightPx:Math.ceil(props.height*scale),lines};
  },()=>useRing&&canLayer()&&(!props.preset||props.preset.background.type==="SOLID"&&
    !props.preset.background.overlayOpacity&&(props.preset.background.colorArgb>>>24)===255));
  // Positions remain stable when a source window shifts around the cursor.
  // An external seek with no overlapping pages starts a new native session.
  const anchorKey=({section,blockIndex,sourceStart,sectionOffset}:PageAnchor)=>[section,blockIndex,sourceStart,sectionOffset].join("/");
  let ringScope=nextRingScope++,positions=new Map<string,number>(),ringBook:ReturnType<typeof progressiveBook>;

  const nativeRing=createMemo(()=>{
    if(!useRing||!canLayer()||memoryPressure()>0)return;
    const staged=hotPage()&&hotBook===progressiveBook();
    const view=producerViewport();
    const pages=view?.pages??(staged?hotPages():bookPages()),index=view?.index??(staged?hotIndex:bookPageIndex());
    const current=pages[index];
    if(!current)return;
    const source=progressiveBook();
    const overlap=source===ringBook?pages.findIndex(page=>positions.has(anchorKey(page.anchor))):-1;
    ringBook=source;
    if(overlap<0)ringScope=nextRingScope++;
    const start=overlap<0?-index:positions.get(anchorKey(pages[overlap]!.anchor))!-overlap;
    positions=new Map(pages.map((page,i)=>[anchorKey(page.anchor),start+i]));
    const buffers=Array.from({length:9},(_,i)=>{
      const page=pages[index+i-4];
      return page&&layerEligible(page)?layerFor.bufferId(page)??0:0;
    });
    const first=pages[0],last=pages.at(-1);
    const book=progressiveBook();
    const end=last?.anchor.section==="footer"&&book?.viewport(last.anchor,normalizedTextLength(),true)?.atEnd;
    const beginning=first?.anchor.section==="header"&&first.controls?.[0]?.index===0&&first.controls[0].offset===0;
    const chapter={id:props.articleId,previous:props.previousChapter,next:props.nextChapter,
      first:beginning?start:undefined,last:end?start+pages.length-1:undefined};
    return {chapter,acknowledgedInput:acknowledgedInput(),settled:!producer(),scope:ringScope,center:start+index,buffers,x:props.touchOrigin?.left??0};
  });
  createSystemTextPrefetch(()=>{
    if(!props.pageMode||!props.active||!restored()||!pageForeground()||memoryPressure()>0)return;
    const pages=bookPages(),index=bookPageIndex(),direction=pageDirection();
    const source=blocks(),size=props.fontSize,preset=props.preset,resolver=fonts(),environment=textEnvironment();
    const useLayers=progressivePage&&canLayer();
    const distances=[direction,-direction,2*direction,-2*direction].filter(distance=>{
      const page=pages[index+distance];
      return !!page&&!(useLayers&&layerEligible(page));
    });
    if(!distances.length)return;
    return ()=>distances.flatMap(distance=>
      adjacentPageTextOptions(pages,index,source,size,preset,resolver,environment,distance));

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
    const page=props.pageMode?displayedPage():undefined;
    if(progressivePage&&(!page||page.loading!==undefined))return lastPageProgress;
    if(page){
      const start=page.anchor;
      const section=start.section==='body'?{}:{section:start.section,sectionOffset:start.sectionOffset};
      if(imported){
        const importedAnchor={marker:imported.handle.marker,chunkIndex:start.blockIndex,charOffset:start.sourceStart,fraction:0,...section};
        return normalizeReadingProgress({offset,progress:imported.progress(importedAnchor,page.sourceByteStart),updatedAt:Date.now(),importedAnchor,stateVersion:loadedStateVersion});
      }
      const media=progressivePage&&start.section==='body'&&!!blocks()[start.blockIndex]&&blocks()[start.blockIndex]!.type!=='text'?{mediaIndex:start.blockIndex}:{};
      const textAnchor={character:start.character,fraction:0,...section,...media};
      const length=normalizedTextLength();
      return normalizeReadingProgress({offset,progress:start.section==='footer'?1:length?start.character/length:lastPageProgress?.progress??0,updatedAt:Date.now(),textAnchor,stateVersion:loadedStateVersion});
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
    const page=progressivePage?displayedPage()?.anchor??lastBookAnchor:undefined;
    if(page===lastSavedPage)return false;
    if(!page||!lastSavedPage)return true;
    return page.section!==lastSavedPage.section||page.sectionOffset!==lastSavedPage.sectionOffset
      ||page.character!==lastSavedPage.character||page.blockIndex!==lastSavedPage.blockIndex||page.sourceStart!==lastSavedPage.sourceStart;
  };
  const preciseSave=():Promise<void>=>{
    if(!activated||!restored()||disposed||!preciseProgressChanged())return writes.flush();
    const value=currentProgress();if(!value)return writes.flush();
    const {offset}=value;
    const anchor=progressivePage?displayedPage()?.anchor??lastBookAnchor:undefined;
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
    if(scrolling()||cancelProgressTimer||!foreground||!props.active||!restored()||props.pageMode&&tapTimer||!progressChanged())return;
    const scrollingContinuous=!props.pageMode&&scroller.state()!=="idle";
    const wait=Math.max(lastSave+1000-now,props.pageMode?pageTurnAt+100-now:scrollingContinuous?1000:0);
    if(wait<=0){void save();return;}
    cancelProgressTimer=schedule(wait,()=>{
      cancelProgressTimer=undefined;
      if(disposed||scrolling()||!foreground||!props.active||!restored()||(props.pageMode&&tapTimer))return;
      if(!props.pageMode&&scroller.state()!=="idle"){saveAfterMovement(Date.now());return;}
      void save();
    });
  };
  const removeCheckpoint=onLifecycleCheckpoint(()=>{
    if(!activated)return;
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
  const activatePreparedChapter=progressivePage&&props.preparingChapter?async()=>{
    const progress=await precise.load(props.articleId);
    if(!disposed)loadedStateVersion=progress.stateVersion;
  }:undefined;
  const handle:ReaderBodyHandle={activatePreparedChapter,failed:()=>failedPageLayout()||importedReadFailed,ready:()=>restored()&&(!progressivePage||!failedPageLayout()&&!!bookPage()&&bookPage()?.loading===undefined),manualScroll,turnPage:direction=>tap(direction),tap:()=>tap(),scroller,playing,setPlaying:value=>setPlaying(value),pause:()=>{clearPendingTurn();if(playing())setPlaying(false);},reachedBottom:()=>restored()&&(props.pageMode?bookAtEnd()&&(!progressivePage||bookPage()?.loading===undefined):!!(imported||windowed()||prepared()?.complete)&&readerReachedBottom(headerHeight()+layout().height+footerHeight(),props.height,scroller.offset())),flushProgress:save};
  props.ref(handle);
  let directionSaveAt=0;
  let directionWake:(()=>void)|undefined;
  const cancelDirectionSave=()=>{
    directionSaveAt=0;tapTimer=undefined;
    directionWake?.();directionWake=undefined;
    cancelFramePreparation(finishDirectionSave);
  };
  function armDirectionSave(){
    if(directionWake||!directionSaveAt)return;
    directionWake=schedule(Math.max(1,directionSaveAt-Date.now()),()=>{
      directionWake=undefined;
      if(Date.now()<directionSaveAt)armDirectionSave();
      else if(directionSaveAt)requestFramePreparation(finishDirectionSave);
    });
  }
  function finishDirectionSave(){
    if(!directionSaveAt)return;
    if(pendingTurn||queuedDirections.length)directionSaveAt=Math.max(directionSaveAt,Date.now()+100);
    if(Date.now()<directionSaveAt){armDirectionSave();return;}
    cancelDirectionSave();
    flushHotPage();
    if(props.active)void save();
  }
  let tapOrigin:PageAnchor|undefined,tapOriginMovement=0;
  const tap=(direction=0)=>{
    if(!props.active||!restored()||progressivePage&&(!bookPage()||failedPageLayout()))return;
    if(progressivePage&&direction){
      flushProducer();
      if(tapTimer&&!directionSaveAt){tapTimer();tapTimer=undefined;}
      if(playing())setPlaying(false);
      tapOrigin=undefined;
      if(pendingTurn||cancelQueuedTurn)queuedDirections.push(direction);
      else if(!selectPreparedPage(direction)){
        // Start paging immediately when the missing next page is known.
        // Only pagination and raster work run in the idle job queue.
        if(neighborPage(direction<0?-1:1))turnBookPage(direction,true,false);
        else {queuedDirections.push(direction);drainQueuedSoon();}
      }
      directionSaveAt=Date.now()+300;
      tapTimer=cancelDirectionSave;armDirectionSave();
      return;
    }
    if(progressivePage)flushHotPage();
    directionSaveAt=0;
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
  const queuedDirections:number[]=[];
  let cancelQueuedTurn:(()=>void)|undefined;
  const cancelDrain=()=>cancelFramePreparation(drainQueued);
  function drainQueued(){
    cancelQueuedTurn=undefined;
    if(disposed||!props.active||!pageForeground()){clearPendingTurn();return;}
    const direction=queuedDirections.shift();
    if(direction)turnBookPage(direction,true,false);
    drainQueuedSoon();
  }
  function drainQueuedSoon(){
    if(cancelQueuedTurn||!queuedDirections.length||pendingTurn)return;
    cancelQueuedTurn=cancelDrain;requestFramePreparation(drainQueued);
  }
  let pendingTurn:{direction:1|-1;manual:boolean;persist:boolean;book:ProgressiveBook|SourcePageBook|ImportedPageBook;origin:PageAnchor}|undefined;
  // A ready user-requested turn is foreground display work. Cold pagination
  // retains its bounded idle job. Consume at most one queued turn per tick.
  if(progressivePage)onFrame(()=>{
    if(!pendingTurn&&queuedDirections.length&&props.active&&pageForeground()&&selectPreparedPage(queuedDirections[0]!)){
      queuedDirections.shift();
      if(!queuedDirections.length){cancelQueuedTurn?.();cancelQueuedTurn=undefined;}
    }
  },()=>queuedDirections.length>0&&!pendingTurn&&props.active&&pageForeground());
  function clearPendingTurn(){
    cancelQueuedTurn?.();cancelQueuedTurn=undefined;queuedDirections.length=0;
    releasePendingTurn();
  }
  function releasePendingTurn(){
    pendingTurn?.book.cancelAdjacent();
    pendingTurn=undefined;
  }
  const neighborPage=(direction:1|-1)=>{
    const view=producerViewport();if(producer())return view?.pages[view.index+direction];
    const staged=hotPage() && hotBook===progressiveBook();
    return (staged?hotPages():bookPages())[(staged?hotIndex:bookPageIndex())+direction];
  };
  function commitNativeTurn(direction:1|-1,composited=false,input=0){
    batch(()=>{
      if(input)setAcknowledgedInput(input);
      synchronizeNativeTurn(direction,composited);
    });
  }
  function synchronizeNativeTurn(direction:1|-1,composited:boolean){
    const next=neighborPage(direction);
    if(useRing&&next&&next.loading===undefined&&!pendingTurn&&!queuedDirections.length){
      // The compositor already consumed the input. Synchronize the producer
      // cursor even when the destination's GPU registration is outstanding.
      if(playing())setPlaying(false);
      followingSpeech=false;
      if(props.speechPlaying)setLastManualScroll(Date.now());
      cancelFramePreparation(publishHotPage);
      hotBook=undefined;
      batch(()=>{
        setHotPage(undefined);setPageDirection(direction);
        if(composited&&layerEligible(next))setProducer(next);
        else {setProducer(undefined);setPageAnchor(next.anchor);}
      });
      pageMovement=++movementSequence;lastBookAnchor=next.anchor;pageTurnAt=Date.now();
      if(tapTimer&&!directionSaveAt)tapTimer();
      tapOrigin=undefined;directionSaveAt=pageTurnAt+300;tapTimer=cancelDirectionSave;armDirectionSave();
      return;
    }
    flushProducer();
    batch(()=>{
      if(next)layerFor.useRegistered(next);
      tap(direction);
    });
  }
  function selectPreparedPage(direction:number){
    if(!direction||!canLayer()||pendingTurn)return false;
    const staged=untrack(hotPage);
      const pages=staged&&progressiveBook()===hotBook?hotPages():bookPages();
      const index=staged&&progressiveBook()===hotBook?hotIndex:bookPageIndex();
      const next=index+(direction<0?-1:1),page=pages[next],current=pages[index];
      if(page&&current&&layerFor.registered(current)&&layerFor.registered(page)){
        hotIndex=next;hotBook=progressiveBook();hotDirection=direction<0?-1:1;
        followingSpeech=false;
        if(props.speechPlaying)setLastManualScroll(Date.now());
        pageMovement=++movementSequence;pageTurnAt=Date.now();lastBookAnchor=page.anchor;
        batch(()=>{
          setHotPages(pages);
          if(serviceWorkTracing())traceServiceWork("reader.pageChange",()=>setHotPage(page),imported?page.anchor.blockIndex*1_000_000+page.anchor.sourceStart:page.anchor.character);
          else setHotPage(page);
        });
        requestFramePreparation(publishHotPage);
        return true;
      }
    return false;
  }
  const turnBookPage=(direction:number,manual=true,persist=true):boolean=>{
    if(progressivePage&&manual&&!persist&&selectPreparedPage(direction))return true;
    flushHotPage();
    const index=bookPageIndex();
    const adjacent=bookPages()[index+direction];
    if(progressivePage&&(!adjacent||!layerFor.registered(adjacent)&&layerFor.preparing(adjacent))){
      if(adjacent||direction>0&&!bookAtEnd()||direction<0&&progressiveBook()?.hasPreviousWindow){
        const book=progressiveBook(),origin=bookPage()?.anchor;
        if(!book||!origin)return false;
        const step=direction<0?-1:1;
        pendingTurn={direction:step,manual,persist,book,origin};
        if(!adjacent)book.requestAdjacent(step);setBookRevision(value=>value+1);
        return true;
      }
      if(manual&&props.onChapterEdge){
        props.onChapterEdge(direction<0?-1:1,queuedDirections.splice(0));
      }
      return false;
    }
    const next=Math.max(0,Math.min(bookPages().length-1,bookPageIndex()+direction));
    if(next===bookPageIndex())return false;
    if(manual){followingSpeech=false;setLastManualScroll(Date.now());if(playing())setPlaying(false);}
    const destination=bookPages()[next]!.anchor;
    releasePendingTurn();
    if(progressivePage)pageMovement=++movementSequence;
    pageTurnAt=Date.now();
    traceServiceWork("reader.pageChange",()=>batch(()=>{setPageDirection(direction<0?-1:1);setPageAnchor(destination);}),imported?destination.blockIndex*1_000_000+destination.sourceStart:destination.character);
    // Persist source anchors after paint, without walking/positioning the continuous document on input.
    if(persist)lastSave=0;
    return true;
  };
  createEffect(()=>{
    const pages=bookPages(),index=bookPageIndex(),book=progressiveBook(),active=props.active&&pageForeground(),automatic=playing(),layoutFailed=failedPageLayout();
    bookRevision();
    const destination=pendingTurn&&pages[index+pendingTurn.direction];
    const waiting=destination&&!layerFor.registered(destination)&&layerFor.preparing(destination);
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
      if(pages[index+pending.direction]&&!waiting){
        releasePendingTurn();
        turnBookPage(pending.direction,pending.manual,pending.persist);
        drainQueuedSoon();
        if(pending.manual&&!tapTimer&&!queuedDirections.length&&!cancelQueuedTurn)void save();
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
    if(!props.active||!props.speechPlaying||!restored()||props.pageMode||!props.highlight)return;
    const highlight=props.highlight,manualAt=lastManualScroll();
    const rectangles=highlightRects();
    const center=highlight?.isTitle?props.speechTitleCenter:highlightCenter(Array.from(rectangles,([row,rect])=>({top:headerHeight()+row.top+rect.top,height:rect.height})));
    const maximum=max();
    let cancelWait:(()=>void)|undefined,cancelSettle:(()=>void)|undefined;
    if(center!==undefined){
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
    untrack(()=>{lastFrame=0;controller.setBackground(!active||!foreground);if(!active){setScrolling(false);save();if(tapTimer){tapTimer();tapTimer=undefined;}}});
  });
  createEffect(()=>{
    const ready=restored(),active=props.active,moving=scrolling(),automatic=playing(),width=props.width,height=props.height,size=props.fontSize,preset=props.preset;
    // Only article readers expose a switch from continuous to paged reading.
    if(props.progressiveReader||!ready||!active||moving||automatic||props.pageMode!==false||windowed()||imported&&imported.handle.chunkCount>1||memoryPressure()>0)return;
    lastManualScroll(); // Only idle readers can have speculative work to cancel.
    const source=blocks();
    if(source.reduce((sum,block)=>sum+(block.type==='text'?block.text.length:0),0)>8192)return;
    const task=delay(1500);let preparation:ReturnType<typeof paginateCached.prepare>|undefined;
    void task.result.then(()=>{if(!disposed){
      // The scheduler still leaves 8 ms for the next frame and caps each
      // turn at 16 rows. Stop as soon as the reader starts moving again.
      preparation=paginateCached.prepare(source,{width,height,round:round(),fontSize:size,preset,unloaded:imported?index=>imported.text(index)===undefined:undefined},{budgetMs:3});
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
    const load=props.initialProgress?Promise.resolve(props.initialProgress):activatePreparedChapter?Promise.resolve(normalizeReadingProgress({})):props.progressiveReader?precise.load(props.articleId):legacy.load();
    void load.then(async progress=>{
      if(disposed)return;
      loadedStateVersion=props.progressiveReader?progress.stateVersion:undefined;
      if(progressivePage){
        if(props.chapterEdge&&!props.initialProgress){
          progress={offset:0,progress:props.chapterEdge>0?0:1,updatedAt:Date.now(),stateVersion:progress.stateVersion};
          pageMovement=++movementSequence;
        }
        lastPageProgress=progress;
        if(imported&&progress.importedAnchor?.marker!==imported.handle.marker)progress={...progress,importedAnchor:undefined};
        if(imported&&!progress.importedAnchor&&progress.progress>0){
          const target=importedByteTarget(imported.handle,progress.progress);
          await imported.ensurePage(target.chunkIndex);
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
    const revision=importedRevision(), offset=Math.floor((scroller.offset()-headerHeight())/40)*40;
    return {document,revision,offset,height:props.height};
  },undefined,{equals:(before,after)=>before===after||!!before&&!!after&&before.document===after.document&&before.revision===after.revision&&before.offset===after.offset&&before.height===after.height});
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
  onCleanup(clearPendingTurn);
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
  const roundSafeGeometry=createMemo(()=>{
    if(!props.fitRoundText)return null;
    const halfW=(props.width-28)/2,radius=Math.min(props.width,props.height)/2-3;
    const dySq=radius*radius-halfW*halfW;
    if(dySq<0)return {minScreenY:Infinity,maxScreenY:-Infinity};
    const cy=props.height/2,dy=Math.sqrt(dySq),topInset=props.top??40;
    return {minScreenY:cy-dy-topInset,maxScreenY:cy+dy-topInset};
  });
  const roundVisibleBand=createMemo(()=>{
    const geom=roundSafeGeometry();
    if(!geom)return null;
    const offset=scroller.offset();
    return {minY:offset+geom.minScreenY,maxY:offset+geom.maxScreenY};
  });
  const hasMedia=createMemo(()=>!imported&&props.blocks.some(block=>block.type!=="text"));
  const fullWindow=createMemo(()=>hasMedia()?0:Math.ceil((props.height+160)/Math.max(1,props.fontSize*(props.preset?.body.lineHeightEm??1.35))));
  const [firstWindow,setFirstWindow]=createSignal<number>();
  // Text rows can exchange owners with one another, never with title and
  // action controls. Keep a small pool of text rows across the header edge.
  const headerReserve=createMemo(()=>{
    const count=props.header?.length??0,body=fullWindow();
    return body&&count<=6&&body+count<=32&&!imported&&!windowed()&&!props.pageMode&&
      props.active&&!memoryPressure()?count:0;
  });
  // A long document starts with the normal viewport while its first chunk
  // is being measured. Borrow an idle turn per spare, including the partial
  // lines at either edge. Never expand a placeholder or open a media row.
  const [idleRows,setIdleRows]=createSignal(0);
  const spareLimit=createMemo(()=>{
    const count=props.header?.length??0,body=fullWindow();
    if(!body||count>6||body+count+TEXT_WINDOW_SLACK>32||imported||props.pageMode||!props.active||
       memoryPressure()||!pageForeground()||props.preparingChapter)return 0;
    return count+TEXT_WINDOW_SLACK-headerReserve();
  });
  createEffect(()=>{
    const limit=spareLimit();
    if(!limit){setIdleRows(0);return;}
    let count=Math.min(limit,untrack(idleRows));
    if(count===limit||!restored()||firstWindow()!==undefined||scrolling()||playing()||
       !Number.isFinite(framePreparationSlackMs()))return;
    const last=contentRows(layout()).at(fullWindow()+TEXT_WINDOW_SLACK-1);
    if(last?.kind!=="text"||!last.nativeParagraph||untrack(scroller.offset)!==0)return;
    const fill=()=>{
      if(scroller.state()!=="idle"||scroller.offset()!==0)return;
      if(++count<limit)requestFramePreparation(fill);
      setIdleRows(count);
    };
    requestFramePreparation(fill);
    onCleanup(()=>cancelFramePreparation(fill));
  });
  // Consume the reserve as the header leaves. Keeping it as a permanent
  // minimum would shift two new allocations to the first body-only window.
  const minimumRows=(first=0)=>firstWindow()??fullWindow()+Math.max(0,
    headerReserve()+Math.min(idleRows(),spareLimit())-first);
  let cancelFirstWindow:(()=>void)|undefined;
  onCleanup(()=>cancelFirstWindow?.());
  const updateMediaRatio=(block:Exclude<ContentBlock,{type:"text"}>,blockIndex:number,width:number,height:number)=>{
    untrack(()=>{
      const ratio=width/height;
      if(!Number.isFinite(ratio)||ratio<=0)return;
      const current=ratios()[blockIndex];
      if(readerMediaRatio(block,current)===ratio)return;
      const contentWidth=props.width-28;
      if(Math.abs(readerMediaHeight(block,contentWidth,current,props.height)-readerMediaHeight(block,contentWidth,ratio,props.height))<0.5)return;
      setRatios({...ratios(),[blockIndex]:ratio});
    });
  };
  const readerRowEquals=(a:ReaderRow,b:ReaderRow):boolean=>{
    if(a===b)return true;
    if(a.kind!==b.kind||a.blockIndex!==b.blockIndex||a.top!==b.top||a.height!==b.height||a.gap!==b.gap||a.character!==b.character||a.sourceStart!==b.sourceStart)return false;
    if(a.kind==="text"&&b.kind==="text"){
      return a.text===b.text&&a.fontSlot===b.fontSlot&&a.scale===b.scale&&a.color===b.color&&a.lineHeight===b.lineHeight&&a.tracking===b.tracking&&a.textAlign===b.textAlign&&a.textOffsetY===b.textOffsetY&&a.nativeBaseline===b.nativeBaseline&&a.nativeParagraph===b.nativeParagraph;
    }
    return a.kind!=="text"&&b.kind!=="text"&&a.block===b.block;
  };
  function makeEntry(initial:ReaderRow):PositionedScrollEntry {
    return {top:initial.top,key:readerRowKey(initial),data:initial,height:initial.height,retain:false,onPress:initial.kind==="text"?tap:undefined,
      render:(current?:()=>ScrollEntry)=>{
        const raw=()=>current?.().data as ReaderRow??initial;
        if(initial.kind==="text"){
          const row=createMemo(()=>raw() as Extract<ReaderRow,{kind:"text"}>);
          const visible=createMemo(()=>{
            const band=roundVisibleBand();
            if(!band)return true;
            const line=row();
            const top=(current?.() as PositionedScrollEntry|undefined)?.top??headerHeight()+line.top;
            // Use the full column so a short continuation cannot appear below a hidden line.
            const docTop=top+line.gap;
            return docTop>=band.minY&&docTop+line.lineHeight<=band.maxY;
          });
          const highlight=()=>{if(!props.highlight)return null;const rect=highlightRects().get(row());return rect?<View debugName="SpeechBodyHighlight" class="absolute" style={{insetL:rect.left,insetT:rect.top,width:rect.width,height:rect.height,bgColor:props.highlightColor??"#ff651557"}}/>:null;};
          const text=<ReaderTextRow cache={textCache} top={row().gap} environment={textEnvironment()} row={row()} style={styleForText(row())} fontSize={props.fontSize} width={props.width-28} preset={props.preset} fonts={fonts()} onCarets={updateRowCarets}/>;
          return <View class="absolute inset-0" accessibilityHidden={!visible()}
            style={{opacity:visible()?1:0}}>{highlight()}{text}</View>;
        }
        return (()=>{const row=createWindowValue(()=>raw() as Exclude<ReaderRow,{kind:"text"}>);return <View onPress={()=>{if(props.active){handle.pause();props.onMedia(row.block);}}} focusable class="absolute left-[0] right-[0] bg-[#161616]" style={{insetT:row.gap,height:row.height-row.gap}}>
      {row.kind==="image"?<RemoteImage inline url={resolveUrl(row.block.url,props.baseUrl)??""} filePath={props.offlineMedia?.[row.block.url]} width={props.width-28} height={row.height-row.gap} fit="contain" onSize={(width,height)=>updateMediaRatio(row.block,row.blockIndex,width,height)}/>:<>{row.block.type==="video"&&row.block.poster?<RemoteImage url={resolveUrl(row.block.poster,props.baseUrl)??""} filePath={props.offlineMedia?.[row.block.poster]} width={props.width-28} height={row.height-row.gap} fit="contain" onSize={(width,height)=>updateMediaRatio(row.block,row.blockIndex,width,height)}/>:null}<Image src="../assets/icons/play-circle.svg" class="absolute w-[24] h-[24]" style={{insetL:(props.width-28-24)/2,insetT:(row.height-row.gap-24)/2}}/></>}
    </View>;})();}};}
  const indexedEntries=createMemo(()=>{
    const snapshot=prepared();
    if(snapshot&&!imported&&!windowed())return snapshot;
    return readerWindowEntries(contentRows(layout()),makeEntry,imported??windowed()??props.blocks);
  });
  return <View debugName="ReaderViewport" accessibilityHint={totalBookPages()===undefined?undefined:`共 ${totalBookPages()} 页`} class="absolute left-[0] right-[0]" style={{insetT:props.top??40,height:props.height,bgColor:props.preset?readerColor(props.preset.background.colorArgb):"#000000"}}>
    {props.preset&&<ReaderBackground background={props.preset.background} snapshot={backgrounds()} width={props.width} height={props.height} active={props.active}/>}
    <Show when={props.pageMode} fallback={<>
    <ScrollEntries onOffsetChange={()=>saveAfterMovement(Date.now())} retainRows={0} reuseMinimum={!hasMedia()} recycleBufferRows={hasMedia()?0:RECYCLE_ROWS} overscan={firstWindow()===undefined?80:FIRST_TEXT_OVERSCAN} minRows={minimumRows} recycleKey={entry=>(entry.data as ReaderRow|undefined)?.kind==="text"?"reader-text":undefined} entryEquals={(a,b)=>!!a.data&&!!b.data&&a.key===b.key&&a.top===b.top&&a.height===b.height&&a.onPress===b.onPress&&readerRowEquals(a.data as ReaderRow,b.data as ReaderRow)} onManualScroll={manualScroll} onScrollStateChange={moving=>{const alreadyMoving=scrolling();setScrolling(moving);props.onMoving?.(moving);if(moving&&!alreadyMoving&&!followingSpeech)manualScroll();if(!moving)saveAfterMovement(Date.now());}} controller={scroller} height={props.height} padding={14} verticalPadding={0} gap={0} inputActive={()=>props.active&&restored()} onLongPress={props.onSpeechControls?contact=>{if(tapTimer){tapTimer();tapTimer=undefined;}handle.pause();const anchor=pressedSpeechAnchor(layout(),blocks(),contact.startX-(props.touchOrigin?.left??0),contact.startY-(props.touchOrigin?.top??0)-(props.top??40),scroller.offset(),headerHeight(),props.width,(text,slot)=>getOps().measureText(text,slot),14,systemCaretsMap);if(anchor?.contentBlockIndex!==undefined)appLogger.d("ReadAloudTouch",`${imported?"imported chunk":"content block"}=${anchor.contentBlockIndex} position=Offset(${contact.startX}, ${contact.startY-(props.top??40)}) offset=${anchor.contentCharOffset??null} text=<redacted>`);props.onSpeechControls?.(imported&&anchor?.contentBlockIndex!==undefined?{importedChunkIndex:anchor.contentBlockIndex,importedCharOffset:anchor.contentCharOffset??0}:anchor);}:undefined} entries={props.header??[]} footerEntries={footerReady()?props.footer??[]:[]} indexedEntries={indexedEntries()}/>
    </>}><Show when={restored()&&!failedPageLayout()?bookPage():undefined} fallback={progressivePage?<View class="absolute inset-0 items-center justify-center">
      <Show when={failedPageLayout()}><View onPress={()=>progressiveBook()?.retry()} focusable accessibilityRole="button" class="h-[48] items-center justify-center">
        <Text class="text-sm text-[#f5f5f5]">排版失败，点此重试</Text>
      </View></Show>
    </View>:undefined}>{initial=>{
      const first=initial();
      const page=useRing?createMemo((previous:BookPage)=>bookPage()??previous,first):initial;
      return <ReaderBookPage layer={progressivePage&&canLayer()&&page().anchor.section==="body"?layerFor.registered((hotPage()&&hotBook===progressiveBook()?hotPage():undefined)??page()):undefined} visiblePage={()=>displayedPage()??page()}
          rasterTaps={useRing&&layerEligible(producer()??page())} staged={props.preparingChapter} ring={nativeRing()} nativeLayer={progressivePage&&canLayer()?layerFor.registered((hotPage()&&hotBook===progressiveBook()?hotPage():undefined)??page()):undefined} onNativeTurn={commitNativeTurn} neighborLayer={(direction,registered)=>{const other=neighborPage(direction);return other?(registered?layerFor.registered(other):layerFor.get(other)):undefined;}} cache={textCache} page={page()} width={props.width} height={props.height} round={round()} active={props.active&&restored()&&!props.capturePageInput} touchOrigin={props.touchOrigin} header={props.header??[]} footer={props.footer??[]} blocks={blocks()} preset={props.preset} fontSize={props.fontSize} fonts={fonts()} environment={textEnvironment()} highlight={props.highlight} highlightColor={props.highlightColor} offlineMedia={props.offlineMedia} baseUrl={props.baseUrl} onImageSize={(index,width,height)=>untrack(()=>{const block=blocks()[index];if(!block||block.type==="text")return;const ratio=width/height;if(Number.isFinite(ratio)&&ratio>0&&readerMediaRatio(block,ratios()[index])!==ratio)setRatios({...ratios(),[index]:ratio});})} onTap={direction=>serviceWorkTracing()?traceServiceWork("reader.pageTap",()=>tap(direction)):tap(direction)} swipePages={progressivePage} onMedia={props.onMedia} onLongPress={props.onSpeechControls?line=>{if(tapTimer){tapTimer();tapTimer=undefined;}handle.pause();const start=line?{blockIndex:line.row.blockIndex,sourceStart:line.row.sourceStart??0}:bookPage()!.anchor;props.onSpeechControls?.(imported?{importedChunkIndex:start.blockIndex,importedCharOffset:start.sourceStart}:{contentBlockIndex:start.blockIndex,contentCharOffset:start.sourceStart});}:undefined}/>;}}</Show></Show>

    <View class="absolute h-[18] items-center justify-center" style={{insetL:(props.width-Math.min(160,props.width-24))/2,width:Math.min(160,props.width-24),...(props.pageMode?{insetT:props.height/2-9}:{insetB:0}),opacity:feedback()?1:0}}><Text class="text-xs text-[#45d6a7]">{feedback()}</Text></View>
  </View>;
}

export const progressiveReaderKey='watchrss.reader.progressive-pagination.enabled';

export function progressiveReaderEnabled(){
  return progressiveReaderAllowed()||(debugGate.allowed&&kv.get<boolean>(progressiveReaderKey)===true);
}

export function ReaderBody(props:ReaderBodyProps) {
  return traceServiceWork("reader.ReaderBody",()=>{
    if(!props.progressivePagination)return ReaderBodyImpl(props);
    void refreshWatchClientFeatures();
    if(!progressiveReaderEnabled())return props.preparingChapter?null:ReaderBodyImpl(props);

    // Freeze the mode for each child. Its cleanup samples the source anchor
    // before the next mode mounts, and its owned geometry dies with the child.
    const [mounted,setMounted]=createSignal(!props.pageMode);
    if(!mounted()){
      const timer=delay(1);
      void timer.result.then(()=>setMounted(true),()=>{});
      onCleanup(()=>timer.cancel());
    }
    const mode=createMemo(()=>mounted()?{pageMode:props.pageMode,id:props.articleId}:undefined);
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
