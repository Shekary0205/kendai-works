import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, createSign, createHash } from 'node:crypto';
import { APPLE_BUNDLE_ID, isValidRawNonce, sha256Hex, verifyAppleIdentityToken, type AppleJwk } from '../../supabase/functions/make-server-04680042/apple.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pub = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
const keys: AppleJwk[] = [{ kty: 'RSA', kid: 'K1', alg: 'RS256', n: pub.n, e: pub.e }];
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const NOW = 1_800_000_000;
const RAW = 'abcdefghijklmnop0123456789';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function makeToken(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'K1' }) {
  const data = `${b64(header)}.${b64(payload)}`;
  const sig = createSign('RSA-SHA256').update(data).sign(privateKey).toString('base64url');
  return `${data}.${sig}`;
}
const base = { iss: 'https://appleid.apple.com', aud: APPLE_BUNDLE_ID, exp: NOW + 600, iat: NOW, sub: '001234.abcdef.0123', nonce: hash(RAW), email: 'x@privaterelay.appleid.com', is_private_email: 'true' };

describe('verifyAppleIdentityToken', () => {
  it('正しいしるしは通り、Apple の番号とメールを返す', async () => {
    const r = await verifyAppleIdentityToken(makeToken(base), { rawNonce: RAW, keys, now: NOW });
    expect(r).toEqual({ ok: true, identity: { sub: base.sub, email: base.email, isPrivateEmail: true } });
  });
  it('nonce が違えば拒否', async () => {
    const r = await verifyAppleIdentityToken(makeToken(base), { rawNonce: 'zzzzzzzzzzzzzzzzzzzz', keys, now: NOW });
    expect(r).toMatchObject({ ok: false, reason: 'nonce' });
  });
  it('別のアプリ宛て・期限切れ・発行元違いは拒否', async () => {
    expect(await verifyAppleIdentityToken(makeToken({ ...base, aud: 'com.other' }), { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'audience' });
    expect(await verifyAppleIdentityToken(makeToken({ ...base, exp: NOW - 100 }), { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'expired' });
    expect(await verifyAppleIdentityToken(makeToken({ ...base, iss: 'https://evil' }), { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'issuer' });
  });
  it('中身を書き換えると署名で拒否、知らない鍵・別の方式も拒否', async () => {
    const t = makeToken(base).split('.');
    const forged = `${t[0]}.${b64({ ...base, sub: 'someone-else' })}.${t[2]}`;
    expect(await verifyAppleIdentityToken(forged, { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'signature' });
    expect(await verifyAppleIdentityToken(makeToken(base, { alg: 'RS256', kid: 'K9' }), { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'unknown_key' });
    expect(await verifyAppleIdentityToken(makeToken(base, { alg: 'none', kid: 'K1' }), { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'alg' });
    expect(await verifyAppleIdentityToken('abc', { rawNonce: RAW, keys, now: NOW })).toMatchObject({ reason: 'malformed' });
  });
  it('sha256Hex と nonce の形', async () => {
    expect(await sha256Hex('abc')).toBe(hash('abc'));
    expect(isValidRawNonce(RAW)).toBe(true);
    expect(isValidRawNonce('short')).toBe(false);
    expect(isValidRawNonce('a b'.repeat(10))).toBe(false);
  });
});
