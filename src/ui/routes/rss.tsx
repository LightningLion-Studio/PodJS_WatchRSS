import {isSyncV3Book} from '../../sync-v3/book-id';
import {useModalInput} from '../modal-input.ts';
import {novelBookSource,novelResumeChapter,type NovelChapter} from "../../reader/novel.ts";
import {Text,View} from "@pocketjs/framework/components";
import {getOps} from "@pocketjs/framework/host";
import {createEffect,createMemo,createSignal,onCleanup,Show} from "solid-js";
import {formatResumeChapterTitle} from "../feed-card-layout.ts";
import {
  CHANNEL_SHARE_QR_HINT,
  type ShareHandler,
} from "../../sharing/policy.ts";
import { wireFields } from "../../sync/article-batches.ts";
import { AddRssScreen } from "../AddRssScreen.tsx";
import {
  ChannelDetailScreen,
  ChannelSettingsScreen,
} from "../ChannelScreens.tsx";
import { RssActionsScreen, RssFeedScreen } from "../RssScreens.tsx";
import { RssSearchScreen } from "../RssSearchScreen.tsx";
import { ShareQrScreen } from "../ShareQrScreen.tsx";
import { DETAIL_SHARE_QR_WIDTH_RATIO } from "../share-qr-layout.ts";
import type { AppServices, Article, Channel } from "../service.ts";
import type { Page, RouteEntry, SetPage } from "./types.ts";

type ChannelAction = (
  id: string,
  action:
    | "original"
    | "background"
    | "move"
    | "pin"
    | "read"
    | "delete"
    | "clear",
) => Promise<void>;

interface RssRoutesProps {
  foreground?:()=>boolean;
  entry: RouteEntry;
  page: () => Page;
  active: () => boolean;
  width: number;
  height: number;
  services: AppServices;
  channels: () => Channel[];
  articles: () => Article[];
  article: () => Article | null;
  query: () => string;
  searchResults: () => Article[];
  searchLoading: () => boolean;
  busy: () => boolean;
  feedLoadingMore: () => boolean;
  feedHasMore: () => boolean;
  originalModes: () => Record<string, boolean>;
  channelPlayback: () => Record<
    string,
    { hasPlayableMedia: boolean; continuePlaybackInBackground: boolean }
  >;
  systemShareEnabled: () => boolean;
  setPage: SetPage;
  popPage: (skipInternal?: boolean) => boolean;
  setError: (message: string) => void;
  openAddedChannel: (channel: Channel) => Promise<void>;
  searchChannelArticles: (channelId: string, keyword: string) => Promise<void>;
  updateSearchKeyword: (channelId: string, keyword: string) => void;
  openArticle: (article: Article) => Promise<void>;
  openArticleActions: (article: Article) => Promise<void>;
  openChannelSettings: (channelId: string) => Promise<void>;
  searchChannel: (channelId: string) => void;
  channelAction: ChannelAction;
  share: ShareHandler;
  toggleFeedSave: (
    article: Article,
    type: "favorite" | "watchLater",
  ) => Promise<void>;
  refresh: () => Promise<void>;
  loadMoreFeedArticles: () => void;
  deleteArticle: () => Promise<void>;
  markArticleUnread: () => Promise<void>;
  saveArticleState: (
    type: "favorite" | "watchLater",
    saved: boolean,
    navigateBack?: boolean,
  ) => Promise<void>;
}

export function RssRoutes(props: RssRoutesProps) {
  const searchInput=useModalInput({key:'rss-search',title:'搜索文章',value:props.query,input:props.services.input,recovery:props.services.inputRecovery,active:()=>props.active()&&props.page()==='search',onValue:value=>{if(props.entry.channelId)void props.searchChannelArticles(props.entry.channelId,value);},onError:error=>props.setError(String(error))});
  const channel = () =>
    props.channels().find((item) => item.id === props.entry.channelId);

  const [resumeChapter,setResumeChapter]=createSignal<NovelChapter>();
  createEffect(()=>{
    const source=novelBookSource(channel()?.url),active=props.active()&&props.page()==='articles'&&!props.busy();
    let cancelled=false;
    if(!source){setResumeChapter(undefined);return;}
    if(active)setResumeChapter(undefined);
    if(active&&props.services.listNovelChapters)void props.services.listNovelChapters(source).then(chapters=>{if(!cancelled)setResumeChapter(novelResumeChapter(chapters));}).catch(error=>{if(!cancelled)props.setError(String(error));});
    onCleanup(()=>{cancelled=true;});
  });

  const resumeEntry = createMemo(() => {
    const chapter = resumeChapter();
    if (!chapter) return [];
    return [
      {
        key: "resume-chapter",
        retain: true,
        height: 54,
        render: () => {
          const current = () => resumeChapter() ?? chapter;
          const title = createMemo(() =>
            formatResumeChapterTitle(
              current().title,
              props.width - 36,
              (text) => getOps().measureText(text, 0),
            ),
          );
          return (
            <View
              focusable
              accessibilityRole="button"
              accessibilityLabel={`继续阅读：${current().title}`}
              onPress={() => {
                const target = resumeChapter();
                if (target && !props.busy()) void props.openArticle(target);
              }}
              class="absolute inset-0 rounded-[20] bg-[#23272a] overflow-hidden active:scale-96"
            >
              <Text
                class="absolute left-[14] right-[14] h-[18] overflow-hidden text-sm leading-[18] text-center text-[#f5f5f5]"
                style={{ insetT: title() ? 10 : 18 }}
              >
                继续阅读
              </Text>
              <Show when={title()}>
                <Text class="absolute left-[14] right-[14] top-[30] h-[14] overflow-hidden text-xs leading-[14] text-center text-[#b6b6b6]">
                  {title()}
                </Text>
              </Show>
            </View>
          );
        },
      },
    ];
  });

  return (
    <>
      <Show when={props.page() === "add-rss"}>
        <AddRssScreen
          width={props.width}
          height={props.height}
          active={props.active()}
          initialUrl={props.entry.addUrl ?? ""}
          preview={props.services.previewChannel}
          confirm={props.services.confirmAddChannel}
          input={props.services.input}
          inputRecovery={props.services.inputRecovery}
          openInlineInput={props.services.openInlineInput}
          onAdded={(value) =>
            void props
              .openAddedChannel(value)
              .catch((error) => props.setError(String(error)))
          }
          onExisting={(value) =>
            void props
              .openAddedChannel(value)
              .catch((error) => props.setError(String(error)))
          }
          ref={(value) => {
            props.entry.list = value;
            props.entry.internalBack = value.onRootBack;
          }}
        />
      </Show>
      <Show when={props.page() === "search"}>
        <RssSearchScreen
          width={props.width}
          height={props.height}
          active={props.active()}
          keyword={props.query()}
          results={props.searchResults()}
          loading={props.searchLoading()}
          onInput={() => void searchInput()}
          onKeywordChange={(value) => {
            if (props.entry.channelId) {
              props.updateSearchKeyword(props.entry.channelId, value);
            }
          }}
          openInlineInput={props.services.openInlineInput}
          onOpen={(value) => void props.openArticle(value)}
          ref={(value) => (props.entry.list = value)}
        />
      </Show>
      <Show
        when={
          ["channel-detail", "channel-settings", "channel-share"].includes(
            props.page(),
          ) && channel()
        }
      >
        {(selected) => (
          <>
            <Show when={props.page() === "channel-detail"}>
              <ChannelDetailScreen
                width={props.width}
                height={props.height}
                channel={selected()}
                busy={props.busy()}
                onSettings={() => void props.openChannelSettings(selected().id)}
                onSearch={() => props.searchChannel(selected().id)}
                onShare={() =>
                  props.share(
                    {
                      origin: "channel",
                      title: selected().title,
                      link: selected().url,
                    },
                    () =>
                      props.setPage("channel-share", {
                        channelId: selected().id,
                      }),
                  )
                }
                onMarkRead={() =>
                  void props.channelAction(selected().id, "read")
                }
                ref={(value) => (props.entry.list = value)}
              />
            </Show>
            <Show when={props.page() === "channel-settings"}>
              <ChannelSettingsScreen
                width={props.width}
                height={props.height}
                channel={selected()}
                busy={props.busy()}
                original={props.originalModes()[selected().id] ?? false}
                hasPlayableMedia={
                  props.channelPlayback()[selected().id]?.hasPlayableMedia ??
                  false
                }
                background={
                  props.channelPlayback()[selected().id]
                    ?.continuePlaybackInBackground ?? false
                }
                onBackground={() =>
                  void props.channelAction(selected().id, "background")
                }
                onOriginal={() =>
                  void props.channelAction(selected().id, "original")
                }
                onClear={() => props.channelAction(selected().id, "clear")}
                onDelete={() =>
                  void props.channelAction(selected().id, "delete")
                }
                ref={(value) => (props.entry.list = value)}
              />
            </Show>
            <Show when={props.page() === "channel-share"}>
              <ShareQrScreen
                active={props.active}
                width={props.width}
                height={props.height}
                title={selected().title}
                url={selected().url}
                topHint={CHANNEL_SHARE_QR_HINT}
                onClose={() => props.popPage()}
                onError={props.setError}
              />
            </Show>
          </>
        )}
      </Show>
      <Show when={props.page() === "articles"}>
        <RssFeedScreen
          leading={resumeEntry()}
          width={props.width}
          height={props.height}
          active={props.active()}
          readOnly={isSyncV3Book(props.entry.channelId??'')}
          originalEnabled={channel()?.useOriginalContent}
          onPrepareVisible={items=>{
            const current=channel();
            if(!current||props.foreground?.()===false||props.busy())return;
            return props.services.prepareArticleContents?.(current,items);
          }}
          onOriginalPaused={(paused) => {
            if (props.entry.channelId) {
              props.services.setOriginalUpdatesPaused(
                props.entry.channelId,
                paused,
              );
            }
          }}
          onOriginalContents={(ids) => {
            if (props.entry.channelId) {
              void props.services
                .requestOriginalContents(props.entry.channelId, ids)
                .catch(() => {});
            }
          }}
          title={channel()?.title ?? "文章"}
          onInfo={isSyncV3Book(props.entry.channelId??'')?undefined:() => {
            if (props.entry.channelId) {
              props.setPage("channel-detail", {
                channelId: props.entry.channelId,
              });
            }
          }}
          items={props.articles()}
          refreshing={props.busy()}
          loadingMore={props.feedLoadingMore()}
          canNext={props.feedHasMore()}
          onOpen={(value) => void props.openArticle(value)}
          onActions={(value) => void props.openArticleActions(value)}
          onFavorite={(value) => void props.toggleFeedSave(value, "favorite")}
          onWatchLater={(value) =>
            void props.toggleFeedSave(value, "watchLater")
          }
          onRefresh={() => void props.refresh()}
          onNext={props.loadMoreFeedArticles}
          onBrowseReady={ready=>{props.entry.browseReady=ready;}}
          ref={(value) => (props.entry.list = value)}
        />
      </Show>
      <Show when={props.page() === "rss-actions" && props.article()}>
        {(selected) => (
          <RssActionsScreen
            width={props.width}
            height={props.height}
            article={selected()}
            channelUrl={
              props.channels().find((item) => item.id === selected().channelId)
                ?.url
            }
            onDelete={() => void props.deleteArticle()}
            onMarkUnread={() => void props.markArticleUnread()}
            systemShare={props.systemShareEnabled()}
            busy={props.busy()}
            onBack={() => props.popPage()}
            onShare={() =>
              props.share(
                {
                  origin: "detail",
                  title: wireFields.trim(selected().title),
                  link: wireFields.trim(selected().link ?? ""),
                },
                () => props.setPage("rss-share"),
              )
            }
            onSave={(type, saved) => void props.saveArticleState(type, saved)}
            ref={(value) => {
              props.entry.list = value;
              props.entry.internalBack = value.goBack;
            }}
          />
        )}
      </Show>
      <Show when={props.page() === "rss-share" && props.article()}>
        {(selected) => (
          <ShareQrScreen
            active={props.active}
            width={props.width}
            height={props.height}
            title={selected().title}
            url={selected().link ?? ""}
            qrWidthRatio={DETAIL_SHARE_QR_WIDTH_RATIO}
            onClose={() => props.popPage()}
            onError={props.setError}
          />
        )}
      </Show>
    </>
  );
}
