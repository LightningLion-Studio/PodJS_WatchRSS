import {expect,test,mock} from 'bun:test';
import * as solid from 'solid-js';
import {createRoot,createSignal,createRenderEffect,onCleanup,type JSX} from 'solid-js';
import {installHost,type Host} from '@pocketjs/framework/host';
import type {NodeMirror} from '@pocketjs/framework/renderer';
// The production bundle shares one Solid owner graph between the app and renderer.
mock.module(Bun.resolveSync('solid-js',Bun.resolveSync('@pocketjs/framework/renderer',import.meta.dir)),()=>solid);
const {createElement,insertNode,detachNode,rootMirror,nativeTreeResourceCounts,runSweep}=await import('@pocketjs/framework/renderer');
import {focusNode,getFocused} from '@pocketjs/framework/input';
import {dispatchMemoryPressure} from '@podjs/framework/memory';
const {readerHeaderView}=await import('../src/ui/reader-header-view');

test('header views detach from focus, react while retained and release on trim or screen disposal',()=>{
 (globalThis as {pod?:unknown}).pod={memoryBudgetBytes:()=>256e6};
 let next=10,disposed=0;
 const destroyed:number[]=[];
 installHost({ops:{createNode:()=>++next,destroyNode:(id:number)=>destroyed.push(id),
   insertBefore(){},removeChild(){},setFocus(){},setActive(){}}} as unknown as Host);
 const [label,setLabel]=createSignal('initial');
 let current='',view!:()=>JSX.Element,close!:()=>void;
 const prior=nativeTreeResourceCounts();
 createRoot(dispose=>{
  close=dispose;
  view=readerHeaderView(()=>{
   const button=createElement('view');
   createRenderEffect(()=>{current=label();});
   button.focusable=true;
   onCleanup(()=>disposed++);
   return button as unknown as JSX.Element;
  });
 });
 function attach(){
  let button!:NodeMirror,done!:()=>void;
  createRoot(dispose=>{
   done=dispose;
   button=view() as unknown as NodeMirror;
   insertNode(rootMirror,button);
  });
  return {button,detach(){done();detachNode(rootMirror,button);runSweep();}};
 }
 const first=attach();
 focusNode(first.button);expect(getFocused()).toBe(first.button);
 first.detach();
 expect(getFocused()).not.toBe(first.button);
 expect(rootMirror.children).toHaveLength(0);
 expect(destroyed).toEqual([]);
 setLabel('updated');expect(current).toBe('updated');
 const second=attach();expect(second.button).toBe(first.button);
 const duplicate=attach();expect(duplicate.button).not.toBe(second.button);
 duplicate.detach();
 expect(destroyed).toEqual([duplicate.button.id]);
 dispatchMemoryPressure({t:'memory.pressure',level:2});
 expect(destroyed).not.toContain(second.button.id);
 second.detach();expect(destroyed).toContain(second.button.id);
 dispatchMemoryPressure({t:'memory.pressure',level:0});
 const third=attach();expect(third.button).not.toBe(first.button);
 third.detach();
 dispatchMemoryPressure({t:'memory.pressure',level:1});runSweep();
 expect(destroyed).toContain(third.button.id);
 dispatchMemoryPressure({t:'memory.pressure',level:0});
 for(let i=0;i<160;i++)attach().detach();
 expect(nativeTreeResourceCounts().retained).toBe(prior.retained+1);
 close();runSweep();
 expect(nativeTreeResourceCounts()).toEqual(prior);
 expect(destroyed).toHaveLength(4);
 expect(disposed).toBe(4);
});

test('a conditional header keeps only one detached native tree across visibility changes',async()=>{
 const {Show,createComponent}=await import('solid-js');
 const {insert}=await import('@pocketjs/framework/renderer');
 const prior=nativeTreeResourceCounts(),destroyed:number[]=[];
 let id=20;
 installHost({ops:{createNode:()=>++id,destroyNode:(id:number)=>destroyed.push(id),
   insertBefore(){},removeChild(){},setFocus(){}}} as unknown as Host);
 const [shown,show]=createSignal(true);
 let close!:()=>void;
 const row=createElement('view');
 insertNode(rootMirror,row);
 createRoot(dispose=>{
  close=dispose;
  const view=readerHeaderView(()=>createElement('view') as unknown as JSX.Element);
  const content=createComponent(Show,{get when(){return shown();},keyed:true as const,children:(active:unknown)=>active?view():null});
  insert(row,content as unknown as NodeMirror);
 });
 const first=row.children[0]!;
 expect(first).toBeDefined();
 for(let i=0;i<100;i++){
  show(false);runSweep();expect(row.children).toHaveLength(0);
  expect(destroyed).toHaveLength(0);
  show(true);runSweep();expect(row.children[0]).toBe(first);
 }
 show(false);runSweep();close();detachNode(rootMirror,row);runSweep();
 expect(destroyed.sort()).toEqual([row.id,first.id].sort());
 expect(nativeTreeResourceCounts()).toEqual(prior);
});
