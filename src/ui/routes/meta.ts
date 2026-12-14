import type { Page } from "./types.ts";
import type { ProfileEntryKey } from "../profile-entries.ts";

type Panel = "home" | "rss" | "settings" | "media" | "saved" | "notes" | "info" | "phone" | "reader";
const routes: Record<Page, readonly [Panel, string]> = {
  "debug-summary": ["settings", "AI 总结"],
  "debug-tools": ["settings", "调试工具"],
  "add-rss": ["rss", "添加 RSS"],
  "remote-input": ["settings", "从手机输入"],
  "log-upload": ["info", "日志上传"],
  "log-upload-history": ["info", "已上传日志"],
  "bluetooth-connection": ["phone", "蓝牙同步"],
  "phone-connection-unavailable": ["phone", "暂不可用"],
  "tts-config": ["settings", "配置朗读语音"],
  "reader-preview": ["reader", "预设实时预览"],
  "phone-connection": ["home", "连接手机"],
  "account-status": ["home", "账号"],
  "cloud-sync": ["home", "云同步"],
  "sync-v2": ["home", "云同步"],
  "speech-playback": ["reader", "朗读播控"],
  "settings-reader-presets": ["settings", "阅读器预设"],
  "settings-llm-usage": ["settings", "Token 消耗"],
  "settings-llm-preset": ["settings", "提示词预设"],
  "channel-detail": ["rss", "频道详情"],
  "channel-settings": ["rss", "频道设置"],
  "channel-share": ["rss", "分享频道"],
  "reader-image": ["reader", "图片"],
  "settings-auto-scroll": ["settings", "滚动控制"],
  "reader-scroll-controls": ["settings", "滚动控制"],
  "settings-speech": ["settings", "朗读语速"],
  "rss-actions": ["rss", "操作"],
  "rss-share": ["rss", "分享"],
  bili: ["media", "哔哩哔哩"],
  douyin: ["media", "抖音"],
  video: ["media", "播放"],
  "watch-later": ["saved", "稍后再看"],
  home: ["home", ""],
  profile: ["home", "我的"],
  articles: ["rss", "文章"],
  saved: ["saved", "收藏"],
  search: ["rss", "搜索"],
  settings: ["settings", "设置"],
  "settings-advanced": ["settings", "高级"],
  notes: ["notes", "备忘录"],
  "note-detail": ["notes", "备忘录"],
  "note-actions": ["notes", "笔记操作"],
  recommendations: ["info", "RSS推荐"],
  information: ["info", "信息"],
  reader: ["reader", "阅读"],
};

const titledByScreen = new Set<Page>([
  "add-rss",
  "remote-input",
  "log-upload",
  "log-upload-history",
  "bluetooth-connection",
  "phone-connection-unavailable",
  "tts-config",
  "reader-preview",
  "phone-connection",
  "account-status",
  "cloud-sync",
  "sync-v2",
  "speech-playback",
  "settings-reader-presets",
  "settings-llm-usage",
  "settings-llm-preset",
  "reader",
  "channel-detail",
  "channel-settings",
  "channel-share",
  "reader-image",
  "settings-auto-scroll",
  "reader-scroll-controls",
  "rss-actions",
  "rss-share",
  "articles",
  "saved",
  "watch-later",
  "search",
  "bili",
  "douyin",
  "video",
  "home",
  "profile",
  "settings",
  "settings-speech",
  "settings-advanced",
  "notes",
  "note-detail",
  "note-actions",
  "recommendations",
  "information",
]);

export function routePanel(page: Page): Panel {
  return routes[page][0];
}

export function routeTitle(page: Page): string {
  return routes[page][1];
}

export function routeIsSelfTitled(page: Page): boolean {
  return titledByScreen.has(page);
}

export function routeIsKnown(value:unknown):value is Page { return typeof value==="string"&&Object.hasOwn(routes,value); }

/** 我的 entries open a route page, or an information document for about/contact. */
export function profileDestination(key: ProfileEntryKey): { page: Page } | { information: "about" | "contact-developer" } {
  if (key === "about" || key === "contact-developer") return { information: key };
  return { page: key === "account" ? "account-status" : key };
}
