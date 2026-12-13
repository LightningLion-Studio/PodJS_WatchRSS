import {sha256Hex} from '@podjs/framework/crypto';
import {cidPattern,utf8} from './crypto';
import type {V2MetadataRow} from './business-model';
import type {ConflictSet} from '../sync-v2/note-conflict-set';

const digest = (row: V2MetadataRow) => sha256Hex(utf8(String(row.value.markdown ?? '')));
const summary = (row: V2MetadataRow) => !row.deleted && !row.value.markdown &&
  cidPattern.test(String(row.value.contentHash)) && row.value.contentHash!==digest(row);

// A journal timestamp is not evidence that the local editor saw that change.
// Use explicit ancestry, otherwise preserve the fork like a V2 conflict.
export function adoptionNote(local: V2MetadataRow, saved: V2MetadataRow): V2MetadataRow {
  const newer = Number(saved.value.updatedAt)>Number(local.value.updatedAt) ? saved : local;
  const left = digest(local), right = digest(saved);
  let main = newer;
  const records = [local,saved].flatMap(row=>(row.value.noteConflicts as ConflictSet | undefined)?.records ?? []);
  if (local.deleted || saved.deleted) main = local.deleted ? local : saved;
  else if (summary(local) !== summary(saved)) main = summary(local) ? saved : local;
  else if (left!==right) main = saved.value.baseContentHash===left ? saved : local;
  const other = main===local ? saved : local;
  if (!other.deleted && !summary(other) && (main.deleted || left!==right) &&
      main.value.baseContentHash!==digest(other)) {
    const branch = String(other.value.markdown ?? '');
    // Only the branch text is consumed by businessIntents. The synthetic
    // entry is never persisted to the V2 conflict journal.
    records.push({noteId:main.id,conflictId:'',createdAt:0,resolvedAt:0,baseMarkdown:'',
      remoteDeviceId:'',localMarkdown:branch,remoteMarkdown:branch});
  }
  return {...main,value:{...main.value,noteConflicts:{version:1,records}}};
}

// Each register advances independently. A newer read cannot erase a saved
// favorite, and a newer favorite cannot rewind the chapter position.
export function adoptionReading(local: V2MetadataRow, saved: V2MetadataRow): V2MetadataRow {
  const a=local.value,b=saved.value,value={...b,...a};
  for (const [clock,fields] of [
    ['readingPositionChangedAt',['isRead','readingProgress','readingProgressMicros','readingPositionBytes',
      'readingPositionContentHash','sourceDeviceId']],
    ...['favorite','watchLater','independent'].map(prefix=>[prefix+'ChangedAt',
      ['Saved','SortOrder','SourceDeviceId'].map(suffix=>prefix+suffix)] as const),
  ] as const) {
    const winner = (Number(b[clock])||0)>(Number(a[clock])||0) || (!Object.hasOwn(a,clock) && Object.hasOwn(b,clock)) ? b : a;
    if (!Object.hasOwn(winner,clock)) continue;
    value[clock]=winner[clock];
    for (const field of fields) {
      if (Object.hasOwn(winner,field)) value[field]=winner[field];
      else delete value[field];
    }
  }
  return {...local,value};
}
