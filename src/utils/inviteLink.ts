/**
 * 招待リンク (?invite=<token>) まわりの小さな部品。
 *  - リンクの作り方 (LINE で送っても、ふだんのブラウザで開くように openExternalBrowser=1 を付ける)
 *  - LINE の中のブラウザで開いているかの判定
 *  - 開いた招待をこの端末に覚えておく / 取り出す / 消す
 *  - ログイン後の参加 (/invite-links/join) と、その結果のまとめ
 */
import { projectId } from './supabase/info';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
export const PENDING_INVITE_TOKEN_KEY = 'pendingInviteToken';
export const PENDING_INVITE_DATA_KEY = 'pendingInviteData';
/** 開いたまま放っておかれた招待は、この日数で端末から消す (24時間のリンクは期限切れのはず) */
export const PENDING_INVITE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const TOKEN_RE = /^[0-9a-fA-F-]{8,64}$/;

export function isInviteToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_RE.test(v);
}

/** 招待リンクの道 (/join/<token>)。アプリ (Android の App Links・iPhone の Universal Links) はこの道と /s/・/a/ を受け取る */
export const INVITE_PATH_PREFIX = '/join/';

/**
 * 招待リンクの URL。
 *  - /join/<token> の形にして、アプリが入っていればアプリで開くようにする
 *    (以前の /?invite=<token> も引き続き使えるが、こちらはサイトで開く)
 *  - LINE のトークで開いても、ふだんのブラウザ (アプリが入っていればアプリ) で開くようにする (LINE の仕様)
 */
export function buildInviteUrl(token: string, origin: string = window.location.origin): string {
  return `${origin}${INVITE_PATH_PREFIX}${encodeURIComponent(token)}?openExternalBrowser=1`;
}

/** URL (または location) から招待トークンを取り出す。/join/<token> と ?invite=<token> の両方。無ければ null */
export function inviteTokenFromUrl(url: string | URL): string | null {
  let u: URL;
  try { u = typeof url === 'string' ? new URL(url, 'https://x.invalid') : url; } catch { return null; }
  if (u.pathname.startsWith(INVITE_PATH_PREFIX)) {
    const rest = u.pathname.slice(INVITE_PATH_PREFIX.length).replace(/\/+$/, '');
    try { return decodeURIComponent(rest) || null; } catch { return rest || null; }
  }
  return u.searchParams.get('invite');
}

/** LINE アプリの中のブラウザで開いているか (LINE の UA には "Line/13.x.x" が入る) */
export function isLineInAppBrowser(ua: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean {
  return /\bLine\/\d/i.test(ua);
}

export type PendingInviteData = {
  token: string;
  organizationId?: string;
  organizationName?: string;
  savedAt?: number;
};

export function savePendingInvite(data: PendingInviteData) {
  try {
    localStorage.setItem(PENDING_INVITE_TOKEN_KEY, data.token);
    localStorage.setItem(PENDING_INVITE_DATA_KEY, JSON.stringify({ ...data, savedAt: data.savedAt ?? Date.now() }));
  } catch { /* 保存できない端末では、その場の参加だけになる */ }
}

/** トークンだけ覚える (LINE でログインから戻ったときなど、団体名が分からない場合) */
export function savePendingInviteToken(token: string) {
  try {
    localStorage.setItem(PENDING_INVITE_TOKEN_KEY, token);
    if (!readPendingInvite()) {
      localStorage.setItem(PENDING_INVITE_DATA_KEY, JSON.stringify({ token, savedAt: Date.now() }));
    }
  } catch { /* noop */ }
}

export function clearPendingInvite() {
  try {
    localStorage.removeItem(PENDING_INVITE_TOKEN_KEY);
    localStorage.removeItem(PENDING_INVITE_DATA_KEY);
  } catch { /* noop */ }
}

export function readPendingInviteToken(): string | null {
  try {
    const t = localStorage.getItem(PENDING_INVITE_TOKEN_KEY);
    return isInviteToken(t) ? t : null;
  } catch { return null; }
}

export function readPendingInvite(): PendingInviteData | null {
  try {
    const raw = localStorage.getItem(PENDING_INVITE_DATA_KEY);
    const d = raw ? JSON.parse(raw) : null;
    return d && isInviteToken(d.token) ? d : null;
  } catch { return null; }
}

/** 古くなった招待を端末から消す。以前の版で保存した (savedAt の無い) ものも古いとみなす */
export function dropStalePendingInvite(now: number = Date.now()) {
  const d = readPendingInvite();
  const token = readPendingInviteToken();
  if (!d && !token) return;
  if (!d || typeof d.savedAt !== 'number' || now - d.savedAt > PENDING_INVITE_TTL_MS) {
    clearPendingInvite();
  }
}

export type JoinOutcome =
  | { kind: 'joined'; organizationId: string; organizationName: string }
  | { kind: 'pending'; message: string }
  | { kind: 'already'; organizationId: string | null }
  | { kind: 'error'; message: string };

/** /invite-links/join の応答を、画面で扱う形にまとめる */
export function interpretJoinResponse(ok: boolean, body: any, known: PendingInviteData | null): JoinOutcome {
  if (ok && body?.success && body.organization?.id) {
    return { kind: 'joined', organizationId: body.organization.id, organizationName: body.organization.name || known?.organizationName || '団体' };
  }
  if (body?.pending) {
    return { kind: 'pending', message: body.message || '参加を申請しました。管理者の承認をお待ちください' };
  }
  if (body?.alreadyMember) {
    return { kind: 'already', organizationId: known?.organizationId || null };
  }
  return { kind: 'error', message: body?.error || '団体への参加に失敗しました' };
}

/** 端末に覚えている招待で団体に参加する。招待が無ければ null。結果に関わらず招待は消す */
export async function joinPendingInvite(accessToken: string): Promise<JoinOutcome | null> {
  const token = readPendingInviteToken();
  if (!token) return null;
  const known = readPendingInvite();
  clearPendingInvite();
  try {
    const res = await fetch(`${API}/invite-links/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ token }),
    });
    const body = await res.json().catch(() => null);
    return interpretJoinResponse(res.ok, body, known);
  } catch (e) {
    console.error('Auto-join error:', e);
    return { kind: 'error', message: '通信できませんでした。招待リンクをもう一度開いてください。' };
  }
}

/** 新規登録で「この学籍番号(メール)は登録済み」と断られたか */
export function isAlreadyRegisteredError(message: unknown): boolean {
  return typeof message === 'string'
    && (/already (been )?registered/i.test(message) || /email_exists/i.test(message) || message.includes('既に登録されています'));
}
