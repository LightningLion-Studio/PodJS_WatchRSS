import { expect, mock, test } from "bun:test";
import { plugin } from "bun";
import { createRequire } from "node:module";
import { createComponent, createRoot, createSignal, mergeProps } from "solid-js";
import type { SavedDisplayItem } from "../src/ui/SavedItemsScreen";
import type { Article } from "../src/ui/service";

const require = createRequire(import.meta.url);
const { transformSync } = require("@babel/core");
plugin({
  name: "saved-route-solid",
  setup(builder) {
    builder.onLoad({ filter: /\/routes\/saved\.tsx$/ }, async ({ path }) => ({
      contents: transformSync(await Bun.file(path).text(), {
        filename: path,
        babelrc: false,
        configFile: false,
        presets: [
          [require("babel-preset-solid"), { generate: "universal", moduleName: "@pocketjs/framework/renderer" }],
          [require("@babel/preset-typescript"), { isTSX: true, allExtensions: true }],
        ],
      }).code,
      loader: "js",
    }));
  },
});
mock.module("@pocketjs/framework/renderer", () => ({ createComponent, mergeProps }));
let visible!: () => SavedDisplayItem[];
mock.module("../src/ui/SavedItemsScreen.tsx", () => ({
  SavedItemsScreen: (props: { items: SavedDisplayItem[] }) => {
    visible = () => props.items;
    return null;
  },
}));
const { SavedRoutes } = await import("../src/ui/routes/saved");

test.each(["saved", "watch-later"] as const)("%s filters already loaded entries when teen mode changes", (page) => {
  const articles: Article[] = [
    { id: "custom", channelUrl: "https://custom.invalid/feed", link: "https://sspai.com/article/1", title: "", content: "" },
    { id: "official", channelUrl: "https://sspai.com/feed", title: "", content: "" },
    { id: "imported", channelUrl: "watchrss://phone-imports", title: "", content: "" },
    { id: "video", channelUrl: "https://sspai.com/feed", videoUrl: "https://www.bilibili.com/video/BVabc", title: "", content: "" },
  ];
  const items: SavedDisplayItem[] = articles.map(({ id }) => ({
    kind: "rss", key: id, articleId: id, title: id, summary: "", channelTitle: "", savedAt: 0, sortOrder: 0,
  }));
  items.push({ ...items[0]!, key: "missing", articleId: "missing" });
  const [teenMode, setTeenMode] = createSignal(false);
  const keys = () => visible().map(item => item.key);
  const noop = () => {};
  const asyncNoop = async () => {};
  createRoot(dispose => {
    try {
      SavedRoutes({
        entry: { page }, page: () => page, active: () => true, width: 233, height: 233,
        teenMode, items: () => items, articles: () => articles, loading: () => false, undoVisible: () => false,
        openArticle: asyncNoop, openBili: asyncNoop, openDouyin: asyncNoop,
        remove: asyncNoop, undo: asyncNoop, reorder: asyncNoop, setError: noop, openExport: noop,
      });
      expect(keys()).toEqual(["custom", "official", "imported", "video", "missing"]);
      setTeenMode(true);
      expect(keys()).toEqual(["official", "imported"]);
      setTeenMode(false);
      expect(visible()).toBe(items);
    } finally {
      dispose();
    }
  });
});
