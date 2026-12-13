import {sha256Hex} from '@podjs/framework/crypto';
import {utf8} from './crypto';

export function migrationConflictId(noteId: string, markdown: string): string {
  return sha256Hex(utf8('v2-note-conflict-v1\n' + sha256Hex(utf8(noteId)) + '\n' + sha256Hex(utf8(markdown))));
}
