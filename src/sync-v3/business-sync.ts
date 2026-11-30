import {hex} from '@podjs/framework/crypto';
import type {ProjectionSql, Statement} from '@podjs/framework/sql-projection';
import {rssArticleId, canonicalRssUrl} from '../cloud/rss-identity';
import {isImportedContentUrl} from '../core/imported-content';
import {noteAssetKeys} from '../notes/cloud-assets';
import {phoneNotePlainText} from '../notes/phone-text';
import type {SqlLibrarySessionRepository} from '../sync/library-repository';
import {businessRevision, installBusinessRevision, sameBusinessRevision, type BusinessRevision} from '../sync-v2/business-revision';
import {watchMaterializer} from '../sync-v2/materializer';
import {noteUpsert, upsert} from '../sync-v2/note-rows';
import {SqlBusinessSource} from '../sync-v2/source';
import {businessIntents, compactTombstone, watchHlc, type V2MetadataRow} from './business-model';
import {canonical, naturalId, randomOp, utf8, type Context, type EntityType} from './crypto';
import type {ConflictOptions, Intent, Payload} from './engine';
import type {Status, SyncV3Http} from './http';
import {mergeBookProgress, mergeChannelCursor, type BookProgress, type ChannelCursor} from './merge';
import {readNoteBlob, readNoteBody, stageNoteBlob, stageNoteBody} from './note-body';
import {openManifest, type BlobKind} from './wrc3';
import type {WatchSyncV3Store} from './store';

type Metadata = Pick<SqlLibrarySessionRepository,'cloudRestoreMetadata'> &
  Partial<Pick<SqlLibrarySessionRepository,'cloudNoteAsset'|'mergeCloudNoteAsset'>>;
type LocalRow = V2MetadataRow & {dirty?:boolean};
type Row = NonNullable<Awaited<ReturnType<WatchSyncV3Store['project']>>>;
const kinds: EntityType[] = ['folder','note','channel','channel_cursor','bookmark','book','book_progress'];
const millis = (hlc: unknown) => Number(String(hlc ?? '').slice(0,13)) || 0;
const num = (value: unknown) => Number(value) || 0;
const str = (value: unknown) => String(value ?? '');
const channelUrl = (p: Payload) => str(p.url || p.canonicalUrl);
const cursorRead = (p: ChannelCursor, ids: string[], time: number) =>
  ids.some(id => p.extraReadItemIds.includes(id)) ||
    time > 0 && time <= p.readCursorTimeMs && !ids.some(id => p.unreadExceptionItemIds.includes(id));

export class WatchV3Business {
  private times = new Map<string, Record<string,number>>();
  private readonly libraryId: string;

  constructor(private readonly db: ProjectionSql, private readonly store: WatchSyncV3Store,
    private readonly ctx: Context, private readonly api: SyncV3Http, private readonly metadata: Metadata,
    private readonly status: Status, private readonly device: string, private readonly firstVersion: number,
    private readonly v2Pending?: () => AsyncIterable<V2MetadataRow>) {
    this.libraryId = status.libraryId!;
  }

  private hash = async (bytes:Uint8Array) => hex(await this.ctx.crypto.sha256(bytes));

  private async *localRows(dirty: Set<string>): AsyncGenerator<LocalRow> {
    const materialize = watchMaterializer(this.db, this.metadata);
    const source = await SqlBusinessSource.open(this.db, materialize);
    const sources = new Map<string,LocalRow>();
    const books = new Map<string,LocalRow>();
    const reading = new Map<string,LocalRow>();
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
    // A source preference write can be the only dirty locator.
    for (const key of dirty) {
      if (!key.startsWith('source-options:')) continue;
      for (const row of await source.changed('source-options',key.slice('source-options:'.length))) {
        const {kind,logicalId:id,value} = row;
        sources.set(id,{kind,id,value,deleted:!!value.deleted,dirty:true});
      }
    }
    yield* sources.values();
    yield* books.values();
    yield* reading.values();
  }

  private async *items(url: string) {
    let after = 0;
    for (;;) {
      const rows = await this.db.query(`SELECT a.id,a.dedup_key,a.link,a.guid,a.pub_date,a.fetched_at,c.created_at,a.title,
        a.is_read,COALESCE(r.changed_at,0) AS read_at FROM articles a JOIN channels c ON c.id=a.channel_id
        LEFT JOIN article_reading_state r ON r.article_id=a.id WHERE c.url=? AND a.id>? ORDER BY a.id LIMIT 64`,[url,after]);
      if (!rows.length) return;
      for (const row of rows) {
        const id = await rssArticleId({dedupKey:/^[a-f0-9]{64}$/.test(str(row.dedup_key)) ? str(row.dedup_key) : null,
          link:str(row.link),guid:str(row.guid),title:str(row.title)},this.hash);
        const aliases = [id, await this.hash(utf8(id))];
        const published = Date.parse(str(row.pub_date));
        yield {id:row.id,link:row.link,is_read:row.is_read,read_at:row.read_at,aliases,time:published > 0 ? published : num(row.created_at) || num(row.fetched_at)};
      }
      after = num(rows.at(-1)!.id);
    }
  }

  conflicts: ConflictOptions = {
    preserveDetachedCursorItems:true,
    copyId: async () => (await randomOp(this.ctx,{entityId:'copy',entityType:'note',hlc:watchHlc(0,this.device),
      keyVersion:this.status.activeKeyVersion})).opId,
    itemTimes: async id => {
      let times = this.times.get(id);
      if (times) return times;
      times = Object.create(null) as Record<string, number>;
      const row = await this.store.project('channel',id);
      const local = await this.store.intent('channel',id);
      const url = channelUrl(local?.payload ?? row?.payload ?? {});
      if (url) for await (const item of this.items(url)) for (const alias of item.aliases) times[alias] = item.time;
      this.times.set(id,times);
      return times;
    },
    references: intent => this.references(intent),
  };

  private async references(intent: Intent, bodyRefs?: string[]) {
    const p = intent.payload, refs = new Set(bodyRefs), legacy = new Set<string>();
    if (p.deleted) return {};
    const add = async (id: unknown, kind: BlobKind) => {
      if (typeof id !== 'string') return;
      const {manifest} = await openManifest(this.ctx,await this.api.blob(id,undefined,this.libraryId),id,kind);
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
    const previous = await this.store.adoption();
    if (previous?.libraryId !== this.libraryId) return;
    const basis = await businessRevision(this.db);
    return sameBusinessRevision(basis,previous) ? basis : undefined;
  }

  async capture() {
    await installBusinessRevision(this.db);
    const basis = await businessRevision(this.db), previous = await this.store.adoption();
    const adopting = previous?.libraryId !== this.libraryId;
    if (!adopting && sameBusinessRevision(basis,previous)) return basis;
    const dirty = new Set<string>();
    let from = '0';
    if (!adopting && previous?.epoch === basis.epoch) from = previous.revision;
    let after = from;
    for (;;) {
      const keys = await this.db.query(`SELECT table_name,locator,CAST(revision AS TEXT) AS revision FROM syncv2_dirty
        WHERE revision>CAST(? AS INTEGER) ORDER BY revision LIMIT 64`,[after]);
      if (!keys.length) break;
      for (const row of keys) dirty.add(row.table_name+':'+row.locator);
      // A single trigger can enqueue many locators at one revision.
      after = str(keys.at(-1)!.revision);
      for (const row of await this.db.query('SELECT table_name,locator FROM syncv2_dirty WHERE revision=CAST(? AS INTEGER)',[after]))
        dirty.add(row.table_name+':'+row.locator);
    }
    const localDirty = new Set<string>();
    const bridge = this;
    async function* local() {
      const pending = new Map<string,V2MetadataRow>();
      if (adopting && bridge.v2Pending) for await (const row of bridge.v2Pending())
        pending.set(row.kind+'\n'+row.id,row);
      for await (const row of bridge.localRows(dirty)) {
        const key = row.kind+'\n'+row.id;
        const saved = pending.get(key);
        pending.delete(key);
        if (row.dirty || saved) localDirty.add(row.id);
        const at = (value:Payload) => Math.max(num(value.updatedAt),num(value.deletedAt),num(value.readingPositionChangedAt),
          num(value.favoriteChangedAt),num(value.watchLaterChangedAt),num(value.deletionClock));
        yield saved && at(saved.value) > at(row.value) ? saved : row;
      }
      for (const row of pending.values()) {
        localDirty.add(row.id);
        yield row;
      }
    }
    for await (const intent of businessIntents(this.ctx,this.firstVersion,this.device,local(),false))
      await this.captureIntent(intent,basis,localDirty,adopting);
    await this.store.markAdopted(this.libraryId,basis);
    return basis;
  }

  private async captureIntent(local: Intent, basis: BusinessRevision, dirty: Set<string>, adopting: boolean) {
    const {entityType:kind,entityId:id,hlc} = local;
    const remote = await this.store.project(kind,id);
    const pending = await this.store.intent(kind,id);
    const prior = pending?.payload ?? remote?.payload;
    const p = local.payload;
    const changed = dirty.has(id) || dirty.has(channelUrl(p));
    if (pending ? pending.hlc >= hlc : await this.store.hasIntent(kind,id)) return;
    if (p.deleted && !prior) return;
    const expectedVersion = remote?.envelope.revision ?? '0';
    let next: Intent = {...local, expectedVersion};
    switch (kind) {
      case 'note': {
        const sameContent = prior?.contentSha256 === p.contentSha256 ||
          typeof prior?.markdown === 'string' && prior.markdown === p.markdown;
        if (prior && sameContent && ['title','folderId','pinned','deleted'].every(key => prior[key] === p[key])) return;
        const differsFromBase = p.baseContentHash !== p.contentHash;
        if (prior && remote && !remote.envelope.deleted && !changed && !differsFromBase && hlc <= remote.envelope.hlc) return;
        // Force a conflict copy if the memo and its server ancestor diverged.
        if (remote && !remote.envelope.deleted && !sameContent && !p.deleted &&
            ((adopting && (changed || differsFromBase)) || (p.baseContentHash !== remote.payload.contentSha256)))
          next.expectedVersion = '0';
        const known = Array.isArray(prior?.attachments) ? prior.attachments as Payload[] : [];
        const attachments: Payload[] = [];
        const attachmentRefs: string[] = [];
        for (const key of p.deleted ? [] : noteAssetKeys(str(p.markdown))) {
          const existing = known.find(asset=>asset.assetId===key);
          if (existing) {
            attachments.push(existing);
            continue;
          }
          if (!this.metadata.cloudNoteAsset) throw Error('cloud_note_assets_unavailable');
          const bytes = await this.metadata.cloudNoteAsset(key);
          const result = await stageNoteBlob(this.ctx,this.api,this.libraryId,this.status.activeKeyVersion,'attachment',bytes);
          if (!result.manifestCid) throw Error('cloud_note_asset_missing');
          attachmentRefs.push(...result.cids);
          attachments.push({assetId:key,mime:'application/octet-stream',originalFilename:key,bytes:bytes.length,
            manifestCid:result.manifestCid,legacyCarrierId:null});
        }
        if (p.deleted) break;
        next = await stageNoteBody(this.ctx,this.api,this.libraryId,this.status.activeKeyVersion,{...next,
          payload:{...prior,...p,createdAtMs:num(p.createdAt),updatedAtMs:num(p.updatedAt),deletedAtMs:num(p.deletedAt),attachments}});
        next = {...next,...await this.references(next,[...(next.referencedCids ?? []),...attachmentRefs])};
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
        if (prior && ['starred','readLater','independent','deleted'].every(key=>!!prior[key]===!!p[key])) return;
        if (prior && str(prior.updatedHlc) >= str(p.updatedHlc)) return;
        next.payload = {...p, ...(prior ? {highlights:prior.highlights ?? [],deletedHighlightIds:prior.deletedHighlightIds ?? [],
          bodyManifestCid:prior.bodyManifestCid ?? null} : {})};
        next = {...next,...await this.references(next)};
        break;
      case 'channel_cursor':
        if (prior && !prior.deleted) {
          // Keep archived sparse entries even if the feed no longer returns them.
          const times = await this.conflicts.itemTimes(id);
          const cursor = p as unknown as ChannelCursor;
          const existing = prior as unknown as ChannelCursor;
          for (const [item, stamp] of Object.entries(cursor.itemStamps)) {
            const alias = await this.hash(utf8(item));
            if (Object.hasOwn(existing.itemStamps,alias)) {
              delete cursor.itemStamps[item];
              cursor.itemStamps[alias] = stamp;
              cursor.extraReadItemIds = cursor.extraReadItemIds.map(id=>id===item ? alias : id);
              cursor.unreadExceptionItemIds = cursor.unreadExceptionItemIds.map(id=>id===item ? alias : id);
            }
          }
          next.payload = {...prior,...mergeChannelCursor(cursor,existing,times,true)};
          if (canonical(next.payload) === canonical(prior)) return;
        }
        break;
      case 'book':
        // Watch never repacks book bodies: keep local-only books without a cloud body pointer off the cloud.
        if (!prior && !p.deleted && !p.legacyBody && !p.bodyManifestCid) return;
        if (prior && p.title === prior.title && !!p.deleted === !!prior.deleted) return;
        if (prior && !changed && hlc <= (remote?.envelope.hlc ?? '')) return;
        next.payload = prior ? {...prior,title:p.title ?? prior.title,deleted:!!p.deleted,updatedAtMs:millis(hlc)} : p;
        next = {...next,...await this.references(next)};
        break;
      case 'book_progress':
        if (prior && !prior.deleted) {
          next.payload = {...mergeBookProgress(p as unknown as BookProgress,prior as unknown as BookProgress)};
          if (canonical(next.payload) === canonical(prior)) return;
        } else {
          const owner = await this.store.project('book', id);
          if (!owner || owner.envelope.deleted) return;
        }
        break;
    }
    await this.store.queue(compactTombstone(next),basis);
  }

  async project(basis: BusinessRevision) {
    for (const kind of kinds) for await (const row of this.store.businessRows(kind)) {
      const {entityId:id} = row.envelope;
      if (await this.store.hasIntent(kind,id)) continue;
      const reapply = kind === 'channel_cursor' || kind === 'bookmark';
      if (!reapply && await this.store.businessApplied(this.libraryId,row)) continue;
      for await (const statements of this.statements(row)) {
        if (!statements.length) continue;
        await this.store.commitBusiness(this.libraryId,basis,row,statements,false);
        basis = (await this.store.adoption())!;
      }
      if (!reapply) await this.store.commitBusiness(this.libraryId,basis,row,[],true);
    }
  }

  private async sourceUrl(id: string, payload: Payload) {
    const url = channelUrl(payload);
    if (url) return url;
    let after = '';
    for (;;) {
      const rows = await this.db.query(`SELECT url FROM sync_source_states WHERE url>?
        UNION SELECT url FROM channels WHERE url>? ORDER BY url LIMIT 64`,[after,after]);
      if (!rows.length) return '';
      for (const row of rows) {
        after = str(row.url);
        let identity: string;
        try { identity = canonicalRssUrl(after,false); } catch { continue; }
        if (await naturalId(this.ctx,this.firstVersion,'channel',identity) === id) return after;
      }
    }
  }

  private async *statements(row: Row): AsyncGenerator<Statement[]> {
    const {entityType:kind,entityId:id,deleted,hlc} = row.envelope;
    const p = row.payload, at = Math.max(num(p.updatedAtMs ?? p.updatedAt),num(p.deletedAtMs ?? p.deletedAt),millis(hlc));
    if (kind === 'note') {
      if (deleted) {
        yield [{sql:'UPDATE memo_notes SET deleted=1,deleted_at=?,updated_at=? WHERE note_id=?',
          params:[num(p.deletedAtMs ?? p.deletedAt) || at,at,id]}];
        return;
      }
      const markdown = await readNoteBody(this.ctx,this.api,this.libraryId,p);
      const contentHash = await this.hash(utf8(markdown));
      if (this.metadata.mergeCloudNoteAsset) for (const asset of (p.attachments ?? []) as Payload[]) {
        if (typeof asset.manifestCid !== 'string' || !noteAssetKeys(markdown).has(str(asset.assetId))) continue;
        const bytes = await readNoteBlob(this.ctx,this.api,this.libraryId,asset.manifestCid,'attachment',asset.bytes);
        await this.metadata.mergeCloudNoteAsset(str(asset.assetId),bytes);
      }
      yield noteUpsert({noteId:id,folderId:p.folderId ?? null,title:str(p.title),markdown,plainText:phoneNotePlainText(markdown),
        contentHash,baseContentHash:contentHash,baseMarkdown:markdown,pinned:!!p.pinned,
        createdAt:num(p.createdAtMs ?? p.createdAt) || at,updatedAt:at,modifiedBy:str(p.modifiedBy || this.device),
        deleted,deletedAt:deleted ? num(p.deletedAtMs ?? p.deletedAt) || at : 0});
    } else if (kind === 'folder') {
      if (deleted && !p.name) {
        yield [{sql:'UPDATE memo_folders SET deleted=1,deleted_at=?,updated_at=? WHERE folder_id=?',
          params:[num(p.deletedAtMs ?? p.deletedAt) || at,at,id]}];
        return;
      }
      yield [upsert('memo_folders',['folder_id','name','sort_order','updated_at','modified_by','deleted','deleted_at'],
        [id,str(p.name),num(p.sortOrder),at,str(p.modifiedBy || this.device),+deleted,deleted ? num(p.deletedAtMs ?? p.deletedAt) || at : 0],['folder_id'])];
    } else if (kind === 'channel') {
      const url = await this.sourceUrl(id,p);
      if (!url || isImportedContentUrl(url)) return;
      const title = str(p.title || url), description = str(p.description), site = str(p.siteUrl), icon = p.iconUrl ?? p.imageUrl ?? null;
      const added = num(p.addedAtMs ?? p.createdAt), sort = num(p.sortOrder), pinned = +(!!(p.pinned ?? p.isPinned));
      const statements = [upsert('sync_source_states',['url','source_device_id','title','description','site_url','image_url','created_at','updated_at','sort_order','is_pinned','deleted','deleted_at'],
        [url,this.device,title,description,site,icon,added,at,sort,pinned,+deleted,deleted ? num(p.deletedAtMs ?? p.deletedAt) || at : 0],['url'])];
      if (deleted) statements.push({sql:'DELETE FROM channels WHERE url=?',params:[url]});
      else {
        statements.push(upsert('channels',['url','title','description','image_url','created_at','sort_order','is_pinned'],
          [url,title,description || site,icon,added,-sort,pinned],['url']));
        for (const [field,table,column] of [['useOriginalContent','source_preferences','use_original_content'],
          ['continuePlaybackInBackground','source_media_preferences','continue_in_background']]) {
          if (Object.hasOwn(p,field)) statements.push({sql:`INSERT INTO ${table}(channel_id,${column}) SELECT id,? FROM channels WHERE url=?
            ON CONFLICT(channel_id) DO UPDATE SET ${column}=excluded.${column}`,params:[+!!p[field],url]});
        }
      }
      yield statements;
    } else if (kind === 'channel_cursor' && !deleted) {
      const channel = await this.store.project('channel',id);
      if (!channel || channel.envelope.deleted) return;
      const cursor = p as unknown as ChannelCursor;
      for await (const item of this.items(channelUrl(channel.payload))) {
        const read = cursorRead(cursor,item.aliases,item.time);
        if (read === Boolean(item.is_read)) continue;
        const clock = Math.max(millis(cursor.readCursorHlc), ...item.aliases.map(id=>millis(cursor.itemStamps[id]?.read.hlc)));
        if (!clock || clock < num(item.read_at)) continue;
        yield [
          {sql:'UPDATE articles SET is_read=? WHERE id=?',params:[+read,item.id]},
          {sql:`INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash)
            SELECT id,reading_progress,?,0,'' FROM articles WHERE id=? ON CONFLICT(article_id) DO UPDATE SET changed_at=excluded.changed_at`,
            params:[clock,item.id]},
        ];
      }
    } else if (kind === 'bookmark') {
      yield* this.bookmark(row);
    } else if (kind === 'book') {
      const [record] = await this.db.query('SELECT state_json FROM sync_books WHERE book_id=?',[id]);
      if (!record) return; // A cloud-only book is served by the sync3: shelf and demand reader.
      const previous = JSON.parse(str(record.state_json));
      const title = str(p.title || previous.title), state = {...previous,title,deleted,updatedAt:at,deletedAt:deleted ? at : 0};
      yield [
        {sql:'UPDATE sync_books SET state_json=? WHERE book_id=?',params:[canonical(state),id]},
        {sql:"UPDATE channels SET title=? WHERE url IN (SELECT channel_url FROM sync_book_aliases WHERE book_id=? AND channel_url!='https://watchrss.local/import-content')",params:[title,id]},
      ];
    } else if (kind === 'book_progress' && !deleted) {
      yield* this.bookProgress(id,p as unknown as BookProgress);
    }
  }

  private async *bookmark(row: Row): AsyncGenerator<Statement[]> {
    const p = row.payload, deleted = row.envelope.deleted;
    const channel = typeof p.channelId === 'string' ? await this.store.project('channel',p.channelId) : undefined;
    const url = channel && !channel.envelope.deleted ? channelUrl(channel.payload) : 'watchrss://phone-imports';
    const itemId = str(p.itemId || p.articleId);
    let localId: unknown;
    for await (const item of this.items(url)) {
      if (item.aliases.includes(itemId) || (p.url && p.url === item.link)) { localId = item.id; break; }
    }
    // An archived saved item can arrive before its RSS entry. Materialize a
    // metadata-only row and let native fetching fill its preview/body later.
    if (localId === undefined && !deleted && p.url) {
      const key = /^[a-f0-9]{64}$/.test(itemId) ? itemId : await rssArticleId(str(p.url),this.hash);
      yield [
        {sql:'INSERT OR IGNORE INTO channels(url,title,created_at) VALUES(?,?,?)',params:[url,'已保存',num(p.publishedAtMs)]},
        {sql:`INSERT OR IGNORE INTO articles(channel_id,title,link,dedup_key,fetched_at)
          SELECT id,?,?,?,? FROM channels WHERE url=?`,params:[str(p.title),str(p.url),key,num(p.publishedAtMs),url]},
      ];
      [localId] = (await this.db.query('SELECT a.id FROM articles a JOIN channels c ON c.id=a.channel_id WHERE c.url=? AND a.dedup_key=?',[url,key])).map(r=>r.id);
    }
    if (localId === undefined) return;
    const clock = millis(p.updatedHlc ?? row.envelope.hlc);
    for (const [type,flag] of [['favorite','starred'],['watchLater','readLater']] as const) {
      const saved = !deleted && Boolean(p[flag] || (type === 'favorite' && p.independent));
      if (!saved && !(await this.db.query('SELECT 1 FROM article_saved_states WHERE article_id=? AND save_type=?',[localId,type])).length) continue;
      yield [{
        sql:`INSERT INTO article_saved_states(article_id,save_type,saved,changed_at,sort_order) VALUES(?,?,?,?,?)
          ON CONFLICT(article_id,save_type) DO UPDATE SET saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order
          WHERE article_saved_states.changed_at<excluded.changed_at OR
            (article_saved_states.changed_at=excluded.changed_at AND article_saved_states.saved!=excluded.saved)`,
        params:[localId,type,+saved,clock,-(num(p.savedAtMs) || clock)],
      },{sql:`UPDATE articles SET is_saved=(SELECT COALESCE(MAX(saved),0) FROM article_saved_states WHERE article_id=? AND save_type='favorite')
        WHERE id=? AND is_saved!=(SELECT COALESCE(MAX(saved),0) FROM article_saved_states WHERE article_id=? AND save_type='favorite')`,params:[localId,localId,localId]}];
    }
  }

  private async *bookProgress(id: string, progress: BookProgress): AsyncGenerator<Statement[]> {
    let after = 0;
    for (;;) {
      const aliases = await this.db.query(`SELECT DISTINCT chapter_index FROM sync_book_aliases WHERE book_id=? AND chapter_index>?
        ORDER BY chapter_index LIMIT 24`,[id,after]);
      if (!aliases.length) return;
      const statements: Statement[] = [];
      for (const alias of aliases) {
        const chapter = num(alias.chapter_index);
        const stamps = progress.ordinalStamps[chapter];
        const read = progress.extraRead.includes(chapter) || chapter <= progress.readMaxOrdinal && !progress.unreadExceptions.includes(chapter);
        const starred = progress.starredOrdinals.includes(chapter);
        const selected = progress.currentOrdinal === chapter;
        const clock = millis(selected ? progress.cursorHlc : stamps?.read?.hlc ?? progress.readMaxHlc);
        if (read || stamps?.read || selected) {
          statements.push({sql:`UPDATE articles SET is_read=? WHERE id IN (SELECT item_id FROM sync_book_aliases WHERE book_id=? AND chapter_index=?)`,
            params:[+read,id,chapter]});
        }
        if (selected) statements.push({sql:`INSERT INTO article_reading_state(article_id,progress,changed_at,position_bytes,position_hash)
          SELECT item_id,?,?,?,'' FROM sync_book_aliases WHERE book_id=? AND chapter_index=? AND item_id IS NOT NULL
          ON CONFLICT(article_id) DO UPDATE SET progress=excluded.progress,changed_at=excluded.changed_at,position_bytes=excluded.position_bytes,state_json=NULL`,
          params:[progress.currentProgressMicros/1e6,clock,progress.currentOffsetBytes,id,chapter]});
        if (starred || stamps?.starred) {
          const at = millis(stamps?.starred?.hlc);
          statements.push({sql:`INSERT INTO article_saved_states(article_id,save_type,saved,changed_at,sort_order)
            SELECT item_id,'favorite',?,?,? FROM sync_book_aliases WHERE book_id=? AND chapter_index=? AND item_id IS NOT NULL
            ON CONFLICT(article_id,save_type) DO UPDATE SET saved=excluded.saved,changed_at=excluded.changed_at,sort_order=excluded.sort_order`,
            params:[+starred,at,-at,id,chapter]});
        }
        if (read || starred || selected || stamps?.read || stamps?.starred) {
          const [old] = await this.db.query('SELECT state_json FROM sync_book_reading WHERE book_id=? AND chapter_index=?',[id,chapter]);
          const state = old ? JSON.parse(str(old.state_json)) : {};
          const value = selected ? progress.currentProgressMicros/1e6 : num(state.readingProgress);
          const offset = selected ? progress.currentOffsetBytes : num(state.readingPositionBytes);
          const hash = str(state.readingPositionContentHash);
          const reading = {...state,bookId:id,chapterIndex:chapter,isRead:read,readingProgress:value,
            readingPositionBytes:offset,readingPositionContentHash:hash,readingPositionChangedAt:clock,sourceDeviceId:this.device};
          const starAt = millis(stamps?.starred?.hlc);
          if (starred || stamps?.starred) Object.assign(reading,{favoriteSaved:starred,favoriteChangedAt:starAt,
            favoriteSortOrder:starAt,favoriteSourceDeviceId:this.device});
          const fields = ['book_id','chapter_index','state_json','is_read','progress','clock','position','hash','source'];
          const values = [id,chapter,JSON.stringify(reading),+read,value,clock,offset,hash,this.device];
          if (starred || stamps?.starred) {
            fields.push('favorite_saved','favorite_clock','favorite_order','favorite_source','favorite_source_order');
            values.push(+starred,starAt,starAt,this.device,this.device);
          }
          statements.push(upsert('sync_book_reading',fields,values,['book_id','chapter_index']));
        }
        if (progress.deletedOrdinals.includes(chapter)) statements.push(
          {sql:'INSERT OR IGNORE INTO sync_book_delete_members VALUES(?,?)',params:[id,chapter]},
          {sql:'DELETE FROM articles WHERE id IN (SELECT item_id FROM sync_book_aliases WHERE book_id=? AND chapter_index=?)',params:[id,chapter]});
        if (starred || stamps?.starred) statements.push({sql:`UPDATE articles SET is_saved=? WHERE id IN
          (SELECT item_id FROM sync_book_aliases WHERE book_id=? AND chapter_index=?)`,params:[+starred,id,chapter]});
      }
      yield statements;
      after = num(aliases.at(-1)!.chapter_index);
    }
  }
}
