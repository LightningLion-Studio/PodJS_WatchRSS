import {createRoot,getOwner,onCleanup,type JSX} from 'solid-js';
import {release,retain,type NodeMirror} from '@pocketjs/framework/renderer';
import {memoryPressureLevel,onMemoryTrim} from '@podjs/framework/memory';

// The caller supplies one native View, never a fragment or a page shared by
// two positions. Solid still removes it from the live tree when out of view.
// Only its owner and native nodes survive the sweep for the next attachment.
export function readerHeaderView(render:()=>JSX.Element):()=>JSX.Element {
 const owner=getOwner();
 if(!owner||typeof retain!=='function'||typeof release!=='function')return render;
 type Held={view:JSX.Element;dispose:()=>void;attached:boolean};
 let held:Held|undefined,closed=false;
 const drop=()=>{const item=held;held=undefined;item?.dispose();};
 const remove=onMemoryTrim(20,level=>{if(level&&!held?.attached)drop();});
 onCleanup(()=>{closed=true;remove();drop();});
 return ()=>{
  if(closed||held?.attached||!getOwner()||memoryPressureLevel())return render();
  const item=held??=createRoot(dispose=>{
   try{
    const view=render(),node=view as unknown as NodeMirror;
    retain(node);
    onCleanup(()=>release(node));
    return {view,dispose,attached:false};
   }catch(error){dispose();throw error;}
  },owner);
  item.attached=true;
  onCleanup(()=>{
   item.attached=false;
   if(held===item&&memoryPressureLevel())drop();
  });
  return item.view;
 };
}
