import { describe, it, expect, beforeEach, vi } from 'vitest';

// node 環境なので localStorage / sessionStorage を簡易に用意する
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

const { clearUserLocalData, fetchSWR, getCached, writeCache } = await import('./dataCache');

describe('clearUserLocalData', () => {
  beforeEach(() => localStorage.clear());

  it('ログアウト時に利用者ごとのデータを消し、端末設定は残す', () => {
    localStorage.setItem('kw-cache:https://example/notifications/org1', '{}');
    localStorage.setItem('kw-home-gmail-today:org1', '{}');
    localStorage.setItem('read_announcements_u1', '[]');
    localStorage.setItem('pendingInviteToken', 't');
    localStorage.setItem('schedule_resp_tokens:abc', '{}');
    localStorage.setItem('cachedUserData', '{}');
    localStorage.setItem('selectedOrganization', '{}');
    localStorage.setItem('kendai-theme', 'dark');
    clearUserLocalData();
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem('kendai-theme')).toBe('dark');
  });
});

describe('fetchSWR', () => {
  beforeEach(() => localStorage.clear());

  it('権限エラー (403) のときは古いキャッシュを返さずに消す', async () => {
    const url = 'https://example.test/organizations/org1/members';
    writeCache(url, { members: ['old'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })));
    await expect(fetchSWR(url)).rejects.toThrow('HTTP 403');
    expect(getCached(url)).toBeNull();
    vi.unstubAllGlobals();
  });

  it('サーバーエラー (500) のときはキャッシュを返す', async () => {
    const url = 'https://example.test/organizations/org1/events';
    writeCache(url, { events: ['cached'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    await expect(fetchSWR(url)).resolves.toEqual({ events: ['cached'] });
    vi.unstubAllGlobals();
  });
});
