import {createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes} from 'node:crypto';
import {gunzipSync, gzipSync} from 'node:zlib';
import type {Crypto} from '../../src/sync-v3/crypto';
export const crypto: Crypto = {
  random: async size => randomBytes(size),
  sha256: async input => createHash('sha256').update(input).digest(),
  hmac: async (key, input) => createHmac('sha256', key).update(input).digest(),
  hkdf: async (key, salt, info) => new Uint8Array(hkdfSync('sha256', key, salt, info, 32)),
  async encrypt(key, nonce, input, aad) {
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
    return Buffer.concat([cipher.update(input), cipher.final(), cipher.getAuthTag()]);
  },
  async decrypt(key, nonce, input, aad) {
    const cipher = createDecipheriv('aes-256-gcm', key, nonce).setAAD(aad).setAuthTag(input.subarray(input.length - 16));
    return Buffer.concat([cipher.update(input.subarray(0, input.length - 16)), cipher.final()]);
  },
  gunzip: async (input, size) => gunzipSync(input, {maxOutputLength: Math.max(1, size)}),
};
export const snapshotCrypto = {
  random: crypto.random, hkdf: crypto.hkdf, sha256: async (input: Uint8Array) => Buffer.from(await crypto.sha256(input)).toString('hex'),
  encrypt: async (key: Uint8Array, aad: Uint8Array, input: Uint8Array) => {
    const nonce = await crypto.random(12);
    return {nonce, ciphertext: await crypto.encrypt(key, nonce, input, aad)};
  },
  decrypt: (key: Uint8Array, aad: Uint8Array, nonce: Uint8Array, input: Uint8Array) => crypto.decrypt(key, nonce, input, aad),
  gunzip: crypto.gunzip, gzip: async (input: Uint8Array) => gzipSync(input),
};
