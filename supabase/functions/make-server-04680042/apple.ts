// Appleでサインイン (iOS アプリだけ)。
//
// アプリが Apple から受け取った「本人確認のしるし」(identity token、JWT) をここで確かめる。
//  - 署名: Apple の公開鍵 (https://appleid.apple.com/auth/keys、RS256) で検証する
//  - 発行元 (iss) が Apple、宛先 (aud) がこのアプリの Bundle ID、期限内であること
//  - nonce: アプリが毎回作る使い捨ての文字列。Apple には SHA-256 (16進) を渡し、
//    サーバーには元の文字列を送ってもらう。しるしの nonce と一致すれば、そのログイン操作で作られたもの
//
// Apple からアカウントを新しく作ることはしない。設定の「Appleと連携」で結び付けた人だけがログインできる
// (LINE でログインと同じ考え方)。

export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
// iOS アプリの Bundle ID (Android の com.kendaiworks.twa とは別)
export const APPLE_BUNDLE_ID = 'com.kendaiworks.app';

export type AppleJwk = { kty: string; kid: string; alg?: string; n: string; e: string; use?: string };
export type AppleIdentity = { sub: string; email: string | null; isPrivateEmail: boolean };
export type AppleVerifyResult = { ok: true; identity: AppleIdentity } | { ok: false; reason: string };

function b64urlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part: string): any {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** アプリが作る使い捨ての文字列の形 (英数字と - _、16〜128文字) */
export function isValidRawNonce(nonce: unknown): nonce is string {
  return typeof nonce === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(nonce);
}

/**
 * identity token を確かめる。keys は Apple の公開鍵一覧 (取得は呼ぶ側)。
 * now は秒 (テスト用に差し替えられる)
 */
export async function verifyAppleIdentityToken(
  token: unknown,
  opts: { rawNonce: string; keys: AppleJwk[]; audience?: string; now?: number },
): Promise<AppleVerifyResult> {
  if (typeof token !== 'string' || token.length > 8192) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  let header: any;
  let payload: any;
  try {
    header = decodeJson(parts[0]);
    payload = decodeJson(parts[1]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') return { ok: false, reason: 'alg' };
  const jwk = opts.keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) return { ok: false, reason: 'unknown_key' };

  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      b64urlToBytes(parts[2]) as unknown as BufferSource,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'signature' };

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const audience = opts.audience ?? APPLE_BUNDLE_ID;
  if (payload?.iss !== APPLE_ISSUER) return { ok: false, reason: 'issuer' };
  const aud = payload?.aud;
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) return { ok: false, reason: 'audience' };
  if (typeof payload.exp !== 'number' || payload.exp < now - 30) return { ok: false, reason: 'expired' };
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) return { ok: false, reason: 'subject' };
  if (!isValidRawNonce(opts.rawNonce)) return { ok: false, reason: 'nonce' };
  if (typeof payload.nonce !== 'string' || payload.nonce !== (await sha256Hex(opts.rawNonce))) return { ok: false, reason: 'nonce' };

  const email = typeof payload.email === 'string' && payload.email ? payload.email : null;
  const isPrivateEmail = payload.is_private_email === true || payload.is_private_email === 'true';
  return { ok: true, identity: { sub: payload.sub, email, isPrivateEmail } };
}

let _appleKeys: { keys: AppleJwk[]; at: number } | null = null;

/** Apple の公開鍵一覧を取る (10分は使い回す。知らない鍵が来たら取り直す) */
export async function fetchAppleJwks(force = false): Promise<AppleJwk[]> {
  if (!force && _appleKeys && Date.now() - _appleKeys.at < 10 * 60 * 1000) return _appleKeys.keys;
  const res = await fetch(APPLE_JWKS_URL, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`Apple JWKS HTTP ${res.status}`);
  const body = await res.json();
  const keys = Array.isArray(body?.keys) ? body.keys.filter((k: any) => k && typeof k.kid === 'string' && k.n && k.e) : [];
  if (keys.length === 0) throw new Error('Apple JWKS empty');
  _appleKeys = { keys, at: Date.now() };
  return keys;
}

/** 公開鍵を取って確かめる。鍵が入れ替わった直後に備えて、知らない鍵なら1回だけ取り直す */
export async function verifyAppleIdentityTokenOnline(token: unknown, rawNonce: string): Promise<AppleVerifyResult> {
  let r = await verifyAppleIdentityToken(token, { rawNonce, keys: await fetchAppleJwks() });
  if ('reason' in r && r.reason === 'unknown_key') r = await verifyAppleIdentityToken(token, { rawNonce, keys: await fetchAppleJwks(true) });
  return r;
}
