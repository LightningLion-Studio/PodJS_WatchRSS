import { expect, test } from "bun:test";
import { routeIsKnown, routePanel } from "../src/ui/routes/meta.ts";

const source = (name: string) => Bun.file(new URL("../src/ui/routes/" + name, import.meta.url)).text();

test("each Page opens the panel containing its Show condition", async () => {
  // Compare the two independent sources of truth, including combined conditions
  // (saved / watch-later) and screens with separate loading and ready branches.
  const pageType = (await source("types.ts")).match(/export type Page\s*=([^;]+);/)![1]!;
  const pages = Array.from(pageType.matchAll(/["']([^"']+)["']/g), match => match[1]!);
  const owners = new Map<string, string>();
  for (const panel of ["home", "rss", "saved", "media", "settings", "notes", "info", "phone", "reader"] as const) {
    const screens = await source(panel + ".tsx");
    const matches = new Set<string>();
    for (const [condition] of screens.matchAll(/<Show\s+when=\{[^}]+}/g)) {
      for (const [, page] of condition.matchAll(/props\.page\(\)\s*===\s*["']([^"']+)["']/g)) {
        matches.add(page!);
      }
    }
    expect(matches.size, panel).toBeGreaterThan(0);
    for (const page of matches) {
      expect(owners.has(page), page).toBe(false);
      owners.set(page, panel);
      if (!routeIsKnown(page)) throw new Error("Unknown route " + page);
      expect(routePanel(page), page).toBe(panel);
    }
  }
  expect([...owners.keys()].sort()).toEqual(pages.sort());
});
