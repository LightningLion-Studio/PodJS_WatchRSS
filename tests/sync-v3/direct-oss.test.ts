import {createHash} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {hex, unhex} from '@podjs/framework/crypto';
import type {HttpRequest, HttpResponse} from '../../src/cloud/types';
import type {BlockCache} from '../../src/sync-v3/bluetooth';
import {encodeCatalogPage} from '../../src/sync-v3/catalog';
import {canonical, concat, context, text, utf8} from '../../src/sync-v3/crypto';
import {DemandReader} from '../../src/sync-v3/demand';
import {flushOps, type Intent} from '../../src/sync-v3/engine';
import {md5Base64, SyncV3Error, SyncV3Http, type BlobTransport, type Status} from '../../src/sync-v3/http';
import {readNoteBody, stageNoteBody} from '../../src/sync-v3/note-body';
import {WatchSyncV3Store} from '../../src/sync-v3/store';
import {blobIdentity, catalogGzip, cid, sealManifest, sealRecord, type BlobKind} from '../../src/sync-v3/wrc3';
import {crypto} from './crypto-fixture';
import fixture from './golden-vectors-v3.json';

const vectors = Object.fromEntries(fixture.vectors.map(v => [v.id, v])) as Record<string, {input: any; expected: any}>;
const seed = vectors['TV-01'].input;
const accountKey = unhex(seed.accountKeyHex);
const ctx = context(crypto, seed.accountId, async version => version === 1 ? accountKey : undefined);
const libraryId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const otherLibraryId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const otherAccountId = '22222222-3333-4444-8555-666666666666';
const hlc = '1735689600000-0000-dev_watch_01';
const directCaps: BlobTransport = {
  directUpload: true, directDownload: true, maxIntentBatch: 32, maxDownloadBatch: 64, presignTtlSeconds: 300,
};
const baseStatus: Status = {
  protocolVersion: 3, accountId: ctx.accountId, libraryId, headSeq: '5',
  retentionFloor: '1', activeKeyVersion: 1, writable: true, migrationState: 'v3_ready',
  blobTransport: directCaps,
};
const apiOrigin = 'https://sync.example';
const ossOrigin = 'https://oss.watchrss.cn';

function assertBareOssHeaders(headers: Record<string, string>) {
  const keys = Object.keys(headers).map(k => k.toLowerCase());
  expect(keys).not.toContain('authorization');
  expect(keys).not.toContain('apikey');
  expect(keys).not.toContain('cookie');
  expect(keys).not.toContain('host');
  expect(keys).not.toContain('content-length');
  expect(keys.some(k => k.startsWith('x-watchrss-'))).toBe(false);
}

function memoryCache(): BlockCache {
  const map = new Map<string, Uint8Array>();
  const key = (id: string, index: number) => id + ':' + index;
  return {
    has: async (id, index) => map.has(key(id, index)),
    get: async (id, index) => map.get(key(id, index)),
    put: async (id, index, bytes) => { map.set(key(id, index), bytes.slice()); },
    remove: async (id, index) => { map.delete(key(id, index)); },
  };
}

function jsonReply(value: unknown, status = 200): HttpResponse {
  return {status, headers: {'content-type': 'application/json'}, body: utf8(JSON.stringify(value))};
}

async function makeBookBlob(kind: BlobKind, pages: Uint8Array[], chunksPerSegment = 2) {
  const plain = concat(...pages), hash = await crypto.sha256(plain);
  const identity = await blobIdentity(ctx, 1, kind, hash), compressed = kind === 'catalog';
  const records = await Promise.all(pages.map((page, i) =>
    sealRecord(ctx, 1, identity, i, plain.length, page, compressed ? catalogGzip(page) : undefined)));
  const segments = [];
  const segmentWires = new Map<string, Uint8Array>();
  for (let start = 0; start < records.length; start += chunksPerSegment) {
    const slice = records.slice(start, start + chunksPerSegment);
    const wire = concat(...slice), segmentCid = await cid(ctx, wire);
    segmentWires.set(segmentCid, wire);
    segments.push({
      cid: segmentCid, chunkStart: start, chunkCount: slice.length, wireBytes: wire.length,
      ...(compressed ? {chunkWireLens: slice.map(r => r.length)} : {}),
    });
  }
  const manifest = await sealManifest(ctx, 1, identity, {
    version: 3, blobKind: kind, blobId: hex(identity.id), chunkCount: pages.length,
    chunkPlainSize: 65536, chunksPerSegment, compressed, plainSha256: hex(hash),
    plainTotalBytes: plain.length, segments,
  });
  return {records, segments, segmentWires, manifest, manifestCid: await cid(ctx, manifest), identity};
}

test('md5Base64 matches RFC 1321 and node:crypto across block boundaries up to 524,928 B', () => {
  expect(md5Base64(new Uint8Array())).toBe('1B2M2Y8AsgTpgAmY7PhCfg==');
  expect(md5Base64(utf8('abc'))).toBe('kAFQmDzST7DWlj99KOF/cg==');
  for (const len of [0, 1, 3, 55, 56, 63, 64, 65, 127, 128, 129, 65616, 524928]) {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) buf[i] = (i * 31 + 7) & 0xff;
    const expected = createHash('md5').update(buf).digest('base64');
    expect(md5Base64(buf)).toBe(expected);
  }
});

test('directSend validates https origin, strips WatchRSS auth headers without reading credentials, and rejects 302', async () => {
  let credCalls = 0;
  let seenReq: HttpRequest | undefined;
  let replyStatus = 200;
  const api = new SyncV3Http({
    request: async req => {
      seenReq = req;
      return {status: replyStatus, headers: {}, body: new Uint8Array([1, 2, 3])};
    },
  }, apiOrigin, async () => {
    credCalls++;
    return {token: 'secret-token', deviceId: 'watch-1'};
  });

  for (const bad of [
    'http://oss.watchrss.cn/key',
    'https://localhost/key',
    'https://sub.localhost/key',
    'https://127.0.0.1/key',
    'https://10.0.0.1/key',
    'https://192.168.1.2/key',
    'https://172.16.0.1/key',
    'https://169.254.169.254/latest',
    'https://[::1]/key',
    'https://user:pass@oss.watchrss.cn/key',
    'https://oss.watchrss.cn/key with space',
    'https://oss.watchrss.cn:99999/key',
  ]) {
    await expect(api.directSend('GET', bad)).rejects.toThrow('invalid_direct_url');
  }

  const reply = await api.directSend('PUT', `${ossOrigin}/watchrss/sync3-v3c/obj.bin?sig=abc`, {
    'Content-Type': 'application/octet-stream',
    'Content-MD5': '1B2M2Y8AsgTpgAmY7PhCfg==',
    'x-oss-forbid-overwrite': 'true',
    Authorization: 'Bearer leaked',
    apikey: 'leaked-key',
    'X-WatchRSS-Device-Id': 'watch-1',
    'X-WatchRSS-Library-Id': libraryId,
    'X-WatchRSS-Sync-Capability': '3',
    Host: 'evil.example',
    'Content-Length': '999',
  }, new Uint8Array([9, 8]));
  expect(reply.status).toBe(200);
  expect(credCalls).toBe(0);
  expect(seenReq!.headers).toEqual({
    'Content-Type': 'application/octet-stream',
    'Content-MD5': '1B2M2Y8AsgTpgAmY7PhCfg==',
    'x-oss-forbid-overwrite': 'true',
  });
  assertBareOssHeaders(seenReq!.headers);

  replyStatus = 302;
  await expect(api.directSend('GET', `${ossOrigin}/watchrss/sync3-v3c/obj.bin`)).rejects.toMatchObject({
    status: 302, code: 'direct_redirect_rejected',
  });
});

test('status negotiates blobTransport, defaults disabled when omitted, and clears URL cache on account/library switch', async () => {
  let now = 1_700_000_000_000;
  let currentStatus: Record<string, unknown> = {...baseStatus};
  let downloadUrlCalls = 0;
  const sampleCid = 'a'.repeat(64);
  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/status')) return jsonReply(currentStatus);
      if (req.url.endsWith('/blobs/download-urls')) {
        downloadUrlCalls++;
        return jsonReply({
          items: [{
            cid: sampleCid, wireBytes: 80, mode: 'direct',
            expiresAt: new Date(now + 300_000).toISOString(),
            url: `${ossOrigin}/obj/${sampleCid}?v=${downloadUrlCalls}`,
            headers: {},
          }],
          missing: [],
        });
      }
      if (req.url.startsWith(ossOrigin)) {
        assertBareOssHeaders(req.headers);
        return {status: 200, headers: {}, body: new Uint8Array(80)};
      }
      throw Error('unexpected ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}), () => now);

  // Default before status: disabled
  expect(api.blobTransport).toEqual({
    directUpload: false, directDownload: false, maxIntentBatch: 32, maxDownloadBatch: 64, presignTtlSeconds: 300,
  });

  // Negotiated enabled with clamped batch limits
  currentStatus = {...baseStatus, blobTransport: {
    directUpload: true, directDownload: true, maxIntentBatch: 100, maxDownloadBatch: 200, presignTtlSeconds: 300,
  }};
  await api.status();
  expect(api.blobTransport).toEqual(directCaps);

  // Populate cache & verify cache hit
  await api.blob(sampleCid, undefined, libraryId);
  await api.blob(sampleCid, undefined, libraryId);
  expect(downloadUrlCalls).toBe(1);

  // Library switch clears URL cache
  currentStatus = {...baseStatus, libraryId: otherLibraryId};
  await api.status();
  await api.blob(sampleCid, undefined, otherLibraryId);
  expect(downloadUrlCalls).toBe(2);

  // Account switch clears URL cache
  currentStatus = {...baseStatus, accountId: otherAccountId, libraryId: otherLibraryId};
  await api.status();
  await api.blob(sampleCid, undefined, otherLibraryId);
  expect(downloadUrlCalls).toBe(3);

  // Omitted blobTransport disables direct mode
  const {blobTransport: _omit, ...legacyStatus} = baseStatus;
  currentStatus = legacyStatus;
  await api.status();
  expect(api.blobTransport.directUpload).toBe(false);
  expect(api.blobTransport.directDownload).toBe(false);

  // Invalid blobTransport rejects
  currentStatus = {...baseStatus, blobTransport: {directUpload: 'yes'}};
  await expect(api.status()).rejects.toThrow('invalid_sync_status');
});

test('stageNoteBody uses upload-intent -> bare direct PUT (200 & 409) -> dedup -> commit when directUpload is enabled', async () => {
  const ossObjects = new Map<string, Uint8Array>();
  const requests: {method: string; url: string; headers: Record<string, string>; body?: string}[] = [];
  let conflictOnce = true;

  const api = new SyncV3Http({
    request: async req => {
      requests.push({
        method: req.method, url: req.url, headers: {...req.headers},
        body: req.url.startsWith(apiOrigin) && req.body ? text(req.body) : undefined,
      });
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.endsWith('/blobs/upload-intent')) {
        const parsed = JSON.parse(text(req.body!)) as {blobs: {cid: string; blobKind: number; wireBytes: number; contentMd5: string}[]};
        return jsonReply({
          items: parsed.blobs.map((b, idx) => {
            if (ossObjects.has(b.cid)) return {cid: b.cid, status: 'stored', wireBytes: b.wireBytes};
            return {
              cid: b.cid, status: 'upload', wireBytes: b.wireBytes,
              uploadToken: (idx + 1).toString(16).padStart(16, '0'),
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              upload: {
                method: 'PUT',
                url: `${ossOrigin}/watchrss/sync3-v3c/${b.cid}.bin?x-oss-signature=sig`,
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'Content-MD5': b.contentMd5,
                  'x-oss-forbid-overwrite': 'true',
                },
              },
            };
          }),
        });
      }
      if (req.url.startsWith(ossOrigin) && req.method === 'PUT') {
        assertBareOssHeaders(req.headers);
        expect(req.headers['Content-Type']).toBe('application/octet-stream');
        expect(req.headers['x-oss-forbid-overwrite']).toBe('true');
        expect(req.headers['Content-MD5']).toBe(md5Base64(req.body!));
        const objCid = req.url.split('/').at(-1)!.split('.')[0];
        ossObjects.set(objCid, req.body!.slice());
        // Simulate idempotent retry returning 409 FileAlreadyExists on the first blob
        if (conflictOnce) {
          conflictOnce = false;
          return {status: 409, headers: {}, body: new Uint8Array()};
        }
        return {status: 200, headers: {etag: `"${createHash('md5').update(req.body!).digest('hex')}"`}, body: new Uint8Array()};
      }
      if (req.url.endsWith('/blobs/commit')) {
        const parsed = JSON.parse(text(req.body!)) as {blobs: {cid: string; uploadToken: string}[]};
        return jsonReply({
          results: parsed.blobs.map(b => ({cid: b.cid, status: 'stored', wireBytes: ossObjects.get(b.cid)!.length})),
        });
      }
      throw Error('unexpected ' + req.method + ' ' + req.url);
    },
  }, apiOrigin, async () => ({token: 'watch-tok', deviceId: 'watch-1'}));

  await api.status();
  const intent: Intent = {
    entityType: 'note', entityId: 'note-1', expectedVersion: '0', hlc,
    payload: {title: 'Test Note', markdown: '# Hello Direct OSS\nBody text.', plainText: 'Hello Direct OSS'},
  };
  const staged = await stageNoteBody(ctx, api, libraryId, 1, intent);
  expect(staged.referencedCids).toHaveLength(2); // segment + manifest
  // Never hit /blobs/check or proxy PUT /blobs/{cid}
  expect(requests.some(r => r.url.endsWith('/blobs/check'))).toBe(false);
  expect(requests.some(r => r.method === 'PUT' && r.url.startsWith(apiOrigin))).toBe(false);
  // Used upload-intent (exact contract) -> 2 bare OSS PUTs (409 + 200) -> 1 commit
  const intentReq = JSON.parse(requests.find(r => r.url.endsWith('/blobs/upload-intent'))!.body!);
  expect(intentReq.blobs).toHaveLength(2);
  for (const b of intentReq.blobs) {
    expect(b.blobKind).toBe(3); // note_body
    expect(Object.keys(b).sort()).toEqual(['blobKind', 'cid', 'contentMd5', 'wireBytes']);
  }
  expect(requests.filter(r => r.method === 'PUT' && r.url.startsWith(ossOrigin))).toHaveLength(2);
  const commitReq = JSON.parse(requests.find(r => r.url.endsWith('/blobs/commit'))!.body!);
  expect(commitReq.blobs).toHaveLength(2);

  // Second upload of identical note body hits dedup (status: "stored") -> 0 OSS PUTs, 0 commits!
  requests.length = 0;
  await stageNoteBody(ctx, api, libraryId, 1, intent);
  expect(requests.map(r => r.url.split('/v3')[1])).toEqual(['/blobs/upload-intent']);
});

test('direct upload failure and commit missing fall back to proxy PUT; 422 integrity_mismatch is not masked', async () => {
  const wire = unhex(vectors['TV-04'].expected.chunk1.recordHex);
  const wireCid = hex(await crypto.sha256(wire));
  let scenario: 'oss_503' | 'commit_missing' | 'commit_422' | 'intent_disabled' = 'oss_503';
  const calls: string[] = [];

  const api = new SyncV3Http({
    request: async req => {
      calls.push(`${req.method} ${req.url.startsWith(ossOrigin) ? 'OSS' : req.url.split('/v3')[1]}`);
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.endsWith('/blobs/upload-intent')) {
        if (scenario === 'intent_disabled') {
          return jsonReply({error: {code: 'service_unavailable', details: {reason: 'disabled'}}}, 503);
        }
        return jsonReply({
          items: [{
            cid: wireCid, status: 'upload', wireBytes: wire.length,
            uploadToken: '00000000000000aa',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            upload: {
              method: 'PUT', url: `${ossOrigin}/watchrss/sync3-v3c/${wireCid}.bin`,
              headers: {'Content-Type': 'application/octet-stream', 'Content-MD5': md5Base64(wire), 'x-oss-forbid-overwrite': 'true'},
            },
          }],
        });
      }
      if (req.url.startsWith(ossOrigin) && req.method === 'PUT') {
        assertBareOssHeaders(req.headers);
        if (scenario === 'oss_503') return {status: 503, headers: {}, body: new Uint8Array()};
        return {status: 200, headers: {}, body: new Uint8Array()};
      }
      if (req.url.endsWith('/blobs/commit')) {
        if (scenario === 'commit_missing') return jsonReply({results: [{cid: wireCid, status: 'missing'}]});
        if (scenario === 'commit_422') return jsonReply({error: {code: 'integrity_mismatch'}}, 422);
        return jsonReply({results: [{cid: wireCid, status: 'stored', wireBytes: wire.length}]});
      }
      if (req.url.endsWith('/blobs/check')) return jsonReply({present: [], missing: [wireCid]});
      if (req.url.endsWith('/blobs/' + wireCid) && req.method === 'PUT') {
        return jsonReply({cid: wireCid, wireBytes: wire.length, created: true}, 201);
      }
      throw Error('unexpected ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}));

  await api.status();

  // 1. OSS 503 retries direct once, then falls back to proxy PUT
  calls.length = 0;
  await api.uploadBlobs(libraryId, new Map([[wireCid, wire]]));
  expect(calls).toEqual(['POST /blobs/upload-intent', 'PUT OSS', 'PUT OSS', `PUT /blobs/${wireCid}`]);

  // 2. Commit returns status=missing -> falls back to proxy PUT
  scenario = 'commit_missing';
  calls.length = 0;
  await api.uploadBlobs(libraryId, new Map([[wireCid, wire]]));
  expect(calls).toEqual(['POST /blobs/upload-intent', 'PUT OSS', 'POST /blobs/commit', `PUT /blobs/${wireCid}`]);

  // 3. Commit returns 422 integrity_mismatch -> must propagate, NOT mask with proxy PUT
  scenario = 'commit_422';
  calls.length = 0;
  await expect(api.uploadBlobs(libraryId, new Map([[wireCid, wire]]))).rejects.toMatchObject({
    status: 422, code: 'integrity_mismatch',
  });
  expect(calls).toEqual(['POST /blobs/upload-intent', 'PUT OSS', 'POST /blobs/commit']);

  // 4. upload-intent returns 503 disabled -> falls back to proxy checkBlobs + putBlob
  scenario = 'intent_disabled';
  calls.length = 0;
  await api.uploadBlobs(libraryId, new Map([[wireCid, wire]]));
  expect(calls).toEqual(['POST /blobs/upload-intent', 'POST /blobs/check', `PUT /blobs/${wireCid}`]);
});

test('flushOps uploads missing blobs via Direct OSS when status.blobTransport.directUpload is true', async () => {
  const sql = new Database();
  try {
    const wire = unhex(vectors['TV-04'].expected.chunk1.recordHex);
    const wireCid = hex(await crypto.sha256(wire));
    const store = new WatchSyncV3Store({
      query: async (s, p = []) => sql.query(s).all(...p as any[]) as Record<string, unknown>[],
      transaction: async stmts => {
        sql.transaction(() => stmts.forEach(({sql: s, params}) => sql.query(s).run(...(params ?? []) as any[])))();
      },
    }, 'direct-flush', {
      seal: async (_aad, v) => canonical(v),
      open: async (_aad, v) => JSON.parse(v),
    }, async requested => {
      expect(requested).toBe(wireCid);
      return wire;
    });
    await store.queue({entityType: 'book', entityId: 'book-1', expectedVersion: '0', hlc, payload: {title: 'B'}, referencedCids: [wireCid]});
    const events: string[] = [];
    const api = new SyncV3Http({
      request: async req => {
        if (req.url.startsWith(ossOrigin)) {
          assertBareOssHeaders(req.headers);
          events.push('OSS_PUT');
          return {status: 200, headers: {}, body: new Uint8Array()};
        }
        const path = req.url.split('/v3')[1];
        events.push(path);
        if (path === '/blobs/check') return jsonReply({present: [], missing: [wireCid]});
        if (path === '/blobs/upload-intent') {
          return jsonReply({items: [{
            cid: wireCid, status: 'upload', wireBytes: wire.length, uploadToken: '0000000000000001',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            upload: {method: 'PUT', url: `${ossOrigin}/watchrss/sync3-v3c/${wireCid}.bin`, headers: {'Content-Type': 'application/octet-stream', 'Content-MD5': md5Base64(wire), 'x-oss-forbid-overwrite': 'true'}},
          }]});
        }
        if (path === '/blobs/commit') return jsonReply({results: [{cid: wireCid, status: 'stored', wireBytes: wire.length}]});
        if (path === '/ops') {
          const {ops} = JSON.parse(text(req.body!));
          return jsonReply({headSeq: '6', results: ops.map((op: any) => ({opId: op.opId, status: 'applied', seq: '6', newVersion: '1'}))});
        }
        throw Error('unexpected ' + path);
      },
    }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}));

    await flushOps(ctx, api, store, baseStatus, {copyId: async () => 'c', itemTimes: async () => ({}), references: async () => ({})});
    expect(events).toEqual(['/blobs/check', '/blobs/upload-intent', 'OSS_PUT', '/blobs/commit', '/ops']);
  } finally { sql.close(); }
});

test('DemandReader batch-prefetches Manifest + Segment URLs and reuses cached URL for Range 206 page turns (plus mode: proxy)', async () => {
  // Build a 3-chapter book where each chapter is ~64 KiB so chapters span 3 chunks across 2 segments (chunksPerSegment=2)
  const chunkText = (n: number) => utf8(canonical({
    chapterIndex: n, title: `Chapter ${n}`, contentText: `第${n}章:` + '文'.repeat(21_000), contentHtml: null, url: '',
  }) + '\n');
  const ch1 = chunkText(1), ch2 = chunkText(2), ch3 = chunkText(3);
  const fullPlain = concat(ch1, ch2, ch3);
  const pages: Uint8Array[] = [];
  for (let off = 0; off < fullPlain.length; off += 65536) pages.push(fullPlain.subarray(off, off + 65536));
  const body = await makeBookBlob('book_body', pages, 2);
  const entries = [
    {ordinal: 1, title: 'Chapter 1', byteOffset: 0, byteLength: ch1.length},
    {ordinal: 2, title: 'Chapter 2', byteOffset: ch1.length, byteLength: ch2.length},
    {ordinal: 3, title: 'Chapter 3', byteOffset: ch1.length + ch2.length, byteLength: ch3.length},
  ];
  const catalog = await makeBookBlob('catalog', [encodeCatalogPage(entries, true)], 2);
  expect(body.segments.length).toBeGreaterThanOrEqual(2);

  const objects = new Map<string, Uint8Array>([
    [catalog.manifestCid, catalog.manifest],
    [body.manifestCid, body.manifest],
    ...catalog.segmentWires.entries(),
    ...body.segmentWires.entries(),
  ]);
  // Mark segment 1 as legacy supabase (mode: "proxy") to verify mixed direct + proxy compatibility!
  const proxyCid = body.segments[1].cid;

  let now = 1_700_000_000_000;
  const downloadUrlBatches: string[][] = [];
  const ossGets: {cid: string; range?: string}[] = [];
  const proxyGets: {cid: string; range?: string}[] = [];

  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.endsWith('/blobs/download-urls')) {
        const {cids} = JSON.parse(text(req.body!)) as {cids: string[]};
        downloadUrlBatches.push(cids);
        return jsonReply({
          items: cids.map(id => {
            const bytes = objects.get(id)!;
            if (id === proxyCid) return {cid: id, wireBytes: bytes.length, mode: 'proxy'};
            return {
              cid: id, wireBytes: bytes.length, mode: 'direct',
              expiresAt: new Date(now + 300_000).toISOString(),
              url: `${ossOrigin}/watchrss/sync3-v3c/${id}.bin?x-oss-signature=ok`,
              headers: {},
            };
          }),
          missing: [],
        });
      }
      if (req.url.startsWith(ossOrigin)) {
        assertBareOssHeaders(req.headers);
        const id = req.url.split('/').at(-1)!.split('.')[0];
        const data = objects.get(id)!;
        const range = req.headers.Range;
        ossGets.push({cid: id, range});
        if (!range) return {status: 200, headers: {etag: '"deadbeefdeadbeefdeadbeefdeadbeef"'}, body: data};
        const [start, end] = range.slice(6).split('-').map(Number);
        return {
          status: 206,
          headers: {'content-range': `bytes ${start}-${end}/${data.length}`, etag: '"deadbeefdeadbeefdeadbeefdeadbeef"'},
          body: data.subarray(start, end + 1),
        };
      }
      if (req.url.includes('/blobs/')) {
        const id = req.url.split('/').at(-1)!;
        const data = objects.get(id)!;
        const range = req.headers.Range;
        proxyGets.push({cid: id, range});
        if (!range) return {status: 200, headers: {}, body: data};
        const [start, end] = range.slice(6).split('-').map(Number);
        return {status: 206, headers: {'content-range': `bytes ${start}-${end}/${data.length}`}, body: data.subarray(start, end + 1)};
      }
      throw Error('unexpected ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}), () => now);

  await api.status();
  const reader = new DemandReader(ctx, api, memoryCache());
  const book = {bodyManifestCid: body.manifestCid, catalogCid: catalog.manifestCid, chapterCount: 3};

  const readChapter = async (ordinal: number) => {
    const parts: Uint8Array[] = [];
    await reader.chapter(book, ordinal, b => { parts.push(b); });
    return text(concat(...parts));
  };

  const out1 = await readChapter(1);
  expect(out1).toContain('第1章:');
  // First download-urls batch prefetched BOTH manifests together!
  expect(downloadUrlBatches[0]).toEqual([catalog.manifestCid, body.manifestCid]);
  // Direct OSS served manifests and segment 0 via Range 206 (with MD5 ETag, NOT SHA-256)
  expect(ossGets.some(g => g.cid === body.segments[0].cid && g.range?.startsWith('bytes='))).toBe(true);

  // Flip to chapter 2 (still in segment 0 + possibly segment 1)
  const batchesBeforeCh2 = downloadUrlBatches.length;
  const out2 = await readChapter(2);
  expect(out2).toContain('第2章:');

  // Flip to chapter 3 (touches proxy segment 1)
  const out3 = await readChapter(3);
  expect(out3).toContain('第3章:');
  expect(proxyGets.some(g => g.cid === proxyCid && g.range?.startsWith('bytes='))).toBe(true);
  // Segment 0 URL was NEVER requested twice from download-urls across all 3 chapters
  const seg0DownloadUrlCount = downloadUrlBatches.filter(b => b.includes(body.segments[0].cid)).length;
  expect(seg0DownloadUrlCount).toBe(1);
  expect(batchesBeforeCh2).toBeGreaterThanOrEqual(2);
  reader.closeWindow();
});

test('presigned URL expires at expiresAt - 60s, refreshes once on 403, clears on library_changed, and falls back to proxy on failure', async () => {
  let now = 1_700_000_000_000;
  const blobBytes = new Uint8Array(160);
  for (let i = 0; i < blobBytes.length; i++) blobBytes[i] = i;
  const blobCid = hex(await crypto.sha256(blobBytes));
  const range = {start: 16, end: 95, total: blobBytes.length};

  let urlVersion = 0;
  let ossMode: 'ok' | '403_once' | '403_always' | '503_always' | 'network_error' | '302' = 'ok';
  let ossAttempts = 0;
  let proxyAttempts = 0;
  let triggerLibraryChanged = false;

  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.includes('/updates?') && req.url.endsWith('&after=0') && triggerLibraryChanged) {
        return jsonReply({error: {code: 'library_changed'}}, 409);
      }
      if (req.url.endsWith('/blobs/download-urls')) {
        urlVersion++;
        return jsonReply({
          items: [{
            cid: blobCid, wireBytes: blobBytes.length, mode: 'direct',
            expiresAt: new Date(now + 300_000).toISOString(),
            url: `${ossOrigin}/watchrss/sync3-v3c/${blobCid}.bin?v=${urlVersion}`,
            headers: {},
          }],
          missing: [],
        });
      }
      if (req.url.startsWith(ossOrigin)) {
        assertBareOssHeaders(req.headers);
        ossAttempts++;
        if (ossMode === 'network_error') throw Error('ENETUNREACH');
        if (ossMode === '302') return {status: 302, headers: {location: 'https://evil.example/x'}, body: new Uint8Array()};
        if (ossMode === '503_always') return {status: 503, headers: {}, body: new Uint8Array()};
        if (ossMode === '403_always') return {status: 403, headers: {}, body: new Uint8Array()};
        if (ossMode === '403_once') {
          ossMode = 'ok';
          return {status: 403, headers: {}, body: new Uint8Array()};
        }
        return {
          status: 206,
          headers: {'content-range': `bytes ${range.start}-${range.end}/${range.total}`},
          body: blobBytes.subarray(range.start, range.end + 1),
        };
      }
      if (req.url.endsWith('/blobs/' + blobCid)) {
        proxyAttempts++;
        return {
          status: 206,
          headers: {'content-range': `bytes ${range.start}-${range.end}/${range.total}`},
          body: blobBytes.subarray(range.start, range.end + 1),
        };
      }
      throw Error('unexpected ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}), () => now);

  await api.status();

  // 1. Initial fetch -> v1, cached at now + 239s (before expiresAt - 60s)
  const r1 = await api.blob(blobCid, range, libraryId);
  expect(r1).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(urlVersion).toBe(1);
  now += 239_000;
  await api.blob(blobCid, range, libraryId);
  expect(urlVersion).toBe(1); // still cached!

  // 2. At expiresAt - 60s -> expired, refreshes to v2
  now += 1_000;
  await api.blob(blobCid, range, libraryId);
  expect(urlVersion).toBe(2);

  // 3. 403 on OSS -> automatically refreshes URL ONCE (v3) and succeeds without proxy
  ossMode = '403_once';
  ossAttempts = 0;
  const r3 = await api.blob(blobCid, range, libraryId);
  expect(r3).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(urlVersion).toBe(3);
  expect(ossAttempts).toBe(2);
  expect(proxyAttempts).toBe(0);

  // 4. library_changed clears cache -> next blob fetches v4
  triggerLibraryChanged = true;
  await expect(api.updates('0', libraryId)).rejects.toMatchObject({code: 'library_changed'});
  triggerLibraryChanged = false;
  await api.blob(blobCid, range, libraryId);
  expect(urlVersion).toBe(4);

  // 5. 403 twice -> refreshes once (v5), then falls back cleanly to proxy
  ossMode = '403_always';
  ossAttempts = 0;
  proxyAttempts = 0;
  const r5 = await api.blob(blobCid, range, libraryId);
  expect(r5).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(urlVersion).toBe(5);
  expect(ossAttempts).toBe(2);
  expect(proxyAttempts).toBe(1);

  // 6. OSS 503 -> retries direct once, then falls back cleanly to proxy
  ossMode = '503_always';
  ossAttempts = 0;
  proxyAttempts = 0;
  const r6 = await api.blob(blobCid, range, libraryId);
  expect(r6).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(ossAttempts).toBe(2);
  expect(proxyAttempts).toBe(1);

  // 7. Direct network error -> retries direct once, then falls back cleanly to proxy
  ossMode = 'network_error';
  ossAttempts = 0;
  proxyAttempts = 0;
  const r7 = await api.blob(blobCid, range, libraryId);
  expect(r7).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(ossAttempts).toBe(2);
  expect(proxyAttempts).toBe(1);

  // 8. 302 redirect on OSS -> rejected without following, falls back to proxy
  ossMode = '302';
  ossAttempts = 0;
  proxyAttempts = 0;
  const r8 = await api.blob(blobCid, range, libraryId);
  expect(r8).toEqual(blobBytes.subarray(range.start, range.end + 1));
  expect(ossAttempts).toBe(1);
  expect(proxyAttempts).toBe(1);
});

test('readNoteBody prefetches segment URLs and reads note body via direct OSS Range 206', async () => {
  const markdown = '# Direct Note\n' + '笔记正文'.repeat(500);
  const stored = new Map<string, Uint8Array>();
  let downloadUrlCalls = 0;
  let ossRangeGets = 0;

  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.endsWith('/blobs/upload-intent')) {
        const {blobs} = JSON.parse(text(req.body!));
        return jsonReply({
          items: blobs.map((b: any, i: number) => ({
            cid: b.cid, status: 'upload', wireBytes: b.wireBytes,
            uploadToken: (i + 10).toString(16).padStart(16, '0'),
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            upload: {
              method: 'PUT', url: `${ossOrigin}/watchrss/sync3-v3c/${b.cid}.bin`,
              headers: {'Content-Type': 'application/octet-stream', 'Content-MD5': b.contentMd5, 'x-oss-forbid-overwrite': 'true'},
            },
          })),
        });
      }
      if (req.url.startsWith(ossOrigin) && req.method === 'PUT') {
        assertBareOssHeaders(req.headers);
        stored.set(req.url.split('/').at(-1)!.split('.')[0], req.body!.slice());
        return {status: 200, headers: {}, body: new Uint8Array()};
      }
      if (req.url.endsWith('/blobs/commit')) {
        const {blobs} = JSON.parse(text(req.body!));
        return jsonReply({results: blobs.map((b: any) => ({cid: b.cid, status: 'stored', wireBytes: stored.get(b.cid)!.length}))});
      }
      if (req.url.endsWith('/blobs/download-urls')) {
        downloadUrlCalls++;
        const {cids} = JSON.parse(text(req.body!));
        return jsonReply({
          items: cids.map((id: string) => ({
            cid: id, wireBytes: stored.get(id)!.length, mode: 'direct',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            url: `${ossOrigin}/watchrss/sync3-v3c/${id}.bin`,
            headers: {},
          })),
          missing: [],
        });
      }
      if (req.url.startsWith(ossOrigin) && req.method === 'GET') {
        assertBareOssHeaders(req.headers);
        const bytes = stored.get(req.url.split('/').at(-1)!.split('.')[0])!;
        if (!req.headers.Range) return {status: 200, headers: {}, body: bytes};
        ossRangeGets++;
        const [start, end] = req.headers.Range.slice(6).split('-').map(Number);
        return {status: 206, headers: {'content-range': `bytes ${start}-${end}/${bytes.length}`}, body: bytes.subarray(start, end + 1)};
      }
      throw Error('unexpected ' + req.method + ' ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}));

  await api.status();
  const staged = await stageNoteBody(ctx, api, libraryId, 1, {
    entityType: 'note', entityId: 'note-direct', expectedVersion: '0', hlc,
    payload: {title: 'Note', markdown, plainText: 'Direct Note'},
  });
  const decoded = await readNoteBody(ctx, api, libraryId, staged.payload);
  expect(decoded).toBe(markdown);
  expect(downloadUrlCalls).toBe(2); // 1 for manifest, 1 batched for segments
  expect(ossRangeGets).toBe(1);
});

test('download-urls missing cid throws 404 not_found without falling back to proxy', async () => {
  const missingCid = 'f'.repeat(64);
  let proxyCalled = false;
  const api = new SyncV3Http({
    request: async req => {
      if (req.url.endsWith('/status')) return jsonReply(baseStatus);
      if (req.url.endsWith('/blobs/download-urls')) return jsonReply({items: [], missing: [missingCid]});
      if (req.url.endsWith('/blobs/' + missingCid)) { proxyCalled = true; return {status: 404, headers: {}, body: new Uint8Array()}; }
      throw Error('unexpected ' + req.url);
    },
  }, apiOrigin, async () => ({token: 't', deviceId: 'watch'}));

  await api.status();
  await expect(api.blob(missingCid, undefined, libraryId)).rejects.toBeInstanceOf(SyncV3Error);
  await expect(api.blob(missingCid, undefined, libraryId)).rejects.toMatchObject({status: 404, code: 'not_found'});
  expect(proxyCalled).toBe(false);
});
