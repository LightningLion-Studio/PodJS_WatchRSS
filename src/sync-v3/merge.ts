import {canonical} from './crypto';

type Stamp = {hlc: string; v: 0 | 1};
type ProgressStamps = Partial<Record<'read' | 'starred' | 'deleted', Stamp>>;
export type ReadRange = [number, number];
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
  readRanges?: ReadRange[];
  starredOrdinals: number[];
  deletedOrdinals: number[];
  ordinalStamps: Record<string, ProgressStamps>;
}
const order = (x: string, y: string) => x < y ? -1 : x > y ? 1 : 0;
const sortNumbers = (items: Iterable<number>) => [...new Set(items)].sort((a, b) => a - b);
export function normalizeReadRanges(ranges: Iterable<ReadRange>): ReadRange[] {
  const valid: ReadRange[] = [];
  for (const item of ranges) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [start, end] = item;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) continue;
    valid.push([start, end]);
  }
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: ReadRange[] = [];
  for (const [start, end] of valid) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
export function ordinalsToReadRanges(ordinals: Iterable<number>): ReadRange[] {
  const sorted = sortNumbers(ordinals).filter(n => Number.isInteger(n) && n >= 1);
  const ranges: ReadRange[] = [];
  for (const n of sorted) {
    const prev = ranges.at(-1);
    if (prev && n <= prev[1] + 1) prev[1] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}
export function isOrdinalInReadRanges(ranges: readonly ReadRange[], ordinal: number): boolean {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = ranges[mid];
    if (ordinal < start) hi = mid - 1;
    else if (ordinal > end) lo = mid + 1;
    else return true;
  }
  return false;
}
export function isBookProgressOrdinalRead(state: BookProgress, ordinal: number): boolean {
  if (Array.isArray(state.readRanges)) return isOrdinalInReadRanges(state.readRanges, ordinal);
  return state.extraRead.includes(ordinal) || (ordinal <= state.readMaxOrdinal && !state.unreadExceptions.includes(ordinal));
}
export const isOrdinalRead = isBookProgressOrdinalRead;
export function subtractOrdinalsFromRanges(ranges: readonly ReadRange[], excluded: readonly number[]): ReadRange[] {
  if (!ranges.length || !excluded.length) return ranges.map(([s, e]) => [s, e]);
  const sorted = sortNumbers(excluded);
  const result: ReadRange[] = [];
  let idx = 0;
  for (const [start, end] of ranges) {
    let cur = start;
    while (idx < sorted.length && sorted[idx] < cur) idx++;
    while (idx < sorted.length && sorted[idx] <= end) {
      const hole = sorted[idx++];
      if (hole > cur) result.push([cur, hole - 1]);
      cur = hole + 1;
    }
    if (cur <= end) result.push([cur, end]);
  }
  return result;
}
export function stateToReadRanges(state: BookProgress): ReadRange[] {
  if (Array.isArray(state.readRanges)) return normalizeReadRanges(state.readRanges);
  const base: ReadRange[] = state.readMaxOrdinal >= 1
    ? subtractOrdinalsFromRanges([[1, state.readMaxOrdinal]], state.unreadExceptions)
    : [];
  for (const ordinal of state.extraRead) {
    if (Number.isInteger(ordinal) && ordinal >= 1) base.push([ordinal, ordinal]);
  }
  return normalizeReadRanges(base);
}
function lww<T>(x: T, y: T, xHlc: string, yHlc: string): T {
  const compare = order(xHlc, yHlc);
  return compare ? compare > 0 ? x : y : canonical(x) >= canonical(y) ? x : y;
}
function vote(x?: Stamp, y?: Stamp): Stamp | undefined {
  if (!x || !y) return x ?? y;
  return x.hlc === y.hlc ? x.v >= y.v ? x : y : x.hlc > y.hlc ? x : y;
}
function readVote(state: BookProgress, ordinal: number): Stamp | undefined {
  if (state.ordinalStamps[ordinal]?.read) return state.ordinalStamps[ordinal].read;
  if (Array.isArray(state.readRanges)) {
    return isOrdinalInReadRanges(state.readRanges, ordinal) ? {hlc: state.readMaxHlc, v: 1} : undefined;
  }
  return ordinal <= state.readMaxOrdinal ? {hlc: state.readMaxHlc, v: 1} : undefined;
}
function trimClearedStamps(ordinals: readonly number[], ordinalStamps: Record<string, ProgressStamps>) {
  for (const field of ['starred', 'deleted'] as const) {
    const old = ordinals.filter(id => ordinalStamps[id]?.[field]?.v === 0)
      .sort((a, b) => order(ordinalStamps[b][field]!.hlc, ordinalStamps[a][field]!.hlc) || b - a).slice(256);
    for (const id of old) {
      delete ordinalStamps[id][field];
      if (!Object.keys(ordinalStamps[id]).length) delete ordinalStamps[id];
    }
  }
}
function mergeBookProgressRanges(local: BookProgress, remote: BookProgress, winner: BookProgress, readMaxHlc: string, ordinals: number[]): BookProgress {
  const starredOrdinals: number[] = [], deletedOrdinals: number[] = [];
  const ordinalStamps: Record<string, ProgressStamps> = Object.create(null);
  const addedRead: ReadRange[] = [];
  const removedRead: number[] = [];
  for (const ordinal of ordinals) {
    const hasExplicitRead = !!(local.ordinalStamps[ordinal]?.read || remote.ordinalStamps[ordinal]?.read);
    const read = vote(readVote(local, ordinal), readVote(remote, ordinal));
    const fields: ProgressStamps = {};
    if (read?.v === 1) {
      addedRead.push([ordinal, ordinal]);
      if (hasExplicitRead) fields.read = read;
    } else if (read?.v === 0) {
      removedRead.push(ordinal);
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
  if (starredOrdinals.length > 2048 || deletedOrdinals.length > 2048) {
    throw Error('client_progress_exception_limit');
  }
  trimClearedStamps(ordinals, ordinalStamps);
  const combined = normalizeReadRanges([...stateToReadRanges(local), ...stateToReadRanges(remote), ...addedRead]);
  const readRanges = subtractOrdinalsFromRanges(combined, removedRead);
  if (readRanges.length > 2048) {
    throw Error('client_state_limit');
  }
  const readMaxOrdinal = readRanges[0]?.[0] === 1 ? readRanges[0][1] : 0;
  return {
    ...winner, readMaxHlc, readMaxOrdinal, unreadExceptions: [], extraRead: [],
    readRanges, starredOrdinals, deletedOrdinals, ordinalStamps,
  };
}

export function mergeBookProgress(local: BookProgress, remote: BookProgress): BookProgress {
  const winner = lww(local, remote, local.cursorHlc, remote.cursorHlc);
  const readMaxHlc = local.readMaxHlc >= remote.readMaxHlc ? local.readMaxHlc : remote.readMaxHlc;
  const ordinals = sortNumbers([local, remote].flatMap(state => [
    ...(state.unreadExceptions ?? []), ...(state.extraRead ?? []), ...(state.starredOrdinals ?? []), ...(state.deletedOrdinals ?? []),
    ...Object.keys(state.ordinalStamps ?? {}).map(Number)]));
  if (Array.isArray(local.readRanges) || Array.isArray(remote.readRanges)) {
    return mergeBookProgressRanges(local, remote, winner, readMaxHlc, ordinals);
  }
  let readMaxOrdinal = Math.max(local.readMaxOrdinal, remote.readMaxOrdinal);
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
    if (nextFloor - readMaxOrdinal - (extraRead.size - 2048) > maxNewHoles) {
      return mergeBookProgressRanges(local, remote, winner, readMaxHlc, ordinals);
    }
    for (let ordinal = readMaxOrdinal + 1; ordinal <= nextFloor; ordinal++) {
      if (extraRead.has(ordinal)) absorb(ordinal);
      else {
        unreadExceptions.push(ordinal);
        (ordinalStamps[ordinal] ??= {}).read = {hlc: readMaxHlc, v: 0};
      }
    }
    readMaxOrdinal = nextFloor;
  }
  if (unreadExceptions.length > 2048) {
    return mergeBookProgressRanges(local, remote, winner, readMaxHlc, ordinals);
  }
  if (starredOrdinals.length > 2048 || deletedOrdinals.length > 2048)
    throw Error('client_progress_exception_limit');
  trimClearedStamps(ordinals, ordinalStamps);
  return {...winner, readMaxHlc, readMaxOrdinal, unreadExceptions, extraRead: [...extraRead],
    starredOrdinals, deletedOrdinals, ordinalStamps};
}

export function compressReadState(chapterCount: number, readOrdinals: Iterable<number>, starred: number[]): {
  readMaxOrdinal: number; unreadExceptions: number[]; extraRead: number[]; readRanges?: ReadRange[]; starredOrdinals: number[];
} {
  if (!Number.isInteger(chapterCount) || chapterCount < 0 || chapterCount > 100000) throw Error('invalid_chapter_count');
  const read = sortNumbers(readOrdinals).filter(n => Number.isInteger(n) && n >= 1 && n <= chapterCount);
  let contiguous = 0;
  while (read[contiguous] === contiguous + 1) contiguous++;
  const firstExtra = Math.max(contiguous, read.length - 2048);
  const readMaxOrdinal = read[firstExtra - 1] ?? 0;
  if (readMaxOrdinal - firstExtra > 2048) {
    const readRanges = ordinalsToReadRanges(read);
    if (readRanges.length > 2048) throw Error('client_state_limit');
    return {
      readMaxOrdinal: contiguous,
      unreadExceptions: [],
      extraRead: [],
      readRanges,
      starredOrdinals: sortNumbers(starred),
    };
  }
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
export function mergeChannelCursor(local: ChannelCursor, remote: ChannelCursor, times: Readonly<Record<string, number>>, preserveDetached = true): ChannelCursor {
  const winner = lww(local, remote, local.readCursorHlc, remote.readCursorHlc);
  let readCursorTimeMs = winner.readCursorTimeMs;
  const current = (side: ChannelCursor, id: string, time: number): Stamp =>
    (Object.hasOwn(side.itemStamps, id) ? side.itemStamps[id].read : undefined) ??
    {hlc: side.readCursorHlc, v: time <= side.readCursorTimeMs ? 1 : 0};
  const detached = new Set([local,remote].flatMap(side => [
    ...side.extraReadItemIds,...side.unreadExceptionItemIds,...Object.keys(side.itemStamps),
  ]).filter(id => !Object.hasOwn(times,id) || times[id] === 0));
  const unreadExceptionItemIds: string[] = [], extraReadItemIds: string[] = [];
  const itemStamps: ChannelCursor['itemStamps'] = Object.create(null);
  if (preserveDetached) for (const id of detached) {
    const read = vote(local.itemStamps[id]?.read, remote.itemStamps[id]?.read);
    if (!read) continue;
    (read.v === 1 ? extraReadItemIds : unreadExceptionItemIds).push(id);
    itemStamps[id] = {read};
  }
  if (unreadExceptionItemIds.length > 256 || extraReadItemIds.length > 256) throw Error('client_cursor_exception_limit');
  const votes = Object.entries(times).filter(([id]) => !preserveDetached || !detached.has(id)).map(([id, time]) => ({id, time, read: vote(current(local, id, time), current(remote, id, time))!}))
    .sort((a, b) => a.time - b.time || order(a.id, b.id));
  const maxKnownExtra = 256 - extraReadItemIds.length;
  const beyond = votes.filter(item => item.time > readCursorTimeMs && item.read.v === 1);
  if (beyond.length > maxKnownExtra) readCursorTimeMs = beyond[beyond.length - maxKnownExtra - 1].time;
  for (const {id, read, time} of votes) {
    if ((time <= readCursorTimeMs) === (read.v === 1)) continue;
    (time <= readCursorTimeMs ? unreadExceptionItemIds : extraReadItemIds).push(id);
    itemStamps[id] = {read};
  }
  if (unreadExceptionItemIds.length > 256 || extraReadItemIds.length > 256) throw Error('client_cursor_exception_limit');
  return {...winner, readCursorTimeMs, unreadExceptionItemIds: unreadExceptionItemIds.sort(),
    extraReadItemIds: extraReadItemIds.sort(), itemStamps};
}

export type Note = {noteId: string; contentSha256?: string; baseContentHash?: string; deleted?: boolean; conflictOfNoteId?: string};
// Keep body references, inline representation, excerpt and attachments together.
export function noteWithMetadata<T extends Record<string, unknown>>(body: T, metadata: Record<string, unknown>): T {
  const result: Record<string, unknown> = {...body};
  for (const key of ['title','folderId','pinned','tags','linkedBookId','linkedBookmarkId','linkedChapterOrdinal'])
    if (Object.hasOwn(metadata,key)) result[key] = metadata[key];
  return result as T;
}
export function mergeNote<T extends Note>(local: T, remote: T, localHlc: string, remoteHlc: string, copyId: string,
  baseContentHash = local.baseContentHash) {
  const localDeleted = !!local.deleted, remoteDeleted = !!remote.deleted;
  if (localDeleted && remoteDeleted) {
    return {original: lww(local, remote, localHlc, remoteHlc), copy: null};
  }
  if (localDeleted !== remoteDeleted) {
    const tombstone = localDeleted ? local : remote;
    const alive = localDeleted ? remote : local;
    return {
      original: {...tombstone, deleted: true as const},
      copy: {...alive, noteId: copyId, conflictOfNoteId: remote.noteId, deleted: false as const},
    };
  }
  if (local.contentSha256 === remote.contentSha256) {
    return {original: lww(local, remote, localHlc, remoteHlc), copy: null};
  }
  if (baseContentHash && remote.contentSha256 === baseContentHash)
    return {original: noteWithMetadata(local,remote), copy: null};
  return {original: remote, copy: {...local, noteId: copyId, conflictOfNoteId: remote.noteId}};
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
type Bookmark = {updatedHlc?: string; deleted?: boolean; highlights?: {id: string}[] | null; deletedHighlightIds?: string[] | null};
export function mergeBookmark<T extends Bookmark>(
  local: T,
  remote: T,
  localFallbackHlc = '',
  remoteFallbackHlc = '',
): Omit<T, 'highlights' | 'deletedHighlightIds'> & {highlights: {id: string}[]; deletedHighlightIds: string[]} {
  const localHlc = typeof local.updatedHlc === 'string' && local.updatedHlc ? local.updatedHlc : localFallbackHlc;
  const remoteHlc = typeof remote.updatedHlc === 'string' && remote.updatedHlc ? remote.updatedHlc : remoteFallbackHlc;
  const winner = lww(local, remote, localHlc, remoteHlc);
  const other = winner === local ? remote : local;
  const winnerDeletedIds = Array.isArray(winner.deletedHighlightIds) ? winner.deletedHighlightIds : [];
  const otherDeletedIds = Array.isArray(other.deletedHighlightIds) ? other.deletedHighlightIds : [];
  const winnerHighlights = Array.isArray(winner.highlights) ? winner.highlights : [];
  const otherHighlights = Array.isArray(other.highlights) ? other.highlights : [];
  const deletions = new Set([...winnerDeletedIds, ...otherDeletedIds]);
  const highlights = [...new Map([...otherHighlights, ...winnerHighlights].map(h => [h.id, h])).values()]
    .filter(h => !deletions.has(h.id)).sort((a, b) => order(a.id, b.id));
  return {...winner, highlights, deletedHighlightIds: [...deletions].sort(order).slice(-256)};
}
