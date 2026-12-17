import { expect, test } from "bun:test";
import { NoteDraftAutosave } from "../src/notes/draft-autosave.ts";
import type { MemoNote } from "../src/notes/types.ts";

function saved(title:string,markdown:string):MemoNote{return {noteId:"note-1",folderId:null,title,markdown,plainText:markdown,contentHash:"hash",baseContentHash:"hash",baseMarkdown:markdown,pinned:false,createdAt:1,updatedAt:1,modifiedBy:"watch",deleted:false,deletedAt:0};}

test("title-only drafts auto-save raw title and blank create remains empty",async()=>{
  const writes:{noteId?:string;title?:string;markdown:string}[]=[];
  let now=0;
  const draft=new NoteDraftAutosave({save:async value=>{writes.push(value);return saved(value.title??"",value.markdown);}},null,undefined,undefined,undefined,600,()=>now);
  expect(await draft.flush()).toBeNull();
  draft.setTitle("  仅标题  ");
  now=599;draft.tick();expect(writes).toHaveLength(0);
  now=600;draft.tick();await Promise.resolve();await Promise.resolve();
  expect(writes).toEqual([{noteId:undefined,title:"  仅标题  ",markdown:""}]);
  expect(draft.state).toBe("saved");
  draft.dispose();
});

test("a newer edit waits for the older save and wins",async()=>{
  let finishFirst:((note:MemoNote)=>void)|undefined;
  const writes:string[]=[];
  const draft=new NoteDraftAutosave({save:async value=>{
    writes.push(value.markdown);
    if(writes.length===1)return new Promise<MemoNote>(resolve=>{finishFirst=resolve;});
    return saved(value.title??"",value.markdown);
  }},saved("标题","旧内容"),undefined,undefined,undefined,1000);
  draft.setMarkdown("第一版");
  const flushing=draft.flush();
  await Promise.resolve();
  draft.setMarkdown("第二版");
  finishFirst?.(saved("标题","第一版"));
  const final=await flushing;
  expect(writes).toEqual(["第一版","第二版"]);
  expect(final?.markdown).toBe("第二版");
  draft.dispose();
});

test("whitespace-only new drafts finish without a database write",async()=>{
  const draft=new NoteDraftAutosave({save:async()=>{throw Error("unexpected blank write");}},null);
  draft.setMarkdown(" \r\n\t");
  expect(draft.markdown).toBe(" \n\t");
  expect(await draft.flush()).toBeNull();
  expect(draft.state).toBe("empty");
});

test("clearing both fields leaves the existing note intact",async()=>{
  const initial=saved("原有标题","原有正文");
  const draft=new NoteDraftAutosave({save:async()=>{throw Error("unexpected blank write");}},initial);
  draft.setTitle("");
  draft.setMarkdown(" ");
  expect(await draft.flush()).toBe(initial);
});

test("clearing a draft during its first save keeps the newly written note",async()=>{
  const initial=saved("生成标题","普通正文");
  let finish!: (note:MemoNote)=>void;
  let writes=0;
  const draft=new NoteDraftAutosave({save:async()=>{
    if(++writes>1)throw Error("unexpected blank write");
    return new Promise(resolve=>{finish=resolve;});
  }},null);
  draft.setMarkdown(initial.markdown);
  const saving=draft.flush();
  draft.setMarkdown(" ");
  const closing=draft.flush();
  finish(initial);
  expect(await saving).toBe(initial);
  expect(await closing).toBe(initial);
  expect(writes).toBe(1);
});

test("mixed CRLF, repeated blocks and literal read-only labels survive autosave exactly",async()=>{
 const row='<div data-watchrss-editor-block-v2="H4sIAAAA">内容&#10;第二行</div>';
 const raw=['【只读 1】普通行',row,row,'结尾'].join('\r\n');
 const writes:string[]=[];
 const draft=new NoteDraftAutosave({save:async value=>{
   writes.push(value.markdown);return saved(value.title!,value.markdown);
 }},saved('标题',raw));
 const visible=draft.markdown;
 expect(visible).not.toContain('\r');
 expect(visible).toContain('内容 ↵ 第二行');
 expect(draft.editorOffset(raw.indexOf('结尾'))).toBe(visible.indexOf('结尾'));
 const rows=visible.split('\n');
 expect(draft.setMarkdown([rows[0],rows[2],rows[1],rows[3]].join('\n'))).toBe(false);
 expect(draft.setMarkdown(visible.replace(rows[1]!,rows[1]+'加字'))).toBe(false);
 expect(draft.setMarkdown(visible.replace(rows[1]!,'加字'+rows[1]))).toBe(false);
 draft.setTitle('改名');
 await draft.flush();
 expect(draft.setMarkdown(visible+'追加')).toBe(true);
 await draft.flush();
 expect(writes).toEqual([raw,raw+'追加']);
});
