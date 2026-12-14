import {repairEncodedRssBodies} from './core/encoded-body-repair';
import {bindOfflineDownloads, invalidateOfflineStatus} from "./reader/offline-download.ts";
import {OfflineQueue} from "./sync-v3/offline-queue.ts";
import {importedReaderHandle} from "./reader/imported-speech.ts";
import {recordFailureDiagnostic} from './cloud/record-diagnostic';
import {mergeBookShelf} from './sync-v3/book-shelf';
import {openWatchV3Books,readSyncV3PendingBookChapter,resolveSyncV3BookChapterId} from "./sync-v3/book-reader.ts";
import {bookIdPrefix,isSyncV3Book,syncV3BookSource} from "./sync-v3/book-id.ts";
import {notifyNotesChanged as publishNotesChanged} from './notes/changes';
import {teenModeEnabled} from './settings/teen-mode.ts';
import {allowsRssFetch,allowsRssSource,isRestrictedMediaUrl,TEEN_RSS_DISABLED} from './settings/teen-mode-policy.ts';
import {NoteAssetFileIndex} from './notes/asset-files';
import {registerNoteAssetPath} from './notes/presentation';
import {idleHit} from './diagnostics/idle-counters';
import {clearCloudSqlState} from './cloud/state-sql';
import {createNoteAssetStat,createNoteAssetReader,createNoteAssetWriter,createNoteAssetCollector} from './notes/cloud-assets';
import {attachReaderBodyError,getReaderBodyError,readReaderBody} from './reader/body-state.ts';
import {logContentDownloadError} from './ui/content-downloading.ts';
import {querySyncPages} from './sync/sql-pages.ts';
import {readNovelDirectory} from "./reader/novel.ts";
import {followCurrentReaderTheme} from './browser/open';
import {acquireRssFeed,type RssFetchPurpose,type RssAcquisitionMode} from './rss/acquisition';
import {OfflineMediaQueue} from './reader/offline-queue';
import {yieldWorkTurn} from "@podjs/framework/text-layout";
import {mapArticle,readReaderMetadata} from "./reader/metadata";
import {SqlDomainVectorStore} from './sync/domain-fast-path';
import {createDomainExternalState} from './sync/domain-external-state';
import {hashJavaText} from './sync/article-export';
import {createBookFiles} from './books/files-port';
import {bookFileWork,importBookPackage} from './sync/library-binary/book-import';
import {isLocalOnlyRssSource} from './cloud/rss-identity';
import {resolvePoolFeed,resolvePoolArticle,poolFeedXml} from './cloud/rss-pool';
import {createCloudAccountTransport,createCloudTransport} from './cloud/transport';
import {watchAppVersion} from './core/app-version';
import {LibraryClearOperation,LibraryClearError,type LibraryClearOptions} from './core/library-clear';
import {LIBRARY_CONTENT_ROOTS,clearPrivateContentFiles} from './core/clear-private-files';
import {requestFeedText} from "./rss/site-challenge.ts";
import { feedRequest } from "./core/feed-request";
import {decodeUtf8Async} from "@podjs/framework/bytes";
import {traceServiceWork} from "@podjs/framework/service-trace";
import {subscribeLibraryMutations,notifyLibrarySqlCommit,type LibraryMutationKind} from './core/library-mutations';
import {startupMark,startupStep} from "./core/startup-trace.ts";
import {appLogger} from './logs/app-logger.ts';
import {migrateDouyinOriginalMode} from "./douyin/original-mode.ts";
import {ImportedArticleDeletion} from "./core/imported-article-deletion.ts";
import {ExternalSavedStore} from "./core/external-saved.ts";
import {DouyinSavedStore} from "./douyin/saved.ts";
import {readTokenUsageForSync,readTokenUsagePage} from './sync/token-usage.ts';
import {builtinForInput,type BuiltinChannel} from './core/builtin-channels.ts';
import {managedCache} from './cache/host.ts';
import {readSavedLinks,type SavedLinkType} from './sync/saved-links.ts';
import {SqlLibrarySessionRepository,type RemovedLibraryContent} from "./sync/library-repository.ts";
import {importedTextWriter} from "./reader/imported-text-storage.ts";
import {SqlSourceSyncStore} from "./sync/source-store.ts";
import {SqlLocalRssActions} from "./sync/local-rss-actions.ts";
import {ensureSyncDevice,prepareLocalSaveAlias} from "./sync/local-identity.ts";
import {hostArticleBodyCodec,hostSyncText,reencodeStoredArticleBodies} from "./sync/article-body-host.ts";
import {SqlReadingProgressStore} from "./reader/sql-progress.ts";
import {normalizeReadingProgress,ReadingProgressStore} from "./reader/progress.ts";
import {hasCapability} from "@podjs/framework/watch";
import {kv} from "@podjs/framework/watch";
import {readUsage,clearUsage,subscribeUsageChanges} from "./llm/usage.ts";
import { ImportedTextStore, importedTextFileName } from "./reader/imported-text.ts";
import { importedSpeechSource } from "./reader/imported-speech.ts";
import {createHostWatchDisclosureLoader} from "./llm/ai-disclosure-host.ts";
import {createSummarySession,summaryAccountStore} from "./llm/runtime.ts";
import {readCloudAccountStatus,subscribeCloudAccountStatus} from './cloud/status';
import {accountStatusSnapshot} from "./account/status.ts";
import {ArticlePreparation} from './reader/article-preparation';
import {memoryPressureLevel,onMemoryTrim} from '@podjs/framework/memory';
import { appendArticleMedia, reusableArticleContent, buildArticleBlocksAsync } from "./reader/media.ts";
import {readOfflineMedia} from "./reader/offline-media.ts";
import { isDeletableLocalContentChannel, isImportedContentUrl } from "./core/imported-content.ts";
import { OriginalContentCache, type OriginalDownload } from "./reader/original-cache.ts";
import { parseContent, contentText } from "./reader/content.ts";
import { ReaderSpeech } from "./reader/speech.ts";
import {ConfiguredSpeechPort} from './tts/speech-port.ts';
import {TtsConfigStore} from './tts/config-store.ts';
import {ttsTransport} from './tts/transport.ts';
import { searchSnippet } from "./rss/search-snippet.ts";
import {normalizeAddChannelUrl,validAddChannelUrl} from "./rss/add-channel.ts";
import { MemoRepository } from "./notes/index.ts";
import { uri, sqlite, textInput, http, hostOperation, type DownloadResult, fileChunks, base64ToBytes, utf8ToString, delay } from "@podjs/framework/services";
import { initializeSchema, WatchRssRepository, parseFeed, resolveUrl } from "./core/index.ts";
import type { SqlCancellationCheck, SqlDatabase, SqlParams } from "./core/types.ts";
import type { AppServices, Article, ArticleQuery, Note, AddChannelPreview } from "./ui/service.ts";

export async function getTokenUsagePageForSync(options:Parameters<typeof readTokenUsagePage>[1]){await init();return readTokenUsagePage(db,options);}
export async function getTokenUsageForSync(limit:number){await init();return readTokenUsageForSync(db,limit);}
export async function getSavedLinksForSync(type:SavedLinkType):Promise<string[]> {
  await init();
  return readSavedLinks(db,type);
}

let libraryWriteBlocked=false;
const assertLibraryWritable=()=>{if(libraryWriteBlocked)throw new LibraryClearError('clear_library_busy');};
async function executeLibraryMutation(sql:string,params?:SqlParams,traceLabel?:string,kind?:LibraryMutationKind){
 const count=await sqlite.executeChanges(sql,params as (string|number|null)[],traceLabel);
 notifyLibrarySqlCommit([{sql}],[count],kind);
}
type SqlStatements=Parameters<SqlDatabase['transaction']>[0];
async function commitLibraryChanges(statements:SqlStatements,kind?:LibraryMutationKind){
 const counts=await sqlite.transactionChanges(statements as {sql:string;params?:(string|number|null)[]}[]);
 notifyLibrarySqlCommit(statements,counts,kind);
 return counts;
}
const clearDatabase: SqlDatabase = {
  query: (sql, params, traceLabel) => sqlite.query(sql, params as (string | number | null)[],traceLabel),
  execute: (sql,params,traceLabel)=>executeLibraryMutation(sql,params,traceLabel),
  transaction: async statements => {await commitLibraryChanges(statements);},
  transactionChanges: statements=>commitLibraryChanges(statements),
};
export const db:SqlDatabase={query:clearDatabase.query,execute:async(...args)=>{assertLibraryWritable();return clearDatabase.execute(...args);},transaction:async statements=>{assertLibraryWritable();return clearDatabase.transaction(statements);},transactionChanges:async statements=>{assertLibraryWritable();return clearDatabase.transactionChanges!(statements);},async transactionChangesCancellable(statements,onCancel){
 assertLibraryWritable();
 // The host's SQL worker checks this request's CancellationSignal before
 // starting, between statements, and before marking the transaction successful.
 const operation=hostOperation<number[]>('sql.transaction',{statements,reportChanges:true});
 const stop=onCancel(()=>operation.cancel('user_back'));
 try{const counts=await operation.result;notifyLibrarySqlCommit(statements,counts);return counts;}
 finally{stop();}
}};
export async function commitGuardedLibraryTransfer(channel:string,epoch:number,statements:Parameters<SqlDatabase['transaction']>[0]){
 assertLibraryWritable();
 const counts=await sqlite.transactionChangesGuarded(channel,epoch,statements as Parameters<typeof sqlite.transactionChangesGuarded>[2]);
 notifyLibrarySqlCommit(statements,counts);
 return counts;
}
export async function commitDurableLibraryTransfer(statements:Parameters<SqlDatabase['transaction']>[0]){
 assertLibraryWritable();
 const counts=await sqlite.transactionChangesFull(statements as Parameters<typeof sqlite.transactionChangesFull>[0]);
 notifyLibrarySqlCommit(statements,counts);
}
export async function commitGuardedLibrarySession(statements:Parameters<SqlDatabase['transaction']>[0],check:SqlCancellationCheck){
 assertLibraryWritable();check();
 const operation=hostOperation<number[]>('sql.transactionFull',{statements,reportChanges:true});
 const stop=check.onCancel?.(()=>operation.cancel('user_back'));
 try{const counts=await operation.result;notifyLibrarySqlCommit(statements,counts);return counts;}
 finally{stop?.();}
}
export const noteAssetFiles=new NoteAssetFileIndex(db);
registerNoteAssetPath(key=>noteAssetFiles.path(key));
const externalSavedStore=new ExternalSavedStore(db,id=>prepareLocalSaveAlias(db,id,hostSyncText,hostArticleBodyCodec));
const douyinSavedStore=new DouyinSavedStore({get:async key=>kv.get<string>(key)??null,set:async(key,value)=>{kv.set(key,value);},remove:async key=>{kv.delete(key);}},Date.now,externalSavedStore);
/** Start database setup at JS start, in parallel with the startup gate; later calls share it. */
export function warmServices():void{void init().catch(()=>{});}
export async function getExternalSavedStore(){await init();return externalSavedStore;}
export async function getDouyinSavedStore(){await init();return douyinSavedStore;}
export const memoRepository = new MemoRepository({...db,async execute(sql,params,traceLabel){
  assertLibraryWritable();
  // The repository uses execute for local edits and transactions for incoming data.
  await executeLibraryMutation(sql,params,traceLabel,'local-memo');
}}, "podjs-watch");
let ready: Promise<void> | undefined;
function init(): Promise<void> { idleHit(20);return ready ??= (async()=>{idleHit(21);
  const fresh=await startupStep('init.probe',async()=>!(await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='channels'")).length);
  await startupStep('init.schema',()=>initializeSchema(clearDatabase,{seedBuiltinChannels:fresh}));
  await startupStep('init.syncDevice',()=>ensureSyncDevice(clearDatabase,async()=>base64ToBytes((await hostOperation<{bytesBase64:string}>("crypto.random",{bytes:16}).result).bytesBase64)));
  if((await clearDatabase.query('SELECT id FROM library_clear_journal WHERE id=1')).length){
    libraryWriteBlocked=true;
    await libraryRecoveryOperation.run(false,{},async control=>{
      if(!(await hostOperation<{acquired:boolean}>('cloud.acquire',{localTransferOwner:true}).result).acquired)throw new LibraryClearError('clear_library_busy');
      try{await libraryRepository().resumeLibraryClear(control,clearDatabase);}finally{await hostOperation('cloud.release',{}).result;}
    });
    libraryWriteBlocked=false;offlineMediaQueue.resume();
  }
  // Retry committed deletions after process interruption; keep failed work queued.
  await startupStep('init.deletionCleanup',()=>new ImportedArticleDeletion(db,hostSyncText,hostArticleBodyCodec,fileChunks,itemId=>originalCache.cancelItems([String(itemId)])).cleanupPending().catch(()=>{}));
  // Native seeds only on database creation. Never revive a channel deleted from an existing library.
  const legacyHidden=kv.get<unknown>('media.hidden-channels');
  if(Array.isArray(legacyHidden)){
    for(const platform of ['bili','douyin']){
      if(!legacyHidden.includes(platform))continue;
      const url=`builtin:${platform}`,row=(await db.query('SELECT id FROM channels WHERE url=?',[url]))[0];
      if(row){const id=Number(row.id),itemIds=(await querySyncPages(db,'SELECT id FROM articles WHERE channel_id=? ORDER BY id',[id])).map(item=>Number(item.id));await repo.removeChannel(id);await cleanupRemovedContent({itemIds,channels:[{id,url}]});}
    }
    kv.delete('media.hidden-channels');
  }
  await startupStep('init.douyinMode',()=>migrateDouyinOriginalMode(db,kv));
  await startupStep('init.douyinSaved',()=>douyinSavedStore.migrate());
  startupMark('services.ready');
  startOfflineMediaQueue();
  startLocalRssPromotion();
  followCurrentReaderTheme();
  if(!kv.get('watchrss.rss-html-envelope-repair.v1'))void yieldWorkTurn().result.then(()=>repairEncodedRssBodies(db)).then(()=>kv.set('watchrss.rss-html-envelope-repair.v1',true)).catch(()=>appLogger.w('RssBodyRepair','Deferred repair failed; will retry'));
})().catch(error => { ready = undefined; throw error; }); }
async function insertBuiltin(builtin:BuiltinChannel,now=Date.now()):Promise<import('./ui/service.ts').Channel>{
  const existing=(await db.query("SELECT id,url,title,description FROM channels WHERE url=?",[builtin.url]))[0];
  if(existing)return {id:String(existing.id),url:String(existing.url),title:String(existing.title),description:existing.description==null?null:String(existing.description)};
  await db.transaction([
    {sql:"INSERT OR IGNORE INTO channels(url,title,description,created_at,sort_order,is_pinned) VALUES(?,?,?,?,?,0)",params:[builtin.url,builtin.title,builtin.description,now,now]},
    {sql:"INSERT OR IGNORE INTO source_preferences(channel_id,use_original_content) SELECT id,1 FROM channels WHERE url=?",params:[builtin.url]},
  ]);
  const row=(await db.query("SELECT id,url,title,description FROM channels WHERE url=?",[builtin.url]))[0];
  return {id:String(row.id),url:String(row.url),title:String(row.title),description:String(row.description)};
}
let downloadSequence = 0;
let addPreviewSequence=0;
const pendingAddPreviews=new Map<string,{url:string;xml:string|null;builtin:BuiltinChannel|undefined;mode?:RssAcquisitionMode}>();
const activeFeedLoads = new Map<OriginalDownload,string>();
function requireRssFetch(url:string) {
 if(!allowsRssFetch(teenModeEnabled(),url))throw Error(TEEN_RSS_DISABLED);
}
export function cancelRestrictedRssLoads() {
 const cancel=(job:OriginalDownload,url:string)=>{if(!job.cancelled&&!allowsRssFetch(true,url)){job.cancelled=true;job.cancel?.();}};
 for(const [job,url] of activeFeedLoads)cancel(job,url);
 for(const job of refreshJobs.values())if(job.url)cancel(job,job.url);
 for(const [token,preview] of pendingAddPreviews)if(!allowsRssFetch(true,preview.url))pendingAddPreviews.delete(token);
}
async function fetchFeed(url:string,job:OriginalDownload={cancelled:false},purpose:RssFetchPurpose='refresh'){
 requireRssFetch(url);
 activeFeedLoads.set(job,url);
 const check=()=>{if(job.cancelled)throw Error('刷新已取消');};
 const beforeRequest=()=>{requireRssFetch(url);check();};
 try{
  const parsed=await uri.parse(url,'android');
  check();
  const eligible=!builtinForInput(url,parsed.host)&&/^https?:\/\//i.test(url)&&!isImportedContentUrl(url)&&!isLocalOnlyRssSource(url);
  return await acquireRssFeed(url,purpose,eligible,{
   cancelled:()=>job.cancelled,
   pool:async()=>{
    check();
    const transport=createCloudTransport(<T>(method:string,args:Record<string,unknown>)=>{
     if(method==='http.download')beforeRequest();
     const task=hostOperation<T>(method,args);
     if(method==='http.download')job.cancel=()=>task.cancel();
     return task.result;
    },{require:check});
    const accountTransport=createCloudAccountTransport(<T>(method:string,args:Record<string,unknown>)=>
     hostOperation<T>(method,args).result,beforeRequest);
    return poolFeedXml(await resolvePoolFeed(summaryAccountStore,transport,url,watchAppVersion,job,accountTransport));
   },
   direct:async()=>{
    check();
    const request=requestFeedText(url,(cookie,userAgent)=>{
     beforeRequest();
     const download:OriginalDownload={cancelled:false};
     return {result:downloadFeedText(url,download,cookie,userAgent),cancel(){download.cancelled=true;download.cancel?.();}};
    });
    job.cancel=()=>request.cancel();
    return request.result;
   },
  });
 }finally{activeFeedLoads.delete(job);}
}
async function fetchFeedText(url:string,job?:OriginalDownload){return (await fetchFeed(url,job)).xml;}
async function recordRssOrigin(url:string,mode:RssAcquisitionMode){
 if(isImportedContentUrl(url)||isLocalOnlyRssSource(url)||!/^https?:\/\//i.test(url))return;
 if(mode==='local'&&await summaryAccountStore.read())void yieldWorkTurn().result.then(()=>promoteLocalRssSources()).catch(()=>{});
}
async function downloadFeedText(url: string, job:OriginalDownload, cookie:string, userAgent?:string): Promise<string> {
  appLogger.d('Network','RSS fetch');
  const path = `feeds/fetch-${Date.now()}-${++downloadSequence}.xml`;
  try {
    const base=feedRequest(url,path);
    const request=hostOperation<DownloadResult>("http.download",{...base,headers:{...base.headers,...(userAgent?{"User-Agent":userAgent}:{}),...(cookie?{Cookie:cookie}:{})}});
    if(job){job.cancel=()=>request.cancel();if(job.cancelled)request.cancel();}
    const response = await request.result;
    if(job?.cancelled)throw new Error("刷新已取消");
    const bytes = new Uint8Array(response.size);
    let offset = 0;
    while(offset < bytes.length) {
      if(job?.cancelled)throw new Error("刷新已取消");
      const chunk = await fileChunks.read(path,offset);
      const value = traceServiceWork("refresh.base64",()=>base64ToBytes(chunk.dataBase64));
      if(!value.length) throw new Error("订阅下载不完整");
      bytes.set(value,offset); offset += value.length;
    }
    appLogger.d('Network',`download bytes=${bytes.length}`);
    return decodeUtf8Async(bytes,{cancelled:()=>job?.cancelled??false,yield:()=>delay(1).result});
  } catch(error){appLogger.e('Network','RSS fetch failed');throw error;} finally { await fileChunks.remove(path).catch(() => {}); }
}
const sourceSync = new SqlSourceSyncStore(db,{parseUri:hostSyncText.parseUri,parseAndroid:value=>uri.parse(value,"android")});
const repo = new WatchRssRepository(db, fetchFeedText, hydrateStoredContent,id=>prepareLocalSaveAlias(db,id,hostSyncText,hostArticleBodyCodec),async id=>{const device=(await db.query("SELECT device_id FROM sync_local_identity WHERE id=1"))[0];if(!device)throw new Error("同步身份未初始化");return sourceSync.localDeleteStatements(id,String(device.device_id));});
const localRssActions = new SqlLocalRssActions(db,hostSyncText,hostArticleBodyCodec);
const importedTextStore = new ImportedTextStore({
  stat: path => fileChunks.stat(path),
  read: async (path,offset,maxBytes) => base64ToBytes((await fileChunks.read(path,offset,maxBytes)).dataBase64),
  readText: (path,offset,maxBytes) => fileChunks.readText(path,offset,maxBytes),
});

async function hydrateStoredContent(text:string):Promise<string>{
  if(!importedTextFileName(text))return text;
  const handle=await importedTextStore.handle(text);if(!handle)throw new Error("正文文件不可用");
  const chunks:string[]=[];for(let i=0;i<handle.chunkCount;i++){const chunk=await importedTextStore.chunk(handle,i);if(chunk===null)throw new Error("正文文件不可用");chunks.push(chunk);}
  return chunks.join("");
}

const pendingBody = "EXISTS(SELECT 1 FROM article_register_state r WHERE r.item_id=a.id AND r.body_pending=1)";
const localBody = "(length(a.content)>0 OR EXISTS(SELECT 1 FROM article_body_chunks b WHERE b.article_id=a.id AND b.chunk_index=0))";
const originalBody = "EXISTS(SELECT 1 FROM article_original_meta m JOIN article_original_chunks o ON o.article_id=m.article_id AND o.chunk_index=0 WHERE m.article_id=a.id)";
const importedMarkerBody = "(a.content LIKE 'watchrss-watch-content:%' OR EXISTS(SELECT 1 FROM article_body_chunks b WHERE b.article_id=a.id AND b.chunk_index=0 AND b.body LIKE 'watchrss-watch-content:%'))";
const offlineCandidate = `CASE WHEN ${pendingBody} OR
  (a.link LIKE 'https://watchrss.local/import-%' AND ${importedMarkerBody}) OR
  (NOT COALESCE(${localBody},0) AND a.link LIKE 'http%') OR
  (COALESCE((SELECT use_original_content FROM source_preferences WHERE channel_id=a.channel_id),0)=1
    AND a.link LIKE 'http%' AND NOT ${originalBody})
  THEN 1 ELSE 0 END offline_candidate`;

async function localArticleState(id: string) {
  await init();
  return (await db.query(`SELECT a.link,c.url source,${pendingBody} pending,${localBody} native_body,${originalBody} original_body,
    COALESCE((SELECT use_original_content FROM source_preferences WHERE channel_id=a.channel_id),0) original_mode
    FROM articles a JOIN channels c ON c.id=a.channel_id WHERE a.id=?`, [Number(id)]))[0];
}

/** Keep ordinary original-page reads separate from the RSS body. Only a
 * deliberate offline download fills an empty reader body from that cache. */
async function persistRssOfflineBody(id: string, link: string) {
  const item=Number(id);
  const missing = `EXISTS(SELECT 1 FROM articles a WHERE a.id=? AND a.link=? AND
    NOT COALESCE(${localBody},0) AND NOT ${pendingBody} AND ${originalBody})`;
  await db.transaction([
    {sql:`DELETE FROM article_body_chunks WHERE article_id=? AND ${missing}`,params:[item,item,link]},
    {sql:`UPDATE articles SET content=NULL WHERE id=? AND ${missing}`,params:[item,item,link]},
    {sql:`INSERT INTO article_body_chunks(article_id,chunk_index,body)
      SELECT article_id,chunk_index,body FROM article_original_chunks WHERE article_id=? AND ${missing}`,
      params:[item,item,link]},
  ]);
  const row=await localArticleState(id);
  if (!row || row.link!==link || !Number(row.native_body) || Number(row.pending)) throw Error('article_body_unavailable');
}

const localOfflineQueue = new OfflineQueue();
async function bookChapterForItem(id: string) {
  return resolveSyncV3BookChapterId(db, Number(id), openWatchV3Books);
}

async function localBookChannelReadableOffline(id: string) {
  if (!id.startsWith(bookIdPrefix) || id.includes(':', bookIdPrefix.length)) return false;
  const bookId = id.slice(bookIdPrefix.length);
  await init();
  const channelRows = await db.query(
    `SELECT DISTINCT a.channel_id AS id FROM sync_book_aliases ba JOIN articles a ON a.id=ba.item_id WHERE ba.book_id=?
     UNION
     SELECT DISTINCT c.id FROM sync_book_aliases ba JOIN channels c ON c.url=ba.channel_url WHERE ba.book_id=? AND ba.channel_url!='https://watchrss.local/import-content'`,
    [bookId, bookId],
  ).catch(() => [] as Record<string, unknown>[]);
  const channelIds = channelRows.map(r => Number(r.id)).filter(n => Number.isSafeInteger(n) && n > 0);
  if (!channelIds.length) return false;
  for (const channelId of channelIds) {
    const [summary] = await db.query(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN ${pendingBody} THEN 1 ELSE 0 END) pending,
              SUM(CASE WHEN NOT COALESCE(${localBody},0) THEN 1 ELSE 0 END) missing,
              SUM(CASE WHEN ${importedMarkerBody} THEN 1 ELSE 0 END) markers
       FROM articles a WHERE a.channel_id=?`,
      [channelId],
    ).catch(() => [] as Record<string, unknown>[]);
    if (!summary || Number(summary.total) < 1 || Number(summary.pending) > 0 || Number(summary.missing) > 0) continue;
    if (Number(summary.markers) === 0) return true;
    const markerRows = await db.query(
      `SELECT a.id FROM articles a WHERE a.channel_id=? AND ${importedMarkerBody}`,
      [channelId],
    ).catch(() => [] as Record<string, unknown>[]);
    let allValid = markerRows.length > 0;
    for (const row of markerRows) {
      const marker = await importedReaderHandle(db, importedTextStore, String(row.id)).catch(() => ({hasMarker: true, handle: undefined}));
      if (!marker.handle?.byteLength) { allValid = false; break; }
    }
    if (allValid) return true;
  }
  return false;
}

bindOfflineDownloads({
  async status({kind,id}) {
    if (kind === 'book' || isSyncV3Book(id)) {
      const books = await openWatchV3Books().catch(() => undefined);
      const complete = await books?.bookOffline(id).catch(() => false);
      if (complete === true) return 'offline';
      if (kind === 'book' && await localBookChannelReadableOffline(id).catch(() => false)) return 'offline';
      return complete === undefined ? 'unavailable' : 'cloud';
    }
    const row = await localArticleState(id);
    if (!row) return 'unavailable';
    const link = String(row.link ?? '');
    const books = await openWatchV3Books().catch(() => undefined);
    if (Number(row.pending) || isImportedContentUrl(link)) {
      if (!Number(row.pending)) {
        const marker = await importedReaderHandle(db,importedTextStore,id).catch(() => ({hasMarker: true, handle: undefined}));
        if (marker.hasMarker ? !!marker.handle?.byteLength : Number(row.native_body)) return 'offline';
      }
      const chapter = await bookChapterForItem(id).catch(() => undefined);
      if (chapter && await books?.bookOffline(chapter).catch(() => false)) return 'offline';
      if (isImportedContentUrl(link)) return 'cloud';
    } else if (Number(row.original_mode) ? Number(row.original_body) : Number(row.native_body)) return 'offline';
    const manifest = await books?.rssManifest(link,String(row.source)).catch(() => undefined);
    if (manifest && await books?.rssOffline(manifest).catch(() => false)) return 'offline';
    return 'cloud';
  },
  async download({kind,id},report) {
    let milestone = -1;
    const progress=(ratio:number)=>{
      report(ratio);
      const step=Math.floor(ratio*4);
      if(step>milestone){
        milestone=step;
        appLogger.d('OfflineDownload',`${kind} progress=${Math.floor(ratio*100)}`);
      }
    };
    appLogger.d('OfflineDownload',`${kind} queued`);
    const books = await openWatchV3Books().catch(() => undefined);
    const enqueue = books ? books.enqueueOffline.bind(books) : localOfflineQueue.enqueue.bind(localOfflineQueue);
    try {
      await enqueue(async lifetime => {
        if (kind === 'book' || isSyncV3Book(id)) {
          if (!books) throw Error('cloud_account_busy');
          return books.downloadBookOffline(id,progress,lifetime);
        }
        const row = await localArticleState(id);
        if (!row || !lifetime.isCurrent()) throw Error('client_preload_cancelled');
        const link = String(row.link ?? '');
        if (Number(row.pending) || isImportedContentUrl(link)) {
          const chapter = await bookChapterForItem(id);
          if (chapter && books) return books.downloadBookOffline(chapter,progress,lifetime);
        }
        const manifest = await books?.rssManifest(link,String(row.source));
        if (manifest && books) return books.downloadArticleOffline(manifest,progress,lifetime);
        if (Number(row.pending) || isImportedContentUrl(link)) throw Error('article_body_unavailable');
        await originalCache.get(id,lifetime,ratio=>progress(.99*ratio));
        if (!lifetime.isCurrent()) throw Error('client_preload_cancelled');
        if (!Number(row.original_mode)) await persistRssOfflineBody(id,link);
        progress(1);
      });
      appLogger.d('OfflineDownload',`${kind} persisted`);
    } catch (error) {
      appLogger.d('OfflineDownload',`${kind} failed ${recordFailureDiagnostic(error)}`);
      throw error;
    }
  },
});

function mapNote(row: Record<string, unknown>): Note {
  return { id: String(row.id), articleId: String(row.article_id), title: String(row.title ?? "笔记"), body: String(row.body), updatedAt: String(row.updated_at) };
}
const readerSpeech = new ReaderSpeech(new ConfiguredSpeechPort(new TtsConfigStore(),ttsTransport,()=>summaryAccountStore.read()),()=>delay(200).result);
// This store only changes article_reading_state and articles.reading_progress.
// Cloud scheduling still observes the commit. Neither table change creates
// or cancels an offline media job, so leave the queue's retry timer alone.
async function commitReadingProgress(statements:SqlStatements) {
 await init();
 assertLibraryWritable();
 return commitLibraryChanges(statements,'reading-progress');
}
const sqlReadingProgress = new SqlReadingProgressStore({
 query:async(q,p)=>{await init();return db.query(q,p);},
 execute:async(q,p)=>{await init();return db.execute(q,p);},
 transaction:async statements=>{await commitReadingProgress(statements);},
 transactionChanges:commitReadingProgress,
},new ReadingProgressStore({get:async key=>kv.get<string>(key)??null,set:async(key,value)=>{kv.set(key,value);}}));
type DownloadListener = (event: import('./ui/service').ArticleDownloadProgress) => void;
const downloadListeners = new Map<string, Set<DownloadListener>>();
const reportDownload = (id: string): DownloadListener => event => {
  for (const listener of downloadListeners.get(id) ?? []) {
    try { listener(event); } catch { /* UI observers cannot interrupt a read. */ }
  }
};
const articlePreparation=new ArticlePreparation(db,source=>!libraryWriteBlocked&&!libraryClearOperation.running&&
  memoryPressureLevel()===0&&allowsRssSource(teenModeEnabled(),source));
export const services: AppServices = {
  prepareArticleContents(channel,visible,prepareLayout,previous){
    const cancel=articlePreparation.prepare(channel,visible,prepareLayout,previous);
    const trim=onMemoryTrim(4,level=>{if(level>0)cancel();});
    const account=services.subscribeAccountStatus(cancel);
    return ()=>{trim();account();cancel();};
  },
  subscribeArticleDownloadProgress(id, listener) {
    const listeners = downloadListeners.get(id) ?? new Set<DownloadListener>();
    downloadListeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && downloadListeners.get(id) === listeners) downloadListeners.delete(id);
    };
  },
  async readAccountStatus(){return accountStatusSnapshot(await summaryAccountStore.read(),Date.now(),readCloudAccountStatus());},
  subscribeAccountStatus(listener){const account=summaryAccountStore.subscribe(account=>listener({kind:"account",account})),cloud=subscribeCloudAccountStatus(()=>listener({kind:"cloud"}));return ()=>{account();cloud();};},
  readingProgress: sqlReadingProgress,
  syncV3ReadingProgress:{
    async load(id){return (await openWatchV3Books())?.progress(id)??normalizeReadingProgress({});},
    async saveSnapshot(id,value){const books=await openWatchV3Books();if(!books)throw Error('cloud_account_busy');await books.edit(id,{progress:value});},
    async saveSnapshotConfirmed(id,value){const books=await openWatchV3Books();if(!books)throw Error('cloud_account_busy');return await books.edit(id,{progress:value})===true;},
  },
  async retryOfflineMedia(id){await init();return offlineMediaQueue.retry(Number(id));},
  loadImportedTextChunk(handle,index) {return importedTextStore.chunk(handle,index);},
  async getSpeechSource(article,anchor) { await init();return importedSpeechSource(db,importedTextStore,article,anchor); },
  async readSummaryUsage(){await init();return readUsage(db);},
  async clearSummaryUsage(){await init();await clearUsage(db);},
  subscribeSummaryUsage(listener){return subscribeUsageChanges(listener);},
  async hasSummaryAccount(){return !!(await summaryAccountStore.read())?.watchDeviceToken;},
  loadAiDisclosure:createHostWatchDisclosureLoader(),
  createSummary(id,preset,changed,network){return createSummarySession({query:async(sql,params)=>{await init();return db.query(sql,params);},execute:async(sql,params)=>{await init();return db.execute(sql,params);},transaction:db.transaction},id,preset,()=>originalArticle(id),changed,network);},
  async getChannelPlaybackSettings(id) {await init();const row=(await db.query("SELECT EXISTS(SELECT 1 FROM articles WHERE channel_id=? AND (COALESCE(audio_url,'')<>'' OR COALESCE(video_url,'')<>'')) has_media,COALESCE((SELECT continue_in_background FROM source_media_preferences WHERE channel_id=?),0) enabled",[Number(id),Number(id)]))[0];return {hasPlayableMedia:!!Number(row.has_media),continuePlaybackInBackground:!!Number(row.enabled)};},
  async setChannelBackgroundPlayback(id,enabled) {await init();await db.execute("INSERT INTO source_media_preferences(channel_id,continue_in_background) VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET continue_in_background=excluded.continue_in_background",[Number(id),enabled?1:0]);},
  async getChannelOriginalMode(id) { await init(); return (await repo.getSourcePreferences(Number(id))).useOriginalContent; },
  async setChannelOriginalMode(id,enabled) { await init(); await repo.setSourcePreferences(Number(id),{useOriginalContent:enabled}); void refreshChannel(id,true).catch(error=>emitChannel({id,kind:"error",message:String(error)})); },
  async moveChannelToTop(id) { await init(); await localRssActions.moveChannelToTop(Number(id)); },
  async setChannelPinned(id,pinned) { await init(); await localRssActions.setChannelPinned(Number(id),pinned); },
  async markChannelRead(id) { await init(); await localRssActions.markChannelRead(Number(id)); },
  async deleteChannel(id) { await init(); const channel=(await db.query('SELECT id,url FROM channels WHERE id=?',[Number(id)]))[0];if(!channel)return;const itemIds=(await querySyncPages(db,'SELECT id FROM articles WHERE channel_id=? ORDER BY id',[Number(id)])).map(row=>Number(row.id));const job=refreshJobs.get(id);if(job){job.cancelled=true;job.cancel?.();}originalCache.cancelChannel(id);await repo.removeChannel(Number(id));await cleanupRemovedContent({itemIds,channels:[{id:Number(channel.id),url:String(channel.url)}]}); },
  async deleteArticle(id) { await init();await new ImportedArticleDeletion(db,hostSyncText,hostArticleBodyCodec,fileChunks,itemId=>originalCache.cancelItems([String(itemId)])).delete(Number(id));emitChannel({id:"*",kind:"library"}); },
  async clearLocalContent(id) {
    await init();
    const row=(await db.query("SELECT url FROM channels WHERE id=?",[Number(id)]))[0];
    if(!row||!isDeletableLocalContentChannel(String(row.url)))return;
    const job=refreshJobs.get(id);
    if(job){job.cancelled=true;job.cancel?.();await job.promise.catch(()=>{});}
    originalCache.cancelChannel(id);
    const itemIds=(await querySyncPages(db,'SELECT id FROM articles WHERE channel_id=? ORDER BY id',[Number(id)])).map(row=>Number(row.id));
    await repo.clearLocalContent(Number(id));
    await cleanupRemovedContent({itemIds,channels:[]});
    emitChannel({id,kind:"refresh"});
  },
  setOriginalUpdatesPaused(id,paused) { originalCache.setPaused(id,paused); },
  async requestOriginalContents(id,articles) { await init();const channel=(await db.query('SELECT url FROM channels WHERE id=?',[Number(id)]))[0];if(!channel||isImportedContentUrl(String(channel.url))||!allowsRssSource(teenModeEnabled(),String(channel.url)))return;await originalCache.prefetch(id,articles); },
  subscribeChannel(listener) { channelListeners.add(listener);return ()=>channelListeners.delete(listener); },
  async listChannels() { await init(); const local=(await db.query(`SELECT c.*,COALESCE(p.use_original_content,0) use_original_content,
    CASE WHEN s.sort_order IS NOT NULL THEN s.sort_order WHEN c.sort_order<0 THEN -c.sort_order ELSE c.sort_order END logical_sort_order,
    (SELECT COUNT(*) FROM articles a WHERE a.channel_id=c.id AND a.is_read=0) unread_count
    FROM channels c LEFT JOIN source_preferences p ON p.channel_id=c.id
    LEFT JOIN sync_source_states s ON s.url=c.url AND s.deleted=0
    ORDER BY c.is_pinned DESC,logical_sort_order DESC,c.created_at DESC`,[],"home.channels")).map(r => ({ id:String(r.id),title:String(r.title),url:String(r.url),description:r.description == null ? null : String(r.description),imageUrl:r.image_url == null ? null : String(r.image_url),isPinned:Boolean(Number(r.is_pinned)),sortOrder:Number(r.logical_sort_order),createdAt:Number(r.created_at),useOriginalContent:Boolean(Number(r.use_original_content)),lastFetchedAt:r.last_fetched_at == null ? null : Number(r.last_fetched_at),unreadCount:Number(r.unread_count) }));
    const cloud=await openWatchV3Books().then(books=>books?.shelf()).catch(error=>{appLogger.w('CloudShelf',recordFailureDiagnostic(error));return undefined;});
    return cloud?mergeBookShelf(db,local,cloud):local;
  },
  async listNovelChapters(source:string,around?:string) {
    const book=syncV3BookSource(source);
    if(book)return (await openWatchV3Books())?.around(book,around)??[];
    await init();return readNovelDirectory(db,source,async()=>{await yieldWorkTurn().result;});
  },
  async listArticles(query: ArticleQuery = {}) {
    await init();
    const conditions: string[] = [], params: unknown[] = [];
    if(query.channelId&&isSyncV3Book(query.channelId)){
      const limit=Math.max(1,Math.min(201,Math.floor(query.pageSize??30)));
      const offset=Math.max(0,Math.floor(query.offset??Math.max(0,Math.floor(query.page??0))*limit));
      return (await openWatchV3Books())?.directory(query.channelId.slice(bookIdPrefix.length),offset,limit)??[];
    }
    if(teenModeEnabled()) {
      const sources=await db.query("SELECT id,url FROM channels");
      if(teenModeEnabled()) {
        const ids=sources.filter(row=>allowsRssSource(true,String(row.url))).map(row=>Number(row.id));
        if(!ids.length)return [];
        conditions.push(`a.channel_id IN (${ids.map(()=>"?").join(",")})`);
        params.push(...ids);
      }
    }
    if(query.channelId) { conditions.push("a.channel_id=?"); params.push(Number(query.channelId)); }
    const saveType=query.saveType ?? (query.saved ? "favorite" : undefined);
    if(saveType) { conditions.push("s.saved=1 AND s.save_type=?"); params.push(saveType); }
    if(query.query?.trim()) {
      const pattern=`%${query.query.trim().replace(/\\/g,'\\\\').replace(/%/g,'\\%').replace(/_/g,'\\_')}%`;
      conditions.push("(a.title LIKE ? ESCAPE '\\' OR a.description LIKE ? ESCAPE '\\' OR a.content LIKE ? ESCAPE '\\' OR p.summary LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM article_body_chunks b WHERE b.article_id=a.id AND b.body LIKE ? ESCAPE '\\') OR EXISTS (SELECT 1 FROM article_original_chunks o WHERE o.article_id=a.id AND o.body LIKE ? ESCAPE '\\'))");
      params.push(pattern,pattern,pattern,pattern,pattern,pattern);
    }
    // The native feed exposes up to 200 rows plus one lookahead row for hasMore.
    const pageSize = Math.max(1,Math.min(201,Math.floor(query.pageSize ?? 30)));
    const offset = Math.max(0,Math.floor(query.offset ?? Math.max(0,Math.floor(query.page ?? 0))*pageSize));
    params.push(pageSize,offset);
    return (await db.query(`SELECT a.id,a.channel_id,a.title,a.pub_date,a.is_read,a.is_saved,a.link,a.image_url,a.audio_url,a.video_url,p.summary,p.image_url preview_image_url,CASE WHEN p.article_id IS NULL THEN substr(a.content,1,4096) END preview_content,EXISTS(SELECT 1 FROM article_saved_states w WHERE w.article_id=a.id AND w.save_type='watchLater' AND w.saved=1) is_watch_later,substr(a.description,1,2048) description,c.title channel_title,${offlineCandidate}${saveType ? ",c.url channel_url,COALESCE(t.created_at,s.changed_at) saved_at,s.sort_order save_sort_order" : ""} FROM articles a JOIN channels c ON c.id=a.channel_id LEFT JOIN article_previews p ON p.article_id=a.id ${saveType ? "JOIN article_saved_states s ON s.article_id=a.id LEFT JOIN article_saved_entry_times t ON t.article_id=s.article_id AND t.save_type=s.save_type" : ""} ${conditions.length ? "WHERE "+conditions.join(" AND "):""} ORDER BY ${saveType ? "s.sort_order,s.changed_at DESC," : ""} a.fetched_at DESC,a.id DESC LIMIT ? OFFSET ?`, params)).map(mapArticle);
  },
  async searchArticles(channelId,keyword){
    await init();const term=keyword.trim();if(!term||!channelId)return [];
    if(teenModeEnabled()){
      const source=(await db.query("SELECT url FROM channels WHERE id=?",[Number(channelId)]))[0];
      if(!source||!allowsRssSource(teenModeEnabled(),String(source.url)))return [];
    }
    const pattern=`%${term.replace(/\\/g,'\\\\').replace(/%/g,'\\%').replace(/_/g,'\\_')}%`;
    // Native Room searches the complete content/originalContent string. Our long bodies
    // are chunked, so an adjacent-chunk join must also inspect the seam.
    const seam=`substr(b.body,-(length(q.term)-1)) || substr(n.body,1,length(q.term)-1) LIKE q.pattern ESCAPE '\\'`;
    const originalSeam=seam.replaceAll('b.body','o.body').replaceAll('n.body','onext.body');
    const rows=await db.query(`WITH q(term,pattern) AS (VALUES(?,?))
      SELECT a.id,a.channel_id,a.title,a.pub_date,a.is_read,a.is_saved,a.link,a.image_url,a.audio_url,a.video_url,
      substr(p.summary,1,256) summary,p.image_url preview_image_url,substr(a.content,1,256) preview_content,
      EXISTS(SELECT 1 FROM article_saved_states w WHERE w.article_id=a.id AND w.save_type='watchLater' AND w.saved=1) is_watch_later,
      substr(a.description,1,256) description,c.title channel_title,${offlineCandidate},
      CASE WHEN a.description LIKE q.pattern ESCAPE '\\' THEN substr(a.description,max(1,instr(lower(a.description),lower(q.term))-35),210) END description_match,
      CASE WHEN a.content LIKE q.pattern ESCAPE '\\' THEN substr(a.content,max(1,instr(lower(a.content),lower(q.term))-35),210) END content_match,
      CASE WHEN p.summary LIKE q.pattern ESCAPE '\\' THEN substr(p.summary,max(1,instr(lower(p.summary),lower(q.term))-35),210) END summary_match,
      (SELECT substr(o.body,1,256) FROM article_original_chunks o WHERE o.article_id=a.id ORDER BY o.chunk_index LIMIT 1) original_preview,
      (SELECT substr(o.body,max(1,instr(lower(o.body),lower(q.term))-35),210) FROM article_original_chunks o WHERE o.article_id=a.id AND o.body LIKE q.pattern ESCAPE '\\' ORDER BY o.chunk_index LIMIT 1) original_match,
      (SELECT substr(o.body,-(length(q.term)+35)) || substr(onext.body,1,length(q.term)+175)
         FROM article_original_chunks o JOIN article_original_chunks onext ON onext.article_id=o.article_id AND onext.chunk_index=o.chunk_index+1
         WHERE o.article_id=a.id AND length(q.term)>1 AND ${originalSeam} ORDER BY o.chunk_index LIMIT 1) original_seam_match,
      (SELECT substr(b.body,max(1,instr(lower(b.body),lower(q.term))-35),210) FROM article_body_chunks b WHERE b.article_id=a.id AND b.body LIKE q.pattern ESCAPE '\\' ORDER BY b.chunk_index LIMIT 1) body_match,
      (SELECT substr(b.body,-(length(q.term)+35)) || substr(n.body,1,length(q.term)+175)
         FROM article_body_chunks b JOIN article_body_chunks n ON n.article_id=b.article_id AND n.chunk_index=b.chunk_index+1
         WHERE b.article_id=a.id AND length(q.term)>1 AND ${seam} ORDER BY b.chunk_index LIMIT 1) body_seam_match
      FROM articles a JOIN channels c ON c.id=a.channel_id LEFT JOIN article_previews p ON p.article_id=a.id CROSS JOIN q
      WHERE a.channel_id=? AND (a.title LIKE q.pattern ESCAPE '\\' OR a.description LIKE q.pattern ESCAPE '\\' OR a.content LIKE q.pattern ESCAPE '\\' OR p.summary LIKE q.pattern ESCAPE '\\'
        OR EXISTS(SELECT 1 FROM article_body_chunks b WHERE b.article_id=a.id AND b.body LIKE q.pattern ESCAPE '\\')
        OR EXISTS(SELECT 1 FROM article_original_chunks o WHERE o.article_id=a.id AND o.body LIKE q.pattern ESCAPE '\\')
        OR EXISTS(SELECT 1 FROM article_body_chunks b JOIN article_body_chunks n ON n.article_id=b.article_id AND n.chunk_index=b.chunk_index+1 WHERE b.article_id=a.id AND length(q.term)>1 AND ${seam})
        OR EXISTS(SELECT 1 FROM article_original_chunks o JOIN article_original_chunks onext ON onext.article_id=o.article_id AND onext.chunk_index=o.chunk_index+1 WHERE o.article_id=a.id AND length(q.term)>1 AND ${originalSeam}))
      ORDER BY a.fetched_at DESC,a.id DESC LIMIT 120`,
      [term,pattern,Number(channelId)]);
    const value=(row:Record<string,unknown>,key:string)=>row[key]==null?'':String(row[key]);
    return rows.map(row=>{const article=mapArticle(row),description=value(row,'description_match')||value(row,'description');
      const original=value(row,'original_match')||value(row,'original_seam_match')||value(row,'original_preview');
      const body=original||value(row,'content_match')||value(row,'body_match')||value(row,'body_seam_match')||value(row,'preview_content');
      const content=importedTextFileName(body)?'':body;
      article.searchSnippet=searchSnippet(term,description,content,value(row,'summary_match')||value(row,'summary'));
      return article;});
  },
  async getArticle(id,previous) {
    if(isSyncV3Book(id)){
      try{
        const article=await (await openWatchV3Books())?.chapter(id, reportDownload(id));
        if(article?.rawContent)article.contentBlocks=await buildArticleBlocksAsync(article.rawContent,article);
        return article??null;
      }catch(error){
        logContentDownloadError('getArticle.syncV3Book',error);
        return attachReaderBodyError<Article>({id,title:previous?.id===id?previous.title:'章节',link:previous?.id===id?previous.link:undefined,content:'',readerBodyState:'failed'},error);
      }
    }
    appLogger.d('DetailScreen','Load article');
    await init();
    const row=await readReaderMetadata(db,Number(id),!teenModeEnabled()&&memoryPressureLevel()===0);
    if(!row||!allowsRssSource(teenModeEnabled(),String(row.channel_url)))return null;
    const link=String(row.link??"");
    const direct=typeof row.local_body==='string'&&row.local_body.trim()&&
      !isImportedContentUrl(link)&&!isImportedContentUrl(String(row.channel_url))?row.local_body:undefined;
    const cloudBody=async()=>{
      const row=await localArticleState(id);
      if(!row)return null;
      const books=await openWatchV3Books();
      const manifest=await books?.rssManifest(link,String(row.source));
      if(!manifest || !books)return null;
      const rawContent=await books.readRssArticle(manifest);
      invalidateOfflineStatus({kind:'article',id});
      return rawContent;
    };
    const body=await readReaderBody(db,importedTextStore,id,link,async()=>{
      if(direct!==undefined)return direct;
      const native=await repo.getArticleBody(Number(id));
      if(native?.trim())return native;
      return cloudBody().catch(error=>{logContentDownloadError('getArticle.cloudBody',error);return null;});
    },row.description,async itemId=>{
      const chapter=await readSyncV3PendingBookChapter(db,itemId,undefined,reportDownload(id));
      if(chapter){
        invalidateOfflineStatus({kind:'article',id});
        return chapter;
      }
      const rawContent=await cloudBody();
      return rawContent?{rawContent}:null;
    });
    // Metadata mapping must not build a second whole-body plaintext string.
    row.content="";
    const article=traceServiceWork("reader.mapArticle",()=>mapArticle(row));
    article.importedText=body.importedText;
    article.readerBodyState=body.readerBodyState;
    const bodyError=getReaderBodyError(body);
    if(bodyError!==undefined)attachReaderBodyError(article,bodyError);
    article.rawContent=String(body.rawContent??"");
    const reused=reusableArticleContent(previous,article);
    const useFallbackBlocks=!article.rawContent&&!!body.contentBlocks;
    const prepared=!useFallbackBlocks&&!article.readerBodyState&&!article.importedText
      ?articlePreparation.take(article.channelId,id,article.rawContent,reused?.contentBlocks):undefined;
    const parsed=prepared&&await prepared;
    article.contentBlocks=reused?.contentBlocks??(useFallbackBlocks?body.contentBlocks!:parsed
      ?traceServiceWork("reader.preparedLocalHit",()=>appendArticleMedia(parsed,article))
      :await buildArticleBlocksAsync(article.rawContent,article));
    article.content=reused?.content??(useFallbackBlocks&&body.content!==undefined?body.content:traceServiceWork("reader.contentText",()=>contentText(article.contentBlocks!)));
    article.useOriginalContent=Boolean(Number(row.use_original_content));
    const offline=direct!==undefined?{available:{},failed:0}:await readOfflineMedia(db,{stat:path=>fileChunks.stat(path)},Number(id));
    article.offlineMedia=offline.available;
    article.offlineMediaFailures=offline.failed;
    return article;
  },
  getOriginalArticle(id,previous) {
    if(!isSyncV3Book(id))return originalArticle(id,previous);
    return services.getArticle(id).then(article=>{
      if(!article)throw Error('文章不存在');
      return article;
    });
  },
  async addChannel(url) {
    await init();
    const input=normalizeAddChannelUrl(url);
    const parsedUri=await uri.parse(input,'android');
    requireRssFetch(input);
    if(!validAddChannelUrl(input,parsedUri?.scheme??null,parsedUri?.host??null))throw new Error('URL 不合法');
    const builtin=builtinForInput(input,parsedUri.host);
    if(builtin)return insertBuiltin(builtin);
    const existing=(await db.query('SELECT id,url,title,description FROM channels WHERE url=?',[input]))[0];
    requireRssFetch(input);
    if(existing)return {id:String(existing.id),url:String(existing.url),title:String(existing.title),description:existing.description==null?null:String(existing.description)};
    const feed=await fetchFeed(input,undefined,'add'),xml=feed.xml;
    requireRssFetch(input);
    const parsed=parseFeed(xml,Date.now(),input);
    const channel=await repo.addChannel(input,parsed.title);
    const result=await repo.refreshChannel(channel.id,xml,undefined,feed.mode==='pool');
    await recordRssOrigin(input,feed.mode);

    return {id:String(channel.id),title:result.channel.title,url:channel.url,description:result.channel.description};
  },
  async previewChannel(url):Promise<AddChannelPreview> {
    await init();
    const input=normalizeAddChannelUrl(url);
    const parsedUri=await uri.parse(input,'android');
    requireRssFetch(input);
    if(!validAddChannelUrl(input,parsedUri?.scheme??null,parsedUri?.host??null))throw new Error('URL 不合法');
    const builtin=builtinForInput(input,parsedUri?.host??null);
    const target=builtin?.url??input;
    const existing=(await db.query('SELECT id,url,title,description FROM channels WHERE url=?',[target]))[0];
    requireRssFetch(input);
    if(existing)return {kind:'existing',channel:{id:String(existing.id),url:String(existing.url),title:String(existing.title),description:existing.description==null?null:String(existing.description)}};
    const feed=builtin?null:await fetchFeed(input,undefined,'add');
    requireRssFetch(input);
    const xml=feed?.xml??null;
    const parsed=xml?parseFeed(xml,Date.now(),input):null;
    const token=`add-${++addPreviewSequence}`;
    if(pendingAddPreviews.size>=3)pendingAddPreviews.delete(pendingAddPreviews.keys().next().value!);
    pendingAddPreviews.set(token,{url:target,xml,builtin,mode:feed?.mode});
    return {kind:'ready',token,url:target,title:builtin?.title??parsed!.title,description:builtin?.description??parsed!.description};
  },
  async confirmAddChannel(token) {
    await init();
    const preview=pendingAddPreviews.get(token);
    if(!preview)throw new Error('预览已失效，请重新解析地址');
    requireRssFetch(preview.url);
    const existing=(await db.query('SELECT id,url,title,description FROM channels WHERE url=?',[preview.url]))[0];
    requireRssFetch(preview.url);
    if(existing){pendingAddPreviews.delete(token);return {id:String(existing.id),url:String(existing.url),title:String(existing.title),description:existing.description==null?null:String(existing.description)};}
    if(preview.builtin){const channel=await insertBuiltin(preview.builtin);pendingAddPreviews.delete(token);return channel;}
    const channel=await repo.addChannel(preview.url);
    const result=await repo.refreshChannel(channel.id,preview.xml!,undefined,preview.mode==='pool');
    await recordRssOrigin(preview.url,preview.mode??'local');

    pendingAddPreviews.delete(token);
    return {id:String(channel.id),url:channel.url,title:result.channel.title,description:result.channel.description};
  },
  async refresh(channelId) {
    await init();
    if(channelId){if(!isSyncV3Book(channelId))await refreshChannel(channelId);return;}
    let firstError:unknown;
    for(const channel of await repo.listChannels()){
      if(channel.url.startsWith("builtin:")||!allowsRssFetch(teenModeEnabled(),channel.url))continue;
      try{await refreshChannel(String(channel.id));}catch(error){firstError??=error;}
    }
    if(firstError!==undefined)throw firstError;
  },
  async markRead(id, read = true) { if(isSyncV3Book(id)){await (await openWatchV3Books())?.edit(id,{read});return;}await init(); await repo.setRead(Number(id), read); },
  async toggleSaved(id,saved) { await init(); if(saved === undefined) { const rows=await db.query("SELECT is_saved FROM articles WHERE id=?",[Number(id)]); saved=!rows[0]?.is_saved; } await repo.setSaved(Number(id),saved); },
  async setSaveState(id,type,saved) { await init(); await repo.setSaveState(Number(id),type,saved); },
  async reorderSavedArticles(type,orderedIds) { await init();await repo.reorderSavedItems(type,orderedIds.map(Number)); },
  async saveNote(note) { await init(); if(!note.articleId) throw new Error("请从文章页面创建笔记"); await repo.saveNote(Number(note.articleId),note.body); const rows=await db.query("SELECT n.*,a.title FROM notes n JOIN articles a ON a.id=n.article_id WHERE n.article_id=? ORDER BY n.id DESC LIMIT 1",[Number(note.articleId)]); return mapNote(rows[0]); },
  async speak(text: string, rate=1, started?:()=>void, progress?:(event:import("./reader/speech-highlight.ts").SpeechProgress)=>void) { await readerSpeech.speak(text,rate,started,progress); },
  async stopSpeech() { await readerSpeech.stop(); },
  input(title,value,options) { return textInput.prompt(title,value,options && hasCapability('input.text.state')?options:undefined).result; },
  inputRecovery:{
    pending:key=>hasCapability('input.text.state')?textInput.pending(key).result:Promise.resolve(false),
    dismiss:key=>hasCapability('input.text.state')?textInput.dismiss(key).result:Promise.resolve(),
  },
  openInlineInput(value,bounds,onChange,onSubmit,options) { return textInput.openInline(value,bounds,onChange,onSubmit,options); },
};


type ChannelEvent={id:string;kind:"refresh"|"original"|"error"|"library"|"notes";message?:string;origin?:"local"|"remote"};
const channelListeners=new Set<(event:ChannelEvent)=>void>();
function emitChannel(event:ChannelEvent){for(const listener of channelListeners)try{listener(event);}catch{}}
type RefreshJob=OriginalDownload&{promise:Promise<void>;url?:string};
const refreshJobs=new Map<string,RefreshJob>();
function refreshChannel(id:string,replace=false):Promise<void> {
  if(libraryClearOperation.running||libraryWriteBlocked)return Promise.reject(Error("本机资料正在清空"));
  const previous=refreshJobs.get(id);if(previous&&!replace)return previous.promise;
  if(previous){previous.cancelled=true;previous.cancel?.();}
  const job:RefreshJob={cancelled:false,promise:Promise.resolve()};
  refreshJobs.set(id,job);
  job.promise=(async()=>{
    await init();
    const row=(await db.query("SELECT url FROM channels WHERE id=?",[Number(id)]))[0];if(!row)throw new Error("频道不存在");
    const url=String(row.url);if(isImportedContentUrl(url)||!/^https?:\/\//i.test(url))return;
    job.url=url;
    const feed=await fetchFeed(url,job),xml=feed.xml;if(job.cancelled)return;
    const current=(await db.query("SELECT url FROM channels WHERE id=?",[Number(id)]))[0];
    if(job.cancelled||!allowsRssFetch(teenModeEnabled(),url)||String(current?.url??"")!==url)return;
    await repo.refreshChannel(Number(id),xml,()=>job.cancelled,feed.mode==='pool');await recordRssOrigin(url,feed.mode);if(!job.cancelled)emitChannel({id,kind:"refresh"});
  })().catch(error=>{if(!job.cancelled)throw error;}).finally(()=>{if(refreshJobs.get(id)===job)refreshJobs.delete(id);});
  return job.promise;
}
const originalCache=new OriginalContentCache(db,async(sourceUrl,job)=>{
  if(teenModeEnabled()&&isRestrictedMediaUrl(sourceUrl))throw Error(TEEN_RSS_DISABLED);
  const path=`original/fetch-${Date.now()}-${++downloadSequence}.html`;
  try {
    const request=hostOperation<DownloadResult>("http.download",{url:sourceUrl,path,temporary:true,text:true,maxBytes:8*1024*1024,timeoutMs:30000,headers:{"User-Agent":"Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"}});
    job.cancel=()=>request.cancel();if(job.cancelled)request.cancel();
    const response=await request.result;
    const bytes=new Uint8Array(response.size);let offset=0;
    while(offset<bytes.length){if(job.cancelled)throw new Error("原文请求已取消");const chunk=await fileChunks.read(path,offset);const data=base64ToBytes(chunk.dataBase64);if(!data.length||data.length>bytes.length-offset||chunk.size!==bytes.length)throw new Error("原文下载不完整");bytes.set(data,offset);offset+=data.length;job.progress?.(.95*offset/bytes.length);}
    appLogger.d('Network',`download bytes=${bytes.length}`);
    return decodeUtf8Async(bytes,{cancelled:()=>job.cancelled,yield:()=>delay(1).result});
  }finally{await fileChunks.remove(path).catch(()=>{});}
},2,id=>emitChannel({id,kind:"original"}),async(sourceUrl,job)=>{
  if(teenModeEnabled()&&isRestrictedMediaUrl(sourceUrl))return null;
  const run=<T>(method:string,args:Record<string,unknown>)=>{const task=hostOperation<T>(method,args);job.cancel=()=>task.cancel();if(job.cancelled)task.cancel();return task.result;};
  const check=()=>{if(job.cancelled)throw new Error("原文请求已取消");};
  return resolvePoolArticle(summaryAccountStore,createCloudTransport(run,{require:check}),sourceUrl,watchAppVersion,job,createCloudAccountTransport(run,check));
});
const originalRequests=new Map<string,Promise<Article>>();
function originalArticle(id:string,previous?:Article):Promise<Article>{
  if(libraryClearOperation.running||libraryWriteBlocked)return Promise.reject(Error("本机资料正在清空"));
  const current=originalRequests.get(id);if(current)return current;
  const request=loadOriginalArticle(id,previous).finally(()=>originalRequests.delete(id));originalRequests.set(id,request);return request;
}
async function loadOriginalArticle(id:string,previous?:Article):Promise<Article>{
 appLogger.d('DetailScreen','Load original article');
  const article=await services.getArticle(id,previous);if(!article)throw new Error("文章不存在");
  if(article.importedText||isImportedContentUrl(article.link))return article;
  const books=await openWatchV3Books().catch(()=>undefined);
  const load=()=>originalCache.get(id);
  const cached=await (books?books.foreground(load):localOfflineQueue.foreground(load));
  invalidateOfflineStatus({kind:'article',id});
  const sourceUrl=cached.sourceUrl,html=await hydrateStoredContent(cached.html);
  const contentBlocks=await buildArticleBlocksAsync(html,article);return {...article,rawContent:html,contentBlocks,content:contentText(contentBlocks),link:sourceUrl};
}

let librarySyncRepository:SqlLibrarySessionRepository|undefined;
/** Shared production adapter; the radio/IP session owners obtain it only after
 * schema and durable device identity initialization. */
export async function getLibrarySyncRepository():Promise<SqlLibrarySessionRepository>{
 await init();
 return libraryRepository();
}
function libraryRepository(){return librarySyncRepository??=new SqlLibrarySessionRepository(db,{
  noteAssetStat:createNoteAssetStat(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,noteAssetFiles),
  noteAssetReader:createNoteAssetReader(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,noteAssetFiles),
  noteAssetWriter:createNoteAssetWriter(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,noteAssetFiles),
  noteAssetCollector:createNoteAssetCollector(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result),
  bookFiles:createBookFiles(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result),diagnostic:fields=>appLogger.d('BtSyncPerf',JSON.stringify(fields)),
  reencodeStoredBodies:reencodeStoredArticleBodies,codec:hostArticleBodyCodec,text:hostSyncText,uri:{parseUri:hostSyncText.parseUri,parseAndroid:value=>uri.parse(value,"android")},
  files:{storeText:(key,text)=>importedTextWriter.storeText(key,text),hydrate:hydrateStoredContent},
  migrateReading:id=>sqlReadingProgress.migrate(id),prepareReadingMigration:ids=>sqlReadingProgress.migrationStatements(ids),migrateReadingMany:ids=>sqlReadingProgress.migrateMany(ids),cleanupRemovedContent,
  clearContentFiles:(privateData,control,sync3Database)=>clearPrivateContentFiles(fileChunks,{sync3Database,roots:privateData?undefined:LIBRARY_CONTENT_ROOTS,check:()=>control?.check(),onDeleted:count=>control?.progress('files',count)}),
  finishLibraryClear:finishLibraryClear,
 },async(info,state,visit,check)=>{
  const work=bookFileWork(fileChunks,hostOperation,()=>check?.());
  const off=check?.onCancel?.(()=>work.stop());
  try{await importBookPackage(work.files,info,state,visit,()=>check?.(),true);}
  finally{off?.();work.stop();}
 });
}
let domainVectorStore:Promise<SqlDomainVectorStore>|undefined;
export function getDomainVectorStore():Promise<SqlDomainVectorStore>{return domainVectorStore??=(async()=>{
 await init();await memoRepository.initialize();await (await getLibrarySyncRepository()).prepareFastProjection();
 return new SqlDomainVectorStore(db,hostArticleBodyCodec,createDomainExternalState({account:()=>summaryAccountStore.read(),kvFingerprint:key=>kv.fingerprint(key),list:path=>fileChunks.list(path),stat:path=>fileChunks.stat(path),hash:value=>hashJavaText(value,hostArticleBodyCodec)}),{definitions:(await getLibrarySyncRepository()).domainDefinitions(),canSkipLibrary:async peer=>(await getLibrarySyncRepository()).canSkipLibrary(peer)});
})().catch(error=>{domainVectorStore=undefined;throw error;});}
async function cleanupRemovedContent(content:RemovedLibraryContent):Promise<void>{
 const refreshing:Promise<void>[]=[];
 for(const channel of content.channels){
  const id=String(channel.id),job=refreshJobs.get(id);if(job){job.cancelled=true;job.cancel?.();refreshing.push(job.promise);}
  originalCache.cancelChannel(id);
 }
 await originalCache.cancelItems(content.itemIds.map(String));
 for(const id of content.itemIds){
  if(!Number.isSafeInteger(id)||id<=0)continue;
  if(typeof fileChunks.list!=='function')continue;
  const directory=`offline/rss/${id}`;
  const listing=await fileChunks.list(directory).catch(()=>null);
  for(const entry of listing?.entries??[]){
   if(entry.file&&entry.path.startsWith(directory+'/')&&entry.path.slice(directory.length+1).indexOf('/')<0)
    await fileChunks.remove(entry.path).catch(()=>{});
  }
 }
 await Promise.allSettled(refreshing);
 if(content.channels.some(channel=>channel.url==='builtin:bili'))await managedCache.clearBucket('bili-preview');
 if(content.channels.some(channel=>channel.url==='builtin:douyin'))await managedCache.clearBucket('douyin-preload');
 for(const channel of content.channels)emitChannel({id:String(channel.id),kind:"refresh"});
}

/** Notify visible collections after a completed phone-library action. */
export function notifyLibraryChanged(origin:"local"|"remote"="local"){invalidateOfflineStatus();emitChannel({id:"*",kind:"library",origin});}

export function notifyNotesChanged(){publishNotesChanged();emitChannel({id:"*",kind:"notes"});}


const libraryClearOperation=new LibraryClearOperation(delay),libraryRecoveryOperation=new LibraryClearOperation(delay);
export const localLibraryClearSnapshot=()=>libraryRecoveryOperation.running||libraryWriteBlocked&&!libraryClearOperation.running&&libraryRecoveryOperation.snapshot().phase!=='idle'?libraryRecoveryOperation.snapshot():libraryClearOperation.snapshot();
export function subscribeLocalLibraryClear(observer:Parameters<LibraryClearOperation['subscribe']>[0]){const publish=()=>observer(localLibraryClearSnapshot()),stop=libraryClearOperation.subscribe(publish),stopRecovery=libraryRecoveryOperation.subscribe(publish);return()=>{stop();stopRecovery();};}
export const cancelLocalLibraryClear=()=>{libraryClearOperation.cancel();libraryRecoveryOperation.cancel();};
/** Phone's explicit wipe preserves standalone notes and credentials. No account lookup. */
export function clearWatchLibrary(options:LibraryClearOptions={}):Promise<void>{return runLibraryClear(false,options);}
/** Account ownership clear includes notes, private caches and cursors. */
export function clearLocalPrivateLibrary(options:LibraryClearOptions={}):Promise<void>{return runLibraryClear(true,options);}
function runLibraryClear(privateData:boolean,options:LibraryClearOptions):Promise<void>{
 return libraryClearOperation.run(privateData,options,async control=>{
  articlePreparation.clear();
  await init();control.check();
  if(!(await hostOperation<{acquired:boolean}>('cloud.acquire',{localTransferOwner:true}).result).acquired)throw new LibraryClearError('clear_library_busy','云同步正在运行，请稍后清空');
  try{
   control.progress('quiescing');libraryWriteBlocked=true;
   const jobs=[...refreshJobs.values()];for(const job of jobs){job.cancelled=true;job.cancel?.();}
   pendingAddPreviews.clear();
   // Do not delete underneath non-cooperative writers. Caller has a deadline;
   // barrier and lease stay held until cancellation actually settles.
   await Promise.all([Promise.allSettled(jobs.map(job=>job.promise)),originalCache.cancelAll(),Promise.allSettled([...originalRequests.values()]),offlineMediaQueue.pause()]);
   control.check();await readerSpeech.stop();control.check();
   if(privateData)await new MemoRepository(clearDatabase,"podjs-watch").initialize();control.check();
   const repository=await getLibrarySyncRepository();
   control.check();
   await repository.clearLibrary({privateData,control,database:clearDatabase});
   control.check();notifyLibraryChanged();if(privateData)notifyNotesChanged();
  }finally{
   // A committed intent prevents cache/import writers until successful resume.
   try{
    const pending=(await clearDatabase.query('SELECT id FROM library_clear_journal WHERE id=1')).length>0;
    libraryWriteBlocked=pending;
    if(!pending)offlineMediaQueue.resume();
   }finally{await hostOperation('cloud.release',{}).result;}
  }
 });
}
async function finishLibraryClear(privateData:boolean,check:()=>void){
 for(const bucket of ['images','bili-preview','douyin-preload'] as const){check();await managedCache.clearBucket(bucket);}
 check();
 if(privateData){await clearCloudSqlState(<T>(method:string,args:Record<string,unknown>)=>hostOperation<T>(method,args).result,['watchrss.cloud.state.']);check();await hostOperation('secure.update',{values:{},removePrefixes:['watchrss.cloud.state.']}).result;}
 const prefixes=['watchrss.reader.progress.','douyin.feed.','douyin.recent-window.','douyin.playback-','douyin.history.','douyin.watched.',...(privateData?['douyin.saved.','bili.history.']:[])];
 check();kv.batch(()=>{for(const key of kv.keys())if(prefixes.some(prefix=>key.startsWith(prefix)))kv.delete(key);});
 for(const key of kv.keys())if(prefixes.some(prefix=>key.startsWith(prefix)))throw Error('private_library_kv_remains');
 check();
}

const offlineMediaQueue=new OfflineMediaQueue(db,{
 body:async id=>{const chunks=await querySyncPages(db,'SELECT body FROM article_original_chunks WHERE article_id=? ORDER BY chunk_index',[id],1);return chunks.length?hydrateStoredContent(chunks.map(r=>String(r.body)).join('')):repo.getArticleBody(id);},stat:path=>fileChunks.stat(path),
 download:(url,path,maxBytes)=>http.download(url,path,maxBytes),remove:path=>fileChunks.remove(path),
 clearItem:async id=>{const root=`offline/rss/${id}`;for(const entry of (await fileChunks.list(root)).entries){const name=entry.path.slice(root.length+1);if(!entry.path.startsWith(root+'/')||!name||name.includes('/')||name.includes('\\')||entry.directory)throw Error('offline_media_invalid_path');await fileChunks.remove(entry.path);}},
 schedule:(ms,run)=>{const timer=delay(ms);let cancelled=false;void timer.result.then(()=>{if(!cancelled)run();}).catch(()=>{});return()=>{cancelled=true;timer.cancel();};},
});
let offlineMediaStarted=false;
function startOfflineMediaQueue(){
 if(offlineMediaStarted)return;
 offlineMediaStarted=true;
 subscribeLibraryMutations(()=>{void offlineMediaQueue.wake().catch(()=>{});},{skipReadingProgress:true});
 void yieldWorkTurn().result.then(()=>offlineMediaQueue.wake()).catch(()=>{});
}

let localRssPromotionStarted=false,promotingLocalRss:Promise<void>|undefined;
/** Durable local marker is removed only after a successful public-pool merge. */
export async function promoteLocalRssSources():Promise<void>{
 await init();
 return promotingLocalRss??= (async()=>{
  if(!await summaryAccountStore.read())return;
  for(const row of await db.query('SELECT c.id,c.url FROM channels c JOIN rss_local_sources l ON l.url=c.url ORDER BY c.id')){
   if(!await summaryAccountStore.read())return;
   if(!allowsRssFetch(teenModeEnabled(),String(row.url)))continue;
   try{await refreshChannel(String(row.id));}catch{appLogger.w('RssPool','Local source promotion deferred');}
  }
 })().finally(()=>{promotingLocalRss=undefined;});
}
function startLocalRssPromotion(){if(localRssPromotionStarted)return;localRssPromotionStarted=true;summaryAccountStore.subscribe(()=>{void promoteLocalRssSources().catch(()=>{});});void yieldWorkTurn().result.then(()=>promoteLocalRssSources()).catch(()=>{});}

/** Queue status includes extraction failures before media rows could be produced. */
export async function getOfflineMediaStatus(id:string){await init();return offlineMediaQueue.status(Number(id));}

/** Read the same body gate/marker as the reader, without UI repair or migration. */
export async function diagnosticChapterReadable(itemId:number):Promise<boolean>{
 const row=(await db.query('SELECT link FROM articles WHERE id=?',[itemId]))[0];if(!row)return false;
 const body=await readReaderBody(db,importedTextStore,String(itemId),String(row.link??''),()=>repo.getArticleBody(itemId),null);
 if(body.readerBodyState)return false;
 return body.importedText?(await importedTextStore.chunk(body.importedText,0))!==null:!!body.rawContent.trim();
}
