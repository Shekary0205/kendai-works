/**
 * LINE でログイン。
 *  1. ログイン画面のボタンで LINE の認可画面へ移る (state と nonce を端末に覚える)
 *  2. LINE から /line-login?code=...&state=... に戻る
 *  3. サーバー (/line/login) が code を確かめ、LINE 連携済みの人だけ使い捨てのトークンを返す
 *  4. そのトークンで Supabase にログインする (verifyOtp)
 * LINE ログインのチャネルが未設定の間は、サーバーが loginEnabled: false を返し、ボタンは出さない。
 */
import { projectId, publicAnonKey } from './supabase/info';
import { readPendingInviteToken } from './inviteLink';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
const PENDING_KEY = 'kwLineLoginPending';
const PENDING_TTL_MS = 10 * 60 * 1000;
export const LINE_LOGIN_PATH = '/line-login';

export type LineLoginConfig = { loginEnabled: boolean; channelId: string; liffId: string; redirectUri: string };

let configPromise: Promise<LineLoginConfig | null> | null = null;

export function fetchLineLoginConfig(): Promise<LineLoginConfig | null> {
  if (!configPromise) {
    configPromise = fetch(`${API}/line/login-config`, { headers: { Authorization: `Bearer ${publicAnonKey}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && typeof d.loginEnabled === 'boolean' ? (d as LineLoginConfig) : null))
      .catch(() => null);
    // 失敗したときは次に呼ばれたときに取り直す
    configPromise.then((c) => { if (!c) configPromise = null; });
  }
  return configPromise;
}

function randomToken(): string {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildLineAuthorizeUrl(config: LineLoginConfig, state: string, nonce: string): string {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: config.channelId,
    redirect_uri: config.redirectUri,
    state,
    scope: 'openid profile',
    nonce,
    // 公式アカウントを友だち追加していない人に、追加を勧める
    bot_prompt: 'normal',
  });
  return `https://access.line.me/oauth2/v2.1/authorize?${q.toString()}`;
}

/**
 * ホーム画面に追加したアプリ (PWA) として開いているか。
 * iPhone では LINE アプリからの戻り先が Safari になり、アプリにログインできないので、
 * PWA では「LINEでログイン」を出さない (シェカリさんの決定、2026-11-28)
 */
export function isStandaloneApp(): boolean {
  try {
    return window.matchMedia('(display-mode: standalone)').matches
      || (navigator as unknown as { standalone?: boolean }).standalone === true;
  } catch { return false; }
}

/**
 * Android アプリ (Capacitor の WebView) として開いているか。
 * アプリでは LINE から戻るときの行き先が、ホーム画面のアプリ (PWA) やブラウザに切り替わり、
 * アプリの中でログインを終えられないので、「LINEでログイン」を出さない (2026-11-28)
 */
export function isNativeAppShell(): boolean {
  try {
    const w = window as unknown as { Capacitor?: { getPlatform?: () => string } };
    const platform = typeof w.Capacitor?.getPlatform === 'function' ? w.Capacitor.getPlatform() : '';
    if (platform === 'android' || platform === 'ios') return true;
    return /CapacitorWebView|KendaiWorksApp/i.test(navigator.userAgent || '');
  } catch { return false; }
}

export function startLineLogin(config: LineLoginConfig) {
  // state に nonce を入れておく。LINE アプリを経由すると、戻り先が別のブラウザ
  // (ホーム画面のアプリ → Safari など) で開かれ、端末に覚えた値が読めないことがあるため
  const nonce = randomToken();
  const state = buildLineState(randomToken().slice(0, 16), nonce, readPendingInviteToken());
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ state, nonce, at: Date.now() }));
  } catch { /* 保存できない端末でも、state の nonce で続けられる */ }
  window.location.assign(buildLineAuthorizeUrl(config, state, nonce));
}

/**
 * state を作る。招待リンクから来ていれば、招待のトークン (UUID のハイフンを除いた32桁) も入れる。
 * 戻り先が別のブラウザになっても、そこで団体に参加できるようにするため
 */
export function buildLineState(random16: string, nonce: string, inviteToken: string | null): string {
  const invite = inviteToken && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(inviteToken)
    ? inviteToken.replace(/-/g, '').toLowerCase()
    : null;
  return invite ? `${random16}.${nonce}.${invite}` : `${random16}.${nonce}`;
}

const STATE_RE = /^[0-9a-f]{16}\.([0-9a-f]{48})(?:\.([0-9a-f]{32}))?$/;

/** state に入れた nonce を取り出す (形が違えば null) */
export function nonceFromState(state: string | null): string | null {
  const m = state ? STATE_RE.exec(state) : null;
  return m ? m[1] : null;
}

/** state に入れた招待のトークンを取り出す (UUID の形に戻す。無ければ null) */
export function inviteFromState(state: string | null): string | null {
  const m = state ? STATE_RE.exec(state) : null;
  const h = m?.[2];
  return h ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : null;
}

export function isLineLoginCallback(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === LINE_LOGIN_PATH;
}

type CallbackResult = { ok: true; tokenHash: string; inviteToken: string | null } | { ok: false; message: string | null };

/** /line-login に戻ってきたときの処理。成功したらログイン用のトークンを返す */
export async function completeLineLogin(search: string): Promise<CallbackResult> {
  // LINE に登録した戻り先 (本番の /line-login) と同じもの
  const redirectUri = `${window.location.origin}${LINE_LOGIN_PATH}`;
  const params = new URLSearchParams(search);
  let pending: { state?: string; nonce?: string; at?: number } | null = null;
  try {
    pending = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    localStorage.removeItem(PENDING_KEY);
  } catch { pending = null; }

  // ユーザーが LINE の画面で「キャンセル」した
  if (params.get('error')) {
    return { ok: false, message: params.get('error') === 'access_denied' ? null : 'LINEでのログインに失敗しました。もう一度お試しください。' };
  }
  const code = params.get('code');
  const state = params.get('state');
  // この端末で押したときの値が残っていればそれと照らし合わせる。残っていない (LINE アプリから
  // 別のブラウザに戻ってきた) ときは、state に入れた nonce を使う。nonce は LINE の ID トークンの
  // 中身とサーバーで照合するので、LINE で認可した本人の code であることは確かめられる
  const sameDevice = !!pending?.state && pending.state === state
    && typeof pending.at === 'number' && Date.now() - pending.at <= PENDING_TTL_MS;
  const nonce = sameDevice ? pending!.nonce : nonceFromState(state);
  if (!code || !state || !nonce) {
    return { ok: false, message: 'LINEでのログインの有効期限が切れました。もう一度お試しください。' };
  }
  try {
    const res = await fetch(`${API}/line/login`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, nonce, redirectUri }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && typeof data?.tokenHash === 'string') return { ok: true, tokenHash: data.tokenHash, inviteToken: inviteFromState(state) };
    return { ok: false, message: data?.error || 'LINEでのログインに失敗しました。もう一度お試しください。' };
  } catch {
    return { ok: false, message: '通信できませんでした。電波の良いところで、もう一度お試しください。' };
  }
}
