import {sha256Hex} from '@podjs/framework/crypto';
import type {MemoNote} from './types';

const emptyHash = sha256Hex(new Uint8Array());
// A title, an old base revision or an empty preview alone says nothing about the body.
export function missingMemoBody(note: MemoNote) {
  return !note.markdown && (/^[a-f0-9]{64}$/.test(note.contentHash)
    ? note.contentHash !== emptyHash : !!note.plainText);
}
