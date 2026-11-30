import {canonical} from './crypto';

type Stamp = {hlc: string; v: 0 | 1};
type ProgressStamps = Partial<Record<'read' | 'starred' | 'deleted', Stamp>>;
export interface BookProgress {
  bookId: string;
  cursorHlc: string;
  currentOrdinal: number;
  currentOffsetBytes: number;
  currentProgressMicros: number;
  readMaxOrdinal: number;
  readMaxHlc: string;
  unreadExceptions: number[];
  extraRead: number[];
  starredOrdinals: number[];
  deletedOrdinals: number[];
  ordinalStamps: Record<string, ProgressStamps>;
}
const order = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
const sortNumbers = (items: Iterable<number>) => [...new Set(items)].sort((a, b) => a - b);
function lww<T>(x: T, y: T, xHlc: string, yHlc: string): T {
  const compare = order(xHlc, yHlc);
  return compare ? compare > 0 ? x : y : canonical(x) >= canonical(y) ? x : y;
}
function vote(x?: Stamp, y?: Stamp): Stamp | undefined {
  if (!x || !y) return x ?? y;
  return x.hlc === y.hlc ? x.v >= y.v ? x : y : x.hlc > y.hlc ? x : y;
}
function readVote(state: BookProgress, ordinal: number): Stamp | undefined {
  return state.ordinalStamps[ordinal]?.read ??
    (ordinal <= state.readMaxOrdinal ? {hlc: state.readMaxHlc, v: 1} : undefined);
}

export function mergeBookProgress(local: BookProgress, remote: BookProgress): BookProgress {
  const winner = lww(local, remote, local.cursorHlc, remote.cursorHlc);
  const readMaxHlc = local.readMaxHlc >= remote.readMaxHlc ? local.readMaxHlc : remote.readMaxHlc;
  let readMaxOrdinal = Math.max(local.readMaxOrdinal, remote.readMaxOrdinal);
  const ordinals = sortNumbers([local, remote].flatMap(state => [
    ...state.unreadExceptions, ...state.extraRead, ...state.starredOrdinals, ...state.deletedOrdinals,
    ...Object.keys(state.ordinalStamps).map(Number)]));
  const unreadExceptions: number[] = [], extraRead = new Set<number>();
  const starredOrdinals: number[] = [], deletedOrdinals: number[] = [];
  const ordinalStamps: Record<string, ProgressStamps> = Object.create(null);
  for (const ordinal of ordinals) {
    const read = vote(readVote(local, ordinal), readVote(remote, ordinal));
    const fields: ProgressStamps = {};
    if (ordinal <= readMaxOrdinal && read?.v === 0) {
      unreadExceptions.push(ordinal);
      fields.read = read;
    }
    if (ordinal > readMaxOrdinal && read?.v === 1) {
      extraRead.add(ordinal);
      fields.read = read;
    }
    for (const [field, target] of [['starred', starredOrdinals], ['deleted', deletedOrdinals]] as const) {
      const selected = vote(local.ordinalStamps[ordinal]?.[field], remote.ordinalStamps[ordinal]?.[field]);
      if (!selected) continue;
      if (selected.v === 1) target.push(ordinal);
      fields[field] = selected;
    }
    if (Object.keys(fields).length) ordinalStamps[ordinal] = fields;
  }
  function absorb(ordinal: number) {
    extraRead.delete(ordinal);
    const fields = ordinalStamps[ordinal];
    delete fields.read;
    if (!Object.keys(fields).length) delete ordinalStamps[ordinal];
  }
  // Frozen normalization may absorb a newer stamp. Do not regroup merges across conflicts.
  while (extraRead.has(readMaxOrdinal + 1)) absorb(++readMaxOrdinal);
  if (extraRead.size > 2048) {
    const nextFloor = [...extraRead][extraRead.size - 2049];
    const maxNewHoles = 2048 - unreadExceptions.length;
    if (nextFloor - readMaxOrdinal - (extraRead.size - 2048) > maxNewHoles) throw Error('client_progress_exception_limit');
    for (let ordinal = readMaxOrdinal + 1; ordinal <= nextFloor; ordinal++) {
      if (extraRead.has(ordinal)) absorb(ordinal);
      else {
        unreadExceptions.push(ordinal);
        (ordinalStamps[ordinal] ??= {}).read = {hlc: readMaxHlc, v: 0};
      }
    }
    readMaxOrdinal = nextFloor;
  }
  if ([unreadExceptions, starredOrdinals, deletedOrdinals].some(set => set.length > 2048))
    throw Error('client_progress_exception_limit');
  for (const field of ['starred', 'deleted'] as const) {
    const old = ordinals.filter(id => ordinalStamps[id]?.[field]?.v === 0)
      .sort((a, b) => order(ordinalStamps[b][field]!.hlc, ordinalStamps[a][field]!.hlc) || b - a).slice(256);
    for (const id of old) {
      delete ordinalStamps[id][field];
      if (!Object.keys(ordinalStamps[id]).length) delete ordinalStamps[id];
    }
  }
  return {...winner, readMaxHlc, readMaxOrdinal, unreadExceptions, extraRead: [...extraRead],
    starredOrdinals, deletedOrdinals, ordinalStamps};
}

export function compressReadState(chapterCount: number, readOrdinals: Iterable<number>, starred: number[]) {
  if (!Number.isInteger(chapterCount) || chapterCount < 0 || chapterCount > 100000) throw Error('invalid_chapter_count');
  const read = sortNumbers(readOrdinals).filter(n => Number.isInteger(n) && n >= 1 && n <= chapterCount);
  let contiguous = 0;
  while (read[contiguous] === contiguous + 1) contiguous++;
  const firstExtra = Math.max(contiguous, read.length - 2048);
  const readMaxOrdinal = read[firstExtra - 1] ?? 0;
  if (readMaxOrdinal - firstExtra > 2048) throw Error('client_progress_exception_limit');
  const unreadExceptions: number[] = [];
  for (let entry = 0, ordinal = 1; ordinal <= readMaxOrdinal; ordinal++) {
    if (read[entry] === ordinal) entry++;
    else unreadExceptions.push(ordinal);
  }
  return {readMaxOrdinal, unreadExceptions, extraRead: read.slice(firstExtra), starredOrdinals: sortNumbers(starred)};
}

export interface ChannelCursor {
  channelId: string;
  readCursorTimeMs: number;
  readCursorHlc: string;
  unreadExceptionItemIds: string[];
  extraReadItemIds: string[];
  itemStamps: Record<string, {read: Stamp}>;
}
export function mergeChannelCursor(local: ChannelCursor, remote: ChannelCursor, times: Readonly<Record<string, number>>, preserveDetached = false): ChannelCursor {
  const winner = lww(local, remote, local.readCursorHlc, remote.readCursorHlc);
  let readCursorTimeMs = winner.readCursorTimeMs;
  const current = (side: ChannelCursor, id: string, time: number): Stamp =>
    (Object.hasOwn(side.itemStamps, id) ? side.itemStamps[id].read : undefined) ??
    {hlc: side.readCursorHlc, v: time <= side.readCursorTimeMs ? 1 : 0};
  const detached = new Set([local,remote].flatMap(side => [
    ...side.extraReadItemIds,...side.unreadExceptionItemIds,...Object.keys(side.itemStamps),
  ]).filter(id => !Object.hasOwn(times,id) || times[id] === 0));
  if (!preserveDetached && [...detached].some(id => !Object.hasOwn(times,id))) throw Error('client_cursor_item_time_unavailable');
  const votes = Object.entries(times).filter(([id]) => !preserveDetached || !detached.has(id)).map(([id, time]) => ({id, time, read: vote(current(local, id, time), current(remote, id, time))!}))
    .sort((a, b) => a.time - b.time || order(a.id, b.id));
  const beyond = votes.filter(item => item.time > readCursorTimeMs && item.read.v === 1);
  if (beyond.length > 256) readCursorTimeMs = beyond[beyond.length - 257].time;
  const unreadExceptionItemIds: string[] = [], extraReadItemIds: string[] = [];
  const itemStamps: ChannelCursor['itemStamps'] = Object.create(null);
  for (const {id, read, time} of votes) {
    if ((time <= readCursorTimeMs) === (read.v === 1)) continue;
    (time <= readCursorTimeMs ? unreadExceptionItemIds : extraReadItemIds).push(id);
    itemStamps[id] = {read};
  }
  if (preserveDetached) for (const id of detached) {
    const read = vote(local.itemStamps[id]?.read, remote.itemStamps[id]?.read);
    const set = read?.v === 1 ? extraReadItemIds : unreadExceptionItemIds;
    if (read) {
      set.push(id);
      itemStamps[id] = {read};
    }
  }
  if (unreadExceptionItemIds.length > 256 || extraReadItemIds.length > 256) throw Error('client_cursor_exception_limit');
  return {...winner, readCursorTimeMs, unreadExceptionItemIds: unreadExceptionItemIds.sort(),
    extraReadItemIds: extraReadItemIds.sort(), itemStamps};
}

export type Note = {noteId: string; contentSha256: string; deleted?: boolean; conflictOfNoteId?: string};
export function mergeNote<T extends Note>(local: T, remote: T, localHlc: string, remoteHlc: string, copyId: string) {
  if (local.contentSha256 === remote.contentSha256) {
    return {original: lww(local, remote, localHlc, remoteHlc), copy: null};
  }
  return {original: remote, copy: {...local, noteId: copyId, conflictOfNoteId: local.noteId}};
}
type Metadata = {deleted?: boolean};
type Book = Metadata & {bodyManifestCid: string | null; catalogCid: string | null; legacyBody: unknown; bodyFormat: string};
export function mergeMetadata<T extends Metadata>(local: T, remote: T, localHlc: string, remoteHlc: string) {
  if (!!local.deleted !== !!remote.deleted) return local.deleted ? local : remote;
  return lww(local, remote, localHlc, remoteHlc);
}
export function mergeBook<T extends Book>(local: T, remote: T, localHlc: string, remoteHlc: string): T {
  const winner = mergeMetadata(local, remote, localHlc, remoteHlc);
  if (winner.deleted || winner.bodyManifestCid) return winner;
  const body = winner === local ? remote : local;
  if (!body.bodyManifestCid) return winner;
  const {bodyManifestCid, catalogCid, legacyBody, bodyFormat} = body;
  return {...winner, bodyManifestCid, catalogCid, legacyBody, bodyFormat};
}
type Bookmark = {updatedHlc: string; highlights: {id: string}[]; deletedHighlightIds: string[]};
export function mergeBookmark<T extends Bookmark>(local: T, remote: T): T {
  const winner = lww(local, remote, local.updatedHlc, remote.updatedHlc);
  const other = winner === local ? remote : local;
  const deletions = new Set([...winner.deletedHighlightIds, ...other.deletedHighlightIds]);
  const highlights = [...new Map([...other.highlights, ...winner.highlights].map(h => [h.id, h])).values()]
    .filter(h => !deletions.has(h.id)).sort((a, b) => order(a.id, b.id));
  return {...winner, highlights, deletedHighlightIds: [...deletions].slice(0, 256)};
}
