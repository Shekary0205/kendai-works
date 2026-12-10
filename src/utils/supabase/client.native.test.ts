import { describe, it, expect, vi } from 'vitest';

// アプリ (Capacitor) の中で開いたときの、ログイン状態の控えと起動時の復元を確かめる。
// 2026-12-10 の障害 (PR 127): Capacitor のプラグインは Proxy で、then も含めどんな名前でも
// 「ネイティブの処理」を返す。Promise の結果としてプラグインを返すと then を持つ値と
// 取り違えられ、返事の来ない呼び出しを永久に待って画面が出なくなった。
// ここでは同じ振る舞いの偽プラグインで、起動前の処理が必ず終わることを確かめる。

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
(globalThis as any).document = { cookie: '' };
(globalThis as any).window = globalThis;
(globalThis as any).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };

const saved = new Map<string, string>();
const known: Record<string, (o: any) => Promise<any>> = {
  get: async ({ key }) => ({ value: saved.has(key) ? saved.get(key)! : null }),
  set: async ({ key, value }) => { saved.set(key, value); },
  remove: async ({ key }) => { saved.delete(key); },
  keys: async () => ({ keys: Array.from(saved.keys()) }),
};
// Capacitor の registerPlugin と同じく、知らない名前 (then など) にも「返事の来ない呼び出し」を返す
const fakePlugin = new Proxy({}, {
  get: (_t, prop: string) => known[prop] ?? (() => new Promise(() => {})),
});
vi.mock('@capacitor/preferences', () => ({ Preferences: fakePlugin }));

const KEY = 'sb-kbqsdmladecqxgejlriq-auth-token';
const s = (exp: number) => JSON.stringify({ access_token: 'a', refresh_token: `r${exp}`, expires_at: exp });

const { initSupabaseStorage, persistentAuthStorage, withTimeout } = await import('./client');

describe('アプリでの控えと起動時の復元', () => {
  it('控えから localStorage へ戻し、時間切れより前に終わる', async () => {
    saved.set(KEY, s(100));
    saved.set('other', 'x');
    saved.set('selectedOrganization', '{"id":"o1"}');
    saved.set('firstLoginGuideShown_u1', 'true');
    localStorage.setItem('kendai-theme', 'local');
    saved.set('kendai-theme', 'old');
    const t = Date.now();
    await initSupabaseStorage();
    expect(Date.now() - t).toBeLessThan(1000);
    expect(localStorage.getItem(KEY)).toBe(s(100));
    expect(localStorage.getItem('other')).toBeNull();
    // 最後に開いた団体と案内を見た印も戻る (localStorage にある項目は上書きしない)
    expect(localStorage.getItem('selectedOrganization')).toBe('{"id":"o1"}');
    expect(localStorage.getItem('firstLoginGuideShown_u1')).toBe('true');
    expect(localStorage.getItem('kendai-theme')).toBe('local');
  });

  it('書き込みと削除は控えにも届く', async () => {
    persistentAuthStorage.setItem(KEY, s(200));
    await new Promise(r => setTimeout(r, 10));
    expect(saved.get(KEY)).toBe(s(200));
    persistentAuthStorage.removeItem(KEY);
    await new Promise(r => setTimeout(r, 10));
    expect(saved.has(KEY)).toBe(false);
  });

  it('ログアウトするとアプリの項目の控えも消え、次の起動でも戻らない', async () => {
    persistentAuthStorage.setItem(KEY, s(300));
    saved.set('selectedOrganization', '{"id":"o1"}');
    saved.set('cachedUserData', '{"id":"u1"}');
    persistentAuthStorage.removeItem(KEY);
    await new Promise(r => setTimeout(r, 20));
    expect(saved.has(KEY)).toBe(false);
    expect(saved.has('selectedOrganization')).toBe(false);
    expect(saved.has('cachedUserData')).toBe(false);
  });

  it('ログイン状態の控えが無ければ、団体などの控えがあっても戻さない', async () => {
    (localStorage as any).clear();
    saved.clear();
    saved.set('selectedOrganization', '{"id":"o1"}');
    vi.resetModules();
    const fresh = await import('./client');
    await fresh.initSupabaseStorage();
    expect(localStorage.getItem('selectedOrganization')).toBeNull();
  });

  it('待つ処理が返ってこなくても、時間切れで先に進む', async () => {
    const t = Date.now();
    const v = await withTimeout(new Promise(() => {}), 50);
    expect(v).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(500);
  });
});
