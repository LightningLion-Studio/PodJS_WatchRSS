/** Mirrors WatchRSS_Backend `rss::placeholder`: a standalone WAF/loading status, never a news story. */
const STATUS=new Set(["正在加载","页面加载中","正在加载，请稍候","正在加载，请稍后","请完成安全验证","请先完成验证","正在检测当前网络环境，请耐心等待"]);
const LATIN=new Set(["justamoment","pleasewait","loading","checkingyourbrowser","pleaseenablejavascriptandcookiestocontinue","verifyyouarehuman"]);
// PodJS lacks browser encoders. Count UTF-8 bytes without allocating a copy.
// A surrogate pair consumes four bytes; a lone surrogate becomes U+FFFD.
function fitsStatusLimit(text:string):boolean {
  let remaining=1536;
  if(text.length>remaining)return false;
  for(let i=0;i<text.length;i++){
    const unit=text.charCodeAt(i);
    if(unit<0x80)remaining--;
    else if(unit<0x800)remaining-=2;
    else if(unit>=0xd800&&unit<=0xdbff&&
            text.charCodeAt(i+1)>=0xdc00&&text.charCodeAt(i+1)<=0xdfff){
      remaining-=4;
      i++;
    }else remaining-=3;
    if(remaining<0)return false;
  }
  return true;
}

export function isPlaceholderText(text:string):boolean {
  if(!fitsStatusLimit(text))return false;
  const compact=text.replace(/\s+/gu,"").replace(/[.…。!！]+$/u,"");
  const status=compact.startsWith("火山引擎")?compact.slice(4):compact;
  if(status.startsWith("正在进行安全检测")&&(status==="正在进行安全检测"||["请耐心等待","请稍候","请稍后"].some(end=>status.endsWith(end))))return true;
  return STATUS.has(status)||LATIN.has(compact.toLowerCase());
}
/** Readable HTML is checked by its visible text; long bodies short-circuit before tag stripping. */
export function isPlaceholderHtml(html:string):boolean {
  if(html.length>65536)return false;
  return isPlaceholderText(html.replace(/<[^>]*>/g," ").replace(/&nbsp;|&#160;/g," ").replace(/&hellip;|&#8230;/g,"…"));
}
