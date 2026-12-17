import {decodeBase64,encodeUtf8,gunzipBytes,utf8ToString} from '@podjs/framework/bytes';
import {sha256Hex} from '@podjs/framework/crypto';
import {nativeEntities} from './text';

const headingSizes=['2.0','1.5','1.17','1.12','0.83','0.75'];
const styles:Record<string,string>={b:'**',strong:'**',i:'*',em:'*',s:'~~',del:'~~',strike:'~~',code:'`'};
const url=(s:string)=>s&&!/[()\s<>]/.test(s)&&/^(?:https?:\/\/|assets\/|mailto:)/i.test(s);

// Accept only the bounded HTML subset emitted by the phone exporter.
// Reject unsupported markup as a whole instead of silently dropping styles.
function markdown(html:string,number?:number):string|null{
 const heading=/^<p><span style="font-size: ([.\d]+)em;"><b>([^]*)<\/b><\/span><\/p>$/.exec(html);
 if(heading&&headingSizes.includes(heading[1]!))html='<h'+(headingSizes.indexOf(heading[1]!)+1)+'>'+heading[2]+'</h'+(headingSizes.indexOf(heading[1]!)+1)+'>';
 if(/^<br\s*\/?>$/i.test(html))return '';
 let images=0,links=0;
 const stack:{name:string;end:string}[]=[];
 let result='',cursor=0,breakBefore=false;
 const append=(text:string)=>{
  if(!text)return;
  if(breakBefore&&result&&!result.endsWith('\n'))result+='\n';
  breakBefore=false;
  result+=text;
 };
 for(const token of html.matchAll(/<\/?[a-z][a-z0-9]*(?:\s+(?:[^"'<>]|"[^"]*"|'[^']*')*)?\s*\/?>/gi)){
  const literal=html.slice(cursor,token.index);
  if(literal.includes('<'))return null;
  append(nativeEntities(literal));
  const tag=token[0],name=/^<\/?([a-z0-9]+)/i.exec(tag)![1]!.toLowerCase();
  cursor=token.index+tag.length;
  if(tag.startsWith('</')){
   if(name==='img')continue;
   const frame=stack.pop();
   if(frame?.name!==name)return null;
   append(frame.end);
   if(/^(?:p|div|h[1-6]|li|blockquote)$/.test(name))breakBefore=true;
   continue;
  }
  const attrs=new Map<string,string>();
  let end=1+name.length;
  for(const a of tag.matchAll(/\s+([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)){
   if(a.index!==end||attrs.has(a[1]!))return null;
   attrs.set(a[1]!,nativeEntities(a[2]??a[3]??''));end+=a[0].length;
  }
  if(!/^\s*\/?>$/.test(tag.slice(end)))return null;
  const allowed=name==='img'?['src','alt','width','height']:name==='a'?['href','target']:name==='ol'?['start']:[];
  if([...attrs.keys()].some(k=>!allowed.includes(k)))return null;
  if(name==='br'){append('\n');continue;}
  if(name==='img'){
   const src=attrs.get('src')??'',alt=attrs.get('alt')??'';
   if(!url(src)||/[[\]\r\n]/.test(alt))return null;
   images++;
   append('!['+alt+']('+src+')');continue;
  }
  let suffix='';
  if(Object.prototype.hasOwnProperty.call(styles,name)){suffix=styles[name]!;append(suffix);}
  else if(name==='a'){
   const href=attrs.get('href')??'';
   if(!url(href))return null;
   links++;append('[');suffix=']('+href+')';
  }else if(/^h[1-6]$/.test(name))append('#'.repeat(Number(name[1]))+' ');
  else if(name==='blockquote')append('> ');
  else if(name==='ol'){
   if(attrs.has('start'))number=Number(attrs.get('start'));
   number??=1;
   if(!Number.isInteger(number)||number<0||number>999999999)return null;
  }else if(name==='li'){
   const list=stack[stack.length-1]?.name;
   if(list==='ol'&&number!==undefined){append(String(number)+'. ');number++;}
   else if(list==='ul')append('- ');
   else return null;
  }else if(!['p','div','ul','span'].includes(name))return null;
  stack.push({name,end:suffix});
 }
 const tail=html.slice(cursor);
 if(stack.length||tail.includes('<'))return null;
 append(nativeEntities(tail));
 // A literal HTML entity or Markdown example must not turn into a tag,
 // attachment or link, even when split between adjacent source spans.
 if(result.includes('<')||(result.match(/!\[/g)?.length??0)!==images||
    (result.match(/\]\(/g)?.length??0)!==images+links)return null;
 return result.replace(/\r\n?/g,'\n');
}

export function phoneBlockMarkdown(raw:string,html:string):string|null{
 const match=/^<div data-watchrss-editor-(v1|block-v2)="([A-Za-z0-9_-]+)"/.exec(raw);
 if(!match||match[2]!.length>350000)return null;
 try{
  const data64=match[2]!.replace(/-/g,'+').replace(/_/g,'/');
  const bytes=gunzipBytes(decodeBase64(data64+'='.repeat((4-data64.length%4)%4)));
  if(!bytes)return null;
  const data=JSON.parse(utf8ToString(bytes));
  if(data.version!==(match[1]==='v1'?1:2)||data.htmlHash!==sha256Hex(encodeUtf8(html)))return null;
  if(data.version===1&&data.kind==='source'&&typeof data.text==='string')return data.text.replace(/\r\n?/g,'\n');
  if(data.kind!=='rich')return null;
  return markdown(html,data.paragraph?.number);
 }catch{return null;}
}
