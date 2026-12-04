import {createContext,createEffect,createSignal,onCleanup,untrack,useContext} from 'solid-js';
import {createRasterPager,type RasterPagerRegion} from '@podjs/framework/text';

type Direction=1|-1;
export type ChapterRing=NonNullable<RasterPagerRegion["ring"]>&{chapter?:{
  id:string;previous?:string;next?:string;first?:number;last?:number;
}};
type ChapterRegion=RasterPagerRegion&{ring?:ChapterRing};
interface PageInput {
  active:()=>boolean;
  region:()=>ChapterRegion|undefined;
  turn:(direction:Direction,composited?:boolean,input?:number)=>void;
  hold?:(y:number)=>void;
}
type Register=(page:PageInput)=>void;
export const ReaderRasterInput=createContext<Register>();

// Keep a contact attached to the reader while a pre-mounted chapter replaces
// its predecessor. During promotion, release goes to the chapter's input queue.
export function createReaderRasterInput(crossingTarget:()=>string|undefined,currentArticle:()=>string|undefined,
  collect:(direction:Direction)=>void,turnCurrent:(direction:Direction)=>void):Register {
  const [page,setPage]=createSignal<PageInput>();
  const [mounted,setMounted]=createSignal<readonly PageInput[]>([]);
  let last:RasterPagerRegion|undefined,receiving:string|undefined;
  createRasterPager(()=>{
    const target=crossingTarget();
    if(target)receiving=target;
    const region=target?undefined:page()?.region();
    if(region){
      receiving=undefined;
      const ring=region.ring,chapter=ring?.chapter;
      if(!ring||!chapter){last=region;return region;}
      const buffers=[...ring.buffers];
      for(const candidate of mounted()){
        if(candidate===page())continue;
        const staged=candidate.region()?.ring,peer=staged?.chapter;
        if(!staged||!peer)continue;
        const forward=chapter.next===peer.id&&chapter.last!==undefined&&peer.first!==undefined;
        const reverse=chapter.previous===peer.id&&chapter.first!==undefined&&peer.last!==undefined;
        if(!forward&&!reverse)continue;
        const boundary=forward?chapter.last!:chapter.first!;
        for(let i=0;i<buffers.length;i++){
          const distance=ring.center+i-4-boundary;
          if(forward?distance<=0:distance>=0)continue;
          const pos=forward?peer.first!+distance-1:peer.last!+distance+1;
          buffers[i]=staged.buffers[pos-staged.center+4]??0;
        }
      }
      last={...region,ring:{...ring,buffers}};return last;
    }
    if(last&&receiving&&(target||currentArticle()===receiving))
      return {...last,canHold:false};
    receiving=undefined;
    return undefined;
  },(direction,composited,input)=>{
    if(crossingTarget())collect(direction);
    else {
      const active=untrack(page);
      if(active?.active())active.turn(direction,composited,input);
      else if(receiving&&currentArticle()===receiving)turnCurrent(direction);
    }
  },y=>untrack(page)?.hold?.(y));
  return target=>{
    setMounted(list=>[...list,target]);
    onCleanup(()=>setMounted(list=>list.filter(item=>item!==target)));
    createEffect(()=>{
      if(target.active())setPage(target);
      else if(untrack(page)===target)setPage(undefined);
    });
    onCleanup(()=>{if(untrack(page)===target)setPage(undefined);});
  };
}

export function registerReaderRasterInput(active:PageInput['active'],region:PageInput['region'],turn:PageInput['turn'],hold?:PageInput['hold']){
  const register=useContext(ReaderRasterInput);
  if(register){
    // Read branch-owned accessors only from their own live component. A
    // retiring route may already have invalidated its Solid Show accessor.
    const [snapshot,setSnapshot]=createSignal<ChapterRegion>();
    const [live,setLive]=createSignal(false);
    createEffect(()=>{setLive(active());setSnapshot(region());});
    onCleanup(()=>{setLive(false);setSnapshot(undefined);});
    register({active:live,region:snapshot,turn,hold});
  }
  else createRasterPager(()=>active()?region():undefined,turn,hold);
}
