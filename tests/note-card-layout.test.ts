import {expect, test} from 'bun:test';
import {createNoteCardLayouts} from '../src/ui/note-card-layout';

test('note rows keep their keys and reuse layouts across updates and reordering', () => {
  let measurements = 0;
  const type = (noteId: string) => ({noteId, title: noteId, plainText: 'note text', updatedAt: 1, pinned: false});
  const layout = createNoteCardLayouts(text => { measurements++; return text.length * 5; });
  const a = type('a'), b = type('b');
  const [first, second] = layout([a, b], 100);
  measurements = 0;
  const [pinned, retained] = layout([{...b, pinned: true}, {...a}], 100);
  expect(measurements).toBe(0);
  expect(retained.key).toBe(first.key);
  expect(pinned.key).toBe(second.key);
  expect(pinned.note.pinned).toBe(true);

  const [edited, unchanged] = layout([{...a, title: 'edited', updatedAt: 2}, b], 100);
  expect(edited.key).toBe(first.key);
  expect(edited.title).toEqual(['edited']);
  expect(unchanged.title).toBe(second.title);
  expect(measurements).toBeGreaterThan(0);

  expect(layout([b], 50)[0].title).not.toBe(second.title);
  expect(layout([a], 100)[0].title).not.toBe(first.title);
});
