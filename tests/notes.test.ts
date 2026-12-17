import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import titleVectors from "./fixtures/notes-title-vectors.json";
import type { SqlDatabase } from "../src/core/types.ts";
import { MemoRepository, initializeMemoSchema } from "../src/notes/index.ts";
import { NoteDraftAutosave } from "../src/notes/draft-autosave.ts";
import { syncNotes } from "../src/sync/note-actions.ts";

class BunDb implements SqlDatabase {
  constructor(readonly raw:Database) {}
  async execute(sql:string,params:readonly unknown[]=[]){this.raw.query(sql).run(...params as any[]);}
  async query(sql:string,params:readonly unknown[]=[]){return this.raw.query(sql).all(...params as any[]) as Record<string,unknown>[];}
  async transaction(statements:{sql:string;params?:readonly unknown[]}[]){this.raw.exec("BEGIN");try{for(const statement of statements)this.raw.query(statement.sql).run(...(statement.params??[]) as any[]);this.raw.exec("COMMIT");}catch(error){this.raw.exec("ROLLBACK");throw error;}}
}
const opened:Database[]=[];
afterEach(()=>{while(opened.length)opened.pop()!.close();});
function repository(clockValues=[100,200,300,400]) { const raw=new Database(":memory:");opened.push(raw);let id=0,time=0;const db=new BunDb(raw);return {db,repo:new MemoRepository(db,"podjs-watch",()=>`00000000-0000-4000-8000-${String(++id).padStart(12,"0")}`,()=>clockValues[Math.min(time++,clockValues.length-1)])}; }

describe("standalone memo repository",()=>{
  test("uses separate tables and preserves the old article-linked notes table",async()=>{const {db}=repository();await db.execute(`CREATE TABLE notes(id INTEGER PRIMARY KEY,article_id INTEGER NOT NULL,body TEXT NOT NULL)`);await db.execute(`INSERT INTO notes VALUES(1,7,'article note')`);await initializeMemoSchema(db);expect((await db.query(`SELECT body FROM notes`))[0].body).toBe("article note");expect((await db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'memo_%'`)).map(r=>r.name).sort()).toEqual(["memo_folders","memo_notes"]);});

  test("creates, reads, edits and orders pinned notes with compatible identity fields",async()=>{const {repo}=repository();await repo.initialize();const first=await repo.save({title:"标题",markdown:"# 标题\r\n正文"});const second=await repo.save({markdown:"第二条"});expect(first.noteId).toMatch(/^[0-9a-f-]{36}$/);expect(first.markdown).toBe("# 标题\n正文");expect(first.plainText).toBe("标题\n正文");expect(first.contentHash).toBe("c3b3dddb43fb69462abde920f7e0c56d47a1101c6986c2ce8a027aaa39a81ccd");expect(first.baseMarkdown).toBe("# 标题\n正文");expect(first.modifiedBy).toBe("podjs-watch");const edited=await repo.save({noteId:first.noteId,title:"改后",markdown:"新正文"});expect(edited).toMatchObject({title:"改后",markdown:"新正文",createdAt:100});await repo.setPinned(first.noteId,true);expect((await repo.list()).map(n=>n.noteId)).toEqual([first.noteId,second.noteId]);});

  test("moves through persistent folders and rejects missing folders",async()=>{const {repo}=repository();await repo.initialize();const note=await repo.save({markdown:"待整理"});const folder=await repo.createFolder("工作",3);expect(await repo.listFolders()).toEqual([folder]);expect(await repo.move(note.noteId,folder.folderId)).toMatchObject({folderId:folder.folderId});await expect(repo.move(note.noteId,"missing")).rejects.toThrow("文件夹不存在");expect(await repo.move(note.noteId,null)).toMatchObject({folderId:null});});

  test("deletes with a tombstone instead of destroying sync identity",async()=>{const {repo}=repository();await repo.initialize();const saved=await repo.save({markdown:"稍后删除"});const deleted=await repo.delete(saved.noteId);expect(deleted).toMatchObject({noteId:saved.noteId,deleted:true,deletedAt:200,modifiedBy:"podjs-watch"});expect(await repo.get(saved.noteId)).toBeNull();expect(await repo.list()).toEqual([]);expect(await repo.allIncludingDeleted()).toEqual([deleted]);});

  test("rejects empty creates and truly missing IDs without creating a replacement",async()=>{const {repo}=repository();await repo.initialize();await expect(repo.save({markdown:"  "})).rejects.toThrow("新建备忘录不能为空");await expect(repo.save({noteId:"missing",markdown:"again"})).rejects.toThrow("笔记不存在");expect(await repo.allIncludingDeleted()).toEqual([]);});
  test("preserves nonblank raw titles and derives explicitly cleared titles",async()=>{const {repo}=repository();await repo.initialize();const note=await repo.save({title:"  原始标题  ",markdown:"正文"});expect(note.title).toBe("  原始标题  ");const cleared=await repo.save({noteId:note.noteId,title:"",markdown:"正文"});expect(cleared.title).toBe("正文");expect((await repo.save({noteId:note.noteId,markdown:"正文"})).title).toBe("正文");});
});

describe("draft saving after a synced deletion",()=>{
  async function editingFixture(){
    const {repo,db}=repository([100,200,300,400,600,700]);
    const {repo:peer,db:peerDb}=repository();
    await repo.initialize();
    const created=await repo.save({title:"标题",markdown:"基线正文"});
    const folder=await repo.createFolder("工作");
    await repo.move(created.noteId,folder.folderId);
    const initial=await repo.setPinned(created.noteId,true);
    // The incoming record, rather than the editor's stale seed, owns metadata/base.
    const tombstone={...initial,folderId:"remote-folder",baseMarkdown:"远端基线",baseContentHash:"remote-base",updatedAt:500,modifiedBy:"phone",deleted:true,deletedAt:500};
    const receiveDeletion=async()=>{
      await syncNotes({action:"syncNotes",notes:[tombstone]},repo,async()=>"watch");
      await syncNotes({action:"syncNotes",notes:[tombstone]},peer,async()=>"phone");
      // superseded: get() null/list []; r3 keeps the saved live branch and deletion conflict.
      expect(await repo.get(initial.noteId)).toEqual(initial);
      expect((await db.query('SELECT * FROM note_merge_conflicts')).length).toBeGreaterThan(0);
    };
    return {repo,peer,peerDb,initial,tombstone,receiveDeletion};
  }

  test("close flush restores the original identity and syncNotes exposes recovery to the peer",async()=>{
    const {repo,peer,peerDb,initial,tombstone,receiveDeletion}=await editingFixture();
    const draft=new NoteDraftAutosave(repo,initial);
    draft.setMarkdown("编辑中尚未保存的正文");
    await receiveDeletion();
    const restored=await draft.flush(); // NoteInlineEditor.close awaits this same flush.
    expect(draft.state).toBe("saved");
    expect(restored).toMatchObject({noteId:initial.noteId,folderId:initial.folderId,pinned:true,createdAt:initial.createdAt,baseMarkdown:initial.baseMarkdown,baseContentHash:initial.baseContentHash,title:initial.title,markdown:"编辑中尚未保存的正文",deleted:false,deletedAt:0,updatedAt:700,modifiedBy:"podjs-watch"});
    expect(restored!.contentHash).not.toBe(tombstone.contentHash);
    expect(await repo.list()).toEqual([restored!]);
    expect(await repo.allIncludingDeleted()).toHaveLength(1);
    // Include the old tombstone on the next exchange to exercise merge protection.
    const response=await syncNotes({action:"syncNotes",notes:[tombstone]},repo,async()=>"watch");
    expect(response.applied).toBe(0);
    const peerResponse=await syncNotes(response,peer,async()=>"phone");
    expect(peerResponse.applied).toBe(1);
    // superseded: peer auto-restores; r3 retains its tombstone and exposes the edited body in a conflict.
    expect(await peer.get(initial.noteId)).toBeNull();
    expect(await peer.list()).toEqual([]);
    expect(await peerDb.query('SELECT remote_markdown FROM note_merge_conflicts')).toEqual([{remote_markdown:restored!.markdown}]);
    draft.dispose();
  });

  test("overlapping flushes serialize restoration and retain edits made during the first save",async()=>{
    const {repo,initial,receiveDeletion}=await editingFixture();
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const writes:string[]=[];
    let active=0,maxActive=0;
    const draft=new NoteDraftAutosave({save:async input=>{
      active++;maxActive=Math.max(maxActive,active);writes.push(input.markdown);
      try{if(writes.length===1)await gate;return await repo.save(input);}finally{active--;}
    }},initial);
    draft.setMarkdown("第一版");
    await receiveDeletion();
    const autosave=draft.flush();
    draft.setMarkdown("关闭时的最新正文");
    draft.setTitle("最新标题");
    const closeFlush=draft.flush();
    expect(writes).toEqual(["第一版"]);
    release();
    await Promise.all([autosave,closeFlush]);
    expect(maxActive).toBe(1);
    expect(writes).toEqual(["第一版","关闭时的最新正文"]);
    expect(draft.state).toBe("saved");
    expect(await repo.get(initial.noteId)).toMatchObject({noteId:initial.noteId,title:"最新标题",markdown:"关闭时的最新正文",deleted:false,deletedAt:0});
    expect(await repo.allIncludingDeleted()).toHaveLength(1);
    draft.dispose();
  });

  test("a physically missing record keeps the draft and reports an error on close flush",async()=>{
    const {repo,db}=repository();await repo.initialize();
    const initial=await repo.save({markdown:"原正文"});
    const draft=new NoteDraftAutosave(repo,initial);
    draft.setMarkdown("未保存正文");
    await db.execute("DELETE FROM memo_notes WHERE note_id=?",[initial.noteId]);
    await expect(draft.flush()).rejects.toThrow("笔记不存在");
    expect(draft.state).toBe("error");
    expect(draft.markdown).toBe("未保存正文");
    expect(draft.note?.noteId).toBe(initial.noteId);
    expect(await repo.allIncludingDeleted()).toEqual([]);
    draft.dispose();
  });
});


describe("three-word title persistence",()=>{
  test("closing a body-only draft keeps its derived title and writes once",async()=>{
    const {repo}=repository();
    await repo.initialize();
    let writes=0;
    const draft=new NoteDraftAutosave({save:input=>{
      if(++writes>1)throw new Error("draft attempted to write the same content again");
      return repo.save(input);
    }},null);
    draft.setMarkdown("saa");
    const note=await draft.flush();
    expect(note).toMatchObject({title:"saa",markdown:"saa"});
    expect(draft.title).toBe("");
    expect(draft.state).toBe("saved");
    expect(await draft.flush()).toBe(note);
    expect(await repo.list()).toEqual([note!]);
    expect(writes).toBe(1);
  });
  test("missing, empty and whitespace titles derive; omitted nonblank titles stay raw",async()=>{
    const {repo}=repository();await repo.initialize();
    const markdown="\nHello, big world again\nsecond";
    for(const title of [undefined,""," \t "]){
      const n=await repo.save({title,markdown});
      expect(n.title).toBe("Hello, big world");
      expect(n.markdown).toBe(markdown);expect(n.baseMarkdown).toBe(markdown);
    }
    const n=await repo.save({title:"  hand written title  ",markdown});
    expect((await repo.save({noteId:n.noteId,markdown})).title).toBe(n.title);
    expect((await repo.save({noteId:n.noteId,title:" \t ",markdown})).title).toBe("Hello, big world");
  });
  for(const title of ["", " \t ", "  manual title  "])test("actual three-way merge title: "+JSON.stringify(title),async()=>{
    const {repo,db}=repository();await repo.initialize();
    const base=await repo.save({title:"base",markdown:"first\nmiddle\nlast"});
    await repo.save({noteId:base.noteId,title:"local",markdown:"Hello, big world again\nmiddle\nlast"});
    await db.execute("UPDATE memo_notes SET title=? WHERE note_id=?",[title,base.noteId]);
    const remote={...base,title:"remote",markdown:"first\nmiddle\nREMOTE",contentHash:"remote-hash",updatedAt:500,modifiedBy:"phone"};
    expect(await repo.applyRemote(remote)).toBe(1);
    const n=(await repo.get(base.noteId))!;
    expect(n.title).toBe("remote"); // NA-10: the newer remote metadata accompanies the merged body.
    expect(n.markdown).toBe("Hello, big world again\nmiddle\nREMOTE");
    expect(n.baseMarkdown).toBe(base.markdown);expect(n.baseContentHash).toBe(base.contentHash);
  });
  test("receiving a blank title and recording a conflict preserves all body bytes",async()=>{
    const {repo,db}=repository();await repo.initialize();
    const base=await repo.save({title:"base",markdown:"first\nmiddle\nlast"});
    const remote={...base,noteId:base.noteId+"-import",title:"",markdown:"  <p>remote</p>\r\n",baseMarkdown:"ancestor\r\n",contentHash:"remote",updatedAt:500,modifiedBy:"phone"};
    await repo.applyRemote(remote);expect((await repo.get(remote.noteId))!).toEqual(remote);
    await repo.save({noteId:remote.noteId,title:"",markdown:"LOCAL\nmiddle\nlast"});
    const local=(await repo.get(remote.noteId))!;
    await repo.applyRemote({...remote,markdown:"REMOTE\nmiddle\nlast",contentHash:"new-remote",updatedAt:600});
    expect((await repo.get(remote.noteId))!).toEqual(local);
    const [c]=await db.query("SELECT * FROM note_merge_conflicts");
    expect(c.base_markdown).toBe(local.baseMarkdown);expect(c.local_markdown).toBe(local.markdown);expect(c.remote_markdown).toBe("REMOTE\nmiddle\nlast");
  });
});


test("real user vocabulary sample derives its numbered first three words on save and merge",async()=>{
 const sample=titleVectors.find(v=>v.name==='user-sample-vocab')!;
 expect(sample.expected).toBe('1. republic 2');
 const {repo,db}=repository();await repo.initialize();
 const saved=await repo.save({title:'',markdown:sample.plainText});
 console.log('USER-VOCAB PodJS save title='+JSON.stringify(saved.title));
 expect(saved.title).toBe(sample.expected);
 expect(saved.markdown).toBe(sample.plainText);expect(saved.baseMarkdown).toBe(sample.plainText);
 expect(saved.plainText.split('\n')[0]).toBe(sample.plainText.split('\n')[0]!.replace(/^1\. /,'').trimEnd());
 const html='<p>'+sample.plainText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n/g,'<br>')+'</p>';
 const rich=await repo.save({title:'',markdown:html});
 console.log('USER-VOCAB PodJS HTML save title='+JSON.stringify(rich.title));
 expect(rich.title).toBe(sample.expected);expect(rich.markdown).toBe(html);expect(rich.baseMarkdown).toBe(html);
 const baseBody=sample.plainText.replace('1. republic','base republic');
 const base=await repo.save({title:'base',markdown:baseBody});
 await repo.save({noteId:base.noteId,title:'',markdown:sample.plainText});
 await db.execute('UPDATE memo_notes SET title=? WHERE note_id=?',['',base.noteId]);
 await repo.applyRemote({...base,title:'',markdown:baseBody+'\nremote tail',contentHash:'remote-sample-hash',updatedAt:500,modifiedBy:'phone'});
 const merged=(await repo.get(base.noteId))!;
 console.log('USER-VOCAB PodJS merge title='+JSON.stringify(merged.title));
 expect(merged.title).toBe(sample.expected);expect(merged.markdown).toBe(sample.plainText+'\nremote tail');expect(merged.baseMarkdown).toBe(baseBody);
});

test("list summaries bound the body excerpt without changing full detail reads",async()=>{
 const {repo}=repository();
 await repo.initialize();
 const markdown="山中备忘录。".repeat(3334).slice(0,20000);
 const first=await repo.save({title:"长备忘录",markdown});
 await repo.save({title:"新备忘录",markdown:"短正文"});
 await repo.setPinned(first.noteId,true);
 const [summary]=await repo.listSummaries();
 const detail=await repo.get(first.noteId);
 expect(summary).toEqual({noteId:first.noteId,title:first.title,pinned:true,plainText:markdown.slice(0,120),updatedAt:detail!.updatedAt});
 expect(detail?.markdown).toBe(markdown);
});

test("summary ignores more than 512 characters of leading blank lines",async()=>{
 const {repo}=repository();
 await repo.initialize();
 await repo.save({title:"标题",markdown:"标题\n"+"\n".repeat(800)+"正文甲\n"+"\n".repeat(800)+"正文乙"});
 expect((await repo.listSummaries())[0]?.plainText).toBe("正文甲 正文乙");
});

test("bounded summaries preserve the legacy preview byte for byte, including NUL",async()=>{
 const {repo}=repository();
 await repo.initialize();
 const bodies=[
  "标题\nA&#0;B 结尾",
  "标题\n第一段   保留\n第二段",
  "标题\n"+("字"+" ".repeat(510)).repeat(7)+"重要正文",
  "标题\n"+'甲'+'😀'.repeat(121),
  "标题\n"+" ".repeat(1015)+"𠀀结尾",
 ];
 const expected=new Map<string,string>();
 for(const markdown of bodies){
  const note=await repo.save({title:"标题",markdown});
  const lines=note.plainText.split("\n").map(line=>line.trim()).filter(Boolean);
  if(lines[0]===note.title.trim())lines.shift();
  expected.set(note.noteId,lines.join(" ").slice(0,120));
 }
 const summaries=await repo.listSummaries();
 expect(summaries).toHaveLength(bodies.length);
 for(const {noteId,plainText} of summaries)expect(plainText).toBe(expected.get(noteId)!);
});

describe("phone editor snapshots",()=>{
  const rich=(html:string,id:string)=>`<div data-watchrss-editor-block-v2="H4sIAAAAAAAA_${id}" style="white-space:pre-wrap">${html}</div>`;
  test("mixed drafts show readable protected blocks, preserve duplicate lines and map the caret",async()=>{
    const {repo}=repository();await repo.initialize();
    const first=rich('<p><strong>相同</strong>&amp;正文<img src="assets/original"/></p>',"a");
    const second=rich('<b>相同&amp;正文</b><img src="assets/original"/>',"b");
    const body=['前文',first,'普通行',second,'尾部'].join('\n');
    const initial=await repo.save({title:'标题',markdown:body});
    const draft=new NoteDraftAutosave(repo,initial);
    const visible=draft.markdown;
    expect(visible).not.toContain("data-watchrss-editor");
    expect(visible).not.toContain("H4sI");
    expect(visible).toContain("相同&正文");
    expect(draft.editorOffset(body.indexOf('尾部'))).toBe(visible.indexOf('尾部'));
    expect(draft.editorOffset(body.indexOf('正文'))).toBe(visible.indexOf('正文'));
    expect(await draft.flush()).toEqual(initial);
    draft.setTitle("新标题");
    expect((await draft.flush())!.markdown).toBe(body);
    for(const changed of [visible.replace('相同','改坏'),visible.replace('前文\n','前文'),visible.replace('\n普通行','普通行'),body,visible+'\n'+visible]){
      expect(draft.setMarkdown(changed)).toBe(false);
      expect(draft.markdown).toBe(visible);
    }
    expect(draft.setMarkdown(visible.replace('普通行','添加\n一行'))).toBe(true);
    expect((await draft.flush())!.markdown).toBe(body.replace('普通行','添加\n一行'));
    draft.setMarkdown(visible);
    expect((await draft.flush())!.markdown).toBe(body);
  });
  test("legacy multiline snapshots and incomplete unknown blocks cannot leak into drafts",async()=>{
    const {repo}=repository();await repo.initialize();
    for(const markdown of ['<div data-watchrss-editor-v1="H4sIAAA"><p>旧文</p>\n<p>第二行</p></div>', '<div data-watchrss-editor-block-v7="H4sIAAA', '<div data-watchrss-editor-block-v2="H4sIAAA\nH4sIAAA']){
      const initial=await repo.save({title:'标题',markdown});
      const draft=new NoteDraftAutosave(repo,initial);
      expect(draft.markdown).not.toContain('H4sI');
      expect(draft.setMarkdown('替换')).toBe(false);
      draft.setTitle('只改标题');
      expect((await draft.flush())!.markdown).toBe(markdown);
    }
  });
  test("concurrent phone edits never get overwritten by title or body autosave",async()=>{
    const {repo}=repository();await repo.initialize();
    const initial=await repo.save({title:'旧标题',markdown:rich('正文','old')});
    const draft=new NoteDraftAutosave(repo,initial);
    draft.setTitle('本机标题');
    const peer=await repo.save({noteId:initial.noteId,markdown:rich('正文','new')});
    await expect(draft.flush()).rejects.toThrow('已更新');
    expect(await repo.get(initial.noteId)).toEqual(peer);
  });
});

test("a remote edit arriving between draft read and write wins atomically",async()=>{
  const {repo,db}=repository();await repo.initialize();
  const initial=await repo.save({title:"原题",markdown:"普通文字"});
  const draft=new NoteDraftAutosave(repo,initial);
  draft.setMarkdown('未提交的修改');
  const execute=db.execute.bind(db);
  const peer='<div data-watchrss-editor-block-v2="H4sIAAAA">云端新版</div>';
  db.execute=async(sql,params)=>{
    if(sql.startsWith("UPDATE memo_notes SET title=")){
      await execute("UPDATE memo_notes SET markdown=? WHERE note_id=?",[peer,initial.noteId]);
    }
    await execute(sql,params);
  };
  await expect(draft.flush()).rejects.toThrow('已更新');
  expect(draft.markdown).toBe('未提交的修改');
  expect((await repo.get(initial.noteId))!.markdown).toBe(peer);
});
