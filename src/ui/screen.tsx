import { scrollByCrown } from "./crown-scroll.ts";
import {prepareReaderFirstBatch} from '../reader/platform-layout';
import {prepareFirstText} from '../reader/first-text';
import {createSystemTextCache,prefetchSystemTextLines} from '@podjs/framework/text';
import {coalescedRead} from "../core/coalesced-read";
import {yieldIdleFrame,requestFramePreparation,cancelFramePreparation} from '@podjs/framework/text-layout';
import {onMemoryTrim,memoryPressureLevel} from '@podjs/framework/memory';
import {ReaderRasterInput,createReaderRasterInput} from './reader-raster-input.ts';
import {novelPageDirection} from '../reader/novel';
import {allowsRssFetch,allowsRssSource,teenModeBlocksRoute,TEEN_RSS_DISABLED} from '../settings/teen-mode-policy.ts';
import { createEffectiveRouteStack } from "./effective-route-stack.ts";
import { createBluetoothWarningNavigation } from "./bluetooth-warning-navigation.ts";
import { BluetoothWarningPage } from "./NetworkUnavailableOverlay.tsx";
import {browserOpenFailureMessage} from "../browser/open-failure.ts";
import {preserveNetworkContent} from '../network/context.ts';
import {isNetworkRecoveryCancellation} from '../network/recovery.ts';
import {bindBluetoothWarningRoute,useBluetoothWarningConnection,createHostNetworkRecovery,NetworkRecoveryProvider,NetworkRecoveryLayer,observeNetworkRecovery} from './network-recovery.tsx';
import {readCloudAccountStatus,subscribeCloudAccountStatus} from '../cloud/status.ts';
import {bindShellCommands} from '../debug/shell-host.ts';
import {PlayerLoadingIndicator} from './PlayerLoadingIndicator.tsx';
import {playerGesture,rotateVector} from "./player-gestures.ts";
import {rightSwipeBack} from '../navigation/right-swipe-back.ts';
import {backStackSize,douyinControlsCoverPlayer,usesImmersiveBackObserver} from '../navigation/back-target.ts';
import {idleHit} from '../diagnostics/idle-counters';
import {douyinBench} from '../douyin/bench.ts';
import {startExternalDebug} from '../debug/external-host.ts';
import {traceServiceWork} from "@podjs/framework/service-trace";
import {markFeedArticleRead} from "./reader-open-state.ts";
import {CONTENT_DOWNLOAD_MISSING,CONTENT_FAST_OPEN_MS,CONTENT_LOCAL_FAST_OPEN_MS,contentDownloadProgressSource,createContentDownloadSession,settleWithin} from "./content-downloading.ts";
import {cachedOfflineStatus} from "../reader/offline-download.ts";
import {readerBodyState} from '../reader/body-state.ts';
import {useMinuteClock} from './minute-clock.ts';
import {ActivityLog} from '../logs/activity.ts';
import {activityStateHub} from '../navigation/activity-host.ts';
import {captureActivityNavigation,resolveActivityNavigation,routeMemory,CONTENT_ACTIVITY_KEY} from '../navigation/activity-navigation.ts';
import {startupActivityNavigation} from '../navigation/startup-navigation.ts';
import {InformationActivity} from '../navigation/information-activity.ts';
import {RouteActivityProvider} from './route-activity.tsx';
import { afterPaint } from "@podjs/framework/render";
import { startupFirstScreen, startupMark } from "../core/startup-trace.ts";
import {readHomeChannelSnapshot,writeHomeChannelSnapshot} from "./home-snapshot.ts";
import {debugGate} from '../debug/host.ts';
import type {DebugBluetoothSession} from '../debug/bluetooth.ts';
import {usageTelemetry,createVideoBatteryTelemetry} from '../telemetry/host.ts';
import {TelemetryScreenSession} from '../telemetry/usage.ts';
import {telemetryScreen,telemetryScreenOwner} from '../telemetry/screens.ts';
import {createLogConsole} from '../logs/app-logger.ts';
const logConsole=createLogConsole('screen');
import { openBrowserUrl, type BrowserOrigin } from "../browser/open.ts";
import { supportsSystemShare, openSystemShare } from "../sharing/host.ts";
import { routeShare, type ShareHandler } from "../sharing/policy.ts";
import { managedCache } from "../cache/host.ts";
import { clearRemoteInput, takeRemoteInput } from "../remote-input/inbox.ts";
import {
  readerPreviewSession,
  onReaderPreviewOpen,
  readerPreviewOpenRevision,
  setReaderPreviewVisible,
} from "../reader/preview-host.ts";
import { enforcePlaybackStartVolume } from "../media/start-volume.ts";
import {
  SpeechPlayback,
  type SpeechPlaybackState,
} from "../reader/speech-playback.ts";
import { SpeechSpectrum } from "../reader/speech-spectrum.ts";
import { TtsConfigStore } from "../tts/config-store.ts";
import {
  ReaderPresetStore,
  onReaderPresetsChanged,
  activeReaderPreset,
  type ReaderPresetState,
} from "../reader/preset-store.ts";
import { defaultReaderPreset } from "../reader/preset.ts";
import { getOps } from "@pocketjs/framework/host";
import { shouldAutoRemoveWatchLater } from "../reader/watch-later-completion.ts";
import { loadFeedWindow } from "./feed-window.ts";
import type { BiliRoute } from "./bili/index.tsx";
import type { DouyinRoute } from "./douyin/index.tsx";
import { biliClient, douyinClient } from "../media-services.ts";
import type { PlaybackSource } from "./VideoPlayerScreen.tsx";
import {
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  untrack,
  type Setter,
} from "solid-js";
import { Text, View } from "@pocketjs/framework/components";
import {
  RelativeAxis,
  bindFrameCrownScroll,
  lifecycle,
  onLifecycleCheckpoint,
  hasCapability,
  onLifecycleChange,
  getDisplayMetrics,
  kv,
  onAxisDelta,
  onSystemBack,
  setNavigationState,
  __onHostEvent,
} from "@podjs/framework/watch";
import {
  ReaderExitGuard,
  type ReaderProgressFlushOutcome,
} from "../navigation/reader-exit.ts";
import {
  speech,
  video,
  mediaVolume,
  hostOperation,
  delay,
  textLayout,
} from "@podjs/framework/services";
import { layoutText } from "../reader/index.ts";
import type { AppServices, Article, Channel, ArticleQuery } from "./service.ts";
import { createGesture } from "@pocketjs/framework/gesture";
import { onFrame } from "@pocketjs/framework/lifecycle";
import { BackMotion } from "@podjs/framework/navigation";
import { HomeEntryPlacementStore } from "./home-placement.ts";
import type { SettingsRoute } from "./SettingsScreen.tsx";
import { SettingsStore, type SettingsState } from "../settings/index.ts";
import type { InformationPage } from "./InformationScreens.tsx";
import { checkpointInformationSnapshot } from "./information-route-state.ts";
import type { RecommendedChannel } from "../rss/recommendations.ts";
import { memoRepository } from "../services.ts";
import type { HomePlatformLoginState } from "./home-extras.ts";
import { HomeRoutes } from "./routes/home.tsx";
import { InfoRoutes } from "./routes/info.tsx";
import { screenViewports } from "./screen-viewports.ts";
import { MediaRoutes } from "./routes/media.tsx";
import { createMediaRouteController } from "./routes/media-controller.ts";
import { NotesRoutes } from "./routes/notes.tsx";
import { ReaderRoutes } from "./routes/reader.tsx";
import {TopNotice} from "@podjs/framework/watch-ui";
import {readerControlViewport} from "../reader/viewport.ts";
import { RssRoutes } from "./routes/rss.tsx";
import { SavedRoutes } from "./routes/saved.tsx";
import { createSavedRouteController } from "./routes/saved-controller.ts";
import { SettingsRoutes } from "./routes/settings.tsx";
import { PhoneRoutes } from "./routes/phone.tsx";
import { routeIsSelfTitled, routePanel, routeTitle } from "./routes/meta.ts";
import type { Page, RouteEntry } from "./routes/types.ts";
import type { ApplicationForegroundSync } from "../sync/application-foreground.ts";
import type { createAnnouncementServices } from "../announcement/host.ts";
import { loadHomeNotices } from "../announcement/home.ts";
import { entryDisclosure } from "./entry-disclosure.ts";
import { PendingDisclosure } from "./PlatformNotice.tsx";
import type { Announcement, PushMessage } from "../announcement/models.ts";
import { HomeNoticeDialog } from "./HomeNoticeDialog.tsx";
import { ReadAloudFloatingBubble } from "./ReadAloudFloatingBubble.tsx";
import { bindPairingRequestRoute } from "./routes/pairing.ts";
import { createErrorBannerController } from "./error-banner.ts";

type Entry = RouteEntry;
const bg = "#050507",
  panel = "#101014",
  ink = "#f4f4f6",
  muted = "#9a9aa5",
  accent = "#45d6a7",
  blue = "#3157a4";

export default function WatchRSS(props: {
  createDebugBluetooth?:()=>DebugBluetoothSession;
  services: AppServices;
  bluetoothSync?: Pick<ApplicationForegroundSync, "state" | "subscribe" | "refresh"> & Partial<Pick<ApplicationForegroundSync,"acquireConnectionPage">>;
  announcements?: ReturnType<typeof createAnnouncementServices>;
  onTeenModeChange?: (enabled: boolean) => void;
  onSyncMediaKeepAliveChange?: (enabled: boolean) => void;
}) {
  const metrics = getDisplayMetrics();
  const bluetoothSync = props.bluetoothSync ?? {
    state: "disposed" as const,
    subscribe: () => () => {},
    refresh: async () => {},
  };
  const viewports = screenViewports(metrics);
  const { width, height } = viewports.page;
  const viewportFor = (page: Page) => page === "video" ? viewports.video : viewports.page;
  // Only the host's task-scoped Bundle can resume navigation. Durable KV
  // checkpoints and legacy last-screen records are not launch instructions.
  const settingsStore = new SettingsStore();
  const [settings, setSettings] = createSignal<SettingsState>(settingsStore.load());
  const teenMode = () => settings().teenMode;
  const activityEntries=startupActivityNavigation(activityStateHub.read(),debugGate.allowed,teenMode());
  const startupNeedsChannels=(activityEntries?.length??0)<=1||!!activityEntries?.some(entry=>entry.channelId);
  const [resumeReady, setResumeReady] = createSignal(false);
  let startupDisposed=false;
  onCleanup(()=>{startupDisposed=true;});
  const { effectiveStack, warningShown, showWarning, hideWarning, commitStack } =
    createEffectiveRouteStack<Entry>([{ page: "home" }]);
  const warningNavigation = createBluetoothWarningNavigation({
    width, height, active: () => foreground(), shown: warningShown, hide: hideWarning,
  });
  const setStack = (next: Parameters<typeof commitStack>[0]) =>
    commitStack(next, warningNavigation.dismiss);
  let finishPreparedRoute:(()=>void)|undefined;
  const preparedOpacity=new WeakMap<Entry,(visible:boolean)=>void>();
  const readerActivation=new WeakMap<Entry,(active:boolean|undefined)=>void>();
  const checkpoints=new Map<Entry,Set<()=>void>>();
  const saveActivity=()=>traceServiceWork("navigation.saveActivity",()=>untrack(()=>{
    if(!resumeReady())return;
    traceServiceWork("navigation.checkpoints",()=>{for(const handlers of checkpoints.values())for(const checkpoint of handlers)checkpoint();});
    const next=captureActivityNavigation(activityStateHub.read(),effectiveStack());
    void activityStateHub.write(next,[CONTENT_ACTIVITY_KEY]).catch(error=>logConsole.warn('Activity state save failed',String(error)));
  }));
  onCleanup(onLifecycleCheckpoint(()=>{
    finishPreparedRoute?.();
    if(!resumeReady())return;
    saveActivity();
  }));
  const informationActivity=new InformationActivity(saveActivity,error=>logConsole.warn('Information restore',String(error)));
  onCleanup(()=>informationActivity.close());
  const [playingSource, setPlayingSource] = createSignal<PlaybackSource>();
  const effectiveCurrent = createMemo(() => effectiveStack()[effectiveStack().length - 1]);
  const networkScopes=new WeakMap<Entry,ReturnType<typeof createHostNetworkRecovery>>();
  const networkFor=(entry:Entry)=>{let scope=networkScopes.get(entry);if(!scope){scope=createHostNetworkRecovery();networkScopes.set(entry,scope);}return scope;};
  const effectivePage = createMemo(() => effectiveCurrent().page);
  const [ownerChoiceRequired,setCloudOwnerChoice]=createSignal(!!readCloudAccountStatus()?.ownerChoiceRequired);
  onCleanup(subscribeCloudAccountStatus(()=>setCloudOwnerChoice(!!readCloudAccountStatus()?.ownerChoiceRequired)));
  const cloudOwnerChoice = () => !teenMode() && ownerChoiceRequired();
  const recoveryEnabled = (entry:Entry) => entry.page !== 'sync-v2' && !cloudOwnerChoice();
  const ownerChoiceNetwork=createHostNetworkRecovery();
  onCleanup(()=>ownerChoiceNetwork.dispose());
  const warningNetwork = useBluetoothWarningConnection();
  const visibleNetwork = observeNetworkRecovery(() => cloudOwnerChoice() ? ownerChoiceNetwork : networkFor(effectiveCurrent()));
  const networkPageBlocking = () =>
    (cloudOwnerChoice() || recoveryEnabled(effectiveCurrent())) && visibleNetwork().blocking;
  const [nativeInputCount, setNativeInputCount] = createSignal(0);
  const [systemShareCount, setSystemShareCount] = createSignal(0);
  const routeServices: AppServices = Object.assign(Object.create(props.services), {
    prepareArticleContents: props.services.prepareArticleContents
      ? (channel:Channel,visible:readonly Article[])=>{
        const bodyWidth=width-28,scale=metrics.physicalWidth/metrics.logicalWidth,preset=readerPreset();
        const shape=!teenMode()&&!settings().readerPageMode&&hasCapability('text.layout');
        const raster=shape&&hasCapability('text.raster');
        return props.services.prepareArticleContents!(channel,visible,shape?blocks=>
          prepareReaderFirstBatch(blocks,bodyWidth,scale,preset,args=>textLayout.layoutBatch(args),
            raster?layouts=>prepareFirstText(blocks,layouts,bodyWidth,scale,preset,{
              create:createSystemTextCache,prefetch:prefetchSystemTextLines,timeout:delay,
            }):undefined):undefined,untrack(article));
      }
      : undefined,
    input: async (...args: Parameters<AppServices["input"]>) => {
      setNativeInputCount(count => count + 1);
      try { return await props.services.input(...args); }
      finally { setNativeInputCount(count => count - 1); }
    },
  });
  const readerFlushTimer = (milliseconds: number) => delay(milliseconds);
  const readerExit = new ReaderExitGuard<Entry>(readerFlushTimer);
  const backgroundReaderFlush = new ReaderExitGuard<Entry>(readerFlushTimer);
  const logReaderProgressFlush = (
    context: "exit" | "background",
    outcome: ReaderProgressFlushOutcome,
  ) => {
    if (outcome.status === "failed")
      logConsole.warn(
        `Reader progress ${context} flush failed; continuing`,
        outcome.error,
      );
    else if (outcome.status === "timed-out")
      logConsole.warn(
        `Reader progress ${context} flush timed out after ${outcome.timeoutMs}ms; continuing`,
      );
  };
  let motion = new BackMotion(width);
  let editorBack: (() => void) | undefined;
  const [backOffset, setBackOffset] = createSignal(0);
  // Keep the previous route mounted for restoration. Paint it when a back swipe reveals it.
  const backUnderlay = createMemo(() =>
    backOffset() > 0 && effectivePage() !== "video" ? effectiveStack().at(-2) : undefined
  );
  const [backRotation, setBackRotation] = createSignal(0);
  const backTranslation = createMemo(() => backOffset() === 0 ? { x: 0, y: 0 } : rotateVector(backOffset(), 0, backRotation()));
  function setPage(next: Page,data: Partial<Entry> = {},replace?:Entry,prepared?:Entry) { finishPreparedRoute?.();return traceServiceWork("navigation.setPage",()=>kv.batch(()=>setPageImpl(next,data,replace,prepared))); }
  function setPageImpl(next: Page, data: Partial<Entry> = {},replace?:Entry,prepared?:Entry) {
    if(teenMode()&&teenModeBlocksRoute({page:next,...data})){goHome();return;}
    if((next==="debug-tools"||next==="debug-summary")&&!debugGate.allowed)return;
    if (
      (!prepared && next === effectivePage() && Object.keys(data).length === 0) ||
      motion.phase !== "idle"
    )
      return;
    traceServiceWork("navigation.informationCheckpoint",()=>checkpointInformationSnapshot(effectiveCurrent()));
    traceServiceWork("navigation.stopList",()=>effectiveCurrent().list?.scroller.stop());
    traceServiceWork("navigation.setStack",()=>setStack((entries) => [...(replace&&entries.at(-1)===replace?entries.slice(0,-1):entries), prepared??{ page: next, ...data }]));
  }
  function finishPopPage(leaving: Entry) {
    if (effectiveCurrent() !== leaving || effectiveStack().length <= 1) return false;
    const latestArticle =
      article()?.id === leaving.readerArticle?.id
        ? article()
        : leaving.readerArticle;
    const autoRemoveItem =
      leaving.page === "reader" &&
      effectiveStack().at(-2)?.page === "watch-later" &&
      shouldAutoRemoveWatchLater(
        !!leaving.readerFromWatchLater,
        leaving.reader?.reachedBottom() ?? false,
        !!latestArticle?.watchLater,
      )
        ? savedEntries().find(
            (item) =>
              item.kind === "rss" &&
              item.articleId === leaving.readerArticle?.id,
          )
        : undefined;
    if (leaving.page === "reader" && telemetryReaders.has(leaving)) {
      telemetryReaders.delete(leaving); usageTelemetry.recordArticleReadFinished();
    }
    for(const entry of effectiveStack().slice(backStackSize(effectiveStack()))) entry.queue?.cancel();
    if (leaving.page === "saved" || leaving.page === "watch-later")
      clearSavedUndo();
    if (effectiveCurrent().page === "note-detail" || effectiveCurrent().page === "note-actions")
      setNotesRefreshKey((value) => value + 1);
    batch(() => {
      setStack((entries) => entries.slice(0, backStackSize(entries)));
      setPlayingSource(effectiveCurrent().playback);
      setError("");
      setBackOffset(0);
    });
    motion.reset();
    const destination=effectiveCurrent();
    if (destination.page==="articles"&&destination.channelId&&
        (leaving.page==="search"||currentQuery.channelId!==destination.channelId)) {
      const limit=Number(routeMemory(destination).retained.feedCount)||12;
      void loadFeedArticles(destination.channelId,limit,true);
    }
    if (autoRemoveItem) void removeSaved(autoRemoveItem);
    else if (effectivePage() === "saved" || effectivePage() === "watch-later")
      void loadSaved(effectivePage() === "saved" ? "favorite" : "watchLater");
    return true;
  }
  function popPage(skipInternal = false) {
    finishPreparedRoute?.();
    if (effectiveStack().length <= 1) return false;
    if (!skipInternal && effectiveCurrent().internalBack?.()) {
      setBackOffset(0);
      motion.reset();
      return true;
    }
    const leaving = effectiveCurrent();
    if (leaving.page !== "reader" || !leaving.reader)
      return finishPopPage(leaving);
    leaving.list?.scroller.stop();
    readerExit.begin(
      leaving,
      () => leaving.reader!.flushProgress(),
      (outcome) => {
        logReaderProgressFlush("exit", outcome);
        if (effectiveCurrent() === leaving) finishPopPage(leaving);
      },
    );
    return true;
  }
  let sideSwipe: NonNullable<NonNullable<Entry["player"]>["sideSwipe"]> | undefined;
  const playerRotation=()=>effectiveCurrent().player?.gestureRotation?.()??0;
  const activeViewport = () => viewportFor(effectivePage());
  const playerViewport = () => ({ x: 0, y: 0, w: activeViewport().width, h: activeViewport().height });
  let backPointerRotation = 0;
  const rememberBackRotation = () => { if (motion.phase === "idle") backPointerRotation = playerRotation(); };
  const beginBack = (dx: number) => {
    editorBack = effectiveCurrent().noteEditorBack;
    const axis = rotateVector(1, 0, backPointerRotation);
    const extent = Math.min(activeViewport().width / Math.abs(axis.x), activeViewport().height / Math.abs(axis.y));
    motion = new BackMotion(extent);
    motion.begin(dx);
    batch(() => { setBackRotation(backPointerRotation); setBackOffset(motion.offset); });
  };
  createGesture(playerGesture({
    onDown: rememberBackRotation,
    region: {
      rect: () =>
        effectiveStack().length > 1 &&
        !disclosurePending() &&
        !networkFor(effectiveCurrent()).blocking &&
        motion.phase !== "settling" &&
        (effectiveCurrent().player?.canSwipeBack?.() ?? true) &&
        effectiveCurrent().page !== "reader-image" &&
        !usesImmersiveBackObserver(effectiveCurrent())
          ? playerViewport()
          : null,
    },
    axis: "x",
    panSlop: 8,
    onPanStart: (c) => {
      // A right-to-left drag can belong to the page (the player's detail panel);
      // left-to-right is always Back and never reaches sideSwipe.
      const side = c.dx < 0 ? effectiveCurrent().player?.sideSwipe : undefined;
      if (side?.begin()) { sideSwipe = side; side.move(c.dx); return; }
      effectiveCurrent().list?.scroller.stop();
      beginBack(c.dx);
    },
    onPanMove: (c) => {
      if (sideSwipe) { sideSwipe.move(c.dx); return; }
      motion.move(c.dx);
      setBackOffset(motion.offset);
    },
    onPanEnd: (c) => {
      if (sideSwipe) { const side = sideSwipe; sideSwipe = undefined; side.end(c.vx); return; }
      if (motion.phase === "dragging") motion.release(c.vx, Date.now());
    },
    onCancel: () => {
      if (sideSwipe) { const side = sideSwipe; sideSwipe = undefined; if (side.cancel) side.cancel(); else side.end(0); return; }
      if (motion.phase === "dragging") motion.release(0, Date.now(), true);
    },
  },playerRotation,playerViewport));
  const backObserver = rightSwipeBack({rect:()=>
    effectiveStack().length>1 && usesImmersiveBackObserver(effectiveCurrent()) && !disclosurePending() && motion.phase!=="settling"
      ? playerViewport() : null,
  },{
    start:beginBack,
    move(dx){motion.move(dx);setBackOffset(motion.offset);},
    end(velocity){if(motion.phase==="dragging")motion.release(velocity,Date.now());},
    cancel(){if(motion.phase==="dragging")motion.release(0,Date.now(),true);},
  });
  createGesture(playerGesture({
    ...backObserver,
    onDown(c) { rememberBackRotation(); backObserver.onDown?.(c); },
  },playerRotation,playerViewport));
  onFrame(() => {
    if (motion.phase !== "settling") return;
    const result = motion.tick(Date.now());
    if (result === "commit" && editorBack) {
      // A swipe that began in the editor owns that editor's close. It cannot
      // pop the reader if the close button or a system Back already won.
      const close = editorBack;
      editorBack = undefined;
      motion.reset();
      setBackOffset(0);
      close();
    } else if (result === "commit") popPage();
    else setBackOffset(motion.offset);
  },()=>motion.phase==="settling");
  const contentHeight = height - 36;
  let currentQuery: ArticleQuery = {};
  const [channelPlayback, setChannelPlayback] = createSignal<
    Record<
      string,
      { hasPlayableMedia: boolean; continuePlaybackInBackground: boolean }
    >
  >({});
  const [originalModes, setOriginalModes] = createSignal<
    Record<string, boolean>
  >({});
  // Cold start renders the home list from the last snapshot (synchronous KV) so the first screen
  // does not wait for database setup; the live list replaces it a moment later. Only used when
  // the app resumes to home, otherwise the snapshot would flash before the restored page.
  const homeSnapshot = (activityEntries?.length??0)>1 ? undefined : readHomeChannelSnapshot(kv, null);
  const [channels, setChannels] = createSignal<Channel[]>(homeSnapshot ?? []);
  const visibleChannels = createMemo(() => teenMode() ? channels().filter(channel=>allowsRssSource(true,channel.url)) : channels());
  const notesPlacementStore = new HomeEntryPlacementStore();
  const [notesHomePlacement, setNotesHomePlacement] = createSignal(notesPlacementStore.read());
  const [articles, setArticles] = createSignal<Article[]>([]);
  const hasLocalPageContent = (entry: Entry) => {
    if (entry.page === "home") return channels().length > 0;
    if (entry.page === "reader") {
      const body = entry.readerArticle;
      return !!(body?.content.trim() || body?.importedText || body?.contentBlocks?.length);
    }
    if (entry.page === "saved" || entry.page === "watch-later") return savedEntries().length > 0;
    if (entry.page === "search") return searchResults().some(item => item.channelId === entry.channelId);
    return entry.page === "articles" && !!entry.channelId &&
      articles().some(item => item.channelId === entry.channelId);
  };
  const [article, setArticle] = createSignal<Article | null>(null);
  const [loading, setLoading] = createSignal(startupNeedsChannels&&!homeSnapshot),
    [busy, setBusy] = createSignal(false),
    [homeRefreshing, setHomeRefreshing] = createSignal(false),
    [errorMessage, setErrorMessage] = createSignal("");
  const errorBanner = createErrorBannerController(setErrorMessage);
  const setError: Setter<string> = ((value: string | ((prev: string) => string)) => {
    const next = typeof value === "function" ? value(errorMessage()) : value;
    errorBanner.set(next);
    return next;
  }) as Setter<string>;
  onCleanup(() => {
    errorBanner.dispose();
  });
  const error = createMemo(() => {
    const message = errorMessage();
    // A rejected async handler can report a QuickJS allocation failure after
    // the host turn has already requested reclamation. Keep the player usable.
    return message === "InternalError: out of memory" || message === "out of memory" ? "" : message;
  });
  const {
    savedEntries,
    savedUndo,
    clearSavedUndo,
    loadSaved,
    removeSaved,
    undoSaved,
    reorderSaved,
  } = createSavedRouteController({
    services: props.services,
    current: effectiveCurrent,
    setArticles,
    setLoading,
    setError,
    setCurrentQuery: (value) => {
      currentQuery = value;
    },
  });
  const [query, setQuery] = createSignal("");
  const [searchResults, setSearchResults] = createSignal<Article[]>([]);
  const [searchLoading, setSearchLoading] = createSignal(false);
  let searchRequestVersion = 0;
  let searchDebounce: ReturnType<typeof delay> | undefined;
  createEffect(() => {
    if (effectivePage() !== "search" && searchDebounce) {
      searchDebounce.cancel();
      searchDebounce = undefined;
      searchRequestVersion++;
    }
  });
  onCleanup(() => {
    searchDebounce?.cancel();
  });
  const [feedVisibleCount, setFeedVisibleCount] = createSignal(12);
  const [feedHasMore, setFeedHasMore] = createSignal(false);
  const [feedLoadingMore, setFeedLoadingMore] = createSignal(false);
  let feedRequestVersion = 0;
  const [speechState, setSpeechState] = createSignal<SpeechPlaybackState>();
  const [speechSpectrum, setSpeechSpectrum] = createSignal<readonly number[]>([]);
  const spectrum = new SpeechSpectrum({
    supported: () => hasCapability("media.tts.spectrum"),
    onSpectrum: listener => speech.onSpectrum(listener),
    setSpectrumEnabled: enabled => speech.setSpectrumEnabled(enabled),
  }, setSpeechSpectrum);
  const [platformLoginState, setPlatformLoginState] =
    createSignal<HomePlatformLoginState>({ bili: false, douyin: false });
  const speechPlayback = new SpeechPlayback(
    {
      listArticles:query=>props.services.listArticles(query),
      getArticle:id=>props.services.getArticle(id),
      getOriginalArticle:id=>props.services.getOriginalArticle(id),
      getSpeechSource:props.services.getSpeechSource?(article,anchor)=>props.services.getSpeechSource!(article,anchor):undefined,
      speak:(...args)=>networkFor(effectiveCurrent()).run(()=>props.services.speak(...args)),
      stopSpeech:()=>props.services.stopSpeech(),
    },
    (state) => {
      const previous = speechState();
      setSpeechState(state);
      spectrum.update(foreground() && effectivePage() === "home", state);
      if (
        state.phase === "error" &&
        state.error !== previous?.error &&
        effectivePage() !== "speech-playback"
      )
        void hostOperation("ui.toast", {
          message: state.error ?? "朗读失败",
        }).result.catch(() => {});
    },
    {
      now: () => globalThis.performance?.now?.() ?? Date.now(),
      after: (ms, callback) => {
        const timer = delay(ms);
        void timer.result.then(callback, () => {});
        return () => timer.cancel();
      },
    },
    (isCurrent) =>
      enforcePlaybackStartVolume(
        mediaVolume,
        settings().playbackStartVolumeLimit,
        isCurrent,
      ),
  );
  const ttsConfigStore = new TtsConfigStore();
  const [systemShareAvailable, setSystemShareAvailable] = createSignal(false);
  const shareEnvironment = supportsSystemShare().catch((e) => {
    setError(String(e));
    return false;
  });
  let shareAlive = true;
  onCleanup(() => {
    shareAlive = false;
  });
  void shareEnvironment.then((value) => {
    if (shareAlive) setSystemShareAvailable(value);
  });
  const share: ShareHandler = (input, qr, onDone) => {
    const source = effectiveCurrent();
    const finishSource =
      source.page === "rss-actions" ||
      (source.page === "bili" && source.biliRoute?.name === "actions") ||
      (source.page === "douyin" && source.douyinRoute?.name === "actions");
    void shareEnvironment
      .then(async (supported) => {
        if (!shareAlive || effectiveCurrent() !== source || motion.phase !== "idle")
          return;
        const outcome = await routeShare(input, settings().shareUseSystem && supported, {
          text: async text => {
            setSystemShareCount(count => count + 1);
            try { await openSystemShare(text); }
            finally { setSystemShareCount(count => count - 1); }
          },
          qr,
          unavailable: () => {
            void hostToast("暂无可分享链接");
          },
        });
        if (shareAlive && onDone && outcome !== "none") onDone();
        else if (shareAlive && finishSource) {
          source.list?.scroller.stop();
          setStack((entries) =>
            entries.length > 1
              ? entries.filter((entry) => entry !== source)
              : entries,
          );
        }
      })
      .catch((e) => {
        if (shareAlive) setError(String(e));
      });
  };
  createEffect(() =>
    props.onSyncMediaKeepAliveChange?.(settings().syncMediaKeepAlive),
  );
  createEffect(() => {
    idleHit(8);void managedCache
      .configure(settings().cacheLimitMb * 1024 * 1024)
      .catch((error) => logConsole.warn("Cache maintenance failed"));
  });
  const presetStore = new ReaderPresetStore();
  const [presetState, setPresetState] = createSignal<ReaderPresetState>();
  const [presetRevision, setPresetRevision] = createSignal(0);
  const [foreground, setForeground] = createSignal(lifecycle() === "active");
  createEffect(()=>ownerChoiceNetwork.setActive(cloudOwnerChoice()&&foreground()));
  const activityLog = new ActivityLog();
  const telemetrySession = new TelemetryScreenSession(usageTelemetry, () => globalThis.performance?.now?.() ?? Date.now());
  const telemetryReaders = new WeakSet<Entry>();
  const telemetryPlayers = new WeakSet<Entry>();
  createEffect(() => {
    idleHit(9);const entries = effectiveStack();
    const owner = telemetryScreenOwner(entries);
    activityLog.update(entries,foreground());
    telemetrySession.update(owner, owner && telemetryScreen(owner), foreground());
    for (const value of entries) {
      if (value.page === "reader" && value.readerArticle && !telemetryReaders.has(value)) {
        telemetryReaders.add(value); usageTelemetry.recordArticleReadStarted();
      }
      if (value.page === "video" && value.playback && !value.playback.immersive && !telemetryPlayers.has(value)) {
        telemetryPlayers.add(value); usageTelemetry.recordVideoPlayed();
      }
    }
  });
  onCleanup(() => telemetrySession.pause());
  createEffect(() => {idleHit(12);spectrum.update(foreground() && effectivePage() === "home", speechState());});
  onFrame(() => spectrum.frame(globalThis.performance?.now?.() ?? Date.now()),()=>foreground()&&effectivePage()==="home"&&!!speechState()?.playing);
  onCleanup(() => spectrum.dispose());
  const [pendingAnnouncement, setPendingAnnouncement] = createSignal<Announcement | null>(null);
  const [pendingPushMessages, setPendingPushMessages] = createSignal<PushMessage[]>([]);
  const homeNoticeVisible = () => !!pendingAnnouncement() || pendingPushMessages().length > 0;
  // Native shows the first-use disclosure only once announcements and push messages are gone.
  const homeDisclosure = entryDisclosure({}, { page: "home" });
  const homeDisclosurePending = () => homeDisclosure.pending(homeNoticeVisible());
  let homeDisclosureList: Entry["disclosureList"];
  const disclosurePending = () => {
    const entry = effectiveCurrent();
    if (entry.page === "home") return !!homeDisclosurePending();
    if (entry.page !== "bili" && entry.page !== "douyin") return false;
    const route = entry.page === "bili" ? entry.biliRoute : entry.douyinRoute;
    return (route?.name ?? "entry") === "entry" && !!entryDisclosure(entry, {page:entry.page,name:"entry"}).pending();
  };
  const dismissHomeNotice = () => {
    if (pendingPushMessages().length) {
      setPendingPushMessages([]);
      return true;
    }
    const announcement = pendingAnnouncement();
    if (!announcement || announcement.forceUpdate || !props.announcements) return false;
    props.announcements.repository.markDismissed(announcement);
    setPendingAnnouncement(null);
    return true;
  };
  let homeNoticesChecked = false;
  let homeNoticesAlive = true;
  createEffect(() => {
    idleHit(10);const services = props.announcements;
    if (!services || homeNoticesChecked || !foreground()) return;
    homeNoticesChecked = true;
    void loadHomeNotices(services.repository).then(result => {
      if (!homeNoticesAlive) return;
      batch(() => {
        setPendingAnnouncement(result.announcement);
        setPendingPushMessages(result.messages);
      });
    });
  });
  onCleanup(() => { homeNoticesAlive = false; });
  onCleanup(
    onLifecycleChange((value) => {
      setForeground(value === "active");
      const entry = effectiveCurrent();
      if (value !== "active") {
        for(const item of effectiveStack()){
          const snapshot=checkpointInformationSnapshot(item);if(snapshot)informationActivity.save(item,snapshot);
        }
        saveActivity();
      }
      if (value !== "active" && entry.page === "reader" && entry.reader)
        backgroundReaderFlush.begin(
          entry,
          () => entry.reader!.flushProgress(),
          (outcome) => logReaderProgressFlush("background", outcome),
        );
    }),
  );
  let platformLoginRefresh = 0;
  const refreshPlatformLoginState = async () => {idleHit(6);
    const revision = ++platformLoginRefresh;
    if(teenMode()){setPlatformLoginState({bili:false,douyin:false});return;}
    const [bili, douyin] = await Promise.all([
      biliClient
        .getLoginState()
        .then((state) => state.status === "authenticated")
        .catch(() => false),
      douyinClient.isLoggedIn().catch(() => false),
    ]);
    if (revision === platformLoginRefresh)
      setPlatformLoginState({ bili, douyin });
  };
  createEffect(() => {
    idleHit(7);if (effectivePage() === "home" && foreground()) void refreshPlatformLoginState();
  });
  onCleanup(() => {
    platformLoginRefresh++;
  });
  let deferChapterCheckpoint=false;
  const checkpointPreparedNavigation=()=>{if(resumeReady())saveActivity();};
  onCleanup(()=>cancelFramePreparation(checkpointPreparedNavigation));
  createEffect(() => {
    idleHit(11);const entries = effectiveStack();
    if (resumeReady()) {
      informationActivity.prune(entries);
      if(deferChapterCheckpoint)requestFramePreparation(checkpointPreparedNavigation);else saveActivity();
    }
  });
  try {
    setPresetState(presetStore.ensureSeeded(true, settings().fontSizeSp));
  } catch (error) {
    setError(String(error));
  }
  onCleanup(
    onReaderPresetsChanged(() => {
      try {
        batch(() => {
          setPresetState(presetStore.load());
          setPresetRevision((value) => value + 1);
        });
      } catch (error) {
        setError(String(error));
      }
    }),
  );
  const [previewState, setPreviewState] = createSignal(
    readerPreviewSession.state(),
  );
  let previewOpenPending =
    !!readerPreviewSession.state() && readerPreviewOpenRevision() > 0;
  onCleanup(
    onReaderPreviewOpen(() => {
      previewOpenPending = true;
    }),
  );
  onCleanup(
    readerPreviewSession.subscribe((state) => {
      setPreviewState(state);
      if (!state) {
        previewOpenPending = false;
        const wasCurrent = effectiveCurrent().page === "reader-preview";
        for (const entry of effectiveStack())
          if (entry.page === "reader-preview") entry.list?.scroller.stop();
        setStack((entries) =>
          entries.filter((entry) => entry.page !== "reader-preview"),
        );
        if (wasCurrent) {
          motion.reset();
          setBackOffset(0);
        }
      }
    }),
  );
  onFrame(() => {
    if (!previewOpenPending || motion.phase !== "idle" || !previewState())
      return;
    previewOpenPending = false;
    if (effectivePage() === "reader-preview") return;
    const existing = effectiveStack().findIndex(
      (entry) => entry.page === "reader-preview",
    );
    if (existing >= 0) setStack((entries) => entries.slice(0, existing + 1));
    else setPage("reader-preview");
  },()=>previewOpenPending&&motion.phase==="idle"&&!!previewState());
  createEffect(() => setReaderPreviewVisible(effectivePage() === "reader-preview"));
  onCleanup(() => setReaderPreviewVisible(false));
  const presetClock = useMinuteClock(() => foreground() && presetState()?.selection.mode === "SYSTEM");
  const readerPreset = createMemo(() =>
    presetState()
      ? activeReaderPreset(presetState()!, presetClock())
      : defaultReaderPreset(undefined, undefined, true, settings().fontSizeSp),
  );
  const informationBackground = createMemo(() => ({
    state: presetState() ?? {},
    revision: presetRevision(),
  }));
  const updatePreset = (change: () => ReaderPresetState) => {
    try {
      batch(() => {
        setPresetState(change());
        setPresetRevision((value) => value + 1);
      });
    } catch (error) {
      setError(String(error));
    }
  };
  const [notesRefreshKey, setNotesRefreshKey] = createSignal(0);

  const readChannels = coalescedRead(() => props.services.listChannels());
  let channelRefresh: ReturnType<typeof readChannels> | undefined;
  const refreshChannels = () => {
    const task = readChannels(true);
    if (task === channelRefresh) return;
    channelRefresh = task;
    void task.then(list => traceServiceWork("home.setChannels", () => setChannels(list)))
      .catch(error => setError(String(error)))
      .finally(() => { if (channelRefresh === task) channelRefresh = undefined; });
  };

  async function loadChannels(foregroundLoad=true) {idleHit(5);
    // Keep the startup snapshot visible and leave a restored page's state alone.
    if(foregroundLoad){
      if(!channels().length)setLoading(true);
      setError("");
    }
    try {
      const list = await readChannels();
      traceServiceWork("home.setChannels",()=>setChannels(list));
      writeHomeChannelSnapshot(kv, list);
      startupMark("channels.loaded");
    } catch (e) {
      if(foregroundLoad||effectivePage()==="home")setError(String(e));
    } finally {
      if(foregroundLoad)setLoading(false);
    }
  }
  async function loadArticles(opts?: ArticleQuery) {
    setLoading(true);
    setError("");
    try {
      const next = opts?.page ?? 0;
      currentQuery = { ...opts, page: next };
      setArticles(
        await props.services.listArticles({
          ...opts,
          page: next,
          pageSize: 30,
        }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }
  // Publish the route and its loading state together. Mounting with the
  // previous feed first would build and immediately dispose a whole list.
  function openChannelFeed(channelId: string) {
    return batch(() => {
      setFeedVisibleCount(12);
      setFeedHasMore(false);
      setPage("articles", { channelId });
      return loadFeedArticles(channelId, 12, true);
    });
  }
  async function loadFeedArticles(
    channelId: string,
    limit = feedVisibleCount(),
    initial = false,
  ) {
    const version = ++feedRequestVersion;
    if (initial) setLoading(true);
    try {
      const window = await loadFeedWindow(
        props.services.listArticles,
        channelId,
        limit,
      );
      if (
        version !== feedRequestVersion ||
        effectivePage() !== "articles" ||
        effectiveCurrent().channelId !== channelId
      )
        return;
      batch(() => {
        setArticles(window.items);
        setFeedVisibleCount(limit);
        setFeedHasMore(window.hasMore);
        currentQuery = { channelId, page: 0 };
      });
    } catch (e) {
      if (version === feedRequestVersion) setError(String(e));
    } finally {
      if (version === feedRequestVersion) {
        if (initial) setLoading(false);
        setFeedLoadingMore(false);
      }
    }
  }
  async function restoreStartupNavigation() {
    const baseline=effectiveStack();let owned=baseline;
    try {
      if(startupNeedsChannels)await loadChannels();
      if(startupDisposed||effectiveStack()!==baseline)return;
      if(activityEntries){
        const entries=await resolveActivityNavigation(activityEntries,{
          hasChannel:id=>visibleChannels().some(channel=>channel.id===id),article:id=>props.services.getArticle(id),
          canRestore:entry=>entry.page!=='reader-preview'||!!readerPreviewSession.state(),
        });
        for(const entry of entries)await informationActivity.restore(entry);
        if(entries.some(entry=>entry.page==='notes'||entry.page==='note-detail'||entry.page==='note-actions'))await memoRepository.initialize();
        if(startupDisposed||effectiveStack()!==baseline)return;
        owned=entries;
        batch(()=>{setStack(entries);const lastReader=[...entries].reverse().find(entry=>entry.readerArticle);if(lastReader)setArticle(lastReader.readerArticle!);});
        const destination=entries.at(-1);
        if(destination?.page==='articles'&&destination.channelId)
          await loadFeedArticles(destination.channelId,Number(routeMemory(destination).retained.feedCount)||12,true);
        if(destination?.page==='saved'||destination?.page==='watch-later')
          await loadSaved(destination.page==='saved'?'favorite':'watchLater');
        if(destination?.page==='search'&&destination.channelId){
          const draft=routeMemory(destination).retained.query;
          if(typeof draft==='string')await searchChannelArticles(destination.channelId,draft);
        }
      }
    } catch (error) {
      if(!startupDisposed&&effectiveStack()===owned)setError(`无法恢复上次内容：${String(error)}`);
    } finally {
      if(!startupDisposed){
        setResumeReady(true);
        if(!startupNeedsChannels)void loadChannels(false);
      }
    }
  }
  let firstScreenSignaled=false;
  createEffect(()=>{
    const route=effectiveCurrent();
    if(firstScreenSignaled||(!resumeReady()&&!(homeSnapshot&&route.page==="home")))return;
    const ready=()=>{
      firstScreenSignaled=true;
      startupMark(`firstScreen.route.${route.page}`);
      startupFirstScreen();
    };
    if(route.page==="home"){ready();return;}
    const paint=afterPaint();
    let active=true;
    onCleanup(()=>{active=false;paint.cancel();});
    void paint.result.catch(()=>{}).then(()=>{if(active)ready();});
  });
  function loadMoreFeedArticles() {
    const channelId = effectiveCurrent().channelId;
    if (
      effectivePage() !== "articles" ||
      !channelId ||
      feedLoadingMore() ||
      loading() ||
      busy() ||
      !feedHasMore()
    )
      return;
    const limit = Math.min(200, feedVisibleCount() + 8);
    routeMemory(effectiveCurrent()).retained.feedCount=limit;
    if (limit === feedVisibleCount()) return;
    setFeedLoadingMore(true);
    void loadFeedArticles(channelId, limit);
  }
  // A phone starting scan binding asks the watch to open its pairing code; only when idle and in front.
  onCleanup(bindPairingRequestRoute({
    active: () => foreground() && motion.phase === "idle" && !busy(),
    page: effectivePage,
    go: () => go("phone-connection"),
  }));
  // Finishing a flow (for example watch pairing) returns to the home page instead of the page it started from.
  function goHome() {
    if (motion.phase !== "idle") return;
    if (effectiveStack()[0]?.page === "home") setStack((entries) => entries.slice(0, 1));
    else setStack([{ page: "home" }]);
    kv.set("page", "home");
    void loadChannels();
  }
  async function go(next: Page) {
    if (motion.phase !== "idle") return;
    if (next === "notes") {
      setBusy(true);
      try {
        await memoRepository.initialize();
      } catch (e) {
        setError(String(e));
        return;
      } finally {
        setBusy(false);
      }
    }
    setPage(next);
    kv.set("page", next);
    if (next === "home") await loadChannels();
    if (next === "articles") {
      if (effectiveCurrent().channelId)
        await loadFeedArticles(effectiveCurrent().channelId!, 12, true);
      else await loadArticles();
    }
    if (next === "saved" || next === "watch-later")
      await loadSaved(next === "saved" ? "favorite" : "watchLater");
    if (next === "notes") setLoading(false);
    if (
      [
        "phone-connection",
        "settings",
        "settings-advanced",
        "search",
        "profile",
        "recommendations",
        "information",
        "note-detail",
        "note-actions",
      ].includes(next)
    )
      setLoading(false);
  }
  // A speculative chapter has no navigation or persistence ownership. The
  // keyed owner survives promotion, including its page geometry and textures.
  interface PreparedChapter {origin:Entry;entry:Entry}
  const [preparedChapter,setPreparedChapter]=createSignal<PreparedChapter>();
  const [retiringChapter,setRetiringChapter]=createSignal<Entry>();
  const releaseRetiringChapter=()=>setRetiringChapter(undefined);
  onCleanup(()=>cancelFramePreparation(releaseRetiringChapter));
  let requestedChapter:string|undefined;
  let preparationRevision=0;
  let idlePreparation:ReturnType<typeof yieldIdleFrame>|undefined;
  function discardPreparedChapter(){
    preparationRevision++;requestedChapter=undefined;
    idlePreparation?.cancel();idlePreparation=undefined;setPreparedChapter(undefined);
  }
  onCleanup(discardPreparedChapter);
  onCleanup(onMemoryTrim(5,level=>{if(level>0){discardPreparedChapter();releaseRetiringChapter();}}));
  createEffect(()=>{
    const prepared=preparedChapter(),current=effectiveCurrent();
    if(!foreground()||prepared&&current!==prepared.origin)discardPreparedChapter();
  });
  const mountedEntries=createMemo(()=>{
    const stack=effectiveStack(),prepared=preparedChapter();
    const retired=retiringChapter();
    if(prepared&&prepared.origin===stack.at(-1)&&!stack.includes(prepared.entry))return [...stack,prepared.entry];
    return retired&&!stack.includes(retired)?[...stack.slice(0,-1),retired,stack[stack.length-1]!]:stack;
  },undefined,{equals:(a,b)=>!!a&&a.length===b.length&&a.every((entry,i)=>entry===b[i])});
  async function prepareChapter(origin:Entry,chapter:Article,step:1|-1){
    if(!foreground()||effectiveCurrent()!==origin||!settings().readerPageMode||memoryPressureLevel()>0)return;
    const key=origin.readerArticle?.id+'|'+chapter.id+'|'+step;
    if(requestedChapter===key)return;
    discardPreparedChapter();requestedChapter=key;
    const revision=preparationRevision;
    const valid=()=>revision===preparationRevision&&effectiveCurrent()===origin&&foreground()&&memoryPressureLevel()===0;
    try{
      idlePreparation=yieldIdleFrame();await idlePreparation.result;
      if(!valid())return;
      const full=await props.services.getArticle(chapter.id);
      if(!full||readerBodyState(full)||!valid())return;
      idlePreparation=yieldIdleFrame();await idlePreparation.result;
      if(valid())traceServiceWork("reader.prepareChapter",()=>setPreparedChapter({origin,entry:{page:'reader',readerStartDirection:step,readerArticle:{...full,read:true},readerFromWatchLater:false}}));
    }catch{/* Cold opening retries with the normal error and recovery UI. */}
    finally{if(revision===preparationRevision){idlePreparation=undefined;if(!preparedChapter())requestedChapter=undefined;}}
  }
  function matchesPreparedChapter(prior:Article,full:Article){
    // Compare against the freshly fetched article before exposing its retained
    // reader. Unrecognized mutable metadata forces a fresh mount.
    const file=prior.importedText,next=full.importedText;
    if(!!file!==!!next||file&&next&&(file.marker!==next.marker||file.byteLength!==next.byteLength||file.chunkBytes!==next.chunkBytes))return false;
    for(const key of Object.keys({...full,...prior}) as (keyof Article)[]){
      if(key==='read'||key==='importedText'||prior[key]===full[key])continue;
      if(key==='contentBlocks'){
        const a=prior.contentBlocks??[],b=full.contentBlocks??[];
        if(a.length===b.length&&a.length<=64&&a.every((block,i)=>{
          const other=b[i];
          return block.type==='text'&&other?.type==='text'&&
            Object.entries(block).every(([name,value])=>other[name as keyof typeof other]===value)&&Object.keys(block).length===Object.keys(other).length;
        }))continue;
      }
      if(key==='offlineMedia'&&!Object.keys(prior.offlineMedia??{}).length&&!Object.keys(full.offlineMedia??{}).length)continue;
      return false;
    }
    return true;
  }

  const [openingArticle,setOpeningArticle]=createSignal<{id:string;origin:ReturnType<typeof effectiveStack>}>();
  let articleOpenRevision=0;
  onCleanup(()=>{articleOpenRevision++;finishPreparedRoute?.();});
  /** Mark an opened article read and mirror that in the retained list and channel counts. */
  function applyArticleRead(item: Article, full: Article) {
    setArticle({ ...full, read: true });
    // Reopening an already-read article must not rebuild the retained feed
    // and synchronously remeasure every card for an unchanged read flag.
    setArticles((items) => markFeedArticleRead(items,item.id));
    setChannels((items) => item.read ? items :
      items.map((c) =>
        c.id === item.channelId
          ? { ...c, unreadCount: Math.max(0, (c.unreadCount ?? 0) - 1) }
          : c,
      ),
    );
  }
  function markOpenedArticleRead(item: Article, full: Article) {
    applyArticleRead(item, full);
    void props.services.markRead(item.id).catch(error => setError(String(error)));
  }
  async function openArticle(item: Article, fromWatchLater = false, replaceReader = false, readerStartDirection?:1|-1, previousProgress?:Promise<void>) {
    const origin=effectiveStack();
    if(openingArticle()?.id===item.id&&openingArticle()?.origin===origin)return;
    const revision=++articleOpenRevision;
    setOpeningArticle({id:item.id,origin});
    const active=()=>revision===articleOpenRevision&&effectiveStack()===origin&&foreground()&&motion.phase==="idle";
    const previousReader=replaceReader&&effectiveCurrent().page==="reader"?effectiveCurrent():undefined;
    const readerData=(full:Article):Partial<Entry>=>({readerArticle:{...full,read:true},readerFromWatchLater:fromWatchLater});
    try {
      const loading = props.services.getArticle(item.id,article());
      const fetchPromise = previousProgress ? Promise.all([loading,previousProgress]).then(([full])=>full) : loading;
      // A local body opens directly; anything slower or still in the cloud
      // switches to the download page now instead of holding the list.
      const locallyOffline = !item.offlineCandidate || cachedOfflineStatus({kind: "article", id: item.id}) === "offline";
      const quick = await settleWithin(fetchPromise,delay(locallyOffline ? CONTENT_LOCAL_FAST_OPEN_MS : CONTENT_FAST_OPEN_MS));
      if(!active())return;
      if(quick.done){
        if("error" in quick)throw quick.error;
        if(!quick.value)throw new Error(CONTENT_DOWNLOAD_MISSING);
        const full=quick.value;
        if(!readerBodyState(full)){
          const staged=preparedChapter();
          let prepared=staged&&staged.origin===previousReader&&
            staged.entry.readerStartDirection===readerStartDirection&&staged.entry.reader?.ready?.()&&staged.entry.reader.activatePreparedChapter&&matchesPreparedChapter(staged.entry.readerArticle!,full)?staged.entry:undefined;
          if(prepared){
            await prepared.reader!.activatePreparedChapter!();
            if(!active())return;
            if(preparedChapter()?.entry!==prepared)prepared=undefined;
            else traceServiceWork("reader.preparedChapterHit",()=>{});
          }
          if(prepared){
            const target=prepared;
            await new Promise<void>((resolve,reject)=>{
              const valid=()=>revision===articleOpenRevision&&effectiveStack()===origin&&preparedChapter()?.entry===target;
              const deactivate=()=>{
                if(!valid()){finish();return;}
                traceServiceWork("reader.deactivateRoute",()=>batch(()=>{
                  setRetiringChapter(previousReader);
                  if(previousReader)readerActivation.get(previousReader)?.(false);
                }));
                requestFramePreparation(activate);
              };
              const activate=()=>{
                if(!valid()){finish();return;}
                traceServiceWork("reader.activateRoute",()=>readerActivation.get(target)?.(true));
                requestFramePreparation(finish);
              };
              const finish=()=>{
                if(finishPreparedRoute!==finish)return;
                finishPreparedRoute=undefined;
                cancelFramePreparation(deactivate);cancelFramePreparation(activate);cancelFramePreparation(finish);
                try{
                  deferChapterCheckpoint=true;
                  traceServiceWork("reader.commitPreparedRoute",()=>batch(()=>{
                    try{
                      if(valid()){
                        setRetiringChapter(previousReader);
                        setPage("reader",{},previousReader,target);
                        markOpenedArticleRead(item, full);
                      }
                    }finally{
                      preparedOpacity.get(target)?.(false);
                      if(previousReader)readerActivation.get(previousReader)?.(undefined);
                      readerActivation.get(target)?.(undefined);
                    }
                  }));
                  requestFramePreparation(releaseRetiringChapter);
                  resolve();
                }catch(error){reject(error);}
                finally{deferChapterCheckpoint=false;}
              };
              finishPreparedRoute=finish;
              traceServiceWork("reader.setPage",()=>preparedOpacity.get(target)?.(true));
              requestFramePreparation(deactivate);
            });
          }else{
            traceServiceWork("reader.setPage",()=>setPage("reader",{
              readerArticle:{...full,read:true},readerStartDirection,readerFromWatchLater:fromWatchLater,
            },previousReader));
            markOpenedArticleRead(item, full);
          }
          return;
        }
      }
      openContentDownload(item,fetchPromise,full=>({...readerData(full),readerStartDirection}),previousReader);
    } catch (e) {
      if(active())setError(String(e));
    } finally {
      if(revision===articleOpenRevision)setOpeningArticle(undefined);
    }
  }
  // Keep input ownership across the interval in which the chapter route is
  // replaced. Each gesture stays attached to one chapter transition.
  type ChapterCrossing={origin:Entry;target:string;directions:number[]};
  const [crossing,setCrossing]=createSignal<ChapterCrossing>();
  const collecting=()=>{
    const item=crossing(),current=effectiveCurrent();
    return !!item&&foreground()&&current.page==='reader'&&(current===item.origin||current.readerArticle?.id===item.target);
  };
  const heldCrossingContacts=new Set<number>();
  const collectDirection=(step:number)=>{if(step&&collecting())traceServiceWork("reader.chapterInput",()=>crossing()!.directions.push(step),step);};
  createGesture({region:{rect:()=>collecting()?{x:0,y:0,w:width,h:height}:null},
    onDown:c=>heldCrossingContacts.add(c.id),onUp:c=>heldCrossingContacts.delete(c.id),onCancel:c=>heldCrossingContacts.delete(c.id),
    onTap:contact=>collectDirection(novelPageDirection(contact.x,width))});
  const registerRasterInput=createReaderRasterInput(
    ()=>collecting()?crossing()?.target:undefined,
    ()=>foreground()&&effectivePage()==='reader'?effectiveCurrent().readerArticle?.id:undefined,
    collectDirection,direction=>effectiveCurrent().reader?.turnPage?.(direction));
  const heldCrossingSwipes=new Set<number>();
  createGesture({region:{rect:()=>collecting()?{x:width*.2,y:0,w:width*.6,h:height}:null},axis:'x',onDown:c=>heldCrossingSwipes.add(c.id),onUp:c=>heldCrossingSwipes.delete(c.id),onCancel:c=>heldCrossingSwipes.delete(c.id),
    onPanEnd:contact=>{const dx=contact.x-contact.startX;if(Math.abs(dx)>=28)collectDirection(dx<0?1:-1);}});
  async function crossChapter(chapter:Article,step:1|-1,queued:number[]){
    const origin=effectiveCurrent(),reader=origin.reader;
    if(!reader||origin.page!=='reader'||crossing())return;
    const item={origin,target:chapter.id,directions:queued};
    setCrossing(item);
    try{
      reader.pause();reader.scroller.stop();
      // Read the destination while the source anchor is being persisted.
      // openArticle checks both results before changing route ownership.
      await openArticle(chapter,false,true,step,reader.flushProgress());
      const entry=effectiveCurrent();
      if(entry===origin||entry.readerArticle?.id!==chapter.id)return;
      // Reader readiness includes asynchronous progress restore and the first
      // completed page. Input during this time is kept by the stable owner.
      while(collecting()&&effectiveCurrent()===entry&&(!entry.reader?.ready?.()||heldCrossingContacts.size||heldCrossingSwipes.size)){
        if(entry.reader?.failed?.()||readerBodyState(entry.readerArticle))return;
        await delay(16).result;
      }
      if(!collecting()||effectiveCurrent()!==entry)return;
      traceServiceWork("reader.chapterTurn",()=>{},item.directions.length);
      const turns=item.directions;
      setCrossing(undefined);
      for(const direction of turns){
        const transition=crossing();
        if(transition)transition.directions.push(direction);else entry.reader?.turnPage?.(direction);
      }
    }catch(error){if(effectiveCurrent()===origin)setError(String(error));}
    finally{if(crossing()===item)setCrossing(undefined);}
  }
  /** Push the download page; it becomes the reader in place once the body is local. */
  function openContentDownload(item:Article,loading:Promise<Article|null>,readerData:(full:Article)=>Partial<Entry>,previousReader:Entry|undefined){
    let entry:Entry|undefined;
    const alive=()=>!!entry&&effectiveStack().includes(entry);
    const source=contentDownloadProgressSource(props.services);
    const settled=async()=>{while(motion.phase!=="idle"&&alive())await delay(50).result;return alive();};
    const session=createContentDownloadSession<Article>({
      title:item.title,first:loading,timer:delay,alive,
      load:()=>props.services.getArticle(item.id,article()),
      state:full=>readerBodyState(full)??"ready",
      subscribe:source&&(listener=>source(item.id,listener)),
      onReady:async full=>{
        if(!await settled())return;
        const next:Entry={page:"reader",...readerData(full)};
        batch(()=>{
          traceServiceWork("reader.setPage",()=>setStack(entries=>entries.filter(value=>value!==previousReader).map(value=>value===entry?next:value)));
          markOpenedArticleRead(item, full);
        });
      },
    });
    setPage("reader",{articleId:item.id,readerDownload:session});
    if(effectiveCurrent().readerDownload!==session)return session.cancel();
    entry=effectiveCurrent();
    session.start();
  }
  async function openArticleActions(item: Article) {
    if (busy()) return;
    const origin = effectiveCurrent();
    setBusy(true);
    try {
      const full = await props.services.getArticle(item.id,article());
      if (effectiveCurrent() === origin) {
        setArticle(full ?? item);
        setPage("rss-actions");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function deleteArticle() {
    const selected = article();
    if (!selected || busy()) return;
    setBusy(true);
    try {
      await props.services.deleteArticle(selected.id);
      setArticles((items) => items.filter((item) => item.id !== selected.id));
      popPage(true);
      setArticle(null);
      await loadChannels();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function saveArticleState(
    type: "favorite" | "watchLater",
    saved: boolean,
    navigateBack = true,
  ) {
    const selected = article();
    if (!selected || busy()) return;
    setBusy(true);
    try {
      await props.services.setSaveState(selected.id, type, saved);
      const patch = type === "favorite" ? { saved } : { watchLater: saved };
      setArticle({ ...selected, ...patch });
      setArticles((items) =>
        items
          .map((a) => (a.id === selected.id ? { ...a, ...patch } : a))
          .filter(
            (a) =>
              a.id !== selected.id ||
              saved ||
              !(
                (currentQuery.saveType ??
                  (currentQuery.saved ? "favorite" : undefined)) === type
              ),
          ),
      );
      if (navigateBack) popPage();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function markArticleUnread() {
    const selected = article();
    if (!selected?.read || busy()) return;
    setBusy(true);
    try {
      await props.services.markRead(selected.id, false);
      setArticle({ ...selected, read: false });
      setArticles((items) =>
        items.map((a) => (a.id === selected.id ? { ...a, read: false } : a)),
      );
      setChannels((items) =>
        items.map((c) =>
          c.id === selected.channelId
            ? { ...c, unreadCount: (c.unreadCount ?? 0) + 1 }
            : c,
        ),
      );
      popPage();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function toggleFeedSave(
    item: Article,
    type: "favorite" | "watchLater",
  ) {
    if (busy()) return;
    const saved = type === "favorite" ? !item.saved : !item.watchLater;
    setBusy(true);
    try {
      await props.services.setSaveState(item.id, type, saved);
      setArticles((items) =>
        items.map((article) =>
          article.id === item.id
            ? {
                ...article,
                ...(type === "favorite" ? { saved } : { watchLater: saved }),
              }
            : article,
        ),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function openChannelSettings(id: string) {
    if (busy()) return;
    const origin = effectiveCurrent();
    setBusy(true);
    try {
      const [enabled, playback] = await Promise.all([
        props.services.getChannelOriginalMode(id),
        props.services.getChannelPlaybackSettings(id),
      ]);
      setOriginalModes((m) => ({ ...m, [id]: enabled }));
      setChannelPlayback((m) => ({ ...m, [id]: playback }));
      if (effectiveCurrent() === origin) setPage("channel-settings", { channelId: id });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function channelAction(
    id: string,
    action:
      | "original"
      | "background"
      | "move"
      | "pin"
      | "read"
      | "delete"
      | "clear",
  ) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      if (action === "original") {
        const enabled = !originalModes()[id];
        await props.services.setChannelOriginalMode(id, enabled);
        setOriginalModes((m) => ({ ...m, [id]: enabled }));
        setChannels((items) =>
          items.map((c) =>
            c.id === id ? { ...c, useOriginalContent: enabled } : c,
          ),
        );
      } else if (action === "background") {
        const value = channelPlayback()[id];
        if (!value?.hasPlayableMedia) return;
        const enabled = !value.continuePlaybackInBackground;
        await props.services.setChannelBackgroundPlayback(id, enabled);
        setChannelPlayback((m) => ({
          ...m,
          [id]: { ...value, continuePlaybackInBackground: enabled },
        }));
      } else if (action === "move") {
        await props.services.moveChannelToTop(id);
        setChannels(await readChannels(true));
      } else if (action === "pin") {
        const channel = channels().find((item) => item.id === id);
        if (!channel) return;
        await props.services.setChannelPinned(id, !channel.isPinned);
        setChannels(await readChannels(true));
      } else if (action === "read") {
        await props.services.markChannelRead(id);
        setArticles((items) =>
          items.map((a) => (a.channelId === id ? { ...a, read: true } : a)),
        );
        setChannels((items) =>
          items.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c)),
        );
      } else if (action === "clear") {
        await props.services.clearLocalContent(id);
        setArticles((items) => items.filter((a) => a.channelId !== id));
        setChannels((items) =>
          items.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c)),
        );
        setChannelPlayback((m) => ({
          ...m,
          [id]: { ...m[id], hasPlayableMedia: false },
        }));
      } else {
        await props.services.deleteChannel(id);
        setChannels((items) => items.filter((c) => c.id !== id));
        setArticles((items) => items.filter((a) => a.channelId !== id));
        setStack([{ page: "home" }]);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function searchChannel(id: string) {
    searchDebounce?.cancel();
    searchDebounce = undefined;
    searchRequestVersion++;
    setQuery("");
    setSearchResults([]);
    setPage("search", { channelId: id });
  }
  function updateSearchKeyword(channelId: string, value: string) {
    searchDebounce?.cancel();
    searchRequestVersion++;
    setQuery(value);
    if(effectiveCurrent().page==='search'){routeMemory(effectiveCurrent()).retained.query=value;saveActivity();}
    setSearchResults([]);
    setSearchLoading(false);
    if (!value.trim()) return;
    const timer = (searchDebounce = delay(180));
    void timer.result.then(() => {
      if (searchDebounce !== timer) return;
      searchDebounce = undefined;
      if (effectiveCurrent().page === "search" && effectiveCurrent().channelId === channelId)
        void searchChannelArticles(channelId, value);
    }, () => {});
  }
  async function searchChannelArticles(channelId: string, keyword: string) {
    const version = ++searchRequestVersion;
    const term = keyword.trim();
    setQuery(keyword);
    if(effectiveCurrent().page==='search'){routeMemory(effectiveCurrent()).retained.query=keyword;saveActivity();}
    setError("");
    setSearchResults([]);
    if (!term) {
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    try {
      const found = props.services.searchArticles
        ? await props.services.searchArticles(channelId, term)
        : await props.services.listArticles({
            channelId,
            query: term,
            pageSize: 120,
          });
      if (
        version === searchRequestVersion &&
        effectiveCurrent().page === "search" &&
        effectiveCurrent().channelId === channelId
      )
        setSearchResults(found);
    } catch (e) {
      if (
        version === searchRequestVersion &&
        effectiveCurrent().page === "search" &&
        effectiveCurrent().channelId === channelId
      )
        setError(String(e));
    } finally {
      if (version === searchRequestVersion) setSearchLoading(false);
    }
  }
  async function refresh() {
    const origin=effectiveCurrent();
    const refreshAll = effectivePage() === "home";
    if (refreshAll && homeRefreshing()) return;
    // Native HomeComposeScreen keeps channel interactions enabled while "刷新全部" runs; the
    // refresh state only drives the indicator. Per-page refresh still holds the busy gate.
    if (refreshAll) setHomeRefreshing(true);
    else setBusy(true);
    setError("");
    try {
      try {
        await networkFor(origin).run(() => props.services.refresh(origin.channelId));
      }
      finally { if (refreshAll) usageTelemetry.recordFeedRefreshed(); }
      if (effectivePage() === "home") await loadChannels();
      else if (effectivePage() === "articles" && effectiveCurrent().channelId)
        await loadFeedArticles(effectiveCurrent().channelId!, feedVisibleCount());
      else if (effectivePage() === "saved" || effectivePage() === "watch-later")
        await loadSaved(effectivePage() === "saved" ? "favorite" : "watchLater");
      else if (effectivePage() === "search" && effectiveCurrent().channelId)
        await searchChannelArticles(effectiveCurrent().channelId!, query());
      else await loadArticles(currentQuery);
    } catch (e) {
      if(effectiveCurrent()===origin&&!isNetworkRecoveryCancellation(e))setError(String(e));
    } finally {
      if (refreshAll) setHomeRefreshing(false);
      else setBusy(false);
    }
  }
  const pendingFeedUpdates = new Set<string>();
  let updatingFeed = false,
    pendingLibraryUpdate = false;
  function updateFeedWhenSettled() {
    const origin = effectiveCurrent(),
      id = origin.channelId,
      snapshot = currentQuery;
    const libraryUpdate =
      pendingLibraryUpdate &&
      ["articles", "saved", "watch-later", "search"].includes(origin.page);
    if (
      updatingFeed ||
      feedLoadingMore() ||
      (!libraryUpdate &&
        (!id || !pendingFeedUpdates.has(id) || origin.page !== "articles")) ||
      origin.list?.scroller.state() !== "idle"
    )
      return;
    if (id) pendingFeedUpdates.delete(id);
    if (libraryUpdate) pendingLibraryUpdate = false;
    updatingFeed = true;
    if (origin.page === "search") {
      void (
        id && query().trim()
          ? searchChannelArticles(id, query())
          : Promise.resolve()
      ).finally(() => {
        updatingFeed = false;
      });
      return;
    }
    const feed = origin.page === "articles" && !!id,
      limit = feed ? feedVisibleCount() : 30;
    const request = feed
      ? loadFeedWindow(props.services.listArticles, id!, limit)
      : props.services
          .listArticles({ ...snapshot, page: snapshot.page, pageSize: 30 })
          .then((items) => ({ items, hasMore: false }));
    void request
      .then((window) => {
        if (effectiveCurrent() === origin && currentQuery === snapshot) {
          if (origin.list?.scroller.state() === "idle") {
            setArticles(window.items);
            if (feed) setFeedHasMore(window.hasMore);
          } else {
            if (id) pendingFeedUpdates.add(id);
            if (libraryUpdate) pendingLibraryUpdate = true;
          }
        } else {
          if (id) pendingFeedUpdates.add(id);
          if (libraryUpdate) pendingLibraryUpdate = true;
        }
      })
      .catch((e) => setError(String(e)))
      .finally(() => {
        updatingFeed = false;
      });
  }
  onFrame(updateFeedWhenSettled,()=>false);
  onFrame(()=>{if(effectivePage()==="home")idleHit(2);},()=>false);
  let debugDisposed=false,debugStop:(()=>void)|undefined,shellStop:(()=>void)|undefined;
  onCleanup(()=>{debugDisposed=true;debugStop?.();shellStop?.();});
  onMount(() => {
    const unsubscribe = props.services.subscribeChannel((event) => {idleHit(47);
      if (event.kind === "error") {
        if (effectiveCurrent().channelId === event.id)
          setError(event.message ?? "刷新失败");
        return;
      }
      if (event.kind === "notes") {
        setNotesRefreshKey((v) => v + 1);
        return;
      }
      if (event.kind === "library") pendingLibraryUpdate = true;
      if (event.kind === "refresh" || event.kind === "library")
        refreshChannels();
      pendingFeedUpdates.add(event.id);
      updateFeedWhenSettled();
    });
    onCleanup(unsubscribe);
    if (homeSnapshot) startupMark("channels.snapshot");
    void restoreStartupNavigation().then(()=>{if(!debugDisposed){debugStop=startExternalDebug(resumeAwemeId=>douyinNavigate({name:"entry",resumeAwemeId}),id=>setPage("debug-summary",{articleId:id}));shellStop=bindShellCommands({current:effectiveCurrent,client:douyinClient,navigate:douyinNavigate,play:douyinPlay,move:changeDouyinVideo});}});
  });
  createEffect(() => {idleHit(13);setNavigationState({ canGoBack: warningShown() || effectiveStack().length > 1 });});
  const removeHostEvent = __onHostEvent((event) => {
    if (event.t === "touchCancel" && motion.phase === "dragging")
      motion.release(0, Date.now(), true);
    if (
      event.t === "lifecycle" &&
      event.state !== "active" &&
      motion.phase !== "idle"
    ) {
      motion.reset();
      setBackOffset(0);
    }
  });
  const removeBack = onSystemBack(() => {
    if (warningNavigation.onBack()) return true;
    if (disclosurePending()) return true;
    if (effectivePage() === "home" && dismissHomeNotice()) return true;
    if (effectiveStack().length <= 1) return false;
    const closeEditor = effectiveCurrent().noteEditorBack;
    if (closeEditor) {
      closeEditor();
      return true;
    }
    if (motion.phase !== "idle") return true;
    editorBack = undefined;
    motion.begin(0);
    motion.release(0, Date.now(), false, true);
    return true;
  });
  onCleanup(bindFrameCrownScroll());
  const removeAxis = onAxisDelta(RelativeAxis.Primary, (millidegrees: number) => {
    if (warningShown()) return;
    if (disclosurePending()) {
      const list = effectivePage() === "home" ? homeDisclosureList : effectiveCurrent().disclosureList;
      scrollByCrown(list?.scroller, millidegrees);
      return;
    }
    if (effectivePage() === "home" && homeNoticeVisible()) return;
    if (motion.phase !== "idle") return;
    const entry = effectiveCurrent();
    if (entry.player?.onCrown(millidegrees)) return;
    scrollByCrown(entry.list?.scroller, millidegrees, entry.page === "reader" ? entry.reader : undefined);
  });
  onCleanup(() => {
    void speechPlayback.stop();
    removeBack();
    removeAxis();
    removeHostEvent();
  });

  const readerFont = () => {
    const size = settings().fontSizeSp,
      base = Math.min(18, size);
    return { slot: (base - 12) / 2, scale: size / base };
  };
  const readerLineHeight = () =>
    readerPreset().body.fontSizeSp * readerPreset().body.lineHeightEm;
  const doAdd = async (prefill = "") => {
    if(teenMode())return;
    setPage("add-rss", { addUrl: prefill });
  };
  const openUrl = async (url: string, origin: BrowserOrigin = "information") => {
    try {
      await openBrowserUrl(url, origin, readerPreset());
    } catch (e) {
      setError(browserOpenFailureMessage(e));
    }
  };
  const updateSettings = (patch: Partial<SettingsState>) => {
    try {
      const previous = teenMode();
      const next = settingsStore.update(patch);
      if (next.teenMode !== previous) {
        if (next.teenMode) clearRemoteInput();
        props.onTeenModeChange?.(next.teenMode);
      }
      setSettings(next);
      if (next.teenMode && effectiveStack().some(teenModeBlocksRoute)) goHome();
      if (patch.speechRate !== undefined)
        ttsConfigStore.setSpeed(patch.speechRate);
    } catch (e) {
      setError(String(e));
    }
  };
  let remotePromptActive = false;
  onFrame(() => {
    if (
      lifecycle() !== "active" ||
      remotePromptActive ||
      busy() ||
      loading() ||
      motion.phase !== "idle"
    )
      return;
    if (effectivePage() === "bluetooth-connection") return;
    const url = takeRemoteInput();
    if (url === undefined || teenMode()) return;
    if (effectivePage() === "remote-input") popPage(true);
    remotePromptActive = true;
    void doAdd(url)
      .catch((error) => setError(String(error)))
      .finally(() => {
        remotePromptActive = false;
      });
  },()=>false);
  const settingsNavigate = (route: SettingsRoute) => {
    if (route === "debug-tools") {if(debugGate.allowed)setPage("debug-tools");}
    else if (route === "reader-presets") {
      if (presetState()) setPage("settings-reader-presets");
      else setError("阅读器预设数据无法读取，已保留原数据");
    } else if (route === "llm-usage") setPage("settings-llm-usage");
    else if (route === "llm-preset") setPage("settings-llm-preset");
    else if (route === "auto-scroll") setPage("settings-auto-scroll");
    else if (route === "tts") setPage("settings-speech");
    else if (route === "tts-config") setPage("tts-config");
    else if (route === "remote-input") setPage("remote-input");
    else if (route === "advanced") setPage("settings-advanced");
    else if (route === "beian")
      setPage("information", { informationPage: "beian" });
    else setError("此设置页尚未迁移");
  };
  const informationNavigate = (informationPage: InformationPage) =>
    setPage("information", { informationPage });
  const {
    biliBackground,
    setBiliBackground,
    douyinBackground,
    setDouyinBackground,
    douyinPauseOnDetail,
    setDouyinPauseOnDetail,
    openRssVideo,
    biliNavigate,
    restoreDouyinVideo,
    douyinLogin,
    douyinPlay,
    primeDouyinEntry,
    stopDouyinEntry,
    douyinNavigate,
    changeDouyinVideo,
    prepareDouyinAdjacent,
    promoteDouyinAdjacent,
    selectDouyinTarget,
    biliOriginal,
    setBiliOriginal,
    recoverDouyinVideo,
    refreshDouyinLatestLink,
    rejectDouyinAdjacent,
    douyinReady,
    douyinActions,
    douyinOriginal,
    setDouyinOriginal,
    recoverRssDouyinVideo,
    reloadVideo,
    videoLoading,
    deleteBuiltin,
  } = createMediaRouteController({
    network:()=>networkFor(effectiveCurrent()),
    initialVideoBounds:()=>hasCapability("media.video.sessions")?{x:0,y:0,...viewports.video,visible:false}:undefined,
    onActivityStateChange:saveActivity,
    onRssSourcePublished: () => usageTelemetry.recordVideoPlayed(),
    services: props.services,
    current: effectiveCurrent,
    motion,
    busy,
    setBusy,
    setError,
    settings,
    goHome,
    playingSource,
    setPlayingSource,
    channels,
    setChannels,
    setOriginalModes,
    setStack,
    setPage,
    popPage,
  });
  const hostToast = (message: string) =>
    hostOperation("ui.toast", { message }).result.catch(() => {});
  const addRecommendation = (channel: RecommendedChannel) => {
    if (!teenMode()) { void doAdd(channel.url); return; }
    if (!allowsRssFetch(true,channel.url) || busy()) return;
    const origin=effectiveCurrent();
    setBusy(true);
    setError("");
    void networkFor(origin).run(()=>props.services.addChannel(channel.url))
      .then(added=>{if(effectiveCurrent()===origin)return openAddedChannel(added);})
      .catch(error=>{if(effectiveCurrent()===origin&&!isNetworkRecoveryCancellation(error))setError(String(error));})
      .finally(()=>setBusy(false));
  };
  const openHttpExport = (exportMode: "favorite" | "watchLater" | "bili") =>
    setPage("remote-input", { exportMode });
  const receiveBluetoothUrl = (url: string, destination: "return" | "add") => {
    takeRemoteInput(url);
    if(teenMode()){
      if(effectivePage()==="bluetooth-connection") popPage(true);
      setError(TEEN_RSS_DISABLED);
      return;
    }
    const entries = effectiveStack();
    const caller = entries.at(-2);
    const target: Entry = { page: "add-rss", addUrl: url };
    if (destination === "return" && caller?.page === "add-rss")
      setStack([...entries.slice(0, -2), target]);
    else setStack([...entries.slice(0, -1), target]);
    motion.reset();
    setBackOffset(0);
  };
  createEffect(()=>{if(effectivePage()!=='home')douyinBench.cancelLogoutFeedback(douyinClient);});
  onCleanup(()=>douyinBench.cancelLogoutFeedback(douyinClient));
  const returnHomeAfterDouyinLogout = () => {
    for (const entry of effectiveStack()) entry.queue?.cancel();
    batch(() => {
      setStack([{ page: "home" }]);
      setPlayingSource(undefined);
      setError("");
      setBackOffset(0);
    });
    motion.reset();
    void video.stop().catch(() => {});
    void hostToast("已退出登录");
    douyinBench.logoutFeedback(douyinClient);
  };
  const openAddedChannel = async (channel: Channel) => {
    await loadChannels();
    if (effectivePage() === "add-rss") setStack((entries) => entries.slice(0, -1));
    if (!allowsRssSource(teenMode(),channel.url)){goHome();return;}
    if (channel.url === "builtin:bili") await biliNavigate({ name: "entry" });
    else if (channel.url === "builtin:douyin")
      await douyinNavigate({ name: "entry" });
    else {
      await openChannelFeed(channel.id);
    }
  };

  const renderPage = (entry: Entry) => {
    const network=networkFor(entry);
    preserveNetworkContent(network,()=>hasLocalPageContent(entry));
    if(entry.page==='reader-scroll-controls')entry.reader=effectiveStack().slice(0,effectiveStack().indexOf(entry)).reverse().find(item=>item.page==='reader')?.reader;
    const entryPage = () => entry.page;
    // A stack entry keeps the same page for its lifetime. HomeRoutes also
    // owns the global cloud account choice on non-reader pages.
    const panel = routePanel(entry.page);
    const active = createMemo(() => effectiveCurrent() === entry);
    const [preview,setPreview]=createSignal(false);
    const [override,setOverride]=createSignal<boolean>();
    const readerActive=createMemo(()=>override()??active());
    preparedOpacity.set(entry,setPreview);
    readerActivation.set(entry,setOverride);
    onCleanup(()=>{preparedOpacity.delete(entry);readerActivation.delete(entry);});
    const selfTitled = () => routeIsSelfTitled(entryPage());
    const coveredByDouyinControls = () => douyinControlsCoverPlayer(effectiveStack(), entry, douyinPauseOnDetail());

    const handlers=new Set<()=>void>();checkpoints.set(entry,handlers);const scrollSlots=new Set<number>();
    onCleanup(()=>checkpoints.delete(entry));
    return (
      <NetworkRecoveryProvider network={network} active={()=>active()&&foreground()&&recoveryEnabled(entry)}><RouteActivityProvider entry={entry} changed={saveActivity} checkpoints={handlers} scrollSlots={scrollSlots}>
      <View
        class={
          entryPage() === "video"
            ? metrics.shape === "round" && active() && backOffset() > 0
              ? "absolute inset-0 overflow-hidden rounded-[9999]"
              : "absolute inset-0 overflow-hidden"
            : metrics.shape === "round" && active() && backOffset() > 0
              ? "absolute inset-0 overflow-hidden rounded-[9999] bg-[#000000]"
              : "absolute inset-0 overflow-hidden bg-[#000000]"
        }
        style={{
          translateX: active()
            ? backTranslation().x
            : effectiveCurrent().page === "video"
              ? -2 * width
              : 0,
          translateY: active() ? backTranslation().y : 0,
          opacity: active() || preview() || backUnderlay() === entry ? 1 : 0,
        }}
      >
        <Show when={!selfTitled()}>
          <View class={metrics.shape === "round" ? "absolute left-[12] right-[12] top-[8] h-[30] items-center justify-center" : "absolute left-[18] right-[18] top-[8] h-[30] items-start justify-center"}>
            <Text class="text-lg text-white">{routeTitle(entryPage())}</Text>
          </View>
        </Show>
        <View
          class={
            entryPage() === "video"
              ? "absolute left-[0] right-[0] bottom-[0] overflow-hidden"
              : "absolute left-[0] right-[0] bottom-[0] overflow-hidden bg-[#000000]"
          }
          style={{ insetT: selfTitled() ? 0 : 42 }}
        >
          <Show
            when={
              !active() ||
              !loading() ||
              entryPage() === "saved" ||
              entryPage() === "watch-later"
            }
            fallback={
              <View class="absolute inset-0 items-center justify-center">
                <Text class="text-sm text-[#9aa9c4]">加载中…</Text>
              </View>
            }
          >
            <Show when={entryPage()!=="reader"}><HomeRoutes
              ownerChoiceNetwork={ownerChoiceNetwork}
              foreground={foreground}
              goHome={goHome}
              entry={entry}
              page={entryPage}
              active={() => active() && !(entryPage() === "home" && (homeNoticeVisible() || !!homeDisclosurePending()))}
              width={width}
              height={height}
              channels={visibleChannels}
              teenMode={teenMode}
              notesPlacement={notesHomePlacement()}
              moveNotesToTop={() => setNotesHomePlacement(notesPlacementStore.moveNotesToTop())}
              toggleNotesPinned={() => setNotesHomePlacement(notesPlacementStore.setNotesPinned(!notesHomePlacement().isPinned))}
              refreshing={homeRefreshing}
              busy={busy}
              platformLoginState={platformLoginState}
              speechState={speechState}
              speechSpectrum={speechSpectrum}
              services={routeServices}
              go={go}
              openSpeech={() => setPage("speech-playback")}
              openAdd={() => void doAdd()}
              refresh={refresh}
              openBili={biliNavigate}
              openDouyin={douyinNavigate}
              openFeed={(channel) => {
                if(!allowsRssSource(teenMode(),channel.url)){goHome();return;}
                void openChannelFeed(channel.id);
              }}
              channelAction={channelAction}
              openInformation={informationNavigate}
              setError={setError}
            />
            {panel === "rss" && <RssRoutes
              foreground={foreground}
              entry={entry}
              page={entryPage}
              active={active}
              width={width}
              height={height}
              services={routeServices}
              channels={channels}
              articles={articles}
              article={article}
              query={query}
              searchResults={searchResults}
              searchLoading={searchLoading}
              busy={busy}
              feedLoadingMore={feedLoadingMore}
              feedHasMore={feedHasMore}
              originalModes={originalModes}
              channelPlayback={channelPlayback}
              systemShareEnabled={() =>
                settings().shareUseSystem && systemShareAvailable()
              }
              setPage={setPage}
              popPage={popPage}
              setError={setError}
              openAddedChannel={openAddedChannel}
              searchChannelArticles={searchChannelArticles}
              updateSearchKeyword={updateSearchKeyword}
              openArticle={openArticle}
              openArticleActions={openArticleActions}
              openChannelSettings={openChannelSettings}
              searchChannel={searchChannel}
              channelAction={channelAction}
              share={share}
              toggleFeedSave={toggleFeedSave}
              refresh={refresh}
              loadMoreFeedArticles={loadMoreFeedArticles}
              deleteArticle={deleteArticle}
              markArticleUnread={markArticleUnread}
              saveArticleState={saveArticleState}
            />}
            {panel === "saved" && <SavedRoutes
              entry={entry}
              page={entryPage}
              active={active}
              width={width}
              height={height}
              items={savedEntries}
              teenMode={teenMode}
              articles={articles}
              loading={loading}
              undoVisible={() => !!savedUndo()}
              openArticle={openArticle}
              openBili={biliNavigate}
              openDouyin={douyinNavigate}
              remove={removeSaved}
              undo={undoSaved}
              reorder={reorderSaved}
              setError={setError}
              openExport={openHttpExport}
            />}
            {panel === "media" && <MediaRoutes
              onOpenImage={url=>setPage("reader-image",{imageUrl:url})}
              readerKeepAwake={()=>settings().readerKeepAwake}
              createBatteryTelemetry={createVideoBatteryTelemetry}
              preset={readerPreset}
              entry={entry}
              page={entryPage}
              active={active}
              width={viewportFor(entryPage()).width}
              height={viewportFor(entryPage()).height}
              round={metrics.shape === "round"}
              backOffset={backOffset}
              backTranslation={backTranslation}
              services={routeServices}
              channels={channels}
              playingSource={playingSource}
              biliOriginal={biliOriginal}
              douyinOriginal={douyinOriginal}
              biliBackground={biliBackground}
              douyinBackground={douyinBackground}
              douyinPauseOnDetail={douyinPauseOnDetail}
              setDouyinPauseOnDetail={setDouyinPauseOnDetail}
              coveredByDouyinControls={coveredByDouyinControls}
              setBiliOriginal={setBiliOriginal}
              setDouyinOriginal={setDouyinOriginal}
              setBiliBackground={setBiliBackground}
              setDouyinBackground={setDouyinBackground}
              saveMediaSetting={(platform, key, value) =>
                kv.set(`watchrss.${platform}.${key}`, value)
              }
              deleteBuiltin={deleteBuiltin}
              share={share}
              openBili={biliNavigate}
              openDouyin={douyinNavigate}
              playDouyin={douyinPlay}
              primeDouyinEntry={primeDouyinEntry}
              stopDouyinEntry={stopDouyinEntry}
              loginDouyin={douyinLogin}
              openUrl={openUrl}
              popPage={popPage}
              setError={setError}
              recoverDouyinVideo={recoverDouyinVideo}
              refreshDouyinLatestLink={refreshDouyinLatestLink}
              rejectDouyinAdjacent={rejectDouyinAdjacent}
              recoverRssDouyinVideo={recoverRssDouyinVideo}
              reloadVideo={reloadVideo}
              douyinReady={douyinReady}
              douyinActions={douyinActions}
              changeDouyinVideo={changeDouyinVideo}
              prepareDouyinAdjacent={prepareDouyinAdjacent}
              promoteDouyinAdjacent={promoteDouyinAdjacent}
              selectDouyinTarget={selectDouyinTarget}
              openHttpExport={openHttpExport}
              onDouyinLogoutSuccess={returnHomeAfterDouyinLogout}
            />}
            {panel === "settings" && <SettingsRoutes
              createDebugBluetooth={props.createDebugBluetooth}
              entry={entry}
              page={entryPage}
              active={active}
              width={width}
              height={height}
              services={routeServices}
              settings={settings}
              presetState={presetState}
              presetActions={presetStore}
              updatePreset={updatePreset}
              updateSettings={updateSettings}
              navigate={settingsNavigate}
              systemShareAvailable={systemShareAvailable}
              reloadSettings={() => setSettings(settingsStore.load())}
              popPage={popPage}
              setError={setError}
            />}
            {panel === "notes" && <NotesRoutes
              onStateChange={saveActivity}
              entry={entry}
              page={entryPage}
              active={active}
              width={width}
              height={height}
              services={routeServices}
              backOffset={() => backTranslation().x}
              transitionIdle={() => motion.phase === "idle"}
              cancelBack={() => { editorBack = undefined; motion.reset(); setBackOffset(0); }}
              refreshKey={notesRefreshKey}
              preset={readerPreset}
              backgroundSnapshot={informationBackground}
              setPage={setPage}
              popPage={popPage}
              setError={setError}
            />}
            {panel === "info" && <InfoRoutes
              saveSnapshot={(item,snapshot)=>{if(snapshot)informationActivity.save(item,snapshot);}}
              entry={entry}
              page={entryPage}
              active={active}
              foreground={foreground}
              width={width}
              height={height}
              setPage={setPage}
              openInformation={informationNavigate}
              teenMode={teenMode}
              addRecommendation={addRecommendation}
              openUrl={(url) => openBrowserUrl(url,"information",readerPreset())}
            />}
            {panel === "phone" && <PhoneRoutes
              entry={entry}
              page={entryPage}
              active={active}
              width={width}
              height={height}
              bluetoothSync={bluetoothSync}
              onUrl={receiveBluetoothUrl}
              popPage={popPage}
            />}
            </Show>
          </Show>
          {panel === "reader" && <ReaderRasterInput.Provider value={registerRasterInput}><ReaderRoutes
            preparingChapter={(preparedChapter()?.entry===entry||retiringChapter()===entry)&&!readerActive()} prepareChapter={(chapter,step)=>void prepareChapter(entry,chapter,step)}
            capturePageInput={!!crossing()} crossChapter={(chapter,step,queued)=>void crossChapter(chapter,step,queued)}
            openNovelChapter={article=>openArticle(article,false,true)}
            updateSettings={updateSettings}
            entry={entry}
            page={entryPage}
            active={readerActive}
            width={width}
            height={height}
            density={metrics.density}
            stack={effectiveStack}
            motion={motion}
            setBackOffset={setBackOffset}
            services={routeServices}
            settings={settings}
            busy={busy}
            speechState={speechState}
            speechPlayback={speechPlayback}
            previewState={previewState}
            preset={readerPreset}
            lineHeight={readerLineHeight}
            article={article}
            setArticle={setArticle}
            openArticle={openArticle}
            setPage={setPage}
            popPage={popPage}
            setError={setError}
            saveArticleState={saveArticleState}
            share={share}
            toast={hostToast}
            openRssVideo={openRssVideo}
          /></ReaderRasterInput.Provider>}
          <Show when={active() && entryPage() === "home" && props.announcements} keyed>
            {services => <HomeNoticeDialog
              width={width}
              height={height}
              announcement={pendingAnnouncement()}
              messages={pendingPushMessages()}
              updater={services.updater}
              onDismissAnnouncement={announcement => {
                services.repository.markDismissed(announcement);
                setPendingAnnouncement(null);
              }}
              onDismissMessages={dismissHomeNotice}
            />}
          </Show>
          <Show when={active() && entryPage() === "home"}>
            <PendingDisclosure width={width} height={height} pending={homeDisclosurePending} onConfirm={homeDisclosure.confirm} ref={value => { homeDisclosureList = value; }} />
          </Show>
        </View>
      </View>
      </RouteActivityProvider></NetworkRecoveryProvider>
    );
  };

  const warningBrowseReady: Partial<Record<Page, (entry: Entry) => boolean>> = {
    home: entry => entry.browseReady?.() !== false && !homeNoticeVisible() && !homeDisclosurePending(),
    articles: entry => entry.browseReady?.() !== false,
    notes: entry => entry.browseReady?.() !== false,
    settings: () => true,
  };
  const warningMustYield = () => cloudOwnerChoice() || networkPageBlocking() ||
    nativeInputCount() > 0 || systemShareCount() > 0 || playingSource() ||
    !warningBrowseReady[effectivePage()]?.(effectiveCurrent());
  createEffect(() => {
    if (warningShown() && warningMustYield()) untrack(warningNavigation.dismiss);
  });
  bindBluetoothWarningRoute(warningNetwork, {
    shown: warningShown,
    canShow: () => foreground() && !warningMustYield() && motion.phase === "idle" &&
      (effectiveCurrent().list?.scroller.state() ?? "idle") === "idle",
    push: showWarning,
    pop: warningNavigation.dismiss,
  });

  const noticeFrame=createMemo(()=>readerControlViewport(width,height,metrics.shape==="round",effectivePage()==="reader"&&settings().readerPageMode));
  return (
    <View
      class={
        effectivePage() === "video"
          ? "relative overflow-hidden"
          : "relative overflow-hidden bg-[#000000]"
      }
      style={activeViewport()}
    >
      <View class="absolute inset-0" accessibilityHidden={warningShown()}>
        <For each={mountedEntries()}>{renderPage}</For>
        <TopNotice message={error()} width={width} height={height} round={metrics.shape==="round"}
          top={noticeFrame().top+38} maxWidth={noticeFrame().width-24} background="#4b2030" color="#ffd5dc" />
        <Show when={busy()||openingArticle()?.origin===effectiveStack()}>
          <Text class="absolute z-10 text-xs text-center text-[#45d6a7]" style={{insetL:noticeFrame().left,width:noticeFrame().width,insetT:noticeFrame().top+18}}>
            {openingArticle()?.origin===effectiveStack()?"正在打开…":"处理中"}
          </Text>
        </Show>
        <PlayerLoadingIndicator width={viewports.video.width} height={viewports.video.height} visible={foreground()&&videoLoading()} phase="fetching"/>
        <ReadAloudFloatingBubble
          width={width}
          height={height}
          round={metrics.shape === "round"}
          active={foreground()}
          page={effectivePage()}
          state={speechState()}
          onOpen={() => setPage("speech-playback")}
        />
        <Show when={cloudOwnerChoice()}>
          <NetworkRecoveryLayer network={ownerChoiceNetwork} width={width} height={height} round={metrics.shape==='round'}/>
        </Show>
        <Show when={recoveryEnabled(effectiveCurrent())}>
          <NetworkRecoveryLayer network={networkFor(effectiveCurrent())} width={activeViewport().width} height={activeViewport().height} round={metrics.shape==='round'} rotation={playerRotation()}/>
        </Show>
      </View>
      <Show when={warningShown()}>
        <View class="absolute inset-0 overflow-hidden" style={{ translateX: warningNavigation.offset() }}>
          <BluetoothWarningPage width={width} height={height} onBack={warningNavigation.dismiss}/>
        </View>
      </Show>
    </View>
  );
}
