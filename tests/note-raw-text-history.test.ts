import {expect,test} from "bun:test";
import {RawTextHistory} from "../src/notes/raw-text-history.ts";

test("nearby typed characters group; separated edits and undo/redo retain text",()=>{
  let now=0;
  const history=new RawTextHistory("",()=>now);
  history.record("一");now=100;history.record("一二");
  expect(history.undo()).toBe("");
  expect(history.redo()).toBe("一二");
  now=1000;history.record("一二三");
  expect(history.undo()).toBe("一二");
  expect(history.undo()).toBe("");
  history.record("新");
  expect(history.canRedo).toBe(false);
});

test("distant replacement and deletion have separate history steps",()=>{
  let now=0;
  const history=new RawTextHistory("abcdef",()=>now);
  history.record("xbcdef");now=50;history.record("xbcdey");
  expect(history.undo()).toBe("xbcdef");
  expect(history.undo()).toBe("abcdef");
  now=100;history.record("abcde");now=150;history.record("abcd");
  expect(history.undo()).toBe("abcdef");
});

test("long notes bound undo and redo snapshot payload",()=>{
  let now=0;
  const original="正文".repeat(10000);
  const history=new RawTextHistory(original,()=>now);
  for(let i=0;i<40;i++){now+=501;history.record(original+String(i));}
  let count=0;
  while(history.canUndo){history.undo();count++;}
  expect(count).toBe(26);
  while(history.canRedo)history.redo();
  expect(history.value).toBe(original+"39");
});

test("an oversized snapshot always retains the latest undo and redo",()=>{
  const body="长".repeat(600000);
  const history=new RawTextHistory(body);
  history.record(body+"末");
  expect(history.canUndo).toBe(true);
  expect(history.undo()).toBe(body);
  expect(history.canRedo).toBe(true);
  expect(history.redo()).toBe(body+"末");
});
