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
const HANDOFF_KEY = 'kwLineLoginHandoff';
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

/** ホーム画面に追加したアプリ (PWA) として開いているか */
export function isStandaloneApp(): boolean {
  try {
    return window.matchMedia('(display-mode: standalone)').matches
      || (navigator as unknown as { standalone?: boolean }).standalone === true;
  } catch { return false; }
}

/**
 * ホーム画面のアプリから LINE でログインしたときの引き継ぎ。
 * iPhone では LINE アプリから戻る先が必ず Safari になり、ホーム画面のアプリとはログインが別になる。
 * そこで、アプリが「引き継ぎの合言葉 (32桁)」と「見比べる番号 (2桁)」を作って state に入れ、
 * Safari で番号を見比べて「はい」を押すと、サーバーが合言葉の下にログイン用のトークンを預かる。
 * アプリは合言葉でそれを受け取り、アプリの中でログインする。
 * 番号を見比べるのは、他人が作ったログインのリンクを開かされて、その人のアプリにログインされるのを防ぐため。
 */
export type LineHandoff = { id: string; num: string; at: number };
const HANDOFF_TTL_MS = 10 * 60 * 1000;

export function readPendingHandoff(): LineHandoff | null {
  try {
    const h = JSON.parse(localStorage.getItem(HANDOFF_KEY) || 'null');
    if (h && /^[0-9a-f]{32}$/.test(h.id) && /^[1-9][0-9]$/.test(h.num) && typeof h.at === 'number' && Date.now() - h.at <= HANDOFF_TTL_MS) return h;
  } catch { /* 読めないときは無し */ }
  return null;
}

export function clearPendingHandoff() {
  try { localStorage.removeItem(HANDOFF_KEY); } catch { /* 無視 */ }
}

/** Safari で預けたトークンを受け取る。まだなら null、期限切れ・不正なら 'gone' */
export async function claimLineHandoff(id: string): Promise<string | null | 'gone'> {
  try {
    const res = await fetch(`${API}/line/login/handoff`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handoff: id }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && typeof data?.tokenHash === 'string') return data.tokenHash;
    if (res.status === 410 || res.status === 400) return 'gone';
    return null;
  } catch {
    return null;
  }
}

export function startLineLogin(config: LineLoginConfig) {
  // state に nonce を入れておく。LINE アプリを経由すると、戻り先が別のブラウザ
  // (ホーム画面のアプリ → Safari など) で開かれ、端末に覚えた値が読めないことがあるため
  const nonce = randomToken();
  let handoff: LineHandoff | null = null;
  if (isStandaloneApp()) {
    handoff = { id: randomToken().slice(0, 32), num: String(10 + (crypto.getRandomValues(new Uint8Array(1))[0] % 90)), at: Date.now() };
    try { localStorage.setItem(HANDOFF_KEY, JSON.stringify(handoff)); } catch { handoff = null; }
  }
  const state = buildLineState(randomToken().slice(0, 16), nonce, readPendingInviteToken(), handoff);
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ state, nonce, at: Date.now() }));
  } catch { /* 保存できない端末でも、state の nonce で続けられる */ }
  window.location.assign(buildLineAuthorizeUrl(config, state, nonce));
}

/**
 * state を作る。招待リンクから来ていれば、招待のトークン (UUID のハイフンを除いた32桁) も入れる。
 * 戻り先が別のブラウザになっても、そこで団体に参加できるようにするため
 */
export function buildLineState(
  random16: string, nonce: string, inviteToken: string | null, handoff?: { id: string; num: string } | null,
): string {
  const invite = inviteToken && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(inviteToken)
    ? inviteToken.replace(/-/g, '').toLowerCase()
    : null;
  const base = invite ? `${random16}.${nonce}.${invite}` : `${random16}.${nonce}`;
  return handoff ? `${base}.p${handoff.id}${handoff.num}` : base;
}

const STATE_RE = /^[0-9a-f]{16}\.([0-9a-f]{48})(?:\.([0-9a-f]{32}))?(?:\.p([0-9a-f]{32})([1-9][0-9]))?$/;

/** state に入れた引き継ぎ (ホーム画面のアプリから始めたログイン) を取り出す */
export function handoffFromState(state: string | null): { id: string; num: string } | null {
  const m = state ? STATE_RE.exec(state) : null;
  return m?.[3] && m[4] ? { id: m[3], num: m[4] } : null;
}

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

type CallbackResult =
  | { ok: true; tokenHash: string; inviteToken: string | null }
  // ホーム画面のアプリから始めたログインが Safari に戻ってきた: 番号を見比べてもらう
  | { ok: false; confirmHandoff: { num: string; search: string } }
  // 番号を見比べて「はい」を押し、アプリに引き継いだ
  | { ok: false; handedOff: true }
  | { ok: false; message: string | null };

/**
 * /line-login に戻ってきたときの処理。成功したらログイン用のトークンを返す。
 * handoffConfirmed: 引き継ぎの番号を見比べて「はい」を押したあとの呼び直し
 */
export async function completeLineLogin(search: string, handoffConfirmed = false): Promise<CallbackResult> {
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
  // ホーム画面のアプリで始めたログインが、別のブラウザ (Safari) に戻ってきた
  const handoff = sameDevice ? null : handoffFromState(state);
  if (handoff && !handoffConfirmed) return { ok: false, confirmHandoff: { num: handoff.num, search } };
  if (sameDevice) clearPendingHandoff();
  try {
    const res = await fetch(`${API}/line/login`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, nonce, redirectUri, ...(handoff ? { handoff: handoff.id } : {}) }),
    });
    const data = await res.json().catch(() => null);
    if (handoff && res.ok && data?.handoff === true) return { ok: false, handedOff: true };
    if (res.ok && typeof data?.tokenHash === 'string') return { ok: true, tokenHash: data.tokenHash, inviteToken: inviteFromState(state) };
    return { ok: false, message: data?.error || 'LINEでのログインに失敗しました。もう一度お試しください。' };
  } catch {
    return { ok: false, message: '通信できませんでした。電波の良いところで、もう一度お試しください。' };
  }
}
