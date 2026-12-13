import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeSchema } from "../src/core/schema.ts";
import { OriginalContentCache } from "../src/reader/original-cache.ts";
import { isPlaceholderHtml, isPlaceholderText } from "../src/reader/placeholder.ts";

const waiting="火山引擎\n\n正在进行安全检测...\n\n为保障您的访问安全，系统正在检测当前网络环境，该过程通常需要几秒钟，请耐心等待";
const wafPage=`<html><body><article><h1>火山引擎</h1><p>正在进行安全检测...</p><p>为保障您的访问安全，系统正在检测当前网络环境，该过程通常需要几秒钟，请耐心等待</p></article></body></html>`;
const page="<article><p>富途拟明年初推美股24/7交易服务。</p></article>";

test("cold-load the original reader without browser encoding globals",()=>{
  // Use a fresh module cache so the import exercises all top-level expressions.
  const result=Bun.spawnSync([process.execPath,"-e",`
    delete globalThis.TextEncoder;
    delete globalThis.TextDecoder;
    await import("./src/reader/original-cache.ts");
    const detector=await import("./src/reader/placeholder.ts");
    if(!detector.isPlaceholderHtml("<p>正在加载</p>"))throw Error("placeholder not detected");
  `],{cwd:import.meta.dir+"/.."});
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test("placeholder limit is 1536 UTF-8 bytes including malformed surrogate replacements",()=>{
  const prefix="正在进行安全检测",suffix="请稍候";
  for(const marker of ["A","é","汉","😀","\ud800","\udfff","\ud800\ud800","\udfff\ud800"]){
    const length=Buffer.byteLength(prefix+marker+suffix,"utf8");
    const boundary=prefix+marker+"A".repeat(1536-length)+suffix;
    expect(isPlaceholderText(boundary)).toBe(true);
    expect(isPlaceholderText(" "+boundary)).toBe(false);
  }
  expect(isPlaceholderText(prefix+" ".repeat(1_000_000)+suffix)).toBe(false);
});

test("placeholder detector mirrors the backend rule",()=>{
  for(const text of [waiting,"正在进行安全检测","Just a moment...","  请完成安全验证。 "])expect(isPlaceholderText(text)).toBe(true);
  for(const text of ["","36氪获悉，工信部要求防雷安全检测管理办公室推进标准制定。","正在进行安全检测"+"新闻正文".repeat(200),"安全检测".repeat(400)])expect(isPlaceholderText(text)).toBe(false);
  expect(isPlaceholderHtml("<div><p>火山引擎</p><p>正在进行安全检测&hellip;</p><p>请稍候</p></div>")).toBe(true);
  expect(isPlaceholderHtml(page)).toBe(false);
});

async function fixture(download:(url:string)=>Promise<string>,fallback?:(url:string)=>Promise<string|null>) {
  const raw=new Database(":memory:");raw.exec("PRAGMA foreign_keys=ON");
  const db={query:async(sql:string,params:readonly unknown[]=[])=>raw.query(sql).all(...params as any[]) as Record<string,unknown>[],execute:async(sql:string,params:readonly unknown[]=[])=>{raw.query(sql).run(...params as any[]);},transaction:async(statements:readonly {sql:string;params?:readonly unknown[]}[])=>{raw.transaction(()=>{for(const s of statements)raw.query(s.sql).run(...s.params as any[]??[]);})();}};
  await initializeSchema(db);
  raw.query("INSERT INTO channels(id,url,title,created_at) VALUES(1,'https://36kr.com/feed','36氪',0)").run();
  raw.query("INSERT INTO source_preferences(channel_id,use_original_content) VALUES(1,1)").run();
  raw.query("INSERT INTO articles(id,channel_id,title,content,link,dedup_key,fetched_at,is_saved) VALUES(1,1,'t','<p>RSS</p>','https://36kr.com/p/1','k1',0,1)").run();
  const stored=()=>(raw.query("SELECT group_concat(body,'') body FROM article_original_chunks WHERE article_id=1").get() as any)?.body??null;
  return {raw,stored,cache:new OriginalContentCache(db,download,2,undefined,fallback)};
}

test("a WAF page is never stored and a foreground read uses the backend original",async()=>{
  const asked:string[]=[];const f=await fixture(async()=>wafPage,async url=>{asked.push(url);return page;});
  try{
    expect((await f.cache.get("1")).html).toContain("富途");
    expect(asked).toEqual(["https://36kr.com/p/1"]);expect(f.stored()).toContain("富途");
  }finally{f.raw.close();}
});

test("prefetch never asks the backend and leaves no cache for a WAF page",async()=>{
  let asked=0;const f=await fixture(async()=>wafPage,async()=>{asked++;return page;});
  try{await f.cache.prefetch("1",["1"]);expect(asked).toBe(0);expect(f.stored()).toBeNull();}finally{f.raw.close();}
});

test("a stored WAF page is replaced on open, and a failed retry keeps nothing new",async()=>{
  let downloads=0;let body=wafPage;const f=await fixture(async()=>{downloads++;return body;},async()=>null);
  try{
    f.raw.query("INSERT INTO article_original_meta(article_id,source_url,fetched_at) VALUES(1,'https://36kr.com/p/1',0)").run();
    f.raw.query("INSERT INTO article_original_chunks(article_id,chunk_index,body) VALUES(1,0,?)").run(`<p>${waiting}</p>`);
    await expect(f.cache.get("1")).rejects.toThrow("安全验证");expect(downloads).toBe(1);
    body=page;expect((await f.cache.get("1")).html).toContain("富途");expect(downloads).toBe(2);
    expect((await f.cache.get("1")).html).toContain("富途");expect(downloads).toBe(2);
  }finally{f.raw.close();}
});
