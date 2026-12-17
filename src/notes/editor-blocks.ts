import {phoneBlockMarkdown} from './editor-markdown';
import {notePreviewPlainText} from './text';
import type {MemoNote} from './types';

// The phone binds an editor snapshot to the hash of its HTML fallback.
// Neither the payload nor that fallback may be patched in isolation.
const marker=/<div\s+data-watchrss-editor-/i;
const legacy=/<div\s+data-watchrss-editor-v1\b/i;
const opening=/^<div data-watchrss-editor-(?:v1|block-v2)="[^"]*"(?:\s[^>]*)?>/;
const closing=/<\/div>$/;
const preview=(html:string)=>notePreviewPlainText(html).replace(/[\r\n]+/g,' ↵ ');
export const protectedMessage='只读段落请在手机上修改';

// Never restore a raw modal from an older editor, or a projection made from
// a different version of this note. Plain drafts keep their original keys.
export function noteInputKey(key:string,note:MemoNote|null){
  return note&&marker.test(note.markdown)?key+':protected:'+note.contentHash:key;
}

interface Block {raw:string;label:string;start:number;offset:number;prefix:string}
export function editorBlocks(markdown:string){
  if(!marker.test(markdown))return null;
  const whole=legacy.test(markdown);
  const blocks:Block[]=[],protectedRows:Block[]=[];
  let prefix='【只读 ';
  for(let salt=1;markdown.includes(prefix);salt++)prefix='【只读'+salt+' ';
  const endings=whole?[]:markdown.match(/\r\n?|\n/g)??[];
  const lines=whole?[markdown]:markdown.split(/\r\n?|\n/);
  const starts:number[]=[],offsets:number[]=[];
  let start=0,offset=0;
  for(let i=0;i<lines.length;i++){
    starts.push(start);offsets.push(offset);
    let raw=lines[i]!;
    if(marker.test(raw)){
      // Never expose a possible continuation of a damaged snapshot.
      if(!closing.test(raw)&&i+1<lines.length){
        raw=markdown.slice(start);
        lines.length=i+1;
      }
      const tag=opening.exec(raw)?.[0];
      const html=tag&&closing.test(raw)?raw.slice(tag.length).replace(closing,''):'';
      const md=tag&&closing.test(raw)&&!marker.test(html)?phoneBlockMarkdown(raw,html):null;
      const id=md===null?prefix+(protectedRows.length+1)+'】':'';
      const label=md??id+((html&&!marker.test(html)&&preview(html))||'富文本');
      const block={raw,label,start,offset,prefix:id};
      blocks.push(block);
      if(md===null)protectedRows.push(block);
      lines[i]=label;
    }
    start+=raw.length+(endings[i]?.length??0);
    offset+=lines[i]!.length+1;
  }
  const text=lines.join('\n');
  // Check only the small projected text on every keystroke. Reassemble the
  // original (potentially large) compressed lines only at autosave time.
  function accepts(value:string){
    if(whole&&protectedRows.length)return value===text;
    if(marker.test(value))return false;
    if(!protectedRows.length)return true;
    let cursor=0;
    for(const block of protectedRows){
      const at=value.indexOf(prefix,cursor);
      if(at<0||(at>0&&value[at-1]!=='\n')||!value.startsWith(block.label,at))return false;
      cursor=at+block.label.length;
      if(cursor<value.length&&value[cursor]!=='\n')return false;
    }
    return !value.includes(prefix,cursor);
  }
  return {
    text,accepts,protectedBody:protectedRows.length>0,
    editorOffset(index:number){
      let row=0;
      while(row+1<starts.length&&starts[row+1]!<=index)row++;
      const pos=index-starts[row]!,base=offsets[row]!;
      const block=blocks.find(b=>b.start===starts[row]);
      if(!block)return base+Math.min(lines[row]!.length,pos);
      const tag=opening.exec(block.raw)?.[0];
      const visible=tag&&pos>tag.length?preview(block.raw.slice(tag.length,pos)):'';
      if(!block.prefix&&visible){
        const last=visible.slice(-12);
        const at=block.label.indexOf(last);
        if(at>=0)return base+at+last.length;
      }
      return base+Math.min(block.label.length,block.prefix.length+visible.length);
    },
    restore(value:string):string|null{
      if(value===text)return markdown;
      if(!accepts(value))return null;
      if(!protectedRows.length)return value;
      const rows=value.split('\n');
      let next=0;
      for(let i=0;i<rows.length;i++){
        if(rows[i]!.startsWith(prefix))rows[i]=protectedRows[next++]!.raw;
        if(i>0)rows[i]=(endings[i-1]??endings[0]??'\n')+rows[i];
      }
      return rows.join('');
    },
  };
}
