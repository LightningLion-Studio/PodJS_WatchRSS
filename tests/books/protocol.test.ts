import {test,expect} from 'bun:test';
import vectors from '../fixtures/book-fingerprint.json';
import {bookChapterTitle,chapterHash,bookFingerprint,bookId,bookArticleId,mergeBook,mergeBookReading,validateBook,type BookState,type BookReading} from '../../src/books/protocol';
const sha=async(b:Uint8Array)=>new Bun.CryptoHasher('sha256').update(b).digest('hex');
for(const v of vectors.cases)test('R44 shared immutable fingerprint: '+v.name,async()=>{const hashes=await Promise.all(v.chapters.map((c,i)=>chapterHash(i+1,c.title,c.contentText,sha)));expect(hashes).toEqual(v.chapterHashes);expect(await bookFingerprint(hashes,sha)).toBe(v.fingerprint);expect(await bookId(v.fingerprint,sha)).toBe(v.bookId);expect(await Promise.all(v.chapters.map((_,i)=>bookArticleId(v.bookId,i+1,sha)))).toEqual(v.articleIds);});
for(const v of vectors.mergeCases)test('R44 deletion semilattice: '+v.name,async()=>{const l=v.left as BookState,r=v.right as BookState;await validateBook(l,sha);expect(mergeBook(l,r)).toEqual(v.expected);expect(mergeBook(r,l)).toEqual(v.expected);expect(mergeBook(mergeBook(l,r),l)).toEqual(v.expected);});
const base:BookReading={bookId:vectors.cases[0]!.bookId,chapterIndex:1,isRead:true,readingProgress:.123456789,readingPositionBytes:10,readingPositionChangedAt:10,readingPositionContentHash:'x',sourceDeviceId:'watch',favoriteSaved:true,favoriteChangedAt:90,favoriteSortOrder:9,favoriteSourceDeviceId:'watch'};
test('save-only update preserves reading clock and absent save fields; same-clock unsave wins',()=>{const r={...base,isRead:false,readingPositionChangedAt:20,sourceDeviceId:'phone',favoriteSaved:undefined,favoriteChangedAt:undefined,favoriteSortOrder:undefined,favoriteSourceDeviceId:undefined};const merged=mergeBookReading(base,r);expect(merged.isRead).toBe(false);expect(merged.favoriteSaved).toBe(true);expect(merged.favoriteChangedAt).toBe(90);expect(merged.readingProgress).toBe(.123457);const save={...base,favoriteSaved:false};expect(mergeBookReading(merged,save)).toEqual(mergeBookReading(save,merged));expect(mergeBookReading(merged,save).favoriteSaved).toBe(false);expect(mergeBookReading(merged,save).readingPositionChangedAt).toBe(20);});
test('book identity/count corruption and unsorted deletion sets fail closed',async()=>{const b=vectors.mergeCases[0]!.left as BookState;await expect(validateBook({...b,bookId:'a'.repeat(64)},sha)).rejects.toThrow();expect(()=>mergeBook(b,{...b,chapterCount:3})).toThrow();expect(()=>mergeBook(b,{...b,deletedChapters:[2,1]})).toThrow();});

test('chapter title truncation preserves UTF-16 pairs and complete graphemes',()=>{
 const prefix='A'.repeat(999);
 expect(bookChapterTitle(prefix+'😀more')).toBe(prefix+'😀');
 expect(bookChapterTitle(prefix+'e\u0301more')).toBe(prefix);
 expect(bookChapterTitle('A'.repeat(998)+'e\u0301more')).toBe('A'.repeat(998)+'e\u0301');
});
