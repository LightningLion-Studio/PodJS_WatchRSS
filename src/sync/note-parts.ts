import {encodeUtf8, encodeUtf8Async, decodeUtf8Async} from '@podjs/framework/bytes';
import {lengthPrefix, sha256Hex} from '@podjs/framework/crypto';
import type {MemoRepository} from '../notes/repository';
import type {SqlCancellationCheck} from '../core/types';
import {noteManifest} from './note-manifest';
import {parseSyncedNotes} from './note-actions';
import {decodeChunkData, encodeChunkData, type JsonObject} from './protocol';
import type {ReaderResourceFiles} from './reader-resources';
import {applyLegacyTransfer, type BoundLocalTransferIntake} from '../sync-v2/local-transfer-intake';

export const NOTE_PARTS_FEATURE = 'supportsNotePartsV1';
export const NOTE_PART_PHASES = ['notePage', 'noteInfo', 'notePull', 'noteStatus', 'notePut', 'noteApply', 'noteReceived', 'notesComplete'];
const chunkBytes = 256 * 1024;
const pageBytes = 512 * 1024;
const maxObjectBytes = 16 * 1024 * 1024;
const hex = /^[a-f0-9]{64}$/;

function text(v: unknown, max: number, empty = false): string {
 if (typeof v !== 'string' || (!empty && !v.length) || v.length > max) throw Error('note_parts_invalid');
 return v;
}
function integer(v: unknown, min: number, max: number): number {
 if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw Error('note_parts_invalid');
 return v;
}
function digest(v: unknown): string {
 const value = text(v, 64);
 if (!hex.test(value)) throw Error('note_parts_invalid');
 return value;
}
type NoteStore = Pick<MemoRepository, 'initialize' | 'syncNotePage' | 'syncNote' | 'noteTransferReceipt' | 'recordNoteTransferReceipt' | 'applyRemote'>;

export class NoteParts {
 private ready?:Promise<void>;
 private queue: Promise<unknown> = Promise.resolve();
 constructor(private readonly notes: NoteStore, private readonly files: ReaderResourceFiles) {}

 apply(request: JsonObject, scope: string, deviceId: string, intake?: BoundLocalTransferIntake, check?: SqlCancellationCheck) {
  const job = this.queue.then(() => this.handle(request, scope, deviceId, intake, check));
  this.queue = job.catch(() => {});
  return job;
 }

 private async handle(r: JsonObject, scope: string, deviceId: string, intake?: BoundLocalTransferIntake, check?: SqlCancellationCheck): Promise<JsonObject> {
  check?.();
  if (r.version !== 1 || r[NOTE_PARTS_FEATURE] !== true) throw Error('note_parts_not_negotiated');
  const peer = text(r.deviceId, 512);
  const base = {success: true, action: 'syncNotes', version: 1, phase: r.phase, deviceId};
  await (this.ready??=this.notes.initialize().catch(error=>{this.ready=undefined;throw error;}));
  const slot = 'notes/bluetooth/' + sha256Hex(lengthPrefix(scope, peer));
  if (r.phase === 'notesComplete') {
   const marker=slot+'/out', previous=await this.marker(marker);
   if(hex.test(previous))await this.files.remove(slot+'/out-'+previous);
   await this.files.remove(marker);
   return {...base, complete: true};
  }
  if (r.phase === 'notePage') {
   const after = text(r.after, 4096, true);
   const notes = await this.notes.syncNotePage(after, 33);
   let bytes = 0;
   const noteManifestRows = [];
   for (const note of notes.slice(0, 32)) {
    const summary = noteManifest(note);
    bytes += encodeUtf8(JSON.stringify(summary), 'strict').length + 1;
    if (bytes > pageBytes) break;
    noteManifestRows.push(summary);
   }
   if (notes.length && !noteManifestRows.length) throw Error('note_parts_limit');
   return {...base, noteManifest: noteManifestRows, more: notes.length > noteManifestRows.length,
    nextAfter: noteManifestRows.at(-1)?.noteId ?? after};
  }
  const noteId = text(r.noteId, 4096);
  if (r.phase === 'noteInfo') {
   const note = await this.notes.syncNote(noteId);
   if (!note || noteManifest(note).stateHash !== r.stateHash) throw Error('note_source_changed');
   const {plainText, ...wire} = note;
   const bytes = await encodeUtf8Async(JSON.stringify(wire), 'strict');
   if (!bytes.length || bytes.length > maxObjectBytes) throw Error('note_parts_limit');
   const sha256 = await this.files.digest(bytes);
   const path = slot + '/out-' + sha256;
   // Only the current outgoing object is retained. A new connection can prepare
   // the same version again while the receiver reuses its verified prefix.
   const marker = slot + '/out';
   const previous = await this.marker(marker);
   if (previous && hex.test(previous) && previous !== sha256) await this.files.remove(slot + '/out-' + previous);
   await this.files.write(marker, encodeUtf8(sha256, 'strict'));
   const info = await this.files.stat(path);
   if (!info.file || info.size !== bytes.length || (await this.files.hash(path)).sha256 !== sha256) await this.files.write(path, bytes);
   await this.notes.recordNoteTransferReceipt(sha256Hex(lengthPrefix('phone-offered',scope,peer,noteId,sha256,bytes.length)),check);
   return {...base, noteId, sha256, totalBytes: bytes.length, chunkBytes};
  }

  const sha256 = digest(r.sha256);
  const totalBytes = integer(r.totalBytes, 1, maxObjectBytes);
  const count = Math.ceil(totalBytes / chunkBytes);
  if (r.phase === 'notePull') {
   const index = integer(r.chunkIndex, 0, count - 1);
   if (await this.marker(slot + '/out') !== sha256) throw Error('note_source_changed');
   const path = slot + '/out-' + sha256;
   const info = await this.files.stat(path);
   if (!info.file || info.size !== totalBytes) throw Error('note_source_changed');
   const length = Math.min(chunkBytes, totalBytes - index * chunkBytes);
   const data = await this.files.read(path, index * chunkBytes, length);
   if (data.length !== length) throw Error('note_source_changed');
   return {...base, noteId, sha256, totalBytes, chunkIndex: index, chunkSha256: await this.files.digest(data), data: encodeChunkData(data)};
  }

  if (r.phase === 'noteReceived') {
   const key=sha256Hex(lengthPrefix('phone-received',scope,peer,noteId,sha256,totalBytes));
   if(await this.notes.noteTransferReceipt(key)===undefined){
    const offer=sha256Hex(lengthPrefix('phone-offered',scope,peer,noteId,sha256,totalBytes));
    if(await this.notes.noteTransferReceipt(offer)===undefined)return {...base,noteId,sha256,totalBytes,committed:false,offerMissing:true};
    await this.notes.recordNoteTransferReceipt(key,check);
   }
   return {...base,noteId,sha256,totalBytes,committed:true};
  }

  const key = sha256Hex(lengthPrefix(scope, peer, noteId, sha256, totalBytes));
  const receipt = await this.notes.noteTransferReceipt(key);
  if (receipt !== undefined) return {...base, noteId, sha256, totalBytes, nextIndex: count, committed: true, applied: receipt};
  const marker = slot + '/in';
  const path = slot + '/in.part';
  if (await this.marker(marker) !== key) {
   if (r.phase !== 'noteStatus') throw Error('note_source_changed');
   await this.files.remove(path);
   await this.files.write(marker, encodeUtf8(key, 'strict'));
  }
  const info = await this.files.stat(path);
  const size = info.file ? info.size : 0;
  if (size > totalBytes) throw Error('note_parts_invalid');
  const nextIndex = size === totalBytes ? count : Math.floor(size / chunkBytes);
  if (r.phase === 'noteStatus') return {...base, noteId, sha256, totalBytes, nextIndex};
  if (r.phase === 'notePut') {
   const index = integer(r.chunkIndex, 0, count - 1);
   const offset = index * chunkBytes;
   const data = decodeChunkData(text(r.data, Math.ceil(chunkBytes / 3) * 4));
   if (index > nextIndex || data.length !== Math.min(chunkBytes, totalBytes - offset) ||
       await this.files.digest(data) !== digest(r.chunkSha256)) throw Error('note_parts_invalid');
   check?.();
   if (index < nextIndex) {
    const prior = await this.files.read(path, offset, data.length);
    if (prior.length !== data.length || prior.some((b, i) => b !== data[i])) throw Error('note_parts_conflict');
   } else {
    if (!info.file) await this.files.write(path, new Uint8Array());
    else if (size !== offset) await this.files.truncate(path, offset);
    await this.files.append(path, data, offset);
   }
   return {...base, noteId, sha256, totalBytes, nextIndex: Math.max(nextIndex, index + 1)};
  }
  if (r.phase !== 'noteApply' || size !== totalBytes) throw Error('note_parts_incomplete');
  if ((await this.files.hash(path)).sha256 !== sha256) {
   await this.files.remove(path);
   throw Error('note_parts_hash_mismatch');
  }
  const wire = JSON.parse(await decodeUtf8Async(await this.files.read(path, 0, totalBytes), {cancelled: () => { check?.(); return false; }}));
  const [note] = parseSyncedNotes({notes: [wire]});
  if (!note || note.noteId !== noteId) throw Error('note_parts_invalid');
  check?.();
  const applied = await applyLegacyTransfer(intake, peer, 'syncNotes',
   [{kind: 'note', logicalId: noteId, value: note}], () => this.notes.applyRemote(note, check, key), check);
  await this.files.remove(path);
  return {...base, noteId, sha256, totalBytes, nextIndex: count, committed: true, applied};
 }

 private async marker(path: string) {
  const info = await this.files.stat(path);
  return info.file && info.size === 64 ? String.fromCharCode(...await this.files.read(path, 0, 64)) : '';
 }
}
