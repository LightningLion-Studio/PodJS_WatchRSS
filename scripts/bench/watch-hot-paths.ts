// Deterministic, offline workloads. Build this same entry against each checkout.
// service-bench runs it with the runtime's QuickJS, with or without pod helpers.
import {layoutText} from "@podjs/framework/text-wrap";
import {roundListInsets} from "@podjs/framework/round-list";
import {createIndexedWindowSource, createWindowRows, createLiveWindowRows} from "@podjs/framework/windowed-list";
import {breakUnitEnds, measuredLines, watchUiLines} from "@podjs/framework/text-lines";
import {parseContent, extractReadableHtml} from "../../src/reader/content";
import {parseFeed} from "../../src/core/parser";
import {speechSegmentSlices} from "../../src/reader/speech-segments";
import {createFeedCardLayouts} from "../../src/ui/feed-card-layout";
import {contentRows, layoutContent, type ContentLayout, type ReaderRow} from "../../src/reader/content-layout";
import {WindowedReaderDocument} from "../../src/reader/windowed-document";
import type {Article} from "../../src/ui/service";

declare const __benchNow: () => number;
declare const __benchPrint: (message: string) => void;
const now = typeof __benchNow === "function" ? __benchNow : () => performance.now();
const print = typeof __benchPrint === "function" ? __benchPrint : (message:string) => console.log(message);

// Fingerprint output outside the measured interval. Differential tests compare
// complete values separately. Keep raw samples so run order and noise are visible.
function fingerprint(value: unknown) {
  const json = JSON.stringify(value);
  let h = 2166136261;
  for (let i = 0; i < json.length; i++) h = Math.imul(h ^ json.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}
async function bench(name:string, run:()=>unknown, counters?:()=>unknown) {
  const reference = fingerprint(await run());
  const ms:number[] = [];
  let result:unknown;
  for (let i = 0; i < 5; i++) {
    const start = now();
    result = await run();
    ms.push(+(now() - start).toFixed(3));
  }
  if (fingerprint(result) !== reference) throw Error(name + " changed across repeated runs");
  print(JSON.stringify({name, ms, digest:reference, counters:counters?.()}));
}

async function main() {
  let reads = 0;
  const items = {length:32768, at(index:number) {
    reads++;
    if (index < 0) index += this.length;
    if (index < 0 || index >= this.length) return;
    return {top:index * 19.5, height:19.5, key:index, retain:index % 7 !== 0};
  }};
  const rows = createIndexedWindowSource({entries:items, indices:{get:(key:number)=>key}, scope:{}}, [], [], {padding:14});
  await bench("scroll-1200", () => {
    reads = 0;
    const select = createWindowRows<NonNullable<ReturnType<typeof items.at>>>(8);
    const frames:number[] = [];
    for (let i = 0; i < 1200; i++) {
      const y = 35000 + (i < 720 ? i : 1440 - i) * 8.25;
      const frame = select(rows,y - 80,y + 313);
      frames.push(frame.length, frame[0]!.top, frame[frame.length - 1]!.top);
    }
    return frames;
  }, () => ({reads}));

  const liveRows=Array.from({length:1500},(_,key)=>({key,height:20,top:key*20,kind:key%29===0?"media":"text"}));
  type LiveRow=typeof liveRows[number];
  let owners=0;
  await bench("scroll-recycle-1200",()=>{
    owners=0;
    const mount=createLiveWindowRows<LiveRow,()=>LiveRow>(read=>{owners++;return read;},Object.is,row=>row.kind==="text"?"text":undefined);
    const seen:number[]=[];
    for(let i=0;i<1200;i++){
      const first=i<800?i:1600-i;
      const live=mount(liveRows.slice(first,first+22),liveRows);
      seen.push(live[0]!().key,live[21]!().key);
    }
    return seen;
  },()=>({owners}));
  const roundFeed=liveRows.slice(0,200).map(({key})=>({top:key*112,height:[66,84,100,104][key%4]!}));
  await bench("round-feed-200",()=>{
    let value;
    for(let j=0;j<20;j++)value=roundListInsets(roundFeed,22400,190,{width:233,height:233,viewport:{x:0,y:43,width:233}},18);
    return value;
  });

  const mixed = "腕上阅读 WatchRSS 2.0，让文字和图片一起显示。🕰️ 大小 23°C\r\n文章 /2026/12/13/新闻。";
  const cards = Array.from({length:100}, (_,i) => ({
    id:String(i), title:"第" + i + "期 " + mixed, excerpt:mixed.repeat(4),
    read:i % 3 === 0, imageUrl:i % 2 ? "fixture" : null,
  } as Article));
  let measures = 0;
  await bench("feed-cards-100", () => {
    measures = 0;
    const cache = createFeedCardLayouts(size=>text=>{measures++;return text.length * size;});
    const indent = cache.unreadIndent();
    return cards.map(card=>cache.get(card,197,0,indent));
  }, () => ({measures}));
  const varying=cards.map((card,i)=>({...card,title:String(i)+"次测量 "+card.title,
    excerpt:"片段 "+(i*384827)+" "+card.excerpt}));
  await bench("feed-open-read-100",()=>{
    measures=0;
    const cache=createFeedCardLayouts(size=>text=>{measures++;return text.length*size;});
    const indent=cache.unreadIndent();
    const before=varying.map(card=>cache.get(card,197,0,indent));
    const after=varying.map(card=>cache.get({...card,read:true},197,0,indent));
    return [before,after];
  },()=>({measures}));
  const note = mixed.repeat(1800);
  await bench("note-preview-100k", () => measuredLines(note,176,value=>value.length*10,2));
  await bench("portable-preview-100k", () => layoutText(note,{width:176,measure:text=>text.length*10,maxLines:2}));
  const lines = mixed.repeat(100);
  await bench("portable-wrap", () => layoutText(lines,{width:176,measure:text=>text.length*10}));
  await bench("ui-lines", () => watchUiLines(lines,{width:176,measure:text=>text.length*10}));
  await bench("page-breaks", () => Array.from(breakUnitEnds(mixed.repeat(250))));
  const html = "<main><article>" + Array.from({length:400}, (_,i)=>
    "<p class='body'>第"+i+"段 <strong>文字</strong> 与链接 <a href='/a'>详情</a>。</p>" +
    (i%10===0?"<img data-src='pic.png' width='50' height='40'>":"")).join("") + "</article></main>";
  await bench("article-html", () => parseContent(html));
  await bench("readable-html", () => extractReadableHtml(html,"https://fixture.invalid/blog/"));
  await bench("article-plain", () => parseContent(note));
  const feed = "<rss><channel><title>测试</title>" + cards.map(card =>
    "<item><guid>"+card.id+"</guid><title>"+card.title+"</title><description><![CDATA[<p>摘要</p>]]></description>"+
    "<link>https://fixture.invalid/"+card.id+"</link><enclosure type='image/png' url='cover.png'/></item>").join("")+"</channel></rss>";
  await bench("rss-100", () => parseFeed(feed,123,"https://fixture.invalid/feed"));
  await bench("speech-100k", () => speechSegmentSlices(note));

  const blocks = Array.from({length:256},()=>({type:"text" as const, style:"body" as const, text:mixed}));
  const native = new Map(blocks.map(block=>[block, Array.from({length:5},(_,i)=>({start:i*10,visibleEnd:i*10+10,end:i*10+10,height:18}))]));
  await bench("reader-native-lines", () => layoutContent(blocks,180,14,text=>text.length*7,{},undefined,undefined,undefined,native));
  const article = Array.from({length:10000}, (_,i)=>({type:"text" as const,style:"body" as const,text:i+mixed}));
  const measured:ContentLayout = {height:60,textLength:30,rows:Array.from({length:3}, (_,i)=>({
    kind:"text", text:"中文", fontSlot:1,scale:1,color:"#fff",lineHeight:20,blockIndex:0,
    sourceStart:i*10,character:i*10,top:i*20,height:20,gap:0,
  } as ReaderRow))};
  await bench("reader-window-10000",async()=>{
    const doc = new WindowedReaderDocument(article,async parts=>parts.map(()=>measured),()=>{});
    const heights:number[] = [];
    for(let i=0;i<64;i++){
      await doc.ensure(i);
      const layout=doc.layout(), rows=contentRows(layout);
      heights.push(layout.height,rows.length,rows.at(i+1)!.top,rows.at(-1)!.top);
    }
    doc.close();
    return heights;
  });
  Reflect.set(globalThis, "__benchDone", true);
}
void main().catch(error=>{print(String(error));throw error;});
