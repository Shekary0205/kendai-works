import { describe, it, expect, beforeEach } from 'vitest';
// 以前のログイン状態の書き方を再現するため、@supabase/ssr 本体の部品を使う
import { stringToBase64URL, createChunks, serialize } from '@supabase/ssr';

// node 環境なので localStorage と document.cookie (ブラウザと同じ振る舞い) を簡易に用意する
class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
const jar = new Map<string, string>();
(globalThis as any).localStorage = new MemoryStorage();
(globalThis as any).document = {
  get cookie() { return Array.from(jar, ([k, v]) => `${k}=${v}`).join('; '); },
  set cookie(s: string) {
    const [pair, ...attrs] = s.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) jar.delete(name);
    else jar.set(name, value);
  },
};

const { persistentAuthStorage, readLegacyCookie, pickNewerAuthValue, isAuthKey } = await import('./client');

const KEY = 'sb-kbqsdmladecqxgejlriq-auth-token';

/** @supabase/ssr 0.8 の createBrowserClient と同じ形で Cookie に書く */
function writeLikeSsr(key: string, value: string) {
  const encoded = 'base64-' + stringToBase64URL(value);
  for (const c of createChunks(key, encoded)) {
    document.cookie = serialize(c.name, c.value, { path: '/', sameSite: 'lax', maxAge: 400 * 86400 });
  }
}

const session = JSON.stringify({
  access_token: 'a'.repeat(1200),
  refresh_token: 'r123',
  user: { id: 'u1', email: '2400000@takasaki-u.ac.jp', user_metadata: { name: '山田太郎' } },
  padding: 'x'.repeat(4000),
});

describe('ログイン状態の保存先 (Cookie → localStorage)', () => {
  beforeEach(() => { jar.clear(); localStorage.clear(); });

  it('分割された以前の Cookie を読み、localStorage へ移して Cookie を消す', () => {
    writeLikeSsr(KEY, session);
    expect(jar.size).toBeGreaterThan(1); // 3180 字ごとに分割されている
    expect(readLegacyCookie(KEY)).toBe(session);

    expect(persistentAuthStorage.getItem(KEY)).toBe(session);
    expect(localStorage.getItem(KEY)).toBe(session);
    expect(jar.size).toBe(0);
    // 2回目以降は localStorage から読む
    expect(persistentAuthStorage.getItem(KEY)).toBe(session);
  });

  it('分割されていない短い Cookie も読める', () => {
    writeLikeSsr(`${KEY}-code-verifier`, 'verifier-abc');
    expect(persistentAuthStorage.getItem(`${KEY}-code-verifier`)).toBe('verifier-abc');
    expect(jar.size).toBe(0);
  });

  it('Cookie が残っていれば localStorage の古い値より優先する', () => {
    localStorage.setItem(KEY, '{"old":true}');
    writeLikeSsr(KEY, session);
    expect(persistentAuthStorage.getItem(KEY)).toBe(session);
  });

  it('書き込みと削除は localStorage に対して行い、Cookie も片付ける', () => {
    writeLikeSsr(KEY, session);
    persistentAuthStorage.setItem(KEY, '{"new":true}');
    expect(localStorage.getItem(KEY)).toBe('{"new":true}');
    expect(jar.size).toBe(0);
    persistentAuthStorage.removeItem(KEY);
    expect(persistentAuthStorage.getItem(KEY)).toBeNull();
  });

  it('何も無ければ null', () => {
    expect(persistentAuthStorage.getItem(KEY)).toBeNull();
  });
});

describe('アプリでの控え (pickNewerAuthValue)', () => {
  const s = (exp: number) => JSON.stringify({ access_token: 'a', refresh_token: `r${exp}`, expires_at: exp });
  it('片方にしか無ければそれを使う', () => {
    expect(pickNewerAuthValue(null, s(10))).toBe(s(10));
    expect(pickNewerAuthValue(s(10), null)).toBe(s(10));
    expect(pickNewerAuthValue(null, null)).toBeNull();
  });
  it('両方あれば有効期限の新しい方を使う', () => {
    expect(pickNewerAuthValue(s(10), s(20))).toBe(s(20));
    expect(pickNewerAuthValue(s(30), s(20))).toBe(s(30));
  });
  it('読めない値より読める値を選ぶ (同じなら localStorage のまま)', () => {
    expect(pickNewerAuthValue('broken', s(5))).toBe(s(5));
    expect(pickNewerAuthValue(s(5), 'broken')).toBe(s(5));
  });
  it('控えるのは Supabase のログイン状態の項目だけ', () => {
    expect(isAuthKey(KEY)).toBe(true);
    expect(isAuthKey('schedule_resp_tokens:x')).toBe(false);
  });
});
