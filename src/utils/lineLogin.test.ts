import { describe, it, expect, beforeEach, vi } from 'vitest';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
(globalThis as any).localStorage = new MemoryStorage();
(globalThis as any).window = { location: { origin: 'https://kendai-works.vercel.app' } };

const { isNativeAppShell, buildLineAuthorizeUrl, buildLineState, completeLineLogin, inviteFromState, isLineLoginCallback, nonceFromState } = await import('./lineLogin');

const config = { loginEnabled: true, channelId: '1234567890', liffId: '1234567890-abcd', redirectUri: 'https://kendai-works.vercel.app/line-login' };

describe('buildLineAuthorizeUrl', () => {
  it('LINE の認可画面の URL に必要な値を入れる', () => {
    const u = new URL(buildLineAuthorizeUrl(config, 'st', 'nn'));
    expect(u.origin + u.pathname).toBe('https://access.line.me/oauth2/v2.1/authorize');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe('1234567890');
    expect(u.searchParams.get('redirect_uri')).toBe(config.redirectUri);
    expect(u.searchParams.get('state')).toBe('st');
    expect(u.searchParams.get('nonce')).toBe('nn');
    expect(u.searchParams.get('scope')).toBe('openid profile');
  });
});

describe('isLineLoginCallback', () => {
  it('/line-login だけを戻り先とみなす', () => {
    expect(isLineLoginCallback('/line-login')).toBe(true);
    expect(isLineLoginCallback('/line-login/')).toBe(true);
    expect(isLineLoginCallback('/')).toBe(false);
    expect(isLineLoginCallback('/line-login-x')).toBe(false);
  });
});

describe('completeLineLogin', () => {
  beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
  const save = (o: object) => localStorage.setItem('kwLineLoginPending', JSON.stringify(o));

  it('state が違うときはサーバーに送らない', async () => {
    const f = vi.fn();
    (globalThis as any).fetch = f;
    save({ state: 'a', nonce: 'n'.repeat(20), at: Date.now() });
    const r = await completeLineLogin('?code=c&state=b');
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('古い (10分より前) ときは期限切れ', async () => {
    const f = vi.fn();
    (globalThis as any).fetch = f;
    save({ state: 'a', nonce: 'n'.repeat(20), at: Date.now() - 11 * 60 * 1000 });
    const r = await completeLineLogin('?code=c&state=a');
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('LINE の画面でキャンセルしたときは知らせを出さない', async () => {
    save({ state: 'a', nonce: 'n'.repeat(20), at: Date.now() });
    const r = await completeLineLogin('?error=access_denied&state=a');
    expect(r).toEqual({ ok: false, message: null });
  });

  it('合っていれば code と nonce と戻り先を送り、トークンを返す。覚えた値は消す', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, tokenHash: 'th' }) }));
    (globalThis as any).fetch = f;
    save({ state: 'a', nonce: 'n'.repeat(20), at: Date.now() });
    const r = await completeLineLogin('?code=c&state=a');
    expect(r).toEqual({ ok: true, tokenHash: 'th', inviteToken: null });
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body).toEqual({ code: 'c', nonce: 'n'.repeat(20), redirectUri: 'https://kendai-works.vercel.app/line-login' });
    expect(localStorage.getItem('kwLineLoginPending')).toBeNull();
  });

  it('別のブラウザに戻ってきた (端末に値がない) ときは、state に入れた nonce で続ける', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, tokenHash: 'th2' }) }));
    (globalThis as any).fetch = f;
    const nonce = 'b'.repeat(48);
    const r = await completeLineLogin(`?code=c&state=${'a'.repeat(16)}.${nonce}`);
    expect(r).toEqual({ ok: true, tokenHash: 'th2', inviteToken: null });
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).nonce).toBe(nonce);
  });

  it('state の形が違えば送らない', async () => {
    const f = vi.fn();
    (globalThis as any).fetch = f;
    expect(nonceFromState('abc.def')).toBeNull();
    const r = await completeLineLogin('?code=c&state=zz');
    expect(r.ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('連携していない人にはサーバーの文言を出す', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, json: async () => ({ error: 'まだ連携されていません', code: 'not_linked' }) }));
    save({ state: 'a', nonce: 'n'.repeat(20), at: Date.now() });
    const r = await completeLineLogin('?code=c&state=a');
    expect(r).toEqual({ ok: false, message: 'まだ連携されていません' });
  });
});

describe('招待を state に入れる', () => {
  const invite = '0f8e2b1c-3d4a-4b5c-8d6e-7f8091a2b3c4';
  const nonce = 'c'.repeat(48);

  it('招待があれば state の後ろに入れ、取り出せる', () => {
    const st = buildLineState('a'.repeat(16), nonce, invite);
    expect(st).toBe(`${'a'.repeat(16)}.${nonce}.0f8e2b1c3d4a4b5c8d6e7f8091a2b3c4`);
    expect(nonceFromState(st)).toBe(nonce);
    expect(inviteFromState(st)).toBe(invite);
  });

  it('招待が無い・形が違うときは今までどおりの state', () => {
    expect(buildLineState('a'.repeat(16), nonce, null)).toBe(`${'a'.repeat(16)}.${nonce}`);
    expect(buildLineState('a'.repeat(16), nonce, 'not-a-uuid')).toBe(`${'a'.repeat(16)}.${nonce}`);
    expect(inviteFromState(`${'a'.repeat(16)}.${nonce}`)).toBeNull();
  });

  it('別のブラウザに戻ってきても、招待のトークンを返す', async () => {
    localStorage.clear();
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true, json: async () => ({ tokenHash: 'th3' }) }));
    const st = buildLineState('a'.repeat(16), nonce, invite);
    const r = await completeLineLogin(`?code=c&state=${st}`);
    expect(r).toEqual({ ok: true, tokenHash: 'th3', inviteToken: invite });
  });
});

describe('isNativeAppShell', () => {
  it('アプリの WebView (ユーザーエージェントに識別子あり) なら true、ふつうのブラウザなら false', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16) CapacitorWebView KendaiWorksApp' });
    expect(isNativeAppShell()).toBe(true);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile Safari/537.36' });
    expect(isNativeAppShell()).toBe(false);
    vi.unstubAllGlobals();
  });
});
