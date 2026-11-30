import {idPattern} from './crypto';

export const bookIdPrefix = 'sync3:';
export const bookUrlPrefix = 'https://watchrss.local/import-txt-novel/sync3-';
export const isSyncV3Book = (id: string) => id.startsWith(bookIdPrefix);
export const syncV3BookSource = (url: string) => url.startsWith(bookUrlPrefix) ? url.slice(bookUrlPrefix.length) : undefined;

export function syncV3ChapterId(id: string) {
  const split = id.lastIndexOf(':');
  const ordinal = Number(id.slice(split + 1)), book = id.slice(bookIdPrefix.length, split);
  if (!isSyncV3Book(id) || !idPattern.test(book) || !Number.isSafeInteger(ordinal) || ordinal < 1) return;
  return {book, ordinal};
}
