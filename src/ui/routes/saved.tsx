import {allowsRssSource, isRestrictedMediaUrl} from '../../settings/teen-mode-policy.ts';
import { Show } from "solid-js";
import { biliVideoTarget, douyinVideoTarget } from "../../reader/media.ts";
import {
  SavedItemsScreen,
  type SavedDisplayItem,
} from "../SavedItemsScreen.tsx";
import type { BiliRoute } from "../bili/index.tsx";
import type { DouyinRoute } from "../douyin/index.tsx";
import type { Article } from "../service.ts";
import type { Page, RouteEntry } from "./types.ts";
import type { HttpExportMode } from "../../remote-input/exports.ts";

interface SavedRoutesProps {
  entry: RouteEntry;
  page: () => Page;
  active: () => boolean;
  width: number;
  height: number;
  teenMode: () => boolean;
  items: () => SavedDisplayItem[];
  articles: () => Article[];
  loading: () => boolean;
  undoVisible: () => boolean;
  openArticle: (article: Article, fromWatchLater?: boolean) => Promise<void>;
  openBili: (route: BiliRoute) => Promise<void>;
  openDouyin: (route: DouyinRoute) => Promise<void>;
  remove: (item: SavedDisplayItem) => Promise<void>;
  undo: () => Promise<void>;
  reorder: (items: SavedDisplayItem[]) => Promise<void>;
  setError: (message: string) => void;
  openExport: (mode: HttpExportMode) => void;
}

export function SavedRoutes(props: SavedRoutesProps) {
  const items = () => {
    if(!props.teenMode())return props.items();
    const articles=new Map(props.articles().map(article=>[article.id,article]));
    return props.items().filter(item=>{
      const article=articles.get(item.articleId??"");
      return item.kind === "rss" && !!article?.channelUrl && allowsRssSource(true, article.channelUrl)
        && !isRestrictedMediaUrl(article.link) && !isRestrictedMediaUrl(article.videoUrl);
    });
  };
  const openItem = (item: SavedDisplayItem) => {
    if (item.kind === "rss") {
      const article = props
        .articles()
        .find((value) => value.id === item.articleId);
      if (!article) return;

      const bili = article.link?.includes("/video/")
        ? biliVideoTarget(article.link)
        : null;
      const douyin = douyinVideoTarget(article.link);
      const awemeId = douyin?.awemeId ?? douyinVideoTarget(article.videoUrl)?.awemeId;
      if (bili) {
        void props.openBili({ name: "detail", ...bili });
      } else if (awemeId) {
        void props.openDouyin({ name: "detail", awemeId, savedPlayback: true });
      } else {
        void props.openArticle(article, props.page() === "watch-later");
      }
    } else if (item.awemeId?.trim()) {
      void props.openDouyin({ name: "detail", awemeId: item.awemeId.trim(), savedPlayback: true });
    } else {
      props.setError("收藏缺少视频标识");
    }
  };

  return (
    <Show when={props.page() === "saved" || props.page() === "watch-later"}>
      <SavedItemsScreen
        width={props.width}
        height={props.height}
        active={props.active()}
        type={props.page() === "saved" ? "favorite" : "watchLater"}
        items={items()}
        loading={props.loading()}
        undoVisible={props.undoVisible()}
        onOpen={openItem}
        onRemove={(item) => void props.remove(item)}
        onUndo={() => void props.undo()}
        onReorder={(ordered) => {
          if(!props.teenMode()){void props.reorder(ordered);return;}
          const visible=new Set(ordered.map(item=>item.key));
          let index=0;
          void props.reorder(props.items().map(item=>visible.has(item.key)?ordered[index++]!:item));
        }}
        onError={props.setError}
        onSync={() => props.openExport(props.page() === "saved" ? "favorite" : "watchLater")}
        ref={(value) => (props.entry.list = value)}
      />
    </Show>
  );
}
