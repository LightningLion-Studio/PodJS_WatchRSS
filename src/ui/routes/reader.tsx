import {View} from "@pocketjs/framework/components";
import {readerColor} from "../../reader/content-layout.ts";
import { createSignal, onCleanup, Show } from "solid-js";
import { ContentDownloadingScreen } from "../ContentDownloadingScreen.tsx";
import { resolveUrl } from "../../core/parser.ts";
import type {
  SpeechPlayback,
  SpeechPlaybackState,
} from "../../reader/speech-playback.ts";
import type { ShareHandler } from "../../sharing/policy.ts";
import type { SettingsState } from "../../settings/index.ts";
import { ImagePreviewScreen } from "../ImagePreviewScreen.tsx";
import { ReaderPreviewScreen } from "../ReaderPreviewScreen.tsx";
import { ReaderScreen } from "../ReaderScreen.tsx";
import { SpeechPlaybackScreen } from "../SpeechPlaybackScreen.tsx";
import type { BackMotion } from "@podjs/framework/navigation";
import type { AppServices, Article } from "../service.ts";
import type { Page, RouteEntry, SetPage } from "./types.ts";

type ReaderProps = Parameters<typeof ReaderScreen>[0];
type ReaderPreviewProps = Parameters<typeof ReaderPreviewScreen>[0];

interface ReaderRoutesProps {
  entry: RouteEntry;
  page: () => Page;
  active: () => boolean;
  width: number;
  height: number;
  density: number;
  stack: () => RouteEntry[];
  motion: BackMotion;
  setBackOffset: (value: number) => void;
  services: AppServices;
  settings: () => SettingsState;
  busy: () => boolean;
  speechState: () => SpeechPlaybackState | undefined;
  speechPlayback: SpeechPlayback;
  previewState: () => ReaderPreviewProps["state"] | null | undefined;
  preset: () => ReaderProps["preset"];
  lineHeight: () => number;
  article: () => Article | null;
  setArticle: (article: Article) => void;
  openArticle: (article: Article) => Promise<void>;
  capturePageInput:boolean;
  preparingChapter:boolean;
  prepareChapter:(article:Article,step:1|-1)=>void;
  crossChapter:(article:Article,direction:1|-1,queued:number[])=>void;
  openNovelChapter: (article: Article) => Promise<void>;
  updateSettings:(patch:Partial<SettingsState>)=>void;
  setPage: SetPage;
  popPage: (skipInternal?: boolean) => boolean;
  setError: (message: string) => void;
  saveArticleState: (
    type: "favorite" | "watchLater",
    saved: boolean,
    navigateBack?: boolean,
  ) => Promise<void>;
  share: ShareHandler;
  toast: (message: string) => Promise<unknown>;
  openRssVideo: (article: Article, url: string) => Promise<void>;
}

export function ReaderRoutes(props: ReaderRoutesProps) {
  const frame=()=>({left:0,top:0,width:props.width,height:props.height});
  const [pendingSpeech, setPendingSpeech] = createSignal(props.entry.speechStart);
  const currentSpeechArticle = () => pendingSpeech()?.article ?? props.speechState()?.article;
  const speechReturnsToArticle = () => {
    const previous = props.stack()[props.stack().indexOf(props.entry) - 1];
    const currentArticle = currentSpeechArticle();
    return (
      previous?.page === "reader" &&
      !!currentArticle &&
      previous.readerArticle?.id === currentArticle.id
    );
  };

  const openCurrentSpeechArticle = () => {
    if (speechReturnsToArticle()) {
      props.popPage();
      return;
    }
    const currentArticle = currentSpeechArticle();
    if (currentArticle) void props.openArticle(currentArticle);
  };

  const toggleSpeech = () => {
    const request = pendingSpeech();
    if (!request) {
      void props.speechPlayback.toggle();
      return;
    }
    props.entry.speechStart = undefined;
    setPendingSpeech(undefined);
    void props.speechPlayback.start(request.article, props.speechPlayback.state.rate, request.anchor);
  };

  return (
    <>
      <Show when={props.page() === "reader-image" && props.entry.imageUrl}>
        <ImagePreviewScreen
          url={props.entry.imageUrl!}
          filePath={props.entry.imageFilePath}
          width={props.width}
          height={props.height}
          density={props.density}
          active={props.active()}
          onExit={() => props.popPage()}
          onError={props.setError}
          onBackGesture={(phase, dx, velocity) => {
            if (phase === "start") {
              props.motion.begin(dx);
              props.setBackOffset(props.motion.offset);
            } else if (phase === "move") {
              props.motion.move(dx);
              props.setBackOffset(props.motion.offset);
            } else if (props.motion.phase === "dragging") {
              props.motion.release(velocity, Date.now(), phase === "cancel");
            }
          }}
        />
      </Show>
      <Show when={props.page() === "speech-playback"}>
        <SpeechPlaybackScreen
          volumeEnabled={props.settings().mediaVolumeControl}
          volumeGuard={props.settings().mediaVolumeGuard}
          width={props.width}
          height={props.height}
          active={props.active()}
          state={props.speechState() ?? props.speechPlayback.state}
          pendingArticle={pendingSpeech()?.article.title}
          onToggle={toggleSpeech}
          ref={(value) => { props.entry.list = value; }}
          onPrevious={() => void props.speechPlayback.previous()}
          onNext={() => void props.speechPlayback.next()}
          onStop={() => {
            void props.speechPlayback.stop();
            props.popPage();
          }}
          onAutoAdvance={() => props.speechPlayback.toggleAutoAdvance()}
          onRate={(step) => void props.speechPlayback.changeRate(step)}
          currentArticleActionText={
            speechReturnsToArticle() ? "返回文章" : "查看当前文章"
          }
          onOpenCurrentArticle={openCurrentSpeechArticle}
        />
      </Show>
      <Show when={props.page() === "reader-preview" && props.previewState()}>
        {(state) => (
          <ReaderPreviewScreen
            state={state()}
            width={props.width}
            height={props.height}
            active={props.active() && props.motion.phase === "idle"}
            ref={(value) => {
              props.entry.list = value;
            }}
          />
        )}
      </Show>
      <Show when={props.page() === "reader" && !props.entry.readerArticle && props.entry.readerDownload}>
        {(download) => {
          // Leaving the page (back swipe or replacement by the reader) ends this open request.
          onCleanup(() => download().cancel());
          return (
            <ContentDownloadingScreen
              preset={props.preset()}
              width={props.width}
              height={props.height}
              title={download().title}
              progress={download().progress()}
              active={props.active()}
              onRetry={() => download().retry()}
              onBack={() => { props.popPage(); }}
            />
          );
        }}
      </Show>
      <Show when={props.page() === "reader" && props.entry.readerArticle}>
        {(rss) => (
          <View class="absolute inset-0" style={{bgColor:readerColor(props.preset().background.colorArgb)}}>
          <View debugName="ReaderPageSurface" class="absolute overflow-hidden" style={{insetL:frame().left,insetT:frame().top,width:frame().width,height:frame().height}}>
          <ReaderScreen
            pageMode={props.settings().readerPageMode}
            onPageMode={value=>props.updateSettings({readerPageMode:value})}
            touchOrigin={frame()}
            preparingChapter={props.preparingChapter} onPrepareChapter={props.prepareChapter}
            chapterEdge={props.entry.readerStartDirection}
            capturePageInput={props.capturePageInput}
            onCrossChapter={props.crossChapter}
            onOpenChapter={props.openNovelChapter}
            onBackHandler={handler=>{props.entry.internalBack=handler;}}
            teenMode={props.settings().teenMode}
            mediaCacheMode={props.settings().mediaCacheMode}
            highlight={props.speechState()?.highlight}
            llmEnabled={props.settings().llmEnabled}
            llmAutoSummarize={props.settings().llmAutoSummarize}
            llmPromptPreset={props.settings().llmPromptPreset}
            llmShowTokenUsage={props.settings().llmShowTokenUsage}
            article={rss()}
            services={props.services}
            width={frame().width}
            height={frame().height}
            preset={props.preset()}
            fontSize={props.preset().body.fontSizeSp}
            lineHeight={props.lineHeight()}
            active={props.active() && props.motion.phase === "idle"}
            autoStart={props.settings().readerAutoStart}
            keepAwake={props.settings().readerKeepAwake}
            speed={props.settings().readerScrollSpeed}
            pageSeconds={props.settings().readerPageSeconds}
            favorite={
              (props.article()?.id === rss().id ? props.article() : rss())
                ?.saved ?? false
            }
            speaking={
              props.speechState()?.playing === true &&
              props.speechState()?.article?.id === rss().id
            }
            busy={props.busy()}
            onFavorite={() => {
              const selected =
                props.article()?.id === rss().id ? props.article()! : rss();
              props.setArticle(selected);
              void props.saveArticleState("favorite", !selected.saved, false);
            }}
            onShare={() => {
              const selected =
                props.article()?.id === rss().id ? props.article()! : rss();
              props.share(
                {
                  origin: "detail",
                  title: selected.title,
                  link: selected.link,
                },
                () => {
                  props.setArticle(selected);
                  props.setPage("rss-share");
                },
              );
            }}
            onSpeak={(article) => {
              void props.speechPlayback.start(article);
              void props.toast("已开始朗读，长按文章可打开朗读页面");
            }}
            onSpeechControls={(article, anchor) => {
              const speech = props.speechPlayback.state;
              props.setPage("speech-playback",
                speech.phase !== "idle" && speech.article?.id === article.id
                  ? undefined
                  : { speechStart: { article, anchor } },
              );
            }}
            onMedia={(article, block) => {
              if (block.type === "video") {
                void props
                  .openRssVideo(article, block.url)
                  .catch((error) => props.setError(String(error)));
              } else {
                props.setPage("reader-image", {
                  imageUrl: resolveUrl(block.url, article.link) ?? block.url,
                  imageFilePath: article.offlineMedia?.[block.url],
                });
              }
            }}
            onControls={(reader) =>
              props.setPage("reader-scroll-controls", { reader })
            }
            onError={props.setError}
            ref={(value) => {
              props.entry.list = value;
              props.entry.reader = value;
            }}
          />
          </View></View>
        )}
      </Show>
    </>
  );
}
