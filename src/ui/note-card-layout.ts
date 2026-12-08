import {createKeyedMemo} from '@podjs/framework/keyed-memo';
import {measuredLines} from '../reader/measured-text';
import type {MemoSummary} from '../notes/repository';

export function createNoteCardLayouts(measure: (text: string, slot: number) => number) {
  const layouts = createKeyedMemo<string>();
  return (notes: readonly MemoSummary[], width: number) => {
    const keys = new Set<string>();
    const cards = notes.map(note => {
      keys.add(note.noteId);
      // Remote replacements can reuse a timestamp.
      const layout = layouts.get(note.noteId, [note.updatedAt, width, note.title, note.plainText], () => {
        const title = measuredLines(note.title || '未命名笔记', width, text => measure(text, 22), 2);
        const summary = measuredLines(note.plainText || '暂无摘要', width, text => measure(text, 1), 2);
        return {title, summary, height: 13 + title.length * 21 + 2 + summary.length * 19 + 14};
      });
      return {key: 'note:' + note.noteId, note, ...layout};
    });
    layouts.retain(keys);
    return cards;
  };
}
