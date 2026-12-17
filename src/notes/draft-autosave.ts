import {DraftAutosave,type AutosaveState} from '@podjs/framework/editing';
import {editorBlocks,protectedMessage} from './editor-blocks';
import type {MemoNote} from './types';
export type NoteDraftSaveState=AutosaveState;
type NoteStore=Pick<{save(input:{noteId?:string;title?:string;markdown:string;expected?:MemoNote}):Promise<MemoNote>},'save'>;
type Draft={title:string;markdown:string};
type SavedDraft={note:MemoNote|null;draft:Draft};
const isBlank=({title,markdown}:Draft)=>!title.trim()&&!markdown.trim();
const draftOf=(note:MemoNote|null):Draft=>({title:note?.title??'',markdown:note?.markdown??''});
/** WatchRSS fields, newline normalization and note identity stay at this boundary. */
export class NoteDraftAutosave {
 private readonly blocks:ReturnType<typeof editorBlocks>;
 private readonly autosave:DraftAutosave<Draft,SavedDraft>;
 constructor(store:NoteStore,initial:MemoNote|null,onState?:(state:NoteDraftSaveState)=>void,onSaved?:(note:MemoNote)=>void,onError?:(error:unknown)=>void,delayMs=600,now=Date.now){
  const initialDraft=draftOf(initial);
  this.blocks=editorBlocks(initialDraft.markdown);
  if(this.blocks)initialDraft.markdown=this.blocks.text;
  this.autosave=new DraftAutosave<Draft,SavedDraft>({initial:initialDraft,saved:initial&&{note:initial,draft:initialDraft},
   // The repository derives a display title for a blank title field. Track
   // the submitted draft separately so that a derived title stays saved.
   // A blank draft still needs an acknowledged snapshot to settle flush.
   // Keep the last persisted note when both editable fields are blank.
   save:async (draft,previous)=>{
    const markdown=this.blocks?this.blocks.restore(draft.markdown):draft.markdown;
    if(markdown===null)throw Error(protectedMessage);
    const expected=previous?.note;
    const note=isBlank(draft)?expected??null:await store.save({noteId:expected?.noteId,title:draft.title,markdown,...(expected?{expected}:{})});
    return {note,draft};
   },
   valueOf:saved=>saved.draft,
   equal:(a,b)=>a.title===b.title&&a.markdown===b.markdown,isEmpty:()=>false,
   onState:state=>onState?.(this.displayState(state)),
   onSaved:saved=>{if(saved.note&&!isBlank(saved.draft))onSaved?.(saved.note);},onError,delayMs,now});
 }
 get title(){return this.autosave.value.title;}
 set title(value:string){this.autosave.value={...this.autosave.value,title:value};}
 get markdown(){return this.autosave.value.markdown;}
 set markdown(value:string){this.autosave.value={...this.autosave.value,markdown:value};}
 get note(){return this.autosave.saved?.note??null;}
 set note(value:MemoNote|null){this.autosave.saved=value&&{note:value,draft:draftOf(value)};}
 private displayState(state:NoteDraftSaveState):NoteDraftSaveState{return !this.note&&isBlank(this.autosave.value)?"empty":state;}
 get state(){return this.displayState(this.autosave.state);}
 set state(value:NoteDraftSaveState){this.autosave.state=value;}
 setTitle(value:string){this.autosave.setValue({...this.autosave.value,title:value});}
 get protectedBody(){return !!this.blocks?.protectedBody;}
 editorOffset(index:number){return this.blocks?.editorOffset(index)??index;}
 setMarkdown(value:string){
  const markdown=value.replace(/\r\n?/g,'\n');
  if(this.blocks&&!this.blocks.accepts(markdown))return false;
  this.autosave.setValue({...this.autosave.value,markdown});
  return true;
 }
 tick(){this.autosave.tick();}
 async flush(){return (await this.autosave.flush())?.note??null;}
 dispose(){this.autosave.dispose();}
}
