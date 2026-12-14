import {unwrapEscapedHtml} from "@podjs/framework/html";
import type {XmlNode} from "@podjs/framework/xml";
import {traceServiceWork} from "@podjs/framework/service-trace";
import { decodeHtml, htmlToText } from "./html";
import { rssDedupKey, nativeRssTrim } from "./rss-dedup-key";
import type { ParsedFeed } from "./types";
type Node = { name: string; attrs: Record<string,string>; text: string; children: Node[] };
export function parseXml(source: string): Node {
  const root: Node = { name: "#root", attrs: {}, text: "", children: [] }, stack = [root];
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[^>]*\?>|<\s*(\/?)\s*([\w:.-]+)([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(source))) {
    if (m[1] !== undefined) { stack[stack.length-1].text += m[1]; continue; }
    if (!m[3]) { if (m[5] !== undefined) stack[stack.length-1].text += m[5]; continue; }
    if (m[2] === "/") { const n = stack.pop(); if (!n || n.name !== m[3].toLowerCase()) throw new Error(`Malformed XML: unexpected closing tag ${m[3]}`); stack[stack.length - 1].text += n.text; continue; }
    const name = m[3].toLowerCase(), attrs: Record<string,string> = {};
    if(m[4]?.includes("="))m[4].replace(/([\w:.-]+)\s*=\s*(?:"([\s\S]*?)"|'([\s\S]*?)')/g, (_, k, a, b) => (attrs[k.toLowerCase()] = decodeHtml(a ?? b), ""));
    const n: Node = { name, attrs, text: "", children: [] }; stack[stack.length-1].children.push(n);
    if (!m[4]||!/\/\s*$/.test(m[4])) stack.push(n);
  }
  if (stack.length !== 1 || root.children.length !== 1) throw new Error("Malformed XML: expected one root element");
  return root;
}
const child = (n: Node, name: string) => n.children.find(x => x.name === name || x.name.endsWith(`:${name}`));
const children = (n: Node, name: string) => n.children.filter(x => x.name === name || x.name.endsWith(`:${name}`));
const textContent = (n: Node): string => n.text;
const val = (n: Node | undefined) => n ? decodeHtml(textContent(n)).trim() : "";
export function resolveUrl(reference: string | null | undefined, base?: string): string | null { const ref=reference?.trim(); if(!ref) return null; if(/^[a-z][a-z0-9+.-]*:/i.test(ref)) return ref; if(ref.startsWith("//")) return (base?.match(/^(https?:)/i)?.[1] ?? "https:") + ref; if(!base || !/^https?:\/\//i.test(base)) return ref; const match=base.match(/^(https?:\/\/[^\/?#]+)(\/[^?#]*)?/i); if(!match) return ref; const origin=match[1], basePath=match[2] || "/"; if(ref.startsWith("#") || ref.startsWith("?")) return origin+basePath+ref; const suffix=ref.match(/^([^?#]*)([?#].*)?$/)!; const raw=suffix[1], path=raw.startsWith("/") ? raw : basePath.slice(0,basePath.lastIndexOf("/")+1)+raw, parts:string[]=[]; for(const part of path.split("/")){if(!part||part===".")continue;if(part==="..")parts.pop();else parts.push(part);} return origin+"/"+parts.join("/")+(suffix[2]||""); }
// The first occurrence of each field wins, including empty links and
// enclosures. Namespace aliases apply to the local name, except for the
// qualified WatchRSS deduplication key.
function projectEntry(entry:Node,fetchedAt:number,baseUrl?:string):ParsedFeed["articles"][number]{
  let encoded:Node|undefined,content:Node|undefined,description:Node|undefined,summary:Node|undefined;
  let guid:Node|undefined,id:Node|undefined,titleNode:Node|undefined,link:Node|undefined,pool:Node|undefined;
  let date:Node|undefined,published:Node|undefined,updated:Node|undefined;
  let image:Node|undefined,audio:Node|undefined,video:Node|undefined;
  for(const node of entry.children){
    const name=node.name,colon=name.lastIndexOf(":");
    switch(colon<0?name:name.slice(colon+1)){
      case "encoded": encoded??=node;break;
      case "content": content??=node;break;
      case "description": description??=node;break;
      case "summary": summary??=node;break;
      case "title": titleNode??=node;break;
      case "guid": guid??=node;break;
      case "id": id??=node;break;
      case "pubdate": date??=node;break;
      case "published": published??=node;break;
      case "updated": updated??=node;break;
      case "dedup-key":
        if(name==="watchrss:dedup-key"||name.endsWith(":watchrss:dedup-key"))pool??=node;
        break;
      case "link":
        if(!node.attrs.rel||node.attrs.rel==="alternate")link??=node;
        break;
      case "enclosure":{
        const type=node.attrs.type;
        if(type?.startsWith("image/"))image??=node;
        else if(type?.startsWith("audio/"))audio??=node;
        else if(type?.startsWith("video/"))video??=node;
        break;
      }
    }
  }
  const body=encoded??content??description??summary;
  const identityLink=link?nativeRssTrim(link.attrs.href??decodeHtml(link.text))||null:null;
  const resolvedGuid=nativeVal(guid)||nativeVal(id)||null;
  const title=nativeVal(titleNode)||identityLink||"未命名内容";
  const poolEntryId=val(pool);
  return {
    ...(/^[a-f0-9]{64}$/.test(poolEntryId)?{poolEntryId}:{}),
    title,description:val(description??summary)||null,
    content:body?unwrapEscapedHtml(body.text.trim()):null,link:resolveUrl(identityLink,baseUrl),guid:resolvedGuid,
    pubDate:val(date)||val(published)||val(updated)||null,
    imageUrl:resolveUrl(image?.attrs.url,baseUrl),audioUrl:resolveUrl(audio?.attrs.url,baseUrl),videoUrl:resolveUrl(video?.attrs.url,baseUrl),
    readingProgress:0,dedupKey:rssDedupKey(resolvedGuid,identityLink,title),fetchedAt
  };
}
const nativeVal=(node:Node|undefined)=>node?nativeRssTrim(decodeHtml(node.text)):"";
function* feedSteps(root:XmlNode,fetchedAt:number,baseUrl?:string):Generator<void,ParsedFeed> {
  const articles:ParsedFeed["articles"]=[];
  const document = root.children[0] ?? root, nested = child(document, "channel"), channel = nested ?? document, atom = !nested;
  const rootName = document.name.split(":").pop();
  if (rootName !== "feed" && !((rootName === "rss" || rootName === "rdf") && nested)) throw new Error("该地址不是有效的 RSS 或 Atom 订阅");
  const entries = rootName === "rdf" ? children(document, "item") : atom ? children(document, "entry") : children(channel, "item");
  const image = child(channel, "image");
  const title = val(child(channel, "title"));
  const feed = { title: title && title !== "Untitled feed" && !/^https?:\/\/\S+$/i.test(title) ? title : (baseUrl ?? "Untitled feed"), description: val(child(channel, "description") ?? child(channel, "subtitle")) || null, imageUrl: image ? resolveUrl(val(child(image,"url")),baseUrl) : resolveUrl(child(channel,"logo") ? val(child(channel,"logo")) : null,baseUrl), articles };
  for(const e of entries){
    articles.push(traceServiceWork("refresh.entry",()=>projectEntry(e,fetchedAt,baseUrl)));
    yield;
  }
  return feed;
}
export function parseFeed(xml:string,fetchedAt=Date.now(),baseUrl?:string):ParsedFeed {const steps=feedSteps(traceServiceWork("refresh.parseXml",()=>parseXml(xml)),fetchedAt,baseUrl);for(;;){const next=steps.next();if(next.done)return next.value;}}
export async function parseFeedAsync(xml:string,fetchedAt=Date.now(),baseUrl?:string,options:import("@podjs/framework/text-layout").TextLayoutSliceOptions={}):Promise<ParsedFeed>{const [{parseXmlDocumentAsync},{prepareTextLayout,yieldWorkTurn}]=await Promise.all([import("@podjs/framework/xml"),import("@podjs/framework/text-layout")]);const root=await parseXmlDocumentAsync(xml,options);let feed:ParsedFeed|undefined,key=0;const task=prepareTextLayout(feedSteps(root,fetchedAt,baseUrl),{key:()=>key++,entry:()=>undefined,publish:({layout})=>feed=layout},{yieldTurn:yieldWorkTurn,...options});await task.done;return feed!;}
export { htmlToText };
