import {parseHtmlFragment,normalizeHtmlWhitespace,unwrapEscapedHtml,textWorkChunks,htmlImageAttributes,type HtmlElement} from '@podjs/framework/html';
import { resolveUrl } from "../core/parser.ts";
import { decodeHtml } from "../core/html.ts";
export type ContentStyle = "body" | "title" | "subtitle" | "quote" | "code" | "link";
export type ContentBlock = {type:"text";text:string;style:ContentStyle} | {type:"image";url:string;alt?:string;width?:number;height?:number;aspectRatio?:number} | {type:"video";url:string;poster?:string};
type Element = HtmlElement;
const voidTags=new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const excludedTags=new Set("script style noscript template header footer nav aside".split(" "));
const excludedClasses=new Set("el-popover article-header article-author article-side comments__feed common__comment__dialog article-actionBar article-tag download-guide-container comp__Directory prime__story__directory__wrapper benefits__statement__wrapper corner corner_img ss__user__card__wrapper ss__user__card ss__user__card__intro bio".split(" "));
const roots="article__main__content article-body entry-content post-content article-content article__content markdown-body rich-text richtext".split(" ");
const detection=/<\s*\/?\s*(html|head|body|article|section|main|div|p|br|h[1-6]|ul|ol|li|span|table|blockquote|pre|code|img|video|iframe)\b/i;
const classes=(node:Element)=>(node.attrs.class??"").split(/\s+/);
const hidden=(node:Element)=>excludedTags.has(node.tag)||!!node.attrs.class&&classes(node).some(c=>excludedClasses.has(c))||node.attrs.role==="tooltip"||node.attrs["aria-hidden"]==="true"||(node.attrs.style??"").includes("display:none");
/** Bounded-stack fragment tokenizer. Preserves mixed text/media order and accepts HTML void tags. */
function fragment(raw:string,exclude:(node:Element)=>boolean=hidden):Element {
  const root:Element={tag:"body",attrs:{},children:[]}, stack=[root];
  const token=/<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\/?[a-zA-Z][\w:-]*(?:\s+(?:[^'">]|"[^"]*"|'[^']*')*)?\s*\/?>|[^<]+|</g;
  let match:RegExpExecArray|null;
  while((match=token.exec(raw))) {
    const value=match[0];if(value.startsWith("<!"))continue;
    if(value[0]!=='<'){stack[stack.length-1].children.push(decodeHtml(value));continue;}
    const tag=value.match(/^<(\/?)\s*([\w:-]+)/);
    if(!tag){stack[stack.length-1].children.push(decodeHtml(value));continue;}
    const name=tag[2].toLowerCase();
    if(tag[1]){for(let i=stack.length-1;i>0;i--)if(stack[i].tag===name){stack.length=i;break;}continue;}
    // Common optional end tags; unlike XML, RSS HTML often omits these closes.
    if((name==="li"&&stack.at(-1)?.tag==="li")||(name==="p"&&stack.at(-1)?.tag==="p"))stack.pop();
    const attrs:Record<string,string>={};
    if(value.length>tag[0].length+1){
      const tail=value.slice(tag[0].length).replace(/\/?\s*>$/,"");
      for(const a of tail.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()]=decodeHtml(a[2]??a[3]??a[4]??"");
    }
    const node:Element={tag:name,attrs,children:[]};stack[stack.length-1].children.push(node);
    if(!voidTags.has(name)&&!value.endsWith("/>"))stack.push(node);
  }
  return filterFragment(root,exclude);
}
function descendants(root:Element):Element[]{const result:Element[]=[],stack=[root];while(stack.length){const n=stack.pop()!;result.push(n);for(let i=n.children.length-1;i>=0;i--){const c=n.children[i];if(typeof c!=="string")stack.push(c);}}return result;}
function text(node:Element|string):string {
  if(typeof node==="string")return normalizeHtmlWhitespace(node);
  const preserve=node.tag==="pre";
  const only=node.children[0];
  if(node.children.length===1&&typeof only==="string")return (preserve?only:normalizeHtmlWhitespace(only)).trim();
  const parts:string[]=[],stack:(Element|string)[]=[node];
  while(stack.length){const n=stack.pop()!;if(typeof n==="string"){parts.push(n);continue;}if(n.tag==="br")parts.push(preserve?"\n":" ");
    const block=/^(p|div|section|article|blockquote|li|ul|ol|h[1-6]|tr|table)$/.test(n.tag);
    if(block&&!preserve){parts.push(" ");stack.push(" ");}
    for(let i=n.children.length-1;i>=0;i--)stack.push(n.children[i]);}
  return (preserve?parts.join(""):normalizeHtmlWhitespace(parts.join(""))).trim();
}
function appendLine(blocks:ContentBlock[],value:string,style:ContentStyle){
  if(!value)return;
  const last=blocks[blocks.length-1];
  if(last?.type==="text"&&last.style===style&&last.text.length+value.length+1<=1024)last.text+="\n"+value;
  else blocks.push({type:"text",text:value,style});
}
function appendText(blocks:ContentBlock[],text:string,style:ContentStyle="body"){
  const value=text.trim();
  if(value.length<=1024){appendLine(blocks,value,style);return;}
  for(const part of textWorkChunks(value))appendLine(blocks,part.trim(),style);
}
const isMedia=(tag:string)=>tag==="img"||tag==="video"||tag==="iframe";

/** Check availability without flattening the entire article to a temporary string. */
function hasContent(node:Element):boolean {
  const pending:(Element|string)[]=[node];
  while(pending.length){
    const child=pending.pop()!;
    if(typeof child==="string"){if(/\S/.test(child))return true;continue;}
    if(isMedia(child.tag))return true;
    for(let i=child.children.length-1;i>=0;i--)pending.push(child.children[i]);
  }
  return false;
}
function firstDescendant(node:Element,match:(node:Element)=>boolean):Element|undefined{
  const pending=[node];
  while(pending.length){
    const child=pending.pop()!;
    if(match(child))return child;
    for(let i=child.children.length-1;i>=0;i--){
      const value=child.children[i];
      if(typeof value!=="string")pending.push(value);
    }
  }
}
/** Preserve class priority and the first occurrence of each selector, even
 * when that occurrence is empty. Only the first main can supply an article. */
function contentRoot(body:Element):Element {
  const candidates:(Element|undefined)[]=[];
  let main:Element|undefined,article:Element|undefined;
  const pending=[body];
  while(pending.length){
    const node=pending.pop()!;
    if(node.tag==="main")main??=node;
    if(node.tag==="article")article??=node;
    if(node.attrs.class)for(const name of classes(node)){
      const rank=roots.indexOf(name);
      if(rank>=0)candidates[rank]??=node;
    }
    for(let i=node.children.length-1;i>=0;i--){
      const value=node.children[i];
      if(typeof value!=="string")pending.push(value);
    }
  }
  for(const candidate of candidates)if(candidate&&hasContent(candidate))return candidate;
  const inMain=main&&firstDescendant(main,n=>n.tag==="article");
  if(inMain&&hasContent(inMain))return inMain;
  return article&&hasContent(article)?article:body;
}

/** Mirrors RssContentParser's block selection and grouping; URLs remain source values. */
export function parseContent(raw:string):ContentBlock[]{
  raw=unwrapEscapedHtml(raw);
  if(detection.test(raw.slice(0,4096)))return parseContentTree(raw,parseHtmlFragment(raw));
  const blocks:ContentBlock[]=[];
  if(raw.trim())for(const line of raw.split(/\r\n?|\n/))appendText(blocks,line);
  return blocks;
}
function parseContentTree(raw:string,tree:Element|null):ContentBlock[]{
  const root=contentRoot(tree?filterFragment(tree,hidden):fragment(raw));
  const blocks:ContentBlock[]=[];
  const add=(value:string,style:ContentStyle="body")=>appendText(blocks,value,style);
  const media=(n:Element)=>{
    if(n.tag==="img"){const {url,...size}=htmlImageAttributes(n.attrs);if(url)blocks.push({type:"image",url,alt:n.attrs.alt?.trim()||undefined,...size});}
    else {const url=(n.attrs.src||(n.tag==="video"?firstDescendant(n,c=>c.tag==="source"&&!!c.attrs.src)?.attrs.src:"")||"").trim();if(url)blocks.push({type:"video",url,poster:n.attrs.poster?.trim()||undefined});}
  };
  const pending=[...root.children].reverse();
  while(pending.length){const n=pending.pop()!;if(typeof n==="string"){add(text(n));continue;}
    if(isMedia(n.tag)){media(n);continue;}
    if(n.tag==="p"){let buffer="";for(const child of n.children){if(typeof child!=="string"&&isMedia(child.tag)){add(buffer);buffer="";media(child);}else buffer+=text(child);}add(buffer);continue;}
    if(/^h[1-6]$/.test(n.tag)){add(text(n),Number(n.tag[1])<=2?"title":"subtitle");continue;}
    if(n.tag==="pre"||n.tag==="code"){add(text(n),"code");continue;}
    if(n.tag==="ul"||n.tag==="ol"){let index=0;for(const c of n.children)if(typeof c!=="string"&&c.tag==="li")add((n.tag==="ol"?`${++index}. `:"- ")+text(c));continue;}
    if(n.tag==="blockquote"){const items=n.children.filter((c):c is Element=>typeof c!=="string"&&(c.tag==="ul"||c.tag==="ol")).flatMap(c=>c.children).filter((c):c is Element=>typeof c!=="string"&&c.tag==="li");if(items.length)items.forEach(c=>add("- "+text(c),"quote"));else add(text(n),"quote");continue;}
    if(n.tag==="br")continue;
    for(let i=n.children.length-1;i>=0;i--)pending.push(n.children[i]);
  }
  return blocks;
}
export function contentText(blocks:readonly ContentBlock[]):string {return blocks.filter((b):b is Extract<ContentBlock,{type:"text"}>=>b.type==="text").map(b=>b.text).join("\n");}

/** Native RssReadableService candidate selection, sanitization and lazy media URL normalization. */
export function extractReadableHtml(raw:string,baseUrl:string):string|null {return readableTree(raw,baseUrl,parseHtmlFragment(raw));}
function readableTree(raw:string,baseUrl:string,native:Element|null):string|null {
  const tree=native?filterFragment(native,n=>["script","style","noscript"].includes(n.tag)):fragment(raw,n=>["script","style","noscript"].includes(n.tag));
  const all=descendants(tree),candidates=all.filter(n=>n.tag==="article"||n.tag==="main"||n.attrs.role==="main"||(n.tag==="div"&&(["content","article","article_content"].includes(n.attrs.id)||!!n.attrs.class&&classes(n).some(c=>c==="content"||c==="left_zw"))));
  let root=candidates[0]??all.find(n=>n!==tree&&n.tag==="body")??tree,best=-1;
  if(candidates.length>1){
   // Summaries retain boundary spaces so adjacent inline text joins exactly as in text().
   type Score={length:number;firstSpace:boolean;lastSpace:boolean;rawLength:number;leading:number;trailing:number};
   const scores=new Map<Element,Score>();
   for(let i=all.length-1;i>=0;i--){
    const node=all[i]!,block=/^(p|div|section|article|blockquote|li|ul|ol|h[1-6]|tr|table)$/.test(node.tag);
    const score:Score={length:0,firstSpace:false,lastSpace:false,rawLength:0,leading:0,trailing:0};
    const append=(length:number,first:boolean,last:boolean)=>{
     if(!length)return;
     if(!score.length)score.firstSpace=first;
     score.length+=length-(score.lastSpace&&first?1:0);score.lastSpace=last;
    };
    const raw=(length:number,leading:number,trailing:number)=>{
     if(score.leading===score.rawLength)score.leading+=leading;
     score.trailing=length===trailing?score.trailing+length:trailing;score.rawLength+=length;
    };
    if(node.tag==='br')raw(1,1,1);
    if(block||node.tag==='br')append(1,true,true);
    for(const child of node.children){
     if(typeof child==='string'){const t=normalizeHtmlWhitespace(child);append(t.length,t.startsWith(' '),t.endsWith(' '));raw(child.length,child.length-child.trimStart().length,child.length-child.trimEnd().length);}
     else{const v=scores.get(child)!;append(v.length,v.firstSpace,v.lastSpace);raw(v.rawLength,v.leading,v.trailing);}
    }
    if(block)append(1,true,true);
    scores.set(node,score);
   }
   for(const candidate of candidates){
    const v=scores.get(candidate)!;
    const length=candidate.tag==='pre'?Math.max(0,v.rawLength-v.leading-v.trailing):Math.max(0,v.length-Number(v.firstSpace)-Number(v.lastSpace));
    if(length>best){best=length;root=candidate;}
   }
  }
  const removed=new Set("script style noscript header footer nav form aside button svg".split(" "));
  filterFragment(root,n=>removed.has(n.tag));
  if(!hasContent(root))return null;
  const nodes=descendants(root);
  for(const n of nodes){
    if(n.tag==="img"){
      const src=htmlImageAttributes(n.attrs).url;
      if(src)n.attrs.src=resolveUrl(src,baseUrl)??src;
      delete n.attrs.srcset;
    }else if(["video","source","iframe"].includes(n.tag)&&n.attrs.src?.trim())n.attrs.src=resolveUrl(n.attrs.src.trim(),baseUrl)??n.attrs.src.trim();
  }
  const escape=(s:string)=>!/[&<>"]/.test(s)?s:s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const output:string[]=[],stack:(Element|string)[]=[root];
  while(stack.length){const n=stack.pop()!;if(typeof n==="string"){output.push(n);continue;}
    let attrs="";
    for(const key of Object.keys(n.attrs))attrs+=` ${key}="${escape(n.attrs[key])}"`;
    output.push(`<${n.tag}${attrs}>`);
    if(voidTags.has(n.tag))continue;stack.push(`</${n.tag}>`);for(let i=n.children.length-1;i>=0;i--){const c=n.children[i];stack.push(typeof c==="string"?escape(c):c);}
  }
  return output.join("").trim()||null;
}

function filterFragment(root:Element,exclude:(node:Element)=>boolean):Element {
 // Both tokenizers hand over a fresh tree. Compact its children in place.
 const pending=[root];
 while(pending.length){
  const children=pending.pop()!.children;
  let count=0;
  for(const child of children){
   if(typeof child!=="string"){
    if(exclude(child))continue;
    pending.push(child);
   }
   children[count++]=child;
  }
  children.length=count;
 }
 return root;
}
export interface ContentSignal {
 readonly aborted:boolean;
 readonly yieldTurn?:()=>{result:Promise<void>;cancel():void};
 addEventListener(type:'abort',listener:()=>void,options?:{once:boolean}):void;
 removeEventListener(type:'abort',listener:()=>void):void;
}
async function nativeFragment(raw:string,signal?:ContentSignal):Promise<Element|null>{
 if(signal?.aborted)throw Error('HTML parse cancelled');
 // Old host keeps its original synchronous parser without requesting timers.
 if(!(globalThis as any).pod?.htmlBegin)return null;
 const {requestHtmlFragment}=await import('@podjs/framework/html-slices');
 if(signal?.aborted)throw Error('HTML parse cancelled');
 let tree:Element|null=null;
 const task=requestHtmlFragment(raw,value=>tree=value,signal?.yieldTurn?{yieldTurn:signal.yieldTurn}:undefined);
 const cancel=()=>task.cancel();signal?.addEventListener('abort',cancel,{once:true});
 try{await task.done;if(signal?.aborted)throw Error('HTML parse cancelled');return tree;}
 finally{signal?.removeEventListener('abort',cancel);}
}
/** Production body callbacks leave the SQL completion turn during native scan. */
export async function parseContentAsync(raw:string,signal?:ContentSignal):Promise<ContentBlock[]>{
 if(signal?.aborted)throw Error('HTML parse cancelled');
 raw=unwrapEscapedHtml(raw);
 if(!detection.test(raw.slice(0,4096)))return parsePlainContentAsync(raw,signal);
 return parseContentTree(raw,await nativeFragment(raw,signal));
}
export async function extractReadableHtmlAsync(raw:string,baseUrl:string,signal?:ContentSignal):Promise<string|null>{return readableTree(raw,baseUrl,await nativeFragment(raw,signal));}

/** A newline-free multi-megabyte fallback must not monopolize a service turn.
 * The framework bounds each work unit; only the visible row window is mounted. */
async function parsePlainContentAsync(raw:string,signal?:ContentSignal):Promise<ContentBlock[]> {
 const {prepareTextLayout,yieldWorkTurn}=await import("@podjs/framework/text-layout");
 if(signal?.aborted)throw Error("HTML parse cancelled");
 const blocks:ContentBlock[]=[];
 function* steps():Generator<void,ContentBlock[]> {
  for(const chunk of textWorkChunks(raw)) {
   for(const line of chunk.split(/\r\n?|\n/))appendLine(blocks,line.trim(),"body");
   yield;
  }return blocks;
 }
 let result:ContentBlock[]|undefined,key=0;
 const task=prepareTextLayout(steps(),{key:()=>key++,entry:()=>undefined,publish:snapshot=>result=snapshot.layout},{yieldTurn:signal?.yieldTurn??yieldWorkTurn});
 const cancel=()=>task.cancel();signal?.addEventListener('abort',cancel,{once:true});
 try{await task.done;if(signal?.aborted)throw Error('HTML parse cancelled');return result??[];}
 finally{signal?.removeEventListener('abort',cancel);}
}
