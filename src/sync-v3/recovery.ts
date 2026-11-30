import {concat, decryptAuthenticated, derive, utf8, type Context, type Crypto} from './crypto';

// WatchRSS recovery words encode entropy and a one-byte SHA-256 checksum.
const prefixes = 'ba be bi bo bu ca ce ci co cu da de di do du fa fe fi fo fu ga ge gi go gu ha he hi ho hu ja je'.split(' ');
const suffixes = 'la le li lo lu ma me mi mo mu na ne ni no nu pa pe pi po pu ra re ri ro ru sa se si so su ta te ti to tu va ve vi vo vu wa we wi wo wu ya ye yi yo yu za ze zi zo zu ka ke ki ko ku qa qe qi qo'.split(' ');
export async function encodeRecovery(crypto: Crypto, entropy: Uint8Array) {
  if (entropy.length !== 32) throw Error('invalid_recovery_words');
  const data = concat(entropy, (await crypto.sha256(entropy)).subarray(0, 1));
  const words: string[] = [];
  for (let bit = 0; bit < 264;) {
    let word = 0;
    for (let n = 0; n < 11; n++, bit++) word = (word << 1) | ((data[bit >>> 3] >>> (7 - (bit & 7))) & 1);
    words.push(prefixes[word >>> 6] + suffixes[word & 63]);
  }
  return words.join(' ');
}
export async function decodeRecovery(crypto: Crypto, phrase: string) {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (words.length !== 24) throw Error('invalid_recovery_words');
  const data = new Uint8Array(33);
  let bit = 0;
  for (const word of words) {
    const first = prefixes.indexOf(word.slice(0, 2)), last = suffixes.indexOf(word.slice(2));
    if (first < 0 || last < 0) throw Error('invalid_recovery_words');
    const value = first * 64 + last;
    for (let n = 10; n >= 0; n--, bit++) data[bit >>> 3] |= ((value >>> n) & 1) << (7 - (bit & 7));
  }
  const entropy = data.subarray(0, 32);
  if ((await crypto.sha256(entropy))[0] !== data[32]) throw Error('invalid_recovery_words');
  return entropy;
}
export async function recoveryEnvelope(ctx: Context, version: number, entropy: Uint8Array) {
  if (!Number.isInteger(version) || version < 1 || entropy.length !== 32) throw Error('invalid_recovery_words');
  const key = await derive(ctx.crypto, entropy, await ctx.crypto.sha256(utf8(ctx.accountId)),
    utf8('watchrss/recovery-envelope/v' + version));
  return {key, aad: utf8('watchrss-account-key:' + ctx.accountId + ':' + version + ':recovery')};
}
export async function recoverAccountKey(ctx: Context, version: number, phrase: string, nonce: Uint8Array, ciphertext: Uint8Array) {
  if (nonce.length !== 12 || ciphertext.length !== 48) throw Error('invalid_recovery_envelope');
  const entropy = await decodeRecovery(ctx.crypto, phrase);
  const {key, aad} = await recoveryEnvelope(ctx, version, entropy);
  try { return await decryptAuthenticated(ctx.crypto, key, nonce, ciphertext, aad); }
  finally { key.fill(0); entropy.fill(0); }
}
