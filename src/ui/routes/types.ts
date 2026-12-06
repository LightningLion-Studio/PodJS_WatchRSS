import type { BiliPlaybackCheckpointController } from "../../bili/playback.ts";
import type { DouyinPlaybackQueue } from "../../douyin/playback-queue.ts";
import type { DouyinRssRecovery } from "../../douyin/rss-recovery.ts";
import type { Article } from "../service.ts";
import type { BiliRoute } from "../bili/index.tsx";
import type { DouyinRoute } from "../douyin/index.tsx";
import type { PlaybackSource } from "../VideoPlayerScreen.tsx";
import type { ReaderBodyHandle } from "../ReaderBody.tsx";
import type {
  InformationPage,
  InformationSnapshot,
} from "../InformationScreens.tsx";
import type { VirtualListHandle } from "@pocketjs/framework/virtual-list";
import type { HttpExportMode } from "../../remote-input/exports.ts";

export type Page =
  | "debug-tools"
  | "debug-summary"
  | "add-rss"
  | "remote-input"
  | "log-upload"
  | "log-upload-history"
  | "bluetooth-connection"
  | "phone-connection-unavailable"
  | "tts-config"
  | "reader-preview"
  | "phone-connection"
  | "account-status"
  | "cloud-sync"
  | "sync-v2"
  | "speech-playback"
  | "settings-reader-presets"
  | "settings-llm-usage"
  | "settings-llm-preset"
  | "channel-detail"
  | "channel-settings"
  | "channel-share"
  | "reader-image"
  | "settings-auto-scroll"
  | "reader-scroll-controls"
  | "settings-speech"
  | "rss-actions"
  | "rss-share"
  | "bili"
  | "douyin"
  | "video"
  | "watch-later"
  | "home"
  | "profile"
  | "articles"
  | "saved"
  | "search"
  | "settings"
  | "settings-advanced"
  | "notes"
  | "note-detail"
  | "note-actions"
  | "recommendations"
  | "information"
  | "reader";

export type RouteEntry = {
  memory?: import("../../navigation/activity-navigation.ts").RouteMemory;
  articleId?: string;
  videoTarget?: import("../../navigation/activity-navigation.ts").VideoTarget;

  addUrl?: string;
  imageUrl?: string;
  imageFilePath?: string;
  reader?: ReaderBodyHandle;
  readerArticle?: Article;
  readerStartDirection?:1|-1;
  readerFromWatchLater?: boolean;
  /** Ephemeral download page shown until `readerArticle` is ready; replaced by the reader entry. */
  readerDownload?: import("../content-downloading.ts").ContentDownloadSession;
  /** One-shot playback request. Opening the menu does not consume it. */
  speechStart?: { article: Article; anchor?: import("../../reader/speech-segments.ts").SpeechAnchor };
  page: Page;
  /** One-shot authorization set only by the explicit log consent button; omitted from navigation snapshots. */
  logUploadConsent?: boolean;
  channelId?: string;
  biliRoute?: BiliRoute;
  douyinRoute?: DouyinRoute;
  /** Player that opened actions. A QR share inherits it before actions is removed. */
  douyinActionsOwner?: RouteEntry;
  resumeDouyinPlayback?: (current: () => boolean) => Promise<boolean>;
  onDouyinExit?: (source: PlaybackSource, positionMs: number, playing: boolean) => void;
  /** Ephemeral decoder ownership; excluded from navigation snapshots. */
  initialVideoPool?:import("../douyin/video-sessions.ts").DouyinVideoSessionPool;
  playback?: PlaybackSource;
  checkpoint?: BiliPlaybackCheckpointController;
  retryPlayback?: (positionMs: number, options?: import("../../playback.ts").BiliPlaybackRetryOptions) => Promise<void>;
  douyinEntrySeq?:number;
  queue?: DouyinPlaybackQueue;
  rssDouyinRecovery?: DouyinRssRecovery;
  douyinRecovery?: {id:string; policy:import("../../douyin/playback-recovery.ts").DouyinPlaybackRecovery};
  douyinFailures?: Set<string>;
  noteId?: string;
  informationPage?: InformationPage;
  informationSnapshot?: InformationSnapshot;
  informationSnapshotReader?: () => InformationSnapshot;
  exportMode?: HttpExportMode;
  phoneAbilityLabel?: string;
  returnRemoteUrl?: boolean;
  unavailableMessage?: string;
  recommendationGroup?: string;
  list?: Pick<VirtualListHandle, "scroller">;
  disclosureList?: Pick<VirtualListHandle, "scroller">;
  internalBack?: () => boolean;
  noteEditorBack?: () => void;
  browseReady?: () => boolean;
  player?: {
    reloadAttempts?:import("../VideoPlayerScreen.tsx").VideoPlayerHandle["reloadAttempts"];
    shellState?:import("../VideoPlayerScreen.tsx").VideoPlayerHandle["shellState"];
    shellPlaying?:import("../VideoPlayerScreen.tsx").VideoPlayerHandle["shellPlaying"];
    invalidatePrefetch?: (id:string)=>void;
    previewKind?: ()=>"actual_frame"|"cover"|undefined;
    onCrown: (delta: number) => boolean;
    canSwipeBack?: () => boolean;
    gestureRotation?: () => number;
    /** Claims right-to-left drags only (the player's detail panel); left-to-right stays Back. */
    sideSwipe?: { begin(): boolean; move(dx: number): void; end(vx: number): void; cancel?(): void };
  };
};

export type SetPage = (next: Page, data?: Partial<RouteEntry>) => void;
