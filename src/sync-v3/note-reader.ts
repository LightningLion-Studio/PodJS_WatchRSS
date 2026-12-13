import type {MemoNote} from '../notes/types';
import {missingMemoBody} from '../notes/body';
import {readNoteBody} from './note-body';
import type {WatchV3Runtime} from './watch-runtime';

type Reader = Pick<WatchV3Runtime,'context'|'api'|'store'>;
type Open = (download?: boolean) => Promise<Reader | undefined>;
let open: Open | undefined;
export function bindNoteReader(reader: Open) {
  open = reader;
  return () => { if (open === reader) open = undefined; };
}

// Only the normal business projection owns writes, including attachments,
// revision guards and receipts. A foreground read must never replace a draft.
export async function lookupNoteBody(note: MemoNote, active = open) {
  if (note.markdown || note.deleted || !active) return;
  const missing = missingMemoBody(note);
  if (!missing && (note.modifiedBy === 'podjs-watch' || note.contentHash !== note.baseContentHash)) return;
  const runtime = await active();
  if (!runtime) return;
  const {store,context,api} = runtime;
  const id = note.noteId, cursor = await store.cursor();
  if (!cursor) return;
  const row = await store.project('note',id);
  if (!row || row.envelope.deleted || await store.hasIntent('note',id) || await store.protectsLocal?.(cursor.libraryId,'note',id)) return;
  const p = row.payload;
  if (!p.contentCid || !p.contentBytes) return;
  if (missing) {
    if (note.contentHash && note.contentHash !== p.contentSha256) throw Error('client_note_body_unavailable');
  } else {
    // A prior title-only revision can still be visible while projection is
    // reading its successor. An applied revision needs an exact timestamp.
    const at = Math.max(Number(p.updatedAtMs ?? p.updatedAt) || 0, Number(row.envelope.hlc.slice(0,13)));
    const adopted = await store.adoption();
    if (adopted?.libraryId !== cursor.libraryId || note.updatedAt > at ||
        (await store.businessApplied(cursor.libraryId,row) && (p.markdown !== '' || note.updatedAt !== at))) return;
  }
  return async () => {
    if (await active(true) !== runtime) throw Error('cloud_account_busy');
    const body = await readNoteBody(context,api,cursor.libraryId,p);
    const current = await store.project('note',id);
    if (!body || current?.envelope.lastSeq !== row.envelope.lastSeq || current.payload.contentCid !== p.contentCid ||
        (await store.cursor())?.libraryId !== cursor.libraryId || await store.hasIntent('note',id) || await store.protectsLocal?.(cursor.libraryId,'note',id) ||
        await active() !== runtime) throw Error('client_note_body_unavailable');
    return body;
  };
}
