import {canonical, parseCanonical, utf8} from './crypto';
import {chunkSize} from './wrc3';

export const entriesPerPage = 100;
const maxTitleBytes = 240;
export interface CatalogEntry {ordinal: number; title: string; byteOffset: number; byteLength: number}

export function truncateTitle(title: string) {
  let result = '', size = 0;
  for (const character of title) {
    size += utf8(character).length;
    if (size > maxTitleBytes) break;
    result += character;
  }
  return result;
}

export function encodeCatalogPage(entries: CatalogEntry[], last: boolean) {
  if (entries.length > entriesPerPage || (!last && entries.length !== entriesPerPage)) throw Error('invalid_catalog');
  const json = utf8(canonical(entries.map(entry => ({...entry, title: truncateTitle(entry.title.replace(/[\x00-\x1f\x7f-\x9f]/g, ''))}))));
  if (json.length > chunkSize) throw Error('invalid_catalog');
  if (last) return json;
  const result = new Uint8Array(chunkSize).fill(32);
  result.set(json);
  return result;
}

export function decodeCatalogPage(plain: Uint8Array, page: number, last: boolean) {
  let end = plain.length;
  if (!last && end !== chunkSize) throw Error('invalid_catalog');
  while (!last && end && plain[end - 1] === 32) end--;
  const entries = parseCanonical<CatalogEntry[]>(plain.subarray(0, end));
  if (!Array.isArray(entries) || entries.length > entriesPerPage || (!last && entries.length !== entriesPerPage) ||
      entries.some((entry, i) => !entry || entry.ordinal !== page * entriesPerPage + i + 1 ||
        !Number.isSafeInteger(entry.byteOffset) || entry.byteOffset < 0 ||
        !Number.isSafeInteger(entry.byteLength) || entry.byteLength < 1 ||
        typeof entry.title !== 'string' || utf8(entry.title).length > maxTitleBytes)) throw Error('invalid_catalog');
  return entries;
}
