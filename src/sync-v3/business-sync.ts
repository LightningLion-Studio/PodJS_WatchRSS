import {adoptionNote,adoptionReading} from './adoption-note';
import {hex} from '@podjs/framework/crypto';
import type {ProjectionSql, Statement} from '@podjs/framework/sql-projection';
import {bookInteracted, mergeBookReading, type BookReading} from '../books/protocol';
import {canonical as canonicalRecord} from '../cloud/records';
import {rssArticleId, canonicalRssUrl} from '../cloud/rss-identity';
import {isImportedContentUrl} from '../core/imported-content';
import {isTransportFailure} from '../network/recovery';
import {noteAssetKeys} from '../notes/cloud-assets';
import {phoneNotePlainText} from '../notes/phone-text';
import type {SqlLibrarySessionRepository} from '../sync/library-repository';
import {deviceOrder} from '../sync/saved-state';
import {businessRevision, installBusinessRevision, sameBusinessRevision, type BusinessRevision} from '../sync-v2/business-revision';
import {watchMaterializer} from '../sync-v2/materializer';
import {noteUpsert, upsert} from '../sync-v2/note-rows';
import {SqlBusinessSource} from '../sync-v2/source';
import {appLogger} from '../logs/logger-facade';
import {ExistingNaturalIds, missingNaturalId, businessIntents, compactTombstone, overlayUnknown, maxHlc, parseHlcMs, type V2MetadataRow} from './business-model';
import {canonical, cidPattern, naturalId, randomOp, utf8, type Context, type EntityType} from './crypto';
import {classifyPublishError, type ConflictOptions, type Intent, type Payload} from './engine';
import {SyncV3Error, type Status, type SyncV3Http} from './http';
import {noteWithMetadata, isBookProgressOrdinalRead, mergeBookProgress, mergeChannelCursor, type BookProgress, type ChannelCursor} from './merge';
import {readNoteBlob, readNoteBody, stageNoteBlob, stageNoteBody} from './note-body';
import {openManifest, type BlobKind} from './wrc3';
import type {WatchSyncV3Store} from './store';

type Metadata = Pick<SqlLibrarySessionRepository,'cloudRestoreMetadata'> &
  Partial<Pick<SqlLibrarySessionRepository,'cloudNoteAsset'|'mergeCloudNoteAsset'>>;
type LocalRow = V2MetadataRow & {dirty?:boolean};
type Row = NonNullable<Awaited<ReturnType<WatchSyncV3Store['project']>>>;
const kinds: EntityType[] = ['folder','note','channel','channel_cursor','bookmark','book','book_progress'];
const millis = (hlc: unknown) => Number(String(hlc ?? '').slice(0,13)) || 0;
const hlcDevice = (hlc: unknown, fallback: string) => String(hlc ?? '').slice(19) || fallback;
const num = (value: unknown) => Number(value) || 0;
const str = (value: unknown) => String(value ?? '');
const channelUrl = (p: Payload) => str(p.url || p.canonicalUrl);
const cursorRead = (p: ChannelCursor, ids: string[], time: number) =>
  ids.some(id => p.extraReadItemIds.includes(id)) ||
    time > 0 && time <= p.readCursorTimeMs && !ids.some(id => p.unreadExceptionItemIds.includes(id));

const S_BOOK_ITEM = 'SELECT item_id FROM sync_book_aliases WHERE book_id=? AND chapter_index=?';
const S_BOOK_IN = ` WHERE id IN (${S_BOOK_ITEM})`;
const S_UPD_ART = 'UPDATE articles SET ';
const S_SAVED = 'article_saved_states';
const S_READ = 'article_reading_state';
const S_INS = 'INSERT INTO ';
const S_OC = ' ON CONFLICT(';
const S_DO = ') DO UPDATE SET ';

const bookmarkProjectionKey = (p: Payload, starred: boolean, clock: number) =>
  canonical([str(p.url), starred, !!p.readLater, clock]);
const bookmarkPayload = (local: Payload, prior?: Payload): Payload => prior ? {...local,
  url:local.url || prior.url || '',title:local.title || prior.title || '',
  publishedAtMs:local.publishedAtMs || prior.publishedAtMs || 0,
  highlights:prior.highlights ?? [],deletedHighlightIds:prior.deletedHighlightIds ?? [],
  bodyManifestCid:prior.bodyManifestCid ?? null} : local;

const captureDeferrableErrors = new Set([
  'book_body_missing',
  'book_progress_missing',
  'cloud_note_assets_unavailable',
  'cloud_note_asset_missing',
  'client_note_body_too_large',
  'client_cursor_exception_limit',
  'client_progress_exception_limit',
  'client_state_limit',
]);
const projectionDeferrableErrors = new Set([
  'legacy_asset_unavailable',
  'natural_id_unavailable',
  'client_note_body_unavailable',
  'client_chunk_corrupt',
  'client_key_unavailable',
  'client_aead_invalid',
  'client_non_canonical',
  'invalid_blob_reference',
]);
const isCaptureDeferrableError = (error: unknown) => {
  if (error instanceof Error && (error.message === 'choice_stale' || error.message === 'library_changed')) return false;
  if (error instanceof Error && captureDeferrableErrors.has(error.message)) return true;
  return classifyPublishError(error) !== 'batch_retryable';
};
const missingBlob = (error: unknown) => error instanceof SyncV3Error &&
  (error.status === 404 || error.code === 'blob_missing');
const transientDownload = (error: unknown) => missingBlob(error) || isTransportFailure(error) ||
  (error instanceof SyncV3Error ? error.status === 408 || error.status === 429 || error.status >= 500 :
    error instanceof Error && /^(offline|timeout|transport_error|network_error|network_timeout)$/.test(error.message));
const isProjectionDeferrableError = (error: unknown) => {
  if (error instanceof Error && (error.message === 'choice_stale' || error.message === 'library_changed')) return false;
  if (error instanceof Error && projectionDeferrableErrors.has(error.message)) return true;
  if (error instanceof SyncV3Error) {
    return error.status === 404 || error.status === 422 || error.code === 'blob_missing' || error.code === 'integrity_mismatch';
  }
  return false;
};
const captureVersionKey = (intent: Intent) =>
  `${intent.hlc}:${str(intent.payload.contentSha256 ?? intent.payload.updatedAt ?? intent.payload.deletedAt ?? '')}`;

export class WatchV3Business {
  private t = new Map<string, Record<string,number>>();
  private readonly l: string;

  constructor(private readonly db: ProjectionSql, private readonly st: WatchSyncV3Store,
    private readonly cx: Context, private readonly ap: SyncV3Http, private readonly md: Metadata,
    private readonly ss: Status, private readonly dv: string,
    private readonly vp?: () => AsyncIterable<V2MetadataRow>,
    private readonly legacyAsset?: (carrier:string,id:string,size:number)=>Promise<Uint8Array>) {
    this.l = ss.libraryId!;
    if (ss.blobTransport) ap.setBlobTransport(ss.blobTransport);
  }

  private h = async (bytes:Uint8Array) => hex(await this.cx.crypto.sha256(bytes));

  private async *lr(dirty: Set<string>): AsyncGenerator<LocalRow> {
    const source = await SqlBusinessSource.open(this.db, watchMaterializer(this.db, this.md));
    const sources = new Map<string,LocalRow>(), books = new Map<string,LocalRow>(), reading = new Map<string,LocalRow>();
    let after = '';
    for (;;) {
      const page = await source.page(after, 16);
      for (const row of page.rows) {
        const {kind,logicalId:id,value} = row;
        const input = {kind,id,value,deleted:!!value.deleted,dirty:!!row.source && dirty.has(row.source.table+':'+row.source.locator)};
        if (kind === 'source') sources.set(id, {...input,dirty:input.dirty || sources.get(id)?.dirty});
        else if (kind === 'book') books.set(id,input);
        else if (kind === 'book-reading') reading.set(id,input);
        else if (kind !== 'asset') yield input;
      }
      if (page.done) break;
      after = page.after;
    }
    for (const key of dirty) {
      if (!key.startsWith('source-options:')) continue;
      for (const row of await source.changed('source-options',key.slice(15))) {
        const {kind,logicalId:id,value} = row;
        sources.set(id,{kind,id,value,deleted:!!value.deleted,dirty:true});
      }
    }
    yield* sources.values();
    yield* books.values();
    yield* reading.values();
  }

  private async *it(url: string) {
    let after = 0;
    for (;;) {
      const rows = await this.db.query(`SELECT a.id,a.dedup_key,a.link,a.guid,a.pub_date,a.fetched_at,c.created_at,a.title,a.is_read,COALESCE(r.changed_at,0) AS read_at FROM articles a JOIN channels c ON c.id=a.channel_id LEFT JOIN ${S_READ} r ON r.article_id=a.id WHERE c.url=? AND a.id>? ORDER BY a.id LIMIT 64`,[url,after]);
      if (!rows.length) return;
      for (const row of rows) {
        const id = await rssArticleId({dedupKey:/^[a-f0-9]{64}$/.test(str(row.dedup_key)) ? str(row.dedup_key) : null,
          link:str(row.link),guid:str(row.guid),title:str(row.title)},this.h);
        const aliases = [id, await this.h(utf8(id))];
        const published = Date.parse(str(row.pub_date));
        yield {id:row.id,link:row.link,is_read:row.is_read,read_at:row.read_at,aliases,time:published > 0 ? published : num(row.created_at) || num(row.fetched_at)};
      }
      after = num(rows.at(-1)!.id);
    }
  }

  conflicts: ConflictOptions = {
    preserveDetachedCursorItems:true,
    copyId: async () => (await randomOp(this.cx,{entityId:'copy',entityType:'note',hlc:await this.st.nextHlc(this.dv),
      keyVersion:this.ss.activeKeyVersion})).opId,
    itemTimes: async id => {
      let times = this.t.get(id);
      if (times) return times;
      times = Object.create(null) as Record<string, number>;
      const row = await this.st.project('channel',id);
      const local = await this.st.intent('channel',id);
      const url = channelUrl(local?.payload ?? row?.payload ?? {});
      if (url) for await (const item of this.it(url)) for (const alias of item.aliases) times[alias] = item.time;
      this.t.set(id,times);
      return times;
    },
    references: intent => this.rf(intent),
  };

  private async rf(intent: Intent, bodyRefs?: string[]) {
    const p = intent.payload, refs = new Set(bodyRefs), legacy = new Set<string>();
    if (p.deleted) return {};
    const add = async (id: unknown, kind: BlobKind) => {
      if (typeof id !== 'string' || refs.has(id)) return;
      const {manifest} = await openManifest(this.cx,await this.ap.blob(id,undefined,this.l),id,kind);
      refs.add(id);
      for (const segment of manifest.segments) refs.add(segment.cid);
    };
    const carrier = (id: unknown) => { if (typeof id === 'string') legacy.add(id); };
    if (intent.entityType === 'note') {
      if (!bodyRefs) await add(p.contentCid,'note_body');
      for (const attachment of (p.attachments ?? []) as Payload[]) {
        await add(attachment.manifestCid,'attachment');
        carrier(attachment.legacyCarrierId);
      }
    } else if (intent.entityType === 'book') {
      await add(p.bodyManifestCid,'book_body');
      await add(p.catalogCid,'catalog');
      carrier((p.legacyBody as Payload | undefined)?.carrierId);
    } else if (intent.entityType === 'bookmark') await add(p.bodyManifestCid,'rss_body');
    return {...(refs.size ? {referencedCids:[...refs]} : {}), ...(legacy.size ? {legacyCarrierIds:[...legacy]} : {})};
  }

  async readOnlyBasis() {
    const previous = await this.st.adoption();
    if (previous?.libraryId !== this.l) return;
    const basis = await businessRevision(this.db);
    return sameBusinessRevision(basis,previous) ? basis : undefined;
  }

  async capture() {
    await installBusinessRevision(this.db);
    const basis = await businessRevision(this.db), previous = await this.st.adoption();
    const adopting = previous?.libraryId !== this.l;
    const deferred = (await this.st.deferredEntities('capture')).filter(row=>row.libraryId===this.l);
    const repairScan = !await this.st.integrityScanned(this.l);
    const retryOnly = !adopting && !repairScan && sameBusinessRevision(basis,previous);
    if (retryOnly && !deferred.length) return basis;
    const retryNatural = deferred.some(row=>row.entityId===missingNaturalId);
    const dirty = new Set<string>();
    let after = !adopting && previous?.epoch === basis.epoch ? previous.revision : '0';
    for (;;) {
      const keys = await this.db.query('SELECT table_name,locator,CAST(revision AS TEXT) AS revision FROM syncv2_dirty WHERE revision>CAST(? AS INTEGER) ORDER BY revision LIMIT 64',[after]);
      if (!keys.length) break;
      for (const row of keys) dirty.add(row.table_name+':'+row.locator);
      after = str(keys.at(-1)!.revision);
      for (const row of await this.db.query('SELECT table_name,locator FROM syncv2_dirty WHERE revision=CAST(? AS INTEGER)',[after]))
        dirty.add(row.table_name+':'+row.locator);
    }
    const localDirty = new Set(deferred.map(row=>row.entityId));
    const bridge = this;
    async function* local() {
      const pending = new Map<string,V2MetadataRow>();
      if ((adopting || repairScan || deferred.length) && bridge.vp) for await (const row of bridge.vp())
        pending.set(row.kind+'\n'+row.id,row);
      for await (const row of bridge.lr(dirty)) {
        const key = row.kind+'\n'+row.id, saved = pending.get(key);
        pending.delete(key);
        if (row.dirty || saved) localDirty.add(row.id);
        const at = (v:Payload) => Math.max(num(v.updatedAt),num(v.deletedAt),num(v.readingPositionChangedAt),
          num(v.favoriteChangedAt),num(v.watchLaterChangedAt),num(v.deletionClock));
        yield saved && row.kind==='note' ? adoptionNote(row,saved) :
          saved && ['article','rss-state','book-reading'].includes(row.kind) ? adoptionReading(row,saved) :
          saved && at(saved.value) > at(row.value) ? saved : row;
      }
      for (const row of pending.values()) { localDirty.add(row.id); yield row; }
    }
    const known = new ExistingNaturalIds(), unresolved = new Set<EntityType>();
    for await (const row of this.st.rssIntents()) {
      if (row.entityType === 'channel') known.channel(row.entityId,row.payload);
      else known.bookmark(row.entityId,row.payload);
    }
    for await (const row of this.st.businessRows('channel')) known.channel(row.envelope.entityId,row.payload);
    for await (const row of this.st.businessRows('bookmark')) known.bookmark(row.envelope.entityId,row.payload);
    let bookmarkProjections: Map<string, Row | null> | undefined;
    for await (const intent of businessIntents(this.cx,this.dv,local(),false,undefined,async record => {
      if (record.entityId === missingNaturalId) unresolved.add(record.entityType);
      await this.st.deferEntity('capture',this.l,record.entityType,record.entityId,record.versionKey,record.reason);
      appLogger.w('sync-v3-business',`capture deferred kind=${record.entityType} id=${record.entityId} reason=${record.reason}`);
    },known,async id=>{
      const owner=await this.st.project('book',id);
      return owner && !owner.envelope.deleted ? num(owner.payload.chapterCount) : undefined;
    })) {
      if (retryOnly && !deferred.some(row=>row.entityId===intent.entityId && row.entityType===intent.entityType) &&
          !(retryNatural && ['channel','bookmark','channel_cursor'].includes(intent.entityType))) continue;
      const p = intent.payload;
      // The native phone-imports container marks every article independent
      // and can derive a different article ID from the original bookmark.
      // Match the projected save registers before treating it as a Watch edit.
      if (!adopting && previous?.epoch === basis.epoch && intent.entityType === 'bookmark' &&
          p.independent && !p.deleted && p.url) {
        bookmarkProjections ??= await this.bookmarkProjections();
        const projection = bookmarkProjections.get(bookmarkProjectionKey(p, !!p.starred, num(p.savedAtMs)));
        if (projection && !projection.payload.channelId && intent.localReadAt &&
            intent.localReadAt > millis(projection.payload.updatedHlc ?? projection.envelope.hlc)) {
          // A standalone phone save may use an ID different from the local
          // link hash. Change only its read flag and preserve its save flags.
          intent.entityId = projection.envelope.entityId;
          intent.payload = {...projection.payload,read:p.read,updatedHlc:p.updatedHlc};
        } else if (projection && !localDirty.has(str(p.articleId))) {
          const prior = projection.envelope.entityId === intent.entityId ? projection : undefined;
          const pending = await this.st.intent('bookmark',intent.entityId);
          if (pending?.expectedVersion === (prior?.envelope.revision ?? '0') &&
              canonical({...pending.payload,updatedHlc:p.updatedHlc}) === canonical(bookmarkPayload(p,prior?.payload)))
            await this.st.discardUnpreparedIntent(pending,basis);
          continue;
        }
      }
      const versionKey = captureVersionKey(intent);
      if (await this.st.isEntityDeferred('capture',this.l,intent.entityType,intent.entityId,versionKey)) continue;
      try {
        await this.ci(intent,basis,localDirty,adopting);
        await this.st.clearDeferredEntity('capture',intent.entityType,intent.entityId);
      } catch (error) {
        if (!isCaptureDeferrableError(error)) throw error;
        const reason = classifyPublishError(error)==='quota_exceeded' ? 'quota_exceeded' : error instanceof Error ? error.message : String(error);
        await this.st.deferEntity('capture',this.l,intent.entityType,intent.entityId,versionKey,reason);
        appLogger.w('sync-v3-business',`capture deferred kind=${intent.entityType} id=${intent.entityId} reason=${reason}`);
      }
    }
    for (const kind of ['channel','bookmark'] as const) if (!unresolved.has(kind))
      await this.st.clearDeferredEntity('capture',kind,missingNaturalId);
    await this.st.markAdopted(this.l,basis,true);
    return basis;
  }

  private async bookmarkProjections() {
    const result = new Map<string, Row | null>();
    for await (const row of this.st.businessRows('bookmark')) {
      const {envelope,payload:p} = row;
      if (envelope.deleted || !p.url) continue;
      const key = bookmarkProjectionKey(p, !!(p.starred || p.independent), millis(p.updatedHlc ?? envelope.hlc));
      result.set(key,result.has(key) ? null : row);
    }
    return result;
  }

  private async ci(local: Intent, basis: BusinessRevision, dirty: Set<string>, adopting: boolean) {
    const {entityType:kind,entityId:id,hlc} = local;
    const remote = await this.st.project(kind,id), pending = await this.st.intent(kind,id);
    const prior = pending?.payload ?? remote?.payload, p = local.payload;
    const changed = dirty.has(id) || dirty.has(channelUrl(p));
    // A queued HLC includes clock calibration and can be ahead of a newer editor save.
    const edited = kind === 'note' && changed && pending && !pending.payload.deleted &&
      num(p.updatedAt) > num(pending.payload.updatedAt);
    const saveEdited = kind === 'bookmark' && pending && !pending.payload.deleted &&
      num(p.savedAtMs) > num(pending.payload.savedAtMs);
    const enrich = kind === 'bookmark' && prior && !prior.deleted && !p.deleted && !prior.url && !!p.url;
    const readEdited = kind === 'bookmark' && !p.channelId && prior && !prior.deleted && !p.deleted &&
      !!prior.read !== !!p.read && num(local.localReadAt) > (pending?.localReadAt ?? millis(prior.updatedHlc ?? remote?.envelope.hlc));
    if (pending && !edited && !saveEdited && !enrich && !readEdited && pending.hlc >= hlc) return;
    if (!pending && await this.st.hasIntent(kind,id)) {
      // Legacy references are scoped to the previous library. Repack only
      // from matching local plaintext, never reuse the old carrier.
      const blocked=await this.st.blockedIntent(kind,id);
      if (!blocked || kind!=='note' || blocked.payload.contentSha256!==p.contentSha256 || p.deleted) return;
    }
    // An expired cursor may have removed an already-applied clean entity.
    // An unrelated edit must not resurrect it from business tables.
    if (!prior && !changed && !adopting && await this.st.previouslyApplied(this.l,kind,id)) return;
    if (p.deleted && !prior) return;
    let next: Intent = {...local, expectedVersion: pending?.expectedVersion ?? remote?.envelope.revision ?? '0'};
    switch (kind) {
      case 'note': {
        if (prior && p.conflictOfNoteId && (prior.deleted || prior.contentSha256!==p.contentSha256)) return;
        const summary = !p.deleted && !p.markdown && cidPattern.test(str(p.contentHash)) && p.contentHash !== p.contentSha256;
        const sameContent = summary ? prior?.contentSha256 === p.contentHash : prior?.contentSha256 === p.contentSha256 ||
          typeof prior?.markdown === 'string' && prior.markdown === p.markdown;
        const known = Array.isArray(prior?.attachments) ? prior.attachments as Payload[] : [];
        const repair = sameContent && !summary && !p.deleted && !prior?.deleted &&
          [...noteAssetKeys(str(p.markdown))].some(key=>!known.some(a=>a.assetId===key && (a.manifestCid || a.legacyCarrierId)));
        if (!repair && prior && sameContent && prior.title === p.title && (prior.folderId ?? null) === p.folderId &&
            !!prior.pinned === p.pinned && !!prior.deleted === p.deleted) return;
        // A summary carries the authenticated hash, never an empty local edit.
        // Pin/move changes must retain the remote body and attachment references.
        if (summary) {
          if (!changed || !prior || prior.deleted || !sameContent) return;
          next.baseContentHash = str(p.baseContentHash);
          next.payload = {...prior,title:p.title,folderId:p.folderId,pinned:p.pinned,modifiedBy:p.modifiedBy,updatedAtMs:p.updatedAt};
          next = {...next,...await this.rf(next)};
          break;
        }
        const differsFromBase = p.baseContentHash !== p.contentHash;
        if (!repair && !p.deleted && prior && remote && !remote.envelope.deleted && !changed && !differsFromBase && hlc <= remote.envelope.hlc) return;
        const base = pending?.baseContentHash || str(p.baseContentHash);
        if (base && !p.deleted) next.baseContentHash = base;
        if (remote && !pending && !!p.deleted!==!!remote.envelope.deleted) {
          if (remote.envelope.deleted && !changed && !differsFromBase) return;
          if (remote.envelope.deleted || !base || base!==remote.payload.contentSha256)
            next.expectedVersion='0';
        }
        const pulled = remote && !remote.envelope.deleted && !p.deleted && !sameContent;
        if (pulled && next.expectedVersion === remote.envelope.revision &&
            (!base || base !== remote.payload.contentSha256)) next.expectedVersion = '0';

        const attachments: Payload[] = [], attachmentRefs: string[] = [];
        for (const key of p.deleted ? [] : noteAssetKeys(str(p.markdown))) {
          const existing = known.find(asset=>asset.assetId===key && (asset.manifestCid || asset.legacyCarrierId));
          if (existing) { attachments.push(existing); continue; }
          if (!this.md.cloudNoteAsset) throw Error('cloud_note_assets_unavailable');
          let bytes: Uint8Array;
          try {
            bytes = await this.md.cloudNoteAsset(key);
          } catch (error) {
            if (error instanceof SyncV3Error) throw error;
            throw Error('cloud_note_asset_missing');
          }
          const result = await stageNoteBlob(this.cx,this.ap,this.l,this.ss.activeKeyVersion,'attachment',bytes);
          if (!result.manifestCid) throw Error('cloud_note_asset_missing');
          attachmentRefs.push(...result.cids);
          attachments.push({assetId:key,mime:'application/octet-stream',originalFilename:key,bytes:bytes.length,
            manifestCid:result.manifestCid,legacyCarrierId:null});
        }
        if (p.deleted) break;
        next = await stageNoteBody(this.cx,this.ap,this.l,this.ss.activeKeyVersion,{...next,
          payload:{...prior,...p,createdAtMs:num(p.createdAt),updatedAtMs:num(p.updatedAt),deletedAtMs:num(p.deletedAt),attachments}});
        if (repair && prior && remote && !pending && hlc<=remote.envelope.hlc) {
          next.payload=noteWithMetadata(next.payload,prior);
        }
        if (!adopting && pulled && base && base === remote.payload.contentSha256 && !await this.st.businessApplied(this.l,remote))
          next.payload = noteWithMetadata(next.payload,remote.payload);
        next = {...next,...await this.rf(next,[...(next.referencedCids ?? []),...attachmentRefs])};
        break;
      }
      case 'channel':
        if (prior && !changed && hlc <= (remote?.envelope.hlc ?? '')) return;
        if (prior && ['title','pinned','deleted','sortOrder','useOriginalContent','continuePlaybackInBackground']
          .every(key=>(prior[key] ?? false)===(p[key] ?? false))) return;
        next.payload = {...prior,...p};
        break;
      case 'folder':
        if (prior && ['name','sortOrder','deleted'].every(key=>prior[key]===p[key])) return;
        if (prior && !changed && hlc <= (remote?.envelope.hlc ?? '')) return;
        next.payload = {...prior,...p,updatedAtMs:num(p.updatedAt),deletedAtMs:num(p.deletedAt)};
        break;
      case 'bookmark':
        if (prior && (!saveEdited && millis(prior.updatedHlc ?? remote?.envelope.hlc) >= num(p.savedAtMs) ||
            ['starred','readLater','independent','deleted'].every(key=>!!prior[key]===!!p[key]))) {
          if (!enrich && !readEdited) return;
          next.payload = {...prior,...(readEdited ? {read:p.read} : {}),
            ...(enrich ? {url:p.url,title:prior.title || p.title,articleId:p.articleId,
              publishedAtMs:prior.publishedAtMs || p.publishedAtMs} : {})};
        } else {
          next.payload = bookmarkPayload(p,prior);
          if (prior && !p.channelId && !readEdited && typeof prior.read === 'boolean') next.payload.read = prior.read;
        }
        next = {...next,...await this.rf(next)};
        break;
      case 'channel_cursor':
        if (prior && !prior.deleted) {
          const times = await this.conflicts.itemTimes(id);
          const cursor = p as unknown as ChannelCursor, existing = prior as unknown as ChannelCursor;
          for (const [item, stamp] of Object.entries(cursor.itemStamps)) {
            const alias = await this.h(utf8(item));
            if (Object.hasOwn(existing.itemStamps,alias)) {
              delete cursor.itemStamps[item];
              cursor.itemStamps[alias] = stamp;
              cursor.extraReadItemIds = cursor.extraReadItemIds.map(x=>x===item ? alias : x);
              cursor.unreadExceptionItemIds = cursor.unreadExceptionItemIds.map(x=>x===item ? alias : x);
            }
          }
          next.payload = {...prior,...mergeChannelCursor(cursor,existing,times,true)};
          next.hlc = maxHlc(local.hlc, pending?.hlc ?? remote?.envelope.hlc ?? '');
        }
        break;
      case 'book':
        if (!prior && !p.deleted && !p.legacyBody && !p.bodyManifestCid) throw Error('book_body_missing');
        if (prior && p.title === prior.title && !!p.deleted === !!prior.deleted) return;
        if (prior && !changed && hlc <= (remote?.envelope.hlc ?? '')) return;
        next.payload = prior ? {...prior,title:p.title ?? prior.title,deleted:!!p.deleted,updatedAtMs:millis(hlc)} : p;
        next = {...next,...await this.rf(next)};
        break;
      case 'book_progress':
        if (prior && !prior.deleted) {
          next.payload = {...mergeBookProgress(p as unknown as BookProgress,prior as unknown as BookProgress)};
          next.hlc = maxHlc(local.hlc, pending?.hlc ?? remote?.envelope.hlc ?? '');
        } else {
          const owner = await this.st.project('book', id);
          if (!owner) throw Error('book_progress_missing');
          if (owner.envelope.deleted) return;
        }
        break;
    }
    next = overlayUnknown(next,remote?.payload,prior);
    if (prior && (kind === 'channel_cursor' || kind === 'book_progress') &&
        canonical(next.payload) === canonical(overlayUnknown({...next,payload:prior},remote?.payload,prior).payload)) return;
    const realHlc = await this.st.nextHlc(this.dv);
    next.hlc = maxHlc(realHlc, next.hlc);
    if (kind === 'bookmark') {
      next.payload = {...next.payload, updatedHlc: next.hlc};
    } else if (kind === 'book' && prior) {
      next.payload = {...next.payload, updatedAtMs: parseHlcMs(next.hlc)};
    }
    await this.st.queue(compactTombstone(next),basis);
  }

  async project(basis: BusinessRevision) {
    const blocked = new Set((await this.st.deferredEntities('capture')).filter(record =>
      record.libraryId === this.l && (record.reason === 'natural_id_unavailable' || record.reason === 'rss_source_missing')).map(record=>record.entityType));
    if (blocked.has('channel')) { blocked.add('channel_cursor'); blocked.add('bookmark'); }
    for (const kind of kinds) for await (const row of this.st.businessRows(kind)) {
      const {entityId:id,lastSeq:seq} = row.envelope;
      if (blocked.has(kind) || await this.st.hasIntent(kind,id) || await this.st.protectsLocal(this.l,kind,id)) continue;
      const reapply = kind === 'channel_cursor' || kind === 'bookmark';
      if (!reapply && await this.st.businessApplied(this.l,row)) continue;
      if (await this.st.isEntityDeferred('project',this.l,kind,id,seq)) continue;
      try {
        for await (const statements of this.sm(row)) {
          if (!statements.length) continue;
          await this.st.commitBusiness(this.l,basis,row,statements,false);
          basis = (await this.st.adoption())!;
        }
        if (!reapply) await this.st.commitBusiness(this.l,basis,row,[],true);
        await this.st.clearDeferredEntity('project',kind,id);
      } catch (error) {
        // A missing blob can become available without a new entity revision.
        if (kind === 'note' && missingBlob(error)) {
          await this.st.deferEntity('project',this.l,kind,id,seq,'blob_missing');
          continue;
        }
        if (!isProjectionDeferrableError(error)) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        await this.st.deferEntity('project',this.l,kind,id,seq,reason);
        appLogger.w('sync-v3-business',`project deferred kind=${kind} id=${id} seq=${seq} reason=${reason}`);
      }
    }
  }

  private async su(id: string, payload: Payload) {
    const url = channelUrl(payload);
    if (url) return url;
    let after = '';
    for (;;) {
      const rows = await this.db.query('SELECT url FROM sync_source_states WHERE url>? UNION SELECT url FROM channels WHERE url>? ORDER BY url LIMIT 64',[after,after]);
      if (!rows.length) return '';
      for (const row of rows) {
        after = str(row.url);
        let identity: string;
        try { identity = canonicalRssUrl(after,false); } catch { continue; }
        if (await naturalId(this.cx,'channel',identity) === id) return after;
      }
    }
  }

  private async *sm(row: Row): AsyncGenerator<Statement[]> {
    const {entityType:kind,entityId:id,deleted,hlc} = row.envelope;
    const p = row.payload, at = Math.max(num(p.updatedAtMs ?? p.updatedAt),num(p.deletedAtMs ?? p.deletedAt),millis(hlc));
    if (kind === 'note') {
      if (deleted) {
        yield [{sql:'UPDATE memo_notes SET deleted=1,deleted_at=?,updated_at=? WHERE note_id=?',
          params:[num(p.deletedAtMs ?? p.deletedAt) || at,at,id]}];
        return;
      }
      const metadata = {noteId:id,folderId:p.folderId ?? null,title:str(p.title),pinned:!!p.pinned,
        createdAt:num(p.createdAtMs ?? p.createdAt) || at,updatedAt:at,modifiedBy:str(p.modifiedBy || this.dv),
        deleted:false,deletedAt:0};
      let markdown: string;
      try { markdown = await readNoteBody(this.cx,this.ap,this.l,p); }
      catch (error) {
        const hash = str(p.contentSha256);
        if (transientDownload(error) && cidPattern.test(hash) && cidPattern.test(str(p.contentCid)) &&
            num(p.contentBytes) > 0 && num(p.contentBytes) <= 5*1024*1024) {
          // Never evict a readable body or replace an edit with a placeholder.
          const [summary] = noteUpsert({...metadata,markdown:'',baseMarkdown:'',plainText:str(p.excerpt ?? p.plainText).slice(0,512),
            contentHash:hash,baseContentHash:hash});
          summary.sql += " WHERE memo_notes.markdown='' AND memo_notes.content_hash=memo_notes.base_content_hash AND memo_notes.deleted=0 AND memo_notes.updated_at<=excluded.updated_at";
          yield [summary];
        }
        throw error;
      }
      const contentHash = await this.h(utf8(markdown));
      // Publish the verified text first. Only completed attachments earn a receipt.
      yield [
        {sql:`INSERT OR REPLACE INTO note_confirmed_bases SELECT note_id,base_content_hash,updated_at
          FROM memo_notes WHERE note_id=? AND deleted=0 AND base_content_hash<>?`,params:[id,contentHash]},
        ...noteUpsert({...metadata,markdown,plainText:phoneNotePlainText(markdown),
          contentHash,baseContentHash:contentHash,baseMarkdown:markdown}),
      ];
      for (const key of noteAssetKeys(markdown)) {
        const asset = ((p.attachments ?? []) as Payload[]).find(a=>a.assetId===key);
        if (!asset || !(asset.manifestCid || asset.legacyCarrierId)) {
          // Missing remotely: retry capture when this device gets the bytes.
          await this.st.deferEntity('capture',this.l,'note',id,contentHash,'cloud_note_asset_missing');
          throw Error('legacy_asset_unavailable');
        }
        if (!this.md.mergeCloudNoteAsset) throw Error('legacy_asset_unavailable');
        if (typeof asset.manifestCid === 'string' && asset.manifestCid) {
          await this.md.mergeCloudNoteAsset(key,await readNoteBlob(this.cx,this.ap,this.l,asset.manifestCid,'attachment',asset.bytes));
        } else if (typeof asset.legacyCarrierId==='string' && this.legacyAsset) {
          await this.md.mergeCloudNoteAsset(key,await this.legacyAsset(asset.legacyCarrierId,key,num(asset.bytes)));
        } else throw Error('legacy_asset_unavailable');
      }
    } else if (kind === 'folder') {
      if (deleted && !p.name) {
        yield [{sql:'UPDATE memo_folders SET deleted=1,deleted_at=?,updated_at=? WHERE folder_id=?',
          params:[num(p.deletedAtMs ?? p.deletedAt) || at,at,id]}];
        return;
      }
      yield [upsert('memo_folders',['folder_id','name','sort_order','updated_at','modified_by','deleted','deleted_at'],
        [id,str(p.name),num(p.sortOrder),at,str(p.modifiedBy || this.dv),+deleted,deleted ? num(p.deletedAtMs ?? p.deletedAt) || at : 0],['folder_id'])];
    } else if (kind === 'channel') {
      const url = await this.su(id,p);
      if (!url || isImportedContentUrl(url)) return;
      const title = str(p.title || url), description = str(p.description), site = str(p.siteUrl), icon = p.iconUrl ?? p.imageUrl ?? null;
      const added = num(p.addedAtMs ?? p.createdAt), sort = num(p.sortOrder), pinned = +(!!(p.pinned ?? p.isPinned));
      const statements = [upsert('sync_source_states',['url','source_device_id','title','description','site_url','image_url','created_at','updated_at','sort_order','is_pinned','deleted','deleted_at'],
        [url,this.dv,title,description,site,icon,added,at,sort,pinned,+deleted,deleted ? num(p.deletedAtMs ?? p.deletedAt) || at : 0],['url'])];
      if (deleted) statements.push({sql:'DELETE FROM channels WHERE url=?',params:[url]});
      else {
        statements.push(upsert('channels',['url','title','description','image_url','created_at','sort_order','is_pinned'],
          [url,title,description || site,icon,added,-sort,pinned],['url']));
        for (const [field,table,column] of [['useOriginalContent','source_preferences','use_original_content'],
          ['continuePlaybackInBackground','source_media_preferences','continue_in_background']]) {
          if (Object.hasOwn(p,field)) statements.push({sql:`${S_INS}${table}(channel_id,${column}) SELECT id,? FROM channels WHERE url=?${S_OC}channel_id${S_DO}${column}=excluded.${column}`,params:[+!!p[field],url]});
        }
      }
      yield statements;
    } else if (kind === 'channel_cursor' && !deleted) {
      const channel = await this.st.project('channel',id);
      if (!channel || channel.envelope.deleted) return;
      const cursor = p as unknown as ChannelCursor;
      for await (const item of this.it(channelUrl(channel.payload))) {
        const read = cursorRead(cursor,item.aliases,item.time);
        if (read === Boolean(item.is_read)) continue;
        const clock = Math.max(millis(cursor.readCursorHlc), ...item.aliases.map(x=>millis(cursor.itemStamps[x]?.read.hlc)));
        if (!clock || clock < num(item.read_at)) continue;
        yield [
          {sql:`${S_UPD_ART}is_read=? WHERE id=?`,params:[+read,item.id]},
          {sql:`${S_INS}${S_READ}(article_id,progress,changed_at,position_bytes,position_hash) SELECT id,reading_progress,?,0,'' FROM articles WHERE id=?${S_OC}article_id${S_DO}changed_at=excluded.changed_at`,
            params:[clock,item.id]},
        ];
      }
    } else if (kind === 'bookmark') {
      yield* this.bm(row);
    } else if (kind === 'book') {
      const [record] = await this.db.query('SELECT state_json FROM sync_books WHERE book_id=?',[id]);
      if (!record) return;
      const previous = JSON.parse(str(record.state_json));
      const title = str(p.title || previous.title), state = {...previous,title,deleted,updatedAt:at,deletedAt:deleted ? at : 0};
      yield [
        {sql:'UPDATE sync_books SET state_json=? WHERE book_id=?',params:[canonical(state),id]},
        {sql:"UPDATE channels SET title=? WHERE url IN (SELECT channel_url FROM sync_book_aliases WHERE book_id=? AND channel_url!='https://watchrss.local/import-content')",params:[title,id]},
      ];
    } else if (kind === 'book_progress' && !deleted) {
      yield* this.bp(id,p as unknown as BookProgress,hlc);
    }
  }

  private async *bm(row: Row): AsyncGenerator<Statement[]> {
    const p = row.payload, deleted = row.envelope.deleted;
    const channel = typeof p.channelId === 'string' ? await this.st.project('channel',p.channelId) : undefined;
    const url = channel && !channel.envelope.deleted ? channelUrl(channel.payload) : 'watchrss://phone-imports';
    const itemId = str(p.itemId || p.articleId);
    let localId: unknown;
    for await (const item of this.it(url)) {
      if (item.aliases.includes(itemId) || (p.url && p.url === item.link)) { localId = item.id; break; }
    }
    if (localId === undefined && !deleted && p.url) {
      const key = /^[a-f0-9]{64}$/.test(itemId) ? itemId : await rssArticleId(str(p.url),this.h);
      yield [
        {sql:'INSERT OR IGNORE INTO channels(url,title,created_at) VALUES(?,?,?)',params:[url,'已保存',num(p.publishedAtMs)]},
        {sql:'INSERT OR IGNORE INTO articles(channel_id,title,link,dedup_key,fetched_at) SELECT id,?,?,?,? FROM channels WHERE url=?',params:[str(p.title),str(p.url),key,num(p.publishedAtMs),url]},
      ];
      [localId] = (await this.db.query('SELECT a.id FROM articles a JOIN channels c ON c.id=a.channel_id WHERE c.url=? AND a.dedup_key=?',[url,key])).map(r=>r.id);
    }
    if (localId === undefined) return;
    const clock = millis(p.updatedHlc ?? row.envelope.hlc);
    if (!deleted && !p.channelId && typeof p.read === 'boolean' && clock > 0) {
      const [local] = await this.db.query('SELECT changed_at FROM '+S_READ+' WHERE article_id=?',[localId]);
      if (!local || num(local.changed_at) < clock) yield [
        {sql:S_UPD_ART+'is_read=? WHERE id=? AND is_read!=?',params:[+p.read,localId,+p.read]},
        {sql:S_INS+S_READ+"(article_id,progress,changed_at,position_bytes,position_hash) SELECT id,reading_progress,?,0,'' FROM articles WHERE id=?"+S_OC+'article_id'+S_DO+'changed_at=excluded.changed_at',
          params:[clock,localId]},
      ];
    }
    for (const [type,flag] of [['favorite','starred'],['watchLater','readLater']] as const) {
      const saved = !deleted && Boolean(p[flag] || (type === 'favorite' && p.independent));
      if (!saved && !(await this.db.query(`SELECT 1 FROM ${S_SAVED} WHERE article_id=? AND save_type=?`,[localId,type])).length) continue;
      yield [{
        sql:`${S_INS}${S_SAVED}(article_id,save_type,saved,changed_at,sort_order) VALUES(?,?,?,?,?)${S_OC}article_id,save_type${S_DO}saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order WHERE ${S_SAVED}.changed_at<excluded.changed_at OR (${S_SAVED}.changed_at=excluded.changed_at AND ${S_SAVED}.saved!=excluded.saved)`,
        params:[localId,type,+saved,clock,-(num(p.savedAtMs) || clock)],
      },{sql:`${S_UPD_ART}is_saved=(SELECT COALESCE(MAX(saved),0) FROM ${S_SAVED} WHERE article_id=? AND save_type='favorite') WHERE id=? AND is_saved!=(SELECT COALESCE(MAX(saved),0) FROM ${S_SAVED} WHERE article_id=? AND save_type='favorite')`,params:[localId,localId,localId]}];
    }
  }

  private async *bp(id: string, progress: BookProgress, entityHlc: string): AsyncGenerator<Statement[]> {
    let after = 0;
    const entityDevice = hlcDevice(entityHlc, this.dv);
    for (;;) {
      const aliases = await this.db.query('SELECT DISTINCT chapter_index FROM sync_book_aliases WHERE book_id=? AND chapter_index>? ORDER BY chapter_index LIMIT 24',[id,after]);
      if (!aliases.length) return;
      const statements: Statement[] = [];
      let projecting = false;
      for (const alias of aliases) {
        const chapter = num(alias.chapter_index), stamps = progress.ordinalStamps[chapter];
        const read = isBookProgressOrdinalRead(progress, chapter);
        const starred = progress.starredOrdinals.includes(chapter), selected = progress.currentOrdinal === chapter;
        const readHlc = stamps?.read ? stamps.read.hlc : (read ? progress.readMaxHlc : '');
        const readAt = millis(readHlc), cursorAt = selected ? millis(progress.cursorHlc) : 0;
        const clock = Math.max(readAt, cursorAt);
        const readSource = selected && cursorAt >= readAt
          ? hlcDevice(progress.cursorHlc, entityDevice)
          : readHlc ? hlcDevice(readHlc, entityDevice) : entityDevice;
        const hasStar = starred || !!stamps?.starred;
        const starAt = hasStar ? millis(stamps?.starred?.hlc) : 0;
        const starSource = hasStar ? hlcDevice(stamps?.starred?.hlc, entityDevice) : entityDevice;
        if (read || starred || selected || stamps?.read || stamps?.starred) {
          const [old] = await this.db.query('SELECT state_json FROM sync_book_reading WHERE book_id=? AND chapter_index=?',[id,chapter]);
          const oldState = old ? JSON.parse(str(old.state_json)) as BookReading : undefined;
          const candidate: BookReading = {
            bookId: id,
            chapterIndex: chapter,
            isRead: read,
            readingProgress: selected ? Math.max(0, Math.min(1, progress.currentProgressMicros / 1e6)) : (read ? 1 : 0),
            readingPositionBytes: selected ? Math.max(0, Math.trunc(progress.currentOffsetBytes)) : 0,
            readingPositionContentHash: '',
            readingPositionChangedAt: clock,
            sourceDeviceId: readSource,
          };
          if (hasStar) {
            candidate.favoriteSaved = starred;
            candidate.favoriteChangedAt = starAt;
            candidate.favoriteSortOrder = starAt;
            candidate.favoriteSourceDeviceId = starSource;
          }
          const merged = mergeBookReading(oldState, candidate);
          if (oldState || bookInteracted(merged)) {
            const mergedJson = canonicalRecord(merged);
            if (!oldState || mergedJson !== canonicalRecord(oldState)) {
              const fields = ['book_id','chapter_index','state_json','is_read','progress','clock','position','hash','source',
                ...['favorite','watchLater'].flatMap(p => [p+'_saved',p+'_clock',p+'_order',p+'_source',p+'_source_order'])];
              const values: unknown[] = [merged.bookId,merged.chapterIndex,mergedJson,+merged.isRead,merged.readingProgress,
                merged.readingPositionChangedAt,merged.readingPositionBytes,merged.readingPositionContentHash,merged.sourceDeviceId];
              for (const p of ['favorite','watchLater'] as const) {
                const present = merged[`${p}Saved`] !== undefined;
                const src = merged[`${p}SourceDeviceId`] ?? merged.sourceDeviceId;
                values.push(present ? +!!merged[`${p}Saved`] : null, present ? merged[`${p}ChangedAt`]! : null,
                  present ? merged[`${p}SortOrder`]! : null, present ? src : null, present ? deviceOrder(src) : null);
              }
              statements.push(upsert('sync_book_reading',fields,values,['book_id','chapter_index']));
            }
          }
          if (!projecting) {
            statements.push({sql:'UPDATE sync_book_reading_projection SET active=1 WHERE id=1'});
            projecting = true;
          }
          if (read || stamps?.read || selected) statements.push({sql:`${S_UPD_ART}is_read=?${S_BOOK_IN}`,params:[+merged.isRead,id,chapter]});
          if (selected) statements.push({sql:`${S_INS}${S_READ}(article_id,progress,changed_at,position_bytes,position_hash) ${S_BOOK_ITEM.replace('item_id','item_id,?,?,?,?')} AND item_id IS NOT NULL${S_OC}article_id${S_DO}progress=excluded.progress,changed_at=excluded.changed_at,position_bytes=excluded.position_bytes,position_hash=excluded.position_hash,state_json=NULL WHERE excluded.changed_at>=${S_READ}.changed_at`,
            params:[merged.readingProgress,merged.readingPositionChangedAt,merged.readingPositionBytes,merged.readingPositionContentHash,id,chapter]});
          if (hasStar && merged.favoriteSaved !== undefined) {
            const favAt = merged.favoriteChangedAt!, favOrder = merged.favoriteSortOrder!;
            statements.push({sql:`${S_INS}${S_SAVED}(article_id,save_type,saved,changed_at,sort_order) ${S_BOOK_ITEM.replace('item_id',"item_id,'favorite',?,?,?")} AND item_id IS NOT NULL${S_OC}article_id,save_type${S_DO}saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order WHERE excluded.changed_at>=${S_SAVED}.changed_at`,
              params:[+merged.favoriteSaved,favAt,-favOrder,id,chapter]});
            statements.push({sql:`${S_UPD_ART}is_saved=?${S_BOOK_IN}`,params:[+merged.favoriteSaved,id,chapter]});
          }
        }
        if (progress.deletedOrdinals.includes(chapter)) statements.push(
          {sql:'INSERT OR IGNORE INTO sync_book_delete_members VALUES(?,?)',params:[id,chapter]},
          {sql:`DELETE FROM articles${S_BOOK_IN}`,params:[id,chapter]});
      }
      if (projecting) statements.push({sql:'UPDATE sync_book_reading_projection SET active=0 WHERE id=1'});
      yield statements;
      after = num(aliases.at(-1)!.chapter_index);
    }
  }
}
