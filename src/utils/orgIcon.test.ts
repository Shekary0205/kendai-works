import { describe, it, expect, beforeEach, vi } from 'vitest';

// authedFetch は Supabase クライアントを読み込むので、テストでは差し替える
const fetchMock = vi.fn();
vi.mock('./authedFetch', () => ({ authedFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock('./supabase/info', () => ({ projectId: 'test' }));

const mem: Record<string, string> = {};
(globalThis as any).localStorage = {
  getItem: (k: string) => (k in mem ? mem[k] : null),
  setItem: (k: string, v: string) => { mem[k] = v; },
  removeItem: (k: string) => { delete mem[k]; },
};

const mod = await import('./orgIcon');
const { centerSquare, isValidIconDataUrl, syncOrgIconVersions, getCachedOrgIcon, setCachedOrgIcon, resetOrgIconMemory, ICON_MAX_CHARS } = mod;

const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
const flush = () => new Promise(r => setTimeout(r, 0));

describe('orgIcon', () => {
  beforeEach(() => {
    for (const k of Object.keys(mem)) delete mem[k];
    resetOrgIconMemory();
    fetchMock.mockReset();
  });

  it('長方形の真ん中を正方形に切り出す', () => {
    expect(centerSquare(400, 300)).toEqual({ sx: 50, sy: 0, size: 300 });
    expect(centerSquare(300, 400)).toEqual({ sx: 0, sy: 50, size: 300 });
    expect(centerSquare(200, 200)).toEqual({ sx: 0, sy: 0, size: 200 });
  });

  it('送れる画像の形式と大きさを確かめる', () => {
    expect(isValidIconDataUrl('data:image/webp;base64,AAAA')).toBe(true);
    expect(isValidIconDataUrl('data:image/jpeg;base64,AA+/==')).toBe(true);
    expect(isValidIconDataUrl('data:image/svg+xml;base64,AAAA')).toBe(false);
    expect(isValidIconDataUrl('https://example.com/a.png')).toBe(false);
    expect(isValidIconDataUrl('data:image/png;base64,' + 'A'.repeat(ICON_MAX_CHARS))).toBe(false);
  });

  it('版が同じなら取りに行かず、端末の画像をそのまま使う', async () => {
    setCachedOrgIcon('org-a', '100', 'data:image/webp;base64,AAAA');
    resetOrgIconMemory(); // 再起動を想定 (端末の保存分から読む)
    syncOrgIconVersions([{ id: 'org-a', iconVersion: '100' }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getCachedOrgIcon('org-a')).toBe('data:image/webp;base64,AAAA');
  });

  it('版が変わったときだけ取り直す', async () => {
    setCachedOrgIcon('org-a', '100', 'data:image/webp;base64,AAAA');
    fetchMock.mockReturnValue(ok({ success: true, icon: 'data:image/webp;base64,BBBB', version: '200' }));
    syncOrgIconVersions([{ id: 'org-a', iconVersion: '200' }]);
    syncOrgIconVersions([{ id: 'org-a', iconVersion: '200' }]); // 同時に 2 回は取りに行かない
    await flush(); await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getCachedOrgIcon('org-a')).toBe('data:image/webp;base64,BBBB');
  });

  it('アイコンが消された団体は頭文字に戻し、版の項目が無い団体は触らない', async () => {
    setCachedOrgIcon('org-a', '100', 'data:image/webp;base64,AAAA');
    setCachedOrgIcon('org-b', '100', 'data:image/webp;base64,CCCC');
    syncOrgIconVersions([{ id: 'org-a', iconVersion: null }, { id: 'org-b' }]);
    await flush();
    expect(getCachedOrgIcon('org-a')).toBe('');
    expect(getCachedOrgIcon('org-b')).toBe('data:image/webp;base64,CCCC');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
