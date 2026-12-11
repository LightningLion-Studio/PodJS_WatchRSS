import { isImportedContentUrl } from "../core/imported-content.ts";
import { isRecommendedRssUrl, isVideoRecommendationGroup } from "../rss/recommendations.ts";

export const SETTINGS_KEY = "watchrss.settings";
export const TEEN_MEDIA_DISABLED = "青少年模式已关闭抖音和哔哩哔哩";
export const TEEN_CLOUD_DISABLED = "青少年模式已关闭云同步";
export const TEEN_RSS_DISABLED = "青少年模式已关闭自定义 RSS";

export function readTeenMode(value: unknown): boolean {
  return !!value && typeof value === "object" && (value as { teenMode?: unknown }).teenMode === true;
}

export function isRestrictedMediaUrl(url?: string): boolean {
  if (!url) return false;
  if (url === "builtin:bili" || url === "builtin:douyin") return true;
  const host = url.trim().match(/^(?:https?:)?\/\/(?:[^/?#@]*@)?([^:/?#]+)/i)?.[1]
    ?.toLowerCase().replace(/\.$/, "");
  return !!host && (["bilibili.com", "b23.tv", "bilivideo.com", "bilivideo.cn",
    "douyin.com", "iesdouyin.com", "douyinvod.com"].some(domain => host === domain || host.endsWith("." + domain))
    || /^v\d+-dy(?:-[a-z0-9]+)*\.zjcdn\.com$/.test(host));
}

export function allowsRssFetch(teenMode: boolean, url: string): boolean {
  return !teenMode || isRecommendedRssUrl(url);
}

export function allowsRssSource(teenMode: boolean, url: string): boolean {
  return allowsRssFetch(teenMode, url) || isImportedContentUrl(url);
}

export function teenModeBlocksRoute(entry: {
  page: string;
  exportMode?: string;
  recommendationGroup?: string;
  videoTarget?: { kind: string; url?: string };
  playback?: { platform?: string; url?: string; webUrl?: string };
}): boolean {
  const { page, playback } = entry;
  return page === "bili" || page === "douyin" || page === "sync-v2" ||
    page === "add-rss" ||
    (page === "remote-input" && (entry.exportMode === undefined || entry.exportMode === "bili")) ||
    (page === "recommendations" && isVideoRecommendationGroup(entry.recommendationGroup)) ||
    (page === "video" && (entry.videoTarget?.kind === "bili" || entry.videoTarget?.kind === "douyin" ||
      playback?.platform === "bili" || playback?.platform === "douyin" ||
      isRestrictedMediaUrl(entry.videoTarget?.url) || isRestrictedMediaUrl(playback?.url) || isRestrictedMediaUrl(playback?.webUrl)));
}
