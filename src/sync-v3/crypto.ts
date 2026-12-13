import {base64ToBytes, bytesToBase64, utf8ToString, encodeUtf8} from '@podjs/framework/bytes';
import {createCrypto, createSyncV2Crypto, hex, lengthPrefixFields, unhex, type CryptoRequest} from '@podjs/framework/crypto';

export const prefix = 'wrss.sync.v3/';
export const uuidAccount = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const idPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
export const hexId = /^[0-9a-f]{32}$/;
export const cidPattern = /^[0-9a-f]{64}$/;
const loneSurrogate = /[\uD800-\uDFFF]/u;
export function utf8(value: string): Uint8Array {
  if (loneSurrogate.test(value)) throw Error('client_non_canonical');
  return encodeUtf8(value);
}
export const text = utf8ToString;
export function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
export function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw Error('invalid_request');
  const bytes = new Uint8Array(4);
  view(bytes).setUint32(0, value);
  return bytes;
}
export function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, bytes) => sum + bytes.length, 0));
  let offset = 0;
  for (const bytes of parts) {
    result.set(bytes, offset);
    offset += bytes.length;
  }
  return result;
}
export function lp(...fields: (string | Uint8Array)[]): Uint8Array {
  return lengthPrefixFields(fields.map(value => typeof value === 'string' ? utf8(value) : value));
}
export const b64url = (bytes: Uint8Array) => bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function unb64url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw Error('invalid_request');
  const bytes = base64ToBytes(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  if (b64url(bytes) !== value) throw Error('invalid_request');
  return bytes;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
  if (typeof value === 'string' && !loneSurrogate.test(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (typeof value === 'object' && value && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => canonical(key) + ':' + canonical(record[key])).join(',') + '}';
  }
  throw Error('client_non_canonical');
}

export function parseCanonical<T>(bytes: Uint8Array): T {
  const source = text(bytes);
  const result = JSON.parse(source) as T;
  const encoded = utf8(canonical(result));
  if (encoded.length !== bytes.length || !encoded.every((byte, index) => byte === bytes[index])) throw Error('client_non_canonical');
  return result;
}

export interface Crypto {
  random(size: number): Promise<Uint8Array>;
  sha256(input: Uint8Array): Promise<Uint8Array>;
  hmac(key: Uint8Array, input: Uint8Array): Promise<Uint8Array>;
  hkdf(key: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array>;
  encrypt(key: Uint8Array, nonce: Uint8Array, input: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  decrypt(key: Uint8Array, nonce: Uint8Array, input: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  gunzip(input: Uint8Array, size: number): Promise<Uint8Array>;
}

export function watchCrypto(request: CryptoRequest, sha256: (input: Uint8Array) => Promise<string>): Crypto {
  const {random, hkdf, encrypt, decrypt, gunzip} = createSyncV2Crypto(request);
  const {hmacSha256} = createCrypto(request);
  return {random, hkdf, encrypt, decrypt, gunzip, hmac: hmacSha256, sha256: async bytes => unhex(await sha256(bytes))};
}
export async function derive(crypto: Crypto, key: Uint8Array, salt: Uint8Array, info: Uint8Array) {
  // The PodJS HKDF bridge always returns 32 bytes. Slice its output, never its request.
  const result = await crypto.hkdf(key, salt, info);
  if (result.length !== 32) throw Error('invalid_hkdf_length');
  return result;
}

export function context(crypto: Crypto, accountId: string, readKey: (version: number) => Promise<Uint8Array | undefined>) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(accountId)) throw Error('invalid_request');
  return {crypto, accountId, readKey, naturalIdKeyVersion: 1};
}
export type Context = ReturnType<typeof context>;
export type Domain = 'meta' | 'state' | 'catalog' | 'chunk' | 'dedup' | 'bluetooth';
export async function accountKey(ctx: Context, version: number) {
  u32(version);
  const key = version > 0 ? await ctx.readKey(version) : undefined;
  if (!key || key.length !== 32) throw Error('client_key_unavailable');
  return key;
}
export function domainSalt(ctx: Context, version: number) {
  return ctx.crypto.sha256(lp(prefix + 'domain-salt', ctx.accountId, u32(version)));
}
export async function domainKey(ctx: Context, version: number, domain: Domain) {
  return derive(ctx.crypto, await accountKey(ctx, version), await domainSalt(ctx, version), utf8(prefix + 'key/' + domain));
}
// A missing negotiation field keeps K7 v1. A later epoch root must agree with
// the verified commitment chain; neither rotation nor a server hint can pick a new root.
export function bindNaturalIdKey(ctx: Context,
    status: {accountId: string; activeKeyVersion: number; naturalIdKeyVersion?: number}, verifiedFirstVersion?: number) {
  const version = status.naturalIdKeyVersion === undefined ? 1 : status.naturalIdKeyVersion;
  ctx.naturalIdKeyVersion = ctx.accountId === status.accountId && Number.isSafeInteger(version) &&
    version > 0 && version <= status.activeKeyVersion &&
    (version === verifiedFirstVersion || (version === 1 && verifiedFirstVersion === undefined)) ? version : 0;
}
export async function naturalId(ctx: Context, entityType: 'channel' | 'bookmark', naturalKey: string) {
  const version = ctx.naturalIdKeyVersion;
  if (!version) throw Error('natural_id_unavailable');
  const key = await domainKey(ctx, version, 'dedup').catch(error => {
    if (error instanceof Error && error.message === 'client_key_unavailable') throw Error('natural_id_unavailable');
    throw error;
  });
  return hex((await ctx.crypto.hmac(key, lp(prefix + 'entity-id', entityType, naturalKey))).subarray(0, 16));
}

export const planes = {book: 'meta', channel: 'meta', note: 'meta', folder: 'meta',
  book_progress: 'state', channel_cursor: 'state', bookmark: 'state'} as const;
export type EntityType = keyof typeof planes;
export type OpRouting = {entityType: EntityType; entityId: string; opId: string; hlc: string; keyVersion: number; salt: string; nonce: string};
export type Envelope = OpRouting & {ciphertext: string};
const maxCiphertext = {book: 4096, channel: 4096, note: 4096, folder: 4096, book_progress: 262144, channel_cursor: 16384, bookmark: 16384};
export async function opSecrets(ctx: Context, route: OpRouting) {
  const {entityType, entityId, opId, hlc, keyVersion} = route;
  if (!Object.hasOwn(planes, entityType) || !idPattern.test(entityId) ||
      !/^[0-9]{13}-[0-9a-f]{4}-[!-~]{1,128}$/.test(hlc) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(opId)) throw Error('invalid_request');
  const plane = planes[entityType];
  const salt = unb64url(route.salt), nonce = unb64url(route.nonce);
  if (salt.length !== 16 || nonce.length !== 12) throw Error('invalid_request');
  const key = await derive(ctx.crypto, await domainKey(ctx, keyVersion, plane), salt,
    lp(prefix + 'op-key', ctx.accountId, u32(keyVersion), entityType, entityId, opId));
  const aad = lp(prefix + 'op-aad', ctx.accountId, u32(keyVersion), plane, entityType, entityId, opId, hlc, salt, nonce);
  return {key, aad, nonce};
}
export async function sealOp(ctx: Context, route: OpRouting, payload: unknown): Promise<Envelope> {
  const plain = utf8(canonical(payload));
  const {key, aad, nonce} = await opSecrets(ctx, route);
  if (plain.length + 16 > maxCiphertext[route.entityType]) throw Error('entity_too_large');
  return {...route, ciphertext: b64url(await ctx.crypto.encrypt(key, nonce, plain, aad))};
}
export async function openOp<T>(ctx: Context, envelope: Envelope): Promise<T> {
  const {key, aad, nonce} = await opSecrets(ctx, envelope);
  const wire = unb64url(envelope.ciphertext);
  if (wire.length < 16 || wire.length > maxCiphertext[envelope.entityType]) throw Error('client_aead_invalid');
  return parseCanonical<T>(await decryptAuthenticated(ctx.crypto, key, nonce, wire, aad));
}
export async function decryptAuthenticated(crypto: Crypto, key: Uint8Array, nonce: Uint8Array, wire: Uint8Array, aad: Uint8Array) {
  try {
    return await crypto.decrypt(key, nonce, wire, aad);
  } catch (cause) {
    throw Error('client_aead_invalid', {cause});
  }
}
export async function randomOp(ctx: Context, route: Omit<OpRouting, 'opId' | 'salt' | 'nonce'>) {
  const uuid = await ctx.crypto.random(16);
  uuid[6] = (uuid[6] & 15) | 64;
  uuid[8] = (uuid[8] & 63) | 128;
  const id = hex(uuid);
  return {...route, opId: id.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5'),
    salt: b64url(await ctx.crypto.random(16)), nonce: b64url(await ctx.crypto.random(12))};
}
