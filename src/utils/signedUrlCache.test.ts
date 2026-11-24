import { describe, it, expect, beforeEach, vi } from 'vitest';

// node 環境なので localStorage を簡易に用意する
class MemoryStorage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return Array.from(this.m.keys())[i] ?? null; }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
(globalThis as any).localStorage = new MemoryStorage();
(globalThis as any).sessionStorage = new MemoryStorage();

const { getSignedUrls, SIGNED_URL_TTL_SEC, forgetSignedUrl } = await import('./signedUrlCache');
const { clearUserLocalData } = await import('./dataCache');

const signer = () => vi.fn(async (paths: string[], _exp: number) => ({ data: paths.map(p => ({ path: p, signedUrl: `https://x/${p}?t=${Math.random()}` })) }));

describe('signedUrlCache', () => {
  beforeEach(() => localStorage.clear());

  it('期限内なら同じ URL を使い回し、発行は 1 回だけ', async () => {
    const sign = signer();
    const a = await getSignedUrls('b', ['p1', 'p2'], sign, 0);
    const b = await getSignedUrls('b', ['p1', 'p2'], sign, 60 * 60 * 1000);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign.mock.calls[0][1]).toBe(SIGNED_URL_TTL_SEC);
    expect(b.get('p1')).toBe(a.get('p1'));
  });

  it('足りない分だけ発行する', async () => {
    const sign = signer();
    await getSignedUrls('b', ['p1'], sign, 0);
    await getSignedUrls('b', ['p1', 'p2'], sign, 0);
    expect(sign.mock.calls[1][0]).toEqual(['p2']);
  });

  it('期限まで 1 時間を切ったら発行し直す', async () => {
    const sign = signer();
    const a = await getSignedUrls('b', ['p1'], sign, 0);
    const b = await getSignedUrls('b', ['p1'], sign, (SIGNED_URL_TTL_SEC - 30 * 60) * 1000);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(b.get('p1')).not.toBe(a.get('p1'));
  });

  it('忘れた URL とログアウト後は発行し直す', async () => {
    const sign = signer();
    await getSignedUrls('b', ['p1'], sign, Date.now());
    forgetSignedUrl('b', 'p1');
    await getSignedUrls('b', ['p1'], sign, Date.now());
    clearUserLocalData();
    await getSignedUrls('b', ['p1'], sign, Date.now());
    expect(sign).toHaveBeenCalledTimes(3);
  });

  it('発行に失敗しても空の結果を返す', async () => {
    const r = await getSignedUrls('b', ['p1'], async () => { throw new Error('x'); }, 0);
    expect(r.size).toBe(0);
  });
});

const { stableSignedUrl, parseSignedUrl } = await import('./signedUrlCache');
const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
const signed = (path: string, expSec: number, n: number) =>
  `https://x.supabase.co/storage/v1/object/sign/receipts/${path}?token=${b64({ alg: 'HS256' })}.${b64({ url: `receipts/${path}`, exp: expSec, n })}.sig`;

describe('stableSignedUrl', () => {
  beforeEach(() => localStorage.clear());

  it('URL からバケット/パスと期限を読む', () => {
    expect(parseSignedUrl(signed('org/e/a.jpg', 1000, 1))).toEqual({ key: 'receipts/org/e/a.jpg', exp: 1_000_000 });
    expect(parseSignedUrl('https://example.com/a.jpg')).toBeNull();
  });

  it('同じ場所の新しい URL が来ても、前の URL が期限内ならそれを返す', () => {
    const now = 0;
    const first = signed('org/e/a.jpg', 3600, 1);
    const second = signed('org/e/a.jpg', 3700, 2);
    expect(stableSignedUrl(first, now)).toBe(first);
    expect(stableSignedUrl(second, now + 100_000)).toBe(first);
  });

  it('前の URL の期限が近ければ新しい URL に切り替える', () => {
    const first = signed('org/e/a.jpg', 3600, 1);
    const second = signed('org/e/a.jpg', 7200, 2);
    stableSignedUrl(first, 0);
    expect(stableSignedUrl(second, 3500_000)).toBe(second);
    expect(stableSignedUrl(signed('org/e/a.jpg', 7300, 3), 3600_000)).toBe(second);
  });

  it('署名付きでない URL や空はそのまま', () => {
    expect(stableSignedUrl(null)).toBeNull();
    expect(stableSignedUrl('https://example.com/a.jpg')).toBe('https://example.com/a.jpg');
  });
});
