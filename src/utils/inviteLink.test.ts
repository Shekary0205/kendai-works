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

const m = await import('./inviteLink');
const TOKEN = '0f8e2b1c-3d4a-4b5c-8d6e-7f8091a2b3c4';

beforeEach(() => localStorage.clear());

describe('buildInviteUrl', () => {
  it('アプリで開ける /join/ の形にし、ふだんのブラウザで開く印を付ける', () => {
    expect(m.buildInviteUrl(TOKEN)).toBe(`https://kendai-works.vercel.app/join/${TOKEN}?openExternalBrowser=1`);
  });
});

describe('inviteTokenFromUrl', () => {
  it('/join/<token> から取り出す', () => {
    expect(m.inviteTokenFromUrl(`https://kendai-works.vercel.app/join/${TOKEN}?openExternalBrowser=1`)).toBe(TOKEN);
    expect(m.inviteTokenFromUrl(`https://kendai-works.vercel.app/join/${TOKEN}/`)).toBe(TOKEN);
  });
  it('以前の ?invite=<token> からも取り出す', () => {
    expect(m.inviteTokenFromUrl(`https://kendai-works.vercel.app/?invite=${TOKEN}&openExternalBrowser=1`)).toBe(TOKEN);
  });
  it('招待でなければ null', () => {
    expect(m.inviteTokenFromUrl('https://kendai-works.vercel.app/')).toBeNull();
    expect(m.inviteTokenFromUrl('https://kendai-works.vercel.app/join/')).toBeNull();
  });
});

describe('isLineInAppBrowser', () => {
  it('LINE の中のブラウザを見分ける', () => {
    expect(m.isLineInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.19.0')).toBe(true);
    expect(m.isLineInAppBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36 Line/14.19.1/IAB')).toBe(true);
    expect(m.isLineInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe(false);
    expect(m.isLineInAppBrowser('Mozilla/5.0 (X11; Linux x86_64) Chrome/129.0 Safari/537.36 Online/1')).toBe(false);
  });
});

describe('端末に覚える招待', () => {
  it('保存して読み出し、消せる', () => {
    m.savePendingInvite({ token: TOKEN, organizationId: 'o1', organizationName: '藤龍祭' });
    expect(m.readPendingInviteToken()).toBe(TOKEN);
    expect(m.readPendingInvite()?.organizationName).toBe('藤龍祭');
    m.clearPendingInvite();
    expect(m.readPendingInviteToken()).toBeNull();
    expect(m.readPendingInvite()).toBeNull();
  });

  it('トークンだけ覚えるときは、団体名のある保存を残す', () => {
    m.savePendingInvite({ token: TOKEN, organizationName: '藤龍祭' });
    m.savePendingInviteToken(TOKEN);
    expect(m.readPendingInvite()?.organizationName).toBe('藤龍祭');
  });

  it('古い招待・以前の版の形 (savedAt なし) は消す', () => {
    m.savePendingInvite({ token: TOKEN, savedAt: Date.now() - m.PENDING_INVITE_TTL_MS - 1 });
    m.dropStalePendingInvite();
    expect(m.readPendingInviteToken()).toBeNull();

    localStorage.setItem(m.PENDING_INVITE_TOKEN_KEY, TOKEN);
    localStorage.setItem(m.PENDING_INVITE_DATA_KEY, JSON.stringify({ token: TOKEN, organizationName: 'x' }));
    m.dropStalePendingInvite();
    expect(m.readPendingInviteToken()).toBeNull();

    m.savePendingInvite({ token: TOKEN });
    m.dropStalePendingInvite();
    expect(m.readPendingInviteToken()).toBe(TOKEN);
  });
});

describe('interpretJoinResponse', () => {
  const known = { token: TOKEN, organizationId: 'o1', organizationName: '藤龍祭' };
  it('参加できた', () => {
    expect(m.interpretJoinResponse(true, { success: true, organization: { id: 'o1', name: '藤龍祭' } }, known))
      .toEqual({ kind: 'joined', organizationId: 'o1', organizationName: '藤龍祭' });
  });
  it('承認待ち (古いアプリ向けに success: false で返る)', () => {
    expect(m.interpretJoinResponse(true, { success: false, pending: true, message: '申請しました' }, known))
      .toEqual({ kind: 'pending', message: '申請しました' });
  });
  it('既にメンバーなら、その団体を開けるよう団体の id を返す', () => {
    expect(m.interpretJoinResponse(false, { error: '既に所属', alreadyMember: true }, known))
      .toEqual({ kind: 'already', organizationId: 'o1' });
  });
  it('それ以外はサーバーの文言', () => {
    expect(m.interpretJoinResponse(false, { error: 'この招待リンクは有効期限切れです' }, known))
      .toEqual({ kind: 'error', message: 'この招待リンクは有効期限切れです' });
  });
});

describe('joinPendingInvite', () => {
  it('招待が無ければ何もしない', async () => {
    const f = vi.fn();
    (globalThis as any).fetch = f;
    expect(await m.joinPendingInvite('at')).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
  it('送ったら招待は消す (通信に失敗しても)', async () => {
    m.savePendingInvite({ token: TOKEN });
    (globalThis as any).fetch = vi.fn(async () => { throw new Error('offline'); });
    const r = await m.joinPendingInvite('at');
    expect(r?.kind).toBe('error');
    expect(m.readPendingInviteToken()).toBeNull();
  });
});

describe('isAlreadyRegisteredError', () => {
  it('Supabase の文言とサーバーの日本語の両方を拾う', () => {
    expect(m.isAlreadyRegisteredError('ユーザー登録エラー: A user with this email address has already been registered')).toBe(true);
    expect(m.isAlreadyRegisteredError('この学籍番号は既に登録されています')).toBe(true);
    expect(m.isAlreadyRegisteredError('無効な招待リンクです')).toBe(false);
    expect(m.isAlreadyRegisteredError(undefined)).toBe(false);
  });
});
