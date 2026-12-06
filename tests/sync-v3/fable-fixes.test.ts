import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex, unhex} from '@podjs/framework/crypto';
import {WatchBlockCache} from '../../src/sync-v3/block-cache';
import {btProof, encodeFrame, FrameType, haveChunks, receiveWrb3, type BlockCache} from '../../src/sync-v3/bluetooth';
import {bookProgress, compactTombstone, HlcClock, maxHlc, watchHlc} from '../../src/sync-v3/business-model';
import {b64url, canonical, concat, context, openOp, randomOp, sealOp, text, u32, utf8, view} from '../../src/sync-v3/crypto';
import {classifyPublishError, flushOps, resolveConflict, resolveConflictIntents, SyncV3Pull, type Intent} from '../../src/sync-v3/engine';
import {defaultBootstrapLimit, defaultBootstrapMaxBytes, defaultUpdatesLimit, defaultUpdatesMaxBytes, SyncV3Error, SyncV3Http, type Entity, type Status} from '../../src/sync-v3/http';
import {compressReadState, isBookProgressOrdinalRead, mergeBookmark, mergeBookProgress, mergeChannelCursor, mergeNote, normalizeReadRanges, type BookProgress, type ChannelCursor} from '../../src/sync-v3/merge';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {readHeader} from '../../src/sync-v3/wrc3';
import {crypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(fixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const seed = vectors['TV-01'].input;
const auth = vectors['TV-08'].input;
const accountKeyV1 = unhex(seed.accountKeyHex);
const accountKeyV2 = new Uint8Array(32).fill(0x5a);
const ctx = context(crypto, seed.accountId, async v => v === 1 ? accountKeyV1 : undefined);
const libId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const baseStatus: Status = {
  protocolVersion: 3, accountId: ctx.accountId, libraryId: libId, headSeq: '10',
  retentionFloor: '1', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready',
};
const cipher = {
  seal: async (_aad: string, value: unknown) => canonical(value),
  open: async (_aad: string, value: string) => JSON.parse(value),
};
const defaultConflictOptions = (copyId = 'note-copy-1') => ({
  copyId: async () => copyId,
  itemTimes: async () => ({}),
  references: async () => ({}),
});
function database(sql: Database) {
  return {
    query: async (statement: string, params: readonly unknown[] = []) =>
      sql.query(statement).all(...params as any[]) as Record<string, unknown>[],
    transaction: async (statements: {sql: string; params?: readonly unknown[]}[]) => {
      sql.transaction(() => statements.forEach(({sql: statement, params}) => sql.query(statement).run(...(params ?? []) as any[])))();
    },
  };
}
async function makeEntity(
  c: typeof ctx,
  entityType: Entity['entityType'],
  entityId: string,
  payload: Record<string, unknown>,
  opts: {revision?: string; lastSeq?: string; hlc?: string; keyVersion?: number; deleted?: boolean} = {},
): Promise<Entity> {
  const deleted = opts.deleted ?? payload.deleted === true;
  const hlc = opts.hlc ?? watchHlc(1_735_689_600_000, 'dev_phone_01');
  const route = await randomOp(c, {entityType, entityId, hlc, keyVersion: opts.keyVersion ?? 1});
  return {
    ...await sealOp(c, route, payload),
    revision: opts.revision ?? '1',
    lastSeq: opts.lastSeq ?? '1',
    deleted,
  };
}

test('P0-1: tombstone merge and flushOps compact payload to <= 496 bytes', async () => {
  const bigTitle = '一本非常长非常长的测试电子书标题'.repeat(15);
  const remotePayload = {
    bookId: 'book-big-1', title: bigTitle, author: 'author'.repeat(20),
    sourceUrl: 'https://example.com/' + 'a'.repeat(200),
    sourceHash: 'a'.repeat(64), bodyManifestCid: 'b'.repeat(64), catalogCid: 'c'.repeat(64),
    legacyBody: {carrierId: 'd'.repeat(32), packageBytes: 123456}, bodyFormat: 'watchrss-book-jsonl.v1',
    deleted: false,
  };
  const latestEntity = await makeEntity(ctx, 'book', 'book-big-1', remotePayload, {
    revision: '5', lastSeq: '10', hlc: watchHlc(2000, 'phone'), deleted: false,
  });
  const localIntent: Intent = {
    entityType: 'book', entityId: 'book-big-1', expectedVersion: '4',
    hlc: watchHlc(1000, 'watch'),
    payload: {...remotePayload, deleted: true, deletedAtMs: 1000},
  };
  const resolved = await resolveConflict(ctx, localIntent, {
    opId: 'op-1', status: 'conflict', currentVersion: '5', currentSeq: '10', latestEntity,
  }, defaultConflictOptions());
  expect(resolved).not.toBeNull();
  expect(resolved!.payload.deleted).toBe(true);
  expect(utf8(canonical(resolved!.payload)).length).toBeLessThanOrEqual(496);
  expect(resolved!.payload).toEqual({bookId: 'book-big-1', deleted: true, deletedAtMs: 2000});

  // Also verify flushOps compacts an uncompacted tombstone before sealing.
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'p0-1', cipher, async () => new Uint8Array());
    await store.queue(localIntent);
    let sealedPlainLen = 0;
    await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        const opened = await openOp<Record<string, unknown>>(ctx, ops[0]);
        sealedPlainLen = utf8(canonical(opened)).length;
        expect(opened.deleted).toBe(true);
        return {headSeq: '11', results: [{opId: ops[0].opId, status: 'applied', seq: '11', newVersion: '5'}]};
      },
    }, store, baseStatus, defaultConflictOptions());
    expect(sealedPlainLen).toBeLessThanOrEqual(496);
  } finally { sql.close(); }
});

test('P0-2 & P2-5: bookmark merge tolerates missing/null highlight arrays, handles tombstones, and sorts+slices(-256)', async () => {
  const remoteMissingArrays = {
    bookmarkId: 'bm-1', channelId: 'ch-1', itemId: 'item-1', updatedHlc: watchHlc(2000, 'phone'),
    deleted: true,
  } as any;
  const localAlive = {
    bookmarkId: 'bm-1', channelId: 'ch-1', itemId: 'item-1', updatedHlc: watchHlc(1000, 'watch'),
    starred: true, deleted: false,
    highlights: [{id: 'h-1'}], deletedHighlightIds: ['d-1'],
  };
  // Direct mergeBookmark call with missing/null arrays must not throw TypeError.
  const direct = mergeBookmark(localAlive, remoteMissingArrays);
  expect(direct.highlights).toEqual([{id: 'h-1'}]);
  expect(direct.deletedHighlightIds).toEqual(['d-1']);

  const withNulls = mergeBookmark(
    {...localAlive, highlights: null, deletedHighlightIds: null},
    {...localAlive, updatedHlc: watchHlc(2000, 'phone'), highlights: undefined, deletedHighlightIds: undefined},
  );
  expect(withNulls.highlights).toEqual([]);
  expect(withNulls.deletedHighlightIds).toEqual([]);

  // Conflict resolution with a phone tombstone missing highlight arrays.
  const latestEntity = await makeEntity(ctx, 'bookmark', 'bm-1', remoteMissingArrays, {
    revision: '3', lastSeq: '5', hlc: watchHlc(2000, 'phone'), deleted: true,
  });
  const resolved = await resolveConflict(ctx, {
    entityType: 'bookmark', entityId: 'bm-1', expectedVersion: '2',
    hlc: watchHlc(1000, 'watch'), payload: localAlive,
  }, {
    opId: 'op-bm', status: 'conflict', currentVersion: '3', currentSeq: '5', latestEntity,
  }, defaultConflictOptions());
  expect(resolved).not.toBeNull();
  expect(resolved!.payload.deleted).toBe(true);
  expect(resolved!.payload.highlights).toEqual([]);
  expect(resolved!.payload.deletedHighlightIds).toEqual([]);

  // P2-5: deletedHighlightIds sorted lexicographically and slice(-256).
  const manyIds = Array.from({length: 300}, (_, i) => 'hl-' + String(i).padStart(4, '0'));
  const shuffledA = [...manyIds.slice(0, 150)].reverse();
  const shuffledB = [...manyIds.slice(150)].reverse();
  const mergedIds = mergeBookmark(
    {updatedHlc: watchHlc(1000, 'a'), highlights: [], deletedHighlightIds: shuffledA},
    {updatedHlc: watchHlc(2000, 'b'), highlights: [], deletedHighlightIds: shuffledB},
  );
  expect(mergedIds.deletedHighlightIds).toEqual(manyIds.slice(-256));
});

test('P0-3 (Pull): single poison entity is quarantined while siblings apply, and auto-recovers on key-ring update or higher revision', async () => {
  const sql = new Database();
  try {
    let hasKeyV2 = false;
    const dynamicCtx = context(crypto, seed.accountId, async v =>
      v === 1 ? accountKeyV1 : (v === 2 && hasKeyV2 ? accountKeyV2 : undefined));
    const v2SignerCtx = context(crypto, seed.accountId, async v => v === 2 ? accountKeyV2 : accountKeyV1);
    const store = new WatchSyncV3Store(database(sql), 'p0-3-pull', cipher, async () => new Uint8Array());

    const good1 = await makeEntity(dynamicCtx, 'folder', 'f-good-1', {folderId: 'f-good-1', name: 'Good 1'}, {revision: '1', lastSeq: '1'});
    const missingKeyEntity = await makeEntity(v2SignerCtx, 'folder', 'f-v2-key', {folderId: 'f-v2-key', name: 'Encrypted V2'}, {
      revision: '1', lastSeq: '2', keyVersion: 2,
    });
    const badCipher = await makeEntity(dynamicCtx, 'folder', 'f-corrupt', {folderId: 'f-corrupt', name: 'Bad'}, {revision: '1', lastSeq: '3'});
    const tampered: Entity = {...badCipher, ciphertext: badCipher.ciphertext.slice(0, -2) + (badCipher.ciphertext.endsWith('AA') ? 'BB' : 'AA')};
    const good2 = await makeEntity(dynamicCtx, 'folder', 'f-good-2', {folderId: 'f-good-2', name: 'Good 2'}, {revision: '1', lastSeq: '4'});
    const fixedCorrupt = await makeEntity(dynamicCtx, 'folder', 'f-corrupt', {folderId: 'f-corrupt', name: 'Fixed Rev 2'}, {revision: '2', lastSeq: '5'});

    let round = 0;
    const pull = new SyncV3Pull(dynamicCtx, {
      async bootstrap() {
        return {libraryId: libId, snapshotSeq: '4', hasMore: false, nextCursor: null, entities: [good1, missingKeyEntity, tampered, good2]};
      },
      async updates(after) {
        if (round === 0) return {libraryId: libId, headSeq: '4', nextAfter: after, hasMore: false, ops: []};
        if (round === 1) return {libraryId: libId, headSeq: '4', nextAfter: after, hasMore: false, ops: []};
        return {libraryId: libId, headSeq: '5', nextAfter: '5', hasMore: false, ops: [{...fixedCorrupt, seq: '5'}]};
      },
    }, store, () => 123456);

    // Round 0: bootstrap isolates the 2 bad entities, applies both good entities, and advances cursor to '4'.
    await pull.pull({...baseStatus, headSeq: '4'});
    expect(await store.cursor()).toEqual({libraryId: libId, after: '4'});
    expect((await store.project('folder', 'f-good-1'))?.payload.name).toBe('Good 1');
    expect((await store.project('folder', 'f-good-2'))?.payload.name).toBe('Good 2');
    expect(await store.project('folder', 'f-v2-key')).toBeUndefined();
    expect(await store.project('folder', 'f-corrupt')).toBeUndefined();
    const quarantined0 = await store.quarantined();
    expect(quarantined0.map(q => [q.entityId, q.revision, q.reason])).toEqual([
      ['f-corrupt', '1', 'client_aead_invalid'],
      ['f-v2-key', '1', 'client_key_unavailable'],
    ]);

    // Round 1: key version 2 arrives -> f-v2-key auto-recovers without needing a new server revision!
    round = 1;
    hasKeyV2 = true;
    await pull.pull({...baseStatus, headSeq: '4', activeKeyVersion: 2});
    expect((await store.project('folder', 'f-v2-key'))?.payload.name).toBe('Encrypted V2');
    expect((await store.quarantined()).map(q => q.entityId)).toEqual(['f-corrupt']);

    // Round 2: higher revision arrives for f-corrupt -> applies and clears quarantine!
    round = 2;
    await pull.pull({...baseStatus, headSeq: '5', activeKeyVersion: 2});
    expect((await store.project('folder', 'f-corrupt'))?.payload.name).toBe('Fixed Rev 2');
    expect(await store.quarantined()).toEqual([]);
  } finally { sql.close(); }
});

test('P0-3 (Publish): quota_exceeded skips meta but pushes state; deterministic poison intent is quarantined while others succeed', async () => {
  expect(classifyPublishError(new SyncV3Error(403, 'quota_exceeded'))).toBe('quota_exceeded');
  expect(classifyPublishError(new SyncV3Error(422, 'invalid_op'))).toBe('poison');
  expect(classifyPublishError(Error('entity_too_large'))).toBe('poison');
  expect(classifyPublishError(new SyncV3Error(503, 'transport_error'))).toBe('batch_retryable');
  expect(classifyPublishError(new SyncV3Error(429, 'rate_limited'))).toBe('batch_retryable');

  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'p0-3-pub', cipher, async () => new Uint8Array());
    const metaIntent: Intent = {
      entityType: 'note', entityId: 'note-1', expectedVersion: '0',
      hlc: watchHlc(1000, 'watch'), payload: {noteId: 'note-1', title: 'Meta'},
    };
    const stateIntent: Intent = {
      entityType: 'bookmark', entityId: 'bm-1', expectedVersion: '0',
      hlc: watchHlc(1001, 'watch'), payload: {bookmarkId: 'bm-1', updatedHlc: watchHlc(1001, 'watch'), highlights: [], deletedHighlightIds: []},
    };
    await store.queue(metaIntent);
    await store.queue(stateIntent);

    const submittedTypes: string[][] = [];
    const wrote = await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        submittedTypes.push(ops.map(o => o.entityType));
        if (ops.some(o => o.entityType === 'note')) throw new SyncV3Error(403, 'quota_exceeded');
        return {headSeq: '11', results: ops.map(o => ({opId: o.opId, status: 'applied' as const, seq: '11', newVersion: '1'}))};
      },
    }, store, baseStatus, defaultConflictOptions());
    expect(wrote).toBe(true);
    expect(submittedTypes).toEqual([['note', 'bookmark'], ['bookmark']]);
    // State intent was settled; meta intent stays pending (not quarantined) for when quota frees up.
    expect((await store.pending()).map(i => i.entityId)).toEqual(['note-1']);
    expect(await store.quarantinedIntents()).toEqual([]);
  } finally { sql.close(); }

  // Deterministic poison intent is quarantined while valid sibling succeeds.
  const sql2 = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql2), 'p0-3-poison', cipher, async () => new Uint8Array());
    const poisonIntent: Intent = {
      entityType: 'folder', entityId: 'folder-poison', expectedVersion: '0',
      hlc: watchHlc(1000, 'watch'), payload: {folderId: 'folder-poison', name: 'x'.repeat(5000)}, // > 4096 B meta limit
    };
    const validIntent: Intent = {
      entityType: 'folder', entityId: 'folder-ok', expectedVersion: '0',
      hlc: watchHlc(1001, 'watch'), payload: {folderId: 'folder-ok', name: 'OK'},
    };
    await store.queue(poisonIntent);
    await store.queue(validIntent);

    const pushed: string[] = [];
    const wrote = await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        pushed.push(...ops.map(o => o.entityId));
        return {headSeq: '12', results: ops.map(o => ({opId: o.opId, status: 'applied' as const, seq: '12', newVersion: '1'}))};
      },
    }, store, baseStatus, defaultConflictOptions());
    expect(wrote).toBe(true);
    expect(pushed).toEqual(['folder-ok']);
    expect(await store.pending()).toEqual([]);
    const quarantined = await store.quarantinedIntents();
    expect(quarantined.length).toBe(1);
    expect(quarantined[0].entityId).toBe('folder-poison');
    expect(quarantined[0].reason).toBe('entity_too_large');
  } finally { sql2.close(); }
});

test('P1-1 & P2-6: note delete-vs-edit preserves edit as conflict copy, compacts tombstone, and uses max(localHlc, remoteHlc)', async () => {
  // 1. Both deleted -> compacted tombstone, no copy.
  const bothDeleted = mergeNote(
    {noteId: 'n1', contentSha256: 'a', deleted: true},
    {noteId: 'n1', contentSha256: 'b', deleted: true},
    watchHlc(1000, 'watch'), watchHlc(2000, 'phone'), 'copy-1',
  );
  expect(bothDeleted.copy).toBeNull();
  expect(bothDeleted.original.deleted).toBe(true);

  // 2. Local deleted vs remote edited -> original tombstone + remote preserved as copy.
  const localDelRemoteEdit = mergeNote(
    {noteId: 'n1', deleted: true} as any,
    {noteId: 'n1', title: 'Phone Edit', contentSha256: 'sha-phone', deleted: false},
    watchHlc(1000, 'watch'), watchHlc(2000, 'phone'), 'copy-2',
  );
  expect(localDelRemoteEdit.original.deleted).toBe(true);
  expect(localDelRemoteEdit.copy).toEqual({
    noteId: 'copy-2', title: 'Phone Edit', contentSha256: 'sha-phone',
    conflictOfNoteId: 'n1', deleted: false,
  });

  // 3. Local edited vs remote deleted -> original tombstone + local preserved as copy.
  const localEditRemoteDel = mergeNote(
    {noteId: 'n1', title: 'Watch Edit', contentSha256: 'sha-watch', deleted: false},
    {noteId: 'n1', deleted: true} as any,
    watchHlc(1000, 'watch'), watchHlc(2000, 'phone'), 'copy-3',
  );
  expect(localEditRemoteDel.original.deleted).toBe(true);
  expect(localEditRemoteDel.copy).toEqual({
    noteId: 'copy-3', title: 'Watch Edit', contentSha256: 'sha-watch',
    conflictOfNoteId: 'n1', deleted: false,
  });

  // 4. resolveConflictIntents for local delete vs remote edit returns BOTH conflict copy and compacted tombstone with max HLC.
  const remoteAlive = await makeEntity(ctx, 'note', 'n1', {
    noteId: 'n1', title: 'Phone Edit', contentSha256: 'sha-phone', folderId: null, pinned: false, deleted: false,
  }, {revision: '5', lastSeq: '9', hlc: watchHlc(3000, 'phone'), deleted: false});
  const intents = await resolveConflictIntents(ctx, {
    entityType: 'note', entityId: 'n1', expectedVersion: '4', hlc: watchHlc(1000, 'watch'),
    payload: {noteId: 'n1', deleted: true, deletedAtMs: 1000},
  }, {
    opId: 'op-n1', status: 'conflict', currentVersion: '5', currentSeq: '9', latestEntity: remoteAlive,
  }, defaultConflictOptions('n1-conflict-copy'));
  expect(intents.length).toBe(2);
  expect(intents[0].entityId).toBe('n1-conflict-copy');
  expect(intents[0].expectedVersion).toBe('0');
  expect(intents[0].hlc).toBe(watchHlc(3000, 'phone'));
  expect(intents[0].payload).toMatchObject({
    noteId: 'n1-conflict-copy', conflictOfNoteId: 'n1', title: 'Phone Edit', deleted: false,
  });
  expect(intents[1].entityId).toBe('n1');
  expect(intents[1].expectedVersion).toBe('5');
  expect(intents[1].hlc).toBe(watchHlc(3000, 'phone'));
  expect(intents[1].payload).toEqual({noteId: 'n1', deleted: true, deletedAtMs: 3000});

  // 5. End-to-end flushOps submits both copy and compacted tombstone.
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'p1-1-e2e', cipher, async () => new Uint8Array());
    await store.queue({
      entityType: 'note', entityId: 'n1', expectedVersion: '4', hlc: watchHlc(1000, 'watch'),
      payload: {noteId: 'n1', deleted: true, deletedAtMs: 1000},
    });
    const applied: {entityId: string; deleted: boolean; expectedVersion: string}[] = [];
    let attempt = 0;
    await flushOps(ctx, {
      async checkBlobs() { return {present: [], missing: []}; },
      async putBlob() { return {status: 200, headers: {}, body: new Uint8Array()}; },
      async ops(_lib, ops) {
        attempt++;
        if (attempt === 1) {
          return {
            headSeq: '9',
            results: [{opId: ops[0].opId, status: 'conflict', currentVersion: '5', currentSeq: '9', latestEntity: remoteAlive}],
          };
        }
        for (const op of ops) applied.push({entityId: op.entityId, deleted: op.deleted, expectedVersion: op.expectedVersion});
        return {
          headSeq: '11',
          results: ops.map((op, i) => ({opId: op.opId, status: 'applied' as const, seq: String(10 + i), newVersion: '6'})),
        };
      },
    }, store, baseStatus, defaultConflictOptions('n1-conflict-copy'));
    expect(applied).toEqual([
      {entityId: 'n1-conflict-copy', deleted: false, expectedVersion: '0'},
      {entityId: 'n1', deleted: true, expectedVersion: '5'},
    ]);
    expect(await store.pending()).toEqual([]);
  } finally { sql.close(); }
});

test('P1-2: real monotonic HLC with persisted state, serverClockOffsetMs, and +24h remote drift cap', async () => {
  let now = 1_735_689_600_000;
  const clock = new HlcClock('watch01', {serverClockOffsetMs: 5000}, () => now);
  const h1 = clock.next();
  const h2 = clock.next();
  expect(h1).toBe('1735689605000-0000-watch01');
  expect(h2).toBe('1735689605000-0001-watch01');

  // Physical clock goes backward -> HLC still increments monotonically.
  now -= 10_000;
  const h3 = clock.next();
  expect(h3).toBe('1735689605000-0002-watch01');

  // Counter rollover at ffff -> ms + 1, counter 0000 (4-digit lowercase hex).
  const hexStep = new HlcClock('watch01', {lastHlc: '1735689605000-0009-watch01'}, () => 1_735_689_600_000);
  expect(hexStep.next()).toBe('1735689605000-000a-watch01');
  const hexCarry = new HlcClock('watch01', {lastHlc: '1735689605000-000f-watch01'}, () => 1_735_689_600_000);
  expect(hexCarry.next()).toBe('1735689605000-0010-watch01');
  const rollover = new HlcClock('watch01', {lastHlc: '1735689605000-ffff-watch01'}, () => 1_735_689_600_000);
  expect(rollover.next()).toBe('1735689605001-0000-watch01');

  // Remote HLC within +24h advances lastHlc; remote HLC > +24h is rejected.
  const baseMs = 1_735_689_600_000;
  const within24h = watchHlc(baseMs + 3_600_000, 'phone01', 0x2a);
  const beyond24h = watchHlc(baseMs + 25 * 3_600_000, 'evil01', 0);
  expect(clock.observe(within24h, baseMs)).toBe(true);
  expect(clock.next(baseMs)).toBe('1735693200000-002b-watch01');
  expect(clock.observe(beyond24h, baseMs)).toBe(false);
  expect(clock.next(baseMs)).toBe('1735693200000-002c-watch01');

  // Persistence in WatchSyncV3Store across reloads.
  const sql = new Database();
  try {
    const store1 = new WatchSyncV3Store(database(sql), 'p1-2', cipher, async () => new Uint8Array());
    await store1.setServerClockOffsetMs(2000);
    const a = await store1.nextHlc('watch01', 1_735_689_600_000);
    expect(a).toBe('1735689602000-0000-watch01');

    const store2 = new WatchSyncV3Store(database(sql), 'p1-2', cipher, async () => new Uint8Array());
    const b = await store2.nextHlc('watch01', 1_735_689_600_000);
    expect(b).toBe('1735689602000-0001-watch01');
    expect(await store2.observeHlc(watchHlc(1_735_689_610_000, 'phone01', 5), 1_735_689_600_000)).toBe(true);
    const c = await store2.nextHlc('watch01', 1_735_689_600_000);
    expect(c).toBe('1735689610000-0006-watch01');
  } finally { sql.close(); }
});

test('P1-3 & P2-3: book_progress readRanges handles middle chapters (3000..5100) without throwing and merges associatively', () => {
  const middle = Array.from({length: 2101}, (_, i) => 3000 + i); // 3000..5100
  const compressed = compressReadState(6000, middle, [3005]);
  expect(compressed.readRanges).toEqual([[3000, 5100]]);
  expect(compressed.readMaxOrdinal).toBe(0);
  expect(compressed.unreadExceptions).toEqual([]);
  expect(compressed.extraRead).toEqual([]);
  expect(compressed.starredOrdinals).toEqual([3005]);

  // Also test business-model bookProgress helper with middle chapters.
  const bp = bookProgress('book-mid', 6000, [], 0, middle.map(chapterIndex => ({
    chapterIndex, isRead: true, readingProgressMicros: 1_000_000, readingPositionBytes: 0, readingPositionChangedAt: 1000 + chapterIndex,
  })), at => watchHlc(at, 'watch'));
  expect(bp.readRanges).toEqual([[3000, 5100]]);
  expect(isBookProgressOrdinalRead(bp, 2999)).toBe(false);
  expect(isBookProgressOrdinalRead(bp, 3000)).toBe(true);
  expect(isBookProgressOrdinalRead(bp, 5100)).toBe(true);
  expect(isBookProgressOrdinalRead(bp, 5101)).toBe(false);

  // Merge adjacent/overlapping ranges and punch unread hole with newer HLC.
  const makeState = (readRanges: [number, number][], hlcMs: number, stamps: BookProgress['ordinalStamps'] = {}): BookProgress => ({
    bookId: 'book-mid', cursorHlc: watchHlc(hlcMs, 'd'), currentOrdinal: 3000, currentOffsetBytes: 0, currentProgressMicros: 0,
    readMaxOrdinal: 0, readMaxHlc: watchHlc(hlcMs, 'd'), unreadExceptions: [], extraRead: [],
    readRanges, starredOrdinals: [], deletedOrdinals: [], ordinalStamps: stamps,
  });
  const a = makeState([[3000, 4000]], 1000);
  const b = makeState([[4001, 5100]], 1500);
  const c = makeState([[1, 10]], 2000, {3500: {read: {hlc: watchHlc(2500, 'phone'), v: 0}}});

  const ab_c = mergeBookProgress(mergeBookProgress(a, b), c);
  const a_bc = mergeBookProgress(a, mergeBookProgress(b, c));
  expect(canonical(ab_c)).toBe(canonical(a_bc));
  expect(ab_c.readRanges).toEqual([[1, 10], [3000, 3499], [3501, 5100]]);
  expect(ab_c.readMaxOrdinal).toBe(10);

  // Legacy overflow auto-upgrades to readRanges instead of throwing client_progress_exception_limit.
  const legacyA: BookProgress = {
    bookId: 'book-mid', cursorHlc: watchHlc(1000, 'a'), currentOrdinal: 4500, currentOffsetBytes: 0, currentProgressMicros: 0,
    readMaxOrdinal: 0, readMaxHlc: watchHlc(1000, 'a'), unreadExceptions: [],
    extraRead: Array.from({length: 1500}, (_, i) => 3000 + i), // 3000..4499
    starredOrdinals: [], deletedOrdinals: [],
    ordinalStamps: Object.fromEntries(Array.from({length: 1500}, (_, i) => [3000 + i, {read: {hlc: watchHlc(1000, 'a'), v: 1 as const}}])),
  };
  const legacyB: BookProgress = {
    bookId: 'book-mid', cursorHlc: watchHlc(2000, 'b'), currentOrdinal: 5100, currentOffsetBytes: 0, currentProgressMicros: 0,
    readMaxOrdinal: 0, readMaxHlc: watchHlc(2000, 'b'), unreadExceptions: [],
    extraRead: Array.from({length: 601}, (_, i) => 4500 + i), // 4500..5100
    starredOrdinals: [], deletedOrdinals: [],
    ordinalStamps: Object.fromEntries(Array.from({length: 601}, (_, i) => [4500 + i, {read: {hlc: watchHlc(2000, 'b'), v: 1 as const}}])),
  };
  const upgraded = mergeBookProgress(legacyA, legacyB);
  expect(upgraded.readRanges).toEqual([[3000, 5100]]);
  expect(normalizeReadRanges([[5, 10], [1, 4], [8, 12]])).toEqual([[1, 12]]);
});

test('P1-4: mergeChannelCursor preserves unknown detached items by default without throwing', () => {
  const local: ChannelCursor = {
    channelId: 'ch-1', readCursorTimeMs: 1000, readCursorHlc: watchHlc(1000, 'watch'),
    unreadExceptionItemIds: [], extraReadItemIds: ['known-1'],
    itemStamps: {'known-1': {read: {hlc: watchHlc(1100, 'watch'), v: 1}}},
  };
  const remote: ChannelCursor = {
    channelId: 'ch-1', readCursorTimeMs: 1000, readCursorHlc: watchHlc(1000, 'phone'),
    unreadExceptionItemIds: [], extraReadItemIds: ['unknown-evicted-item'],
    itemStamps: {'unknown-evicted-item': {read: {hlc: watchHlc(1200, 'phone'), v: 1}}},
  };
  const merged = mergeChannelCursor(local, remote, {'known-1': 2000});
  expect(merged.extraReadItemIds).toEqual(['known-1', 'unknown-evicted-item']);
  expect(merged.itemStamps['unknown-evicted-item']).toEqual({read: {hlc: watchHlc(1200, 'phone'), v: 1}});
});

test('P1-6: SyncV3Pull detects sequence rollback (headSeq < localCursor) and re-bootstraps', async () => {
  const sql = new Database();
  try {
    const store = new WatchSyncV3Store(database(sql), 'p1-6', cipher, async () => new Uint8Array());
    const oldEntity = await makeEntity(ctx, 'folder', 'f-old', {folderId: 'f-old', name: 'Old'}, {revision: '1', lastSeq: '50'});
    await store.apply(libId, '50', [{envelope: oldEntity, payload: {folderId: 'f-old', name: 'Old'}}]);
    const restoredEntity = await makeEntity(ctx, 'folder', 'f-restored', {folderId: 'f-restored', name: 'Restored'}, {revision: '1', lastSeq: '12'});

    const calls: string[] = [];
    const pull = new SyncV3Pull(ctx, {
      async bootstrap() {
        calls.push('bootstrap');
        return {libraryId: libId, snapshotSeq: '12', hasMore: false, nextCursor: null, entities: [restoredEntity]};
      },
      async updates(after) {
        calls.push('updates:' + after);
        return {libraryId: libId, headSeq: '12', nextAfter: '12', hasMore: false, ops: []};
      },
    }, store);

    // Server headSeq (12) < localCursor (50) -> discovered from /updates, re-bootstraps, resets cursor to 12,
    // and preserves local-only post-backup entity by re-queuing it with expectedVersion '0' (N-P1-5 & N-P1-7).
    await pull.pull({...baseStatus, headSeq: '12'});
    expect(calls).toEqual(['updates:50', 'bootstrap', 'updates:12']);
    expect(await store.cursor()).toEqual({libraryId: libId, after: '12'});
    expect((await store.project('folder', 'f-old'))?.payload.name).toBe('Old');
    expect((await store.pending()).map(i => [i.entityId, i.expectedVersion])).toEqual([['f-old', '0']]);
    expect((await store.project('folder', 'f-restored'))?.payload.name).toBe('Restored');

    // Also test rollback discovered mid-updates (status.headSeq >= cursor, but /updates returns headSeq < cursor).
    calls.length = 0;
    let firstUpdates = true;
    const pull2 = new SyncV3Pull(ctx, {
      async bootstrap() {
        calls.push('bootstrap');
        return {libraryId: libId, snapshotSeq: '5', hasMore: false, nextCursor: null, entities: [restoredEntity]};
      },
      async updates(after) {
        calls.push('updates:' + after);
        if (firstUpdates) {
          firstUpdates = false;
          return {libraryId: libId, headSeq: '5', nextAfter: '5', hasMore: false, ops: []};
        }
        return {libraryId: libId, headSeq: '5', nextAfter: '5', hasMore: false, ops: []};
      },
    }, store);
    await pull2.pull({...baseStatus, headSeq: '12'});
    expect(calls).toEqual(['updates:12', 'bootstrap', 'updates:5']);
    expect(await store.cursor()).toEqual({libraryId: libId, after: '5'});
  } finally { sql.close(); }
});

test('P1-9: SyncV3Http passes maxBytes and increased limits on bootstrap and updates', async () => {
  const urls: string[] = [];
  const api = new SyncV3Http({
    request: async req => {
      urls.push(req.url);
      return {status: 200, headers: {}, body: utf8('{}')};
    },
  }, 'https://sync.example', async () => ({token: 't', deviceId: 'watch'}));

  await api.bootstrap();
  await api.bootstrap('cur1', '42', libId, 131_072);
  await api.updates('10');
  await api.updates('10', libId, 65_536);

  expect(urls[0]).toEndWith(`/bootstrap?limit=${defaultBootstrapLimit}&maxBytes=${defaultBootstrapMaxBytes}`);
  expect(urls[1]).toEndWith(`/bootstrap?limit=${defaultBootstrapLimit}&maxBytes=131072&cursor=cur1&snapshotSeq=42`);
  expect(urls[2]).toEndWith(`/updates?limit=${defaultUpdatesLimit}&maxBytes=${defaultUpdatesMaxBytes}&after=10`);
  expect(urls[3]).toEndWith(`/updates?limit=${defaultUpdatesLimit}&maxBytes=65536&after=10`);
});

test('P2-8: WatchBlockCache batches used-timestamp SQL writes, hasMany uses single SQL query, and receiveWrb3 verifies AEAD before caching', async () => {
  const sql = new Database();
  try {
    const files = new Map<string, Uint8Array>();
    let sqlQueries = 0, sqlTransactions = 0, statCalls = 0;
    const rawDb = database(sql);
    const instrumentedDb = {
      query: async (stmt: string, params?: readonly unknown[]) => { sqlQueries++; return rawDb.query(stmt, params); },
      transaction: async (stmts: {sql: string; params?: readonly unknown[]}[]) => { sqlTransactions++; return rawDb.transaction(stmts); },
    };
    let now = 1000;
    const cache = new WatchBlockCache(instrumentedDb, {
      read: async path => files.get(path),
      writeAtomic: async (path, wire) => { files.set(path, wire.slice()); },
      remove: async path => { files.delete(path); },
      size: async path => { statCalls++; return files.get(path)?.length; },
    }, 'p2-8', 200_000, () => now);

    const chunk1 = unhex(vectors['TV-04'].expected.chunk1.recordHex);
    const blobId = hex(readHeader(chunk1).id);
    await cache.put(blobId, 1, chunk1);

    // Reading the same chunk 10 times within throttle window performs 0 SQL UPDATE transactions!
    sqlTransactions = 0;
    for (let i = 0; i < 10; i++) {
      now += 100;
      const got = await cache.get(blobId, 1);
      expect(got?.length).toBe(chunk1.length);
    }
    expect(sqlTransactions).toBe(0);

    // Explicit flushUsed persists batched timestamps in 1 transaction.
    await cache.flushUsed();
    expect(sqlTransactions).toBe(1);

    // haveChunks across 4096 chunks does 1 SQL query + only 1 stat call (for the 1 cached chunk)!
    sqlQueries = 0;
    statCalls = 0;
    const bitmap = await haveChunks(cache, blobId, 4096, [0, 4095]);
    expect(sqlQueries).toBe(1);
    expect(statCalls).toBe(1);
    expect(bitmap.length).toBeGreaterThan(0);

    // Cold blob: 4096 chunks -> 1 SQL query, 0 stat calls!
    sqlQueries = 0;
    statCalls = 0;
    await haveChunks(cache, '0'.repeat(32), 4096, [0, 4095]);
    expect(sqlQueries).toBe(1);
    expect(statCalls).toBe(0);

    // receiveWrb3 rejects a chunk whose AEAD tag is tampered (even with valid CRC32 & valid SHA-256 CID) without writing to cache!
    const tamperedWire = chunk1.slice();
    tamperedWire[tamperedWire.length - 1] ^= 0xff; // corrupt GCM tag
    const bt = context({...crypto, random: async () => unhex(auth.watchNonce)}, ctx.accountId, ctx.readKey);
    const control = (payload: unknown) => encodeFrame({type: FrameType.Control, flags: 0, streamId: 1, payload: utf8(canonical(payload))});
    const hello = control({
      action: 'AUTH_HELLO', accountId: ctx.accountId, deviceId: auth.phoneDeviceId, keyVersion: 1,
      sessionId: auth.sessionId, nonce: auth.phoneNonce,
    });
    const proof = control({action: 'AUTH_PROOF', proof: vectors['TV-08'].expected.phoneProofB64u});
    const have = control({action: 'v3.haveChunks', blobId, chunkCount: 2, wantRange: [0, 1]});
    const badChunkFrame = encodeFrame({
      type: FrameType.Chunk, flags: 1, streamId: 1,
      payload: concat(u32(9), await crypto.sha256(tamperedWire), tamperedWire),
    });

    const input = concat(hello, proof, have, badChunkFrame);
    const output: Uint8Array[] = [];
    let offset = 0;
    let putCalled = false;
    const spyCache: BlockCache = {
      has: async () => false,
      hasMany: async () => new Set(),
      get: async () => undefined,
      put: async () => { putCalled = true; },
      remove: async () => {},
    };
    await receiveWrb3({
      read: async max => {
        if (offset >= input.length) return null;
        const part = input.subarray(offset, offset + Math.min(64, max));
        offset += part.length;
        return part;
      },
      write: async bytes => { output.push(bytes); },
      close: async () => {},
    }, bt, auth.watchDeviceId, spyCache);
    // Ack status byte (offset 16 header + 8 in ack payload = index 24) must be 2 (integrity failure) and cache.put NOT called!
    const ackFrame = output[3];
    expect(view(ackFrame).getUint32(16)).toBe(9);
    expect(ackFrame[24]).toBe(2);
    expect(putCalled).toBe(false);
  } finally { sql.close(); }
});

test('P2-6 helper: maxHlc selects greater HLC lexicographically', () => {
  expect(maxHlc(watchHlc(1000, 'a'), watchHlc(2000, 'b'))).toBe(watchHlc(2000, 'b'));
  expect(maxHlc(watchHlc(2000, 'b'), watchHlc(1000, 'a'))).toBe(watchHlc(2000, 'b'));
  expect(maxHlc(watchHlc(2000, 'a', 2), watchHlc(2000, 'z', 1))).toBe(watchHlc(2000, 'a', 2));
});
