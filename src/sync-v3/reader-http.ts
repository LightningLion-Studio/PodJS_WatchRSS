import {hexId} from './crypto';
import {SyncV3Http, pathCid, type LegacyDescriptor, type Range} from './http';

const legacyPath = (value: string) => {
  if (!hexId.test(value)) throw Error('invalid_request');
  return '/legacy/carriers/' + value;
};
export class SyncV3ReaderHttp extends SyncV3Http {
  publicRecent(sourceIds: string[]) {
    if (sourceIds.length > 64) throw Error('invalid_request');
    return this.json<unknown>('POST', '/public/recent', {sourceIds});
  }
  publicItems(sourceId: string, before?: string) {
    return this.json<unknown>('GET', '/public/sources/' + encodeURIComponent(sourceId) + '/items?limit=20' +
      (before ? '&before=' + encodeURIComponent(before) : ''));
  }
  legacyDescriptor(id: string, libraryId?: string) { return this.json<LegacyDescriptor>('GET', legacyPath(id), undefined, libraryId); }
  async legacyObject(id: string, digest: string, range?: Range, libraryId?: string) {
    return (await this.send('GET', legacyPath(id) + '/objects/' + pathCid(digest), undefined, libraryId, range)).body;
  }
}
