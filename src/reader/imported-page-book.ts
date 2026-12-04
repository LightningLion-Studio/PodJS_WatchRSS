import {type PageWorkSlices} from '@podjs/framework/progressive-pages';
import type {ImportedReaderDocument} from './imported-document';
import type {PageAnchor,PaginationOptions} from './pagination';
import type {BookPosition,BookViewport} from './progressive-book';
import {SourcePageBook} from './source-page-book';

const edgeAnchor=(index:number,end:boolean):PageAnchor=>({
 section:'body',blockIndex:index,sectionOffset:0,sourceStart:end?Infinity:0,character:end?Infinity:0,
});
interface ChunkBook {book:SourcePageBook;start:PageAnchor;end:PageAnchor}

/** Keep the source chunk containing the saved anchor and its immediate
 * neighbors. Loading a neighboring chunk leaves the current page mounted. */
export class ImportedPageBook {
 private readonly chunks=new Map<number,ChunkBook>();
 private loading=false;
 private error=false;
 private closed=false;
 private target?:PageAnchor;
 private input?:BookPosition;
 private warm=false;
 private direction:1|-1=1;
 private demand?:1|-1;

 constructor(private readonly document:ImportedReaderDocument,private readonly options:PaginationOptions&{slices?:PageWorkSlices;lookahead?:number},
   private readonly changed:()=>void,private readonly onError:(error:unknown)=>void){}

 private get last(){return this.document.handle.chunkCount-1;}
 private anchor(target:BookPosition):PageAnchor {
  if(!('progress' in target))return target;
  if(target===this.input&&this.target)return this.target;
  const saved=target.progress.importedAnchor;
  const chunk=Math.min(this.last,saved?.chunkIndex??0);
  const offset=saved?.charOffset??0;
  return {blockIndex:chunk,section:saved?.section??(saved?'body':'header'),sourceStart:offset,
   character:offset,sectionOffset:saved?.sectionOffset??0};
 }
 focus(target:BookPosition,_length:number,direction:1|-1,warm:boolean){
  this.target=this.anchor(target);this.input=target;
  this.direction=direction;this.warm=warm;
  this.prepare();
 }
 private readonly published=()=>{if(!this.closed){this.changed();this.prepare();}};
 private prepare(){
  const target=this.target;
  if(this.closed||!target||this.error)return;
  const index=target.blockIndex;
  for(const [key,chunk] of this.chunks)if(Math.abs(key-index)>1||!this.warm&&key!==index&&key!==index+(this.demand??0)){
   chunk.book.close();this.chunks.delete(key);
  }
  const current=this.chunks.get(index);
  if(!current){void this.load(index);return;}
  current.book.focus(target,0,this.direction,this.warm);
  if(this.demand)current.book.requestAdjacent(this.demand);
  else current.book.cancelAdjacent();
  const view=current.book.viewport(target,0,true);
  if(!view)return;
  for(const direction of [this.direction,this.direction===1?-1:1] as const){
   if(!this.warm&&direction!==this.demand)continue;
   const adjacent=index+direction;
   if(adjacent<0||adjacent>this.last)continue;
   // Prepare the next chunk before the reader reaches its last two pages.
   const crossing=direction<0?!current.book.hasPreviousWindow||view.index<2&&view.pages[0]!.anchor.sourceStart===0:
    view.atEnd||view.pages.length-view.index<=(this.options.lookahead??2)&&current.book.atFinalSourceWindow;
   if(!crossing)continue;
   const chunk=this.chunks.get(adjacent);
   if(!chunk){void this.load(adjacent);continue;}
   chunk.book.focus(direction<0?chunk.end:chunk.start,0,direction,this.warm);
  }
 }
 private async load(index:number){
  if(this.loading||this.chunks.has(index))return;
  this.loading=true;
  try{
   await this.document.ensurePage(index);
   if(this.closed)return;
   const text=this.document.text(index);
   if(text===undefined)throw Error('导入正文未载入');
   const book=new SourcePageBook({type:'text',style:'body',text},{
    ...this.options,unloaded:undefined,header:index===0?this.options.header:undefined,footer:index===this.last?this.options.footer:undefined,
   },this.published,this.onError,index);
   this.chunks.set(index,{book,start:edgeAnchor(index,false),end:edgeAnchor(index,true)});
  }catch(error){
   if(!this.closed){this.error=true;this.onError(error);}
  }finally{
   this.loading=false;this.published();
  }
 }
 viewport(position:BookPosition,_length:number,neighbors=true):BookViewport|undefined {
  const target=this.anchor(position),chunk=this.chunks.get(target.blockIndex);
  const center=chunk?.book.viewport(target,0,neighbors);
  if(!center||!chunk)return;
  const {index,pages,atEnd}=center;
  const previous=this.chunks.get(target.blockIndex-1),next=this.chunks.get(target.blockIndex+1);
  const prior=neighbors||this.demand===-1?previous?.book.viewport(previous.end,0,true):undefined;
  const later=neighbors||this.demand===1?next?.book.viewport(next.start,0,true):undefined;
  const before=prior&&pages[0]!.anchor.sourceStart===0&&index<2?prior.pages.slice(0,prior.index+1).slice(index-2):[];
  const remaining=pages.length-index-1;
  const after=later&&chunk.book.atFinalSourceWindow&&remaining<(this.options.lookahead??2)?later.pages.slice(later.index,later.index+(this.options.lookahead??2)-remaining):[];
  return {pages:[...before,...pages,...after],index:before.length+index,atEnd:atEnd&&target.blockIndex===this.last};
 }
 get totalPages(){return undefined;}
 get layoutFailed(){return this.error||this.current?.layoutFailed===true;}
 get hasPreviousWindow(){return (this.target?.blockIndex??0)>0||this.current?.hasPreviousWindow===true;}
 private get current(){return this.target?this.chunks.get(this.target.blockIndex)?.book:undefined;}
 requestAdjacent(direction:1|-1){this.demand=direction;this.prepare();}
 cancelAdjacent(){this.demand=undefined;this.current?.cancelAdjacent();}
 retry(){this.error=false;this.current?.retry();this.prepare();}
 close(){this.closed=true;for(const chunk of this.chunks.values())chunk.book.close();this.chunks.clear();}
}
