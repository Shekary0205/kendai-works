import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { logger } from "npm:hono/logger";
import { createClient as _createSupabaseClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push";
import * as kv from "./kv_store.ts";

// =====================================================
// Supabase admin client SINGLETON
// 各リクエストごとに createClient() するとコネクションが毎回張り直されて
// 並列負荷時に Edge Function が詰まる原因になる。
// モジュールスコープで 1 度だけ生成して全ハンドラから共有する。
// 全 createClient() 呼出はこの singleton を返す軽量ラッパーで上書きされる。
// =====================================================
const _SUPABASE_URL_ENV = Deno.env.get('SUPABASE_URL') ?? '';
const _SERVICE_ROLE_KEY_ENV = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const _supabaseAdminSingleton = _createSupabaseClient(_SUPABASE_URL_ENV, _SERVICE_ROLE_KEY_ENV, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
  global: {
    // Edge Function 内ではユーザー JWT ではなく service_role を使うため、
    // 接続使い回しでもセッション混線は発生しない
    headers: { 'X-Client-Info': 'kendai-works-edge' },
  },
});
// 既存コードの `createClient(...)` 呼び出し (~180 箇所) はこの関数を経由して
// 同じ singleton を受け取るようになる。引数は無視。
function createClient(_url?: string, _key?: string, _options?: unknown) {
  return _supabaseAdminSingleton;
}

// =====================================================
// アクセストークンのローカル検証（Auth サーバーへの往復を削減）
// -----------------------------------------------------
// 以前は全ルートが毎リクエスト supabase.auth.getUser(token) で Auth サーバー (GoTrue) に
// 問い合わせており、同時アクセス時に Auth の待ち行列が全 API を巻き込んで止めていた
// (2026-09-24 13:00 の障害)。このプロジェクトのアクセストークンは ES256 の JWT Signing Keys で
// 署名されているので、公開鍵で署名と有効期限を Edge 内で検証すれば Auth への往復は要らない。
//
//  - singleton の auth.getUser(jwt) をここで差し替えるので、既存の呼び出しは書き換え不要。
//  - 署名不正・期限切れ・ユーザー以外 (anon / service_role) のトークンは Auth に聞かずにエラーを返す
//    (各ルートは従来どおり 401 を返し、フロントの authedFetch がトークンを更新して再送する)。
//  - 検証できない形式 (旧 HS256 のユーザートークン / JWKS に無い kid) だけ Auth サーバーに問い合わせる。
//  - 公開鍵一覧 (JWKS) は supabase-js の getClaims と同じく 10 分以内に取り直し、Supabase 側で失効
//    (revoke) された鍵は使わなくなる。
//  - 注意: ローカル検証で得られる user_metadata / email はトークン発行時点の値 (最大 1 時間古い)。
//    ログアウト済みのトークンも有効期限までは通る (getClaims と同じ扱い)。
//    **本人の user_metadata を読む・書き戻すルートと、団体削除・役割変更などの重大操作は
//    getAuthUserFresh(token) を使うこと** (Auth サーバーでセッションの有効性まで確認する)。
// =====================================================
// >>> local-jwt-verify (tests extract the code between these markers)
const SUPABASE_JWKS_EMBEDDED: Array<Record<string, string>> = [
  // https://kbqsdmladecqxgejlriq.supabase.co/auth/v1/.well-known/jwks.json (2026-09-26 時点の公開鍵)。
  // JWKS を取得できないときの初期値としてだけ使う。
  {
    kty: 'EC',
    crv: 'P-256',
    alg: 'ES256',
    kid: '96a77ba6-95fe-497b-84a9-ad79c13077c6',
    x: 'LFNNUGciBRRgQYQkea8qMiqiBiydG0JMXt8es0KKSik',
    y: 'gLBsnE5VjFTWq2ossIY0aqGeL06sbZSB--3vh04PT8E',
  },
];
// JWKS は CDN (Cloudflare, max-age=600) でキャッシュされていて Auth サーバーには届かない。
// Edge はほぼ 1 リクエストごとに起動し直すため、起動後最初の検証で取り直す (失敗したら手持ちの鍵で続ける)。
const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 1500;
const JWKS_RETRY_MS = 60 * 1000; // 取得失敗・未知の kid による取り直しの最短間隔
let _jwks = new Map<string, Record<string, string>>(SUPABASE_JWKS_EMBEDDED.map((k) => [k.kid, k]));
let _jwksConfirmedAt = 0;
let _jwksLastAttemptAt = 0;
let _jwksInflight: Promise<void> | null = null;
const _jwtVerifyKeys = new Map<string, Promise<CryptoKey | null>>();

function _base64UrlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function _importEs256Key(jwk: Record<string, string>): Promise<CryptoKey | null> {
  return crypto.subtle
    .importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    .catch((e: Error) => {
      console.error('[auth] JWK import failed:', jwk.kid, e?.message);
      return null;
    });
}

function _refreshJwks(): Promise<void> {
  if (_jwksInflight) return _jwksInflight;
  _jwksLastAttemptAt = Date.now();
  _jwksInflight = (async () => {
    try {
      const res = await fetch(`${_SUPABASE_URL_ENV}/auth/v1/.well-known/jwks.json`, {
        signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.warn('[auth] JWKS fetch failed: HTTP', res.status);
        return;
      }
      const body = await res.json();
      const keys = Array.isArray(body?.keys) ? body.keys.filter((k: any) => k && typeof k.kid === 'string' && k.kid) : [];
      if (keys.length === 0) return; // 空の応答では手持ちの鍵を捨てない
      const next = new Map<string, Record<string, string>>(keys.map((k: any) => [k.kid, k]));
      // JWKS から消えた (失効した) 鍵は以後使わない
      for (const kid of [..._jwtVerifyKeys.keys()]) if (!next.has(kid)) _jwtVerifyKeys.delete(kid);
      _jwks = next;
      _jwksConfirmedAt = Date.now();
    } catch (e) {
      console.warn('[auth] JWKS fetch failed:', (e as Error)?.message);
    } finally {
      _jwksInflight = null;
    }
  })();
  return _jwksInflight;
}

async function _getJwtVerifyKey(kid: string): Promise<CryptoKey | null> {
  const now = Date.now();
  const stale = now - _jwksConfirmedAt > JWKS_TTL_MS;
  const canRetry = now - _jwksLastAttemptAt > JWKS_RETRY_MS;
  if (_jwksInflight || ((stale || !_jwks.has(kid)) && canRetry)) await _refreshJwks();
  const jwk = _jwks.get(kid);
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) return null;
  if (!_jwtVerifyKeys.has(kid)) _jwtVerifyKeys.set(kid, _importEs256Key(jwk));
  return await _jwtVerifyKeys.get(kid)!;
}

// 戻り値: { user } = 有効なユーザーのトークン / { error } = 不正・期限切れ (401 相当) /
//         null = この形式はローカルで検証できない (Auth サーバーに任せる)
type LocalJwtResult = { user: Record<string, unknown> } | { error: string } | null;

async function verifyAccessTokenLocally(token: string): Promise<LocalJwtResult> {
  const parts = token.split('.');
  if (parts.length !== 3) return { error: 'invalid JWT: malformed token' };
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(new TextDecoder().decode(_base64UrlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(_base64UrlToBytes(parts[1])));
  } catch {
    return { error: 'invalid JWT: malformed token' };
  }
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
    return { error: 'invalid JWT: malformed token' };
  }
  // 期限切れと、ユーザーのセッションでないトークン (anon / service_role キー) は署名に関係なく拒否できる
  // (拒否は権限を与えないので安全。Auth の getUser も同じトークンを拒否する)
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) return { error: 'invalid JWT: token is expired' };
  if (payload.role !== 'authenticated' || typeof payload.sub !== 'string' || !payload.sub) {
    return { error: 'invalid JWT: not a user session token' };
  }
  // ES256 以外 (旧 HS256 の共有鍵方式など) や kid の無いトークンはローカル検証せず Auth サーバーに任せる
  if (header.alg !== 'ES256' || typeof header.kid !== 'string' || !header.kid) return null;
  const key = await _getJwtVerifyKey(header.kid);
  if (!key) return null;

  let signature: Uint8Array;
  try {
    signature = _base64UrlToBytes(parts[2]);
  } catch {
    return { error: 'invalid JWT: bad signature' };
  }
  // JWS の ES256 署名は r||s の 64 バイト (WebCrypto の ECDSA と同じ形式)
  if (signature.length !== 64) return { error: 'invalid JWT: bad signature' };
  const valid = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    signature as unknown as BufferSource,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return { error: 'invalid JWT: bad signature' };

  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return { error: 'invalid JWT: token is not valid yet' };
  if (typeof payload.iss === 'string' && !payload.iss.endsWith('/auth/v1')) return { error: 'invalid JWT: unexpected issuer' };
  return {
    user: {
      id: payload.sub,
      aud: payload.aud,
      role: payload.role,
      email: payload.email ?? '',
      phone: payload.phone ?? '',
      app_metadata: payload.app_metadata ?? {},
      user_metadata: payload.user_metadata ?? {},
      is_anonymous: payload.is_anonymous === true,
      session_id: payload.session_id,
    },
  };
}
// <<< local-jwt-verify

// Auth サーバーでの検証 (従来の getUser)。本人の最新の user_metadata や、セッションが
// 失効していないことまで確認したいルート用。
const _getUserFromAuthServer = _supabaseAdminSingleton.auth.getUser.bind(_supabaseAdminSingleton.auth);
const AUTH_SERVER_TIMEOUT_MS = 10000;

// Auth サーバーの過負荷・障害 (5xx / 429 / 接続失敗) を「認証失敗」と区別する
function _isAuthServerUnavailable(error: any): boolean {
  const status = typeof error?.status === 'number' ? error.status : 0;
  return status >= 500 || status === 429 || error?.name === 'AuthRetryableFetchError' || error?.name === 'AuthUnknownError';
}

async function getAuthUserFresh(jwt?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('認証サーバーの応答がありません (timeout)')), AUTH_SERVER_TIMEOUT_MS);
  });
  let result: any;
  try {
    result = await Promise.race([_getUserFromAuthServer(jwt), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (result?.error && _isAuthServerUnavailable(result.error)) {
    // 以前は Auth の過負荷もルート側で「401 認証に失敗しました」になり、フロントがトークン更新と
    // 再送を繰り返して Auth の負荷をさらに上げていた。障害は例外にして 500 系で返す。
    throw new Error(`認証サーバーに一時的に接続できません (${result.error.status || result.error.name})`);
  }
  return result;
}

(_supabaseAdminSingleton.auth as any).getUser = async (jwt?: string) => {
  if (typeof jwt === 'string' && jwt.length > 0) {
    let local: LocalJwtResult = null;
    try {
      local = await verifyAccessTokenLocally(jwt);
    } catch (e) {
      console.warn('[auth] local JWT verification error:', (e as Error)?.message);
    }
    if (local && 'user' in local) return { data: { user: local.user }, error: null };
    if (local && 'error' in local) {
      return { data: { user: null }, error: Object.assign(new Error(local.error), { name: 'AuthApiError', status: 401 }) };
    }
    // 通常は起きない (旧形式のトークンか、JWKS に無い kid)。多発するならローカル検証が効いていない
    console.warn('[auth] token not verifiable locally; asking Auth server');
  }
  return getAuthUserFresh(jwt);
};
// singleton を受け取る別モジュールから最新の本人情報を取るための入口
(_supabaseAdminSingleton.auth as any).getUserFromAuthServer = getAuthUserFresh;

/*
 * 必要なテーブル作成SQL（chat_group_message_reads - グループメッセージ既読管理）:
 *
 * CREATE TABLE IF NOT EXISTS chat_group_message_reads (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   message_id uuid NOT NULL REFERENCES chat_group_messages(id) ON DELETE CASCADE,
 *   user_id uuid NOT NULL,
 *   read_at timestamp with time zone DEFAULT now(),
 *   UNIQUE(message_id, user_id)
 * );
 *
 * CREATE INDEX idx_chat_group_message_reads_message_id ON chat_group_message_reads(message_id);
 * CREATE INDEX idx_chat_group_message_reads_user_id ON chat_group_message_reads(user_id);
 */

/*
 * 必要なテーブル作成SQL（subtasks - サブタスク管理）:
 *
 * CREATE TABLE IF NOT EXISTS subtasks (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   todo_id uuid NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
 *   title text NOT NULL,
 *   description text,
 *   completed boolean DEFAULT false,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now()
 * );
 *
 * CREATE INDEX idx_subtasks_todo_id ON subtasks(todo_id);
 */

/*
 * 必要なテーブル作成SQL（project_comments - 案件コメント管理）:
 *
 * CREATE TABLE IF NOT EXISTS project_comments (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 *   user_id uuid NOT NULL,
 *   content text NOT NULL,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now()
 * );
 *
 * CREATE INDEX idx_project_comments_project_id ON project_comments(project_id);
 * CREATE INDEX idx_project_comments_user_id ON project_comments(user_id);
 */

/*
 * 必要なテーブル作成SQL（project_notes - プロジェクトノート管理）:
 *
 * CREATE TABLE IF NOT EXISTS project_notes (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 *   title text NOT NULL,
 *   content text,
 *   created_by uuid NOT NULL,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now()
 * );
 *
 * CREATE INDEX idx_project_notes_project_id ON project_notes(project_id);
 *
 * CREATE TABLE IF NOT EXISTS project_note_comments (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   note_id uuid NOT NULL REFERENCES project_notes(id) ON DELETE CASCADE,
 *   user_id uuid NOT NULL,
 *   content text NOT NULL,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now()
 * );
 *
 * CREATE INDEX idx_project_note_comments_note_id ON project_note_comments(note_id);
 */

/*
 * 必要なテーブル作成SQL（chat_message_reactions - 個人チャットメッセージリアクション）:
 *
 * CREATE TABLE IF NOT EXISTS chat_message_reactions (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   message_id uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
 *   user_id uuid NOT NULL,
 *   emoji text NOT NULL,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now(),
 *   UNIQUE(message_id, user_id)
 * );
 *
 * CREATE INDEX idx_chat_message_reactions_message_id ON chat_message_reactions(message_id);
 * CREATE INDEX idx_chat_message_reactions_user_id ON chat_message_reactions(user_id);
 */

/*
 * 必要なテーブル作成SQL（chat_group_message_reactions - グループチャットメッセージリアクション）:
 *
 * CREATE TABLE IF NOT EXISTS chat_group_message_reactions (
 *   id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
 *   message_id uuid NOT NULL REFERENCES chat_group_messages(id) ON DELETE CASCADE,
 *   user_id uuid NOT NULL,
 *   emoji text NOT NULL,
 *   created_at timestamp with time zone DEFAULT now(),
 *   updated_at timestamp with time zone DEFAULT now(),
 *   UNIQUE(message_id, user_id)
 * );
 *
 * CREATE INDEX idx_chat_group_message_reactions_message_id ON chat_group_message_reactions(message_id);
 * CREATE INDEX idx_chat_group_message_reactions_user_id ON chat_group_message_reactions(user_id);
 */

/*
 * 必要なカラム追加SQL（リプライ機能 - chat_messages）:
 *
 * ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to_id uuid REFERENCES chat_messages(id) ON DELETE SET NULL;
 * ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to_content text;
 * ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to_sender_name text;
 */

/*
 * 必要なカラム追加SQL（リプライ機能 - chat_group_messages）:
 *
 * ALTER TABLE chat_group_messages ADD COLUMN IF NOT EXISTS reply_to_id uuid REFERENCES chat_group_messages(id) ON DELETE SET NULL;
 * ALTER TABLE chat_group_messages ADD COLUMN IF NOT EXISTS reply_to_content text;
 * ALTER TABLE chat_group_messages ADD COLUMN IF NOT EXISTS reply_to_sender_name text;
 */

// VAPID keys for Web Push（環境変数必須）
const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY');
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@example.com';

// Web Push設定（環境変数が設定されている場合のみ有効化）
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

// =====================================================
// Gmail 連携 (OAuth 2.0 ユーザー認証)
// =====================================================
// 必要な環境変数:
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET
// (Drive 用のサービスアカウントとは別物。GCP の OAuth 2.0 Client (Web) を作成)
// =====================================================
const GOOGLE_OAUTH_CLIENT_ID = Deno.env.get('GOOGLE_OAUTH_CLIENT_ID') || '';
const GOOGLE_OAUTH_CLIENT_SECRET = Deno.env.get('GOOGLE_OAUTH_CLIENT_SECRET') || '';

async function exchangeGmailAuthCode(code: string, redirectUri: string): Promise<{
  access_token: string; refresh_token?: string; expires_in: number; scope: string; id_token?: string;
} | { error: string }> {
  if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET) {
    return { error: 'OAuth クライアントが未設定です (GOOGLE_OAUTH_CLIENT_ID / SECRET)' };
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    return { error: `Token exchange 失敗 (${res.status}): ${t}` };
  }
  return await res.json();
}

async function refreshGmailAccessToken(refreshToken: string): Promise<{ access_token: string; expires_in: number } | { error: string }> {
  if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET) {
    return { error: 'OAuth クライアントが未設定です' };
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    return { error: `Refresh 失敗 (${res.status}): ${t}` };
  }
  return await res.json();
}

// 団体単位の有効なアクセストークンを取得 (期限切れなら自動 refresh)
// 団体単位の Gmail 連携: 管理者が一度連携すれば、団体メンバー全員が共有して使う
async function getOrgGmailAccessToken(supabase: any, organizationId: string): Promise<{ token: string; email: string } | { error: string }> {
  const { data: row } = await supabase
    .from('organization_gmail_tokens').select('*').eq('organization_id', organizationId).maybeSingle();
  if (!row) return { error: '団体の Gmail が未連携です。管理者に連携を依頼してください。' };

  const now = Date.now();
  const exp = row.token_expires_at ? new Date(row.token_expires_at).getTime() : 0;
  if (row.access_token && exp - 60_000 > now) {
    return { token: row.access_token, email: row.email };
  }
  const refreshed = await refreshGmailAccessToken(row.refresh_token);
  if ('error' in refreshed) return { error: refreshed.error };
  const newExp = new Date(Date.now() + (refreshed.expires_in || 3600) * 1000).toISOString();
  await supabase.from('organization_gmail_tokens').update({
    access_token: refreshed.access_token,
    token_expires_at: newExp,
    updated_at: new Date().toISOString(),
  }).eq('organization_id', organizationId);
  return { token: refreshed.access_token, email: row.email };
}

async function gmailFetch(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith('http') ? path : `https://gmail.googleapis.com/gmail/v1${path}`;
  return await fetch(url, {
    ...init,
    headers: {
      'Authorization': `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
}

// メッセージ本体から件名・送信者・要約を抽出
function parseGmailMessage(msg: any): { subject: string; from: string; to: string; date: string; snippet: string; threadId: string; id: string; labelIds: string[] } {
  const headers: Array<{ name: string; value: string }> = msg?.payload?.headers || [];
  const h = (n: string) => headers.find(hh => hh.name?.toLowerCase() === n.toLowerCase())?.value || '';
  return {
    id: msg.id,
    threadId: msg.threadId,
    subject: h('Subject') || '(件名なし)',
    from: h('From'),
    to: h('To'),
    date: h('Date') || msg.internalDate || '',
    snippet: msg.snippet || '',
    labelIds: msg.labelIds || [],
  };
}

// base64url のメッセージ本体をデコード (簡易版、text/plain のみ抽出)
function extractGmailPlainBody(msg: any): string {
  const decode = (b64: string) => {
    try {
      const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
      return decodeURIComponent(escape(atob(norm)));
    } catch {
      try { return atob(b64.replace(/-/g, '+').replace(/_/g, '/')); } catch { return ''; }
    }
  };
  const walk = (part: any): string => {
    if (!part) return '';
    if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
    if (Array.isArray(part.parts)) {
      for (const p of part.parts) {
        const t = walk(p);
        if (t) return t;
      }
    }
    return '';
  };
  return walk(msg.payload) || msg.snippet || '';
}

// =====================================================
// Google Drive 連携 (サービスアカウント JWT 方式)
// =====================================================
// 必要な環境変数:
//   GOOGLE_SERVICE_ACCOUNT_JSON: GCP で発行したサービスアカウント JSON キー全体
//                                (改行は \n のままでOK、JSON 文字列として丸ごと格納)
// 共有ドライブ側で、サービスアカウントの client_email をコンテンツマネージャ以上で
// 共有する必要がある (これをやらないと API は 404 を返す)。
// =====================================================
type GoogleSAKey = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

let _googleSACached: GoogleSAKey | null = null;
function getGoogleServiceAccount(): GoogleSAKey | null {
  if (_googleSACached) return _googleSACached;
  const raw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON');
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (obj && obj.client_email && obj.private_key) {
      _googleSACached = obj as GoogleSAKey;
      return _googleSACached;
    }
  } catch (e) {
    console.error('[Drive] Failed to parse GOOGLE_SERVICE_ACCOUNT_JSON:', e);
  }
  return null;
}

// PEM (BEGIN PRIVATE KEY ...) 文字列を Web Crypto の CryptoKey に変換
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\s+/g, '');
  const der = Uint8Array.from(atob(cleaned), (ch) => ch.charCodeAt(0));
  return await crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

function base64UrlEncode(input: string | Uint8Array): string {
  const str = typeof input === 'string'
    ? input
    : String.fromCharCode(...input);
  return btoa(str)
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

// JWT を生成して OAuth2 アクセストークンに交換
let _googleTokenCache: { token: string; exp: number } | null = null;
async function getGoogleAccessToken(): Promise<string | null> {
  // 5 分余裕を持って使い回し
  if (_googleTokenCache && _googleTokenCache.exp - 300 > Math.floor(Date.now() / 1000)) {
    return _googleTokenCache.token;
  }
  const sa = getGoogleServiceAccount();
  if (!sa) return null;
  try {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claim = {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/drive',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    };
    const headerEncoded = base64UrlEncode(JSON.stringify(header));
    const claimEncoded = base64UrlEncode(JSON.stringify(claim));
    const unsigned = `${headerEncoded}.${claimEncoded}`;
    const key = await importPrivateKey(sa.private_key);
    const sig = await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      key,
      new TextEncoder().encode(unsigned),
    );
    const sigEncoded = base64UrlEncode(new Uint8Array(sig));
    const jwt = `${unsigned}.${sigEncoded}`;
    const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
    });
    if (!res.ok) {
      console.error('[Drive] Token exchange failed:', res.status, await res.text());
      return null;
    }
    const data = await res.json();
    _googleTokenCache = {
      token: data.access_token,
      exp: now + (data.expires_in || 3600),
    };
    return data.access_token;
  } catch (e) {
    console.error('[Drive] getGoogleAccessToken error:', e);
    return null;
  }
}

async function driveFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getGoogleAccessToken();
  if (!token) throw new Error('Google サービスアカウントが設定されていません');
  const url = path.startsWith('http')
    ? path
    : `https://www.googleapis.com/drive/v3${path}`;
  return await fetch(url, {
    ...init,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

// Drive 上のフォルダ情報を取得 (id, name, webViewLink, driveId)
async function getDriveFolder(folderId: string): Promise<{ id: string; name: string; webViewLink: string; driveId?: string } | { error: string; status: number }> {
  try {
    const res = await driveFetch(
      `/files/${encodeURIComponent(folderId)}?supportsAllDrives=true&fields=id,name,webViewLink,driveId,mimeType`,
    );
    if (!res.ok) {
      const text = await res.text();
      return { error: text, status: res.status };
    }
    const data = await res.json();
    if (data.mimeType !== 'application/vnd.google-apps.folder') {
      return { error: '指定された ID はフォルダではありません', status: 400 };
    }
    return {
      id: data.id,
      name: data.name,
      webViewLink: data.webViewLink,
      driveId: data.driveId,
    };
  } catch (e: any) {
    return { error: e?.message || 'unknown', status: 500 };
  }
}

// Drive にフォルダを作成 (parent の中に)
async function createDriveFolder(name: string, parentId: string): Promise<{ id: string; webViewLink: string; name: string } | { error: string; status: number }> {
  try {
    const res = await driveFetch(
      '/files?supportsAllDrives=true&fields=id,name,webViewLink',
      {
        method: 'POST',
        body: JSON.stringify({
          name,
          mimeType: 'application/vnd.google-apps.folder',
          parents: [parentId],
        }),
      },
    );
    if (!res.ok) {
      const text = await res.text();
      console.error('[Drive] createFolder error:', res.status, text);
      return { error: text, status: res.status };
    }
    const data = await res.json();
    return { id: data.id, name: data.name, webViewLink: data.webViewLink };
  } catch (e: any) {
    return { error: e?.message || 'unknown', status: 500 };
  }
}

// サービスアカウントから見える共有ドライブ一覧 (デバッグ用)
async function listVisibleSharedDrives(): Promise<Array<{ id: string; name: string }>> {
  try {
    const res = await driveFetch('/drives?pageSize=50');
    if (!res.ok) return [];
    const data = await res.json();
    return (data.drives || []).map((d: any) => ({ id: d.id, name: d.name }));
  } catch {
    return [];
  }
}

// Drive 上のフォルダ名を更新
async function renameDriveFolder(folderId: string, newName: string): Promise<boolean> {
  try {
    const res = await driveFetch(
      `/files/${encodeURIComponent(folderId)}?supportsAllDrives=true`,
      {
        method: 'PATCH',
        body: JSON.stringify({ name: newName }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

const app = new Hono();

// Enable logger
app.use('*', logger(console.log));

// Enable CORS for all routes and methods
// 本番環境では許可するオリジンを環境変数で設定
// Capacitorアプリ(https://localhost)など多様なオリジンに対応するため、
// 環境変数未設定時はリクエスト元のオリジンを動的に許可する
const ALLOWED_ORIGINS = Deno.env.get('ALLOWED_ORIGINS')?.split(',').map(s => s.trim()).filter(Boolean) || [];
app.use(
  "/*",
  cors({
    origin: (origin) => {
      // 環境変数で明示的に許可オリジンが指定されている場合はそれをチェック
      if (ALLOWED_ORIGINS.length > 0) {
        return ALLOWED_ORIGINS.includes(origin) ? origin : null;
      }
      // 未指定の場合はリクエスト元オリジンをそのまま返す（認証付きリクエスト対応）
      return origin || '*';
    },
    allowHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    credentials: true,
    maxAge: 600,
  }),
);

// >>> batch-helpers (tests extract the code between these markers)
// .in() で複数の親 id に属する行をまとめて取得する (1 件ずつ .eq() で問い合わせる N+1 の置き換え用)。
//  - 1 往復あたりの id を IN_QUERY_CHUNK 件に抑える (.in() の URL が長くなりすぎないように)。
//  - 結果が PostgREST の最大行数 (1000) に達したら id を半分に分けて取り直すので、行が黙って欠けない
//    (1 つの id だけで 1000 行を超える場合の上限は、1 件ずつ取っていた旧実装と同じ)。
//  - 分割した結果を連結するので、全体の並び順は保証しない。refine で付けた order は id ごとの並びとして
//    保たれるので、呼び出し側は必ず groupRowsBy で親 id ごとにまとめてから使うこと。
//  - 取得に失敗したら例外にする。
const IN_QUERY_CHUNK = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGREST_MAX_ROWS = 1000;

async function selectRowsIn(
  supabase: any,
  table: string,
  columns: string,
  column: string,
  ids: (string | null | undefined)[],
  refine?: (query: any) => any,
): Promise<any[]> {
  const uniq = Array.from(new Set((ids || []).filter(Boolean))) as string[];
  if (uniq.length === 0) return [];
  const fetchChunk = async (chunk: string[]): Promise<any[]> => {
    let query = supabase.from(table).select(columns).in(column, chunk);
    if (refine) query = refine(query);
    const { data, error } = await query;
    if (error) throw new Error(`${table} の取得に失敗しました: ${error.message}`);
    const rows = data || [];
    if (rows.length < POSTGREST_MAX_ROWS || chunk.length === 1) return rows;
    const mid = Math.ceil(chunk.length / 2);
    const [head, tail] = await Promise.all([fetchChunk(chunk.slice(0, mid)), fetchChunk(chunk.slice(mid))]);
    return [...head, ...tail];
  };
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += IN_QUERY_CHUNK) chunks.push(uniq.slice(i, i + IN_QUERY_CHUNK));
  return (await Promise.all(chunks.map(fetchChunk))).flat();
}

// KV (kv_store_04680042) の複数キーを数往復でまとめて取得し、key → value の Map で返す。
// kv.mget は値だけを順不同で返しキーと対応付けられないので使わない。無いキーは Map に入らない (kv.get の undefined と同じ扱い)。
async function kvGetMany(supabase: any, keys: string[]): Promise<Map<string, any>> {
  const rows = await selectRowsIn(supabase, 'kv_store_04680042', 'key, value', 'key', keys);
  return new Map(rows.map((row: { key: string; value: any }) => [row.key, row.value]));
}

// 団体 ID (org-xxx 形式) → 団体名の Map を数往復でまとめて作る。名前が引けなかった団体は Map に入らない。
// organizations テーブルは id が uuid 型で org-xxx 形式の ID とは一致せず、問い合わせると 400 (22P02) になるので使わない。
async function fetchOrganizationNames(supabase: any, organizationIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const rows = await selectRowsIn(
    supabase, 'organization_members', 'organization_id, organization_name', 'organization_id', organizationIds,
    (q) => q.not('organization_name', 'is', null),
  );
  const names = new Map<string, string>();
  for (const row of rows as Array<{ organization_id: string; organization_name: string | null }>) {
    if (row.organization_name && !names.has(row.organization_id)) names.set(row.organization_id, row.organization_name);
  }
  return names;
}

// 団体内でのユーザーの役割を返す (admin / member / accountant など)。所属していなければ null。
// 認可の判定に使うので、問い合わせに失敗した場合も null (= 非メンバー扱い) にして拒否側に倒す。
async function getOrgMemberRole(supabase: any, userId: string | null | undefined, organizationId: string | null | undefined): Promise<string | null> {
  if (!userId || !organizationId) return null;
  const { data, error } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', userId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) {
    console.error('getOrgMemberRole error:', error);
    return null;
  }
  return data?.role ?? null;
}

// 2 人のユーザーが少なくとも 1 つの団体に共通して所属しているか。
async function sharesOrganization(supabase: any, userIdA: string, userIdB: string): Promise<boolean> {
  if (!userIdA || !userIdB) return false;
  if (userIdA === userIdB) return true;
  const { data, error } = await supabase
    .from('organization_members')
    .select('user_id, organization_id')
    .in('user_id', [userIdA, userIdB]);
  if (error) {
    console.error('sharesOrganization error:', error);
    return false;
  }
  const orgsOfA = new Set<string>();
  const orgsOfB = new Set<string>();
  for (const row of (data || []) as Array<{ user_id: string; organization_id: string }>) {
    (row.user_id === userIdA ? orgsOfA : orgsOfB).add(row.organization_id);
  }
  for (const orgId of orgsOfA) if (orgsOfB.has(orgId)) return true;
  return false;
}

// Storage の署名 URL をまとめて発行し、path → 署名 URL の Map で返す (1 件ずつの createSignedUrl の置き換え)。
// 署名できなかった path は Map に入らない (呼び出し側では従来の createSignedUrl 失敗時と同じく '' にする)。
const SIGN_URLS_CHUNK = 200;
async function signStoragePaths(
  supabase: any,
  bucket: string,
  paths: (string | null | undefined)[],
  expiresIn: number,
): Promise<Map<string, string>> {
  const uniq = Array.from(new Set((paths || []).filter(Boolean))) as string[];
  const signedByPath = new Map<string, string>();
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += SIGN_URLS_CHUNK) chunks.push(uniq.slice(i, i + SIGN_URLS_CHUNK));
  const results = await Promise.all(chunks.map((chunk) =>
    supabase.storage.from(bucket).createSignedUrls(chunk, expiresIn)
      .catch((e: Error) => ({ data: null, error: e }))));
  for (const { data, error } of results) {
    if (error) {
      console.error(`signStoragePaths(${bucket}) error:`, error);
      continue;
    }
    for (const s of data || []) {
      if (s?.path && s?.signedUrl && !s?.error) signedByPath.set(s.path, s.signedUrl);
    }
  }
  return signedByPath;
}

// 期限切れの削除申請を差し戻すとき用: 戻し先 (previous_status、無ければ fallback) ごとに id をまとめる
function groupIdsByRestoreStatus(
  rows: Array<{ id: string; previous_status?: string | null }> | null | undefined,
  fallback: string,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const row of rows || []) {
    const status = row.previous_status || fallback;
    const ids = groups.get(status);
    if (ids) ids.push(row.id);
    else groups.set(status, [row.id]);
  }
  return groups;
}

// 行を key 列の値ごとにまとめる (元の並び順を保つ)
function groupRowsBy(rows: any[], key: string): Map<string, any[]> {
  const groups = new Map<string, any[]>();
  for (const row of rows || []) {
    const k = row?.[key];
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

// 予算項目の「使用済み額」に数える支出伺いのステータス (承認待ち pending は含めない)
const BUDGET_SPENT_STATUSES = ['settlement_pending', 'settlement_review', 'settled', 'delete_requested'];

// 支出伺いの行から予算項目の使用済み額を合計する (決算済みは決算額、それ以外は申請額)
// 予算項目一覧の残高表示と、支出伺い登録時の予算超過チェックで同じ計算を使う
function sumBudgetSpent(rows: any[]): number {
  return (rows || [])
    .filter((e: any) => BUDGET_SPENT_STATUSES.includes(e.status))
    .reduce((sum: number, e: any) => {
      if (e.status === 'settled') {
        return sum + Number(e.settled_amount || e.amount);
      }
      return sum + Number(e.amount);
    }, 0);
}

// プロフィール一括取得ヘルパー（auth admin の getUserById/listUsers の N+1 を回避）
// public_user_profiles ビューから必要なユーザーのみ取得し、auth user 互換の形で Map を返す。
// 返り値: Map<id, { id, email, user_metadata: { name, faculty, department, course, grade, livingSituation, profileImageUrl, profile_image_url } }>
// 取得に失敗した分は Map に入らない (呼び出し側では 'Unknown' などの既定の名前になる。listUsers 失敗時と同じ扱い)。
async function fetchProfilesMap(supabase: any, ids: (string | null | undefined)[]): Promise<Map<string, any>> {
  const uniq = Array.from(new Set((ids || []).filter(Boolean))) as string[];
  const map = new Map<string, any>();
  if (uniq.length === 0) return map;
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += IN_QUERY_CHUNK) chunks.push(uniq.slice(i, i + IN_QUERY_CHUNK));
  const results = await Promise.all(chunks.map((chunk) => supabase
    .from('public_user_profiles')
    .select('id, name, email, profile_image_url, faculty, department, course, grade, living_situation')
    .in('id', chunk)));
  for (const { data, error } of results) {
    if (error) { console.error('fetchProfilesMap error:', error); continue; }
    (data || []).forEach((p: any) => map.set(p.id, {
      id: p.id,
      email: p.email,
      user_metadata: {
        name: p.name,
        faculty: p.faculty,
        department: p.department,
        course: p.course,
        grade: p.grade,
        livingSituation: p.living_situation,
        profileImageUrl: p.profile_image_url,
        profile_image_url: p.profile_image_url,
      },
    }));
  }
  return map;
}
// <<< batch-helpers

// >>> member-directory (tests extract the code between these markers)
// メンバー一覧用: 名前・メール・忙しさ・プロフィール画像の署名 URL を、メンバー数に関係なく数往復でまとめて取得する。
// 以前はメンバーごとに auth.admin.getUserById・kv.get・createSignedUrl を並列に投げており、
// 1 回の呼び出しで約 220 件 (org-002 は 104 人) のリクエストが Auth と PostgREST に殺到していた
// (2026-09-24 13:00 の全 API 停止の引き金)。
// 取得に失敗したら例外にする (全員 'Unknown' の結果を返すとクライアントのキャッシュを上書きしてしまうため)。
const AVATAR_SIGNED_URL_MARKER = '/storage/v1/object/sign/chat-files/';
const MEMBER_DIRECTORY_CHUNK = 100; // .in() の URL が長くなりすぎないよう分割

async function fetchMemberDirectory(
  supabase: any,
  userIds: (string | null | undefined)[],
): Promise<Map<string, { name: string; email: string; profileImageUrl: string; busynessLevel: number | null }>> {
  const ids = Array.from(new Set((userIds || []).filter(Boolean))) as string[];
  const directory = new Map<string, { name: string; email: string; profileImageUrl: string; busynessLevel: number | null }>();
  if (ids.length === 0) return directory;

  // プロフィール (public_user_profiles ビュー) と忙しさ (KV の busyness:<userId>) を並列に取得
  const profileQueries = [];
  const busynessQueries = [];
  for (let i = 0; i < ids.length; i += MEMBER_DIRECTORY_CHUNK) {
    const chunk = ids.slice(i, i + MEMBER_DIRECTORY_CHUNK);
    profileQueries.push(supabase.from('public_user_profiles').select('id, name, email, profile_image_url').in('id', chunk));
    busynessQueries.push(
      supabase.from('kv_store_04680042').select('key, value').in('key', chunk.map((id) => `busyness:${id}`)),
    );
  }
  const [profileResults, busynessResults] = await Promise.all([Promise.all(profileQueries), Promise.all(busynessQueries)]);

  const busynessByUser = new Map<string, number>();
  for (const result of busynessResults) {
    if (result.error) throw new Error(`忙しさの取得に失敗しました: ${result.error.message}`);
    for (const row of result.data || []) {
      const level = row?.value?.level;
      if (level) busynessByUser.set(String(row.key).slice('busyness:'.length), level);
    }
  }

  // プロフィール画像: アップロード時に user_metadata に保存した署名 URL (…/object/sign/chat-files/<path>?token=…)
  // から path を取り出し、1 時間の署名 URL をまとめて発行し直す (以前の実装と同じく profileImagePath の
  // 1 時間署名 URL を返す)。user_metadata は本人が書き換えられるので、アップロード処理が使う
  // profiles/<本人の id>/avatar.<拡張子> 以外のパスには署名しない (他人のファイルの署名 URL を作らせない)。
  const avatarPathByUser = new Map<string, string>();
  for (const result of profileResults) {
    if (result.error) throw new Error(`プロフィールの取得に失敗しました: ${result.error.message}`);
    for (const p of result.data || []) {
      directory.set(p.id, {
        name: p.name || '',
        email: p.email || '',
        profileImageUrl: '',
        busynessLevel: busynessByUser.get(p.id) ?? null,
      });
      const storedUrl: string = p.profile_image_url || '';
      const at = storedUrl.indexOf(AVATAR_SIGNED_URL_MARKER);
      if (at < 0) continue;
      let path = '';
      try {
        path = decodeURIComponent(storedUrl.slice(at + AVATAR_SIGNED_URL_MARKER.length).split('?')[0]);
      } catch {
        continue; // 不正なエンコード
      }
      const expectedPrefix = `profiles/${p.id}/`;
      const fileName = path.slice(expectedPrefix.length);
      if (path.startsWith(expectedPrefix) && /^avatar\.[A-Za-z0-9]+$/.test(fileName)) {
        avatarPathByUser.set(p.id, path);
      }
    }
  }

  const paths = Array.from(new Set(avatarPathByUser.values()));
  if (paths.length > 0) {
    const { data: signed, error: signError } = await supabase.storage.from('chat-files').createSignedUrls(paths, 3600);
    if (signError) {
      // 署名できなかった場合は以前の実装 (createSignedUrl の失敗) と同じく画像なしで返す
      console.error('fetchMemberDirectory: createSignedUrls error:', signError);
    } else {
      const signedUrlByPath = new Map<string, string>();
      for (const s of signed || []) {
        if (s?.path && s?.signedUrl && !s?.error) signedUrlByPath.set(s.path, s.signedUrl);
      }
      for (const [userId, path] of avatarPathByUser) {
        const entry = directory.get(userId);
        if (entry) entry.profileImageUrl = signedUrlByPath.get(path) || '';
      }
    }
  }
  return directory;
}
// <<< member-directory

// Health check endpoint
app.get("/make-server-04680042/health", (c) => {
  return c.json({ status: "ok" });
});

// User registration endpoint
app.post("/make-server-04680042/auth/signup", async (c) => {
  try {
    const { name, email, studentId, password, organizations, inviteCode, faculty, department, grade } = await c.req.json();
    const origin = c.req.header('Origin') || c.req.header('Referer')?.replace(/\/$/, '') || 'https://kendai-works.vercel.app';

    // Validation
    if (!name || !email || !password) {
      return c.json({ error: "必要な情報が不足しています" }, 400);
    }

    // 大学配布ドメインで終わっているかを念のためサーバー側でも確認
    // テスト用バックドア: 学籍番号 "shekary02035" のみ @gmail.com を許可
    const expectedDomain = '@takasaki-u.ac.jp';
    const TEST_BACKDOOR_EMAIL = 'shekary02035@gmail.com';
    const isBackdoor = email.toLowerCase() === TEST_BACKDOOR_EMAIL;
    if (!isBackdoor && !email.toLowerCase().endsWith(expectedDomain)) {
      return c.json({ error: '学校配布のメールアドレス (学籍番号' + expectedDomain + ') で登録してください' }, 400);
    }

    if (password.length < 8) {
      return c.json({ error: "パスワードは8文字以上で入力してください" }, 400);
    }

    // 招待コードの検証
    if (!inviteCode) {
      return c.json({ error: "招待コードが必要です" }, 400);
    }

    // 招待コードの検証（大文字小文字を区別せず、永続コードに対応）
    // 通常コードは大文字保存だが、永続コード "toryu2026" のような任意のキーも検索する
    const inviteCodeRaw = inviteCode.trim();
    let inviteCodeKey = `invite_code:${inviteCodeRaw}`;
    let inviteData = await kv.get(inviteCodeKey);
    if (!inviteData) {
      // 大文字版でも検索
      const upperKey = `invite_code:${inviteCodeRaw.toUpperCase()}`;
      if (upperKey !== inviteCodeKey) {
        inviteData = await kv.get(upperKey);
        if (inviteData) inviteCodeKey = upperKey;
      }
    }
    if (!inviteData) {
      // 小文字版でも検索
      const lowerKey = `invite_code:${inviteCodeRaw.toLowerCase()}`;
      if (lowerKey !== inviteCodeKey) {
        inviteData = await kv.get(lowerKey);
        if (inviteData) inviteCodeKey = lowerKey;
      }
    }

    if (!inviteData) {
      return c.json({ error: "無効な招待コードです" }, 400);
    }

    // 招待コードの有効期限と使用状況を確認（永続コードはスキップ）
    if (!inviteData.permanent && inviteData.used) {
      return c.json({ error: "この招待コードは既に使用されています" }, 400);
    }

    if (!inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
      // 期限切れの招待コードは削除する
      await kv.del(inviteCodeKey);
      try {
        const expOrgCodesKey = `org_invite_codes:${inviteData.organizationId}`;
        const expOrgCodes = await kv.get(expOrgCodesKey) || [];
        await kv.set(expOrgCodesKey, expOrgCodes.filter((cd: string) => `invite_code:${cd}` !== inviteCodeKey));
      } catch (e) { console.error('Cleanup expired invite code error:', e); }
      return c.json({ error: "この招待コードは有効期限切れです" }, 400);
    }

    // Create Supabase admin client
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザーを作成 (メール認証あり: email_confirm: false で未確認状態にし、
    // フロント側で6桁コードを送信→verifyOtp で本人確認する)
    const { data, error } = await supabase.auth.admin.createUser({
      email: email,
      password: password,
      user_metadata: {
        name: name,
        organizations: [inviteData.organizationId],
        ...(studentId ? { studentId } : {}),
        ...(faculty ? { faculty } : {}),
        ...(department ? { department } : {}),
        ...(grade ? { grade } : {}),
      },
      email_confirm: false,
    });

    if (error) {
      console.error('User creation error:', error);

      // Check for duplicate email
      if (error.message.includes('already registered')) {
        return c.json({ error: 'この学籍番号は既に登録されています' }, 400);
      }

      return c.json({ error: `ユーザー登録エラー: ${error.message}` }, 400);
    }

    // organization_members テーブルに挿入
    const { error: memberError } = await supabase
      .from('organization_members')
      .insert({
        user_id: data.user.id,
        organization_id: inviteData.organizationId,
        organization_name: inviteData.organizationName,
        role: 'member',
        invited_by: inviteData.createdBy === 'system' ? null : inviteData.createdBy,
      });

    if (memberError) {
      console.error('Member insert error:', memberError);
      // ユーザーは作成されたが、メンバー登録に失敗した場合も続行
    }

    // 団体の既存メンバーに新メンバー加入を通知
    if (!memberError) {
      const { data: existingMembers } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', inviteData.organizationId)
        .neq('user_id', data.user.id);

      if (existingMembers && existingMembers.length > 0) {
        for (const member of existingMembers) {
          await createNotification(
            supabase,
            member.user_id,
            inviteData.organizationId,
            'new_member',
            '新メンバーが加入しました',
            `${name}さんが${inviteData.organizationName}に加入しました`,
            data.user.id,
            name,
            undefined,
            '/members'
          );
        }
      }
    }

    // 招待コードを削除（永続コードは保持）
    if (!inviteData.permanent) {
      await kv.del(inviteCodeKey);

      // 組織の招待コード一覧から削除
      const orgCodesKey = `org_invite_codes:${inviteData.organizationId}`;
      const orgCodes = await kv.get(orgCodesKey) || [];
      const updatedCodes = orgCodes.filter((code: string) => code !== inviteCode);
      await kv.set(orgCodesKey, updatedCodes);
    }

    console.log('User created successfully:', {
      id: data.user.id,
      email: data.user.email,
      name: name,
      organization: inviteData.organizationId
    });

    return c.json({
      success: true,
      message: 'ユーザー登録が完了しました',
      user: {
        id: data.user.id,
        email: data.user.email,
        name: name,
      }
    });

  } catch (error) {
    console.error('Signup error:', error);
    return c.json({ error: `登録処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 招待コード生成エンドポイント（管理者のみ）
app.post("/make-server-04680042/invite-codes/generate", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { organizationId, organizationName } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    // Create Supabase client
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待コードの生成は管理者のみが行えます' }, 403);
    }

    // ランダムな招待コードを生成（8文字の英数字）
    const generateCode = () => {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      let code = '';
      for (let i = 0; i < 8; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      return code;
    };

    let inviteCode = generateCode();
    let attempts = 0;
    
    // コードの重複チェック（最大10回試行）
    while (attempts < 10) {
      const existingCode = await kv.get(`invite_code:${inviteCode}`);
      if (!existingCode) break;
      inviteCode = generateCode();
      attempts++;
    }

    if (attempts >= 10) {
      return c.json({ error: '招待コードの生成に失敗しました。もう一度お試しください。' }, 500);
    }

    // 有効期限を30日後に設定
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    // 招待コードを保存
    const inviteData = {
      code: inviteCode,
      organizationId: organizationId,
      organizationName: organizationName,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
      used: false,
    };

    await kv.set(`invite_code:${inviteCode}`, inviteData);

    // 組織の招待コード一覧に追加
    const orgCodesKey = `org_invite_codes:${organizationId}`;
    const orgCodes = await kv.get(orgCodesKey) || [];
    orgCodes.push(inviteCode);
    await kv.set(orgCodesKey, orgCodes);

    console.log('Invite code generated:', inviteCode, 'for organization:', organizationId);

    return c.json({
      success: true,
      inviteCode: inviteCode,
      expiresAt: expiresAt.toISOString(),
    });

  } catch (error) {
    console.error('Invite code generation error:', error);
    return c.json({ error: `招待コード生成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 招待コード一覧取得エンドポイント（管理者のみ）
app.get("/make-server-04680042/invite-codes/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    // Create Supabase client
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック（永続コードを含む一覧を返すため、その団体の管理者に限る）
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待コードの一覧は管理者のみが閲覧できます' }, 403);
    }

    // 組織の招待コード一覧を取得
    const orgCodesKey = `org_invite_codes:${organizationId}`;
    const codes = await kv.get(orgCodesKey) || [];

    // 各招待コードの詳細情報をまとめて取得（期限切れは削除して除外）
    // 以前はコードごとに直列で kv.get / kv.del していた
    const inviteDataByKey = await kvGetMany(supabase, Array.from(codes, (code) => `invite_code:${code}`));
    const inviteCodes = [];
    const validCodes = [];
    const expiredKeys: string[] = [];
    for (const code of codes) {
      const inviteData = inviteDataByKey.get(`invite_code:${code}`);
      if (!inviteData) continue; // 既に存在しないコードはリストから除外
      // 永続でなく期限切れのコードは削除して一覧から除外
      if (!inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
        expiredKeys.push(`invite_code:${code}`);
        continue;
      }
      inviteCodes.push(inviteData);
      validCodes.push(code);
    }
    if (expiredKeys.length > 0) {
      await kv.mdel(expiredKeys);
    }
    // クリーンアップ: 有効なコードのみ保持
    if (validCodes.length !== codes.length) {
      await kv.set(orgCodesKey, validCodes);
    }

    return c.json({
      success: true,
      inviteCodes: inviteCodes,
    });

  } catch (error) {
    console.error('Invite codes fetch error:', error);
    return c.json({ error: `招待コード取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 任意の無期限(永続)招待コードを登録するエンドポイント（管理者のみ）
// 団体ごとに1つの永続コードを設定でき、何度でも無期限で使用できる。
app.post("/make-server-04680042/invite-codes/set-permanent", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { organizationId, organizationName, code } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }
    if (!organizationId) {
      return c.json({ error: '団体IDが必要です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();
    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待コードの設定は管理者のみが行えます' }, 403);
    }

    // コードの正規化・バリデーション（英数字 4〜12文字、大文字に統一）
    const normalized = (code || '').toString().trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(normalized)) {
      return c.json({ error: '招待コードは英数字4〜12文字で入力してください' }, 400);
    }

    // 他団体が既に同じコードを使用していないか確認
    const existing = await kv.get(`invite_code:${normalized}`);
    if (existing && existing.organizationId !== organizationId) {
      return c.json({ error: 'このコードは既に他の団体で使用されています。別のコードを入力してください。' }, 409);
    }

    const orgCodesKey = `org_invite_codes:${organizationId}`;
    const orgCodes: string[] = (await kv.get(orgCodesKey)) || [];

    // この団体の既存の永続コードを削除（1団体1つにする。一時コードは残す）
    for (const c2 of [...orgCodes]) {
      if (c2 === normalized) continue;
      const data = await kv.get(`invite_code:${c2}`);
      if (data && data.permanent) {
        await kv.del(`invite_code:${c2}`);
      }
    }
    const keptCodes = [];
    for (const c2 of orgCodes) {
      if (c2 === normalized) continue;
      const data = await kv.get(`invite_code:${c2}`);
      if (data) keptCodes.push(c2); // 削除されていない(=一時コード)のみ残す
    }

    // 永続コードを登録
    const inviteData = {
      code: normalized,
      organizationId,
      organizationName: organizationName || '',
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      permanent: true,
      used: false,
    };
    await kv.set(`invite_code:${normalized}`, inviteData);

    if (!keptCodes.includes(normalized)) keptCodes.push(normalized);
    await kv.set(orgCodesKey, keptCodes);

    console.log('Permanent invite code set:', normalized, 'for organization:', organizationId);

    return c.json({ success: true, inviteCode: normalized });
  } catch (error) {
    console.error('Set permanent invite code error:', error);
    return c.json({ error: `招待コード設定中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 既存ユーザーが団体に参加するエンドポイント
app.post("/make-server-04680042/organizations/join", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { inviteCode } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!inviteCode) {
      return c.json({ error: '招待コードを入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 招待コードの検証（大文字版・原文・小文字版を順に検索、永続コードに対応）
    const inviteCodeRaw = inviteCode.trim();
    let inviteCodeKey = `invite_code:${inviteCodeRaw.toUpperCase()}`;
    let inviteData = await kv.get(inviteCodeKey);
    if (!inviteData) {
      const exactKey = `invite_code:${inviteCodeRaw}`;
      if (exactKey !== inviteCodeKey) {
        inviteData = await kv.get(exactKey);
        if (inviteData) inviteCodeKey = exactKey;
      }
    }
    if (!inviteData) {
      const lowerKey = `invite_code:${inviteCodeRaw.toLowerCase()}`;
      if (lowerKey !== inviteCodeKey) {
        inviteData = await kv.get(lowerKey);
        if (inviteData) inviteCodeKey = lowerKey;
      }
    }

    if (!inviteData) {
      return c.json({ error: '無効な招待コードです' }, 400);
    }

    if (!inviteData.permanent && inviteData.used) {
      return c.json({ error: 'この招待コードは既に使用されています' }, 400);
    }

    if (inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
      return c.json({ error: 'この招待コードは有効期限切れです' }, 400);
    }

    // 既に所属しているかチェック
    const { data: existingMember } = await supabase
      .from('organization_members')
      .select('id')
      .eq('user_id', user.id)
      .eq('organization_id', inviteData.organizationId)
      .single();

    if (existingMember) {
      return c.json({ error: 'この団体には既に所属しています' }, 400);
    }

    // organization_members に追加
    const { error: insertError } = await supabase
      .from('organization_members')
      .insert({
        user_id: user.id,
        organization_id: inviteData.organizationId,
        organization_name: inviteData.organizationName,
        role: 'member',
        invited_by: inviteData.createdBy === 'system' ? null : inviteData.createdBy,
      });

    if (insertError) {
      console.error('Join organization error:', insertError);
      return c.json({ error: '団体への参加に失敗しました' }, 500);
    }

    // user_metadata.organizations を更新
    const currentOrgs = user.user_metadata?.organizations || [];
    const { error: updateError } = await supabase.auth.admin.updateUserById(
      user.id,
      {
        user_metadata: {
          ...user.user_metadata,
          organizations: [...currentOrgs, inviteData.organizationId],
        },
      }
    );

    if (updateError) {
      console.error('User metadata update error:', updateError);
    }

    // 招待コードを削除（永続コードは保持）
    if (!inviteData.permanent) {
      await kv.del(inviteCodeKey);

      // 組織の招待コード一覧から削除
      const orgCodesKey = `org_invite_codes:${inviteData.organizationId}`;
      const orgCodes = await kv.get(orgCodesKey) || [];
      const updatedCodes = orgCodes.filter((code: string) => code !== inviteCode.trim().toUpperCase());
      await kv.set(orgCodesKey, updatedCodes);
    }

    console.log('User joined organization:', {
      userId: user.id,
      organizationId: inviteData.organizationId,
      permanent: !!inviteData.permanent,
    });

    return c.json({
      success: true,
      message: `${inviteData.organizationName}に参加しました`,
      organization: {
        id: inviteData.organizationId,
        name: inviteData.organizationName,
      },
    });

  } catch (error) {
    console.error('Join organization error:', error);
    return c.json({ error: `参加処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体作成エンドポイント
app.post("/make-server-04680042/organizations/create", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { name } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!name || !name.trim()) {
      return c.json({ error: '団体名を入力してください' }, 400);
    }

    const organizationName = name.trim();

    if (organizationName.length > 50) {
      return c.json({ error: '団体名は50文字以内で入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 新しい団体IDを生成
    const organizationId = `org-${crypto.randomUUID().slice(0, 8)}`;

    // organization_members に作成者を管理者として追加
    const { error: insertError } = await supabase
      .from('organization_members')
      .insert({
        user_id: user.id,
        organization_id: organizationId,
        organization_name: organizationName,
        role: 'admin',
        invited_by: null,
      });

    if (insertError) {
      console.error('Create organization error:', insertError);
      return c.json({ error: '団体の作成に失敗しました' }, 500);
    }

    // user_metadata.organizations を更新
    const currentOrgs = user.user_metadata?.organizations || [];
    const { error: updateError } = await supabase.auth.admin.updateUserById(
      user.id,
      {
        user_metadata: {
          ...user.user_metadata,
          organizations: [...currentOrgs, organizationId],
        },
      }
    );

    if (updateError) {
      console.error('User metadata update error:', updateError);
    }

    console.log('Organization created:', {
      organizationId,
      organizationName,
      createdBy: user.id,
    });

    return c.json({
      success: true,
      message: `「${organizationName}」を作成しました`,
      organization: {
        id: organizationId,
        name: organizationName,
        role: 'admin',
      },
    });

  } catch (error) {
    console.error('Create organization error:', error);
    return c.json({ error: `団体作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================
// 団体削除機能API
// =====================

// 団体削除リクエスト（管理者のみ）
app.post("/make-server-04680042/organizations/:organizationId/delete-request", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role, organization_name')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // すべての管理者を取得
    const { data: admins } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId)
      .eq('role', 'admin');

    if (!admins || admins.length === 0) {
      return c.json({ error: '管理者が見つかりません' }, 400);
    }

    const adminIds = admins.map(a => a.user_id);

    // 既存の削除リクエストを確認
    const deleteRequestKey = `org_delete_request:${organizationId}`;
    const existingRequest = await kv.get(deleteRequestKey);

    if (existingRequest) {
      return c.json({
        error: '既に削除リクエストが進行中です',
        existingRequest
      }, 400);
    }

    // 削除リクエストを作成（24時間の有効期限付き）
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000); // 24時間後
    const deleteRequest = {
      organizationId,
      organizationName: membership.organization_name,
      requestedBy: user.id,
      requestedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      requiredApprovals: adminIds,
      approvals: [user.id], // リクエスト者は自動承認
      status: adminIds.length === 1 ? 'ready' : 'pending', // 管理者が1人なら即実行可能
    };

    await kv.set(deleteRequestKey, deleteRequest);

    console.log('Organization delete request created:', {
      organizationId,
      requestedBy: user.id,
      totalAdmins: adminIds.length,
    });

    return c.json({
      success: true,
      message: adminIds.length === 1
        ? '削除の準備ができました。確認後、削除を実行してください。'
        : `削除リクエストを作成しました。残り${adminIds.length - 1}人の管理者の承認が必要です。`,
      deleteRequest,
    });

  } catch (error) {
    console.error('Delete request error:', error);
    return c.json({ error: `削除リクエスト中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 削除リクエスト状態取得
app.get("/make-server-04680042/organizations/:organizationId/delete-request", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    const deleteRequestKey = `org_delete_request:${organizationId}`;
    let deleteRequest = await kv.get(deleteRequestKey);

    // 有効期限チェック（24時間経過していたら自動削除）
    if (deleteRequest && deleteRequest.expiresAt) {
      const expiresAt = new Date(deleteRequest.expiresAt);
      if (new Date() > expiresAt) {
        // 期限切れのため削除
        await kv.del(deleteRequestKey);
        console.log('Expired delete request removed:', organizationId);
        deleteRequest = null;
      }
    }

    // 承認者の名前を取得
    let approverNames: string[] = [];
    let pendingApproverNames: string[] = [];

    if (deleteRequest) {
      const { data: allAdmins } = await supabase
        .from('organization_members')
        .select('user_id, user_name')
        .eq('organization_id', organizationId)
        .eq('role', 'admin');

      if (allAdmins) {
        for (const admin of allAdmins) {
          const name = admin.user_name || 'Unknown';
          if (deleteRequest.approvals.includes(admin.user_id)) {
            approverNames.push(name);
          } else {
            pendingApproverNames.push(name);
          }
        }
      }
    }

    return c.json({
      success: true,
      deleteRequest: deleteRequest || null,
      approverNames,
      pendingApproverNames,
      hasUserApproved: deleteRequest ? deleteRequest.approvals.includes(user.id) : false,
    });

  } catch (error) {
    console.error('Get delete request error:', error);
    return c.json({ error: `削除リクエスト取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 削除リクエスト承認
app.post("/make-server-04680042/organizations/:organizationId/delete-approve", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    const deleteRequestKey = `org_delete_request:${organizationId}`;
    const deleteRequest = await kv.get(deleteRequestKey);

    if (!deleteRequest) {
      return c.json({ error: '削除リクエストが見つかりません' }, 404);
    }

    // 有効期限チェック
    if (deleteRequest.expiresAt) {
      const expiresAt = new Date(deleteRequest.expiresAt);
      if (new Date() > expiresAt) {
        // 期限切れのため削除
        await kv.del(deleteRequestKey);
        return c.json({ error: '削除リクエストの有効期限（24時間）が切れました。再度リクエストしてください。' }, 400);
      }
    }

    if (deleteRequest.approvals.includes(user.id)) {
      return c.json({ error: '既に承認済みです' }, 400);
    }

    // 承認を追加
    deleteRequest.approvals.push(user.id);

    // 全員が承認したかチェック
    if (deleteRequest.approvals.length >= deleteRequest.requiredApprovals.length) {
      deleteRequest.status = 'ready';
    }

    await kv.set(deleteRequestKey, deleteRequest);

    const remaining = deleteRequest.requiredApprovals.length - deleteRequest.approvals.length;

    return c.json({
      success: true,
      message: remaining === 0
        ? '全員の承認が完了しました。削除を実行できます。'
        : `承認しました。残り${remaining}人の承認が必要です。`,
      deleteRequest,
    });

  } catch (error) {
    console.error('Approve delete error:', error);
    return c.json({ error: `承認中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 削除リクエストキャンセル
app.delete("/make-server-04680042/organizations/:organizationId/delete-request", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    const deleteRequestKey = `org_delete_request:${organizationId}`;
    await kv.del(deleteRequestKey);

    return c.json({
      success: true,
      message: '削除リクエストをキャンセルしました',
    });

  } catch (error) {
    console.error('Cancel delete request error:', error);
    return c.json({ error: `キャンセル中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体削除実行
app.post("/make-server-04680042/organizations/:organizationId/delete-execute", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // 削除リクエスト確認
    const deleteRequestKey = `org_delete_request:${organizationId}`;
    const deleteRequest = await kv.get(deleteRequestKey);

    if (!deleteRequest) {
      return c.json({ error: '削除リクエストが見つかりません' }, 404);
    }

    // 有効期限チェック
    if (deleteRequest.expiresAt) {
      const expiresAt = new Date(deleteRequest.expiresAt);
      if (new Date() > expiresAt) {
        // 期限切れのため削除
        await kv.del(deleteRequestKey);
        return c.json({ error: '削除リクエストの有効期限（24時間）が切れました。再度リクエストしてください。' }, 400);
      }
    }

    if (deleteRequest.status !== 'ready') {
      return c.json({ error: 'まだ全員の承認が完了していません' }, 400);
    }

    // 団体に関連するすべてのデータを削除
    console.log(`Starting organization deletion: ${organizationId}`);

    // 1. 団体メンバーのuser_metadataからorganizationIdを削除
    const { data: members } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId);

    if (members) {
      for (const member of members) {
        const { data: { user: memberUser } } = await supabase.auth.admin.getUserById(member.user_id);
        if (memberUser) {
          const currentOrgs = memberUser.user_metadata?.organizations || [];
          const newOrgs = currentOrgs.filter((id: string) => id !== organizationId);
          await supabase.auth.admin.updateUserById(member.user_id, {
            user_metadata: {
              ...memberUser.user_metadata,
              organizations: newOrgs,
            },
          });
        }
      }
    }

    // 2. todos関連データ削除
    await supabase.from('todo_comments').delete().eq('todo_id',
      supabase.from('todos').select('id').eq('organization_id', organizationId)
    );
    await supabase.from('todo_assignees').delete().eq('todo_id',
      supabase.from('todos').select('id').eq('organization_id', organizationId)
    );
    await supabase.from('subtasks').delete().eq('todo_id',
      supabase.from('todos').select('id').eq('organization_id', organizationId)
    );
    await supabase.from('todos').delete().eq('organization_id', organizationId);

    // 3. プロジェクト関連データ削除
    const { data: projects } = await supabase
      .from('projects')
      .select('id')
      .eq('organization_id', organizationId);

    if (projects) {
      for (const project of projects) {
        await supabase.from('task_assignees').delete().eq('task_id',
          supabase.from('project_tasks').select('id').eq('project_id', project.id)
        );
        await supabase.from('task_comments').delete().eq('task_id',
          supabase.from('project_tasks').select('id').eq('project_id', project.id)
        );
        await supabase.from('project_tasks').delete().eq('project_id', project.id);
      }
    }
    await supabase.from('projects').delete().eq('organization_id', organizationId);

    // 4. イベント削除
    await supabase.from('events').delete().eq('organization_id', organizationId);

    // 5. 備品削除
    await supabase.from('equipment').delete().eq('organization_id', organizationId);

    // 6. マニュアル削除
    await supabase.from('manuals').delete().eq('organization_id', organizationId);

    // 7. アンケート削除
    try {
      const orgSurveys = (await kv.get(`surveys:${organizationId}`)) || [];
      const surveyKeys: string[] = [`surveys:${organizationId}`];
      for (const s of orgSurveys) {
        if (s?.id) surveyKeys.push(`survey_responses:${s.id}`);
        if (s?.public_token) surveyKeys.push(`survey_token:${s.public_token}`);
      }
      await kv.mdel(surveyKeys);
    } catch (e) {
      console.error('アンケート削除エラー:', e);
    }

    // 8. チャットメッセージ削除
    await supabase.from('chat_messages').delete().eq('organization_id', organizationId);

    // 9. グループチャット関連削除
    const { data: groups } = await supabase
      .from('chat_groups')
      .select('id')
      .eq('organization_id', organizationId);

    if (groups) {
      for (const group of groups) {
        await supabase.from('chat_group_members').delete().eq('group_id', group.id);
        await supabase.from('chat_group_messages').delete().eq('group_id', group.id);
      }
    }
    await supabase.from('chat_groups').delete().eq('organization_id', organizationId);

    // 10. 通知削除
    await supabase.from('notifications').delete().eq('organization_id', organizationId);

    // 11. カテゴリー削除
    await supabase.from('categories').delete().eq('organization_id', organizationId);

    // 12. 招待コード削除
    const orgCodesKey = `org_invite_codes:${organizationId}`;
    const orgCodes = await kv.get(orgCodesKey) || [];
    for (const code of orgCodes) {
      await kv.del(`invite_code:${code}`);
    }
    await kv.del(orgCodesKey);

    // 13. 団体メンバー削除（最後に実行）
    await supabase.from('organization_members').delete().eq('organization_id', organizationId);

    // 14. 削除リクエストを削除
    await kv.del(deleteRequestKey);

    console.log(`Organization deleted: ${organizationId}`);

    return c.json({
      success: true,
      message: '団体を削除しました',
    });

  } catch (error) {
    console.error('Execute delete error:', error);
    return c.json({ error: `削除実行中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体メンバー一覧取得エンドポイント
// メンバーの詳細はメンバー数に関係なく数往復で取得する (fetchMemberDirectory)
app.get("/make-server-04680042/organizations/:organizationId/members", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバー一覧を取得 (リクエスト者の行があればこの団体のメンバー)
    const { data: members, error: membersError } = await supabase
      .from('organization_members')
      .select('id, user_id, role, joined_at, position')
      .eq('organization_id', organizationId);

    if (membersError) {
      console.error('Members fetch error:', membersError);
      return c.json({ error: 'メンバー取得エラー' }, 500);
    }

    const membership = (members || []).find((m: { user_id: string }) => m.user_id === user.id);
    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const directory = await fetchMemberDirectory(supabase, members.map((m: { user_id: string }) => m.user_id));
    const memberDetails = members.map(
      (member: { id: string; user_id: string; role: string; joined_at: string; position?: string }) => {
        const profile = directory.get(member.user_id);
        return {
          id: member.user_id,
          name: profile?.name || 'Unknown',
          email: profile?.email || '',
          role: member.role,
          joinedDate: member.joined_at,
          busynessLevel: profile?.busynessLevel || 3,
          profileImageUrl: profile?.profileImageUrl || '',
          position: member.position || '',
        };
      },
    );

    return c.json({
      success: true,
      members: memberDetails,
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get members error:', error);
    return c.json({ error: `メンバー取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== 部門管理API（藤龍祭実行委員会向け） =====

// 団体内の全部門所属一覧を取得
app.get("/make-server-04680042/organizations/:organizationId/departments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 団体メンバーチェック
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 全所属を取得
    const { data: assignments, error: fetchError } = await supabase
      .from('organization_member_departments')
      .select('user_id, department')
      .eq('organization_id', organizationId);
    if (fetchError) {
      console.error('Get departments error:', fetchError);
      return c.json({ error: '部門情報の取得に失敗しました' }, 500);
    }

    return c.json({ success: true, assignments: assignments || [] });
  } catch (error) {
    console.error('Get departments error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ===== 部門リスト（部門の定義）API（全団体共通） =====

// 団体の部門リストを取得（メンバーなら誰でも閲覧可）
app.get("/make-server-04680042/organizations/:organizationId/department-list", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: depts, error: fetchError } = await supabase
      .from('organization_departments')
      .select('id, name, created_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });
    if (fetchError) {
      console.error('Get department-list error:', fetchError);
      return c.json({ error: '部門リストの取得に失敗しました' }, 500);
    }

    return c.json({ success: true, departments: depts || [] });
  } catch (error) {
    console.error('Get department-list error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 部門を作成（管理者のみ）。body: { name: string }
app.post("/make-server-04680042/organizations/:organizationId/department-list", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.json();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: '部門名を入力してください' }, 400);
    if (name.length > 30) return c.json({ error: '部門名は30文字以内で入力してください' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者のみ操作可能です' }, 403);

    // 重複チェック
    const { data: existing } = await supabase
      .from('organization_departments').select('id')
      .eq('organization_id', organizationId).eq('name', name).maybeSingle();
    if (existing) return c.json({ error: '同名の部門が既に存在します' }, 409);

    const { data: created, error: insertError } = await supabase
      .from('organization_departments')
      .insert({ organization_id: organizationId, name })
      .select('id, name, created_at')
      .single();
    if (insertError) {
      console.error('Create department error:', insertError);
      return c.json({ error: '部門の作成に失敗しました' }, 500);
    }

    return c.json({ success: true, department: created });
  } catch (error) {
    console.error('Create department error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 部門を削除（管理者のみ）。所属割り当ても合わせて削除する
app.delete("/make-server-04680042/organizations/:organizationId/department-list/:deptId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const deptId = c.req.param('deptId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者のみ操作可能です' }, 403);

    // 対象部門を取得（団体スコープ確認）
    const { data: dept } = await supabase
      .from('organization_departments').select('id, name')
      .eq('id', deptId).eq('organization_id', organizationId).maybeSingle();
    if (!dept) return c.json({ error: '部門が見つかりません' }, 404);

    // 所属割り当てを先に削除
    const { error: assignDelError } = await supabase
      .from('organization_member_departments').delete()
      .eq('organization_id', organizationId).eq('department', dept.name);
    if (assignDelError) {
      console.error('Delete dept assignments error:', assignDelError);
      return c.json({ error: '部門所属の削除に失敗しました' }, 500);
    }

    // 部門本体を削除
    const { error: delError } = await supabase
      .from('organization_departments').delete()
      .eq('id', deptId).eq('organization_id', organizationId);
    if (delError) {
      console.error('Delete department error:', delError);
      return c.json({ error: '部門の削除に失敗しました' }, 500);
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete department error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ユーザーの部門所属を更新（管理者のみ）
// body: { departments: string[] }
app.put("/make-server-04680042/organizations/:organizationId/users/:userId/departments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetUserId = c.req.param('userId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.json();
    const departments: string[] = Array.isArray(body.departments) ? body.departments : [];

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 管理者チェック
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者のみ操作可能です' }, 403);

    // 許可部門はこの団体に登録された部門リストから動的に取得
    const { data: deptRows } = await supabase
      .from('organization_departments').select('name')
      .eq('organization_id', organizationId);
    const allowedDepts = (deptRows || []).map((r: any) => r.name);
    const filtered = departments.filter(d => allowedDepts.includes(d));

    // 対象ユーザーが団体メンバーか確認
    const { data: targetMembership } = await supabase
      .from('organization_members').select('user_id').eq('user_id', targetUserId)
      .eq('organization_id', organizationId).maybeSingle();
    if (!targetMembership) return c.json({ error: '対象ユーザーは団体メンバーではありません' }, 400);

    // 既存の部門所属を全削除
    const { error: deleteError } = await supabase
      .from('organization_member_departments').delete()
      .eq('organization_id', organizationId).eq('user_id', targetUserId);
    if (deleteError) {
      console.error('Delete departments error:', deleteError);
      return c.json({ error: '部門情報の更新に失敗しました' }, 500);
    }

    // 新しい部門を一括追加
    if (filtered.length > 0) {
      const inserts = filtered.map(d => ({
        organization_id: organizationId,
        user_id: targetUserId,
        department: d,
      }));
      const { error: insertError } = await supabase
        .from('organization_member_departments').insert(inserts);
      if (insertError) {
        console.error('Insert departments error:', insertError);
        return c.json({ error: '部門の登録に失敗しました' }, 500);
      }
    }

    return c.json({ success: true, departments: filtered });
  } catch (error) {
    console.error('Update user departments error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 部門所属メンバー一覧取得 (藤龍祭実行委員会向け)
// メンバーのプロフィール情報込みで返す
app.get("/make-server-04680042/organizations/:organizationId/departments/:department/members", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const department = decodeURIComponent(c.req.param('department'));
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 部門に所属している user_id 一覧
    const { data: assignments, error: assignError } = await supabase
      .from('organization_member_departments')
      .select('user_id')
      .eq('organization_id', organizationId)
      .eq('department', department);
    if (assignError) {
      console.error('Get dept members error:', assignError);
      return c.json({ error: '部門メンバーの取得に失敗しました' }, 500);
    }
    const userIds = (assignments || []).map((a: any) => a.user_id);
    if (userIds.length === 0) {
      return c.json({ success: true, members: [] });
    }

    // 部門メンバーのプロフィールだけを取得 (以前は listUsers で全ユーザーを Auth から取得していた)。
    // メンバー詳細 (役職, 役割) は organization_members から
    const [userMap, { data: orgMembers }] = await Promise.all([
      fetchProfilesMap(supabase, userIds),
      supabase
        .from('organization_members')
        .select('user_id, role, position')
        .eq('organization_id', organizationId)
        .in('user_id', userIds),
    ]);
    const orgMemberMap = new Map((orgMembers || []).map((m: any) => [m.user_id, m]));

    const members = userIds.map((uid: string) => {
      const u: any = userMap.get(uid);
      const meta = u?.user_metadata || {};
      const orgInfo: any = orgMemberMap.get(uid) || {};
      return {
        id: uid,
        name: meta.name || u?.email || 'Unknown',
        email: u?.email || '',
        profileImageUrl: meta.profile_image_url || meta.profileImageUrl || null,
        faculty: meta.faculty || '',
        department: meta.department || '',
        course: meta.course || '',
        grade: meta.grade || '',
        role: orgInfo.role || 'member',
        position: orgInfo.position || '',
      };
    }).filter((m: any) => userMap.has(m.id));

    // 名前順
    members.sort((a: any, b: any) => a.name.localeCompare(b.name, 'ja'));

    return c.json({ success: true, members });
  } catch (error: any) {
    console.error('Get dept members error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 部門メンバーの出席状況一覧
// 返り値: メンバーごとに、自分が参加者として登録されたイベントとその出席結果
app.get("/make-server-04680042/organizations/:organizationId/departments/:department/attendance-history", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const department = decodeURIComponent(c.req.param('department'));
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 部門所属 user_id
    const { data: assignments } = await supabase
      .from('organization_member_departments')
      .select('user_id')
      .eq('organization_id', organizationId)
      .eq('department', department);
    const userIds = (assignments || []).map((a: any) => a.user_id);
    if (userIds.length === 0) {
      return c.json({ success: true, members: [] });
    }

    // 団体の全イベント取得 (新しい順、終了済のもののみ)
    const nowIso = new Date().toISOString();
    const { data: events } = await supabase
      .from('events')
      .select('id, title, event_date, start_time, end_time')
      .eq('organization_id', organizationId)
      .order('event_date', { ascending: false });
    const eventList = (events || []).filter((e: any) => {
      // 終了時刻が現在より前のもの (= 開催済み) のみ対象
      const dateStr = (e.event_date || '').substring(0, 10);
      const endIso = `${dateStr}T${e.end_time || '23:59:59'}+09:00`;
      return new Date(endIso).toISOString() < nowIso;
    });
    const eventIds = eventList.map((e: any) => e.id);

    // 参加者・出席記録をまとめて取得
    let participantsByUser = new Map<string, Set<string>>(); // user_id -> set<event_id>
    let attendedByUser = new Map<string, Set<string>>();
    if (eventIds.length > 0) {
      // 開催済みイベントが多くても URL 長・1000 行の上限で欠けないよう selectRowsIn で取得する
      const [participants, attendance] = await Promise.all([
        selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', eventIds, (q) => q.in('user_id', userIds)),
        selectRowsIn(supabase, 'event_attendance', 'event_id, user_id', 'event_id', eventIds, (q) => q.in('user_id', userIds)),
      ]);
      for (const p of participants) {
        if (!participantsByUser.has(p.user_id)) participantsByUser.set(p.user_id, new Set());
        participantsByUser.get(p.user_id)!.add(p.event_id);
      }
      for (const a of attendance) {
        if (!attendedByUser.has(a.user_id)) attendedByUser.set(a.user_id, new Set());
        attendedByUser.get(a.user_id)!.add(a.event_id);
      }
    }

    // ユーザー名・アイコン (部門メンバーの分だけ。以前は listUsers で全ユーザーを取得していた)
    const userMap = await fetchProfilesMap(supabase, userIds);

    const members = userIds
      .map((uid: string) => {
        const u: any = userMap.get(uid);
        if (!u) return null;
        const meta = u.user_metadata || {};
        const myParticipants = participantsByUser.get(uid) || new Set();
        const myAttended = attendedByUser.get(uid) || new Set();
        // このメンバーが参加対象のイベントだけを抽出 (新しい順)
        const myEvents = eventList
          .filter((ev: any) => myParticipants.has(ev.id))
          .map((ev: any) => ({
            id: ev.id,
            title: ev.title,
            eventDate: ev.event_date,
            attended: myAttended.has(ev.id),
          }));
        const attendedCount = myEvents.filter((e: any) => e.attended).length;
        return {
          id: uid,
          name: meta.name || u.email || 'Unknown',
          profileImageUrl: meta.profile_image_url || meta.profileImageUrl || null,
          totalCount: myEvents.length,
          attendedCount,
          absentCount: myEvents.length - attendedCount,
          events: myEvents,
        };
      })
      .filter((m: any) => m !== null);

    // 名前順
    members.sort((a: any, b: any) => a.name.localeCompare(b.name, 'ja'));

    return c.json({ success: true, members });
  } catch (error: any) {
    console.error('Get dept attendance history error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// 議事録 API
// - 全団体: カテゴリ (各団体が自分で登録)
// =====================================================

// 議事録カテゴリ一覧取得 (全団体)
app.get("/make-server-04680042/meeting-minute-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: categories, error } = await supabase
      .from('meeting_minute_categories')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });
    if (error) {
      console.error('Fetch categories error:', error);
      return c.json({ error: 'カテゴリの取得に失敗しました' }, 500);
    }
    return c.json({ success: true, categories: categories || [] });
  } catch (error: any) {
    console.error('Get categories error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// カテゴリ追加
app.post("/make-server-04680042/meeting-minute-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin' && membership.role !== 'secretary') {
      return c.json({ error: 'カテゴリを追加する権限がありません' }, 403);
    }

    const body = await c.req.json();
    const name = (body.name || '').trim();
    if (!name) return c.json({ error: 'カテゴリ名は必須です' }, 400);
    if (name.length > 30) return c.json({ error: 'カテゴリ名は30文字以下にしてください' }, 400);

    const { data: created, error } = await supabase
      .from('meeting_minute_categories')
      .insert({ organization_id: organizationId, name, created_by: user.id })
      .select()
      .single();
    if (error) {
      if (error.code === '23505') {
        return c.json({ error: 'そのカテゴリは既に登録されています' }, 409);
      }
      console.error('Insert category error:', error);
      return c.json({ error: 'カテゴリの追加に失敗しました' }, 500);
    }
    return c.json({ success: true, category: created });
  } catch (error: any) {
    console.error('Add category error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// カテゴリ削除
app.delete("/make-server-04680042/meeting-minute-categories/:organizationId/:categoryId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const categoryId = c.req.param('categoryId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: 'カテゴリの削除は管理者のみ可能です' }, 403);
    }

    const { error } = await supabase
      .from('meeting_minute_categories')
      .delete()
      .eq('id', categoryId)
      .eq('organization_id', organizationId);
    if (error) {
      console.error('Delete category error:', error);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete category error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ===== 備品カテゴリ（団体ごとに管理者が登録・管理）=====
// カテゴリ取得（メンバー）
app.get("/make-server-04680042/equipment-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: categories, error } = await supabase
      .from('equipment_categories')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });
    if (error) {
      console.error('Fetch equipment categories error:', error);
      return c.json({ error: 'カテゴリの取得に失敗しました' }, 500);
    }
    return c.json({ success: true, categories: categories || [] });
  } catch (error: any) {
    console.error('Get equipment categories error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// カテゴリ追加（管理者のみ）
app.post("/make-server-04680042/equipment-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: 'カテゴリの追加は管理者のみ可能です' }, 403);
    }

    const body = await c.req.json();
    const name = (body.name || '').trim();
    if (!name) return c.json({ error: 'カテゴリ名は必須です' }, 400);
    if (name.length > 30) return c.json({ error: 'カテゴリ名は30文字以下にしてください' }, 400);

    const { data: created, error } = await supabase
      .from('equipment_categories')
      .insert({ organization_id: organizationId, name, created_by: user.id })
      .select()
      .single();
    if (error) {
      if (error.code === '23505') {
        return c.json({ error: 'そのカテゴリは既に登録されています' }, 409);
      }
      console.error('Insert equipment category error:', error);
      return c.json({ error: 'カテゴリの追加に失敗しました' }, 500);
    }
    return c.json({ success: true, category: created });
  } catch (error: any) {
    console.error('Add equipment category error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// カテゴリ削除（管理者のみ）
app.delete("/make-server-04680042/equipment-categories/:organizationId/:categoryId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const categoryId = c.req.param('categoryId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: 'カテゴリの削除は管理者のみ可能です' }, 403);
    }

    const { error } = await supabase
      .from('equipment_categories')
      .delete()
      .eq('id', categoryId)
      .eq('organization_id', organizationId);
    if (error) {
      console.error('Delete equipment category error:', error);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete equipment category error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 議事録一覧取得
app.get("/make-server-04680042/meeting-minutes/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 団体メンバーチェック
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: minutes, error } = await supabase
      .from('meeting_minutes')
      .select('*')
      .eq('organization_id', organizationId)
      .order('meeting_date', { ascending: false });
    if (error) {
      console.error('Fetch minutes error:', error);
      return c.json({ error: '議事録の取得に失敗しました' }, 500);
    }

    // PDFの署名URLをまとめて発行 (以前は議事録ごとに createSignedUrl していた)
    const signedByPath = await signStoragePaths(supabase, 'meeting-minutes', (minutes || []).map((m: any) => m.pdf_path), 3600);
    const minutesWithUrls = (minutes || []).map((m: any) => ({
      ...m,
      pdf_url: (m.pdf_path && signedByPath.get(m.pdf_path)) || '',
    }));

    return c.json({ success: true, minutes: minutesWithUrls });
  } catch (error: any) {
    console.error('Get minutes error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 議事録作成 (multipart/form-data で PDF も受け取る)
app.post("/make-server-04680042/meeting-minutes/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const formData = await c.req.formData();
    const department = formData.get('department') as string;
    const meetingDate = formData.get('meetingDate') as string;
    const location = formData.get('location') as string;
    const title = formData.get('title') as string;
    const todayContent = formData.get('todayContent') as string;
    const completedWork = (formData.get('completedWork') as string) || null;
    const inProgressWork = (formData.get('inProgressWork') as string) || null;
    const nextActions = (formData.get('nextActions') as string) || null;
    const announcements = (formData.get('announcements') as string) || null;
    const questionsIdeas = (formData.get('questionsIdeas') as string) || null;
    const freeText = (formData.get('freeText') as string) || null;
    const pdfFile = formData.get('pdf') as File | null;

    if (!department || !meetingDate || !location || !title || !todayContent) {
      return c.json({ error: '必須項目が未入力です' }, 400);
    }

    // 作成者名取得
    const { data: senderData } = await supabase.auth.admin.getUserById(user.id);
    const createdByName = senderData?.user?.user_metadata?.name || 'メンバー';

    // 日本語パス回避のため部門/カテゴリをASCIIスラッグに変換
    const DEPT_CODE: Record<string, string> = {
      '全体': 'all', '幹部': 'exec', '内部': 'internal', '外部': 'external',
      '広報': 'pr', '企画': 'plan', '門': 'gate', '花火': 'fireworks',
      '会計': 'accounting', '書記': 'secretary',
    };
    const deptCode = DEPT_CODE[department]
      || department.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').substring(0, 30)
      || 'cat';

    // 添付画像をStorageにアップロード (image0, image1, ... の連番フィールド)
    const uploadedImagePaths: string[] = [];
    {
      let idx = 0;
      while (idx < 20) {
        const f = formData.get(`image${idx}`) as File | null;
        if (!f || !f.size) break;
        const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 5) || 'jpg';
        const ts2 = Date.now();
        const rand2 = Math.random().toString(36).slice(2, 8);
        const path = `${organizationId}/${deptCode}/images/${ts2}_${rand2}.${ext}`;
        try {
          const ab = await f.arrayBuffer();
          const { error: imgErr } = await supabase.storage
            .from('meeting-minutes')
            .upload(path, new Uint8Array(ab), {
              contentType: f.type || 'image/jpeg',
              upsert: false,
            });
          if (!imgErr) uploadedImagePaths.push(path);
          else console.error('[Minutes] image upload error:', imgErr);
        } catch (e) {
          console.error('[Minutes] image upload exception:', e);
        }
        idx++;
      }
    }

    // PDFをStorageにアップロード
    let pdfPath: string | null = null;
    let pdfUploadError: string | null = null;
    if (pdfFile && pdfFile.size > 0) {
      const ts = Date.now();
      const rand = Math.random().toString(36).slice(2, 8);
      pdfPath = `${organizationId}/${deptCode}/${ts}_${rand}.pdf`;
      try {
        // File を Blob に変換して uploadする (一部環境で File 直接渡しが失敗するため)
        const arrayBuffer = await pdfFile.arrayBuffer();
        console.log(`[Minutes] PDF buffer size: ${arrayBuffer.byteLength}, path: ${pdfPath}`);
        const { error: upErr } = await supabase.storage
          .from('meeting-minutes')
          .upload(pdfPath, new Uint8Array(arrayBuffer), {
            contentType: 'application/pdf',
            upsert: false,
          });
        if (upErr) {
          console.error('[Minutes] PDF upload error:', upErr);
          pdfUploadError = `${upErr.message || ''} ${(upErr as any)?.statusCode || ''}`.trim();
          pdfPath = null;
        } else {
          console.log('[Minutes] PDF uploaded successfully:', pdfPath);
        }
      } catch (uploadException: any) {
        console.error('[Minutes] PDF upload exception:', uploadException);
        pdfUploadError = uploadException?.message || 'unknown upload error';
        pdfPath = null;
      }
    } else {
      console.log('[Minutes] PDFファイルが未受信 (pdfFile:', pdfFile, ', size:', pdfFile?.size, ')');
    }

    const { data: inserted, error: insertError } = await supabase
      .from('meeting_minutes')
      .insert({
        organization_id: organizationId,
        department,
        meeting_date: meetingDate,
        location,
        title,
        today_content: todayContent,
        completed_work: completedWork,
        in_progress_work: inProgressWork,
        next_actions: nextActions,
        announcements,
        questions_ideas: questionsIdeas,
        free_text: freeText,
        pdf_path: pdfPath,
        image_paths: uploadedImagePaths,
        created_by: user.id,
        created_by_name: createdByName,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Insert minute error:', insertError);
      return c.json({ error: '議事録の保存に失敗しました' }, 500);
    }

    return c.json({ success: true, minute: inserted, pdfUploadError });
  } catch (error: any) {
    console.error('Create minute error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ===== 議事録の下書き（アカウント保存・端末間共有） =====
// 1ユーザー・1団体につき1件。本文は payload(JSON)、画像は 'meeting-minutes' バケットの
// <org>/drafts/<userId>/... に保存し、どの端末からでも同じ下書きを再開できる。
// ※ Hono のルート一致順の都合上、これらは PUT/DELETE `:minuteId` より前に登録すること。

// 下書き取得
app.get("/make-server-04680042/meeting-minutes/:organizationId/draft", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase.from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: draft } = await supabase.from('meeting_minute_drafts').select('*').eq('organization_id', organizationId).eq('user_id', user.id).maybeSingle();
    if (!draft) return c.json({ draft: null });

    const images = Array.isArray(draft.images) ? draft.images : [];
    const paths = images.map((im: any) => im?.path).filter(Boolean);
    const signedMap: Record<string, string> = {};
    if (paths.length > 0) {
      const { data: signed } = await supabase.storage.from('meeting-minutes').createSignedUrls(paths, 3600);
      for (const s of signed || []) { if (s.path && s.signedUrl) signedMap[s.path] = s.signedUrl; }
    }
    const imagesWithUrl = images.map((im: any) => ({ ...im, url: signedMap[im.path] || null }));
    return c.json({ draft: { payload: draft.payload || {}, images: imagesWithUrl, updatedAt: draft.updated_at } });
  } catch (error) {
    console.error('[Minutes] draft get error:', error);
    return c.json({ error: '下書きの取得に失敗しました' }, 500);
  }
});

// 下書き本文の保存（upsert・画像は保持）
app.put("/make-server-04680042/meeting-minutes/:organizationId/draft", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase.from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const payload = body?.payload && typeof body.payload === 'object' ? body.payload : {};
    const nowIso = new Date().toISOString();
    const { data: existing } = await supabase.from('meeting_minute_drafts').select('organization_id').eq('organization_id', organizationId).eq('user_id', user.id).maybeSingle();
    if (existing) {
      const { error: e } = await supabase.from('meeting_minute_drafts').update({ payload, updated_at: nowIso }).eq('organization_id', organizationId).eq('user_id', user.id);
      if (e) throw e;
    } else {
      const { error: e } = await supabase.from('meeting_minute_drafts').insert({ organization_id: organizationId, user_id: user.id, payload, images: [], updated_at: nowIso });
      if (e) throw e;
    }
    return c.json({ success: true, updatedAt: nowIso });
  } catch (error) {
    console.error('[Minutes] draft put error:', error);
    return c.json({ error: '下書きの保存に失敗しました' }, 500);
  }
});

// 下書きへ画像を追加（multipart: image0.. + meta[JSON]）
app.post("/make-server-04680042/meeting-minutes/:organizationId/draft/images", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase.from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const formData = await c.req.formData();
    let meta: any[] = [];
    try { const m = formData.get('meta') as string | null; meta = m ? JSON.parse(m) : []; } catch { meta = []; }

    const added: any[] = [];
    let idx = 0;
    while (idx < 20) {
      const f = formData.get(`image${idx}`) as File | null;
      if (!f || !f.size) break;
      const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 5) || 'jpg';
      const path = `${organizationId}/drafts/${user.id}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
      try {
        const ab = await f.arrayBuffer();
        const { error: upErr } = await supabase.storage.from('meeting-minutes').upload(path, new Uint8Array(ab), { contentType: f.type || 'image/jpeg', upsert: false });
        if (!upErr) {
          const m = meta[idx] || {};
          added.push({ path, name: m.name || f.name || 'image.jpg', width: Number(m.width) || 0, height: Number(m.height) || 0 });
        } else console.error('[Minutes] draft image upload error:', upErr);
      } catch (e) { console.error('[Minutes] draft image upload exception:', e); }
      idx++;
    }

    const nowIso = new Date().toISOString();
    const { data: existing } = await supabase.from('meeting_minute_drafts').select('images').eq('organization_id', organizationId).eq('user_id', user.id).maybeSingle();
    const cur = existing && Array.isArray(existing.images) ? existing.images : [];
    const nextImages = [...cur, ...added];
    if (existing) {
      await supabase.from('meeting_minute_drafts').update({ images: nextImages, updated_at: nowIso }).eq('organization_id', organizationId).eq('user_id', user.id);
    } else {
      await supabase.from('meeting_minute_drafts').insert({ organization_id: organizationId, user_id: user.id, payload: {}, images: nextImages, updated_at: nowIso });
    }

    // 署名URL付きで返す
    const paths = added.map(a => a.path);
    const signedMap: Record<string, string> = {};
    if (paths.length > 0) {
      const { data: signed } = await supabase.storage.from('meeting-minutes').createSignedUrls(paths, 3600);
      for (const s of signed || []) { if (s.path && s.signedUrl) signedMap[s.path] = s.signedUrl; }
    }
    return c.json({ success: true, images: added.map(a => ({ ...a, url: signedMap[a.path] || null })) });
  } catch (error) {
    console.error('[Minutes] draft image add error:', error);
    return c.json({ error: '画像の保存に失敗しました' }, 500);
  }
});

// 下書きから画像を1件削除
app.post("/make-server-04680042/meeting-minutes/:organizationId/draft/images/remove", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase.from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const path = body?.path as string | undefined;
    if (!path) return c.json({ error: 'path が必要です' }, 400);
    // 念のため自分の下書き配下のパスのみ許可
    if (!path.startsWith(`${organizationId}/drafts/${user.id}/`)) return c.json({ error: '不正なパスです' }, 400);

    const { data: existing } = await supabase.from('meeting_minute_drafts').select('images').eq('organization_id', organizationId).eq('user_id', user.id).maybeSingle();
    if (existing) {
      const next = (Array.isArray(existing.images) ? existing.images : []).filter((im: any) => im?.path !== path);
      await supabase.from('meeting_minute_drafts').update({ images: next, updated_at: new Date().toISOString() }).eq('organization_id', organizationId).eq('user_id', user.id);
    }
    try { await supabase.storage.from('meeting-minutes').remove([path]); } catch (e) { console.error('[Minutes] draft image storage remove error:', e); }
    return c.json({ success: true });
  } catch (error) {
    console.error('[Minutes] draft image remove error:', error);
    return c.json({ error: '画像の削除に失敗しました' }, 500);
  }
});

// 下書きを丸ごと削除（送信完了・破棄時）
app.delete("/make-server-04680042/meeting-minutes/:organizationId/draft", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase.from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: existing } = await supabase.from('meeting_minute_drafts').select('images').eq('organization_id', organizationId).eq('user_id', user.id).maybeSingle();
    const paths = (existing && Array.isArray(existing.images) ? existing.images : []).map((im: any) => im?.path).filter(Boolean);
    if (paths.length > 0) { try { await supabase.storage.from('meeting-minutes').remove(paths); } catch (e) { console.error('[Minutes] draft delete storage error:', e); } }
    await supabase.from('meeting_minute_drafts').delete().eq('organization_id', organizationId).eq('user_id', user.id);
    return c.json({ success: true });
  } catch (error) {
    console.error('[Minutes] draft delete error:', error);
    return c.json({ error: '下書きの削除に失敗しました' }, 500);
  }
});

// 議事録更新（再編集）
// - 本文フィールドを更新
// - PDF が同梱されていれば新しい Storage パスにアップロードして
//   旧 PDF をベストエフォートで削除する
// - 権限: 作成者本人または管理者
app.put("/make-server-04680042/meeting-minutes/:organizationId/:minuteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const minuteId = c.req.param('minuteId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: existing } = await supabase
      .from('meeting_minutes').select('created_by, pdf_path, image_paths')
      .eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
    if (!existing) return c.json({ error: '議事録が見つかりません' }, 404);
    if (existing.created_by !== user.id && membership.role !== 'admin' && membership.role !== 'secretary') {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    const formData = await c.req.formData();
    const department = formData.get('department') as string;
    const meetingDate = formData.get('meetingDate') as string;
    const location = formData.get('location') as string;
    const title = formData.get('title') as string;
    const todayContent = formData.get('todayContent') as string;
    const completedWork = (formData.get('completedWork') as string) || null;
    const inProgressWork = (formData.get('inProgressWork') as string) || null;
    const nextActions = (formData.get('nextActions') as string) || null;
    const announcements = (formData.get('announcements') as string) || null;
    const questionsIdeas = (formData.get('questionsIdeas') as string) || null;
    const freeText = (formData.get('freeText') as string) || null;
    const pdfFile = formData.get('pdf') as File | null;
    // クライアントから送られる「保持する既存画像パス」JSON 配列
    // 含まれていない既存パスは削除対象
    const keepImagePathsRaw = formData.get('keepImagePaths') as string | null;
    let keepImagePaths: string[] = [];
    try {
      keepImagePaths = keepImagePathsRaw ? (JSON.parse(keepImagePathsRaw) as string[]) : [];
    } catch { keepImagePaths = []; }

    if (!department || !meetingDate || !location || !title || !todayContent) {
      return c.json({ error: '必須項目が未入力です' }, 400);
    }

    // PDF が同梱されている場合のみ新パスにアップロード（POSTと同じロジック）
    const DEPT_CODE: Record<string, string> = {
      '全体': 'all', '幹部': 'exec', '内部': 'internal', '外部': 'external',
      '広報': 'pr', '企画': 'plan', '門': 'gate', '花火': 'fireworks',
      '会計': 'accounting', '書記': 'secretary',
    };
    const deptCode = DEPT_CODE[department]
      || department.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').substring(0, 30)
      || 'cat';

    // 新しく追加された画像をアップロード
    const newlyUploadedImagePaths: string[] = [];
    {
      let idx = 0;
      while (idx < 20) {
        const f = formData.get(`image${idx}`) as File | null;
        if (!f || !f.size) break;
        const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 5) || 'jpg';
        const ts2 = Date.now();
        const rand2 = Math.random().toString(36).slice(2, 8);
        const path = `${organizationId}/${deptCode}/images/${ts2}_${rand2}.${ext}`;
        try {
          const ab = await f.arrayBuffer();
          const { error: imgErr } = await supabase.storage
            .from('meeting-minutes')
            .upload(path, new Uint8Array(ab), {
              contentType: f.type || 'image/jpeg',
              upsert: false,
            });
          if (!imgErr) newlyUploadedImagePaths.push(path);
          else console.error('[Minutes] PUT image upload error:', imgErr);
        } catch (e) {
          console.error('[Minutes] PUT image upload exception:', e);
        }
        idx++;
      }
    }

    // 既存画像のうち keepImagePaths に含まれないものは削除対象
    const existingImagePaths: string[] = (existing.image_paths || []) as string[];
    const removedImagePaths = existingImagePaths.filter(p => !keepImagePaths.includes(p));

    // 最終的な image_paths = 保持する既存 + 新規アップロード
    const finalImagePaths = [...keepImagePaths.filter(p => existingImagePaths.includes(p)), ...newlyUploadedImagePaths];

    let newPdfPath: string | null = null;
    let pdfUploadError: string | null = null;
    if (pdfFile && pdfFile.size > 0) {
      const ts = Date.now();
      const rand = Math.random().toString(36).slice(2, 8);
      newPdfPath = `${organizationId}/${deptCode}/${ts}_${rand}.pdf`;
      try {
        const arrayBuffer = await pdfFile.arrayBuffer();
        const { error: upErr } = await supabase.storage
          .from('meeting-minutes')
          .upload(newPdfPath, new Uint8Array(arrayBuffer), {
            contentType: 'application/pdf',
            upsert: false,
          });
        if (upErr) {
          console.error('[Minutes] PUT PDF upload error:', upErr);
          pdfUploadError = `${upErr.message || ''} ${(upErr as any)?.statusCode || ''}`.trim();
          newPdfPath = null;
        }
      } catch (uploadException: any) {
        console.error('[Minutes] PUT PDF upload exception:', uploadException);
        pdfUploadError = uploadException?.message || 'unknown upload error';
        newPdfPath = null;
      }
    }

    // 更新フィールドを組み立て: PDF をアップロードできた場合のみ pdf_path を差し替え
    const updateRow: Record<string, any> = {
      department,
      meeting_date: meetingDate,
      location,
      title,
      today_content: todayContent,
      completed_work: completedWork,
      in_progress_work: inProgressWork,
      next_actions: nextActions,
      announcements,
      questions_ideas: questionsIdeas,
      free_text: freeText,
      image_paths: finalImagePaths,
    };
    if (newPdfPath) updateRow.pdf_path = newPdfPath;

    const { data: updated, error: updateError } = await supabase
      .from('meeting_minutes')
      .update(updateRow)
      .eq('id', minuteId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      console.error('Update minute error:', updateError);
      // アップロード済みの新 PDF はベストエフォートで巻き戻す
      if (newPdfPath) {
        try { await supabase.storage.from('meeting-minutes').remove([newPdfPath]); } catch { /* ignore */ }
      }
      return c.json({ error: '議事録の更新に失敗しました' }, 500);
    }

    // 新 PDF アップロードに成功していれば旧 PDF を削除（ベストエフォート）
    if (newPdfPath && existing.pdf_path && existing.pdf_path !== newPdfPath) {
      try { await supabase.storage.from('meeting-minutes').remove([existing.pdf_path]); } catch { /* ignore */ }
    }

    // 削除対象の旧画像を Storage から削除（ベストエフォート）
    if (removedImagePaths.length > 0) {
      try { await supabase.storage.from('meeting-minutes').remove(removedImagePaths); } catch { /* ignore */ }
    }

    return c.json({ success: true, minute: updated, pdfUploadError });
  } catch (error: any) {
    console.error('Update minute error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 外部ファイル議事録登録 (multipart/form-data でファイルをアップロード)
app.post("/make-server-04680042/meeting-minutes/:organizationId/external", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const formData = await c.req.formData();
    const department = formData.get('department') as string;
    const meetingDate = formData.get('meetingDate') as string;
    const title = formData.get('title') as string;
    const file = formData.get('file') as File | null;

    if (!department || !meetingDate || !title) {
      return c.json({ error: '必須項目が未入力です（部門/カテゴリ・日付・タイトル）' }, 400);
    }
    if (!file || !file.size) {
      return c.json({ error: 'ファイルが未選択です' }, 400);
    }

    const { data: senderData } = await supabase.auth.admin.getUserById(user.id);
    const createdByName = senderData?.user?.user_metadata?.name || 'メンバー';

    // ファイルを Storage にアップロード
    const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 10) || 'bin';
    const ts = Date.now();
    const rand = Math.random().toString(36).slice(2, 8);
    const filePath = `${organizationId}/external/${ts}_${rand}.${ext}`;

    let uploadedPath: string | null = null;
    let uploadError: string | null = null;
    try {
      const arrayBuffer = await file.arrayBuffer();
      const { error: upErr } = await supabase.storage
        .from('meeting-minutes')
        .upload(filePath, new Uint8Array(arrayBuffer), {
          contentType: file.type || 'application/octet-stream',
          upsert: false,
        });
      if (upErr) {
        console.error('[Minutes] external file upload error:', upErr);
        uploadError = upErr.message || 'アップロードに失敗しました';
      } else {
        uploadedPath = filePath;
      }
    } catch (e: any) {
      console.error('[Minutes] external file upload exception:', e);
      uploadError = e?.message || 'アップロード中にエラーが発生しました';
    }

    if (!uploadedPath) {
      return c.json({ error: `ファイルのアップロードに失敗しました: ${uploadError}` }, 500);
    }

    const { data: inserted, error: insertError } = await supabase
      .from('meeting_minutes')
      .insert({
        organization_id: organizationId,
        department,
        meeting_date: meetingDate,
        location: '',
        title,
        today_content: '',
        pdf_path: uploadedPath,
        is_external: true,
        created_by: user.id,
        created_by_name: createdByName,
      })
      .select()
      .single();

    if (insertError) {
      // ロールバック: アップロードしたファイルを削除
      await supabase.storage.from('meeting-minutes').remove([uploadedPath]);
      console.error('[Minutes] external insert error:', insertError);
      return c.json({ error: `登録に失敗しました: ${insertError.message}` }, 500);
    }
    return c.json({ success: true, minute: inserted });
  } catch (error: any) {
    console.error('External minute register error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 外部ファイル議事録の編集 (日付・時刻・タイトル・カテゴリ、任意でファイル差し替え)
// 通常の PUT は location/today_content 必須のため外部ファイルには使えない。専用ルート。
app.put("/make-server-04680042/meeting-minutes/:organizationId/:minuteId/external", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const minuteId = c.req.param('minuteId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: existing } = await supabase
      .from('meeting_minutes').select('created_by, pdf_path, is_external')
      .eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
    if (!existing) return c.json({ error: '議事録が見つかりません' }, 404);
    if (!existing.is_external) return c.json({ error: '外部ファイル議事録ではありません' }, 400);
    if (existing.created_by !== user.id && membership.role !== 'admin' && membership.role !== 'secretary') {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    const formData = await c.req.formData();
    const department = formData.get('department') as string;
    const meetingDate = formData.get('meetingDate') as string;
    const title = formData.get('title') as string;
    const file = formData.get('file') as File | null;

    if (!department || !meetingDate || !title) {
      return c.json({ error: '必須項目が未入力です（カテゴリ・日付・タイトル）' }, 400);
    }

    // ファイルが同梱されている場合のみ新パスにアップロードして差し替え
    let newFilePath: string | null = null;
    let uploadError: string | null = null;
    if (file && file.size > 0) {
      const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 10) || 'bin';
      const ts = Date.now();
      const rand = Math.random().toString(36).slice(2, 8);
      const filePath = `${organizationId}/external/${ts}_${rand}.${ext}`;
      try {
        const arrayBuffer = await file.arrayBuffer();
        const { error: upErr } = await supabase.storage
          .from('meeting-minutes')
          .upload(filePath, new Uint8Array(arrayBuffer), {
            contentType: file.type || 'application/octet-stream',
            upsert: false,
          });
        if (upErr) {
          console.error('[Minutes] external edit upload error:', upErr);
          uploadError = upErr.message || 'アップロードに失敗しました';
        } else {
          newFilePath = filePath;
        }
      } catch (e: any) {
        console.error('[Minutes] external edit upload exception:', e);
        uploadError = e?.message || 'アップロード中にエラーが発生しました';
      }
      if (!newFilePath) {
        return c.json({ error: `ファイルのアップロードに失敗しました: ${uploadError}` }, 500);
      }
    }

    const updateRow: Record<string, any> = {
      department,
      meeting_date: meetingDate,
      title,
    };
    if (newFilePath) updateRow.pdf_path = newFilePath;

    const { data: updated, error: updateError } = await supabase
      .from('meeting_minutes')
      .update(updateRow)
      .eq('id', minuteId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      console.error('Update external minute error:', updateError);
      if (newFilePath) {
        try { await supabase.storage.from('meeting-minutes').remove([newFilePath]); } catch { /* ignore */ }
      }
      return c.json({ error: '議事録の更新に失敗しました' }, 500);
    }

    // 新ファイルに差し替えできた場合は旧ファイルを削除（ベストエフォート）
    if (newFilePath && existing.pdf_path && existing.pdf_path !== newFilePath) {
      try { await supabase.storage.from('meeting-minutes').remove([existing.pdf_path]); } catch { /* ignore */ }
    }

    return c.json({ success: true, minute: updated });
  } catch (error: any) {
    console.error('Update external minute error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 議事録削除
app.delete("/make-server-04680042/meeting-minutes/:organizationId/:minuteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const minuteId = c.req.param('minuteId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: minute } = await supabase
      .from('meeting_minutes').select('created_by, pdf_path')
      .eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
    if (!minute) return c.json({ error: '議事録が見つかりません' }, 404);
    // 作成者または管理者のみ削除可
    if (minute.created_by !== user.id && membership.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    if (minute.pdf_path) {
      await supabase.storage.from('meeting-minutes').remove([minute.pdf_path]);
    }
    const { error: delErr } = await supabase
      .from('meeting_minutes').delete()
      .eq('id', minuteId).eq('organization_id', organizationId);
    if (delErr) {
      console.error('Delete minute error:', delErr);
      return c.json({ error: '削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete minute error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// ボード機能（投稿型情報共有。チャットを廃止しその枠に新設）
// - 投稿(テキスト＋画像)、コメント、公開範囲(団体全体/部門)
// - 一覧取得はフロントから直接 Supabase。書き込みのみ Edge(作成者名付与・Push)
// =====================================================

// 公開範囲に応じた通知対象ユーザーを解決（投稿者自身は除外）
// departments: 複数部門に共有可能。'department' 公開時は配列内のいずれかに
// 所属するメンバーへ通知する。
async function resolveBoardRecipients(
  supabase: any,
  organizationId: string,
  visibility: string,
  departments: string[] | null,
  memberIds: string[] | null,
  excludeUserId: string,
): Promise<string[]> {
  const targets = new Set<string>();
  try {
    if (visibility === 'members' && memberIds && memberIds.length > 0) {
      memberIds.forEach((id) => { if (id) targets.add(id); });
    } else if (visibility === 'department' && departments && departments.length > 0) {
      const { data: deptMembers } = await supabase
        .from('organization_member_departments')
        .select('user_id')
        .eq('organization_id', organizationId)
        .in('department', departments);
      (deptMembers || []).forEach((m: any) => { if (m.user_id) targets.add(m.user_id); });
    } else {
      const { data: allMembers } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId);
      (allMembers || []).forEach((m: any) => { if (m.user_id) targets.add(m.user_id); });
    }
  } catch (e) {
    console.error('[Board] resolveBoardRecipients error:', e);
  }
  targets.delete(excludeUserId);
  return Array.from(targets);
}

// formData から部門配列を取得（departments JSON 配列を優先、無ければ単一 department）
function parseBoardDepartments(formData: FormData): string[] {
  const raw = formData.get('departments') as string | null;
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr.map((d) => String(d).trim()).filter((d) => d.length > 0);
      }
    } catch { /* fallthrough */ }
  }
  const single = ((formData.get('department') as string) || '').trim();
  return single ? [single] : [];
}

// formData から個別メンバーID配列を取得（memberIds JSON 配列）
function parseBoardMemberIds(formData: FormData): string[] {
  const raw = formData.get('memberIds') as string | null;
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr.map((d) => String(d).trim()).filter((d) => d.length > 0);
      }
    } catch { /* fallthrough */ }
  }
  return [];
}

// ボード投稿の作成 (multipart/form-data: title, content, visibility, department, image0..imageN)
app.post("/make-server-04680042/board/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const formData = await c.req.formData();
    const title = (formData.get('title') as string || '').trim();
    const content = (formData.get('content') as string || '').trim();
    const rawVisibility = formData.get('visibility') as string;
    const visibility = (rawVisibility === 'department' || rawVisibility === 'members') ? rawVisibility : 'organization';
    const departments = visibility === 'department' ? parseBoardDepartments(formData) : [];
    const memberIds = visibility === 'members' ? parseBoardMemberIds(formData) : [];
    // 通知を送るか（既定: 送る）。'false' のときのみ送らない。
    const notify = (formData.get('notify') as string) !== 'false';

    if (!title) return c.json({ error: 'タイトルを入力してください' }, 400);
    if (visibility === 'department' && departments.length === 0) {
      return c.json({ error: '公開する部門を選択してください' }, 400);
    }
    if (visibility === 'members' && memberIds.length === 0) {
      return c.json({ error: '共有するメンバーを選択してください' }, 400);
    }

    // 画像アップロード（meeting-minutes バケットの board/ 配下を流用）
    const imagePaths: string[] = [];
    {
      let idx = 0;
      while (idx < 10) {
        const f = formData.get(`image${idx}`) as File | null;
        if (!f || !f.size) { idx++; if (idx >= 10) break; else continue; }
        const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 5) || 'jpg';
        const ts = Date.now();
        const rand = Math.random().toString(36).slice(2, 8);
        const path = `${organizationId}/board/${ts}_${rand}_${idx}.${ext}`;
        try {
          const ab = await f.arrayBuffer();
          const { error: imgErr } = await supabase.storage
            .from('meeting-minutes')
            .upload(path, new Uint8Array(ab), { contentType: f.type || 'image/jpeg', upsert: false });
          if (!imgErr) imagePaths.push(path);
          else console.error('[Board] image upload error:', imgErr);
        } catch (e) {
          console.error('[Board] image upload exception:', e);
        }
        idx++;
      }
    }

    const { data: senderData } = await supabase.auth.admin.getUserById(user.id);
    const createdByName = senderData?.user?.user_metadata?.name || 'メンバー';

    const { data: inserted, error: insertError } = await supabase
      .from('board_posts')
      .insert({
        organization_id: organizationId,
        title,
        content,
        visibility,
        department: visibility === 'department' ? (departments[0] || null) : null,
        departments: visibility === 'department' ? departments : [],
        member_ids: visibility === 'members' ? memberIds : [],
        image_paths: imagePaths,
        created_by: user.id,
        created_by_name: createdByName,
      })
      .select()
      .single();

    if (insertError) {
      if (imagePaths.length > 0) {
        try { await supabase.storage.from('meeting-minutes').remove(imagePaths); } catch { /* ignore */ }
      }
      console.error('[Board] insert error:', insertError);
      return c.json({ error: `投稿に失敗しました: ${insertError.message}` }, 500);
    }

    // Push通知（公開範囲のメンバーへ。投稿者は除外）。notify=false の場合は送らない。
    if (notify) {
      const recipients = await resolveBoardRecipients(supabase, organizationId, visibility, departments, memberIds, user.id);
      const bodyText = content.length > 50 ? content.substring(0, 50) + '...' : (content || title);
      for (const targetUserId of recipients) {
        await createNotification(
          supabase,
          targetUserId,
          organizationId,
          'board_post',
          `新しい投稿: ${title}`,
          `${createdByName}さん: ${bodyText}`,
          user.id,
          createdByName,
          inserted.id,
          `board:${inserted.id}`,
        );
      }
    }

    return c.json({ success: true, post: inserted });
  } catch (error: any) {
    console.error('Create board post error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿の編集 (multipart/form-data: title, content, visibility, department, keepImagePaths, image0..imageN)
app.put("/make-server-04680042/board/:organizationId/:postId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: existing } = await supabase
      .from('board_posts').select('created_by, image_paths')
      .eq('id', postId).eq('organization_id', organizationId).maybeSingle();
    if (!existing) return c.json({ error: '投稿が見つかりません' }, 404);
    if (existing.created_by !== user.id && membership.role !== 'admin') {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    const formData = await c.req.formData();
    const title = (formData.get('title') as string || '').trim();
    const content = (formData.get('content') as string || '').trim();
    const rawVisibility = formData.get('visibility') as string;
    const visibility = (rawVisibility === 'department' || rawVisibility === 'members') ? rawVisibility : 'organization';
    const departments = visibility === 'department' ? parseBoardDepartments(formData) : [];
    const memberIds = visibility === 'members' ? parseBoardMemberIds(formData) : [];
    const keepImagePathsRaw = formData.get('keepImagePaths') as string | null;
    let keepImagePaths: string[] = [];
    try { keepImagePaths = keepImagePathsRaw ? JSON.parse(keepImagePathsRaw) : []; } catch { keepImagePaths = []; }

    if (!title) return c.json({ error: 'タイトルを入力してください' }, 400);
    if (visibility === 'department' && departments.length === 0) {
      return c.json({ error: '公開する部門を選択してください' }, 400);
    }
    if (visibility === 'members' && memberIds.length === 0) {
      return c.json({ error: '共有するメンバーを選択してください' }, 400);
    }

    // 新規画像アップロード
    const newImagePaths: string[] = [];
    {
      let idx = 0;
      while (idx < 10) {
        const f = formData.get(`image${idx}`) as File | null;
        if (!f || !f.size) { idx++; if (idx >= 10) break; else continue; }
        const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 5) || 'jpg';
        const ts = Date.now();
        const rand = Math.random().toString(36).slice(2, 8);
        const path = `${organizationId}/board/${ts}_${rand}_${idx}.${ext}`;
        try {
          const ab = await f.arrayBuffer();
          const { error: imgErr } = await supabase.storage
            .from('meeting-minutes')
            .upload(path, new Uint8Array(ab), { contentType: f.type || 'image/jpeg', upsert: false });
          if (!imgErr) newImagePaths.push(path);
          else console.error('[Board] PUT image upload error:', imgErr);
        } catch (e) {
          console.error('[Board] PUT image upload exception:', e);
        }
        idx++;
      }
    }

    const existingImagePaths: string[] = (existing.image_paths || []) as string[];
    const removedImagePaths = existingImagePaths.filter(p => !keepImagePaths.includes(p));
    const finalImagePaths = [...keepImagePaths.filter(p => existingImagePaths.includes(p)), ...newImagePaths];

    const { data: updated, error: updateError } = await supabase
      .from('board_posts')
      .update({
        title,
        content,
        visibility,
        department: visibility === 'department' ? (departments[0] || null) : null,
        departments: visibility === 'department' ? departments : [],
        member_ids: visibility === 'members' ? memberIds : [],
        image_paths: finalImagePaths,
        updated_at: new Date().toISOString(),
      })
      .eq('id', postId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      if (newImagePaths.length > 0) {
        try { await supabase.storage.from('meeting-minutes').remove(newImagePaths); } catch { /* ignore */ }
      }
      console.error('[Board] update error:', updateError);
      return c.json({ error: '投稿の更新に失敗しました' }, 500);
    }

    if (removedImagePaths.length > 0) {
      try { await supabase.storage.from('meeting-minutes').remove(removedImagePaths); } catch { /* ignore */ }
    }

    return c.json({ success: true, post: updated });
  } catch (error: any) {
    console.error('Update board post error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿の削除
app.delete("/make-server-04680042/board/:organizationId/:postId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: post } = await supabase
      .from('board_posts').select('created_by, image_paths')
      .eq('id', postId).eq('organization_id', organizationId).maybeSingle();
    if (!post) return c.json({ error: '投稿が見つかりません' }, 404);
    if (post.created_by !== user.id && membership.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    const imgs: string[] = (post.image_paths || []) as string[];
    if (imgs.length > 0) {
      try { await supabase.storage.from('meeting-minutes').remove(imgs); } catch { /* ignore */ }
    }
    const { error: delErr } = await supabase
      .from('board_posts').delete()
      .eq('id', postId).eq('organization_id', organizationId);
    if (delErr) {
      console.error('[Board] delete error:', delErr);
      return c.json({ error: '削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete board post error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿のピン留め切替（管理者のみ）
app.put("/make-server-04680042/board/:organizationId/:postId/pin", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: 'ピン留めは管理者のみが行えます' }, 403);
    }

    const { pinned } = await c.req.json();
    const isPinned = !!pinned;

    const { data: updated, error: updateError } = await supabase
      .from('board_posts')
      .update({
        pinned: isPinned,
        pinned_at: isPinned ? new Date().toISOString() : null,
      })
      .eq('id', postId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      console.error('[Board] pin update error:', updateError);
      return c.json({ error: 'ピン留めの更新に失敗しました' }, 500);
    }
    return c.json({ success: true, post: updated });
  } catch (error: any) {
    console.error('Pin board post error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿のコメント取得
app.get("/make-server-04680042/board/:organizationId/:postId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: comments, error: commentsError } = await supabase
      .from('board_comments')
      .select('*')
      .eq('board_post_id', postId)
      .order('created_at', { ascending: true });
    if (commentsError) {
      console.error('[Board] comments fetch error:', commentsError);
      return c.json({ error: 'コメントの取得に失敗しました' }, 500);
    }

    const commentsWithNames = await Promise.all((comments || []).map(async (comment: any) => {
      const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
      return {
        id: comment.id,
        board_post_id: comment.board_post_id,
        user_id: comment.user_id,
        content: comment.content,
        created_at: comment.created_at,
        userName: userData?.user?.user_metadata?.name || 'メンバー',
        isOwn: comment.user_id === user.id,
      };
    }));

    return c.json({ success: true, comments: commentsWithNames });
  } catch (error: any) {
    console.error('Get board comments error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿へのコメント追加
app.post("/make-server-04680042/board/:organizationId/:postId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    const { content } = await c.req.json();
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!content || content.trim() === '') return c.json({ error: 'コメント内容を入力してください' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 投稿が「この団体のもの」であることを検証（他団体の postId へのコメント注入を防ぐ / IDOR対策）
    const { data: postData } = await supabase
      .from('board_posts').select('title, created_by')
      .eq('id', postId).eq('organization_id', organizationId).maybeSingle();
    if (!postData) return c.json({ error: '投稿が見つかりません' }, 404);

    const { data: comment, error: insertError } = await supabase
      .from('board_comments')
      .insert({ board_post_id: postId, user_id: user.id, content: content.trim() })
      .select()
      .single();
    if (insertError) {
      console.error('[Board] comment insert error:', insertError);
      return c.json({ error: 'コメントの追加に失敗しました' }, 500);
    }

    const { data: userData } = await supabase.auth.admin.getUserById(user.id);
    const commenterName = userData?.user?.user_metadata?.name || 'メンバー';

    // 投稿者へ通知（コメント者自身が投稿者の場合は除く）
    if (postData?.created_by && postData.created_by !== user.id) {
      const msg = content.trim().length > 50 ? content.trim().substring(0, 50) + '...' : content.trim();
      await createNotification(
        supabase,
        postData.created_by,
        organizationId,
        'board_comment',
        '投稿にコメントがつきました',
        `${commenterName}さんが「${postData.title || '投稿'}」にコメント: ${msg}`,
        user.id,
        commenterName,
        postId,
        `board:${postId}`,
      );
    }

    return c.json({ success: true, comment: { ...comment, userName: commenterName, isOwn: true } });
  } catch (error: any) {
    console.error('Add board comment error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ボード投稿のコメント削除（自分のコメント、または管理者）
app.delete("/make-server-04680042/board/:organizationId/:postId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const commentId = c.req.param('commentId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: comment } = await supabase
      .from('board_comments').select('user_id, board_post_id').eq('id', commentId).maybeSingle();
    if (!comment) return c.json({ error: 'コメントが見つかりません' }, 404);
    // コメントが属する投稿が「この団体のもの」であることを検証（他団体コメントの越権削除を防ぐ）
    const { data: cPost } = await supabase
      .from('board_posts').select('id').eq('id', comment.board_post_id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!cPost) return c.json({ error: 'コメントが見つかりません' }, 404);
    if (comment.user_id !== user.id && membership.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    const { error: delErr } = await supabase
      .from('board_comments').delete().eq('id', commentId);
    if (delErr) {
      console.error('[Board] comment delete error:', delErr);
      return c.json({ error: '削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete board comment error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ---- ボード絵文字リアクション（匿名） ----
// DDL(適用済み): board_reactions(post_id uuid FK ON DELETE CASCADE, user_id uuid,
//   organization_id text, emoji text, created_at, PRIMARY KEY(post_id,user_id,emoji))
//   RLS: SELECT は authenticated かつ user_id=auth.uid()（自分の行のみ＝匿名）、
//        書き込みは service_role のみ（この /react 経由）。
//   集計は SECURITY DEFINER の RPC board_reaction_counts で emoji ごとの件数のみ返す。
// body: { emoji: string, reacted: boolean } — reacted=true で付与、false で解除（トグル）
const BOARD_REACTION_EMOJIS = ['👍', '❤️', '😆', '😮', '🎉', '🙏'];
app.post("/make-server-04680042/board/:organizationId/:postId/react", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const postId = c.req.param('postId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const body = await c.req.json();
    const emoji = String(body?.emoji ?? '');
    const reacted = body?.reacted === true;
    if (!BOARD_REACTION_EMOJIS.includes(emoji)) return c.json({ error: '不正なリアクションです' }, 400);

    const { data: post } = await supabase
      .from('board_posts').select('id, visibility, member_ids, departments, department, created_by')
      .eq('id', postId).eq('organization_id', organizationId).maybeSingle();
    if (!post) return c.json({ error: '投稿が見つかりません' }, 404);

    // 閲覧権限のない投稿にはリアクションさせない（フロントの visiblePosts と同等）
    const isAdminUser = membership.role === 'admin';
    let canView = post.visibility === 'organization' || post.created_by === user.id || isAdminUser;
    if (!canView && post.visibility === 'members') {
      canView = Array.isArray(post.member_ids) && post.member_ids.includes(user.id);
    }
    if (!canView && post.visibility === 'department') {
      const deps: string[] = (post.departments && post.departments.length > 0)
        ? post.departments : (post.department ? [post.department] : []);
      const { data: myDeps } = await supabase
        .from('organization_member_departments').select('department')
        .eq('organization_id', organizationId).eq('user_id', user.id);
      const mine = (myDeps || []).map((r: any) => r.department);
      canView = deps.some((d) => mine.includes(d));
    }
    if (!canView) return c.json({ error: 'この投稿にリアクションする権限がありません' }, 403);

    if (reacted) {
      const { error: upErr } = await supabase
        .from('board_reactions')
        .upsert({ post_id: postId, user_id: user.id, organization_id: organizationId, emoji }, { onConflict: 'post_id,user_id,emoji' });
      if (upErr) {
        console.error('[Board] reaction upsert error:', upErr);
        return c.json({ error: `リアクションに失敗しました: ${upErr.message}` }, 500);
      }
    } else {
      const { error: delErr } = await supabase
        .from('board_reactions').delete()
        .eq('post_id', postId).eq('user_id', user.id).eq('emoji', emoji);
      if (delErr) {
        console.error('[Board] reaction delete error:', delErr);
        return c.json({ error: `リアクションの解除に失敗しました: ${delErr.message}` }, 500);
      }
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Board reaction error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// メンバーロール変更エンドポイント
app.put("/make-server-04680042/organizations/:organizationId/members/:userId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetUserId = c.req.param('userId');
    const { role } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!['admin', 'member', 'accountant', 'secretary', 'attendance_manager'].includes(role)) {
      return c.json({ error: '無効な役割です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // リクエスト者が管理者か確認
    const { data: requesterMembership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!requesterMembership || requesterMembership.role !== 'admin') {
      return c.json({ error: '権限がありません' }, 403);
    }

    // ターゲットユーザーの現在のロールを取得
    const { data: targetMembership } = await supabase
      .from('organization_members')
      .select('role, organization_name')
      .eq('user_id', targetUserId)
      .eq('organization_id', organizationId)
      .single();

    const oldRole = targetMembership?.role;
    const orgName = targetMembership?.organization_name || '団体';

    // ターゲットユーザーのロールを更新
    const { error: updateError } = await supabase
      .from('organization_members')
      .update({ role })
      .eq('user_id', targetUserId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Role update error:', updateError);
      return c.json({ error: '役割の更新に失敗しました' }, 500);
    }

    // 権限変更された本人に通知を送信
    if (oldRole !== role) {
      const roleLabel = role === 'admin' ? '管理者' : role === 'accountant' ? '会計' : role === 'secretary' ? '書記' : role === 'attendance_manager' ? '一般メンバー(出席管理)' : 'メンバー';
      const oldRoleLabel = oldRole === 'admin' ? '管理者' : oldRole === 'accountant' ? '会計' : oldRole === 'secretary' ? '書記' : oldRole === 'attendance_manager' ? '一般メンバー(出席管理)' : 'メンバー';

      // 操作者の名前を取得
      const { data: requesterData } = await supabase.auth.admin.getUserById(user.id);
      const requesterName = requesterData?.user?.user_metadata?.name || 'メンバー';

      await createNotification(
        supabase,
        targetUserId,
        organizationId,
        'role_changed',
        '権限が変更されました',
        `${orgName}での権限が「${oldRoleLabel}」から「${roleLabel}」に変更されました`,
        user.id,
        requesterName,
        undefined,
        '/settings'
      );
    }

    return c.json({ success: true, message: '役割を更新しました' });

  } catch (error) {
    console.error('Update role error:', error);
    return c.json({ error: `役割更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// メンバー削除エンドポイント
app.delete("/make-server-04680042/organizations/:organizationId/members/:userId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetUserId = c.req.param('userId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 自分自身の削除は常に許可、それ以外は管理者のみ
    if (user.id !== targetUserId) {
      const { data: requesterMembership } = await supabase
        .from('organization_members')
        .select('role')
        .eq('user_id', user.id)
        .eq('organization_id', organizationId)
        .single();

      if (!requesterMembership || requesterMembership.role !== 'admin') {
        return c.json({ error: '権限がありません' }, 403);
      }
    }

    // organization_members から削除
    // (DBトリガーで organization_member_departments も自動削除されるが、
    //  万一トリガーが無効化された場合の保険として明示的にも削除する)
    const { error: deleteError } = await supabase
      .from('organization_members')
      .delete()
      .eq('user_id', targetUserId)
      .eq('organization_id', organizationId);

    if (deleteError) {
      console.error('Member delete error:', deleteError);
      return c.json({ error: 'メンバーの削除に失敗しました' }, 500);
    }

    // 部門所属を念のため明示的に削除（トリガーの二重防御）
    try {
      await supabase
        .from('organization_member_departments')
        .delete()
        .eq('user_id', targetUserId)
        .eq('organization_id', organizationId);
    } catch (e) {
      console.warn('[Members] cleanup department rows failed (non-fatal):', e);
    }

    // user_metadata.organizations から削除
    const { data: targetUserData } = await supabase.auth.admin.getUserById(targetUserId);
    if (targetUserData?.user) {
      const currentOrgs = targetUserData.user.user_metadata?.organizations || [];
      await supabase.auth.admin.updateUserById(targetUserId, {
        user_metadata: {
          ...targetUserData.user.user_metadata,
          organizations: currentOrgs.filter((org: string) => org !== organizationId),
        },
      });
    }

    return c.json({ success: true, message: 'メンバーを削除しました' });

  } catch (error) {
    console.error('Remove member error:', error);
    return c.json({ error: `メンバー削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// メンバー役職更新エンドポイント
app.put("/make-server-04680042/organizations/:organizationId/members/:userId/position", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetUserId = c.req.param('userId');
    const { position } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: requesterMembership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!requesterMembership || requesterMembership.role !== 'admin') {
      return c.json({ error: '役職の変更は管理者のみが行えます' }, 403);
    }

    // 役職を更新
    const { error: updateError } = await supabase
      .from('organization_members')
      .update({ position: position || null })
      .eq('user_id', targetUserId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Position update error:', updateError);
      return c.json({ error: '役職の更新に失敗しました' }, 500);
    }

    return c.json({ success: true, message: '役職を更新しました' });

  } catch (error) {
    console.error('Update position error:', error);
    return c.json({ error: `役職更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ユーザーの所属団体一覧取得エンドポイント
app.get("/make-server-04680042/users/organizations", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);

    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーの所属団体を取得
    const { data: memberships, error: membershipsError } = await supabase
      .from('organization_members')
      .select('organization_id, organization_name, role')
      .eq('user_id', user.id);

    if (membershipsError) {
      console.error('Memberships fetch error:', membershipsError);
      return c.json({ error: '団体情報の取得に失敗しました' }, 500);
    }

    const organizations = memberships.map((m: { organization_id: string; organization_name: string; role: string }) => ({
      id: m.organization_id,
      name: m.organization_name,
      role: m.role,
    }));

    return c.json({
      success: true,
      organizations,
    });

  } catch (error) {
    console.error('Get user organizations error:', error);
    return c.json({ error: `団体情報取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// イベント API
// =====================================================

// イベント一覧取得エンドポイント
app.get("/make-server-04680042/events/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const year = c.req.query('year');
    const month = c.req.query('month');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // イベント取得クエリ構築
    let query = supabase
      .from('events')
      .select('*')
      .eq('organization_id', organizationId);

    // 期間フィルタ
    if (year && month) {
      const startDate = `${year}-${month.padStart(2, '0')}-01`;
      const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
      const endDate = `${year}-${month.padStart(2, '0')}-${lastDay}`;
      query = query.gte('event_date', startDate).lte('event_date', endDate);
    }

    const { data: events, error: eventsError } = await query.order('event_date', { ascending: true });

    if (eventsError) {
      console.error('Events fetch error:', eventsError);
      return c.json({ error: 'イベントの取得に失敗しました' }, 500);
    }

    // 各イベントの参加者・共有団体・作成者名を「一括取得」して N+1 を回避
    // (selectRowsIn で取る。素の .in() だと PostgREST の 1000 行上限で参加者が黙って欠け、
    //  出席セクションで参加者に出席ボタンが出なくなる)
    const ownEvents = events || [];
    const ownEventIds = ownEvents.map((e: any) => e.id);
    const partsByEvent = new Map<string, string[]>();
    const sharedByEvent = new Map<string, string[]>();
    if (ownEventIds.length > 0) {
      const allParts = await selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', ownEventIds);
      (allParts || []).forEach((p: any) => {
        const arr = partsByEvent.get(p.event_id) || []; arr.push(p.user_id); partsByEvent.set(p.event_id, arr);
      });
      const allShared = await selectRowsIn(supabase, 'event_shared_organizations', 'event_id, shared_organization_id', 'event_id', ownEventIds);
      (allShared || []).forEach((s: any) => {
        const arr = sharedByEvent.get(s.event_id) || []; arr.push(s.shared_organization_id); sharedByEvent.set(s.event_id, arr);
      });
    }
    const ownUserMap = await fetchProfilesMap(supabase, [
      ...ownEvents.map((e: any) => e.created_by),
      ...Array.from(partsByEvent.values()).flat(),
    ]);
    const nameOf = (id: string) => ownUserMap.get(id)?.user_metadata?.name || 'Unknown';
    const eventsWithDetails = ownEvents.map((event: any) => ({
      ...event,
      participants: (partsByEvent.get(event.id) || []).map((uid: string) => ({ id: uid, name: nameOf(uid) })),
      participants_only: !!event.participants_only,
      sharedWith: sharedByEvent.get(event.id) || [],
      createdByName: nameOf(event.created_by),
    }));

    // 共有されたイベントも取得
    const { data: sharedEventIds } = await supabase
      .from('event_shared_organizations')
      .select('event_id')
      .eq('shared_organization_id', organizationId);

    let sharedEvents: unknown[] = [];
    if (sharedEventIds && sharedEventIds.length > 0) {
      const eventIds = sharedEventIds.map((s: { event_id: string }) => s.event_id);

      let sharedQuery = supabase
        .from('events')
        .select('*')
        .in('id', eventIds);

      if (year && month) {
        const startDate = `${year}-${month.padStart(2, '0')}-01`;
        const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
        const endDate = `${year}-${month.padStart(2, '0')}-${lastDay}`;
        sharedQuery = sharedQuery.gte('event_date', startDate).lte('event_date', endDate);
      }

      const { data: sharedEventsData } = await sharedQuery.order('event_date', { ascending: true });

      // 共有イベントも一括取得で N+1 を回避
      const sharedList = sharedEventsData || [];
      const sharedIds = sharedList.map((e: any) => e.id);
      const sPartsByEvent = new Map<string, string[]>();
      if (sharedIds.length > 0) {
        const sParts = await selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', sharedIds);
        (sParts || []).forEach((p: any) => {
          const arr = sPartsByEvent.get(p.event_id) || []; arr.push(p.user_id); sPartsByEvent.set(p.event_id, arr);
        });
      }
      // 共有元の団体名（organization_id ごとに1件）
      const srcOrgIds = Array.from(new Set(sharedList.map((e: any) => e.organization_id)));
      const orgNameMap = new Map<string, string>();
      if (srcOrgIds.length > 0) {
        const { data: orgRows } = await supabase
          .from('organization_members').select('organization_id, organization_name').in('organization_id', srcOrgIds);
        (orgRows || []).forEach((o: any) => { if (!orgNameMap.has(o.organization_id)) orgNameMap.set(o.organization_id, o.organization_name); });
      }
      const sharedUserMap = await fetchProfilesMap(supabase, [
        ...sharedList.map((e: any) => e.created_by),
        ...Array.from(sPartsByEvent.values()).flat(),
      ]);
      sharedEvents = sharedList.map((event: any) => ({
        ...event,
        participants: (sPartsByEvent.get(event.id) || []).map((uid: string) => ({ id: uid, name: sharedUserMap.get(uid)?.user_metadata?.name || 'Unknown' })),
        participants_only: !!event.participants_only,
        sharedFrom: orgNameMap.get(event.organization_id) || event.organization_id,
        isShared: true,
        createdByName: sharedUserMap.get(event.created_by)?.user_metadata?.name || 'Unknown',
      }));
    }

    // 限定公開（参加者にのみ表示）のイベントは、参加者または作成者のみに返す
    const isVisible = (ev: any) =>
      !ev.participants_only
      || ev.created_by === user.id
      || (ev.participants || []).some((p: { id: string }) => p.id === user.id);

    return c.json({
      success: true,
      events: eventsWithDetails.filter(isVisible),
      sharedEvents: (sharedEvents as any[]).filter(isVisible),
    });

  } catch (error) {
    console.error('Get events error:', error);
    return c.json({ error: `イベント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// イベント詳細取得エンドポイント
app.get("/make-server-04680042/events/:organizationId/:eventId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // イベント取得
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return c.json({ error: 'イベントが見つかりません' }, 404);
    }

    // アクセス権チェック（団体メンバーまたは共有先）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', event.organization_id)
      .single();

    const { data: sharedAccess } = await supabase
      .from('event_shared_organizations')
      .select('id')
      .eq('event_id', eventId)
      .eq('shared_organization_id', organizationId)
      .single();

    if (!membership && !sharedAccess) {
      return c.json({ error: 'このイベントへのアクセス権がありません' }, 403);
    }

    // 参加者取得
    const { data: participants } = await supabase
      .from('event_participants')
      .select('user_id')
      .eq('event_id', eventId);

    const participantDetails = await Promise.all(
      (participants || []).map(async (p: { user_id: string }) => {
        const { data: userData } = await supabase.auth.admin.getUserById(p.user_id);
        return {
          id: p.user_id,
          name: userData?.user?.user_metadata?.name || 'Unknown',
        };
      })
    );

    // 共有団体取得
    const { data: sharedOrgs } = await supabase
      .from('event_shared_organizations')
      .select('shared_organization_id')
      .eq('event_id', eventId);

    // コメント取得
    const { data: comments } = await supabase
      .from('event_comments')
      .select('*')
      .eq('event_id', eventId)
      .order('created_at', { ascending: true });

    const commentsWithUser = await Promise.all(
      (comments || []).map(async (comment: { id: string; user_id: string; content: string; created_at: string }) => {
        const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
        return {
          ...comment,
          userName: userData?.user?.user_metadata?.name || 'Unknown',
        };
      })
    );

    // 作成者の名前を取得
    const { data: creatorData } = await supabase.auth.admin.getUserById(event.created_by);

    return c.json({
      success: true,
      event: {
        ...event,
        participants_only: !!event.participants_only,
        createdByName: creatorData?.user?.user_metadata?.name || 'Unknown',
      },
      participants: participantDetails,
      sharedWith: (sharedOrgs || []).map((s: { shared_organization_id: string }) => s.shared_organization_id),
      comments: commentsWithUser,
      canEdit: event.created_by === user.id || membership?.role === 'admin',
    });

  } catch (error) {
    console.error('Get event detail error:', error);
    return c.json({ error: `イベント詳細取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// イベント作成エンドポイント
app.post("/make-server-04680042/events/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { title, date, startTime, endTime, location, description, color, participantIds, sharedOrganizationIds, participatingOrganizations, sendNotification, participantsOnly } = await c.req.json();
    // sendNotification: 未指定の場合は true（互換性のためデフォルトON）
    const shouldNotify = sendNotification !== false;

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title || !date || !startTime || !endTime) {
      return c.json({ error: '必要な情報が不足しています' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // イベント作成
    const { data: event, error: eventError } = await supabase
      .from('events')
      .insert({
        organization_id: organizationId,
        title,
        event_date: date,
        start_time: startTime,
        end_time: endTime,
        location: location || '',
        description: description || '',
        color: color || 'bg-blue-500',
        created_by: user.id,
        participating_organizations: participatingOrganizations || '',
        participants_only: !!participantsOnly,
      })
      .select()
      .single();

    if (eventError) {
      console.error('Event creation error:', eventError);
      return c.json({ error: 'イベントの作成に失敗しました' }, 500);
    }

    // 参加者追加
    if (participantIds && participantIds.length > 0) {
      const participantInserts = participantIds.map((userId: string) => ({
        event_id: event.id,
        user_id: userId,
      }));

      const { error: participantError } = await supabase
        .from('event_participants')
        .insert(participantInserts);

      if (participantError) {
        console.error('Participant insert error:', participantError);
      }
    }

    // 共有団体追加
    if (sharedOrganizationIds && sharedOrganizationIds.length > 0) {
      const sharedInserts = sharedOrganizationIds.map((orgId: string) => ({
        event_id: event.id,
        shared_organization_id: orgId,
      }));

      const { error: sharedError } = await supabase
        .from('event_shared_organizations')
        .insert(sharedInserts);

      if (sharedError) {
        console.error('Shared org insert error:', sharedError);
      }
    }

    console.log('Event created:', event.id);

    // 参加者へプッシュ通知を送信（shouldNotify=trueかつ参加者がいる場合のみ）
    // 自分自身（作成者）には通知しない
    if (shouldNotify && participantIds && participantIds.length > 0) {
      try {
        // 作成者名を取得
        const { data: senderData } = await supabase.auth.admin.getUserById(user.id);
        const senderName = senderData?.user?.user_metadata?.name || 'メンバー';

        const targets = participantIds.filter((uid: string) => uid !== user.id);
        // 各参加者へ並列で通知作成
        await Promise.all(targets.map((targetUserId: string) =>
          createNotification(
            supabase,
            targetUserId,
            organizationId,
            'event_participant',
            '新しいスケジュールに登録されました',
            `${senderName}さんが「${title}」の参加者にあなたを登録しました`,
            user.id,
            senderName,
            event.id,
            'calendar'
          ).catch((err: any) => console.error('Event notification create error:', err))
        ));
      } catch (notifyError) {
        console.error('Event notify block error:', notifyError);
      }
    }

    return c.json({
      success: true,
      message: 'イベントを作成しました',
      event: event,
    });

  } catch (error) {
    console.error('Create event error:', error);
    return c.json({ error: `イベント作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// イベント更新エンドポイント
app.put("/make-server-04680042/events/:organizationId/:eventId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    const { title, date, startTime, endTime, location, description, color, participantIds, sharedOrganizationIds, participatingOrganizations, participantsOnly } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // イベント取得
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return c.json({ error: 'イベントが見つかりません' }, 404);
    }

    // 編集権限チェック（作成者または管理者）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', event.organization_id)
      .single();

    if (event.created_by !== user.id && membership?.role !== 'admin' && membership?.role !== 'attendance_manager') {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    // イベント更新
    const { error: updateError } = await supabase
      .from('events')
      .update({
        title,
        event_date: date,
        start_time: startTime,
        end_time: endTime,
        location: location || '',
        description: description || '',
        color: color || 'bg-blue-500',
        participating_organizations: participatingOrganizations || '',
        participants_only: !!participantsOnly,
        updated_at: new Date().toISOString(),
      })
      .eq('id', eventId);

    if (updateError) {
      console.error('Event update error:', updateError);
      return c.json({ error: 'イベントの更新に失敗しました' }, 500);
    }

    // 参加者を更新（既存を削除して再挿入）
    await supabase
      .from('event_participants')
      .delete()
      .eq('event_id', eventId);

    if (participantIds && participantIds.length > 0) {
      const participantInserts = participantIds.map((userId: string) => ({
        event_id: eventId,
        user_id: userId,
      }));

      await supabase
        .from('event_participants')
        .insert(participantInserts);
    }

    // 共有団体を更新（既存を削除して再挿入）
    await supabase
      .from('event_shared_organizations')
      .delete()
      .eq('event_id', eventId);

    if (sharedOrganizationIds && sharedOrganizationIds.length > 0) {
      const sharedInserts = sharedOrganizationIds.map((orgId: string) => ({
        event_id: eventId,
        shared_organization_id: orgId,
      }));

      await supabase
        .from('event_shared_organizations')
        .insert(sharedInserts);
    }

    console.log('Event updated:', eventId);

    return c.json({
      success: true,
      message: 'イベントを更新しました',
    });

  } catch (error) {
    console.error('Update event error:', error);
    return c.json({ error: `イベント更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// イベント削除エンドポイント
app.delete("/make-server-04680042/events/:organizationId/:eventId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const eventId = c.req.param('eventId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // イベント取得
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return c.json({ error: 'イベントが見つかりません' }, 404);
    }

    // 削除権限チェック（作成者または管理者）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', event.organization_id)
      .single();

    if (event.created_by !== user.id && membership?.role !== 'admin' && membership?.role !== 'attendance_manager') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // イベント削除（CASCADE で参加者・共有団体・コメントも削除される）
    const { error: deleteError } = await supabase
      .from('events')
      .delete()
      .eq('id', eventId);

    if (deleteError) {
      console.error('Event delete error:', deleteError);
      return c.json({ error: 'イベントの削除に失敗しました' }, 500);
    }

    console.log('Event deleted:', eventId);

    return c.json({
      success: true,
      message: 'イベントを削除しました',
    });

  } catch (error) {
    console.error('Delete event error:', error);
    return c.json({ error: `イベント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// コメント API
// =====================================================

// コメント一覧取得エンドポイント
// ===== イベント出席API =====

// 出席を記録（ユーザー自身）
app.post("/make-server-04680042/events/:organizationId/:eventId/attend", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // イベントの存在確認＋時間チェック
    const { data: event, error: eventError } = await supabase
      .from('events').select('event_date, start_time, end_time').eq('id', eventId).single();
    if (eventError || !event) return c.json({ error: 'イベントが見つかりません' }, 404);

    // 現在時刻がイベント時間内かチェック（JST基準）
    // Edge FunctionランタイムはUTCのため、JSTに合わせてオフセット +09:00 を付与
    const now = new Date();
    const eventDate = event.event_date.substring(0, 10);
    // 開始時刻と終了時刻をJSTとして解釈
    const startDateTime = new Date(`${eventDate}T${event.start_time}+09:00`);
    const endDateTime = new Date(`${eventDate}T${event.end_time}+09:00`);
    console.log('[Attend] Time check:', {
      now: now.toISOString(),
      start: startDateTime.toISOString(),
      end: endDateTime.toISOString(),
      eventDate,
      startTime: event.start_time,
      endTime: event.end_time,
    });
    if (now < startDateTime) return c.json({ error: 'イベント開始前です' }, 400);
    if (now > endDateTime) return c.json({ error: 'イベントは終了しています' }, 400);

    // 参加者として登録されているか確認
    const { data: participant } = await supabase
      .from('event_participants').select('user_id').eq('event_id', eventId).eq('user_id', user.id).maybeSingle();
    if (!participant) return c.json({ error: 'このイベントの出席対象者ではありません' }, 403);

    // 出席を記録（重複時は無視）
    const { error: upsertError } = await supabase
      .from('event_attendance')
      .upsert({ event_id: eventId, user_id: user.id, attended_at: new Date().toISOString() }, { onConflict: 'event_id,user_id' });
    if (upsertError) {
      console.error('Attendance record error:', upsertError);
      return c.json({ error: '出席登録に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error) {
    console.error('Attend event error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 出席状況の一覧取得（参加者のうち出席者と欠席者を分類）
app.get("/make-server-04680042/events/:organizationId/:eventId/attendance", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 参加者一覧取得
    const { data: participants } = await supabase
      .from('event_participants').select('user_id').eq('event_id', eventId);
    const participantIds = (participants || []).map((p: any) => p.user_id);

    // 出席記録取得
    const { data: attendance } = await supabase
      .from('event_attendance').select('user_id, attended_at').eq('event_id', eventId);
    const attendedMap = new Map<string, string>();
    (attendance || []).forEach((a: any) => attendedMap.set(a.user_id, a.attended_at));

    // 参加希望者（担当者ではないが参加を希望していたメンバー）を先に取得
    const { data: hopefulRows } = await supabase
      .from('event_hopefuls').select('user_id').eq('event_id', eventId);

    // ユーザー名・プロフィールを必要分だけ一括取得（listUsers の全件取得を回避）
    const userMap = await fetchProfilesMap(supabase, [
      ...participantIds,
      ...((hopefulRows || []).map((h: any) => h.user_id)),
    ]);

    const attendees: Array<any> = [];
    const absentees: Array<any> = [];
    for (const pid of participantIds) {
      const u = userMap.get(pid);
      const meta = (u as any)?.user_metadata || {};
      const name = meta.name || (u as any)?.email || 'Unknown';
      // Excel カスタム出力用にプロフィール情報も付与
      const profile = {
        grade: meta.grade || '',
        faculty: meta.faculty || '',
        academicDepartment: meta.department || '', // 学科（団体の部門とは別）
        course: meta.course || '',
        livingSituation: meta.livingSituation || '',
      };
      if (attendedMap.has(pid)) {
        attendees.push({ id: pid, name, attendedAt: attendedMap.get(pid)!, ...profile });
      } else {
        absentees.push({ id: pid, name, ...profile });
      }
    }
    // 参加希望者（担当者ではないが参加を希望していたメンバー）の整形
    const hopefuls = (hopefulRows || []).map((h: any) => {
      const u = userMap.get(h.user_id);
      const meta = (u as any)?.user_metadata || {};
      return {
        id: h.user_id,
        name: meta.name || (u as any)?.email || 'Unknown',
        grade: meta.grade || '',
        faculty: meta.faculty || '',
        academicDepartment: meta.department || '',
        course: meta.course || '',
        livingSituation: meta.livingSituation || '',
      };
    });

    // 自分が参加者か & 出席済みか
    const isParticipant = participantIds.includes(user.id);
    const hasAttended = attendedMap.has(user.id);

    return c.json({ success: true, attendees, absentees, hopefuls, isParticipant, hasAttended });
  } catch (error) {
    console.error('Get event attendance error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 参加希望者の取得
app.get("/make-server-04680042/events/:organizationId/:eventId/hopefuls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: rows } = await supabase
      .from('event_hopefuls').select('user_id').eq('event_id', eventId);
    const ids = (rows || []).map((r: any) => r.user_id);
    return c.json({ success: true, userIds: ids });
  } catch (error: any) {
    console.error('Get hopefuls error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 参加希望者の登録（管理者のみ。userIds で全置換）
app.put("/make-server-04680042/events/:organizationId/:eventId/hopefuls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '参加希望者の登録は管理者のみが行えます' }, 403);

    const body = await c.req.json();
    const userIds: string[] = Array.isArray(body?.userIds) ? body.userIds.map((x: any) => String(x)) : [];

    // 既存を全削除してから登録（全置換）
    await supabase.from('event_hopefuls').delete().eq('event_id', eventId);
    if (userIds.length > 0) {
      const rows = userIds.map((uid) => ({ event_id: eventId, user_id: uid }));
      const { error: insErr } = await supabase.from('event_hopefuls').insert(rows);
      if (insErr) {
        console.error('Insert hopefuls error:', insErr);
        return c.json({ error: '参加希望者の登録に失敗しました' }, 500);
      }
    }
    return c.json({ success: true, userIds });
  } catch (error: any) {
    console.error('Set hopefuls error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 出席状況の修正（管理者のみ）。欠席↔出席を切り替える。
app.put("/make-server-04680042/events/:organizationId/:eventId/attendance/:userId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    const targetUserId = c.req.param('userId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 管理者チェック
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin' && membership.role !== 'attendance_manager') {
      return c.json({ error: '出席の修正は管理者または出席管理担当のみが行えます' }, 403);
    }

    const { attended } = await c.req.json();
    const isAttended = !!attended;

    // 対象ユーザーがこのイベントの参加者か確認
    const { data: participant } = await supabase
      .from('event_participants').select('user_id')
      .eq('event_id', eventId).eq('user_id', targetUserId).maybeSingle();
    if (!participant) {
      return c.json({ error: 'このイベントの出席対象者ではありません' }, 400);
    }

    if (isAttended) {
      const { error: upsertError } = await supabase
        .from('event_attendance')
        .upsert(
          { event_id: eventId, user_id: targetUserId, attended_at: new Date().toISOString() },
          { onConflict: 'event_id,user_id' },
        );
      if (upsertError) {
        console.error('Attendance correct upsert error:', upsertError);
        return c.json({ error: '出席の修正に失敗しました' }, 500);
      }
    } else {
      const { error: delError } = await supabase
        .from('event_attendance')
        .delete()
        .eq('event_id', eventId)
        .eq('user_id', targetUserId);
      if (delError) {
        console.error('Attendance correct delete error:', delError);
        return c.json({ error: '出席の修正に失敗しました' }, 500);
      }
    }

    return c.json({ success: true, attended: isAttended });
  } catch (error: any) {
    console.error('Correct attendance error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 全イベントの出席マトリクス（管理者のみ）。
// メンバー×イベントの出席状況(attended/absent/none)を一括で返し、Excel出力に使う。
app.get("/make-server-04680042/organizations/:organizationId/attendance-matrix", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 管理者チェック
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin' && membership.role !== 'attendance_manager') {
      return c.json({ error: '出席マトリクスの出力は管理者または出席管理担当のみが行えます' }, 403);
    }

    // 1) 団体メンバー
    const { data: memberRows } = await supabase
      .from('organization_members')
      .select('user_id, role, position')
      .eq('organization_id', organizationId);
    const memberIds = (memberRows || []).map((m: any) => m.user_id);

    // 2) イベント（時系列昇順）
    const { data: eventRows } = await supabase
      .from('events')
      .select('id, title, event_date, start_time, end_time')
      .eq('organization_id', organizationId)
      .order('event_date', { ascending: true })
      .order('start_time', { ascending: true });
    const events = eventRows || [];
    const eventIds = events.map((e: any) => e.id);

    // 3) 参加者(担当者) と 4) 出席 と 参加希望 を取得して user_id -> Set<event_id> に
    // PostgREST の既定上限(1000行)を超えるとデータが欠落するため range でページング取得する
    const participantsByUser = new Map<string, Set<string>>();
    const attendedByUser = new Map<string, Set<string>>();
    const hopefulsByUser = new Map<string, Set<string>>();
    // 参加者数(担当者数)を直接集計（イベントが参加者を持つかの判定に使用）
    const participantCountByEvent = new Map<string, number>();
    const fetchAllByEvents = async (table: string): Promise<any[]> => {
      const out: any[] = [];
      const pageSize = 1000;
      let from = 0;
      while (true) {
        const { data, error } = await supabase
          .from(table).select('event_id, user_id')
          .in('event_id', eventIds)
          .order('event_id', { ascending: true })
          .order('user_id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) { console.error(`[matrix] ${table} fetch error:`, error); break; }
        const rows = data || [];
        out.push(...rows);
        if (rows.length < pageSize) break;
        from += pageSize;
      }
      return out;
    };
    // 3)〜4) と 5) ユーザー名 + プロフィール は互いに独立なので並列に取得する。
    // 5) は団体メンバーの分だけ public_user_profiles から引く
    // (以前は listUsers をページングして全ユーザーを Auth サーバーから取得していた)
    const [parts, atts, hopes, userMap] = await Promise.all([
      eventIds.length > 0 ? fetchAllByEvents('event_participants') : Promise.resolve([]),
      eventIds.length > 0 ? fetchAllByEvents('event_attendance') : Promise.resolve([]),
      eventIds.length > 0 ? fetchAllByEvents('event_hopefuls') : Promise.resolve([]),
      fetchProfilesMap(supabase, memberIds),
    ]);
    parts.forEach((p: any) => {
      if (!participantsByUser.has(p.user_id)) participantsByUser.set(p.user_id, new Set());
      participantsByUser.get(p.user_id)!.add(p.event_id);
      participantCountByEvent.set(p.event_id, (participantCountByEvent.get(p.event_id) || 0) + 1);
    });
    atts.forEach((a: any) => {
      if (!attendedByUser.has(a.user_id)) attendedByUser.set(a.user_id, new Set());
      attendedByUser.get(a.user_id)!.add(a.event_id);
    });
    hopes.forEach((h: any) => {
      if (!hopefulsByUser.has(h.user_id)) hopefulsByUser.set(h.user_id, new Set());
      hopefulsByUser.get(h.user_id)!.add(h.event_id);
    });

    // 6) 部門（グループ分け用）
    const { data: deptListRes } = await supabase
      .from('organization_departments').select('name, created_at')
      .eq('organization_id', organizationId).order('created_at', { ascending: true });
    const departments = (deptListRes || []).map((r: any) => r.name as string);
    const { data: deptAssign } = await supabase
      .from('organization_member_departments').select('user_id, department')
      .eq('organization_id', organizationId);
    const deptMap = new Map<string, string[]>();
    (deptAssign || []).forEach((r: any) => {
      if (!deptMap.has(r.user_id)) deptMap.set(r.user_id, []);
      deptMap.get(r.user_id)!.push(r.department);
    });

    const now = new Date();
    const outEvents = events.map((e: any) => {
      const day = (e.event_date || '').substring(0, 10);
      const endIso = `${day}T${e.end_time || '23:59:59'}+09:00`;
      return {
        id: e.id,
        title: e.title || '',
        eventDate: day,
        startTime: e.start_time || '',
        endTime: e.end_time || '',
        ended: !!day && new Date(endIso) < now,
        participantCount: participantCountByEvent.get(e.id) || 0,
      };
    });

    const members = (memberRows || []).map((m: any) => {
      const u = userMap.get(m.user_id);
      if (!u) return null; // auth から消えたユーザーは除外（既存挙動に合わせる）
      const meta = u.user_metadata || {};
      const myParts = participantsByUser.get(m.user_id) || new Set<string>();
      const myAtt = attendedByUser.get(m.user_id) || new Set<string>();
      const myHope = hopefulsByUser.get(m.user_id) || new Set<string>();
      const cells: Record<string, string> = {};
      myParts.forEach((eid) => { cells[eid] = myAtt.has(eid) ? 'attended' : 'absent'; });
      // 担当者でない参加希望は 'hopeful'
      myHope.forEach((eid) => { if (!cells[eid]) cells[eid] = 'hopeful'; });
      return {
        id: m.user_id,
        name: meta.name || u.email || 'Unknown',
        email: u.email || '',
        role: m.role,
        position: m.position || '',
        grade: meta.grade || '',
        faculty: meta.faculty || '',
        academicDepartment: meta.department || '',
        course: meta.course || '',
        livingSituation: meta.livingSituation || '',
        departments: deptMap.get(m.user_id) || [],
        cells,
      };
    }).filter(Boolean);

    members.sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), 'ja'));

    return c.json({ success: true, events: outEvents, members, departments });
  } catch (error: any) {
    console.error('Attendance matrix error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 全メンバーを参加者として一括登録
app.post("/make-server-04680042/events/:organizationId/:eventId/participants/all", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 団体メンバーチェック（必要権限の確認）
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 団体の全メンバー取得
    const { data: allMembers } = await supabase
      .from('organization_members').select('user_id').eq('organization_id', organizationId);
    const memberIds = (allMembers || []).map((m: any) => m.user_id);

    if (memberIds.length === 0) return c.json({ success: true, added: 0 });

    // 既存参加者を取得して、未追加分のみinsert
    const { data: existing } = await supabase
      .from('event_participants').select('user_id').eq('event_id', eventId);
    const existingSet = new Set((existing || []).map((p: any) => p.user_id));
    const toAdd = memberIds.filter((id: string) => !existingSet.has(id))
      .map((id: string) => ({ event_id: eventId, user_id: id }));

    if (toAdd.length > 0) {
      const { error: insertError } = await supabase.from('event_participants').insert(toAdd);
      if (insertError) {
        console.error('Add all participants error:', insertError);
        return c.json({ error: '一括追加に失敗しました' }, 500);
      }
    }

    return c.json({ success: true, added: toAdd.length });
  } catch (error) {
    console.error('Add all participants error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

app.get("/make-server-04680042/events/:organizationId/:eventId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const eventId = c.req.param('eventId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comments, error: commentsError } = await supabase
      .from('event_comments')
      .select('*')
      .eq('event_id', eventId)
      .order('created_at', { ascending: true });

    if (commentsError) {
      console.error('Comments fetch error:', commentsError);
      return c.json({ error: 'コメントの取得に失敗しました' }, 500);
    }

    const commentsWithUser = await Promise.all(
      (comments || []).map(async (comment: { id: string; user_id: string; content: string; created_at: string }) => {
        const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
        return {
          ...comment,
          userName: userData?.user?.user_metadata?.name || 'Unknown',
          isOwn: comment.user_id === user.id,
        };
      })
    );

    return c.json({
      success: true,
      comments: commentsWithUser,
    });

  } catch (error) {
    console.error('Get comments error:', error);
    return c.json({ error: `コメント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// コメント追加エンドポイント
app.post("/make-server-04680042/events/:organizationId/:eventId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const eventId = c.req.param('eventId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント作成
    const { data: comment, error: commentError } = await supabase
      .from('event_comments')
      .insert({
        event_id: eventId,
        user_id: user.id,
        content: content.trim(),
      })
      .select()
      .single();

    if (commentError) {
      console.error('Comment creation error:', commentError);
      return c.json({ error: 'コメントの追加に失敗しました' }, 500);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase.auth.admin.getUserById(user.id);

    console.log('Comment added:', comment.id);

    return c.json({
      success: true,
      message: 'コメントを追加しました',
      comment: {
        ...comment,
        userName: userData?.user?.user_metadata?.name || 'Unknown',
        isOwn: true,
      },
    });

  } catch (error) {
    console.error('Add comment error:', error);
    return c.json({ error: `コメント追加中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// コメント編集エンドポイント
app.put("/make-server-04680042/events/:organizationId/:eventId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const commentId = c.req.param('commentId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comment, error: commentError } = await supabase
      .from('event_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 編集権限チェック（自分のコメントのみ）
    if (comment.user_id !== user.id) {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    // コメント更新
    const { error: updateError } = await supabase
      .from('event_comments')
      .update({
        content: content.trim(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', commentId);

    if (updateError) {
      console.error('Comment update error:', updateError);
      return c.json({ error: 'コメントの更新に失敗しました' }, 500);
    }

    console.log('Comment updated:', commentId);

    return c.json({
      success: true,
      message: 'コメントを更新しました',
    });

  } catch (error) {
    console.error('Update comment error:', error);
    return c.json({ error: `コメント更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// コメント削除エンドポイント
app.delete("/make-server-04680042/events/:organizationId/:eventId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    const commentId = c.req.param('commentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comment, error: commentError } = await supabase
      .from('event_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // イベント取得
    const { data: event } = await supabase
      .from('events')
      .select('organization_id')
      .eq('id', eventId)
      .single();

    // 削除権限チェック（自分のコメントまたは団体管理者）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', event?.organization_id || organizationId)
      .single();

    if (comment.user_id !== user.id && membership?.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // コメント削除
    const { error: deleteError } = await supabase
      .from('event_comments')
      .delete()
      .eq('id', commentId);

    if (deleteError) {
      console.error('Comment delete error:', deleteError);
      return c.json({ error: 'コメントの削除に失敗しました' }, 500);
    }

    console.log('Comment deleted:', commentId);

    return c.json({
      success: true,
      message: 'コメントを削除しました',
    });

  } catch (error) {
    console.error('Delete comment error:', error);
    return c.json({ error: `コメント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// イベント ↔ 議事録 紐付けAPI
// =====================================================

// 紐付け済み議事録一覧取得（署名URL付き）
app.get("/make-server-04680042/events/:organizationId/:eventId/linked-minutes", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: links, error: linkErr } = await supabase
      .from('event_minute_links')
      .select('id, minute_id, meeting_minutes(id, title, meeting_date, department, pdf_path, external_url, is_external)')
      .eq('event_id', eventId)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (linkErr) return c.json({ error: linkErr.message }, 500);

    const rows = (links || []).map((row: any) => {
      const m = row.meeting_minutes || {};
      return {
        linkId: row.id,
        minuteId: m.id,
        title: m.title,
        meeting_date: m.meeting_date,
        department: m.department,
        pdf_path: m.pdf_path || null,
        external_url: m.external_url || null,
        is_external: m.is_external || false,
        pdf_url: null as string | null,
      };
    });

    // PDF署名URL一括生成
    const paths = rows.filter(r => r.pdf_path).map(r => r.pdf_path!);
    if (paths.length > 0) {
      const { data: signed } = await supabase.storage.from('meeting-minutes').createSignedUrls(paths, 3600);
      const urlMap = new Map((signed || []).map((s: any) => [s.path || '', s.signedUrl]));
      rows.forEach(r => { if (r.pdf_path) r.pdf_url = urlMap.get(r.pdf_path) || null; });
    }

    return c.json({ success: true, linkedMinutes: rows });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// 議事録を紐付け
app.post("/make-server-04680042/events/:organizationId/:eventId/linked-minutes", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { minuteId } = await c.req.json();
    if (!minuteId) return c.json({ error: 'minuteId が必要です' }, 400);

    // 議事録が同じ団体のものか確認
    const { data: minute } = await supabase
      .from('meeting_minutes').select('id').eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
    if (!minute) return c.json({ error: '議事録が見つかりません' }, 404);

    const { error: insertErr } = await supabase
      .from('event_minute_links')
      .insert({ event_id: eventId, minute_id: minuteId, organization_id: organizationId });

    if (insertErr) {
      if (insertErr.code === '23505') return c.json({ error: 'すでに登録済みです' }, 409);
      return c.json({ error: insertErr.message }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// 紐付け解除
app.delete("/make-server-04680042/events/:organizationId/:eventId/linked-minutes/:minuteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    const minuteId = c.req.param('minuteId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    await supabase
      .from('event_minute_links')
      .delete()
      .eq('event_id', eventId)
      .eq('minute_id', minuteId)
      .eq('organization_id', organizationId);

    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// =====================================================
// プロジェクト（案件）API
// =====================================================

// 案件へのアクセス権
//  - 'owner-org': パスの団体が案件の所属団体 (projects.organization_id) で、そのメンバー。案件・タスクのすべての操作ができる
//  - 'cross-org': パスの団体のメンバーで、案件が GET /projects/:organizationId の「他団体プロジェクト」として
//                 パスの団体に表示されるもの。閲覧・タスク/サブタスクの完了切り替え・コメントのみできる
// (パスの団体と案件の団体が食い違う 'owner-org' は認めない。タスク追加時の todos.organization_id や通知の団体に
//  パスの団体が使われるため、無関係な団体のカレンダー・通知にタスクを差し込めないように)
type ProjectAccessLevel = 'owner-org' | 'cross-org';

// 案件を読み込み、呼び出し元のアクセス権と案件を返す。案件が無い・アクセス権が無い・判定に失敗した場合は null (= 拒否)。
// 'cross-org' の判定は GET /projects/:organizationId の他団体プロジェクトと同じルール:
//   担当者 A について 1) A がパスの団体のメンバー 2) A が案件の団体のメンバーではない
//   3) 案件の団体の接続済み団体一覧 (org_connections) を順に見て、A が所属する最初の団体がパスの団体
//   を満たす A が 1 人でもいれば、パスの団体に表示される
async function getProjectAccess(
  supabase: any,
  userId: string,
  pathOrgId: string,
  projectId: string,
): Promise<{ level: ProjectAccessLevel; project: { id: string; organization_id: string; title: string } } | null> {
  try {
    if (!userId || !pathOrgId || !projectId) return null;
    const { data: project, error: projectError } = await supabase
      .from('projects')
      .select('id, organization_id, title')
      .eq('id', projectId)
      .maybeSingle();
    if (projectError || !project) return null;

    // パスの団体の案件: その団体のメンバーなら 'owner-org'
    if (project.organization_id === pathOrgId) {
      return (await getOrgMemberRole(supabase, userId, pathOrgId)) ? { level: 'owner-org', project } : null;
    }
    // 他団体の案件: パスの団体のメンバーにしか見えない
    if (!(await getOrgMemberRole(supabase, userId, pathOrgId))) return null;

    const assigneeRows = await selectRowsIn(supabase, 'project_assignees', 'user_id', 'project_id', [projectId]);
    const assigneeIds = [...new Set((assigneeRows as Array<{ user_id: string }>).map((r) => r.user_id))];
    if (assigneeIds.length === 0) return null;
    const [membershipRows, connectionsValue] = await Promise.all([
      selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', assigneeIds),
      kv.get(`org_connections:${project.organization_id}`),
    ]);
    const connections: string[] = Array.isArray(connectionsValue) ? connectionsValue : [];
    const orgsByUser = new Map<string, Set<string>>();
    for (const m of membershipRows as Array<{ user_id: string; organization_id: string }>) {
      if (!orgsByUser.has(m.user_id)) orgsByUser.set(m.user_id, new Set());
      orgsByUser.get(m.user_id)!.add(m.organization_id);
    }
    for (const assigneeId of assigneeIds) {
      const userOrgs = orgsByUser.get(assigneeId) || new Set<string>();
      if (!userOrgs.has(pathOrgId)) continue;
      // 案件の団体のメンバー (内部の担当者) は他団体への橋渡しにならない
      if (userOrgs.has(project.organization_id)) continue;
      const primaryViaOrg = connections.find((orgId) => userOrgs.has(orgId));
      if (primaryViaOrg === pathOrgId) {
        return { level: 'cross-org', project };
      }
    }
    return null;
  } catch (error) {
    console.error('getProjectAccess error:', error);
    return null;
  }
}

// サブタスク・編集履歴の親 todo へのアクセス権。
// 案件タスクに紐づく todo は getProjectAccess と同じ判定、案件に紐づかない todo は
// todo の団体がパスの団体と一致し、そのメンバーであれば 'owner-org'。判定に失敗した場合は null (= 拒否)。
async function getTodoAccess(
  supabase: any,
  userId: string,
  pathOrgId: string,
  todoId: string,
): Promise<ProjectAccessLevel | null> {
  try {
    if (!userId || !pathOrgId || !todoId) return null;
    const { data: taskRows, error: taskError } = await supabase
      .from('project_tasks')
      .select('project_id')
      .eq('todo_id', todoId)
      .limit(1);
    if (taskError) return null;
    if (taskRows && taskRows.length > 0) {
      const access = await getProjectAccess(supabase, userId, pathOrgId, taskRows[0].project_id);
      return access?.level ?? null;
    }
    const { data: todo, error: todoError } = await supabase
      .from('todos')
      .select('organization_id')
      .eq('id', todoId)
      .maybeSingle();
    if (todoError || !todo || todo.organization_id !== pathOrgId) return null;
    return (await getOrgMemberRole(supabase, userId, pathOrgId)) ? 'owner-org' : null;
  } catch (error) {
    console.error('getTodoAccess error:', error);
    return null;
  }
}

// 案件・タスクの担当者に指定できないユーザー ID を返す (任意のユーザーへ担当通知を送ったり、
// 無関係な団体に案件を表示させたりできないように)。
// 指定できるのは 案件の団体のメンバー と その接続済み団体 (org_connections) のメンバー
// (= 担当者選択の「自団体」「他団体」に出るメンバー)。keepIds (既に担当者のユーザー) は退会などで
// 条件を満たさなくなっていてもそのまま残せる。取得に失敗した場合は例外にする。
async function findInvalidAssigneeIds(
  supabase: any,
  projectOrgId: string,
  assigneeIds: unknown[],
  keepIds: string[] = [],
): Promise<unknown[]> {
  const keep = new Set(keepIds);
  const invalid: unknown[] = assigneeIds.filter((id) => typeof id !== 'string' || !id);
  const candidates = [...new Set(assigneeIds.filter((id): id is string => typeof id === 'string' && !!id && !keep.has(id)))];
  if (candidates.length === 0) return invalid;
  const connectionsValue = await kv.get(`org_connections:${projectOrgId}`);
  const allowedOrgIds = new Set<string>([projectOrgId, ...(Array.isArray(connectionsValue) ? connectionsValue : [])]);
  const rows = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', candidates);
  const allowedUserIds = new Set(
    (rows as Array<{ user_id: string; organization_id: string }>)
      .filter((r) => allowedOrgIds.has(r.organization_id))
      .map((r) => r.user_id),
  );
  return [...invalid, ...candidates.filter((id) => !allowedUserIds.has(id))];
}

// カレンダーの締切表示用・軽量タスク取得
// 通常の /projects/ はクロス団体プロジェクト探索・involved_orgs計算・
// 全ユーザーの取得など重い処理を含むため、カレンダーの締切表示には
// 締切のあるプロジェクトタスクのみを最小クエリで返すこの軽量版を使う。
app.get("/make-server-04680042/task-deadlines/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認（/projects/ と同じ認可ルール）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();
    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // プロジェクト（id, title）を取得
    const { data: projects } = await supabase
      .from('projects')
      .select('id, title')
      .eq('organization_id', organizationId);
    const projectIds = (projects || []).map((p: { id: string }) => p.id);
    if (projectIds.length === 0) {
      return c.json({ success: true, tasks: [] });
    }
    const projectTitleMap = new Map<string, string>(
      (projects || []).map((p: { id: string; title: string }) => [p.id, p.title])
    );

    // 締切のあるタスクのみまとめて取得
    const { data: tasks } = await supabase
      .from('project_tasks')
      .select('id, title, due_date, completed, description, project_id')
      .in('project_id', projectIds)
      .not('due_date', 'is', null)
      .order('due_date', { ascending: true });
    const taskList = (tasks || []) as Array<{ id: string; title: string; due_date: string; completed: boolean; description: string; project_id: string }>;
    if (taskList.length === 0) {
      return c.json({ success: true, tasks: [] });
    }

    // タスク担当者をまとめて取得
    const taskIds = taskList.map((t) => t.id);
    const { data: taskAssigneeRows } = await supabase
      .from('task_assignees')
      .select('task_id, user_id')
      .in('task_id', taskIds);

    // 担当者名を public_user_profiles から一括解決
    const assigneeUserIds = [...new Set((taskAssigneeRows || []).map((r: { user_id: string }) => r.user_id))];
    const nameMap = new Map<string, string>();
    if (assigneeUserIds.length > 0) {
      const { data: profiles } = await supabase
        .from('public_user_profiles')
        .select('id, name')
        .in('id', assigneeUserIds);
      for (const p of (profiles || []) as Array<{ id: string; name: string }>) {
        nameMap.set(p.id, p.name || 'Unknown');
      }
    }
    const assigneesByTask = new Map<string, { id: string; name: string }[]>();
    for (const r of (taskAssigneeRows || []) as Array<{ task_id: string; user_id: string }>) {
      const arr = assigneesByTask.get(r.task_id) || [];
      arr.push({ id: r.user_id, name: nameMap.get(r.user_id) || 'Unknown' });
      assigneesByTask.set(r.task_id, arr);
    }

    const result = taskList.map((t) => ({
      id: t.id,
      title: t.title,
      due_date: t.due_date,
      completed: t.completed,
      description: t.description,
      projectId: t.project_id,
      projectName: projectTitleMap.get(t.project_id) || '',
      assignees: assigneesByTask.get(t.id) || [],
    }));

    return c.json({ success: true, tasks: result });
  } catch (error) {
    console.error('Task deadlines error:', error);
    return c.json({ error: `タスク締切の取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 単一タスクの詳細を即時取得（カレンダー等からの遷移用）
// 重い /projects/（全件取得）を待たずにタスク詳細を開けるようにする軽量版。
app.get("/make-server-04680042/project-task/:organizationId/:taskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const taskId = c.req.param('taskId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();
    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // タスク取得
    const { data: task } = await supabase
      .from('project_tasks')
      .select('id, todo_id, title, description, completed, due_date, location, created_by, project_id')
      .eq('id', taskId)
      .single();
    if (!task) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }

    // 所属プロジェクト取得＋団体チェック（認可: 他団体のタスクを覗けないように）
    const { data: project } = await supabase
      .from('projects')
      .select('id, title, organization_id')
      .eq('id', task.project_id)
      .single();
    if (!project || project.organization_id !== organizationId) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // 担当者取得
    const { data: taskAssignees } = await supabase
      .from('task_assignees')
      .select('user_id')
      .eq('task_id', taskId);
    const assigneeIds = (taskAssignees || []).map((a: { user_id: string }) => a.user_id);

    // 担当者＋作成者の名前を public_user_profiles から一括解決
    const userIds = [...new Set([...assigneeIds, task.created_by].filter(Boolean))];
    const nameMap = new Map<string, string>();
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from('public_user_profiles')
        .select('id, name')
        .in('id', userIds);
      for (const p of (profiles || []) as Array<{ id: string; name: string }>) {
        nameMap.set(p.id, p.name || 'Unknown');
      }
    }

    return c.json({
      success: true,
      task: {
        id: task.id,
        todo_id: task.todo_id,
        title: task.title,
        description: task.description || '',
        completed: task.completed,
        due_date: task.due_date,
        location: task.location || '',
        created_by: task.created_by,
        createdByName: nameMap.get(task.created_by) || 'Unknown',
        assignees: assigneeIds.map((id) => ({ id, name: nameMap.get(id) || 'Unknown' })),
      },
      project: { id: project.id, title: project.title },
    });
  } catch (error) {
    console.error('Project task detail error:', error);
    return c.json({ error: `タスク取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロジェクト一覧取得
app.get("/make-server-04680042/projects/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const status = c.req.query('status');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // プロジェクト取得
    let query = supabase
      .from('projects')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (status && status !== 'all') {
      query = query.eq('status', status);
    }

    const { data: projects, error: projectsError } = await query;

    if (projectsError) {
      console.error('Projects fetch error:', projectsError);
      return c.json({ error: 'プロジェクトの取得に失敗しました' }, 500);
    }

    // 担当者・作成者の名前は、必要なユーザーだけ public_user_profiles から引く
    // (以前は listUsers で全ユーザーを Auth サーバーから取得していた)
    const userNameMap = new Map<string, string>();
    const loadNames = async (ids: (string | null | undefined)[]) => {
      const missing = ids.filter((id) => id && !userNameMap.has(id as string));
      const profiles = await fetchProfilesMap(supabase, missing);
      for (const [id, profile] of profiles) userNameMap.set(id, profile.user_metadata?.name || 'Unknown');
    };
    const getName = (id: string) => userNameMap.get(id) || 'Unknown';

    // 各プロジェクトの担当者・タスク・タスク担当者をまとめて取得（N+1を回避）
    // (selectRowsIn は 1000 行を超えても欠けず、プロジェクト・タスクが多くても URL が長くなりすぎない)
    const ownProjectIds = (projects || []).map((p: { id: string }) => p.id);
    const [ownProjAssigneeRows, ownTaskRows] = await Promise.all([
      selectRowsIn(supabase, 'project_assignees', 'project_id, user_id', 'project_id', ownProjectIds),
      selectRowsIn(supabase, 'project_tasks', '*', 'project_id', ownProjectIds, (q) => q.order('created_at', { ascending: true })),
    ]) as [Array<{ project_id: string; user_id: string }>, Array<{ id: string; project_id: string; created_by: string; completed: boolean }>];
    const ownTaskIds = ownTaskRows.map((t) => t.id);
    const ownTaskAssigneeRows = await selectRowsIn(supabase, 'task_assignees', 'task_id, user_id', 'task_id', ownTaskIds);
    await loadNames([
      ...(projects || []).map((p: { created_by: string }) => p.created_by),
      ...ownProjAssigneeRows.map((r) => r.user_id),
      ...ownTaskRows.map((t) => t.created_by),
      ...ownTaskAssigneeRows.map((r: { user_id: string }) => r.user_id),
    ]);

    // project_id / task_id ごとに担当者をグループ化
    const projAssigneeMap = new Map<string, string[]>();
    for (const r of ownProjAssigneeRows) {
      const arr = projAssigneeMap.get(r.project_id) || [];
      arr.push(r.user_id);
      projAssigneeMap.set(r.project_id, arr);
    }
    const taskAssigneeMap = new Map<string, string[]>();
    for (const r of (ownTaskAssigneeRows || []) as Array<{ task_id: string; user_id: string }>) {
      const arr = taskAssigneeMap.get(r.task_id) || [];
      arr.push(r.user_id);
      taskAssigneeMap.set(r.task_id, arr);
    }
    const tasksByProject = new Map<string, any[]>();
    for (const t of ownTaskRows) {
      const arr = tasksByProject.get(t.project_id) || [];
      arr.push(t);
      tasksByProject.set(t.project_id, arr);
    }

    const projectsWithDetails = (projects || []).map((project: { id: string; created_by: string }) => {
      const assigneeDetails = (projAssigneeMap.get(project.id) || []).map((uid) => ({ id: uid, name: getName(uid) }));

      const tasksWithAssignees = (tasksByProject.get(project.id) || []).map((task: { id: string; created_by: string }) => ({
        ...task,
        assignees: (taskAssigneeMap.get(task.id) || []).map((uid) => ({ id: uid, name: getName(uid) })),
        createdByName: getName(task.created_by),
      }));

      // 進捗を計算
      const completedTasks = tasksWithAssignees.filter((t: { completed: boolean }) => t.completed).length;
      const progress = tasksWithAssignees.length > 0
        ? Math.round((completedTasks / tasksWithAssignees.length) * 100)
        : 0;

      return {
        ...project,
        assignees: assigneeDetails,
        tasks: tasksWithAssignees,
        progress,
        createdByName: getName(project.created_by),
      };
    });

    // 他団体プロジェクト（接続済み団体のメンバーが担当者として含まれているもの）を取得
    // ルール: 別団体 X のプロジェクトが現団体 Y に表示されるのは、
    //   担当者 A について以下が成立する場合のみ:
    //     1) A が Y のメンバー
    //     2) A が X のメンバーではない (= 真の cross-org assignee)
    //     3) X の接続済み団体一覧 (org_connections:X) を順に見て、A が
    //        所属している最初の org が Y である (= A の primary via_org が Y)
    // (3) の条件により、A が複数の他団体に所属していても、その中の最初の
    // 接続団体だけにプロジェクトが表示される。例: 学友会(X)→[KPAL,藤龍祭]
    //   と接続、B が KPAL+藤龍祭 所属 → primary via_org = KPAL となり、
    //   学友会 と KPAL に表示、藤龍祭 には非表示。
    let crossOrgProjects: any[] = [];
    try {
      // 1) 現在の団体 (Y) のメンバーIDを取得
      const { data: orgMembers } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId);
      const orgMemberIds = (orgMembers || []).map((m: { user_id: string }) => m.user_id);

      // 2) 現在 org のメンバーがアサインされているプロジェクト assignment を全部取得
      const { data: orgAssignments } = orgMemberIds.length > 0
        ? await supabase
            .from('project_assignees')
            .select('project_id, user_id')
            .in('user_id', orgMemberIds)
        : { data: [] };

      if (orgAssignments && orgAssignments.length > 0) {
        const candidateProjectIds = [...new Set((orgAssignments as Array<{ project_id: string }>).map(a => a.project_id))];
        const ownProjectIds = (projects || []).map((p: { id: string }) => p.id);
        const candidateExtIds = candidateProjectIds.filter((id: string) => !ownProjectIds.includes(id));

        let crossOrgProjectIds: string[] = [];
        if (candidateExtIds.length > 0) {
          // 3) 候補プロジェクトの source organization_id を取得
          const { data: candidateProjects } = await supabase
            .from('projects')
            .select('id, organization_id')
            .in('id', candidateExtIds);
          const projectSourceMap = new Map<string, string>(
            (candidateProjects || []).map((p: { id: string; organization_id: string }) => [p.id, p.organization_id])
          );

          // 4) 候補の source org の (a) members と (b) connections を取得
          const sourceOrgIds = [...new Set([...projectSourceMap.values()])];
          const { data: allSourceMembers } = sourceOrgIds.length > 0
            ? await supabase
                .from('organization_members')
                .select('organization_id, user_id')
                .in('organization_id', sourceOrgIds)
            : { data: [] };
          const sourceMemberMap = new Map<string, Set<string>>();
          for (const m of (allSourceMembers || []) as Array<{ organization_id: string; user_id: string }>) {
            if (!sourceMemberMap.has(m.organization_id)) sourceMemberMap.set(m.organization_id, new Set());
            sourceMemberMap.get(m.organization_id)!.add(m.user_id);
          }

          // source org の connections を KV から取得
          const sourceConnectionsMap = new Map<string, string[]>();
          let sourceConnectionValues = new Map<string, any>();
          try {
            sourceConnectionValues = await kvGetMany(supabase, sourceOrgIds.map((sid) => `org_connections:${sid}`));
          } catch (e) {
            console.error('Source org connections fetch error:', e);
          }
          for (const sid of sourceOrgIds) {
            const conns = sourceConnectionValues.get(`org_connections:${sid}`);
            sourceConnectionsMap.set(sid, Array.isArray(conns) ? conns : []);
          }

          // 5) 候補 assignee 全員の所属 orgs 一覧を取得
          const candidateUserIds = [...new Set((orgAssignments as Array<{ user_id: string }>).map(a => a.user_id))];
          const { data: userOrgsList } = candidateUserIds.length > 0
            ? await supabase
                .from('organization_members')
                .select('user_id, organization_id')
                .in('user_id', candidateUserIds)
            : { data: [] };
          const userOrgsMap = new Map<string, Set<string>>();
          for (const u of (userOrgsList || []) as Array<{ user_id: string; organization_id: string }>) {
            if (!userOrgsMap.has(u.user_id)) userOrgsMap.set(u.user_id, new Set());
            userOrgsMap.get(u.user_id)!.add(u.organization_id);
          }

          // 6) 各候補プロジェクトについて、primary via_org == Y となる assignee を探す
          for (const projId of candidateExtIds) {
            const sourceOrgId = projectSourceMap.get(projId);
            if (!sourceOrgId) continue;
            const sourceMembers = sourceMemberMap.get(sourceOrgId) || new Set();
            const connections = sourceConnectionsMap.get(sourceOrgId) || [];
            const assigneesInY = (orgAssignments as Array<{ project_id: string; user_id: string }>)
              .filter(a => a.project_id === projId)
              .map(a => a.user_id);

            let visibleInY = false;
            for (const userId of assigneesInY) {
              // source 兼 Y のメンバー (内部 assignee) は cross-org bridge にならない
              if (sourceMembers.has(userId)) continue;
              // この assignee の所属 orgs
              const userOrgs = userOrgsMap.get(userId) || new Set();
              // source の connections 順に走査して、最初に user 所属の org を取得 = primary via_org
              const primaryViaOrg = connections.find(c => userOrgs.has(c));
              if (primaryViaOrg === organizationId) {
                visibleInY = true;
                break;
              }
            }
            if (visibleInY) crossOrgProjectIds.push(projId);
          }
        }

        if (crossOrgProjectIds.length > 0) {
          const { data: crossProjects } = await supabase
            .from('projects')
            .select('*')
            .in('id', crossOrgProjectIds)
            .order('created_at', { ascending: false });

          if (crossProjects && crossProjects.length > 0) {
            // 他団体名を取得するためorg IDをまとめる
            const orgIds = [...new Set(crossProjects.map((p: { organization_id: string }) => p.organization_id))];
            // 他団体名・担当者・タスクを、プロジェクト数やタスク数に関係なく数往復でまとめて取得する
            // (以前はプロジェクトごと・タスクごとに問い合わせていた)
            const crossProjectIds = crossProjects.map((p: { id: string }) => p.id);
            // 団体名が引けなくても団体名なし ('Unknown') 扱いで続ける
            const [orgNames, crossAssigneeRows, crossTaskRows] = await Promise.all([
              fetchOrganizationNames(supabase, orgIds).catch((orgError) => {
                console.error('Cross-org organization names fetch error:', orgError);
                return new Map<string, string>();
              }),
              selectRowsIn(supabase, 'project_assignees', 'project_id, user_id', 'project_id', crossProjectIds),
              selectRowsIn(supabase, 'project_tasks', '*', 'project_id', crossProjectIds, (q) => q.order('created_at', { ascending: true })),
            ]);
            const crossTaskAssigneeRows = await selectRowsIn(
              supabase, 'task_assignees', 'task_id, user_id', 'task_id', crossTaskRows.map((t: { id: string }) => t.id),
            );
            await loadNames([
              ...crossProjects.map((p: { created_by: string }) => p.created_by),
              ...crossAssigneeRows.map((r: { user_id: string }) => r.user_id),
              ...crossTaskRows.map((t: { created_by: string }) => t.created_by),
              ...crossTaskAssigneeRows.map((r: { user_id: string }) => r.user_id),
            ]);

            const crossAssigneesByProject = groupRowsBy(crossAssigneeRows, 'project_id');
            const crossTasksByProject = groupRowsBy(crossTaskRows, 'project_id');
            const crossTaskAssigneesByTask = groupRowsBy(crossTaskAssigneeRows, 'task_id');

            crossOrgProjects = crossProjects.map((project: { id: string; created_by: string; organization_id: string }) => {
              const assigneeDetails = (crossAssigneesByProject.get(project.id) || []).map((a: { user_id: string }) => ({
                id: a.user_id,
                name: getName(a.user_id),
              }));

              const tasksWithAssignees = (crossTasksByProject.get(project.id) || []).map((task: { id: string; created_by: string }) => {
                const taskAssigneeDetails = (crossTaskAssigneesByTask.get(task.id) || []).map((ta: { user_id: string }) => ({
                  id: ta.user_id,
                  name: getName(ta.user_id),
                }));
                return { ...task, assignees: taskAssigneeDetails, createdByName: getName(task.created_by) };
              });

              const completedTasks = tasksWithAssignees.filter((t: { completed: boolean }) => t.completed).length;
              const progress = tasksWithAssignees.length > 0 ? Math.round((completedTasks / tasksWithAssignees.length) * 100) : 0;

              return {
                ...project,
                assignees: assigneeDetails,
                tasks: tasksWithAssignees,
                progress,
                createdByName: getName(project.created_by),
                source_organization_id: project.organization_id,
                source_organization_name: orgNames.get(project.organization_id) || 'Unknown',
              };
            });
          }
        }
      }
    } catch (crossOrgError) {
      console.error('Cross-org projects fetch error:', crossOrgError);
    }

    // 各プロジェクトの「関係している団体一覧 (involved_orgs)」を計算
    // = source org + 各 external assignee の primary via_org の集合
    // フロントは現在 view org を除外して "他団体名" として表示する
    const allProjectsForOrgs = [...projectsWithDetails, ...crossOrgProjects];
    try {
      // 必要なソース org / ユーザー ID を集計
      const allSourceOrgIds = new Set<string>();
      const allUserIds = new Set<string>();
      for (const p of allProjectsForOrgs) {
        if (p.organization_id) allSourceOrgIds.add(p.organization_id);
        for (const a of p.assignees || []) allUserIds.add(a.id);
      }

      // 各 source org の connections と members
      const conns: Record<string, string[]> = {};
      let connectionValues = new Map<string, any>();
      try {
        connectionValues = await kvGetMany(supabase, [...allSourceOrgIds].map((sid) => `org_connections:${sid}`));
      } catch (e) {
        console.error('Involved orgs connections fetch error:', e);
      }
      for (const sid of allSourceOrgIds) {
        const arr = connectionValues.get(`org_connections:${sid}`);
        conns[sid] = Array.isArray(arr) ? arr : [];
      }
      const sourceMembersByOrg: Record<string, Set<string>> = {};
      if (allSourceOrgIds.size > 0) {
        const { data: srcMembers } = await supabase
          .from('organization_members')
          .select('organization_id, user_id')
          .in('organization_id', [...allSourceOrgIds]);
        for (const m of (srcMembers || []) as Array<{ organization_id: string; user_id: string }>) {
          if (!sourceMembersByOrg[m.organization_id]) sourceMembersByOrg[m.organization_id] = new Set();
          sourceMembersByOrg[m.organization_id].add(m.user_id);
        }
      }
      // 各 user の orgs
      const userOrgs: Record<string, Set<string>> = {};
      if (allUserIds.size > 0) {
        const { data: userMems } = await supabase
          .from('organization_members')
          .select('user_id, organization_id')
          .in('user_id', [...allUserIds]);
        for (const u of (userMems || []) as Array<{ user_id: string; organization_id: string }>) {
          if (!userOrgs[u.user_id]) userOrgs[u.user_id] = new Set();
          userOrgs[u.user_id].add(u.organization_id);
        }
      }
      // 必要な org の name
      const involvedOrgIdSet = new Set<string>();
      for (const p of allProjectsForOrgs) {
        if (p.organization_id) involvedOrgIdSet.add(p.organization_id);
        const sourceMembers = sourceMembersByOrg[p.organization_id] || new Set();
        const sourceConns = conns[p.organization_id] || [];
        for (const a of p.assignees || []) {
          if (sourceMembers.has(a.id)) continue;
          const uOrgs = userOrgs[a.id] || new Set();
          const primary = sourceConns.find(c => uOrgs.has(c));
          if (primary) involvedOrgIdSet.add(primary);
        }
      }
      // 団体名が引けなくても '他団体' 表示で続ける
      const orgNameMap = await fetchOrganizationNames(supabase, [...involvedOrgIdSet]).catch((orgError) => {
        console.error('Involved organization names fetch error:', orgError);
        return new Map<string, string>();
      });

      // 各 project に involved_orgs を付与
      for (const p of allProjectsForOrgs) {
        const ids = new Set<string>();
        if (p.organization_id) ids.add(p.organization_id);
        const sourceMembers = sourceMembersByOrg[p.organization_id] || new Set();
        const sourceConns = conns[p.organization_id] || [];
        for (const a of p.assignees || []) {
          if (sourceMembers.has(a.id)) continue;
          const uOrgs = userOrgs[a.id] || new Set();
          const primary = sourceConns.find(c => uOrgs.has(c));
          if (primary) ids.add(primary);
        }
        (p as any).involved_orgs = [...ids].map(id => ({
          id,
          name: orgNameMap.get(id) || '他団体',
        }));
      }
    } catch (err) {
      console.error('Compute involved_orgs error:', err);
    }

    return c.json({
      success: true,
      projects: allProjectsForOrgs,
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get projects error:', error);
    return c.json({ error: `プロジェクト取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロジェクト作成
app.post("/make-server-04680042/projects/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { title, description, status, priority, startDate, dueDate, assigneeIds, department, departments, sendNotification } = await c.req.json();
    const shouldNotify = sendNotification !== false;
    // 担当部門（複数）。後方互換で単一 department も受け付ける
    const deptArray: string[] = Array.isArray(departments)
      ? departments.filter((d: any) => typeof d === 'string' && d)
      : (department ? [department] : []);

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title) {
      return c.json({ error: '案件名は必須です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 団体メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 担当者は団体のメンバーか接続済み団体のメンバーに限る (任意のユーザーへ通知を送れないように)
    if (assigneeIds != null && !Array.isArray(assigneeIds)) {
      return c.json({ error: '担当者の指定が不正です' }, 400);
    }
    if (assigneeIds && assigneeIds.length > 0) {
      const invalidAssigneeIds = await findInvalidAssigneeIds(supabase, organizationId, assigneeIds);
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    // プロジェクト作成
    const { data: project, error: projectError } = await supabase
      .from('projects')
      .insert({
        organization_id: organizationId,
        title,
        description: description || '',
        status: status || 'in-progress',
        priority: priority || 'medium',
        start_date: startDate || null,
        due_date: dueDate || null,
        departments: deptArray,
        department: deptArray[0] || null,
        created_by: user.id,
      })
      .select()
      .single();

    if (projectError) {
      console.error('Project creation error:', projectError);
      return c.json({ error: 'プロジェクトの作成に失敗しました' }, 500);
    }

    // 担当者追加
    if (assigneeIds && assigneeIds.length > 0) {
      const assigneeInserts = assigneeIds.map((userId: string) => ({
        project_id: project.id,
        user_id: userId,
      }));

      const { error: assigneeError } = await supabase
        .from('project_assignees')
        .insert(assigneeInserts);

      if (assigneeError) {
        console.error('Assignee insert error:', assigneeError);
      }

      // 担当者（自分以外）に通知を送信
      if (shouldNotify) {
        const creatorName = user.user_metadata?.name || user.email;
        for (const assigneeId of assigneeIds) {
          if (assigneeId !== user.id) {
            await createNotification(
              supabase,
              assigneeId,
              organizationId,
              'project_assigned',
              '案件の担当者に追加されました',
              `${creatorName}さんから案件「${title}」の担当者に追加されました`,
              user.id,
              creatorName,
              project.id,
              'projects'
            );
          }
        }
      }
    }

    console.log('Project created:', project.id);

    return c.json({
      success: true,
      message: 'プロジェクトを作成しました',
      project: project,
    });

  } catch (error) {
    console.error('Create project error:', error);
    return c.json({ error: `プロジェクト作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// Google Drive 連携 設定 / フォルダ管理エンドポイント
// =====================================================

// 団体の Drive 設定を取得
app.get("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const { data: settings } = await supabase
      .from('organization_drive_settings')
      .select('*')
      .eq('organization_id', organizationId)
      .maybeSingle();

    const sa = getGoogleServiceAccount();

    return c.json({
      success: true,
      settings: settings || null,
      // クライアント側の表示判定用
      serviceAccountConfigured: !!sa,
      serviceAccountEmail: sa?.client_email || null,
    });
  } catch (error: any) {
    console.error('Get drive settings error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 団体の Drive 設定を更新 (admin のみ)
// body: { rootFolderId }
app.post("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    const sa = getGoogleServiceAccount();
    if (!sa) {
      return c.json({ error: 'Google サービスアカウントが Edge Function に設定されていません (GOOGLE_SERVICE_ACCOUNT_JSON)' }, 500);
    }

    const body = await c.req.json().catch(() => ({}));
    const rootFolderId = (body.rootFolderId || '').toString().trim();
    if (!rootFolderId) {
      return c.json({ error: 'フォルダ ID が必要です' }, 400);
    }

    // 検証: フォルダ取得を試みる
    const folder = await getDriveFolder(rootFolderId);
    if ('error' in folder) {
      // SA がアクセスできるドライブ・フォルダを取得してヒントを返す
      let visibleHint = '';
      try {
        const visible = await listVisibleSharedDrives();
        if (visible.length > 0) {
          visibleHint = `\n\n現在このサービスアカウントから見えている共有ドライブ:\n` +
            visible.map(d => `  • ${d.name} (ID: ${d.id})`).join('\n');
        } else {
          visibleHint = '\n\n現在このサービスアカウントから見えている共有ドライブはありません。';
        }
      } catch { /* ignore */ }

      let hint: string;
      if (folder.status === 404) {
        hint = `指定された ID のフォルダが見つかりません。

考えられる原因:
  1. ID をコピーミスしている (Drive の URL の "/folders/" 以降が正しい ID)
  2. サービスアカウント "${sa.client_email}" が、このフォルダ (またはその親の共有ドライブ) のメンバーになっていない
  3. 直近で共有を追加した場合、反映に数分かかることがあります${visibleHint}`;
      } else if (folder.status === 403) {
        hint = `アクセス権がありません。
"${sa.client_email}" を該当フォルダ (または共有ドライブ全体) に「コンテンツ管理者」で共有してください。${visibleHint}`;
      } else {
        hint = `Drive API エラー (HTTP ${folder.status}):\n${folder.error}${visibleHint}`;
      }
      return c.json({ error: hint }, 400);
    }

    // upsert
    const { error: upsertErr } = await supabase
      .from('organization_drive_settings')
      .upsert({
        organization_id: organizationId,
        root_folder_id: folder.id,
        root_folder_name: folder.name,
        root_folder_url: folder.webViewLink,
        configured_by: user.id,
        updated_at: new Date().toISOString(),
      });
    if (upsertErr) {
      console.error('Upsert drive settings error:', upsertErr);
      return c.json({ error: '設定の保存に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      settings: {
        organization_id: organizationId,
        root_folder_id: folder.id,
        root_folder_name: folder.name,
        root_folder_url: folder.webViewLink,
      },
    });
  } catch (error: any) {
    console.error('Save drive settings error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 団体の Drive 設定を解除 (admin のみ。Drive 上のフォルダは削除しない)
app.delete("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }
    await supabase
      .from('organization_drive_settings')
      .delete()
      .eq('organization_id', organizationId);
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete drive settings error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// Drive フォルダの中身一覧
// クエリ: folderId (省略時は団体の rootFolderId)、pageToken (続きを取得)、search (フォルダ内検索)
app.get("/make-server-04680042/organizations/:organizationId/drive-list", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const { data: settings } = await supabase
      .from('organization_drive_settings')
      .select('root_folder_id')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!settings?.root_folder_id) {
      return c.json({ error: 'Drive 連携が設定されていません' }, 400);
    }

    const sa = getGoogleServiceAccount();
    if (!sa) {
      return c.json({ error: 'Google サービスアカウントが Edge Function に設定されていません' }, 500);
    }

    const folderId = c.req.query('folderId') || settings.root_folder_id;
    const pageToken = c.req.query('pageToken') || '';
    const search = (c.req.query('search') || '').trim();

    // クエリ式組み立て: 親フォルダ指定 + ゴミ箱除外 + 必要に応じて検索
    const safeFolderId = folderId.replace(/'/g, "\\'");
    let q = `'${safeFolderId}' in parents and trashed = false`;
    if (search) {
      const safeSearch = search.replace(/'/g, "\\'");
      q += ` and name contains '${safeSearch}'`;
    }

    const params = new URLSearchParams({
      q,
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      corpora: 'allDrives',
      fields: 'nextPageToken,files(id,name,mimeType,webViewLink,iconLink,thumbnailLink,modifiedTime,size,parents,driveId)',
      orderBy: 'folder,name',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await driveFetch(`/files?${params.toString()}`);
    if (!res.ok) {
      const text = await res.text();
      return c.json({ error: `Drive API エラー (${res.status}): ${text}` }, res.status === 403 ? 403 : 500);
    }
    const data = await res.json();
    return c.json({
      success: true,
      files: data.files || [],
      nextPageToken: data.nextPageToken || null,
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// Drive ファイルの実体を取得してそのまま転送 (画像プレビュー用プロキシ)
// - ユーザーが Google にログインしていなくても画像を見られるようにする
// - サイズが大きいファイル (動画など) は使わず、画像のみ想定
app.get("/make-server-04680042/organizations/:organizationId/drive-file-bytes/:fileId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const fileId = c.req.param('fileId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const sa = getGoogleServiceAccount();
    if (!sa) return c.json({ error: 'Google サービスアカウント未設定' }, 500);

    // alt=media でバイナリ取得
    const res = await driveFetch(`/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    if (!res.ok) {
      const text = await res.text();
      return c.json({ error: `Drive API エラー (${res.status}): ${text}` }, res.status === 403 ? 403 : 500);
    }
    // Edge Function はバイナリのまま中継できる
    const headers = new Headers();
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    headers.set('content-type', contentType);
    headers.set('cache-control', 'private, max-age=300');
    return new Response(res.body, { status: 200, headers });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// === ピン留め ===
// 一覧
app.get("/make-server-04680042/organizations/:organizationId/drive-pins", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const { data: pins } = await supabase
      .from('organization_drive_pins')
      .select('*')
      .eq('organization_id', organizationId)
      .order('pinned_at', { ascending: false });
    return c.json({ success: true, pins: pins || [] });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 追加 (body: { fileId, name, mimeType, webViewLink, iconLink? })
app.post("/make-server-04680042/organizations/:organizationId/drive-pins", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const fileId = (body.fileId || '').toString().trim();
    if (!fileId) return c.json({ error: 'fileId が必要です' }, 400);

    const { error: upsertErr, data: pin } = await supabase
      .from('organization_drive_pins')
      .upsert({
        organization_id: organizationId,
        drive_file_id: fileId,
        name: body.name || '',
        mime_type: body.mimeType || '',
        web_view_link: body.webViewLink || null,
        icon_link: body.iconLink || null,
        pinned_by: user.id,
        pinned_at: new Date().toISOString(),
      }, { onConflict: 'organization_id,drive_file_id' })
      .select()
      .single();
    if (upsertErr) {
      console.error('[Drive] pin upsert error:', upsertErr);
      return c.json({ error: 'ピン留めに失敗しました' }, 500);
    }
    return c.json({ success: true, pin });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 解除
app.delete("/make-server-04680042/organizations/:organizationId/drive-pins/:fileId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const fileId = c.req.param('fileId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    await supabase
      .from('organization_drive_pins')
      .delete()
      .eq('organization_id', organizationId)
      .eq('drive_file_id', fileId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// Drive へのファイルアップロード (Edge Function プロキシ経由)
// - クライアントから multipart/form-data でファイル本体を受け取り、
//   サービスアカウントで Drive multipart upload に転送する。
// - 直接ブラウザから Drive へ PUT する方式は CORS の壁で失敗しやすかったため、
//   サーバー経由で確実に動かす方式へ変更。
// - Supabase Edge Function のリクエストボディ上限の都合で 25MB 程度が現実的な上限。
//
// FormData fields:
//   file:           File 本体 (必須)
//   parentFolderId: 投稿先フォルダ (省略時は団体ルート)
app.post("/make-server-04680042/organizations/:organizationId/drive-upload", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const sa = getGoogleServiceAccount();
    if (!sa) return c.json({ error: 'Google サービスアカウント未設定' }, 500);

    const { data: settings } = await supabase
      .from('organization_drive_settings')
      .select('root_folder_id')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!settings?.root_folder_id) {
      return c.json({ error: 'Drive 連携が設定されていません' }, 400);
    }

    const formData = await c.req.formData();
    const file = formData.get('file') as File | null;
    const parentFolderId = (formData.get('parentFolderId') as string | null) || settings.root_folder_id;
    if (!file) {
      return c.json({ error: 'file が必要です' }, 400);
    }

    const token = await getGoogleAccessToken();
    if (!token) return c.json({ error: 'Drive 認証に失敗しました' }, 500);

    const fileBytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = file.type || 'application/octet-stream';
    const metadata = JSON.stringify({
      name: file.name,
      parents: [parentFolderId],
      mimeType,
    });

    // Drive の multipart/related ボディを手作業で組み立てる
    const boundary = '-----kendai_works_' + crypto.randomUUID().replace(/-/g, '');
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    );
    const tail = encoder.encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.byteLength + fileBytes.byteLength + tail.byteLength);
    body.set(head, 0);
    body.set(fileBytes, head.byteLength);
    body.set(tail, head.byteLength + fileBytes.byteLength);

    const driveRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink,mimeType,modifiedTime,size,iconLink',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(body.byteLength),
        },
        body,
      },
    );
    if (!driveRes.ok) {
      const text = await driveRes.text().catch(() => '');
      console.error('[Drive] multipart upload failed:', driveRes.status, text);
      return c.json({ error: `Drive アップロード失敗 (${driveRes.status}): ${text}` }, 500);
    }
    const data = await driveRes.json();
    return c.json({ success: true, file: data });
  } catch (error: any) {
    console.error('Upload error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 最近更新されたファイル一覧
// クエリ:
//   - days=1   : 当日 (ローカル日付の 00:00:00 以降)
//   - days=N   : N 日前以降 (24h * N)
//   - includeFolders=1: フォルダも含める (デフォルトはファイルのみ)
app.get("/make-server-04680042/organizations/:organizationId/drive-recent", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const sa = getGoogleServiceAccount();
    if (!sa) return c.json({ error: 'Google サービスアカウント未設定' }, 500);

    const { data: settings } = await supabase
      .from('organization_drive_settings')
      .select('root_folder_id')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!settings?.root_folder_id) {
      return c.json({ error: 'Drive 連携が設定されていません' }, 400);
    }

    const daysParam = parseInt(c.req.query('days') || '7', 10);
    const days = Math.min(Math.max(daysParam || 7, 1), 90);
    const includeFolders = c.req.query('includeFolders') === '1';
    const mode = c.req.query('mode') || 'rolling'; // 'rolling' (24h*N) or 'today'

    // 開始時刻 (UTC)
    let sinceIso: string;
    if (mode === 'today') {
      // クライアントの日付の 00:00 (JST) → UTC に変換
      // Edge Function は UTC で動くので、JST の 00:00 = UTC の前日 15:00
      const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000); // shift to JST
      const y = nowJst.getUTCFullYear();
      const m = nowJst.getUTCMonth();
      const d = nowJst.getUTCDate();
      const startJst = new Date(Date.UTC(y, m, d, 0, 0, 0));
      const startUtc = new Date(startJst.getTime() - 9 * 60 * 60 * 1000);
      sinceIso = startUtc.toISOString();
    } else {
      sinceIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    }

    // Drive クエリ: ゴミ箱除外 + 更新時刻フィルタ + フォルダ除外 (デフォルト)
    const qParts = [
      'trashed = false',
      `modifiedTime > '${sinceIso}'`,
    ];
    if (!includeFolders) {
      qParts.push("mimeType != 'application/vnd.google-apps.folder'");
    }
    const q = qParts.join(' and ');

    const params = new URLSearchParams({
      q,
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      corpora: 'allDrives',
      orderBy: 'modifiedTime desc',
      fields: 'files(id,name,mimeType,webViewLink,iconLink,thumbnailLink,modifiedTime,size,parents,driveId)',
    });

    const res = await driveFetch(`/files?${params.toString()}`);
    if (!res.ok) {
      const text = await res.text();
      return c.json({ error: `Drive API エラー (${res.status}): ${text}` }, res.status === 403 ? 403 : 500);
    }
    const data = await res.json();
    return c.json({
      success: true,
      files: data.files || [],
      since: sinceIso,
      mode,
      days,
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// === アクセスログ ===
// 記録 (誰でも、自分の行為のみ)
// body: { fileId, fileName, mimeType?, via? }
app.post("/make-server-04680042/organizations/:organizationId/drive-access-log", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const fileId = (body.fileId || '').toString().trim();
    if (!fileId) return c.json({ error: 'fileId が必要です' }, 400);

    const { error: insErr } = await supabase
      .from('drive_access_log')
      .insert({
        organization_id: organizationId,
        user_id: user.id,
        drive_file_id: fileId,
        file_name: body.fileName || null,
        mime_type: body.mimeType || null,
        via: body.via || null,
      });
    if (insErr) {
      console.error('[Drive] access log insert error:', insErr);
      return c.json({ error: 'ログ記録に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 取得 (管理者のみ)
// クエリ: ?limit=200&before=ISO_DATE
app.get("/make-server-04680042/organizations/:organizationId/drive-access-log", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);
    if (membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '200', 10), 1), 1000);

    let query = supabase
      .from('drive_access_log')
      .select('*')
      .eq('organization_id', organizationId)
      .order('accessed_at', { ascending: false })
      .limit(limit);
    const before = c.req.query('before');
    if (before) query = query.lt('accessed_at', before);

    const { data: logs, error: logsErr } = await query;
    if (logsErr) {
      console.error('[Drive] access log fetch error:', logsErr);
      return c.json({ error: 'ログ取得に失敗しました' }, 500);
    }

    // ユーザー名を結合
    const userIds = Array.from(new Set((logs || []).map(l => l.user_id)));
    let nameMap = new Map<string, string>();
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from('public_user_profiles')
        .select('id, name, email')
        .in('id', userIds);
      for (const p of profiles || []) {
        nameMap.set(p.id, p.name || p.email || '');
      }
    }
    const enriched = (logs || []).map(l => ({
      ...l,
      user_name: nameMap.get(l.user_id) || 'Unknown',
    }));

    return c.json({ success: true, logs: enriched });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 単一ファイル/フォルダのメタ情報 (パンくず生成用)
app.get("/make-server-04680042/organizations/:organizationId/drive-meta/:fileId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const fileId = c.req.param('fileId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const sa = getGoogleServiceAccount();
    if (!sa) {
      return c.json({ error: 'Google サービスアカウントが Edge Function に設定されていません' }, 500);
    }

    const params = new URLSearchParams({
      supportsAllDrives: 'true',
      fields: 'id,name,mimeType,webViewLink,parents,driveId',
    });
    const res = await driveFetch(`/files/${encodeURIComponent(fileId)}?${params.toString()}`);
    if (!res.ok) {
      const text = await res.text();
      return c.json({ error: `Drive API エラー (${res.status}): ${text}` }, 500);
    }
    const data = await res.json();
    return c.json({ success: true, file: data });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// Google 認証 エンドポイント (団体の共有 Google アカウントの 2段階認証コード)
// =====================================================
// 団体の Google アカウントに 2段階認証 (認証システム方式) を設定し、セットアップキーを
// 管理者が登録する。メンバーが「Googleアカウントにログインする」→「はい」を押すと、
// その時点の日時とユーザーを google_login_records に記録し (記録できなければコードを返さない)、
// その記録に紐づけて 1時間のあいだ最新のコードを返す。Google が受け付けるコードは 30 秒ごとに
// 変わるため、画面側は切り替わりのたびにこの記録の ID でコードを取り直す (記録は増えない)。
// セットアップキーはクライアントへ一切返さない。テーブル: 032_google_login_codes.sql

// >>> google-totp (tests extract the code between these markers)
const TOTP_BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SEC = 30;

function normalizeTotpSecret(input: string): string {
  return String(input).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
}

function totpBase32Decode(input: string): Uint8Array | null {
  const clean = normalizeTotpSecret(input);
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | TOTP_BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

// RFC 6238 / Google 認証システム互換 (HMAC-SHA1, 6桁, 30秒)。
// expiresIn は現在のコードが切り替わるまでの秒数。secret が不正なら null。
async function generateTotp(secretBase32: string, nowMs: number = Date.now()): Promise<{ code: string; expiresIn: number } | null> {
  const key = totpBase32Decode(secretBase32);
  if (!key || key.length < 10) return null;
  const nowSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(nowSec / TOTP_STEP_SEC);
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, buf));
  const offset = sig[sig.length - 1] & 0x0f;
  const binCode = ((sig[offset] & 0x7f) << 24) | (sig[offset + 1] << 16) | (sig[offset + 2] << 8) | sig[offset + 3];
  const code = String(binCode % 1_000_000).padStart(6, '0');
  const expiresIn = TOTP_STEP_SEC - (nowSec % TOTP_STEP_SEC);
  return { code, expiresIn };
}
// <<< google-totp

// >>> google-login-device (tests extract the code between these markers)
// 「はい」の前に本人が回答する「ログイン端末」。画面と同じ選択肢の組み合わせだけを受け付け、
// 表示用の文字列と内訳を返す。回答が足りない・組み合わせが不正なら error を返す
const GOOGLE_LOGIN_DEVICE_TEXT_MAX = 60;
const GOOGLE_LOGIN_BROWSERS: Record<string, Record<string, string>> = {
  windows: { chrome: 'Chrome', edge: 'Edge', other: 'その他' },
  mac: { safari: 'Safari', chrome: 'Chrome', other: 'その他' },
};

function parseGoogleLoginDevice(input: any):
  { label: string; detail: Record<string, string> } | { error: string } {
  const clean = (v: unknown) =>
    typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  const tooLong = (s: string) => s.length > GOOGLE_LOGIN_DEVICE_TEXT_MAX;
  // "__proto__" などの継承プロパティを選択肢と誤認しないよう、自前のキーだけを見る
  const has = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
  const type = clean(input?.type);
  const os = clean(input?.os);

  if (type === 'pc') {
    if (!has(GOOGLE_LOGIN_BROWSERS, os)) return { error: 'パソコンの種類 (Windows / Mac) を選択してください' };
    const browsers = GOOGLE_LOGIN_BROWSERS[os];
    const browser = clean(input?.browser);
    if (!has(browsers, browser)) return { error: 'ブラウザを選択してください' };
    const osName = os === 'windows' ? 'Windows' : 'Mac';
    if (browser === 'other') {
      const other = clean(input?.browserOther);
      if (!other) return { error: 'ブラウザ名を入力してください' };
      if (tooLong(other)) return { error: `ブラウザ名は${GOOGLE_LOGIN_DEVICE_TEXT_MAX}文字以内で入力してください` };
      return { label: `PC / ${osName} / その他 (${other})`, detail: { type, os, browser, browserOther: other } };
    }
    return { label: `PC / ${osName} / ${browsers[browser]}`, detail: { type, os, browser } };
  }

  if (type === 'smartphone') {
    if (os !== 'iphone' && os !== 'android') return { error: 'スマホの種類 (iPhone / Android) を選択してください' };
    const model = clean(input?.model);
    if (!model) return { error: '機種名を入力してください' };
    if (tooLong(model)) return { error: `機種名は${GOOGLE_LOGIN_DEVICE_TEXT_MAX}文字以内で入力してください` };
    return { label: `スマホ / ${os === 'iphone' ? 'iPhone' : 'Android'} / ${model}`, detail: { type, os, model } };
  }

  return { error: 'ログイン端末 (PC / スマホ) を選択してください' };
}
// <<< google-login-device

const GOOGLE_LOGIN_WINDOW_MS = 60 * 60 * 1000; // 「はい」からコードを表示できる時間
const GOOGLE_LOGIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 認証と所属確認。fresh=true はセッションの失効まで Auth サーバーで確かめる (コード発行・キー操作)
async function authorizeGoogleLoginRequest(c: any, opts: { fresh?: boolean; adminOnly?: boolean } = {}) {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  const organizationId = c.req.param('organizationId');
  if (!accessToken) return { res: c.json({ error: 'Unauthorized' }, 401) };
  const supabase = createClient();
  const { data: { user } } = opts.fresh
    ? await getAuthUserFresh(accessToken)
    : await supabase.auth.getUser(accessToken);
  if (!user) return { res: c.json({ error: 'Unauthorized' }, 401) };
  const { data: membership } = await supabase
    .from('organization_members').select('role').eq('user_id', user.id)
    .eq('organization_id', organizationId).maybeSingle();
  if (!membership) return { res: c.json({ error: 'メンバーではありません' }, 403) };
  const isAdmin = membership.role === 'admin';
  if (opts.adminOnly && !isAdmin) return { res: c.json({ error: '管理者権限が必要です' }, 403) };
  return { supabase, user, organizationId, isAdmin };
}

// クライアントが自前ヘッダーで偽装できない基盤付与ヘッダーを優先する
function googleLoginClientIp(c: any): string | null {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-real-ip') ||
    (c.req.header('x-forwarded-for') || '').split(',')[0]
  ).trim() || null;
}

function googleLoginRemainingSec(expiresAtIso: string, nowMs: number): number {
  return Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000));
}

// 設定状態と、自分の有効なログイン (1時間以内に「はい」を押したもの) の確認 (メンバー全員)
app.get("/make-server-04680042/organizations/:organizationId/google-login/status", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c);
    if ('res' in auth) return auth.res;
    const { supabase, user, organizationId, isAdmin } = auth;

    // DB の一時エラーを「未設定」と取り違えないよう、error は 500 で返す
    // (未設定と誤表示すると、管理者が上書き警告なしでキーを登録し直せてしまう)
    const { data: secretRow, error: secretError } = await supabase
      .from('organization_totp_secrets')
      .select('secret, label, updated_at')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (secretError) {
      console.error('google-login status secret select error:', secretError);
      return c.json({ error: '設定状態の取得に失敗しました。時間をおいてもう一度お試しください' }, 500);
    }

    const now = Date.now();
    let activeSession: any = null;
    if (secretRow) {
      const { data: active, error: activeError } = await supabase
        .from('google_login_records')
        .select('id, created_at, expires_at')
        .eq('organization_id', organizationId)
        .eq('user_id', user.id)
        .is('ended_at', null)
        .gt('expires_at', new Date(now).toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (activeError) {
        console.error('google-login status active select error:', activeError);
        return c.json({ error: '設定状態の取得に失敗しました。時間をおいてもう一度お試しください' }, 500);
      }
      if (active) {
        activeSession = {
          id: active.id,
          createdAt: active.created_at,
          expiresAt: active.expires_at,
          remainingSec: googleLoginRemainingSec(active.expires_at, now),
        };
      }
    }

    return c.json({
      success: true,
      configured: !!secretRow,
      label: secretRow?.label || null,
      updatedAt: secretRow?.updated_at || null,
      isAdmin,
      // 登録したキーの照合用に末尾4文字だけ管理者へ返す (キー全体は返さない)
      keyTail: isAdmin && secretRow ? String(secretRow.secret).slice(-4).toLowerCase() : null,
      activeSession,
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 「はい」: ログインを記録してコードを返す (メンバー全員)。記録できなければコードを返さない
// body: { device: { type, os, browser?, browserOther?, model? } } (ログイン端末の回答。必須)
app.post("/make-server-04680042/organizations/:organizationId/google-login/sessions", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c, { fresh: true });
    if ('res' in auth) return auth.res;
    const { supabase, user, organizationId } = auth;

    const body = await c.req.json().catch(() => ({}));
    // device そのものが無いのは、端末の質問が入る前の画面 (開きっぱなしのタブや PWA のキャッシュ) から
    // 送られた場合。選ぶ画面が無いのに「選択してください」と出ないよう、再読み込みを案内する
    if (body?.device === undefined || body?.device === null) {
      return c.json({ error: 'アプリの画面が古いままです。画面を再読み込み (アプリを開き直す) してから、もう一度お試しください' }, 400);
    }
    const device = parseGoogleLoginDevice(body.device);
    if ('error' in device) return c.json({ error: device.error }, 400);

    const { data: secretRow, error: secretError } = await supabase
      .from('organization_totp_secrets')
      .select('secret')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (secretError) {
      console.error('google-login sessions secret select error:', secretError);
      return c.json({ error: '設定の読み込みに失敗しました。もう一度お試しください' }, 500);
    }
    if (!secretRow) return c.json({ error: 'Google 認証がまだ設定されていません。管理者に設定を依頼してください' }, 404);

    const now = Date.now();
    const totp = await generateTotp(secretRow.secret, now);
    if (!totp) return c.json({ error: '登録されているセットアップキーが不正です。管理者に再設定を依頼してください' }, 500);

    const { data: prof } = await supabase
      .from('public_user_profiles').select('name, email').eq('id', user.id).maybeSingle();
    const userName = prof?.name || (user.user_metadata as any)?.name || prof?.email || user.email || null;
    const nowIso = new Date(now).toISOString();

    // 同じ人の前回の有効なログインは終了扱いにする (「ログイン中」の二重表示を防ぐ)
    const { error: endError } = await supabase
      .from('google_login_records')
      .update({ ended_at: nowIso })
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .is('ended_at', null)
      .gt('expires_at', nowIso);
    if (endError) console.error('google-login end previous error:', endError);

    const { data: record, error: insertError } = await supabase
      .from('google_login_records')
      .insert({
        organization_id: organizationId,
        user_id: user.id,
        user_name: userName,
        ip: googleLoginClientIp(c),
        user_agent: c.req.header('user-agent') || null,
        login_device: device.label,
        login_device_detail: device.detail,
        created_at: nowIso,
        expires_at: new Date(now + GOOGLE_LOGIN_WINDOW_MS).toISOString(),
        last_code_at: nowIso,
      })
      .select('id, created_at, expires_at')
      .single();
    if (insertError || !record) {
      console.error('google-login record insert error:', insertError);
      return c.json({ error: 'ログインの記録に失敗したため、コードを表示できません。もう一度お試しください' }, 500);
    }

    return c.json({
      success: true,
      session: {
        id: record.id,
        createdAt: record.created_at,
        expiresAt: record.expires_at,
        remainingSec: googleLoginRemainingSec(record.expires_at, now),
      },
      code: totp.code,
      expiresIn: totp.expiresIn,
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 有効なログイン (1時間以内) の最新コード。本人の記録のみ。記録は増やさない
app.post("/make-server-04680042/organizations/:organizationId/google-login/sessions/:sessionId/code", async (c) => {
  try {
    const sessionId = c.req.param('sessionId');
    if (!GOOGLE_LOGIN_UUID_RE.test(sessionId)) return c.json({ error: '不正なIDです' }, 400);
    const auth = await authorizeGoogleLoginRequest(c);
    if ('res' in auth) return auth.res;
    const { supabase, user, organizationId } = auth;

    // DB の一時エラーは 500 で返す (404/410 だと画面が「期限終了」と判断してコード表示を消してしまう。
    // 500 なら画面側が数秒後に取り直す)
    const { data: record, error: recordError } = await supabase
      .from('google_login_records')
      .select('id, expires_at, ended_at')
      .eq('id', sessionId)
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .maybeSingle();
    if (recordError) {
      console.error('google-login code record select error:', recordError);
      return c.json({ error: 'コードの取得に失敗しました。自動で再試行します' }, 500);
    }
    if (!record) return c.json({ error: 'ログインの記録が見つかりません' }, 404);

    const now = Date.now();
    if (record.ended_at || new Date(record.expires_at).getTime() <= now) {
      return c.json({
        error: 'コードの表示期限 (1時間) が終了しました。もう一度「Googleアカウントにログインする」からやり直してください',
        expired: true,
      }, 410);
    }

    const { data: secretRow, error: secretError } = await supabase
      .from('organization_totp_secrets')
      .select('secret')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (secretError) {
      console.error('google-login code secret select error:', secretError);
      return c.json({ error: 'コードの取得に失敗しました。自動で再試行します' }, 500);
    }
    if (!secretRow) return c.json({ error: 'Google 認証の設定が解除されました', expired: true }, 410);

    const totp = await generateTotp(secretRow.secret, now);
    if (!totp) return c.json({ error: '登録されているセットアップキーが不正です。管理者に再設定を依頼してください' }, 500);

    const { error: touchError } = await supabase
      .from('google_login_records')
      .update({ last_code_at: new Date(now).toISOString() })
      .eq('id', record.id);
    if (touchError) console.error('google-login last_code_at update error:', touchError);

    return c.json({
      success: true,
      code: totp.code,
      expiresIn: totp.expiresIn,
      remainingSec: googleLoginRemainingSec(record.expires_at, now),
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 期限前にコードの表示を終了する (本人の記録のみ。既に終了していても成功扱い)
app.post("/make-server-04680042/organizations/:organizationId/google-login/sessions/:sessionId/end", async (c) => {
  try {
    const sessionId = c.req.param('sessionId');
    if (!GOOGLE_LOGIN_UUID_RE.test(sessionId)) return c.json({ error: '不正なIDです' }, 400);
    const auth = await authorizeGoogleLoginRequest(c);
    if ('res' in auth) return auth.res;
    const { supabase, user, organizationId } = auth;

    const { error } = await supabase
      .from('google_login_records')
      .update({ ended_at: new Date().toISOString() })
      .eq('id', sessionId)
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .is('ended_at', null);
    if (error) {
      console.error('google-login end error:', error);
      return c.json({ error: '終了の処理に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ログイン記録の一覧 (管理者のみ)。before = created_at のカーソル (これより古いものを返す)
app.get("/make-server-04680042/organizations/:organizationId/google-login/records", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c, { adminOnly: true });
    if ('res' in auth) return auth.res;
    const { supabase, organizationId } = auth;

    const limitRaw = parseInt(c.req.query('limit') || '50', 10);
    const limit = Math.min(Math.max(isNaN(limitRaw) ? 50 : limitRaw, 1), 200);
    const before = c.req.query('before') || null;
    if (before && isNaN(new Date(before).getTime())) return c.json({ error: '不正なカーソルです' }, 400);

    let query = supabase
      .from('google_login_records')
      .select('id, user_id, user_name, ip, user_agent, login_device, login_device_detail, created_at, expires_at, ended_at, last_code_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (before) query = query.lt('created_at', before);
    const { data: rows, error } = await query;
    if (error) {
      console.error('google-login records select error:', error);
      return c.json({ error: 'ログイン記録の取得に失敗しました' }, 500);
    }

    const now = Date.now();
    return c.json({
      success: true,
      records: (rows || []).map((r: any) => {
        const active = !r.ended_at && new Date(r.expires_at).getTime() > now;
        return {
          id: r.id,
          userId: r.user_id,
          userName: r.user_name,
          ip: r.ip,
          userAgent: r.user_agent,
          loginDevice: r.login_device,
          loginDeviceDetail: r.login_device_detail,
          createdAt: r.created_at,
          expiresAt: r.expires_at,
          endedAt: r.ended_at,
          lastCodeAt: r.last_code_at,
          active,
          // 端末の時計のずれに左右されないよう残り時間はサーバーで計算する
          remainingSec: active ? googleLoginRemainingSec(r.expires_at, now) : 0,
        };
      }),
      hasMore: (rows || []).length === limit,
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// セットアップキーの登録/再登録 (管理者のみ)。コードはここでは返さない (必ず記録を経由させる)
app.post("/make-server-04680042/organizations/:organizationId/google-login/setup", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c, { fresh: true, adminOnly: true });
    if ('res' in auth) return auth.res;
    const { supabase, user, organizationId } = auth;

    const body = await c.req.json().catch(() => ({}));
    const secret = normalizeTotpSecret(typeof body?.secret === 'string' ? body.secret : '');
    const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 200) : null;
    if (!(await generateTotp(secret))) {
      return c.json({ error: 'セットアップキーが正しくありません (英字 a〜z と数字 2〜7 の16文字以上を入力してください)' }, 400);
    }

    const { error } = await supabase.from('organization_totp_secrets').upsert({
      organization_id: organizationId,
      secret,
      label,
      created_by: user.id,
      updated_at: new Date().toISOString(),
    });
    if (error) {
      console.error('google-login setup upsert error:', error);
      return c.json({ error: '保存に失敗しました' }, 500);
    }
    return c.json({ success: true, keyTail: secret.slice(-4).toLowerCase() });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// セットアップキーの解除 (管理者のみ)。表示中のコードも止める。ログイン記録は履歴として残す
app.delete("/make-server-04680042/organizations/:organizationId/google-login/setup", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c, { fresh: true, adminOnly: true });
    if ('res' in auth) return auth.res;
    const { supabase, organizationId } = auth;

    const { error } = await supabase
      .from('organization_totp_secrets')
      .delete()
      .eq('organization_id', organizationId);
    if (error) {
      console.error('google-login setup delete error:', error);
      return c.json({ error: '解除に失敗しました' }, 500);
    }
    const nowIso = new Date().toISOString();
    const { error: endError } = await supabase
      .from('google_login_records')
      .update({ ended_at: nowIso })
      .eq('organization_id', organizationId)
      .is('ended_at', null)
      .gt('expires_at', nowIso);
    if (endError) console.error('google-login end on delete error:', endError);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// Gmail 連携 エンドポイント
// =====================================================

// 連携設定情報 (フロントが OAuth URL を組み立てるための公開情報)
app.get("/make-server-04680042/me/gmail/oauth-config", async (c) => {
  return c.json({
    success: true,
    clientId: GOOGLE_OAUTH_CLIENT_ID || null,
    configured: !!(GOOGLE_OAUTH_CLIENT_ID && GOOGLE_OAUTH_CLIENT_SECRET),
  });
});

// 団体の Gmail 連携状態確認 (どのメンバーでも閲覧可)
app.get("/make-server-04680042/organizations/:organizationId/gmail/status", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const { data: row } = await supabase
      .from('organization_gmail_tokens')
      .select('email, connected_at, scope, connected_by')
      .eq('organization_id', organizationId)
      .maybeSingle();

    let connectedByName: string | null = null;
    if (row?.connected_by) {
      const { data: p } = await supabase
        .from('public_user_profiles').select('name, email').eq('id', row.connected_by).maybeSingle();
      connectedByName = p?.name || p?.email || null;
    }
    return c.json({
      success: true,
      connected: !!row,
      email: row?.email || null,
      connectedAt: row?.connected_at || null,
      connectedByName,
      isAdmin: membership.role === 'admin',
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// OAuth コードをトークンに交換して団体単位で保存 (管理者のみ)
// body: { code, redirectUri }
app.post("/make-server-04680042/organizations/:organizationId/gmail/connect", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者権限が必要です' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const { code, redirectUri } = body || {};
    if (!code || !redirectUri) return c.json({ error: 'code と redirectUri が必要です' }, 400);

    const tok = await exchangeGmailAuthCode(code, redirectUri);
    if ('error' in tok) return c.json({ error: tok.error }, 400);
    if (!tok.refresh_token) {
      return c.json({ error: 'refresh_token が返されませんでした (OAuth 設定で access_type=offline と prompt=consent が必要)' }, 400);
    }

    const profRes = await gmailFetch(tok.access_token, '/users/me/profile');
    let email = '';
    if (profRes.ok) {
      const prof = await profRes.json();
      email = prof.emailAddress || '';
    }

    const expiresAt = new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString();
    await supabase.from('organization_gmail_tokens').upsert({
      organization_id: organizationId,
      email,
      refresh_token: tok.refresh_token,
      access_token: tok.access_token,
      token_expires_at: expiresAt,
      scope: tok.scope || null,
      connected_by: user.id,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'organization_id' });
    return c.json({ success: true, email });
  } catch (error: any) {
    console.error('[Gmail] connect error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 連携解除 (管理者のみ)
app.post("/make-server-04680042/organizations/:organizationId/gmail/disconnect", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者権限が必要です' }, 403);

    const { data: row } = await supabase
      .from('organization_gmail_tokens').select('refresh_token')
      .eq('organization_id', organizationId).maybeSingle();
    if (row?.refresh_token) {
      try {
        await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(row.refresh_token), { method: 'POST' });
      } catch { /* ignore */ }
    }
    await supabase.from('organization_gmail_tokens').delete().eq('organization_id', organizationId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 受信箱を取得 (最新N件) - 団体単位
app.get("/make-server-04680042/organizations/:organizationId/gmail/inbox", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const tokInfo = await getOrgGmailAccessToken(supabase, organizationId);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);

    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '20', 10), 1), 50);
    // ページング用: pageToken があれば次ページを取得。nextPageToken を返して
    // フロント側で「次へ／前へ」遷移できるようにする。
    const pageToken = c.req.query('pageToken') || '';
    let listPath = `/users/me/messages?labelIds=INBOX&maxResults=${limit}&q=${encodeURIComponent('-in:trash -in:spam')}`;
    if (pageToken) listPath += `&pageToken=${encodeURIComponent(pageToken)}`;
    const listRes = await gmailFetch(tokInfo.token, listPath);
    if (!listRes.ok) {
      return c.json({ error: `Gmail API エラー (${listRes.status})` }, 500);
    }
    const list = await listRes.json();
    const ids: string[] = (list.messages || []).map((m: any) => m.id);

    const msgs = await Promise.all(ids.map(async (id) => {
      const r = await gmailFetch(tokInfo.token, `/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date&metadataHeaders=To`);
      if (!r.ok) return null;
      return parseGmailMessage(await r.json());
    }));
    return c.json({ success: true, messages: msgs.filter(Boolean), email: tokInfo.email, nextPageToken: list.nextPageToken || null });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 直近 N 日 (デフォルト 30) で団体が返信していないスレッドを取得
// 「確認済み」にした thread_id は団体単位で除外する
app.get("/make-server-04680042/organizations/:organizationId/gmail/unreplied", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const tokInfo = await getOrgGmailAccessToken(supabase, organizationId);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);

    const days = Math.min(Math.max(parseInt(c.req.query('days') || '30', 10), 1), 90);
    const q = `in:inbox newer_than:${days}d`;
    const listRes = await gmailFetch(tokInfo.token, `/users/me/threads?maxResults=50&q=${encodeURIComponent(q)}`);
    if (!listRes.ok) return c.json({ error: `Gmail API エラー (${listRes.status})` }, 500);
    const list = await listRes.json();
    const threads: any[] = list.threads || [];

    const { data: dismissed } = await supabase
      .from('gmail_unreplied_dismissed')
      .select('thread_id')
      .eq('organization_id', organizationId);
    const dismissedSet = new Set((dismissed || []).map((d: any) => d.thread_id));

    const out: any[] = [];
    for (const t of threads) {
      if (dismissedSet.has(t.id)) continue;
      const tr = await gmailFetch(tokInfo.token, `/users/me/threads/${t.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date&metadataHeaders=To`);
      if (!tr.ok) continue;
      const td = await tr.json();
      const messages: any[] = td.messages || [];
      const hasSent = messages.some((m: any) => (m.labelIds || []).includes('SENT'));
      if (hasSent) continue;
      const latest = messages[messages.length - 1];
      out.push({ ...parseGmailMessage(latest), threadId: t.id });
    }
    return c.json({ success: true, threads: out, email: tokInfo.email });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 未返信スレッドを団体単位で「確認済み」にする
app.post("/make-server-04680042/organizations/:organizationId/gmail/unreplied/dismiss", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const threadId = (body.threadId || '').toString().trim();
    if (!threadId) return c.json({ error: 'threadId が必要です' }, 400);
    const { error: insErr } = await supabase
      .from('gmail_unreplied_dismissed')
      .upsert({
        organization_id: organizationId,
        thread_id: threadId,
        dismissed_by_user_id: user.id,
        dismissed_at: new Date().toISOString(),
      }, { onConflict: 'organization_id,thread_id' });
    if (insErr) return c.json({ error: '保存に失敗しました' }, 500);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 「確認済み」を取り消す (再びリストに戻す)
app.post("/make-server-04680042/organizations/:organizationId/gmail/unreplied/restore", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const threadId = (body.threadId || '').toString().trim();
    if (!threadId) return c.json({ error: 'threadId が必要です' }, 400);
    await supabase
      .from('gmail_unreplied_dismissed')
      .delete()
      .eq('organization_id', organizationId)
      .eq('thread_id', threadId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// メール本体 (件名・送信者・本文) を取得 - アプリ内プレビュー用 (団体単位)
app.get("/make-server-04680042/organizations/:organizationId/gmail/message", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const tokInfo = await getOrgGmailAccessToken(supabase, organizationId);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);

    const messageId = c.req.query('id') || '';
    const threadId = c.req.query('threadId') || '';

    let resolvedMessageId = messageId;
    if (!resolvedMessageId && threadId) {
      const tr = await gmailFetch(tokInfo.token, `/users/me/threads/${threadId}?format=metadata`);
      if (!tr.ok) return c.json({ error: 'スレッドが見つかりません' }, 404);
      const td = await tr.json();
      const msgs: any[] = td.messages || [];
      if (msgs.length === 0) return c.json({ error: 'メッセージがありません' }, 404);
      resolvedMessageId = msgs[msgs.length - 1].id;
    }
    if (!resolvedMessageId) return c.json({ error: 'id か threadId が必要です' }, 400);

    const r = await gmailFetch(tokInfo.token, `/users/me/messages/${resolvedMessageId}?format=full`);
    if (!r.ok) return c.json({ error: `Gmail API エラー (${r.status})` }, 500);
    const msg = await r.json();
    const meta = parseGmailMessage(msg);
    const body = extractGmailPlainBody(msg);
    // text/html も抽出 (もしあれば)
    let html = '';
    const findHtml = (part: any): string => {
      if (!part) return '';
      if (part.mimeType === 'text/html' && part.body?.data) {
        try {
          const norm = part.body.data.replace(/-/g, '+').replace(/_/g, '/');
          return decodeURIComponent(escape(atob(norm)));
        } catch { return ''; }
      }
      if (Array.isArray(part.parts)) {
        for (const p of part.parts) {
          const t = findHtml(p);
          if (t) return t;
        }
      }
      return '';
    };
    html = findHtml(msg.payload);

    return c.json({
      success: true,
      message: {
        ...meta,
        body,         // text/plain
        html,         // text/html (sanitize はクライアント側で iframe srcdoc 経由)
      },
    });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 団体の下書き一覧
app.get("/make-server-04680042/organizations/:organizationId/gmail/drafts-list", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const tokInfo = await getOrgGmailAccessToken(supabase, organizationId);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);

    const listRes = await gmailFetch(tokInfo.token, '/users/me/drafts?maxResults=50');
    if (!listRes.ok) return c.json({ error: `Gmail API エラー (${listRes.status})` }, 500);
    const list = await listRes.json();
    const ids: string[] = (list.drafts || []).map((d: any) => d.id);
    const drafts = await Promise.all(ids.map(async (id) => {
      const r = await gmailFetch(tokInfo.token, `/users/me/drafts/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=From`);
      if (!r.ok) return null;
      const d = await r.json();
      const m = parseGmailMessage(d.message);
      return {
        id: d.id,                  // draft ID
        messageId: d.message?.id,  // message ID
        subject: m.subject,
        to: m.to,
        from: m.from,
        snippet: m.snippet,
      };
    }));
    return c.json({ success: true, drafts: drafts.filter(Boolean) });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 下書きを「送信許可」のために組織内に共有
// body: { draftId } - 認証ユーザーは draft の所有者
app.post("/make-server-04680042/organizations/:organizationId/gmail/drafts/share", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const draftId = (body.draftId || '').toString().trim();
    if (!draftId) return c.json({ error: 'draftId が必要です' }, 400);

    const tokInfo = await getUserGmailAccessToken(supabase, user.id);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);
    // 下書き本体取得 (件名・宛先・本文プレビュー)
    const dr = await gmailFetch(tokInfo.token, `/users/me/drafts/${draftId}?format=full`);
    if (!dr.ok) return c.json({ error: '下書きが見つかりません' }, 404);
    const d = await dr.json();
    const m = parseGmailMessage(d.message);
    const bodyText = extractGmailPlainBody(d.message);

    const { data: upserted, error: upErr } = await supabase
      .from('gmail_draft_approvals')
      .upsert({
        organization_id: organizationId,
        draft_id: draftId,
        draft_owner_user_id: user.id,
        subject: m.subject,
        to_recipients: m.to,
        body_preview: (bodyText || m.snippet || '').substring(0, 500),
        message_id: d.message?.id || null,
        shared_at: new Date().toISOString(),
      }, { onConflict: 'organization_id,draft_id' })
      .select()
      .single();
    if (upErr) {
      console.error('[Gmail] share draft upsert error:', upErr);
      return c.json({ error: '共有の保存に失敗しました' }, 500);
    }
    return c.json({ success: true, approval: upserted });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 共有を取り消す (所有者のみ)
app.post("/make-server-04680042/organizations/:organizationId/gmail/drafts/unshare", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const draftId = (body.draftId || '').toString().trim();
    if (!draftId) return c.json({ error: 'draftId が必要です' }, 400);
    await supabase.from('gmail_draft_approvals')
      .delete()
      .eq('organization_id', organizationId)
      .eq('draft_id', draftId)
      .eq('draft_owner_user_id', user.id);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 共有された下書き一覧と承認状況を取得
app.get("/make-server-04680042/organizations/:organizationId/gmail/draft-approvals", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const { data: approvals } = await supabase
      .from('gmail_draft_approvals')
      .select('*')
      .eq('organization_id', organizationId)
      .order('shared_at', { ascending: false });

    const approvalIds = (approvals || []).map((a: any) => a.id);
    const { data: grants } = approvalIds.length > 0
      ? await supabase
          .from('gmail_draft_approval_grants')
          .select('*')
          .in('approval_id', approvalIds)
      : { data: [] as any[] };

    // 全関係ユーザーの名前を解決
    const userIds = new Set<string>();
    for (const a of approvals || []) userIds.add(a.draft_owner_user_id);
    for (const g of grants || []) userIds.add(g.approver_user_id);
    const nameMap = new Map<string, string>();
    if (userIds.size > 0) {
      const { data: profiles } = await supabase
        .from('public_user_profiles').select('id, name, email').in('id', Array.from(userIds));
      for (const p of profiles || []) nameMap.set(p.id, p.name || p.email || '');
    }

    const enriched = (approvals || []).map((a: any) => {
      const myGrants = (grants || []).filter((g: any) => g.approval_id === a.id);
      return {
        ...a,
        owner_name: nameMap.get(a.draft_owner_user_id) || 'Unknown',
        approvers: myGrants.map((g: any) => ({
          user_id: g.approver_user_id,
          name: nameMap.get(g.approver_user_id) || 'Unknown',
          approved_at: g.approved_at,
        })),
        approval_count: myGrants.length,
        i_approved: myGrants.some((g: any) => g.approver_user_id === user.id),
      };
    });

    return c.json({ success: true, approvals: enriched, currentUserId: user.id });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 下書きに「確認」(approve) を付ける
// body: { approvalId } または { draftId }
app.post("/make-server-04680042/organizations/:organizationId/gmail/drafts/approve", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'メンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    let approvalId = (body.approvalId || '').toString().trim();
    const draftId = (body.draftId || '').toString().trim();
    if (!approvalId && draftId) {
      const { data: a } = await supabase.from('gmail_draft_approvals')
        .select('id').eq('organization_id', organizationId).eq('draft_id', draftId).maybeSingle();
      if (a) approvalId = a.id;
    }
    if (!approvalId) return c.json({ error: 'approvalId か draftId が必要です' }, 400);

    const { error: insErr } = await supabase
      .from('gmail_draft_approval_grants')
      .upsert({
        approval_id: approvalId,
        approver_user_id: user.id,
        approved_at: new Date().toISOString(),
      }, { onConflict: 'approval_id,approver_user_id' });
    if (insErr) {
      console.error('[Gmail] approve error:', insErr);
      return c.json({ error: '承認の登録に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 自分の承認を取り消す
app.post("/make-server-04680042/organizations/:organizationId/gmail/drafts/unapprove", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    let approvalId = (body.approvalId || '').toString().trim();
    const draftId = (body.draftId || '').toString().trim();
    if (!approvalId && draftId) {
      const { data: a } = await supabase.from('gmail_draft_approvals')
        .select('id').eq('organization_id', organizationId).eq('draft_id', draftId).maybeSingle();
      if (a) approvalId = a.id;
    }
    if (!approvalId) return c.json({ error: 'approvalId か draftId が必要です' }, 400);
    await supabase.from('gmail_draft_approval_grants')
      .delete()
      .eq('approval_id', approvalId)
      .eq('approver_user_id', user.id);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 下書きを送信 (所有者のみ)
app.post("/make-server-04680042/organizations/:organizationId/gmail/drafts/send", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user } } = await getAuthUserFresh(accessToken);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const draftId = (body.draftId || '').toString().trim();
    if (!draftId) return c.json({ error: 'draftId が必要です' }, 400);

    // approval が共有されていれば所有者を一致確認
    const { data: appr } = await supabase
      .from('gmail_draft_approvals').select('draft_owner_user_id')
      .eq('organization_id', organizationId).eq('draft_id', draftId).maybeSingle();
    if (appr && appr.draft_owner_user_id !== user.id) {
      return c.json({ error: '送信できるのは下書き作成者のみです' }, 403);
    }

    const tokInfo = await getUserGmailAccessToken(supabase, user.id);
    if ('error' in tokInfo) return c.json({ error: tokInfo.error }, 400);

    const sendRes = await gmailFetch(tokInfo.token, '/users/me/drafts/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: draftId }),
    });
    if (!sendRes.ok) {
      const t = await sendRes.text();
      return c.json({ error: `送信失敗 (${sendRes.status}): ${t}` }, 500);
    }

    // 共有レコードを更新
    await supabase.from('gmail_draft_approvals')
      .update({ sent_at: new Date().toISOString() })
      .eq('organization_id', organizationId).eq('draft_id', draftId);

    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// プロジェクト更新
app.put("/make-server-04680042/projects/:organizationId/:projectId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const { title, description, status, priority, startDate, dueDate, assigneeIds, department, departments } = await c.req.json();
    // 担当部門（複数）。後方互換で単一 department も受け付ける
    const deptArray: string[] = Array.isArray(departments)
      ? departments.filter((d: any) => typeof d === 'string' && d)
      : (department ? [department] : []);

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 認可: 案件の編集 (担当者の変更を含む) は案件の所属団体のメンバーのみ
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'この案件にアクセスする権限がありません' }, 403);
    }
    if (access.level !== 'owner-org') {
      return c.json({ error: '他団体の案件は編集できません' }, 403);
    }

    // 担当者は団体のメンバーか接続済み団体のメンバーに限る (現在の担当者はそのまま残せる)
    if (assigneeIds != null && !Array.isArray(assigneeIds)) {
      return c.json({ error: '担当者の指定が不正です' }, 400);
    }
    if (assigneeIds && assigneeIds.length > 0) {
      const { data: currentAssignees, error: currentAssigneesError } = await supabase
        .from('project_assignees')
        .select('user_id')
        .eq('project_id', projectId);
      if (currentAssigneesError) {
        console.error('Project assignees fetch error:', currentAssigneesError);
        return c.json({ error: 'プロジェクトの更新に失敗しました' }, 500);
      }
      const invalidAssigneeIds = await findInvalidAssigneeIds(
        supabase, access.project.organization_id, assigneeIds,
        (currentAssignees || []).map((a: { user_id: string }) => a.user_id),
      );
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    // プロジェクト更新
    const { error: updateError } = await supabase
      .from('projects')
      .update({
        title,
        description: description || '',
        status: status || 'in-progress',
        priority: priority || 'medium',
        start_date: startDate || null,
        due_date: dueDate || null,
        departments: deptArray,
        department: deptArray[0] || null,
      })
      .eq('id', projectId);

    if (updateError) {
      console.error('Project update error:', updateError);
      return c.json({ error: 'プロジェクトの更新に失敗しました' }, 500);
    }

    // 担当者を更新（既存を削除して再挿入）
    await supabase
      .from('project_assignees')
      .delete()
      .eq('project_id', projectId);

    if (assigneeIds && assigneeIds.length > 0) {
      const assigneeInserts = assigneeIds.map((userId: string) => ({
        project_id: projectId,
        user_id: userId,
      }));

      await supabase
        .from('project_assignees')
        .insert(assigneeInserts);
    }

    console.log('Project updated:', projectId);

    return c.json({
      success: true,
      message: 'プロジェクトを更新しました',
    });

  } catch (error) {
    console.error('Update project error:', error);
    return c.json({ error: `プロジェクト更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロジェクト削除
app.delete("/make-server-04680042/projects/:organizationId/:projectId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 認可: 案件の削除は案件の所属団体のメンバーのみ
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'この案件にアクセスする権限がありません' }, 403);
    }
    if (access.level !== 'owner-org') {
      return c.json({ error: '他団体の案件は削除できません' }, 403);
    }

    // プロジェクト削除（CASCADE で関連データも削除される）
    const { error: deleteError } = await supabase
      .from('projects')
      .delete()
      .eq('id', projectId);

    if (deleteError) {
      console.error('Project delete error:', deleteError);
      return c.json({ error: 'プロジェクトの削除に失敗しました' }, 500);
    }

    console.log('Project deleted:', projectId);

    return c.json({
      success: true,
      message: 'プロジェクトを削除しました',
    });

  } catch (error) {
    console.error('Delete project error:', error);
    return c.json({ error: `プロジェクト削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// 案件コメント API
// =====================================================

// 案件コメント一覧取得
app.get("/make-server-04680042/projects/:organizationId/:projectId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const projectId = c.req.param('projectId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comments, error: commentsError } = await supabase
      .from('project_comments')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: true });

    if (commentsError) {
      console.error('Project comments fetch error:', commentsError);
      return c.json({ error: 'コメントの取得に失敗しました' }, 500);
    }

    // 各コメントにユーザー名を追加
    const commentsWithUser = await Promise.all(
      (comments || []).map(async (comment) => {
        const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
        return {
          id: comment.id,
          project_id: comment.project_id,
          user_id: comment.user_id,
          content: comment.content,
          created_at: comment.created_at,
          updated_at: comment.updated_at || comment.created_at,
          userName: userData?.user?.user_metadata?.name || 'Unknown',
          isOwn: comment.user_id === user.id,
        };
      })
    );

    return c.json({
      success: true,
      comments: commentsWithUser,
    });

  } catch (error) {
    console.error('Get project comments error:', error);
    return c.json({ error: `コメント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 案件コメント追加
app.post("/make-server-04680042/projects/:organizationId/:projectId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // プロジェクト情報取得
    const { data: project } = await supabase
      .from('projects')
      .select('title')
      .eq('id', projectId)
      .single();

    if (!project) {
      return c.json({ error: '案件が見つかりません' }, 404);
    }

    // コメント作成
    const { data: comment, error: commentError } = await supabase
      .from('project_comments')
      .insert({
        project_id: projectId,
        user_id: user.id,
        content: content.trim(),
      })
      .select()
      .single();

    if (commentError) {
      console.error('Project comment creation error:', commentError);
      return c.json({ error: 'コメントの追加に失敗しました' }, 500);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase.auth.admin.getUserById(user.id);
    const commenterName = userData?.user?.user_metadata?.name || 'Unknown';

    // プロジェクト担当者と作成者に通知を送信
    const { data: projectData } = await supabase
      .from('projects')
      .select('created_by')
      .eq('id', projectId)
      .single();

    const { data: assignees } = await supabase
      .from('project_assignees')
      .select('user_id')
      .eq('project_id', projectId);

    // 通知を送信する対象者を集める（コメント者自身を除く）
    const notificationTargets = new Set<string>();

    if (projectData?.created_by && projectData.created_by !== user.id) {
      notificationTargets.add(projectData.created_by);
    }

    if (assignees) {
      for (const assignee of assignees) {
        if (assignee.user_id !== user.id) {
          notificationTargets.add(assignee.user_id);
        }
      }
    }

    // 通知を送信
    const notificationMessage = content.trim().length > 50
      ? content.trim().substring(0, 50) + '...'
      : content.trim();

    for (const targetUserId of notificationTargets) {
      await createNotification(
        supabase,
        targetUserId,
        organizationId,
        'project_comment',
        '案件にコメントが追加されました',
        `${commenterName}さんが「${project.title}」にコメントしました: ${notificationMessage}`,
        user.id,
        `/projects/${projectId}`
      );
    }

    return c.json({
      success: true,
      comment: {
        id: comment.id,
        project_id: comment.project_id,
        user_id: comment.user_id,
        content: comment.content,
        created_at: comment.created_at,
        updated_at: comment.updated_at || comment.created_at,
        userName: commenterName,
        isOwn: true,
      },
    });

  } catch (error) {
    console.error('Create project comment error:', error);
    return c.json({ error: `コメント作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 案件コメント（ノート）編集
app.put("/make-server-04680042/projects/:organizationId/:projectId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const commentId = c.req.param('commentId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'ノート内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメントの所有者確認
    const { data: existingComment, error: fetchError } = await supabase
      .from('project_comments')
      .select('user_id')
      .eq('id', commentId)
      .single();

    if (fetchError || !existingComment) {
      return c.json({ error: 'ノートが見つかりません' }, 404);
    }

    if (existingComment.user_id !== user.id) {
      return c.json({ error: '自分のノートのみ編集できます' }, 403);
    }

    // コメント更新
    const { data: updatedComment, error: updateError } = await supabase
      .from('project_comments')
      .update({
        content: content.trim(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', commentId)
      .select()
      .single();

    if (updateError) {
      console.error('Project comment update error:', updateError);
      return c.json({ error: 'ノートの更新に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      comment: updatedComment,
    });

  } catch (error) {
    console.error('Update project comment error:', error);
    return c.json({ error: `ノート更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// タスク API
// =====================================================

// タスク作成
app.post("/make-server-04680042/projects/:organizationId/:projectId/tasks", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const { title, description, dueDate, location, assigneeIds, sendNotification } = await c.req.json();
    const shouldNotify = sendNotification !== false;

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title) {
      return c.json({ error: 'タスク名は必須です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 認可: タスクの追加 (担当者の指定と担当通知を含む) は案件の所属団体のメンバーのみ
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'この案件にアクセスする権限がありません' }, 403);
    }
    if (access.level !== 'owner-org') {
      return c.json({ error: '他団体の案件にはタスクを追加できません' }, 403);
    }

    // 担当者は団体のメンバーか接続済み団体のメンバーに限る (任意のユーザーへ通知を送れないように)
    if (assigneeIds != null && !Array.isArray(assigneeIds)) {
      return c.json({ error: '担当者の指定が不正です' }, 400);
    }
    if (assigneeIds && assigneeIds.length > 0) {
      const invalidAssigneeIds = await findInvalidAssigneeIds(supabase, access.project.organization_id, assigneeIds);
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    // 1. まずTodoを作成
    const { data: todo, error: todoError } = await supabase
      .from('todos')
      .insert({
        organization_id: organizationId,
        title,
        description: description || '',
        due_date: dueDate || null,
        location: location || '',
        project_id: projectId,
        completed: false,
        created_by: user.id,
      })
      .select()
      .single();

    if (todoError) {
      console.error('Todo creation error:', todoError);
      return c.json({ error: 'タスクの作成に失敗しました' }, 500);
    }

    // 2. プロジェクトタスクを作成（todo_idを紐付け）
    const { data: task, error: taskError } = await supabase
      .from('project_tasks')
      .insert({
        project_id: projectId,
        todo_id: todo.id,
        title,
        description: description || '',
        due_date: dueDate || null,
        location: location || '',
        created_by: user.id,
      })
      .select()
      .single();

    if (taskError) {
      console.error('Task creation error:', taskError);
      // Todoを削除（ロールバック）
      await supabase.from('todos').delete().eq('id', todo.id);
      return c.json({ error: 'タスクの作成に失敗しました' }, 500);
    }

    // 3. 担当者追加（両方のテーブルに）
    const creatorName = user.user_metadata?.name || user.email;

    if (assigneeIds && assigneeIds.length > 0) {
      // project_task_assignees
      const taskAssigneeInserts = assigneeIds.map((userId: string) => ({
        task_id: task.id,
        user_id: userId,
      }));
      await supabase.from('task_assignees').insert(taskAssigneeInserts);

      // todo_assignees
      const todoAssigneeInserts = assigneeIds.map((userId: string) => ({
        todo_id: todo.id,
        user_id: userId,
      }));
      await supabase.from('todo_assignees').insert(todoAssigneeInserts);

      // 担当者（自分以外）に通知を送信
      if (shouldNotify) {
        for (const assigneeId of assigneeIds) {
          if (assigneeId !== user.id) {
            await createNotification(
              supabase,
              assigneeId,
              organizationId,
              'task_assigned',
              'タスクが割り当てられました',
              `${creatorName}さんから「${title}」が割り当てられました`,
              user.id,
              creatorName,
              task.id,
              'todo'
            );
          }
        }
      }
    }

    // プロジェクトの進捗を更新
    await updateProjectProgress(supabase, projectId);

    console.log('Task created:', task.id, 'Todo created:', todo.id);

    return c.json({
      success: true,
      message: 'タスクを作成しました',
      task: task,
    });

  } catch (error) {
    console.error('Create task error:', error);
    return c.json({ error: `タスク作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスク詳細取得
app.get("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const taskId = c.req.param('taskId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // タスク取得
    const { data: task, error: taskError } = await supabase
      .from('project_tasks')
      .select('*')
      .eq('id', taskId)
      .single();

    if (taskError || !task) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }

    // 担当者取得
    const { data: assignees } = await supabase
      .from('task_assignees')
      .select('user_id')
      .eq('task_id', taskId);

    const assigneeDetails = await Promise.all(
      (assignees || []).map(async (a: { user_id: string }) => {
        const { data: userData } = await supabase.auth.admin.getUserById(a.user_id);
        return {
          id: a.user_id,
          name: userData?.user?.user_metadata?.name || 'Unknown',
        };
      })
    );

    // 作成者の名前を取得
    const { data: creatorData } = await supabase.auth.admin.getUserById(task.created_by);

    return c.json({
      success: true,
      task: {
        ...task,
        assignees: assigneeDetails,
        createdByName: creatorData?.user?.user_metadata?.name || 'Unknown',
      },
    });

  } catch (error) {
    console.error('Get task error:', error);
    return c.json({ error: `タスク取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスク更新
app.put("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');
    const { title, description, completed, dueDate, location, assigneeIds } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // タスクを取得してtodo_idを確認（履歴記録用に現在の値も取得）
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, title, description, completed, due_date, location, project_id')
      .eq('id', taskId)
      .single();

    // 組織IDを取得
    const organizationId = c.req.param('organizationId');

    // 認可: パスの案件のタスクであること + 案件へのアクセス権
    // 他団体の案件 (cross-org) は完了状態の切り替えのみ。内容・担当者の変更は案件の所属団体のメンバーのみ
    if (!task || task.project_id !== projectId) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }
    if (access.level !== 'owner-org'
      && (title !== undefined || description !== undefined || dueDate !== undefined || location !== undefined || assigneeIds !== undefined)) {
      return c.json({ error: '他団体の案件のタスクは完了状態の切り替えのみできます' }, 403);
    }

    // 担当者は団体のメンバーか接続済み団体のメンバーに限る (現在の担当者はそのまま残せる)
    if (assigneeIds !== undefined) {
      if (!Array.isArray(assigneeIds)) {
        return c.json({ error: '担当者の指定が不正です' }, 400);
      }
      const { data: currentTaskAssignees, error: currentTaskAssigneesError } = await supabase
        .from('task_assignees')
        .select('user_id')
        .eq('task_id', taskId);
      if (currentTaskAssigneesError) {
        console.error('Task assignees fetch error:', currentTaskAssigneesError);
        return c.json({ error: 'タスクの更新に失敗しました' }, 500);
      }
      const invalidAssigneeIds = await findInvalidAssigneeIds(
        supabase, access.project.organization_id, assigneeIds,
        (currentTaskAssignees || []).map((a: { user_id: string }) => a.user_id),
      );
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    const userName = user.user_metadata?.name || user.email || 'Unknown';

    // 履歴記録用のtodoId（todo_idがある場合はそれを使用、ない場合はtaskIdを使用）
    const historyTodoId = task?.todo_id || taskId;

    // 更新データを構築
    const updateData: Record<string, unknown> = {};
    if (title !== undefined) updateData.title = title;
    if (description !== undefined) updateData.description = description;
    if (completed !== undefined) updateData.completed = completed;
    if (dueDate !== undefined) updateData.due_date = dueDate || null;
    if (location !== undefined) updateData.location = location;

    // タスク更新
    const { error: updateError } = await supabase
      .from('project_tasks')
      .update(updateData)
      .eq('id', taskId);

    if (updateError) {
      console.error('Task update error:', updateError);
      return c.json({ error: 'タスクの更新に失敗しました' }, 500);
    }

    // 編集履歴を記録
    if (task) {
      // completedの変更（ステータス変更）
      if (completed !== undefined && task.completed !== completed) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'status_change',
          user.id,
          userName,
          'completed',
          String(task.completed),
          String(completed)
        );
      }

      // タイトルの変更
      if (title !== undefined && task.title !== title) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'edit',
          user.id,
          userName,
          'title',
          task.title || '',
          title
        );
      }

      // 説明の変更
      if (description !== undefined && task.description !== description) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'edit',
          user.id,
          userName,
          'description',
          task.description || '',
          description
        );
      }

      // 期限の変更
      if (dueDate !== undefined && task.due_date !== dueDate) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'edit',
          user.id,
          userName,
          'due_date',
          task.due_date?.split('T')[0] || '',
          dueDate || ''
        );
      }

      // 場所の変更
      if (location !== undefined && task.location !== location) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'edit',
          user.id,
          userName,
          'location',
          task.location || '',
          location
        );
      }
    }

    // 紐付けられたTodoも同期更新
    if (task?.todo_id) {
      const todoUpdateData: Record<string, unknown> = {};
      if (title !== undefined) todoUpdateData.title = title;
      if (description !== undefined) todoUpdateData.description = description;
      if (completed !== undefined) todoUpdateData.completed = completed;
      if (dueDate !== undefined) todoUpdateData.due_date = dueDate || null;
      if (location !== undefined) todoUpdateData.location = location;

      await supabase
        .from('todos')
        .update(todoUpdateData)
        .eq('id', task.todo_id);
    }

    // 担当者を更新（assigneeIdsが指定された場合のみ）
    if (assigneeIds !== undefined) {
      // 既存の担当者を取得（履歴記録用に名前も取得）
      const { data: existingAssignees } = await supabase
        .from('task_assignees')
        .select('user_id')
        .eq('task_id', taskId);
      const existingIds = (existingAssignees || []).map(a => a.user_id);

      // 担当者名を取得する関数
      const getAssigneeNames = async (userIds: string[]) => {
        if (userIds.length === 0) return [];
        const { data: users } = await supabase
          .from('organization_members')
          .select('user_id, user_name')
          .in('user_id', userIds);
        return users?.map(u => u.user_name) || [];
      };

      // 履歴記録用：変更前後の担当者名を取得
      const oldAssigneeNames = await getAssigneeNames(existingIds);
      const newAssigneeNames = await getAssigneeNames(assigneeIds);

      // 担当者が変更されたか確認
      const assigneesChanged = JSON.stringify(existingIds.sort()) !== JSON.stringify([...assigneeIds].sort());

      // project_task_assignees
      await supabase.from('task_assignees').delete().eq('task_id', taskId);
      if (assigneeIds.length > 0) {
        const taskAssigneeInserts = assigneeIds.map((userId: string) => ({
          task_id: taskId,
          user_id: userId,
        }));
        await supabase.from('task_assignees').insert(taskAssigneeInserts);
      }

      // todo_assignees（紐付けられたTodoがある場合）
      if (task?.todo_id) {
        await supabase.from('todo_assignees').delete().eq('todo_id', task.todo_id);
        if (assigneeIds.length > 0) {
          const todoAssigneeInserts = assigneeIds.map((userId: string) => ({
            todo_id: task.todo_id,
            user_id: userId,
          }));
          await supabase.from('todo_assignees').insert(todoAssigneeInserts);
        }
      }

      // 担当者変更の履歴を記録
      if (assigneesChanged) {
        await recordTaskHistory(
          organizationId,
          historyTodoId,
          'edit',
          user.id,
          userName,
          'assignees',
          oldAssigneeNames.join(', ') || '(未設定)',
          newAssigneeNames.join(', ') || '(未設定)'
        );
      }

      // 新しく追加された担当者に通知を送信
      const assignerName = user.user_metadata?.name || user.email;
      const taskTitle = title || '（タスク）';

      for (const assigneeId of assigneeIds) {
        if (!existingIds.includes(assigneeId) && assigneeId !== user.id) {
          await createNotification(
            supabase,
            assigneeId,
            organizationId,
            'task_assigned',
            'タスクが割り当てられました',
            `${assignerName}さんから「${taskTitle}」が割り当てられました`,
            user.id,
            assignerName,
            taskId,
            'todo'
          );
        }
      }
    }

    // プロジェクトの進捗を更新
    await updateProjectProgress(supabase, projectId);

    console.log('Task updated:', taskId);

    return c.json({
      success: true,
      message: 'タスクを更新しました',
    });

  } catch (error) {
    console.error('Update task error:', error);
    return c.json({ error: `タスク更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスク削除
app.delete("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 紐付けられたTodoを取得
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', taskId)
      .single();

    // 認可: パスの案件のタスクであること + タスクの削除は案件の所属団体のメンバーのみ
    if (!task || task.project_id !== projectId) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }
    if (access.level !== 'owner-org') {
      return c.json({ error: '他団体の案件のタスクは削除できません' }, 403);
    }

    // タスク削除
    const { error: deleteError } = await supabase
      .from('project_tasks')
      .delete()
      .eq('id', taskId);

    if (deleteError) {
      console.error('Task delete error:', deleteError);
      return c.json({ error: 'タスクの削除に失敗しました' }, 500);
    }

    // 紐付けられたTodoも削除
    if (task?.todo_id) {
      await supabase.from('todo_assignees').delete().eq('todo_id', task.todo_id);
      await supabase.from('todo_comments').delete().eq('todo_id', task.todo_id);
      await supabase.from('todos').delete().eq('id', task.todo_id);
    }

    // プロジェクトの進捗を更新
    await updateProjectProgress(supabase, projectId);

    console.log('Task deleted:', taskId);

    return c.json({
      success: true,
      message: 'タスクを削除しました',
    });

  } catch (error) {
    console.error('Delete task error:', error);
    return c.json({ error: `タスク削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロジェクトの進捗を更新するヘルパー関数
async function updateProjectProgress(supabase: ReturnType<typeof createClient>, projectId: string) {
  const { data: tasks } = await supabase
    .from('project_tasks')
    .select('completed')
    .eq('project_id', projectId);

  if (tasks && tasks.length > 0) {
    const completedCount = tasks.filter((t: { completed: boolean }) => t.completed).length;
    const progress = Math.round((completedCount / tasks.length) * 100);

    await supabase
      .from('projects')
      .update({ progress })
      .eq('id', projectId);
  } else {
    await supabase
      .from('projects')
      .update({ progress: 0 })
      .eq('id', projectId);
  }
}

// =====================================================
// タスクコメント API
// =====================================================

// タスクコメント一覧取得
app.get("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // タスクから紐付けられたtodo_idを取得
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', taskId)
      .single();

    // 認可: パスの案件のタスクであること + 案件へのアクセス権 (他団体の案件も閲覧可)
    if (!task || task.project_id !== projectId) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }
    if (!(await getProjectAccess(supabase, user.id, organizationId, projectId))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // コメント取得（todo_commentsテーブルから）
    let comments: any[] = [];
    if (task?.todo_id) {
      const { data: todoComments, error: commentsError } = await supabase
        .from('todo_comments')
        .select('*')
        .eq('todo_id', task.todo_id)
        .order('created_at', { ascending: true });

      if (commentsError) {
        console.error('Task comments fetch error:', commentsError);
        return c.json({ error: 'コメントの取得に失敗しました' }, 500);
      }
      comments = todoComments || [];
    }

    // 各コメントにユーザー名を追加 (投稿者の名前をまとめて 1 回で取得。以前はコメントごとに Auth へ getUserById)
    const commenterProfiles = await fetchProfilesMap(supabase, comments.map((comment) => comment.user_id));
    const commentsWithUser = comments.map((comment) => ({
      id: comment.id,
      task_id: taskId,
      user_id: comment.user_id,
      content: comment.content,
      created_at: comment.created_at,
      updated_at: comment.created_at,
      userName: commenterProfiles.get(comment.user_id)?.user_metadata?.name || 'Unknown',
      isOwn: comment.user_id === user.id,
    }));

    return c.json({
      success: true,
      comments: commentsWithUser,
    });

  } catch (error) {
    console.error('Get task comments error:', error);
    return c.json({ error: `コメント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスクコメント追加
app.post("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // タスクから紐付けられたtodo_idとタイトルを取得
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, title, project_id')
      .eq('id', taskId)
      .single();

    // 認可: パスの案件のタスクであること + 案件へのアクセス権 (他団体の案件にもコメント可)
    if (!task?.todo_id || task.project_id !== projectId) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }
    if (!(await getProjectAccess(supabase, user.id, organizationId, projectId))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // コメント作成（todo_commentsテーブルに）
    const { data: comment, error: commentError } = await supabase
      .from('todo_comments')
      .insert({
        organization_id: organizationId,
        todo_id: task.todo_id,
        user_id: user.id,
        content: content.trim(),
      })
      .select()
      .single();

    if (commentError) {
      console.error('Task comment creation error:', commentError);
      return c.json({ error: 'コメントの追加に失敗しました' }, 500);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase.auth.admin.getUserById(user.id);
    const commenterName = userData?.user?.user_metadata?.name || 'Unknown';

    // タスクの担当者と作成者を取得して通知を送信
    const { data: todoData } = await supabase
      .from('todos')
      .select('created_by')
      .eq('id', task.todo_id)
      .single();

    const { data: assignees } = await supabase
      .from('todo_assignees')
      .select('user_id')
      .eq('todo_id', task.todo_id);

    // 通知を送信する対象者を集める（コメント者自身を除く）
    const notificationTargets = new Set<string>();

    // タスク作成者を追加
    if (todoData?.created_by && todoData.created_by !== user.id) {
      notificationTargets.add(todoData.created_by);
    }

    // 担当者を追加
    if (assignees) {
      for (const assignee of assignees) {
        if (assignee.user_id !== user.id) {
          notificationTargets.add(assignee.user_id);
        }
      }
    }

    // 通知を送信
    const notificationMessage = content.trim().length > 50
      ? content.trim().substring(0, 50) + '...'
      : content.trim();

    for (const targetUserId of notificationTargets) {
      await createNotification(
        supabase,
        targetUserId,
        organizationId,
        'task_comment',
        'タスクにコメントがつきました',
        `${commenterName}さんが「${task.title}」にコメント: ${notificationMessage}`,
        user.id,
        commenterName,
        taskId,
        'todo'
      );
    }

    console.log('Task comment added:', comment.id);

    return c.json({
      success: true,
      message: 'コメントを追加しました',
      comment: {
        id: comment.id,
        task_id: taskId,
        user_id: comment.user_id,
        content: comment.content,
        created_at: comment.created_at,
        updated_at: comment.created_at,
        userName: commenterName,
        isOwn: true,
      },
    });

  } catch (error) {
    console.error('Add task comment error:', error);
    return c.json({ error: `コメント追加中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスクコメント編集
app.put("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');
    const commentId = c.req.param('commentId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得（todo_commentsテーブルから）
    const { data: comment, error: commentError } = await supabase
      .from('todo_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 認可: パスの案件のタスクのコメントであること + 案件へのアクセス権
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', taskId)
      .single();
    if (!task?.todo_id || task.project_id !== projectId || comment.todo_id !== task.todo_id) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }
    if (!(await getProjectAccess(supabase, user.id, organizationId, projectId))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // 編集権限チェック（自分のコメントのみ）
    if (comment.user_id !== user.id) {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    // コメント更新
    const { error: updateError } = await supabase
      .from('todo_comments')
      .update({
        content: content.trim(),
      })
      .eq('id', commentId);

    if (updateError) {
      console.error('Task comment update error:', updateError);
      return c.json({ error: 'コメントの更新に失敗しました' }, 500);
    }

    console.log('Task comment updated:', commentId);

    return c.json({
      success: true,
      message: 'コメントを更新しました',
    });

  } catch (error) {
    console.error('Update task comment error:', error);
    return c.json({ error: `コメント更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// タスクコメント削除
app.delete("/make-server-04680042/projects/:organizationId/:projectId/tasks/:taskId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const taskId = c.req.param('taskId');
    const commentId = c.req.param('commentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー認証確認
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得（todo_commentsテーブルから）
    const { data: comment, error: commentError } = await supabase
      .from('todo_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 認可: パスの案件のタスクのコメントであること + 案件へのアクセス権
    const { data: task } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', taskId)
      .single();
    if (!task?.todo_id || task.project_id !== projectId || comment.todo_id !== task.todo_id) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // 削除権限チェック（自分のコメントまたは案件の所属団体の管理者。他団体の管理者は他人のコメントを削除できない）
    const isProjectOrgAdmin = access.level === 'owner-org'
      && (await getOrgMemberRole(supabase, user.id, access.project.organization_id)) === 'admin';

    if (comment.user_id !== user.id && !isProjectOrgAdmin) {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // コメント削除
    const { error: deleteError } = await supabase
      .from('todo_comments')
      .delete()
      .eq('id', commentId);

    if (deleteError) {
      console.error('Task comment delete error:', deleteError);
      return c.json({ error: 'コメントの削除に失敗しました' }, 500);
    }

    console.log('Task comment deleted:', commentId);

    return c.json({
      success: true,
      message: 'コメントを削除しました',
    });

  } catch (error) {
    console.error('Delete task comment error:', error);
    return c.json({ error: `コメント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================
// プロジェクトノートAPI
// =====================

// ノート一覧取得
app.get("/make-server-04680042/projects/:organizationId/:projectId/notes", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // ノート一覧取得
    const { data: notes, error: notesError } = await supabase
      .from('project_notes')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });

    if (notesError) {
      console.error('Fetch notes error:', notesError);
      return c.json({ error: 'ノートの取得に失敗しました' }, 500);
    }

    // 作成者名を取得
    const notesWithCreator = await Promise.all((notes || []).map(async (note) => {
      const { data: creatorData } = await supabase.auth.admin.getUserById(note.created_by);
      return {
        ...note,
        createdByName: creatorData?.user?.user_metadata?.name || 'Unknown',
      };
    }));

    return c.json({
      success: true,
      notes: notesWithCreator,
    });

  } catch (error) {
    console.error('Get notes error:', error);
    return c.json({ error: `ノート取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノート作成
app.post("/make-server-04680042/projects/:organizationId/:projectId/notes", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const { title, content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title) {
      return c.json({ error: 'タイトルは必須です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // ノート作成
    const { data: note, error: createError } = await supabase
      .from('project_notes')
      .insert({
        project_id: projectId,
        title,
        content: content || '',
        created_by: user.id,
      })
      .select()
      .single();

    if (createError) {
      console.error('Create note error:', createError);
      return c.json({ error: 'ノートの作成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'ノートを作成しました',
      note: {
        ...note,
        createdByName: user.user_metadata?.name || 'Unknown',
      },
    });

  } catch (error) {
    console.error('Create note error:', error);
    return c.json({ error: `ノート作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノート更新
app.put("/make-server-04680042/projects/:organizationId/:projectId/notes/:noteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const noteId = c.req.param('noteId');
    const { title, content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // ノート更新
    const updateData: any = { updated_at: new Date().toISOString() };
    if (title !== undefined) updateData.title = title;
    if (content !== undefined) updateData.content = content;

    const { data: note, error: updateError } = await supabase
      .from('project_notes')
      .update(updateData)
      .eq('id', noteId)
      .select()
      .single();

    if (updateError) {
      console.error('Update note error:', updateError);
      return c.json({ error: 'ノートの更新に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'ノートを更新しました',
      note,
    });

  } catch (error) {
    console.error('Update note error:', error);
    return c.json({ error: `ノート更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノート削除
app.delete("/make-server-04680042/projects/:organizationId/:projectId/notes/:noteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const noteId = c.req.param('noteId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ノート取得
    const { data: note } = await supabase
      .from('project_notes')
      .select('created_by')
      .eq('id', noteId)
      .single();

    if (!note) {
      return c.json({ error: 'ノートが見つかりません' }, 404);
    }

    // 削除権限チェック（作成者または管理者）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (note.created_by !== user.id && membership?.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // ノート削除
    const { error: deleteError } = await supabase
      .from('project_notes')
      .delete()
      .eq('id', noteId);

    if (deleteError) {
      console.error('Delete note error:', deleteError);
      return c.json({ error: 'ノートの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'ノートを削除しました',
    });

  } catch (error) {
    console.error('Delete note error:', error);
    return c.json({ error: `ノート削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノートコメント一覧取得
app.get("/make-server-04680042/projects/:organizationId/:projectId/notes/:noteId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const noteId = c.req.param('noteId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // コメント一覧取得
    const { data: comments, error: commentsError } = await supabase
      .from('project_note_comments')
      .select('*')
      .eq('note_id', noteId)
      .order('created_at', { ascending: true });

    if (commentsError) {
      console.error('Fetch note comments error:', commentsError);
      return c.json({ error: 'コメントの取得に失敗しました' }, 500);
    }

    // ユーザー名を取得
    const commentsWithUser = await Promise.all((comments || []).map(async (comment) => {
      const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
      return {
        ...comment,
        userName: userData?.user?.user_metadata?.name || 'Unknown',
      };
    }));

    return c.json({
      success: true,
      comments: commentsWithUser,
    });

  } catch (error) {
    console.error('Get note comments error:', error);
    return c.json({ error: `コメント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノートコメント作成
app.post("/make-server-04680042/projects/:organizationId/:projectId/notes/:noteId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const noteId = c.req.param('noteId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || !content.trim()) {
      return c.json({ error: 'コメント内容は必須です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // コメント作成
    const { data: comment, error: createError } = await supabase
      .from('project_note_comments')
      .insert({
        note_id: noteId,
        user_id: user.id,
        content: content.trim(),
      })
      .select()
      .single();

    if (createError) {
      console.error('Create note comment error:', createError);
      return c.json({ error: 'コメントの作成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'コメントを追加しました',
      comment: {
        ...comment,
        userName: user.user_metadata?.name || 'Unknown',
      },
    });

  } catch (error) {
    console.error('Create note comment error:', error);
    return c.json({ error: `コメント作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ノートコメント削除
app.delete("/make-server-04680042/projects/:organizationId/:projectId/notes/:noteId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const commentId = c.req.param('commentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comment } = await supabase
      .from('project_note_comments')
      .select('user_id')
      .eq('id', commentId)
      .single();

    if (!comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 削除権限チェック（作成者または管理者）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (comment.user_id !== user.id && membership?.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // コメント削除
    const { error: deleteError } = await supabase
      .from('project_note_comments')
      .delete()
      .eq('id', commentId);

    if (deleteError) {
      console.error('Delete note comment error:', deleteError);
      return c.json({ error: 'コメントの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'コメントを削除しました',
    });

  } catch (error) {
    console.error('Delete note comment error:', error);
    return c.json({ error: `コメント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================
// Todoリスト（タスク）API
// =====================

// カテゴリ一覧取得
app.get("/make-server-04680042/todos/:organizationId/categories", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // カテゴリ取得（自分が作成したカテゴリのみ）
    const { data: categories, error: catError } = await supabase
      .from('todo_categories')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('created_by', user.id)
      .order('created_at', { ascending: true });

    if (catError) {
      console.error('Categories fetch error:', catError);
      return c.json({ error: 'カテゴリの取得に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      categories: categories || [],
    });

  } catch (error) {
    console.error('Get categories error:', error);
    return c.json({ error: `カテゴリ取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// カテゴリ作成
app.post("/make-server-04680042/todos/:organizationId/categories", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { name, color } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!name || name.trim() === '') {
      return c.json({ error: 'カテゴリ名を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // カテゴリ作成
    const { data: category, error: insertError } = await supabase
      .from('todo_categories')
      .insert({
        organization_id: organizationId,
        name: name.trim(),
        color: color || 'bg-gray-500',
        created_by: user.id,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Category insert error:', insertError);
      return c.json({ error: 'カテゴリの作成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      category,
    });

  } catch (error) {
    console.error('Create category error:', error);
    return c.json({ error: `カテゴリ作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// カテゴリ削除
app.delete("/make-server-04680042/todos/:organizationId/categories/:categoryId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const categoryId = c.req.param('categoryId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // カテゴリ削除（自分が作成したカテゴリのみ）
    const { error: deleteError } = await supabase
      .from('todo_categories')
      .delete()
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .eq('created_by', user.id);

    if (deleteError) {
      console.error('Category delete error:', deleteError);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'カテゴリを削除しました',
    });

  } catch (error) {
    console.error('Delete category error:', error);
    return c.json({ error: `カテゴリ削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoタスク一覧取得
app.get("/make-server-04680042/todos/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const filter = c.req.query('filter'); // 'my' (自分のタスク) or 'assigned' (割り当て済み)

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // Todoタスク取得
    const { data: todos, error: todosError } = await supabase
      .from('todos')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (todosError) {
      console.error('Todos fetch error:', todosError);
      return c.json({ error: 'タスクの取得に失敗しました' }, 500);
    }

    // ユーザー一覧を一度だけ取得（パフォーマンス向上）
    const { data: allUsers } = await supabase.auth.admin.listUsers({ perPage: 1000 });

    // 担当者情報を取得し、フィルタリング
    const todosWithDetails = await Promise.all((todos || []).map(async (todo) => {
      // 担当者取得
      const { data: assignees } = await supabase
        .from('todo_assignees')
        .select('user_id')
        .eq('todo_id', todo.id);

      const assigneeIds = (assignees || []).map(a => a.user_id);

      // 担当者のユーザー情報取得
      let assigneeDetails: { id: string; name: string }[] = [];
      if (assigneeIds.length > 0) {
        assigneeDetails = assigneeIds.map(id => {
          const u = allUsers?.users?.find(usr => usr.id === id);
          return {
            id,
            name: u?.user_metadata?.name || 'Unknown',
          };
        });
      }

      // 作成者のユーザー情報取得
      const creator = allUsers?.users?.find(usr => usr.id === todo.created_by);
      const creatorName = creator?.user_metadata?.name || 'Unknown';

      // プロジェクト情報取得
      let projectInfo = null;
      if (todo.project_id) {
        const { data: project } = await supabase
          .from('projects')
          .select('id, title')
          .eq('id', todo.project_id)
          .single();
        projectInfo = project;
      }

      // カテゴリ情報取得
      let categoryInfo = null;
      if (todo.category_id) {
        const { data: category } = await supabase
          .from('todo_categories')
          .select('id, name, color')
          .eq('id', todo.category_id)
          .single();
        categoryInfo = category;
      }

      return {
        ...todo,
        assignees: assigneeDetails,
        assigneeIds: assigneeIds,
        createdByName: creatorName,
        project: projectInfo,
        category: categoryInfo,
      };
    }));

    // 他団体Todoタスク（自分が担当者に含まれているもの）を取得
    let crossOrgTodos: any[] = [];
    try {
      const { data: myTodoAssignments } = await supabase
        .from('todo_assignees')
        .select('todo_id')
        .eq('user_id', user.id);

      if (myTodoAssignments && myTodoAssignments.length > 0) {
        const myTodoIds = myTodoAssignments.map((a: { todo_id: string }) => a.todo_id);
        const ownTodoIds = (todos || []).map((t: { id: string }) => t.id);
        const crossOrgTodoIds = myTodoIds.filter((id: string) => !ownTodoIds.includes(id));

        if (crossOrgTodoIds.length > 0) {
          const { data: crossTodos } = await supabase
            .from('todos')
            .select('*')
            .in('id', crossOrgTodoIds)
            .order('created_at', { ascending: false });

          if (crossTodos && crossTodos.length > 0) {
            const orgNameMap = await fetchOrganizationNames(
              supabase, crossTodos.map((t: { organization_id: string }) => t.organization_id),
            ).catch((orgError) => {
              console.error('Cross-org todo organization names fetch error:', orgError);
              return new Map<string, string>();
            });

            crossOrgTodos = await Promise.all(crossTodos.map(async (todo: any) => {
              const { data: assignees } = await supabase
                .from('todo_assignees')
                .select('user_id')
                .eq('todo_id', todo.id);

              const assigneeIds = (assignees || []).map((a: { user_id: string }) => a.user_id);
              const assigneeDetails = assigneeIds.map((id: string) => {
                const u = allUsers?.users?.find((usr: any) => usr.id === id);
                return { id, name: u?.user_metadata?.name || 'Unknown' };
              });

              const creator = allUsers?.users?.find((usr: any) => usr.id === todo.created_by);

              let projectInfo = null;
              if (todo.project_id) {
                const { data: project } = await supabase
                  .from('projects')
                  .select('id, title')
                  .eq('id', todo.project_id)
                  .single();
                projectInfo = project;
              }

              let categoryInfo = null;
              if (todo.category_id) {
                const { data: category } = await supabase
                  .from('todo_categories')
                  .select('id, name, color')
                  .eq('id', todo.category_id)
                  .single();
                categoryInfo = category;
              }

              return {
                ...todo,
                assignees: assigneeDetails,
                assigneeIds,
                createdByName: creator?.user_metadata?.name || 'Unknown',
                project: projectInfo,
                category: categoryInfo,
                source_organization_id: todo.organization_id,
                source_organization_name: orgNameMap.get(todo.organization_id) || 'Unknown',
              };
            }));
          }
        }
      }
    } catch (crossOrgError) {
      console.error('Cross-org todos fetch error:', crossOrgError);
    }

    const allTodos = [...todosWithDetails, ...crossOrgTodos];

    // フィルタリング
    let filteredTodos;
    if (filter === 'all') {
      // すべてのタスク（カレンダー表示用）
      filteredTodos = allTodos;
    } else if (filter === 'assigned') {
      // 割り当て済み: 自分が作成したが、自分が担当者ではないタスク
      filteredTodos = allTodos.filter(todo => {
        return todo.created_by === user.id && !todo.assigneeIds.includes(user.id);
      });
    } else {
      // デフォルト（my）: 自分が担当者に含まれているタスク
      filteredTodos = allTodos.filter(todo => {
        return todo.assigneeIds.includes(user.id);
      });
    }

    return c.json({
      success: true,
      todos: filteredTodos,
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get todos error:', error);
    return c.json({ error: `タスク取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoタスク作成
app.post("/make-server-04680042/todos/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { title, description, dueDate, location, assigneeIds, projectId, categoryId } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title || title.trim() === '') {
      return c.json({ error: 'タイトルを入力してください' }, 400);
    }

    if (!assigneeIds || assigneeIds.length === 0) {
      return c.json({ error: '担当者を1人以上選択してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // Todoタスク作成
    const { data: todo, error: insertError } = await supabase
      .from('todos')
      .insert({
        organization_id: organizationId,
        title: title.trim(),
        description: description?.trim() || '',
        due_date: dueDate || null,
        location: location?.trim() || '',
        project_id: projectId || null,
        category_id: categoryId || null,
        completed: false,
        created_by: user.id,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Todo insert error:', insertError);
      return c.json({ error: 'タスクの作成に失敗しました' }, 500);
    }

    // 担当者を追加
    if (assigneeIds && assigneeIds.length > 0) {
      const assigneeRecords = assigneeIds.map((userId: string) => ({
        todo_id: todo.id,
        user_id: userId,
      }));

      const { error: assigneeError } = await supabase
        .from('todo_assignees')
        .insert(assigneeRecords);

      if (assigneeError) {
        console.error('Todo assignee insert error:', assigneeError);
      }
    }

    // プロジェクトにタスクとして追加（projectIdがある場合）
    if (projectId) {
      const { data: users } = await supabase.auth.admin.listUsers({ perPage: 1000 });
      const assigneeNames = (assigneeIds || []).map((id: string) => {
        const u = users?.users?.find(usr => usr.id === id);
        return {
          id,
          name: u?.user_metadata?.name || 'Unknown',
        };
      });

      const { error: projectTaskError } = await supabase
        .from('project_tasks')
        .insert({
          project_id: projectId,
          todo_id: todo.id,
          title: title.trim(),
          description: description?.trim() || '',
          due_date: dueDate || null,
          location: location?.trim() || '',
          completed: false,
          created_by: user.id,
        });

      if (projectTaskError) {
        console.error('Project task insert error:', projectTaskError);
      }

      // プロジェクトタスクの担当者も追加
      if (assigneeIds && assigneeIds.length > 0) {
        // まずproject_tasksのIDを取得
        const { data: projectTask } = await supabase
          .from('project_tasks')
          .select('id')
          .eq('todo_id', todo.id)
          .single();

        if (projectTask) {
          const taskAssigneeRecords = assigneeIds.map((userId: string) => ({
            task_id: projectTask.id,
            user_id: userId,
          }));

          await supabase
            .from('task_assignees')
            .insert(taskAssigneeRecords);
        }
      }

      // プロジェクトの進捗を更新
      await updateProjectProgress(supabase, projectId);
    }

    // 担当者（自分以外）に通知を送信
    const creatorName = user.user_metadata?.name || user.email;
    if (assigneeIds && assigneeIds.length > 0) {
      for (const assigneeId of assigneeIds) {
        if (assigneeId !== user.id) {
          await createNotification(
            supabase,
            assigneeId,
            organizationId,
            'task_assigned',
            'タスクが割り当てられました',
            `${creatorName}さんから「${title}」が割り当てられました`,
            user.id,
            creatorName,
            todo.id,
            'todo'
          );
        }
      }
    }

    console.log('Todo created:', todo.id);

    // タスク作成履歴を記録
    await recordTaskHistory(organizationId, todo.id, 'create', user.id, creatorName, undefined, undefined, title);

    return c.json({
      success: true,
      todo,
    });

  } catch (error) {
    console.error('Create todo error:', error);
    return c.json({ error: `タスク作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoタスク更新
app.put("/make-server-04680042/todos/:organizationId/:todoId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');
    const { title, description, dueDate, location, assigneeIds, projectId, categoryId, completed } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // ユーザー名を取得
    const userName = user.user_metadata?.name || user.email || 'Unknown';

    // 現在のタスク情報を取得（履歴記録用）
    const { data: currentTodo } = await supabase
      .from('todos')
      .select('title, description, due_date, location, completed, project_id, category_id')
      .eq('id', todoId)
      .single();

    // 現在の担当者を取得
    const { data: currentAssignees } = await supabase
      .from('todo_assignees')
      .select('user_id, users(name)')
      .eq('todo_id', todoId);
    const currentAssigneeNames = currentAssignees?.map((a: { users: { name: string } }) => a.users?.name).filter(Boolean) || [];

    // 更新データを構築
    const updateData: Record<string, unknown> = {};

    if (title !== undefined) updateData.title = title.trim();
    if (description !== undefined) updateData.description = description.trim();
    if (dueDate !== undefined) updateData.due_date = dueDate || null;
    if (location !== undefined) updateData.location = location.trim();
    if (projectId !== undefined) updateData.project_id = projectId || null;
    if (categoryId !== undefined) updateData.category_id = categoryId || null;
    if (completed !== undefined) updateData.completed = completed;

    // Todoタスク更新
    const { error: updateError } = await supabase
      .from('todos')
      .update(updateData)
      .eq('id', todoId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Todo update error:', updateError);
      return c.json({ error: 'タスクの更新に失敗しました' }, 500);
    }

    // 編集履歴を記録
    if (currentTodo) {
      // タイトル変更
      if (title !== undefined && title.trim() !== currentTodo.title) {
        await recordTaskHistory(organizationId, todoId, 'edit', user.id, userName, 'タイトル', currentTodo.title, title.trim());
      }
      // 説明変更
      if (description !== undefined && description.trim() !== (currentTodo.description || '')) {
        await recordTaskHistory(organizationId, todoId, 'edit', user.id, userName, '説明', currentTodo.description || '（なし）', description.trim() || '（なし）');
      }
      // 期限変更
      if (dueDate !== undefined && dueDate !== currentTodo.due_date) {
        const oldDate = currentTodo.due_date ? new Date(currentTodo.due_date).toLocaleDateString('ja-JP') : '（なし）';
        const newDate = dueDate ? new Date(dueDate).toLocaleDateString('ja-JP') : '（なし）';
        await recordTaskHistory(organizationId, todoId, 'edit', user.id, userName, '期限', oldDate, newDate);
      }
      // 場所変更
      if (location !== undefined && location.trim() !== (currentTodo.location || '')) {
        await recordTaskHistory(organizationId, todoId, 'edit', user.id, userName, '場所', currentTodo.location || '（なし）', location.trim() || '（なし）');
      }
      // 達成状況変更
      if (completed !== undefined && completed !== currentTodo.completed) {
        const oldStatus = currentTodo.completed ? '完了' : '未完了';
        const newStatus = completed ? '完了' : '未完了';
        await recordTaskHistory(organizationId, todoId, 'status_change', user.id, userName, '達成状況', oldStatus, newStatus);
      }
    }

    // 担当者更新（指定された場合）
    if (assigneeIds !== undefined) {
      // 既存の担当者を取得
      const { data: existingAssignees } = await supabase
        .from('todo_assignees')
        .select('user_id')
        .eq('todo_id', todoId);
      const existingIds = existingAssignees?.map(a => a.user_id) || [];

      // 既存の担当者を削除
      await supabase
        .from('todo_assignees')
        .delete()
        .eq('todo_id', todoId);

      // 新しい担当者を追加
      if (assigneeIds.length > 0) {
        const assigneeRecords = assigneeIds.map((userId: string) => ({
          todo_id: todoId,
          user_id: userId,
        }));

        await supabase
          .from('todo_assignees')
          .insert(assigneeRecords);
      }

      // 新しく追加された担当者に通知を送信
      const assignerName = user.user_metadata?.name || user.email;
      const { data: todoData } = await supabase
        .from('todos')
        .select('title')
        .eq('id', todoId)
        .single();
      const taskTitle = todoData?.title || title || '（タスク）';

      for (const assigneeId of assigneeIds) {
        if (!existingIds.includes(assigneeId) && assigneeId !== user.id) {
          await createNotification(
            supabase,
            assigneeId,
            organizationId,
            'task_assigned',
            'タスクが割り当てられました',
            `${assignerName}さんから「${taskTitle}」が割り当てられました`,
            user.id,
            assignerName,
            todoId,
            'todo'
          );
        }
      }

      // 担当者変更の履歴を記録
      const { data: newAssigneeUsers } = await supabase
        .from('users')
        .select('name')
        .in('id', assigneeIds.length > 0 ? assigneeIds : ['none']);
      const newAssigneeNames = newAssigneeUsers?.map((u: { name: string }) => u.name).filter(Boolean) || [];

      if (JSON.stringify(currentAssigneeNames.sort()) !== JSON.stringify(newAssigneeNames.sort())) {
        await recordTaskHistory(
          organizationId,
          todoId,
          'edit',
          user.id,
          userName,
          '担当者',
          currentAssigneeNames.length > 0 ? currentAssigneeNames.join(', ') : '（なし）',
          newAssigneeNames.length > 0 ? newAssigneeNames.join(', ') : '（なし）'
        );
      }
    }

    // プロジェクトタスクも更新（紐付いている場合）
    const { data: projectTask } = await supabase
      .from('project_tasks')
      .select('id')
      .eq('todo_id', todoId)
      .single();

    if (projectTask) {
      const projectTaskUpdate: Record<string, unknown> = {};

      if (title !== undefined) projectTaskUpdate.title = title.trim();
      if (description !== undefined) projectTaskUpdate.description = description.trim();
      if (dueDate !== undefined) projectTaskUpdate.due_date = dueDate || null;
      if (location !== undefined) projectTaskUpdate.location = location.trim();
      if (completed !== undefined) projectTaskUpdate.completed = completed;

      await supabase
        .from('project_tasks')
        .update(projectTaskUpdate)
        .eq('id', projectTask.id);

      // プロジェクトタスクの担当者も更新
      if (assigneeIds !== undefined) {
        await supabase
          .from('task_assignees')
          .delete()
          .eq('task_id', projectTask.id);

        if (assigneeIds.length > 0) {
          const taskAssigneeRecords = assigneeIds.map((userId: string) => ({
            task_id: projectTask.id,
            user_id: userId,
          }));

          await supabase
            .from('task_assignees')
            .insert(taskAssigneeRecords);
        }
      }

      // プロジェクトの進捗を更新
      const { data: taskData } = await supabase
        .from('project_tasks')
        .select('project_id')
        .eq('id', projectTask.id)
        .single();

      if (taskData?.project_id) {
        await updateProjectProgress(supabase, taskData.project_id);
      }
    }

    console.log('Todo updated:', todoId);

    return c.json({
      success: true,
      message: 'タスクを更新しました',
    });

  } catch (error) {
    console.error('Update todo error:', error);
    return c.json({ error: `タスク更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoタスク削除
app.delete("/make-server-04680042/todos/:organizationId/:todoId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 関連するプロジェクトタスクを削除
    const { data: projectTask } = await supabase
      .from('project_tasks')
      .select('id')
      .eq('todo_id', todoId)
      .single();

    if (projectTask) {
      // プロジェクトタスクの担当者を削除
      await supabase
        .from('task_assignees')
        .delete()
        .eq('task_id', projectTask.id);

      // プロジェクトタスクを削除
      await supabase
        .from('project_tasks')
        .delete()
        .eq('id', projectTask.id);
    }

    // 担当者を削除
    await supabase
      .from('todo_assignees')
      .delete()
      .eq('todo_id', todoId);

    // コメントを削除
    await supabase
      .from('todo_comments')
      .delete()
      .eq('todo_id', todoId);

    // Todoタスク削除
    const { error: deleteError } = await supabase
      .from('todos')
      .delete()
      .eq('id', todoId)
      .eq('organization_id', organizationId);

    if (deleteError) {
      console.error('Todo delete error:', deleteError);
      return c.json({ error: 'タスクの削除に失敗しました' }, 500);
    }

    console.log('Todo deleted:', todoId);

    return c.json({
      success: true,
      message: 'タスクを削除しました',
    });

  } catch (error) {
    console.error('Delete todo error:', error);
    return c.json({ error: `タスク削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoコメント取得
app.get("/make-server-04680042/todos/:organizationId/:todoId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // コメント取得
    const { data: comments, error: commentsError } = await supabase
      .from('todo_comments')
      .select('*')
      .eq('todo_id', todoId)
      .order('created_at', { ascending: true });

    if (commentsError) {
      console.error('Todo comments fetch error:', commentsError);
      return c.json({ error: 'コメントの取得に失敗しました' }, 500);
    }

    // コメントにユーザー名を追加
    const commentsWithNames = await Promise.all((comments || []).map(async (comment) => {
      const { data: userData } = await supabase.auth.admin.getUserById(comment.user_id);
      return {
        id: comment.id,
        todo_id: comment.todo_id,
        user_id: comment.user_id,
        content: comment.content,
        created_at: comment.created_at,
        updated_at: comment.created_at,
        userName: userData?.user?.user_metadata?.name || 'Unknown',
        isOwn: comment.user_id === user.id,
      };
    }));

    return c.json({
      success: true,
      comments: commentsWithNames,
    });

  } catch (error) {
    console.error('Get todo comments error:', error);
    return c.json({ error: `コメント取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoコメント追加
app.post("/make-server-04680042/todos/:organizationId/:todoId/comments", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // コメント追加
    const { data: comment, error: insertError } = await supabase
      .from('todo_comments')
      .insert({
        organization_id: organizationId,
        todo_id: todoId,
        user_id: user.id,
        content: content.trim(),
      })
      .select()
      .single();

    if (insertError) {
      console.error('Todo comment insert error:', insertError);
      return c.json({ error: 'コメントの追加に失敗しました' }, 500);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase.auth.admin.getUserById(user.id);
    const commenterName = userData?.user?.user_metadata?.name || 'Unknown';

    // タスクの担当者と作成者を取得して通知を送信
    const { data: todoData } = await supabase
      .from('todos')
      .select('title, created_by')
      .eq('id', todoId)
      .single();

    const { data: assignees } = await supabase
      .from('todo_assignees')
      .select('user_id')
      .eq('todo_id', todoId);

    // 通知を送信する対象者を集める（コメント者自身を除く）
    const notificationTargets = new Set<string>();

    // タスク作成者を追加
    if (todoData?.created_by && todoData.created_by !== user.id) {
      notificationTargets.add(todoData.created_by);
    }

    // 担当者を追加
    if (assignees) {
      for (const assignee of assignees) {
        if (assignee.user_id !== user.id) {
          notificationTargets.add(assignee.user_id);
        }
      }
    }

    // 通知を送信
    const notificationMessage = content.trim().length > 50
      ? content.trim().substring(0, 50) + '...'
      : content.trim();

    for (const targetUserId of notificationTargets) {
      await createNotification(
        supabase,
        targetUserId,
        organizationId,
        'task_comment',
        'タスクにコメントがつきました',
        `${commenterName}さんが「${todoData?.title || 'タスク'}」にコメント: ${notificationMessage}`,
        user.id,
        commenterName,
        todoId,
        'todo'
      );
    }

    return c.json({
      success: true,
      comment: {
        ...comment,
        userName: commenterName,
        isOwn: true,
      },
    });

  } catch (error) {
    console.error('Add todo comment error:', error);
    return c.json({ error: `コメント追加中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoコメント編集
app.put("/make-server-04680042/todos/:organizationId/:todoId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const commentId = c.req.param('commentId');
    const { content } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!content || content.trim() === '') {
      return c.json({ error: 'コメント内容を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comment, error: commentError } = await supabase
      .from('todo_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 編集権限チェック
    if (comment.user_id !== user.id) {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    // コメント更新
    const { error: updateError } = await supabase
      .from('todo_comments')
      .update({
        content: content.trim(),
      })
      .eq('id', commentId);

    if (updateError) {
      console.error('Todo comment update error:', updateError);
      return c.json({ error: 'コメントの更新に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'コメントを更新しました',
    });

  } catch (error) {
    console.error('Update todo comment error:', error);
    return c.json({ error: `コメント更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// Todoコメント削除
app.delete("/make-server-04680042/todos/:organizationId/:todoId/comments/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const commentId = c.req.param('commentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // コメント取得
    const { data: comment, error: commentError } = await supabase
      .from('todo_comments')
      .select('*')
      .eq('id', commentId)
      .single();

    if (commentError || !comment) {
      return c.json({ error: 'コメントが見つかりません' }, 404);
    }

    // 削除権限チェック
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (comment.user_id !== user.id && membership?.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // コメント削除
    const { error: deleteError } = await supabase
      .from('todo_comments')
      .delete()
      .eq('id', commentId);

    if (deleteError) {
      console.error('Todo comment delete error:', deleteError);
      return c.json({ error: 'コメントの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'コメントを削除しました',
    });

  } catch (error) {
    console.error('Delete todo comment error:', error);
    return c.json({ error: `コメント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================
// サブタスク機能API
// =====================

// サブタスク一覧取得
app.get("/make-server-04680042/todos/:organizationId/:todoId/subtasks", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // 認可: 親タスクへのアクセス権 (他団体の案件のタスクも閲覧可)
    if (!(await getTodoAccess(supabase, user.id, organizationId, todoId))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    // サブタスク一覧取得
    const { data: subtasks, error: subtasksError } = await supabase
      .from('subtasks')
      .select('*')
      .eq('todo_id', todoId)
      .order('created_at', { ascending: true });

    if (subtasksError) {
      console.error('Subtasks fetch error:', subtasksError);
      return c.json({ error: 'サブタスクの取得に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      subtasks: subtasks || [],
    });

  } catch (error) {
    console.error('Get subtasks error:', error);
    return c.json({ error: `サブタスク取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// サブタスク作成
app.post("/make-server-04680042/todos/:organizationId/:todoId/subtasks", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');
    const { title, description } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title || !title.trim()) {
      return c.json({ error: 'タイトルは必須です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // タスクの存在確認
    const { data: todo, error: todoError } = await supabase
      .from('todos')
      .select('id')
      .eq('id', todoId)
      .single();

    if (todoError || !todo) {
      return c.json({ error: 'タスクが見つかりません' }, 404);
    }

    // 認可: サブタスクの追加は親タスクの案件の所属団体のメンバーのみ
    const todoAccess = await getTodoAccess(supabase, user.id, organizationId, todoId);
    if (!todoAccess) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }
    if (todoAccess !== 'owner-org') {
      return c.json({ error: '他団体の案件のタスクにはサブタスクを追加できません' }, 403);
    }

    // サブタスク作成
    const { data: subtask, error: createError } = await supabase
      .from('subtasks')
      .insert({
        todo_id: todoId,
        title: title.trim(),
        description: description?.trim() || null,
        completed: false,
      })
      .select()
      .single();

    if (createError) {
      console.error('Subtask create error:', createError);
      return c.json({ error: 'サブタスクの作成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      subtask,
    });

  } catch (error) {
    console.error('Create subtask error:', error);
    return c.json({ error: `サブタスク作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// サブタスク更新（完了状態の切り替え）
app.put("/make-server-04680042/todos/:organizationId/:todoId/subtasks/:subtaskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');
    const subtaskId = c.req.param('subtaskId');
    const { completed, title, description } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // 認可: パスのタスクのサブタスクであること + 親タスクへのアクセス権
    // 他団体の案件 (cross-org) は完了状態の切り替えのみ
    const { data: existingSubtask } = await supabase
      .from('subtasks')
      .select('todo_id')
      .eq('id', subtaskId)
      .maybeSingle();
    if (!existingSubtask || existingSubtask.todo_id !== todoId) {
      return c.json({ error: 'サブタスクが見つかりません' }, 404);
    }
    const todoAccess = await getTodoAccess(supabase, user.id, organizationId, todoId);
    if (!todoAccess) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }
    if (todoAccess !== 'owner-org' && (title !== undefined || description !== undefined)) {
      return c.json({ error: '他団体の案件のサブタスクは完了状態の切り替えのみできます' }, 403);
    }

    // 更新データ作成
    const updateData: { completed?: boolean; title?: string; description?: string; updated_at: string } = {
      updated_at: new Date().toISOString(),
    };

    if (typeof completed === 'boolean') {
      updateData.completed = completed;
    }
    if (title !== undefined) {
      updateData.title = title.trim();
    }
    if (description !== undefined) {
      updateData.description = description?.trim() || null;
    }

    // サブタスク更新
    const { data: subtask, error: updateError } = await supabase
      .from('subtasks')
      .update(updateData)
      .eq('id', subtaskId)
      .select()
      .single();

    if (updateError) {
      console.error('Subtask update error:', updateError);
      return c.json({ error: 'サブタスクの更新に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      subtask,
    });

  } catch (error) {
    console.error('Update subtask error:', error);
    return c.json({ error: `サブタスク更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// サブタスク削除
app.delete("/make-server-04680042/todos/:organizationId/:todoId/subtasks/:subtaskId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');
    const subtaskId = c.req.param('subtaskId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // 認可: パスのタスクのサブタスクであること + サブタスクの削除は親タスクの案件の所属団体のメンバーのみ
    const { data: existingSubtask } = await supabase
      .from('subtasks')
      .select('todo_id')
      .eq('id', subtaskId)
      .maybeSingle();
    if (!existingSubtask || existingSubtask.todo_id !== todoId) {
      return c.json({ error: 'サブタスクが見つかりません' }, 404);
    }
    const todoAccess = await getTodoAccess(supabase, user.id, organizationId, todoId);
    if (!todoAccess) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }
    if (todoAccess !== 'owner-org') {
      return c.json({ error: '他団体の案件のサブタスクは削除できません' }, 403);
    }

    // サブタスク削除
    const { error: deleteError } = await supabase
      .from('subtasks')
      .delete()
      .eq('id', subtaskId);

    if (deleteError) {
      console.error('Subtask delete error:', deleteError);
      return c.json({ error: 'サブタスクの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'サブタスクを削除しました',
    });

  } catch (error) {
    console.error('Delete subtask error:', error);
    return c.json({ error: `サブタスク削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================
// タスク編集履歴API
// =====================

// 編集履歴取得
app.get("/make-server-04680042/todos/:organizationId/:todoId/history", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const todoId = c.req.param('todoId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この組織のメンバーではありません' }, 403);
    }

    // todoIdがproject_tasksのIDかどうかを確認し、todo_idを取得
    let historyTodoId = todoId;

    // まずproject_tasksテーブルでtodo_idを探す
    const { data: projectTask } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', todoId)
      .single();

    // 認可: 案件タスクの場合は案件へのアクセス権 (他団体の案件も閲覧可)
    if (projectTask && !(await getProjectAccess(supabase, user.id, organizationId, projectTask.project_id))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    if (projectTask?.todo_id) {
      // project_taskに紐付くtodo_idがある場合はそれを使用
      historyTodoId = projectTask.todo_id;
    }

    // KVから編集履歴を取得
    const historyKey = `task_history:${organizationId}:${historyTodoId}`;
    let history = await kv.get(historyKey) || [];

    // もし履歴が見つからず、project_taskの場合はtaskId自体でも検索
    if (history.length === 0 && projectTask) {
      const taskHistoryKey = `task_history:${organizationId}:${todoId}`;
      history = await kv.get(taskHistoryKey) || [];
    }

    return c.json({
      success: true,
      history: history.sort((a: { changedAt: string }, b: { changedAt: string }) => new Date(b.changedAt).getTime() - new Date(a.changedAt).getTime()),
    });

  } catch (error) {
    console.error('Get task history error:', error);
    return c.json({ error: `編集履歴取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 編集履歴を記録するヘルパー関数
async function recordTaskHistory(
  organizationId: string,
  todoId: string,
  action: string,
  userId: string,
  userName: string,
  field?: string,
  oldValue?: string,
  newValue?: string
) {
  try {
    const historyKey = `task_history:${organizationId}:${todoId}`;
    const history = await kv.get(historyKey) || [];

    const newEntry = {
      id: crypto.randomUUID(),
      action,
      field,
      oldValue,
      newValue,
      userId,
      userName,
      changedAt: new Date().toISOString(),
    };

    history.push(newEntry);

    // 最新100件のみ保持
    const trimmedHistory = history.slice(-100);

    await kv.set(historyKey, trimmedHistory);
  } catch (error) {
    console.error('Record task history error:', error);
  }
}

// =====================
// マニュアル機能API
// =====================

// マニュアル一覧取得
app.get("/make-server-04680042/manuals/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const category = c.req.query('category');
    const search = c.req.query('search');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // マニュアル取得
    let query = supabase
      .from('manuals')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (category) {
      query = query.eq('category', category);
    }

    if (search) {
      query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%`);
    }

    const { data: manuals, error: manualsError } = await query;

    if (manualsError) {
      console.error('Manuals fetch error:', manualsError);
      return c.json({ error: 'マニュアルの取得に失敗しました' }, 500);
    }

    // 「特定メンバー」共有のマニュアルの共有先を 1 回でまとめて取得する
    // (以前はマニュアルごとに、自分が共有先か・共有先一覧をそれぞれ問い合わせていた)
    const specificManualIds = (manuals || [])
      .filter((manual: any) => manual.share_type === 'specific')
      .map((manual: any) => manual.id);
    const sharedMemberRows = await selectRowsIn(
      supabase, 'manual_shared_members', 'manual_id, user_id', 'manual_id', specificManualIds,
    );
    const sharedMembersByManual = groupRowsBy(sharedMemberRows, 'manual_id');

    // アクセス権限でフィルタリング
    const visibleManuals = (manuals || []).filter((manual: any) => {
      // 作成者は常にアクセス可能
      if (manual.created_by === user.id) return true;
      if (manual.share_type === 'all') return true; // 全体公開
      if (manual.share_type === 'admin') return membership.role === 'admin'; // 管理者のみ
      if (manual.share_type === 'specific') {
        // 特定メンバー
        return (sharedMembersByManual.get(manual.id) || []).some((m: { user_id: string }) => m.user_id === user.id);
      }
      return false;
    });

    // 作成者・共有先の名前は必要な人だけ引く (以前は listUsers で全ユーザーを Auth から取得していた)。
    // タップ後のホワイトアウトを無くすため、ここで署名URL (1時間有効) を生成しておく (議事録機能と同じ事前配布パターン)
    const [profiles, signedByPath] = await Promise.all([
      fetchProfilesMap(supabase, [
        ...visibleManuals.map((manual: any) => manual.created_by),
        ...visibleManuals.flatMap((manual: any) =>
          manual.share_type === 'specific' ? (sharedMembersByManual.get(manual.id) || []).map((m: { user_id: string }) => m.user_id) : []),
      ]),
      signStoragePaths(supabase, 'manuals', visibleManuals.map((manual: any) => manual.file_path), 3600),
    ]);
    const nameOf = (id: string) => profiles.get(id)?.user_metadata?.name || 'Unknown';

    const filteredManuals = visibleManuals.map((manual: any) => ({
      ...manual,
      createdByName: nameOf(manual.created_by),
      sharedMembers: manual.share_type === 'specific'
        ? (sharedMembersByManual.get(manual.id) || []).map((m: { user_id: string }) => ({ id: m.user_id, name: nameOf(m.user_id) }))
        : [],
      pdf_url: (manual.file_path && signedByPath.get(manual.file_path)) || '',
    }));

    // nullを除去
    const accessibleManuals = filteredManuals.filter(m => m !== null);

    return c.json({
      success: true,
      manuals: accessibleManuals,
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get manuals error:', error);
    return c.json({ error: `マニュアル取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアル作成
app.post("/make-server-04680042/manuals/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // マルチパートフォームデータを処理
    const formData = await c.req.formData();
    const title = formData.get('title') as string;
    const description = formData.get('description') as string || '';
    const category = formData.get('category') as string;
    const shareType = formData.get('shareType') as string;
    const sharedMemberIds = formData.get('sharedMemberIds') as string || '[]';
    const file = formData.get('file') as File;

    if (!title || !category || !shareType || !file) {
      return c.json({ error: '必要な情報が不足しています' }, 400);
    }

    // ファイルをStorageにアップロード
    const fileExt = file.name.split('.').pop();
    const fileName = `${organizationId}/${crypto.randomUUID()}.${fileExt}`;
    const fileBuffer = await file.arrayBuffer();

    const { error: uploadError } = await supabase.storage
      .from('manuals')
      .upload(fileName, fileBuffer, {
        contentType: file.type,
        upsert: false,
      });

    if (uploadError) {
      console.error('File upload error:', uploadError);
      return c.json({ error: 'ファイルのアップロードに失敗しました' }, 500);
    }

    // マニュアルレコード作成
    const { data: manual, error: insertError } = await supabase
      .from('manuals')
      .insert({
        organization_id: organizationId,
        title: title.trim(),
        description: description.trim(),
        category,
        share_type: shareType,
        file_path: fileName,
        file_name: file.name,
        file_size: file.size,
        created_by: user.id,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Manual insert error:', insertError);
      // アップロードしたファイルを削除
      await supabase.storage.from('manuals').remove([fileName]);
      return c.json({ error: 'マニュアルの作成に失敗しました' }, 500);
    }

    // 特定メンバー共有の場合、共有メンバーを登録
    let notifyMemberIds: string[] = [];
    if (shareType === 'specific') {
      const memberIds = JSON.parse(sharedMemberIds) as string[];
      if (memberIds.length > 0) {
        const sharedMemberRecords = memberIds.map(memberId => ({
          manual_id: manual.id,
          user_id: memberId,
        }));

        const { error: sharedError } = await supabase
          .from('manual_shared_members')
          .insert(sharedMemberRecords);

        if (sharedError) {
          console.error('Shared members insert error:', sharedError);
        }
        notifyMemberIds = memberIds;
      }
    }

    // 閲覧可能なメンバーに通知を送信
    const creatorName = user.user_metadata?.name || 'メンバー';
    // カテゴリ名を取得（カテゴリIDからDB参照）
    let categoryLabel = 'マニュアル';
    if (category) {
      const { data: catData } = await supabase
        .from('manual_categories')
        .select('name')
        .eq('id', category)
        .single();
      if (catData) {
        categoryLabel = catData.name;
      }
    }

    if (shareType === 'all') {
      // 全体公開の場合、全メンバーに通知
      const { data: allMembers } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId)
        .neq('user_id', user.id);

      if (allMembers) {
        for (const member of allMembers) {
          await createNotification(
            supabase,
            member.user_id,
            organizationId,
            'manual_added',
            `新しい${categoryLabel}が追加されました`,
            `${creatorName}さんが「${title}」を追加しました`,
            user.id,
            creatorName,
            manual.id,
            '/manuals'
          );
        }
      }
    } else if (shareType === 'admin') {
      // 管理者のみの場合、管理者に通知
      const { data: admins } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId)
        .eq('role', 'admin')
        .neq('user_id', user.id);

      if (admins) {
        for (const admin of admins) {
          await createNotification(
            supabase,
            admin.user_id,
            organizationId,
            'manual_added',
            `新しい${categoryLabel}が追加されました`,
            `${creatorName}さんが「${title}」を追加しました`,
            user.id,
            creatorName,
            manual.id,
            '/manuals'
          );
        }
      }
    } else if (shareType === 'specific' && notifyMemberIds.length > 0) {
      // 特定メンバーの場合、そのメンバーに通知
      for (const memberId of notifyMemberIds) {
        if (memberId !== user.id) {
          await createNotification(
            supabase,
            memberId,
            organizationId,
            'manual_added',
            `新しい${categoryLabel}が共有されました`,
            `${creatorName}さんが「${title}」をあなたと共有しました`,
            user.id,
            creatorName,
            manual.id,
            '/manuals'
          );
        }
      }
    }

    return c.json({
      success: true,
      manual,
    });

  } catch (error) {
    console.error('Create manual error:', error);
    return c.json({ error: `マニュアル作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアル削除
app.delete("/make-server-04680042/manuals/:organizationId/:manualId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const manualId = c.req.param('manualId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // マニュアル取得
    const { data: manual, error: manualError } = await supabase
      .from('manuals')
      .select('*')
      .eq('id', manualId)
      .eq('organization_id', organizationId)
      .single();

    if (manualError || !manual) {
      return c.json({ error: 'マニュアルが見つかりません' }, 404);
    }

    // 削除権限チェック（作成者または管理者のみ）
    if (manual.created_by !== user.id && membership.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // Storageからファイル削除
    const { error: deleteStorageError } = await supabase.storage
      .from('manuals')
      .remove([manual.file_path]);

    if (deleteStorageError) {
      console.error('Storage delete error:', deleteStorageError);
    }

    // マニュアルレコード削除（関連する共有メンバーもカスケード削除される）
    const { error: deleteError } = await supabase
      .from('manuals')
      .delete()
      .eq('id', manualId);

    if (deleteError) {
      console.error('Manual delete error:', deleteError);
      return c.json({ error: 'マニュアルの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'マニュアルを削除しました',
    });

  } catch (error) {
    console.error('Delete manual error:', error);
    return c.json({ error: `マニュアル削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアルファイルダウンロード用URL取得
app.get("/make-server-04680042/manuals/:organizationId/:manualId/download", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const manualId = c.req.param('manualId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // マニュアル取得
    const { data: manual, error: manualError } = await supabase
      .from('manuals')
      .select('*')
      .eq('id', manualId)
      .eq('organization_id', organizationId)
      .single();

    if (manualError || !manual) {
      return c.json({ error: 'マニュアルが見つかりません' }, 404);
    }

    // アクセス権限チェック
    let hasAccess = false;

    if (manual.share_type === 'all') {
      hasAccess = true;
    } else if (manual.share_type === 'admin') {
      hasAccess = membership.role === 'admin';
    } else if (manual.share_type === 'specific') {
      const { data: sharedMember } = await supabase
        .from('manual_shared_members')
        .select('id')
        .eq('manual_id', manual.id)
        .eq('user_id', user.id)
        .single();

      hasAccess = !!sharedMember || manual.created_by === user.id;
    }

    if (manual.created_by === user.id) {
      hasAccess = true;
    }

    if (!hasAccess) {
      return c.json({ error: 'このマニュアルへのアクセス権限がありません' }, 403);
    }

    // 署名付きURLを生成（1時間有効）
    const { data: signedUrl, error: signedUrlError } = await supabase.storage
      .from('manuals')
      .createSignedUrl(manual.file_path, 3600);

    if (signedUrlError || !signedUrl) {
      console.error('Signed URL error:', signedUrlError);
      return c.json({ error: 'ダウンロードURLの生成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      downloadUrl: signedUrl.signedUrl,
      fileName: manual.file_name,
    });

  } catch (error) {
    console.error('Get download URL error:', error);
    return c.json({ error: `ダウンロードURL取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアルカテゴリ一覧取得
app.get("/make-server-04680042/manual-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const { data: categories, error: catError } = await supabase
      .from('manual_categories')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (catError) {
      console.error('Manual categories fetch error:', catError);
      return c.json({ error: 'カテゴリの取得に失敗しました' }, 500);
    }

    return c.json({ success: true, categories: categories || [] });
  } catch (error) {
    console.error('Get manual categories error:', error);
    return c.json({ error: `カテゴリ取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアルカテゴリ作成
app.post("/make-server-04680042/manual-categories/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const body = await c.req.json();
    const { name, color } = body;

    if (!name || !name.trim()) {
      return c.json({ error: 'カテゴリ名を入力してください' }, 400);
    }

    const { data: category, error: insertError } = await supabase
      .from('manual_categories')
      .insert({
        organization_id: organizationId,
        name: name.trim(),
        color: color || '#3B82F6',
        created_by: user.id,
      })
      .select()
      .single();

    if (insertError) {
      if (insertError.code === '23505') {
        return c.json({ error: '同じ名前のカテゴリが既に存在します' }, 409);
      }
      console.error('Manual category insert error:', insertError);
      return c.json({ error: 'カテゴリの作成に失敗しました' }, 500);
    }

    return c.json({ success: true, category });
  } catch (error) {
    console.error('Create manual category error:', error);
    return c.json({ error: `カテゴリ作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// マニュアルカテゴリ削除
app.delete("/make-server-04680042/manual-categories/:organizationId/:categoryId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const categoryId = c.req.param('categoryId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織メンバーか確認（管理者のみ削除可能）
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: 'カテゴリを削除する権限がありません' }, 403);
    }

    // カテゴリを取得
    const { data: category } = await supabase
      .from('manual_categories')
      .select('*')
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .single();

    if (!category) {
      return c.json({ error: 'カテゴリが見つかりません' }, 404);
    }

    // このカテゴリを使っているマニュアルがあるか確認
    const { data: manualsUsingCategory } = await supabase
      .from('manuals')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('category', categoryId)
      .limit(1);

    if (manualsUsingCategory && manualsUsingCategory.length > 0) {
      return c.json({ error: 'このカテゴリを使用しているマニュアルがあるため削除できません' }, 400);
    }

    const { error: deleteError } = await supabase
      .from('manual_categories')
      .delete()
      .eq('id', categoryId);

    if (deleteError) {
      console.error('Manual category delete error:', deleteError);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }

    return c.json({ success: true, message: 'カテゴリを削除しました' });
  } catch (error) {
    console.error('Delete manual category error:', error);
    return c.json({ error: `カテゴリ削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// =====================================================
// チャット API
// =====================================================

// 会話一覧取得エンドポイント（最新メッセージ付き）
app.get("/make-server-04680042/chats/:organizationId/conversations", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 組織のメンバー一覧を取得
    const { data: members, error: membersError } = await supabase
      .from('organization_members')
      .select('user_id, role')
      .eq('organization_id', organizationId);

    if (membersError) {
      return c.json({ error: 'メンバー取得エラー' }, 500);
    }

    // ユーザー情報を取得
    const memberIds = members.map(m => m.user_id);
    const { data: { users }, error: usersError } = await supabase.auth.admin.listUsers({ perPage: 1000 });

    if (usersError) {
      return c.json({ error: 'ユーザー情報取得エラー' }, 500);
    }

    const userMap = new Map(users.map(u => [u.id, u]));

    // 自分との会話がある相手を取得（最新メッセージ付き）
    const conversations = [];

    for (const member of members) {
      if (member.user_id === user.id) continue;

      const memberUser = userMap.get(member.user_id);
      if (!memberUser) continue;

      // 最新メッセージを取得
      const { data: latestMessage } = await supabase
        .from('chat_messages')
        .select('*')
        .eq('organization_id', organizationId)
        .or(`and(sender_id.eq.${user.id},receiver_id.eq.${member.user_id}),and(sender_id.eq.${member.user_id},receiver_id.eq.${user.id})`)
        .order('created_at', { ascending: false })
        .limit(1)
        .single();

      // 未読数を取得
      const { count: unreadCount } = await supabase
        .from('chat_messages')
        .select('*', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
        .eq('sender_id', member.user_id)
        .eq('receiver_id', user.id)
        .eq('is_read', false);

      // 忙しさレベルを取得
      const busynessData = await kv.get(`busyness:${member.user_id}`);

      // プロフィール画像の署名付きURLを取得
      let profileImageUrl = '';
      const profileImagePath = memberUser.user_metadata?.profileImagePath;
      if (profileImagePath) {
        const { data: signedUrlData } = await supabase.storage
          .from('chat-files')
          .createSignedUrl(profileImagePath, 3600);
        if (signedUrlData?.signedUrl) {
          profileImageUrl = signedUrlData.signedUrl;
        }
      }

      conversations.push({
        id: member.user_id,
        name: memberUser.user_metadata?.name || memberUser.email,
        busynessLevel: busynessData?.level || 3,
        lastMessage: latestMessage?.message_type === 'survey_share' ? 'アンケートを共有' : (latestMessage?.content || latestMessage?.file_name || null),
        lastMessageTime: latestMessage?.created_at || null,
        lastMessageType: latestMessage?.message_type || null,
        unreadCount: unreadCount || 0,
        profileImageUrl,
      });
    }

    // 最新メッセージの時間でソート（メッセージがない場合は最後尾）
    conversations.sort((a, b) => {
      if (!a.lastMessageTime && !b.lastMessageTime) return 0;
      if (!a.lastMessageTime) return 1;
      if (!b.lastMessageTime) return -1;
      return new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime();
    });

    return c.json({
      success: true,
      conversations,
    });

  } catch (error) {
    console.error('Get conversations error:', error);
    return c.json({ error: `会話一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// メッセージ一覧取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/:partnerId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');
    const limit = parseInt(c.req.query('limit') || '50');
    const before = c.req.query('before');
    // markRead=false なら既読化をスキップ（プリフェッチ用）
    const skipMarkRead = c.req.query('markRead') === 'false';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メッセージを取得
    let query = supabase
      .from('chat_messages')
      .select('*')
      .eq('organization_id', organizationId)
      .or(`and(sender_id.eq.${user.id},receiver_id.eq.${partnerId}),and(sender_id.eq.${partnerId},receiver_id.eq.${user.id})`)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (before) {
      query = query.lt('created_at', before);
    }

    const { data: messages, error: messagesError } = await query;

    if (messagesError) {
      console.error('Messages fetch error:', messagesError);
      return c.json({ error: 'メッセージ取得エラー' }, 500);
    }

    // 未読メッセージを既読にする（プリフェッチ時はスキップ）
    if (!skipMarkRead) {
      await supabase
        .from('chat_messages')
        .update({ is_read: true })
        .eq('organization_id', organizationId)
        .eq('sender_id', partnerId)
        .eq('receiver_id', user.id)
        .eq('is_read', false);
    }

    // メッセージIDを収集してリアクションを一括取得
    const messageIds = messages.map(msg => msg.id);
    const { data: reactions } = await supabase
      .from('chat_message_reactions')
      .select('message_id, emoji, user_id')
      .in('message_id', messageIds);

    // ユーザー情報を必要分だけ一括取得（listUsers の全件取得を回避）
    const userMap = await fetchProfilesMap(supabase, [
      ...messages.map((m: any) => m.sender_id),
      ...((reactions || []).map((r: any) => r.user_id)),
    ]);

    // メッセージIDごとにリアクションをグループ化
    const reactionsMap = new Map<string, Array<{ emoji: string; userId: string; userName: string; profileImageUrl?: string }>>();
    if (reactions) {
      for (const r of reactions) {
        const reactionUser = userMap.get(r.user_id);
        const reaction = {
          emoji: r.emoji,
          userId: r.user_id,
          userName: reactionUser?.user_metadata?.name || reactionUser?.email || '不明',
          profileImageUrl: reactionUser?.user_metadata?.profile_image_url,
        };
        if (!reactionsMap.has(r.message_id)) {
          reactionsMap.set(r.message_id, []);
        }
        reactionsMap.get(r.message_id)!.push(reaction);
      }
    }

    const formattedMessages = messages.map(msg => {
      const sender = userMap.get(msg.sender_id);
      return {
        id: msg.id,
        senderId: msg.sender_id,
        senderName: sender?.user_metadata?.name || sender?.email || '不明',
        receiverId: msg.receiver_id,
        content: msg.content,
        type: msg.message_type,
        timestamp: msg.created_at,
        fileName: msg.file_name,
        fileUrl: msg.file_url,
        fileSize: msg.file_size,
        taskId: msg.task_id,
        taskTitle: msg.task_title,
        taskDescription: msg.task_description,
        taskAssignee: msg.task_assignee,
        taskDueDate: msg.task_due_date,
        taskLocation: msg.task_location,
        isRead: msg.is_read,
        reactions: reactionsMap.get(msg.id) || [],
        replyToId: msg.reply_to_id,
        replyToContent: msg.reply_to_content,
        replyToSenderName: msg.reply_to_sender_name,
      };
    }).reverse();

    return c.json({
      success: true,
      messages: formattedMessages,
    });

  } catch (error) {
    console.error('Get messages error:', error);
    return c.json({ error: `メッセージ取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// メッセージ送信エンドポイント
app.post("/make-server-04680042/chats/:organizationId/:partnerId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const contentType = c.req.header('Content-Type') || '';
    let messageData: any = {};

    if (contentType.includes('multipart/form-data')) {
      // ファイル送信の場合
      const formData = await c.req.formData();
      const file = formData.get('file') as File;
      const messageType = formData.get('type') as string;

      if (!file) {
        return c.json({ error: 'ファイルが必要です' }, 400);
      }

      // ファイルをアップロード
      const fileExt = file.name.split('.').pop();
      const timestamp = Date.now();
      const filePath = `${organizationId}/${user.id}/${timestamp}.${fileExt}`;

      const arrayBuffer = await file.arrayBuffer();
      const { error: uploadError } = await supabase.storage
        .from('chat-files')
        .upload(filePath, arrayBuffer, {
          contentType: file.type,
        });

      if (uploadError) {
        console.error('File upload error:', uploadError);
        return c.json({ error: 'ファイルのアップロードに失敗しました' }, 500);
      }

      // 署名付きURLを生成
      const { data: signedUrl } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(filePath, 60 * 60 * 24 * 7); // 7日間有効

      messageData = {
        organization_id: organizationId,
        sender_id: user.id,
        receiver_id: partnerId,
        message_type: messageType || 'file',
        content: '',
        file_path: filePath,
        file_name: file.name,
        file_url: signedUrl?.signedUrl || '',
        file_size: file.size,
        is_read: false,
      };
    } else {
      // テキストまたはタスクメッセージ
      const body = await c.req.json();
      const { type, content, taskTitle, taskDescription, taskAssigneeIds, taskDueDate, taskLocation, taskProjectId, taskCategoryId } = body;

      if (type === 'task') {
        // タスクをデータベースに保存
        const { data: task, error: taskError } = await supabase
          .from('project_tasks')
          .insert({
            organization_id: organizationId,
            project_id: taskProjectId || null,
            category_id: taskCategoryId || null,
            title: taskTitle,
            description: taskDescription || '',
            due_date: taskDueDate || null,
            location: taskLocation || null,
            status: 'pending',
            created_by: user.id,
          })
          .select()
          .single();

        if (taskError) {
          console.error('Task creation error:', taskError);
          return c.json({ error: 'タスクの作成に失敗しました' }, 500);
        }

        // 担当者を設定（複数対応）
        if (taskAssigneeIds && taskAssigneeIds.length > 0) {
          const assigneeInserts = taskAssigneeIds.map((assigneeId: string) => ({
            task_id: task.id,
            user_id: assigneeId,
          }));

          await supabase
            .from('task_assignees')
            .insert(assigneeInserts);
        }

        // 担当者名を取得
        let assigneeNames = '';
        if (taskAssigneeIds && taskAssigneeIds.length > 0) {
          const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
          const assignees = users.filter(u => taskAssigneeIds.includes(u.id));
          assigneeNames = assignees.map(u => u.user_metadata?.name || u.email).join(', ');
        }

        messageData = {
          organization_id: organizationId,
          sender_id: user.id,
          receiver_id: partnerId,
          message_type: 'task',
          content: '',
          task_id: task.id,
          task_title: taskTitle,
          task_description: taskDescription || '',
          task_assignee: assigneeNames,
          task_due_date: taskDueDate,
          task_location: taskLocation,
          is_read: false,
        };
      } else if (type === 'survey_share') {
        if (!content) {
          return c.json({ error: 'アンケート情報が必要です' }, 400);
        }
        messageData = {
          organization_id: organizationId,
          sender_id: user.id,
          receiver_id: partnerId,
          message_type: 'survey_share',
          content: content,
          is_read: false,
        };
      } else if (type === 'task_share') {
        if (!content) {
          return c.json({ error: 'タスク情報が必要です' }, 400);
        }
        messageData = {
          organization_id: organizationId,
          sender_id: user.id,
          receiver_id: partnerId,
          message_type: 'task_share',
          content: content,
          is_read: false,
        };
      } else {
        if (!content || !content.trim()) {
          return c.json({ error: 'メッセージが必要です' }, 400);
        }

        messageData = {
          organization_id: organizationId,
          sender_id: user.id,
          receiver_id: partnerId,
          message_type: 'text',
          content: content.trim(),
          is_read: false,
          reply_to_id: body.replyToId || null,
          reply_to_content: body.replyToContent || null,
          reply_to_sender_name: body.replyToSenderName || null,
        };
      }
    }

    // メッセージを保存
    const { data: message, error: insertError } = await supabase
      .from('chat_messages')
      .insert(messageData)
      .select()
      .single();

    if (insertError) {
      console.error('Message insert error:', insertError);
      return c.json({ error: 'メッセージの送信に失敗しました' }, 500);
    }

    // 送信者情報を取得
    const senderName = user.user_metadata?.name || user.email;

    // 受信者に通知を作成
    let notificationTitle = '';
    let notificationMessage = '';

    if (message.message_type === 'text') {
      notificationTitle = `${senderName}さんからメッセージ`;
      notificationMessage = message.content.length > 50
        ? message.content.substring(0, 50) + '...'
        : message.content;
    } else if (message.message_type === 'image') {
      notificationTitle = `${senderName}さんから画像`;
      notificationMessage = '画像が送信されました';
    } else if (message.message_type === 'video') {
      notificationTitle = `${senderName}さんから動画`;
      notificationMessage = '動画が送信されました';
    } else if (message.message_type === 'file') {
      notificationTitle = `${senderName}さんからファイル`;
      notificationMessage = message.file_name || 'ファイルが送信されました';
    } else if (message.message_type === 'survey_share') {
      notificationTitle = `${senderName}さんがアンケートを共有`;
      try {
        const surveyInfo = JSON.parse(message.content);
        notificationMessage = surveyInfo.surveyTitle || 'アンケート';
      } catch {
        notificationMessage = 'アンケート';
      }
    } else if (message.message_type === 'task_share') {
      notificationTitle = `${senderName}さんから仕事の割り振り`;
      try {
        const taskInfo = JSON.parse(message.content);
        notificationMessage = taskInfo.taskTitle || 'タスク';
      } catch {
        notificationMessage = 'タスク';
      }
    }

    if (notificationTitle) {
      await createNotification(
        supabase,
        partnerId,
        organizationId,
        'chat_message',
        notificationTitle,
        notificationMessage,
        user.id,
        senderName,
        message.id,
        `chat:member:${user.id}`
      );
    }

    return c.json({
      success: true,
      message: {
        id: message.id,
        senderId: message.sender_id,
        senderName: senderName,
        receiverId: message.receiver_id,
        content: message.content,
        type: message.message_type,
        timestamp: message.created_at,
        fileName: message.file_name,
        fileUrl: message.file_url,
        fileSize: message.file_size,
        taskId: message.task_id,
        taskTitle: message.task_title,
        taskDescription: message.task_description,
        taskAssignee: message.task_assignee,
        taskDueDate: message.task_due_date,
        taskLocation: message.task_location,
        isRead: message.is_read,
        replyToId: message.reply_to_id,
        replyToContent: message.reply_to_content,
        replyToSenderName: message.reply_to_sender_name,
      },
    });

  } catch (error) {
    console.error('Send message error:', error);
    return c.json({ error: `メッセージ送信中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 個人チャットメッセージ削除エンドポイント
app.post("/make-server-04680042/chats/:organizationId/:partnerId/messages/delete", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const body = await c.req.json();
    const { messageIds } = body;

    if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0) {
      return c.json({ error: '削除するメッセージIDが必要です' }, 400);
    }

    // メッセージが自分のものか確認し、削除済みに更新
    const { data: updatedMessages, error: updateError } = await supabase
      .from('chat_messages')
      .update({
        message_type: 'deleted',
        content: '送信を取り消しました',
        file_path: null,
        file_name: null,
        file_url: null,
        file_size: null,
      })
      .eq('organization_id', organizationId)
      .eq('sender_id', user.id)
      .eq('receiver_id', partnerId)
      .in('id', messageIds)
      .select();

    if (updateError) {
      console.error('Message delete error:', updateError);
      return c.json({ error: 'メッセージの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      deletedCount: updatedMessages?.length || 0,
    });

  } catch (error) {
    console.error('Delete message error:', error);
    return c.json({ error: `メッセージ削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// リアクション追加/削除（トグル）エンドポイント（個人チャット）
app.post("/make-server-04680042/chats/:organizationId/:partnerId/messages/:messageId/reactions", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');
    const messageId = c.req.param('messageId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const body = await c.req.json();
    const { emoji } = body;

    if (!emoji) {
      return c.json({ error: '絵文字が必要です' }, 400);
    }

    // メッセージが存在し、ユーザーがアクセス可能か確認
    const { data: message, error: messageError } = await supabase
      .from('chat_messages')
      .select('id, sender_id, receiver_id')
      .eq('id', messageId)
      .eq('organization_id', organizationId)
      .single();

    if (messageError || !message) {
      return c.json({ error: 'メッセージが見つかりません' }, 404);
    }

    // ユーザーがこの会話の参加者か確認
    const isParticipant = (message.sender_id === user.id && message.receiver_id === partnerId) ||
                         (message.sender_id === partnerId && message.receiver_id === user.id);
    if (!isParticipant) {
      return c.json({ error: 'このメッセージにアクセスできません' }, 403);
    }

    // 既存のリアクションを確認
    const { data: existingReaction } = await supabase
      .from('chat_message_reactions')
      .select('id, emoji')
      .eq('message_id', messageId)
      .eq('user_id', user.id)
      .single();

    if (existingReaction) {
      if (existingReaction.emoji === emoji) {
        // 同じ絵文字なら削除（トグル）
        await supabase
          .from('chat_message_reactions')
          .delete()
          .eq('id', existingReaction.id);
      } else {
        // 違う絵文字なら更新
        await supabase
          .from('chat_message_reactions')
          .update({ emoji, updated_at: new Date().toISOString() })
          .eq('id', existingReaction.id);
      }
    } else {
      // 新規リアクション追加
      await supabase
        .from('chat_message_reactions')
        .insert({
          message_id: messageId,
          user_id: user.id,
          emoji,
        });
    }

    // 更新後のリアクション一覧を取得
    const { data: reactions, error: reactionsError } = await supabase
      .from('chat_message_reactions')
      .select('emoji, user_id')
      .eq('message_id', messageId);

    if (reactionsError) {
      console.error('Reactions fetch error:', reactionsError);
      return c.json({ error: 'リアクション取得エラー' }, 500);
    }

    // ユーザー名とプロフィール画像を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    const userMap = new Map(users.map(u => [u.id, {
      name: u.user_metadata?.name || u.email || '不明',
      profileImageUrl: u.user_metadata?.profile_image_url
    }]));

    const formattedReactions = reactions.map(r => {
      const userData = userMap.get(r.user_id);
      return {
        emoji: r.emoji,
        userId: r.user_id,
        userName: userData?.name || '不明',
        profileImageUrl: userData?.profileImageUrl,
      };
    });

    return c.json({
      success: true,
      reactions: formattedReactions,
    });

  } catch (error) {
    console.error('Toggle reaction error:', error);
    return c.json({ error: `リアクション処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 共有ファイル一覧取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/:partnerId/files", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ファイルメッセージを取得
    const { data: fileMessages, error: filesError } = await supabase
      .from('chat_messages')
      .select('*')
      .eq('organization_id', organizationId)
      .or(`and(sender_id.eq.${user.id},receiver_id.eq.${partnerId}),and(sender_id.eq.${partnerId},receiver_id.eq.${user.id})`)
      .in('message_type', ['file', 'image', 'video'])
      .order('created_at', { ascending: false });

    if (filesError) {
      console.error('Files fetch error:', filesError);
      return c.json({ error: 'ファイル取得エラー' }, 500);
    }

    // ユーザー情報を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    const userMap = new Map(users.map(u => [u.id, u]));

    // 署名付きURLを更新
    const files = await Promise.all(fileMessages.map(async (msg) => {
      const sender = userMap.get(msg.sender_id);

      // 新しい署名付きURLを生成
      let downloadUrl = msg.file_url;
      if (msg.file_path) {
        const { data: signedUrl } = await supabase.storage
          .from('chat-files')
          .createSignedUrl(msg.file_path, 60 * 60); // 1時間有効
        downloadUrl = signedUrl?.signedUrl || msg.file_url;
      }

      return {
        id: msg.id,
        name: msg.file_name,
        type: msg.message_type,
        size: msg.file_size,
        uploadedBy: sender?.user_metadata?.name || sender?.email || '不明',
        uploadedAt: msg.created_at,
        url: downloadUrl,
      };
    }));

    return c.json({
      success: true,
      files,
    });

  } catch (error) {
    console.error('Get files error:', error);
    return c.json({ error: `ファイル一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ファイルダウンロードURL取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/files/:messageId/download", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const messageId = c.req.param('messageId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メッセージを取得
    const { data: message, error: messageError } = await supabase
      .from('chat_messages')
      .select('*')
      .eq('id', messageId)
      .eq('organization_id', organizationId)
      .single();

    if (messageError || !message) {
      return c.json({ error: 'メッセージが見つかりません' }, 404);
    }

    // アクセス権限チェック（送信者か受信者のみ）
    if (message.sender_id !== user.id && message.receiver_id !== user.id) {
      return c.json({ error: 'アクセス権限がありません' }, 403);
    }

    if (!message.file_path) {
      return c.json({ error: 'ファイルが見つかりません' }, 404);
    }

    // 署名付きURLを生成
    const { data: signedUrl, error: signedUrlError } = await supabase.storage
      .from('chat-files')
      .createSignedUrl(message.file_path, 3600);

    if (signedUrlError || !signedUrl) {
      console.error('Signed URL error:', signedUrlError);
      return c.json({ error: 'ダウンロードURLの生成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      downloadUrl: signedUrl.signedUrl,
      fileName: message.file_name,
    });

  } catch (error) {
    console.error('Get download URL error:', error);
    return c.json({ error: `ダウンロードURL取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 忙しさレベル更新エンドポイント
app.put("/make-server-04680042/users/busyness", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { level } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!level || level < 1 || level > 5) {
      return c.json({ error: '忙しさレベルは1〜5の範囲で指定してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 忙しさレベルを保存
    await kv.set(`busyness:${user.id}`, {
      level,
      updatedAt: new Date().toISOString(),
    });

    return c.json({
      success: true,
      level,
    });

  } catch (error) {
    console.error('Update busyness error:', error);
    return c.json({ error: `忙しさレベル更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 忙しさレベル取得エンドポイント
app.get("/make-server-04680042/users/:userId/busyness", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const userId = c.req.param('userId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const busynessData = await kv.get(`busyness:${userId}`);

    return c.json({
      success: true,
      level: busynessData?.level || 3,
      updatedAt: busynessData?.updatedAt || null,
    });

  } catch (error) {
    console.error('Get busyness error:', error);
    return c.json({ error: `忙しさレベル取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロフィール更新エンドポイント
app.put("/make-server-04680042/users/profile", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const contentType = c.req.header('Content-Type') || '';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    let name: string | undefined;
    let profileImage: File | undefined;
    let faculty: string | undefined;
    let department: string | undefined;
    let course: string | undefined;
    let grade: string | undefined;
    let livingSituation: string | undefined;
    let birthday: string | undefined;

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      name = formData.get('name') as string | undefined;
      profileImage = formData.get('profileImage') as File | undefined;
      faculty = formData.get('faculty') as string | undefined;
      department = formData.get('department') as string | undefined;
      course = formData.get('course') as string | undefined;
      grade = formData.get('grade') as string | undefined;
      livingSituation = formData.get('livingSituation') as string | undefined;
      birthday = formData.get('birthday') as string | undefined;
    } else {
      const body = await c.req.json();
      name = body.name;
      faculty = body.faculty;
      department = body.department;
      course = body.course;
      grade = body.grade;
      livingSituation = body.livingSituation;
      birthday = body.birthday;
    }

    // 誕生日は "YYYY-MM-DD" か空文字 (未設定) のみ受け付ける
    if (birthday !== undefined && birthday !== null) {
      birthday = String(birthday).trim();
      if (birthday !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
        return c.json({ error: '誕生日の形式が不正です (YYYY-MM-DD)' }, 400);
      }
    }

    // プロフィール画像をアップロード
    let profileImageUrl: string | undefined;
    let profileImagePath: string | undefined;
    if (profileImage && profileImage.size > 0) {
      const fileExt = profileImage.name.split('.').pop() || 'jpg';
      const filePath = `profiles/${user.id}/avatar.${fileExt}`;

      const { error: uploadError } = await supabase.storage
        .from('chat-files')
        .upload(filePath, profileImage, {
          upsert: true,
          contentType: profileImage.type,
        });

      if (uploadError) {
        console.error('Profile image upload error:', uploadError);
        return c.json({ error: 'プロフィール画像のアップロードに失敗しました' }, 500);
      }

      profileImagePath = filePath;

      // 署名付きURLを取得（1年間有効）
      const { data: signedUrlData, error: signedUrlError } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(filePath, 31536000); // 1年間

      if (signedUrlError) {
        console.error('Signed URL error:', signedUrlError);
        // フォールバックとして公開URLを試す
        const { data: publicUrlData } = supabase.storage
          .from('chat-files')
          .getPublicUrl(filePath);
        profileImageUrl = publicUrlData?.publicUrl;
      } else {
        profileImageUrl = signedUrlData?.signedUrl;
      }
    }

    // ユーザーメタデータを更新
    const updateData: Record<string, any> = {};
    if (name) updateData.name = name;
    if (profileImageUrl) updateData.profileImageUrl = profileImageUrl;
    if (profileImagePath) updateData.profileImagePath = profileImagePath;
    if (faculty !== undefined) updateData.faculty = faculty;
    if (department !== undefined) updateData.department = department;
    if (course !== undefined) updateData.course = course;
    if (grade !== undefined) updateData.grade = grade;
    if (livingSituation !== undefined) updateData.livingSituation = livingSituation;
    if (birthday !== undefined && birthday !== null) updateData.birthday = birthday;

    const { error: updateError } = await supabase.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...user.user_metadata,
        ...updateData,
      },
    });

    if (updateError) {
      console.error('Profile update error:', updateError);
      return c.json({ error: 'プロフィールの更新に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      name: name || user.user_metadata?.name,
      profileImageUrl: profileImageUrl || user.user_metadata?.profileImageUrl,
    });

  } catch (error) {
    console.error('Update profile error:', error);
    return c.json({ error: `プロフィール更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プロフィール取得エンドポイント
app.get("/make-server-04680042/users/profile", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 忙しさレベルも取得
    const busynessData = await kv.get(`busyness:${user.id}`);

    // プロフィール画像のURLを取得
    let profileImageUrl = user.user_metadata?.profileImageUrl || '';
    const profileImagePath = user.user_metadata?.profileImagePath;

    // パスが保存されている場合は新しい署名付きURLを生成
    if (profileImagePath) {
      const { data: signedUrlData } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(profileImagePath, 3600); // 1時間有効

      if (signedUrlData?.signedUrl) {
        profileImageUrl = signedUrlData.signedUrl;
      }
    }

    return c.json({
      success: true,
      id: user.id,
      email: user.email,
      name: user.user_metadata?.name || '',
      profileImageUrl,
      busynessLevel: busynessData?.level || 3,
      faculty: user.user_metadata?.faculty || '',
      department: user.user_metadata?.department || '',
      course: user.user_metadata?.course || '',
      grade: user.user_metadata?.grade || '',
      livingSituation: user.user_metadata?.livingSituation || '',
      birthday: user.user_metadata?.birthday || '',
      externalOrganizations: user.user_metadata?.externalOrganizations || [],
      goals: user.user_metadata?.goals || '',
      timetable: user.user_metadata?.timetable || {},
    });

  } catch (error) {
    console.error('Get profile error:', error);
    return c.json({ error: `プロフィール取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 外部団体の保存
app.put("/make-server-04680042/users/external-organizations", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { externalOrganizations } = await c.req.json();

    if (!Array.isArray(externalOrganizations)) {
      return c.json({ error: '無効なデータ形式です' }, 400);
    }

    // ユーザーメタデータを更新
    const { error: updateError } = await supabase.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...user.user_metadata,
        externalOrganizations,
      },
    });

    if (updateError) {
      throw updateError;
    }

    return c.json({
      success: true,
      message: '所属団体を保存しました',
    });

  } catch (error) {
    console.error('Save external organizations error:', error);
    return c.json({ error: `所属団体の保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 目標・やりたいことの保存
app.put("/make-server-04680042/users/goals", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { goals } = await c.req.json();

    if (typeof goals !== 'string') {
      return c.json({ error: '無効なデータ形式です' }, 400);
    }

    // ユーザーメタデータを更新
    const { error: updateError } = await supabase.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...user.user_metadata,
        goals,
      },
    });

    if (updateError) {
      throw updateError;
    }

    return c.json({
      success: true,
      message: '目標を保存しました',
    });

  } catch (error) {
    console.error('Save goals error:', error);
    return c.json({ error: `目標の保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 時間割の保存
app.put("/make-server-04680042/users/timetable", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { timetable } = await c.req.json();

    if (typeof timetable !== 'object' || timetable === null) {
      return c.json({ error: '無効なデータ形式です' }, 400);
    }

    // ユーザーメタデータを更新
    const { error: updateError } = await supabase.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...user.user_metadata,
        timetable,
      },
    });

    if (updateError) {
      throw updateError;
    }

    return c.json({
      success: true,
      message: '時間割を保存しました',
    });

  } catch (error) {
    console.error('Save timetable error:', error);
    return c.json({ error: `時間割の保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 特定ユーザーのプロフィール取得（他のユーザーから閲覧用）
app.get("/make-server-04680042/users/:userId/profile", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const targetUserId = c.req.param('userId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // リクエストしたユーザーの認証確認
    const { data: { user: requestingUser }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !requestingUser) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ターゲットユーザーの情報を取得
    const { data: targetUserData, error: userError } = await supabase.auth.admin.getUserById(targetUserId);
    if (userError || !targetUserData?.user) {
      return c.json({ error: 'ユーザーが見つかりません' }, 404);
    }

    const targetUser = targetUserData.user;

    // 忙しさレベルを取得
    const busynessData = await kv.get(`busyness:${targetUserId}`);

    // プロフィール画像のURLを取得
    let profileImageUrl = targetUser.user_metadata?.profileImageUrl || '';
    const profileImagePath = targetUser.user_metadata?.profileImagePath;

    if (profileImagePath) {
      const { data: signedUrlData } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(profileImagePath, 3600);

      if (signedUrlData?.signedUrl) {
        profileImageUrl = signedUrlData.signedUrl;
      }
    }

    // ユーザーが参加している団体を取得（役職情報も含む）
    // organization_membersテーブルから直接organization_nameを取得（organizationsテーブルに依存しない）
    const { data: memberships, error: membershipError } = await supabase
      .from('organization_members')
      .select('organization_id, organization_name, position')
      .eq('user_id', targetUserId);

    console.log('Fetching organizations for user:', targetUserId);
    console.log('Memberships:', memberships);
    console.log('Membership error:', membershipError);

    let organizations: { id: string; name: string; position?: string }[] = [];
    if (!membershipError && memberships && memberships.length > 0) {
      // organization_membersから直接団体情報を取得
      organizations = memberships.map(m => ({
        id: m.organization_id,
        name: m.organization_name || '不明な団体',
        position: m.position || undefined,
      }));
    }

    console.log('Final organizations:', organizations);

    return c.json({
      success: true,
      profile: {
        id: targetUser.id,
        email: targetUser.email,
        name: targetUser.user_metadata?.name || '',
        profileImageUrl,
        busynessLevel: busynessData?.level || 3,
        faculty: targetUser.user_metadata?.faculty || '',
        department: targetUser.user_metadata?.department || '',
        course: targetUser.user_metadata?.course || '',
        grade: targetUser.user_metadata?.grade || '',
        livingSituation: targetUser.user_metadata?.livingSituation || '',
        birthday: targetUser.user_metadata?.birthday || '',
        goals: targetUser.user_metadata?.goals || '',
        externalOrganizations: targetUser.user_metadata?.externalOrganizations || [],
        organizations,
        timetable: targetUser.user_metadata?.timetable || {},
      },
    });

  } catch (error) {
    console.error('Get user profile error:', error);
    return c.json({ error: `プロフィール取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// パスワードリセットメール送信エンドポイント
app.post("/make-server-04680042/auth/password-reset", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const origin = c.req.header('Origin') || c.req.header('Referer')?.replace(/\/$/, '') || 'https://kendai-works.vercel.app';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    if (!user.email) {
      return c.json({ error: 'メールアドレスが登録されていません' }, 400);
    }

    // パスワードリセットメールを送信（クライアントのOriginを使用）
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(user.email, {
      redirectTo: origin,
    });

    if (resetError) {
      console.error('Password reset error:', resetError);
      return c.json({ error: 'パスワードリセットメールの送信に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: 'パスワードリセットメールを送信しました。メールをご確認ください。',
    });

  } catch (error) {
    console.error('Password reset error:', error);
    return c.json({ error: `パスワードリセット中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== グループチャットAPI =====

// グループ一覧取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/groups", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーが参加しているグループを取得
    const { data: memberGroups, error: memberError } = await supabase
      .from('chat_group_members')
      .select('group_id')
      .eq('user_id', user.id);

    if (memberError) {
      console.error('Member groups error:', memberError);
      return c.json({ error: 'グループ一覧の取得に失敗しました' }, 500);
    }

    const groupIds = memberGroups?.map(m => m.group_id) || [];

    if (groupIds.length === 0) {
      return c.json({ success: true, groups: [] });
    }

    // グループ情報を取得（org_idフィルタなしで全参加グループを取得）
    const { data: allGroups, error: groupsError } = await supabase
      .from('chat_groups')
      .select('*')
      .in('id', groupIds)
      .order('updated_at', { ascending: false });

    if (groupsError) {
      console.error('Groups error:', groupsError);
      return c.json({ error: 'グループ一覧の取得に失敗しました' }, 500);
    }

    // ユーザーの所属団体一覧を取得（他団体グループの表示判定に使用）
    const { data: userOrgs } = await supabase
      .from('organization_members')
      .select('organization_id')
      .eq('user_id', user.id);
    const userOrgIds = new Set((userOrgs || []).map(o => o.organization_id));

    // フィルタ: 現在の団体のグループ OR 所属していない団体のグループ（クロスオルグ招待）
    const groups = (allGroups || []).filter(g =>
      g.organization_id === organizationId || !userOrgIds.has(g.organization_id)
    );

    // 各グループのメンバー数と最新メッセージを取得
    const groupsWithDetails = await Promise.all((groups || []).map(async (group) => {
      // メンバー数を取得
      const { count: memberCount } = await supabase
        .from('chat_group_members')
        .select('*', { count: 'exact', head: true })
        .eq('group_id', group.id);

      // 最新メッセージを取得
      const { data: lastMessage } = await supabase
        .from('chat_group_messages')
        .select('content, message_type, created_at, sender_id')
        .eq('group_id', group.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      // 送信者名を取得
      let senderName = '';
      if (lastMessage) {
        const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        const sender = users.find(u => u.id === lastMessage.sender_id);
        senderName = sender?.user_metadata?.name || sender?.email || '';
      }

      return {
        id: group.id,
        name: group.name,
        iconUrl: group.icon_url,
        memberCount: memberCount || 0,
        lastMessage: lastMessage?.message_type === 'text' ? lastMessage?.content :
                     lastMessage?.message_type === 'image' ? '画像' :
                     lastMessage?.message_type === 'video' ? '動画' :
                     lastMessage?.message_type === 'file' ? 'ファイル' :
                     lastMessage?.message_type === 'survey_share' ? 'アンケートを共有' : '',
        lastMessageTime: lastMessage?.created_at,
        lastMessageSender: senderName,
      };
    }));

    return c.json({
      success: true,
      groups: groupsWithDetails,
    });

  } catch (error) {
    console.error('Get groups error:', error);
    return c.json({ error: `グループ一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループ作成エンドポイント
app.post("/make-server-04680042/chats/:organizationId/groups", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const contentType = c.req.header('Content-Type') || '';
    let groupName = '';
    let memberIds: string[] = [];
    let iconPath = '';
    let iconUrl = '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      groupName = formData.get('name') as string;
      const memberIdsStr = formData.get('memberIds') as string;
      memberIds = memberIdsStr ? JSON.parse(memberIdsStr) : [];
      const iconFile = formData.get('icon') as File;

      if (iconFile && iconFile.size > 0) {
        // アイコンをアップロード
        const fileExt = iconFile.name.split('.').pop();
        const timestamp = Date.now();
        iconPath = `${organizationId}/group-icons/${timestamp}.${fileExt}`;

        const arrayBuffer = await iconFile.arrayBuffer();
        const { error: uploadError } = await supabase.storage
          .from('chat-files')
          .upload(iconPath, arrayBuffer, {
            contentType: iconFile.type,
          });

        if (uploadError) {
          console.error('Icon upload error:', uploadError);
        } else {
          // 署名付きURLを生成（長期間有効）
          const { data: signedUrl } = await supabase.storage
            .from('chat-files')
            .createSignedUrl(iconPath, 60 * 60 * 24 * 365); // 1年間有効
          iconUrl = signedUrl?.signedUrl || '';
        }
      }
    } else {
      const body = await c.req.json();
      groupName = body.name;
      memberIds = body.memberIds || [];
    }

    if (!groupName) {
      return c.json({ error: 'グループ名は必須です' }, 400);
    }

    if (memberIds.length === 0) {
      return c.json({ error: '少なくとも1人のメンバーを選択してください' }, 400);
    }

    // 作成者を必ずメンバーに含める
    if (!memberIds.includes(user.id)) {
      memberIds.push(user.id);
    }

    // グループを作成
    const { data: group, error: groupError } = await supabase
      .from('chat_groups')
      .insert({
        organization_id: organizationId,
        name: groupName,
        icon_path: iconPath || null,
        icon_url: iconUrl || null,
        created_by: user.id,
      })
      .select()
      .single();

    if (groupError) {
      console.error('Group creation error:', groupError);
      return c.json({ error: 'グループの作成に失敗しました' }, 500);
    }

    // メンバーを追加
    const memberInserts = memberIds.map(memberId => ({
      group_id: group.id,
      user_id: memberId,
    }));

    const { error: membersError } = await supabase
      .from('chat_group_members')
      .insert(memberInserts);

    if (membersError) {
      console.error('Members insert error:', membersError);
      // グループを削除してロールバック
      await supabase.from('chat_groups').delete().eq('id', group.id);
      return c.json({ error: 'メンバーの追加に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      group: {
        id: group.id,
        name: group.name,
        iconUrl: group.icon_url,
        memberCount: memberIds.length,
      },
    });

  } catch (error) {
    console.error('Create group error:', error);
    return c.json({ error: `グループ作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループメンバー取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/groups/:groupId/members", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // グループ情報を取得（作成者ID・所属団体ID）
    const { data: group } = await supabase
      .from('chat_groups')
      .select('created_by, organization_id')
      .eq('id', groupId)
      .single();

    // グループメンバーを取得
    const { data: members, error: membersError } = await supabase
      .from('chat_group_members')
      .select('user_id, joined_at')
      .eq('group_id', groupId);

    if (membersError) {
      console.error('Members fetch error:', membersError);
      return c.json({ error: 'メンバー一覧の取得に失敗しました' }, 500);
    }

    // ユーザー情報を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });

    // 各メンバーの所属団体情報を取得（organization_nameも含める）
    const memberUserIds = members?.map(m => m.user_id) || [];
    const { data: orgMemberships } = await supabase
      .from('organization_members')
      .select('user_id, organization_id, organization_name')
      .in('user_id', memberUserIds);

    const memberDetails = members?.map(member => {
      const userData = users.find(u => u.id === member.user_id);
      // メンバーがグループの所属団体に属しているかチェック
      const memberOrgs = (orgMemberships || []).filter((om: any) => String(om.user_id) === String(member.user_id));
      const belongsToGroupOrg = memberOrgs.some((om: any) => om.organization_id === group?.organization_id);
      // 他団体メンバーの場合、organization_membersから直接団体名を取得
      let organizationName: string | undefined;
      if (!belongsToGroupOrg && memberOrgs.length > 0) {
        organizationName = memberOrgs[0].organization_name || undefined;
      }
      return {
        id: member.user_id,
        name: userData?.user_metadata?.name || userData?.email || '',
        profileImageUrl: userData?.user_metadata?.profile_image_url,
        joinedAt: member.joined_at,
        organizationName,
      };
    }) || [];

    return c.json({
      success: true,
      members: memberDetails,
      createdBy: group?.created_by || null,
    });

  } catch (error) {
    console.error('Get group members error:', error);
    return c.json({ error: `メンバー一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループにメンバーを追加
app.post("/make-server-04680042/chats/:organizationId/groups/:groupId/members", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const groupId = c.req.param('groupId');
    const { memberIds } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!memberIds || !Array.isArray(memberIds) || memberIds.length === 0) {
      return c.json({ error: '追加するメンバーを選択してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership) {
      return c.json({ error: 'このグループにアクセスする権限がありません' }, 403);
    }

    // 既存のメンバーを取得
    const { data: existingMembers } = await supabase
      .from('chat_group_members')
      .select('user_id')
      .eq('group_id', groupId);

    const existingMemberIds = existingMembers?.map(m => m.user_id) || [];

    // 新しいメンバーのみをフィルタ
    const newMemberIds = memberIds.filter((id: string) => !existingMemberIds.includes(id));

    if (newMemberIds.length === 0) {
      return c.json({ error: '選択されたメンバーは既にグループに参加しています' }, 400);
    }

    // メンバーを追加
    const membersToInsert = newMemberIds.map((memberId: string) => ({
      group_id: groupId,
      user_id: memberId,
    }));

    const { error: insertError } = await supabase
      .from('chat_group_members')
      .insert(membersToInsert);

    if (insertError) {
      console.error('Insert members error:', insertError);
      return c.json({ error: 'メンバーの追加に失敗しました' }, 500);
    }

    // メンバー数を更新
    const { count: memberCount } = await supabase
      .from('chat_group_members')
      .select('id', { count: 'exact', head: true })
      .eq('group_id', groupId);

    await supabase
      .from('chat_groups')
      .update({ member_count: memberCount })
      .eq('id', groupId);

    return c.json({
      success: true,
      message: `${newMemberIds.length}人のメンバーを追加しました`,
      addedCount: newMemberIds.length,
    });

  } catch (error) {
    console.error('Add group members error:', error);
    return c.json({ error: `メンバー追加中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループからメンバーを削除
app.delete("/make-server-04680042/chats/:organizationId/groups/:groupId/members/:memberId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');
    const memberId = c.req.param('memberId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership) {
      return c.json({ error: 'このグループにアクセスする権限がありません' }, 403);
    }

    // グループの作成者を取得
    const { data: group } = await supabase
      .from('chat_groups')
      .select('created_by')
      .eq('id', groupId)
      .single();

    // 作成者は削除できない
    if (group?.created_by === memberId) {
      return c.json({ error: 'グループの作成者は削除できません' }, 400);
    }

    // メンバーを削除
    const { error: deleteError } = await supabase
      .from('chat_group_members')
      .delete()
      .eq('group_id', groupId)
      .eq('user_id', memberId);

    if (deleteError) {
      console.error('Delete member error:', deleteError);
      return c.json({ error: 'メンバーの削除に失敗しました' }, 500);
    }

    // メンバー数を更新
    const { count: memberCount } = await supabase
      .from('chat_group_members')
      .select('id', { count: 'exact', head: true })
      .eq('group_id', groupId);

    await supabase
      .from('chat_groups')
      .update({ member_count: memberCount })
      .eq('id', groupId);

    return c.json({
      success: true,
      message: 'メンバーを削除しました',
    });

  } catch (error) {
    console.error('Remove group member error:', error);
    return c.json({ error: `メンバー削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループメッセージ取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/groups/:groupId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const groupId = c.req.param('groupId');
    // markRead=false なら既読化をスキップ（プリフェッチ用）
    const skipMarkRead = c.req.query('markRead') === 'false';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership, error: membershipError } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (membershipError || !membership) {
      return c.json({ error: 'このグループにアクセスする権限がありません' }, 403);
    }

    // メッセージを取得
    const { data: messages, error: messagesError } = await supabase
      .from('chat_group_messages')
      .select('*')
      .eq('group_id', groupId)
      .order('created_at', { ascending: true });

    if (messagesError) {
      console.error('Messages fetch error:', messagesError);
      return c.json({ error: 'メッセージの取得に失敗しました' }, 500);
    }

    // グループのメンバー数を取得
    const { data: groupMembers, error: groupMembersError } = await supabase
      .from('chat_group_members')
      .select('user_id')
      .eq('group_id', groupId);

    const totalMembers = groupMembers?.length || 0;

    // 既読情報を取得
    const messageIds = messages?.map(m => m.id) || [];
    const readMap = new Map<string, string[]>();

    if (messageIds.length > 0) {
      console.log('[Read] Fetching read data for messageIds:', messageIds.length);
      const { data: readData, error: readError } = await supabase
        .from('chat_group_message_reads')
        .select('message_id, user_id')
        .in('message_id', messageIds);

      console.log('[Read] Result:', { readDataLength: readData?.length, readError });

      if (readError) {
        console.error('Read data fetch error (table may not exist):', readError);
        // テーブルが存在しない場合は空のマップを使用（エラーを無視して続行）
      } else {
        // メッセージIDごとの既読ユーザーIDをマップ
        readData?.forEach(read => {
          const readers = readMap.get(read.message_id) || [];
          readers.push(read.user_id);
          readMap.set(read.message_id, readers);
        });
        console.log('[Read] Map populated with', readMap.size, 'entries');
      }

      // 現在のユーザーが閲覧したメッセージを既読として記録（プリフェッチ時はスキップ）
      if (!skipMarkRead) {
        const unreadMessageIds = messages
          ?.filter(msg => msg.sender_id !== user.id && !readMap.get(msg.id)?.includes(user.id))
          .map(msg => msg.id) || [];

        if (unreadMessageIds.length > 0) {
          const readRecords = unreadMessageIds.map(messageId => ({
            message_id: messageId,
            user_id: user.id,
            read_at: new Date().toISOString(),
          }));

          const { error: upsertError } = await supabase
            .from('chat_group_message_reads')
            .upsert(readRecords, { onConflict: 'message_id,user_id' });

          if (upsertError) {
            console.error('Read record upsert error:', upsertError);
          } else {
            // 既読マップを更新
            unreadMessageIds.forEach(messageId => {
              const readers = readMap.get(messageId) || [];
              if (!readers.includes(user.id)) {
                readers.push(user.id);
                readMap.set(messageId, readers);
              }
            });
          }
        }
      }
    }

    // ユーザー情報を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    const userMap = new Map(users.map(u => [u.id, u]));

    // リアクションを一括取得
    const { data: reactions } = await supabase
      .from('chat_group_message_reactions')
      .select('message_id, emoji, user_id')
      .in('message_id', messageIds);

    // メッセージIDごとにリアクションをグループ化
    const reactionsMap = new Map<string, Array<{ emoji: string; userId: string; userName: string; profileImageUrl?: string }>>();
    if (reactions) {
      for (const r of reactions) {
        const reactionUser = userMap.get(r.user_id);
        const reaction = {
          emoji: r.emoji,
          userId: r.user_id,
          userName: reactionUser?.user_metadata?.name || reactionUser?.email || '不明',
          profileImageUrl: reactionUser?.user_metadata?.profile_image_url,
        };
        if (!reactionsMap.has(r.message_id)) {
          reactionsMap.set(r.message_id, []);
        }
        reactionsMap.get(r.message_id)!.push(reaction);
      }
    }

    const formattedMessages = messages?.map(msg => {
      const sender = userMap.get(msg.sender_id);
      const readers = readMap.get(msg.id) || [];
      // 送信者以外の既読者
      const readByOthers = readers.filter(id => id !== msg.sender_id);

      return {
        id: msg.id,
        senderId: msg.sender_id,
        senderName: sender?.user_metadata?.name || sender?.email || '',
        content: msg.content,
        type: msg.message_type,
        timestamp: msg.created_at,
        fileName: msg.file_name,
        fileUrl: msg.file_url,
        fileSize: msg.file_size,
        // 送信者以外のメンバー数（自分を含む）
        totalRecipients: totalMembers - 1,
        // 既読者数（送信者以外）
        readCount: readByOthers.length,
        // 既読者リスト（送信者自身のメッセージの場合のみ）
        readBy: msg.sender_id === user.id ? readByOthers.map(id => {
          const reader = userMap.get(id);
          return {
            id: id,
            name: reader?.user_metadata?.name || reader?.email || '不明',
          };
        }) : [],
        reactions: reactionsMap.get(msg.id) || [],
        replyToId: msg.reply_to_id,
        replyToContent: msg.reply_to_content,
        replyToSenderName: msg.reply_to_sender_name,
      };
    }) || [];

    return c.json({
      success: true,
      messages: formattedMessages,
    });

  } catch (error) {
    console.error('Get group messages error:', error);
    return c.json({ error: `メッセージ取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループメッセージ送信エンドポイント
app.post("/make-server-04680042/chats/:organizationId/groups/:groupId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const groupId = c.req.param('groupId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership, error: membershipError } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (membershipError || !membership) {
      return c.json({ error: 'このグループにメッセージを送信する権限がありません' }, 403);
    }

    const contentType = c.req.header('Content-Type') || '';
    let messageData: any = {};

    if (contentType.includes('multipart/form-data')) {
      // ファイル送信の場合
      const formData = await c.req.formData();
      const file = formData.get('file') as File;
      const messageType = formData.get('type') as string;

      if (!file) {
        return c.json({ error: 'ファイルが必要です' }, 400);
      }

      // ファイルをアップロード
      const fileExt = file.name.split('.').pop();
      const timestamp = Date.now();
      const filePath = `${organizationId}/groups/${groupId}/${timestamp}.${fileExt}`;

      const arrayBuffer = await file.arrayBuffer();
      const { error: uploadError } = await supabase.storage
        .from('chat-files')
        .upload(filePath, arrayBuffer, {
          contentType: file.type,
        });

      if (uploadError) {
        console.error('File upload error:', uploadError);
        return c.json({ error: 'ファイルのアップロードに失敗しました' }, 500);
      }

      // 署名付きURLを生成
      const { data: signedUrl } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(filePath, 60 * 60 * 24 * 7); // 7日間有効

      messageData = {
        group_id: groupId,
        sender_id: user.id,
        message_type: messageType || 'file',
        content: '',
        file_path: filePath,
        file_name: file.name,
        file_url: signedUrl?.signedUrl || '',
        file_size: file.size,
      };
    } else {
      // テキストまたはアンケート共有メッセージ
      const body = await c.req.json();
      const { content, type, replyToId, replyToContent, replyToSenderName } = body;

      if (type === 'survey_share') {
        if (!content) {
          return c.json({ error: 'アンケート情報が必要です' }, 400);
        }
        messageData = {
          group_id: groupId,
          sender_id: user.id,
          message_type: 'survey_share',
          content: content,
        };
      } else if (type === 'task_share') {
        if (!content) {
          return c.json({ error: 'タスク情報が必要です' }, 400);
        }
        messageData = {
          group_id: groupId,
          sender_id: user.id,
          message_type: 'task_share',
          content: content,
        };
      } else {
        if (!content || !content.trim()) {
          return c.json({ error: 'メッセージが必要です' }, 400);
        }

        messageData = {
          group_id: groupId,
          sender_id: user.id,
          message_type: 'text',
          content: content.trim(),
          reply_to_id: replyToId || null,
          reply_to_content: replyToContent || null,
          reply_to_sender_name: replyToSenderName || null,
        };
      }
    }

    // メッセージを保存
    const { data: message, error: insertError } = await supabase
      .from('chat_group_messages')
      .insert(messageData)
      .select()
      .single();

    if (insertError) {
      console.error('Message insert error:', insertError);
      return c.json({ error: 'メッセージの送信に失敗しました' }, 500);
    }

    // グループの更新日時を更新
    await supabase
      .from('chat_groups')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', groupId);

    // 送信者情報を取得
    const senderName = user.user_metadata?.name || user.email;

    // グループ名を取得
    const { data: groupData } = await supabase
      .from('chat_groups')
      .select('name, organization_id')
      .eq('id', groupId)
      .single();

    // グループメンバー（自分以外）に通知を送信
    const { data: groupMembers } = await supabase
      .from('chat_group_members')
      .select('user_id')
      .eq('group_id', groupId)
      .neq('user_id', user.id);

    if (groupMembers && groupData) {
      let notificationTitle = '';
      let notificationMessage = '';

      if (message.message_type === 'text') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        notificationMessage = message.content.length > 50
          ? message.content.substring(0, 50) + '...'
          : message.content;
      } else if (message.message_type === 'image') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        notificationMessage = '画像が送信されました';
      } else if (message.message_type === 'video') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        notificationMessage = '動画が送信されました';
      } else if (message.message_type === 'file') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        notificationMessage = message.file_name || 'ファイルが送信されました';
      } else if (message.message_type === 'survey_share') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        try {
          const surveyInfo = JSON.parse(message.content);
          notificationMessage = `アンケート「${surveyInfo.surveyTitle}」を共有`;
        } catch {
          notificationMessage = 'アンケートを共有';
        }
      } else if (message.message_type === 'task_share') {
        notificationTitle = `${groupData.name}: ${senderName}さん`;
        try {
          const taskInfo = JSON.parse(message.content);
          notificationMessage = `仕事の割り振り: ${taskInfo.taskTitle || 'タスク'}`;
        } catch {
          notificationMessage = '仕事の割り振り';
        }
      }

      // メンションを抽出（@ユーザー名 の形式）
      const mentionRegex = /@([^\s@]+)/g;
      const mentionedNames: string[] = [];
      let mentionMatch;
      while ((mentionMatch = mentionRegex.exec(message.content || '')) !== null) {
        mentionedNames.push(mentionMatch[1]);
      }

      // メンションされたユーザーのIDを取得
      const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
      const mentionedUserIds = new Set<string>();
      for (const name of mentionedNames) {
        const mentionedUser = users.find(u =>
          (u.user_metadata?.name === name || u.email === name) &&
          u.id !== user.id
        );
        if (mentionedUser) {
          mentionedUserIds.add(mentionedUser.id);
        }
      }

      // 各メンバーに通知を作成
      for (const member of groupMembers) {
        const isMentioned = mentionedUserIds.has(member.user_id);

        if (isMentioned) {
          // メンション通知（優先度高）
          await createNotification(
            supabase,
            member.user_id,
            groupData.organization_id,
            'mention',
            `${groupData.name}: ${senderName}さんがあなたをメンションしました`,
            message.content.length > 50
              ? message.content.substring(0, 50) + '...'
              : message.content,
            user.id,
            senderName,
            message.id,
            `chat:group:${groupId}`
          );
        } else {
          // 通常の通知
          await createNotification(
            supabase,
            member.user_id,
            groupData.organization_id,
            'chat_message',
            notificationTitle,
            notificationMessage,
            user.id,
            senderName,
            message.id,
            `chat:group:${groupId}`
          );
        }
      }
    }

    return c.json({
      success: true,
      message: {
        id: message.id,
        senderId: message.sender_id,
        senderName: senderName,
        content: message.content,
        type: message.message_type,
        timestamp: message.created_at,
        fileName: message.file_name,
        fileUrl: message.file_url,
        fileSize: message.file_size,
        replyToId: message.reply_to_id,
        replyToContent: message.reply_to_content,
        replyToSenderName: message.reply_to_sender_name,
      },
    });

  } catch (error) {
    console.error('Send group message error:', error);
    return c.json({ error: `メッセージ送信中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループメッセージ削除エンドポイント
app.post("/make-server-04680042/chats/:organizationId/groups/:groupId/messages/delete", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership, error: membershipError } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (membershipError || !membership) {
      return c.json({ error: 'このグループのメッセージを削除する権限がありません' }, 403);
    }

    const body = await c.req.json();
    const { messageIds } = body;

    if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0) {
      return c.json({ error: '削除するメッセージIDが必要です' }, 400);
    }

    // メッセージが自分のものか確認し、削除済みに更新
    const { data: updatedMessages, error: updateError } = await supabase
      .from('chat_group_messages')
      .update({
        message_type: 'deleted',
        content: '送信を取り消しました',
        file_path: null,
        file_name: null,
        file_url: null,
        file_size: null,
      })
      .eq('group_id', groupId)
      .eq('sender_id', user.id)
      .in('id', messageIds)
      .select();

    if (updateError) {
      console.error('Message delete error:', updateError);
      return c.json({ error: 'メッセージの削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      deletedCount: updatedMessages?.length || 0,
    });

  } catch (error) {
    console.error('Delete group message error:', error);
    return c.json({ error: `メッセージ削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// リアクション追加/削除（トグル）エンドポイント（グループチャット）
app.post("/make-server-04680042/chats/:organizationId/groups/:groupId/messages/:messageId/reactions", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');
    const messageId = c.req.param('messageId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const body = await c.req.json();
    const { emoji } = body;

    if (!emoji) {
      return c.json({ error: '絵文字が必要です' }, 400);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership) {
      return c.json({ error: 'このグループにアクセスできません' }, 403);
    }

    // メッセージが存在するか確認
    const { data: message, error: messageError } = await supabase
      .from('chat_group_messages')
      .select('id')
      .eq('id', messageId)
      .eq('group_id', groupId)
      .single();

    if (messageError || !message) {
      return c.json({ error: 'メッセージが見つかりません' }, 404);
    }

    // 既存のリアクションを確認
    const { data: existingReaction } = await supabase
      .from('chat_group_message_reactions')
      .select('id, emoji')
      .eq('message_id', messageId)
      .eq('user_id', user.id)
      .single();

    if (existingReaction) {
      if (existingReaction.emoji === emoji) {
        // 同じ絵文字なら削除（トグル）
        await supabase
          .from('chat_group_message_reactions')
          .delete()
          .eq('id', existingReaction.id);
      } else {
        // 違う絵文字なら更新
        await supabase
          .from('chat_group_message_reactions')
          .update({ emoji, updated_at: new Date().toISOString() })
          .eq('id', existingReaction.id);
      }
    } else {
      // 新規リアクション追加
      await supabase
        .from('chat_group_message_reactions')
        .insert({
          message_id: messageId,
          user_id: user.id,
          emoji,
        });
    }

    // 更新後のリアクション一覧を取得
    const { data: reactions, error: reactionsError } = await supabase
      .from('chat_group_message_reactions')
      .select('emoji, user_id')
      .eq('message_id', messageId);

    if (reactionsError) {
      console.error('Reactions fetch error:', reactionsError);
      return c.json({ error: 'リアクション取得エラー' }, 500);
    }

    // ユーザー名とプロフィール画像を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    const userMap = new Map(users.map(u => [u.id, {
      name: u.user_metadata?.name || u.email || '不明',
      profileImageUrl: u.user_metadata?.profile_image_url
    }]));

    const formattedReactions = reactions.map(r => {
      const userData = userMap.get(r.user_id);
      return {
        emoji: r.emoji,
        userId: r.user_id,
        userName: userData?.name || '不明',
        profileImageUrl: userData?.profileImageUrl,
      };
    });

    return c.json({
      success: true,
      reactions: formattedReactions,
    });

  } catch (error) {
    console.error('Toggle group reaction error:', error);
    return c.json({ error: `リアクション処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループファイルダウンロードURL取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/groups/:groupId/files/:messageId/download", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');
    const messageId = c.req.param('messageId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership) {
      return c.json({ error: 'アクセス権限がありません' }, 403);
    }

    // メッセージを取得
    const { data: message, error: messageError } = await supabase
      .from('chat_group_messages')
      .select('*')
      .eq('id', messageId)
      .eq('group_id', groupId)
      .single();

    if (messageError || !message) {
      return c.json({ error: 'メッセージが見つかりません' }, 404);
    }

    if (!message.file_path) {
      return c.json({ error: 'ファイルが見つかりません' }, 404);
    }

    // 署名付きURLを生成
    const { data: signedUrl, error: signedUrlError } = await supabase.storage
      .from('chat-files')
      .createSignedUrl(message.file_path, 3600);

    if (signedUrlError || !signedUrl) {
      console.error('Signed URL error:', signedUrlError);
      return c.json({ error: 'ダウンロードURLの生成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      downloadUrl: signedUrl.signedUrl,
      fileName: message.file_name,
    });

  } catch (error) {
    console.error('Get group download URL error:', error);
    return c.json({ error: `ダウンロードURL取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// グループ共有ファイル一覧取得エンドポイント
app.get("/make-server-04680042/chats/:organizationId/groups/:groupId/files", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const groupId = c.req.param('groupId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーがグループのメンバーか確認
    const { data: membership } = await supabase
      .from('chat_group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!membership) {
      return c.json({ error: 'アクセス権限がありません' }, 403);
    }

    // ファイルメッセージを取得
    const { data: fileMessages, error: filesError } = await supabase
      .from('chat_group_messages')
      .select('*')
      .eq('group_id', groupId)
      .in('message_type', ['file', 'image', 'video'])
      .order('created_at', { ascending: false });

    if (filesError) {
      console.error('Files fetch error:', filesError);
      return c.json({ error: 'ファイル一覧の取得に失敗しました' }, 500);
    }

    // ユーザー情報を取得
    const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });

    const files = fileMessages?.map(msg => {
      const sender = users.find(u => u.id === msg.sender_id);
      return {
        id: msg.id,
        name: msg.file_name,
        type: msg.message_type,
        size: msg.file_size,
        uploadedBy: sender?.user_metadata?.name || sender?.email || '',
        uploadedAt: msg.created_at,
        url: msg.file_url,
      };
    }) || [];

    return c.json({
      success: true,
      files,
    });

  } catch (error) {
    console.error('Get group files error:', error);
    return c.json({ error: `ファイル一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== 通知API =====

// 通知タイプ → 機能カテゴリ。ユーザーが機能ごとに通知のオン/オフを設定できる。
const NOTIFICATION_FEATURE: Record<string, string> = {
  board_post: 'board',
  board_comment: 'board',
  event_participant: 'schedule',
  task_assigned: 'task',
  task_comment: 'task',
  project_assigned: 'project',
  project_comment: 'project',
  manual_added: 'manual',
  new_member: 'member',
  role_changed: 'member',
  survey: 'survey',
  budget_approved: 'accounting',
  budget_rejected: 'accounting',
  budget_delete_requested: 'accounting',
  budget_deleted: 'accounting',
  budget_delete_rejected: 'accounting',
  expense_submitted: 'accounting',
  expense_approved: 'accounting',
  expense_rejected: 'accounting',
  expense_settled: 'accounting',
  expense_settlement_review: 'accounting',
  expense_settlement_rejected: 'accounting',
  income_submitted: 'accounting',
  income_confirmed: 'accounting',
};

// 受信者の機能別通知設定を確認（無効ならアプリ内通知もプッシュも作成しない）。
// 設定未登録（notification_prefs:{userId} が無い）場合や機能未分類の場合は通知する。
async function isNotificationFeatureEnabled(userId: string, type: string): Promise<boolean> {
  const feature = NOTIFICATION_FEATURE[type];
  if (!feature) return true;
  try {
    const prefs = await kv.get(`notification_prefs:${userId}`);
    if (!prefs) return true;
    return prefs[feature] !== false;
  } catch {
    return true;
  }
}

// 通知作成ヘルパー関数（プッシュ通知も同時に送信）
async function createNotification(
  supabase: any,
  userId: string,
  organizationId: string,
  type: string,
  title: string,
  message: string,
  senderId?: string,
  senderName?: string,
  relatedId?: string,
  link?: string
) {
  try {
    // ユーザーがこの機能の通知をオフにしている場合は何も作成しない
    if (!(await isNotificationFeatureEnabled(userId, type))) {
      return;
    }

    // アプリ内通知を作成
    const { error } = await supabase
      .from('notifications')
      .insert({
        user_id: userId,
        organization_id: organizationId,
        type,
        title,
        message,
        sender_id: senderId,
        sender_name: senderName,
        related_id: relatedId,
        link,
        is_read: false,
      });

    if (error) {
      console.error('Create notification error:', error);
    }

    // プッシュ通知も送信（バックグラウンドで実行）
    // 通知タイプに応じてプッシュ通知を送信
    const pushNotificationTypes = [
      'board_post',
      'board_comment',
      'task_assigned',
      'task_comment',
      'project_assigned',
      'role_changed',
      'new_member',
      'manual_added',
      'survey',
      'expense_submitted',
      'expense_approved',
      'expense_settled',
      'expense_settlement_review',
      'expense_settlement_rejected',
      'income_submitted',
      'income_confirmed',
      'event_participant',
    ];
    if (pushNotificationTypes.includes(type)) {
      sendPushNotification(supabase, userId, organizationId, {
        title,
        body: message,
        data: {
          type,
          relatedId,
          senderId,
          link,
          organizationId,
          tag: `${type}-${relatedId || Date.now()}`,
        },
      }).catch(err => {
        console.error('Push notification failed:', err);
      });
    }
  } catch (error) {
    console.error('Create notification error:', error);
  }
}

// 機能別通知設定: 既定値
const NOTIFICATION_PREF_KEYS = ['board', 'schedule', 'task', 'project', 'accounting', 'manual', 'member', 'survey'];
const defaultNotificationPrefs = () => Object.fromEntries(NOTIFICATION_PREF_KEYS.map(k => [k, true]));

// 機能別通知設定: 取得
app.get("/make-server-04680042/notification-preferences", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const stored = (await kv.get(`notification_prefs:${user.id}`)) || {};
    return c.json({ success: true, preferences: { ...defaultNotificationPrefs(), ...stored } });
  } catch (error) {
    console.error('Get notification preferences error:', error);
    return c.json({ error: '通知設定の取得に失敗しました' }, 500);
  }
});

// 機能別通知設定: 更新
app.put("/make-server-04680042/notification-preferences", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const body = await c.req.json();
    const incoming = body.preferences || {};
    const current = (await kv.get(`notification_prefs:${user.id}`)) || {};
    const next: Record<string, boolean> = { ...current };
    for (const key of NOTIFICATION_PREF_KEYS) {
      if (typeof incoming[key] === 'boolean') next[key] = incoming[key];
    }
    await kv.set(`notification_prefs:${user.id}`, next);
    return c.json({ success: true, preferences: { ...defaultNotificationPrefs(), ...next } });
  } catch (error) {
    console.error('Update notification preferences error:', error);
    return c.json({ error: '通知設定の更新に失敗しました' }, 500);
  }
});

// 着せ替えテーマ (ユーザー × 団体ごとの設定。団体メンバー全員には影響しない)
// 例) 同じユーザーでも「藤龍祭」と「KPAL」で別々のテーマを選べる。
// フロントの src/utils/theme.ts の ThemeId と一致させること
const USER_THEME_IDS = ['default', 'forest', 'sakura', 'umi', 'aero', 'win98', 'kira8bit', 'haijinja', 'kpal', 'touryu', 'gakuyu'];

// 団体専用テーマ: テーマID → 選択に必要な団体ID (いずれかに所属していればOK)
// フロントの src/utils/theme.ts の requiredOrganizationIds と一致させること
// ※ organization_members.organization_id の値 ("org-xxx" 形式)。organizations テーブルの UUID ではない
const RESTRICTED_THEME_ORGS: Record<string, string[]> = {
  kpal: ['org-004'],   // KPAL
  touryu: ['org-002'], // 藤龍祭実行委員会
  gakuyu: ['org-001'], // 学友会執行部
};

// 団体専用テーマの別判定: プロフィール設定「所属団体 > 団体を追加」で登録した団体名
// (user_metadata.externalOrganizations) がこの名称のいずれかと一致しても選択可。
// フロントの src/utils/theme.ts の requiredOrganizationNames と一致させること
const RESTRICTED_THEME_ORG_NAMES: Record<string, string[]> = {
  kpal: ['KPAL', 'ケーパル'],
  touryu: ['藤龍祭実行委員会', '藤龍祭', '藤龍祭実行委員'],
  gakuyu: ['学友会執行部', '学友会'],
};

// 団体名の比較用正規化 (空白除去・全角英数→半角・小文字化)。フロント側と同じロジック
function normalizeOrganizationName(name: unknown): string {
  return String(name ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase();
}

// 団体専用テーマを使えるか (所属団体のいずれかが条件を満たす、または
// プロフィールの外部団体名が該当団体名と一致する)
// user はローカル検証のユーザー (GET /user-theme は起動のたびに呼ばれるため Auth に問い合わせない)。
// user_metadata の外部団体名はトークン発行時点の値 (最大 1 時間古い) だが、見た目のテーマ判定なので許容する。
async function canUseTheme(supabase: any, user: { id: string; user_metadata?: any }, theme: string): Promise<boolean> {
  const requiredOrgIds = RESTRICTED_THEME_ORGS[theme] ?? [];
  const requiredOrgNames = RESTRICTED_THEME_ORG_NAMES[theme] ?? [];
  if (requiredOrgIds.length === 0 && requiredOrgNames.length === 0) return true;

  if (requiredOrgNames.length > 0) {
    const wanted = new Set(requiredOrgNames.map(normalizeOrganizationName));
    const external: unknown[] = Array.isArray(user.user_metadata?.externalOrganizations)
      ? user.user_metadata.externalOrganizations
      : [];
    if (external.some((n) => wanted.has(normalizeOrganizationName(n)))) return true;
  }

  if (requiredOrgIds.length === 0) return false;
  const { data: memberships, error } = await supabase
    .from('organization_members')
    .select('organization_id')
    .eq('user_id', user.id)
    .in('organization_id', requiredOrgIds)
    .limit(1);
  if (error) throw error;
  return !!memberships && memberships.length > 0;
}

// テーマの保存キー: ユーザー × 団体ごと (`user_theme:<userId>:<organizationId>`)
function userThemeKey(userId: string, organizationId: string): string {
  return `user_theme:${userId}:${organizationId}`;
}

// 旧バージョン (アカウント単位) の保存キー。団体ごとの設定がまだ無い団体では
// この値を初期値として引き継ぐ (フロントの localStorage キャッシュも同じ移行ルール)。
function legacyUserThemeKey(userId: string): string {
  return `user_theme:${userId}`;
}

// 着せ替えテーマ: 取得 (?organizationId=org-xxx。未指定の場合は旧アカウント単位の値)
app.get("/make-server-04680042/user-theme", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const organizationId = (c.req.query('organizationId') ?? '').trim();
    // その団体の設定がまだ「無い」ときだけ、旧アカウント単位の設定を引き継ぐ。
    // (記録はあるが値が不正な場合に旧設定を復活させないよう、値の妥当性ではなく有無で判定する)
    let stored = organizationId ? await kv.get(userThemeKey(user.id, organizationId)) : null;
    if (stored === undefined || stored === null) {
      stored = await kv.get(legacyUserThemeKey(user.id));
    }
    let theme = USER_THEME_IDS.includes(stored?.theme) ? stored.theme : 'default';
    // 団体専用テーマは、その団体を抜けた後は標準に戻す
    if (theme !== 'default' && !(await canUseTheme(supabase, user, theme))) {
      theme = 'default';
    }
    return c.json({ success: true, theme, organizationId: organizationId || null });
  } catch (error) {
    console.error('Get user theme error:', error);
    return c.json({ error: 'テーマ設定の取得に失敗しました' }, 500);
  }
});

// 着せ替えテーマ: 更新 (body: { theme, organizationId })
// organizationId は必須。旧クライアント (団体IDを送らない) からの保存を受け付けると
// アカウント単位の旧キーが動き続け、まだ設定していない団体のテーマまで変わってしまうため。
// 旧キーは「団体ごとの設定がまだ無い団体の初期値」として読み取り専用で使う。
app.put("/make-server-04680042/user-theme", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const body = await c.req.json();
    const theme = body?.theme;
    if (!USER_THEME_IDS.includes(theme)) {
      return c.json({ error: '不正なテーマです' }, 400);
    }
    const organizationId = typeof body?.organizationId === 'string' ? body.organizationId.trim() : '';
    if (!organizationId) {
      return c.json({ error: '団体が指定されていません。アプリを再読み込みしてからお試しください' }, 400);
    }
    // 自分が所属している団体の設定だけを保存できる
    // (重複行があっても 500 にならないよう single ではなく limit(1) で判定する)
    const { data: memberships, error: memberError } = await supabase
      .from('organization_members')
      .select('id')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .limit(1);
    if (memberError) throw memberError;
    if (!memberships || memberships.length === 0) {
      return c.json({ error: 'この団体に所属していません' }, 403);
    }
    if (!(await canUseTheme(supabase, user, theme))) {
      return c.json({ error: 'このテーマは対象の団体に所属しているメンバーのみ選択できます' }, 403);
    }
    // 団体を抜けてもこの設定は消さない (再加入したときに以前のテーマがそのまま戻る)。
    // アカウント削除時だけ /users/account/delete でまとめて削除する。
    await kv.set(userThemeKey(user.id, organizationId), { theme, organizationId, updatedAt: new Date().toISOString() });
    return c.json({ success: true, theme, organizationId });
  } catch (error) {
    console.error('Update user theme error:', error);
    return c.json({ error: 'テーマ設定の更新に失敗しました' }, 500);
  }
});

// アカウント削除（本人のみ）
app.post("/make-server-04680042/users/account/delete", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    const userId = user.id;

    // 唯一の管理者である団体がある場合は削除をブロック（団体が管理者不在になるのを防ぐ）
    const { data: myMemberships } = await supabase
      .from('organization_members')
      .select('organization_id, organization_name, role')
      .eq('user_id', userId);
    const adminOrgs = (myMemberships || []).filter((m: any) => m.role === 'admin');
    const soleAdminOrgs: string[] = [];
    for (const m of adminOrgs) {
      const { data: admins } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', m.organization_id)
        .eq('role', 'admin');
      if (!admins || admins.length <= 1) soleAdminOrgs.push(m.organization_name || m.organization_id);
    }
    if (soleAdminOrgs.length > 0) {
      return c.json({
        error: `あなたは次の団体の唯一の管理者です: ${soleAdminOrgs.join('、')}。\n他のメンバーを管理者に変更するか、団体を削除してからアカウントを削除してください。`,
        soleAdminOrgs,
      }, 400);
    }

    // 所属レコードを削除
    try { await supabase.from('organization_member_departments').delete().eq('user_id', userId); } catch (e) { console.error('delete member_departments error:', e); }
    try { await supabase.from('organization_members').delete().eq('user_id', userId); } catch (e) { console.error('delete organization_members error:', e); }

    // 通知・プッシュ購読を削除
    try { await supabase.from('notifications').delete().eq('user_id', userId); } catch (e) { console.error('delete notifications error:', e); }
    try { await supabase.from('push_subscriptions').delete().eq('user_id', userId); } catch (e) { console.error('delete push_subscriptions error:', e); }

    // KV データを削除
    try { await kv.del(`busyness:${userId}`); } catch (e) {}
    try { await kv.del(`fcm_token:${userId}`); } catch (e) {}
    try { await kv.del(`notification_prefs:${userId}`); } catch (e) {}
    // 着せ替えテーマ (旧アカウント単位 + 団体ごと。所属団体は上で取得済みの myMemberships を使う)
    try { await kv.del(legacyUserThemeKey(userId)); } catch (e) {}
    for (const m of (myMemberships || [])) {
      try { await kv.del(userThemeKey(userId, (m as any).organization_id)); } catch (e) {}
    }

    // プロフィール画像を削除（chat-files バケットの profiles/{userId}/...）
    try {
      const path = (user.user_metadata as any)?.profileImagePath;
      if (path) await supabase.storage.from('chat-files').remove([path]);
    } catch (e) { console.error('remove profile image error:', e); }

    // 認証ユーザーを削除
    const { error: delError } = await supabase.auth.admin.deleteUser(userId);
    if (delError) {
      console.error('Delete auth user error:', delError);
      return c.json({ error: 'アカウントの削除に失敗しました' }, 500);
    }

    return c.json({ success: true, message: 'アカウントを削除しました' });
  } catch (error) {
    console.error('Account deletion error:', error);
    return c.json({ error: `アカウント削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 通知一覧取得エンドポイント
app.get("/make-server-04680042/notifications/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const limit = parseInt(c.req.query('limit') || '50');
    const unreadOnly = c.req.query('unreadOnly') === 'true';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    let query = supabase
      .from('notifications')
      .select('*')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (unreadOnly) {
      query = query.eq('is_read', false);
    }

    const { data: notifications, error: notificationsError } = await query;

    if (notificationsError) {
      console.error('Get notifications error:', notificationsError);
      return c.json({ error: '通知の取得に失敗しました' }, 500);
    }

    // 未読数を取得
    const { count: unreadCount } = await supabase
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .eq('is_read', false);

    return c.json({
      success: true,
      notifications: notifications || [],
      unreadCount: unreadCount || 0,
    });

  } catch (error) {
    console.error('Get notifications error:', error);
    return c.json({ error: `通知取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 未読通知数取得エンドポイント
app.get("/make-server-04680042/notifications/:organizationId/unread-count", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { count: unreadCount } = await supabase
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .eq('is_read', false);

    return c.json({
      success: true,
      unreadCount: unreadCount || 0,
    });

  } catch (error) {
    console.error('Get unread count error:', error);
    return c.json({ error: `未読数取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 通知を既読にするエンドポイント
app.put("/make-server-04680042/notifications/:notificationId/read", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const notificationId = c.req.param('notificationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { error: updateError } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notificationId)
      .eq('user_id', user.id);

    if (updateError) {
      console.error('Update notification error:', updateError);
      return c.json({ error: '通知の更新に失敗しました' }, 500);
    }

    return c.json({ success: true });

  } catch (error) {
    console.error('Mark notification read error:', error);
    return c.json({ error: `通知更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全通知を既読にするエンドポイント
app.put("/make-server-04680042/notifications/:organizationId/read-all", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { error: updateError } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .eq('is_read', false);

    if (updateError) {
      console.error('Update all notifications error:', updateError);
      return c.json({ error: '通知の更新に失敗しました' }, 500);
    }

    return c.json({ success: true });

  } catch (error) {
    console.error('Mark all notifications read error:', error);
    return c.json({ error: `通知更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== 全体通知（お知らせ）API =====

// 全体通知一覧取得
app.get("/make-server-04680042/announcements/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const includePending = c.req.query('includePending') === 'true';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーの権限を確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 通知を取得（管理者は承認待ちも取得可能）
    let query = supabase
      .from('organization_announcements')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (!includePending || membership.role !== 'admin') {
      query = query.eq('is_approved', true);
    }

    const { data: announcements, error: fetchError } = await query;

    if (fetchError) {
      console.error('Fetch announcements error:', fetchError);
      return c.json({ error: '通知の取得に失敗しました' }, 500);
    }

    // 承認待ちの通知数を取得（管理者のみ）
    let pendingCount = 0;
    if (membership.role === 'admin') {
      const { count } = await supabase
        .from('organization_announcements')
        .select('*', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
        .eq('is_approved', false);
      pendingCount = count || 0;
    }

    return c.json({
      success: true,
      announcements,
      pendingCount,
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get announcements error:', error);
    return c.json({ error: `通知取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知作成
app.post("/make-server-04680042/announcements/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { title, description, color } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title || title.trim() === '') {
      return c.json({ error: 'タイトルを入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーの権限を確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const creatorName = user.user_metadata?.name || user.email;
    const isAdmin = membership.role === 'admin';

    // 通知を作成（管理者の場合は自動承認）
    const { data: announcement, error: insertError } = await supabase
      .from('organization_announcements')
      .insert({
        organization_id: organizationId,
        title: title.trim(),
        description: description?.trim() || '',
        color: color || 'blue',
        created_by: user.id,
        created_by_name: creatorName,
        is_approved: isAdmin,
        approved_by: isAdmin ? user.id : null,
        approved_at: isAdmin ? new Date().toISOString() : null,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Insert announcement error:', insertError);
      return c.json({ error: '通知の作成に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      announcement,
      message: isAdmin ? '通知を作成しました' : '通知を申請しました。管理者の承認後に公開されます。',
      needsApproval: !isAdmin,
    });

  } catch (error) {
    console.error('Create announcement error:', error);
    return c.json({ error: `通知作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知承認（管理者のみ）
app.put("/make-server-04680042/announcements/:organizationId/:announcementId/approve", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const announcementId = c.req.param('announcementId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限を確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // 通知を承認
    const { error: updateError } = await supabase
      .from('organization_announcements')
      .update({
        is_approved: true,
        approved_by: user.id,
        approved_at: new Date().toISOString(),
      })
      .eq('id', announcementId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Approve announcement error:', updateError);
      return c.json({ error: '通知の承認に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: '通知を承認しました',
    });

  } catch (error) {
    console.error('Approve announcement error:', error);
    return c.json({ error: `通知承認中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知削除
app.delete("/make-server-04680042/announcements/:organizationId/:announcementId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const announcementId = c.req.param('announcementId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーの権限を確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 通知を取得
    const { data: announcement } = await supabase
      .from('organization_announcements')
      .select('created_by')
      .eq('id', announcementId)
      .single();

    // 管理者または作成者のみ削除可能
    if (membership.role !== 'admin' && announcement?.created_by !== user.id) {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    const { error: deleteError } = await supabase
      .from('organization_announcements')
      .delete()
      .eq('id', announcementId)
      .eq('organization_id', organizationId);

    if (deleteError) {
      console.error('Delete announcement error:', deleteError);
      return c.json({ error: '通知の削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: '通知を削除しました',
    });

  } catch (error) {
    console.error('Delete announcement error:', error);
    return c.json({ error: `通知削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知却下（管理者のみ）
app.delete("/make-server-04680042/announcements/:organizationId/:announcementId/reject", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const announcementId = c.req.param('announcementId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限を確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // 未承認の通知を削除
    const { error: deleteError } = await supabase
      .from('organization_announcements')
      .delete()
      .eq('id', announcementId)
      .eq('organization_id', organizationId)
      .eq('is_approved', false);

    if (deleteError) {
      console.error('Reject announcement error:', deleteError);
      return c.json({ error: '通知の却下に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: '通知を却下しました',
    });

  } catch (error) {
    console.error('Reject announcement error:', error);
    return c.json({ error: `通知却下中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== 全体通知の既読・リアクション API =====
// DDL: supabase/migrations/029_announcement_reads_and_reactions.sql
//  - announcement_reads(announcement_id, user_id, organization_id, user_name, read_at)
//    RLS: 自分の行 + 同一団体 admin は全行 SELECT 可。書き込みは service_role のみ（このルート経由）。
//  - announcement_reactions(announcement_id, user_id, organization_id, emoji, created_at)
//    RLS: SELECT は自分の行のみ（匿名リアクション。ボードの board_reactions と同じ方式）。
//    件数は SECURITY DEFINER の RPC announcement_reaction_counts で emoji ごとの集計のみ返す。
//    書き込みは service_role のみ（この /react 経由）。

// 全体通知の既読を記録（複数まとめて可）
// body: { announcementIds: string[] }
app.post("/make-server-04680042/announcements/:organizationId/reads", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const rawIds = Array.isArray(body?.announcementIds) ? body.announcementIds : [];
    const ids = Array.from(new Set(rawIds.filter((v: unknown) => typeof v === 'string' && v.length > 0))) as string[];
    if (ids.length === 0) return c.json({ success: true, marked: 0 });
    if (ids.length > 200) return c.json({ error: '一度に既読にできるのは200件までです' }, 400);

    // 指定 ID のうち、この団体に実在する承認済み通知だけを既読にする
    const { data: valid, error: validError } = await supabase
      .from('organization_announcements')
      .select('id')
      .eq('organization_id', organizationId)
      .in('id', ids);
    if (validError) {
      console.error('Announcement reads validation error:', validError);
      return c.json({ error: '既読の記録に失敗しました' }, 500);
    }
    const validIds = (valid || []).map((r: { id: string }) => r.id);
    if (validIds.length === 0) return c.json({ success: true, marked: 0 });

    const userName = user.user_metadata?.name || user.email || '';
    const rows = validIds.map((announcementId: string) => ({
      announcement_id: announcementId,
      user_id: user.id,
      organization_id: organizationId,
      user_name: userName,
    }));

    // 初回の既読時刻を保持したいので、既存行は上書きしない
    const { error: upsertError } = await supabase
      .from('announcement_reads')
      .upsert(rows, { onConflict: 'announcement_id,user_id', ignoreDuplicates: true });
    if (upsertError) {
      console.error('Announcement reads upsert error:', upsertError);
      return c.json({ error: `既読の記録に失敗しました: ${upsertError.message}` }, 500);
    }

    return c.json({ success: true, marked: validIds.length });
  } catch (error: any) {
    console.error('Mark announcement read error:', error);
    return c.json({ error: `既読の記録中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知の既読状況を取得（管理者のみ）— 既読メンバーと未読メンバーを返す
app.get("/make-server-04680042/announcements/:organizationId/:announcementId/reads", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const announcementId = c.req.param('announcementId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者のみ既読状況を確認できます' }, 403);

    const { data: announcement } = await supabase
      .from('organization_announcements')
      .select('id')
      .eq('id', announcementId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!announcement) return c.json({ error: '通知が見つかりません' }, 404);

    const [membersRes, readsRes] = await Promise.all([
      supabase.from('organization_members').select('user_id').eq('organization_id', organizationId),
      supabase.from('announcement_reads').select('user_id, user_name, read_at').eq('announcement_id', announcementId),
    ]);
    if (membersRes.error) {
      console.error('Announcement reads members error:', membersRes.error);
      return c.json({ error: 'メンバーの取得に失敗しました' }, 500);
    }
    if (readsRes.error) {
      console.error('Announcement reads fetch error:', readsRes.error);
      return c.json({ error: '既読状況の取得に失敗しました' }, 500);
    }

    const memberIds = Array.from(new Set((membersRes.data || []).map((m: { user_id: string }) => m.user_id)));
    const readRows = (readsRes.data || []) as Array<{ user_id: string; user_name: string | null; read_at: string }>;
    const readAtById = new Map(readRows.map((r) => [r.user_id, r]));

    // 名前は public_user_profiles から一括解決（未設定なら既読時のスナップショットで補完）
    const nameById = new Map<string, string>();
    const idsForNames = Array.from(new Set([...memberIds, ...readRows.map((r) => r.user_id)]));
    for (let i = 0; i < idsForNames.length; i += 1000) {
      const chunk = idsForNames.slice(i, i + 1000);
      const { data: profiles } = await supabase
        .from('public_user_profiles').select('id, name').in('id', chunk);
      for (const p of (profiles || []) as Array<{ id: string; name: string }>) {
        if (p.name) nameById.set(p.id, p.name);
      }
    }
    const resolveName = (id: string) => nameById.get(id) || readAtById.get(id)?.user_name || 'Unknown';

    // 既読/未読はどちらも「現在の団体メンバー」を基準にする。
    // 退会済みユーザーの既読行は件数にも一覧にも含めない（既読数と一覧の食い違いを防ぐ）。
    const memberIdSet = new Set(memberIds);
    const readers = readRows
      .filter((r) => memberIdSet.has(r.user_id))
      .map((r) => ({ userId: r.user_id, name: resolveName(r.user_id), readAt: r.read_at }))
      .sort((a, b) => new Date(b.readAt).getTime() - new Date(a.readAt).getTime());

    const unread = memberIds
      .filter((id) => !readAtById.has(id))
      .map((id) => ({ userId: id, name: resolveName(id) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

    return c.json({
      success: true,
      totalMembers: memberIds.length,
      readCount: readers.length,
      readers,
      unread,
    });
  } catch (error: any) {
    console.error('Get announcement reads error:', error);
    return c.json({ error: `既読状況の取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 全体通知の絵文字リアクション（匿名・トグル）
// body: { emoji: string, reacted: boolean }
// フロント（Dashboard.tsx）の ANNOUNCEMENT_REACTION_EMOJIS と必ず揃えること
const ANNOUNCEMENT_REACTION_EMOJIS = ['👍', '❤️', '😆', '😮', '🎉', '🙏'];
app.post("/make-server-04680042/announcements/:organizationId/:announcementId/react", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const announcementId = c.req.param('announcementId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const body = await c.req.json().catch(() => ({}));
    const emoji = String(body?.emoji ?? '');
    const reacted = body?.reacted === true;
    if (!ANNOUNCEMENT_REACTION_EMOJIS.includes(emoji)) return c.json({ error: '不正なリアクションです' }, 400);

    // 承認待ちの通知は一般メンバーに見えないのでリアクションもさせない
    const { data: announcement } = await supabase
      .from('organization_announcements')
      .select('id, is_approved, created_by')
      .eq('id', announcementId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!announcement) return c.json({ error: '通知が見つかりません' }, 404);
    const canReact = announcement.is_approved === true
      || membership.role === 'admin'
      || announcement.created_by === user.id;
    if (!canReact) return c.json({ error: 'この通知にリアクションする権限がありません' }, 403);

    if (reacted) {
      // 匿名リアクション: 名前は保存しない（user_id はトグル/重複防止のためだけに保持）
      const { error: upsertError } = await supabase
        .from('announcement_reactions')
        .upsert(
          { announcement_id: announcementId, user_id: user.id, organization_id: organizationId, emoji },
          { onConflict: 'announcement_id,user_id,emoji' },
        );
      if (upsertError) {
        console.error('Announcement reaction upsert error:', upsertError);
        return c.json({ error: `リアクションに失敗しました: ${upsertError.message}` }, 500);
      }
    } else {
      const { error: deleteError } = await supabase
        .from('announcement_reactions').delete()
        .eq('announcement_id', announcementId).eq('user_id', user.id).eq('emoji', emoji);
      if (deleteError) {
        console.error('Announcement reaction delete error:', deleteError);
        return c.json({ error: `リアクションの解除に失敗しました: ${deleteError.message}` }, 500);
      }
    }

    return c.json({ success: true });
  } catch (error: any) {
    console.error('Announcement reaction error:', error);
    return c.json({ error: `リアクション中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== 備品管理API =====

// 備品一覧取得
app.get("/make-server-04680042/equipment/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 備品一覧を取得
    const { data: equipment, error: fetchError } = await supabase
      .from('equipment')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (fetchError) {
      console.error('Fetch equipment error:', fetchError);
      return c.json({ error: '備品の取得に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      equipment: equipment || [],
      currentUserRole: membership.role,
    });

  } catch (error) {
    console.error('Get equipment error:', error);
    return c.json({ error: `備品取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品登録
app.post("/make-server-04680042/equipment/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const body = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!body.name || body.name.trim() === '') {
      return c.json({ error: '備品名を入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 備品を登録
    const { data: equipment, error: insertError } = await supabase
      .from('equipment')
      .insert({
        organization_id: organizationId,
        name: body.name.trim(),
        category: body.category?.trim() || null,
        quantity: body.quantity || 1,
        unit: body.unit?.trim() || '個',
        location: body.location?.trim() || null,
        status: body.status || 'available',
        lending_to: body.lendingTo?.trim() || null,
        purchase_date: body.purchaseDate || null,
        purchase_price: body.purchasePrice || null,
        notes: body.notes?.trim() || null,
        created_by: user.id,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Insert equipment error:', insertError);
      return c.json({ error: '備品の登録に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      equipment,
      message: '備品を登録しました',
    });

  } catch (error) {
    console.error('Create equipment error:', error);
    return c.json({ error: `備品登録中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品更新
app.put("/make-server-04680042/equipment/:organizationId/:equipmentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');
    const body = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase
      .from('profiles')
      .select('user_name')
      .eq('user_id', user.id)
      .single();

    const userName = userData?.user_name || user.user_metadata?.name || 'Unknown';

    // 現在の備品情報を取得（履歴用）
    const { data: oldEquipment } = await supabase
      .from('equipment')
      .select('*')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .single();

    if (!oldEquipment) {
      return c.json({ error: '備品が見つかりません' }, 404);
    }

    const statusLabels: Record<string, string> = {
      available: '利用可能',
      lending: '貸し出し中',
      broken: '故障',
      disposed: '廃棄済み',
    };

    // 備品を更新
    const updateData: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (body.name !== undefined) updateData.name = body.name.trim();
    if (body.category !== undefined) updateData.category = body.category?.trim() || null;
    if (body.quantity !== undefined) updateData.quantity = body.quantity;
    if (body.unit !== undefined) updateData.unit = body.unit?.trim() || '個';
    if (body.location !== undefined) updateData.location = body.location?.trim() || null;
    if (body.status !== undefined) updateData.status = body.status;
    if (body.lendingTo !== undefined) updateData.lending_to = body.lendingTo?.trim() || null;
    if (body.purchaseDate !== undefined) updateData.purchase_date = body.purchaseDate || null;
    if (body.purchasePrice !== undefined) updateData.purchase_price = body.purchasePrice || null;
    if (body.notes !== undefined) updateData.notes = body.notes?.trim() || null;

    const { data: equipment, error: updateError } = await supabase
      .from('equipment')
      .update(updateData)
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      console.error('Update equipment error:', updateError);
      return c.json({ error: '備品の更新に失敗しました' }, 500);
    }

    // 変更履歴を記録
    const changes = [];
    const fieldLabels: Record<string, string> = {
      name: '備品名',
      category: 'カテゴリ',
      quantity: '数量',
      unit: '単位',
      location: '保管場所',
      status: '状態',
      lending_to: '貸し出し先',
      purchase_date: '購入日',
      purchase_price: '購入価格',
      notes: '備考',
    };

    if (body.name !== undefined && oldEquipment.name !== body.name.trim()) {
      changes.push({ field: 'name', field_label: fieldLabels.name, old_value: oldEquipment.name, new_value: body.name.trim() });
    }
    if (body.category !== undefined && oldEquipment.category !== (body.category?.trim() || null)) {
      changes.push({ field: 'category', field_label: fieldLabels.category, old_value: oldEquipment.category || '-', new_value: body.category?.trim() || '-' });
    }
    if (body.quantity !== undefined && oldEquipment.quantity !== body.quantity) {
      changes.push({ field: 'quantity', field_label: fieldLabels.quantity, old_value: `${oldEquipment.quantity}`, new_value: `${body.quantity}` });
    }
    if (body.unit !== undefined && oldEquipment.unit !== (body.unit?.trim() || '個')) {
      changes.push({ field: 'unit', field_label: fieldLabels.unit, old_value: oldEquipment.unit, new_value: body.unit?.trim() || '個' });
    }
    if (body.location !== undefined && oldEquipment.location !== (body.location?.trim() || null)) {
      changes.push({ field: 'location', field_label: fieldLabels.location, old_value: oldEquipment.location || '-', new_value: body.location?.trim() || '-' });
    }
    if (body.status !== undefined && oldEquipment.status !== body.status) {
      changes.push({ field: 'status', field_label: fieldLabels.status, old_value: statusLabels[oldEquipment.status] || oldEquipment.status, new_value: statusLabels[body.status] || body.status });
    }
    if (body.lendingTo !== undefined && oldEquipment.lending_to !== (body.lendingTo?.trim() || null)) {
      changes.push({ field: 'lending_to', field_label: fieldLabels.lending_to, old_value: oldEquipment.lending_to || '-', new_value: body.lendingTo?.trim() || '-' });
    }
    if (body.notes !== undefined && oldEquipment.notes !== (body.notes?.trim() || null)) {
      changes.push({ field: 'notes', field_label: fieldLabels.notes, old_value: oldEquipment.notes ? '(変更前)' : '-', new_value: body.notes?.trim() ? '(変更後)' : '-' });
    }

    if (changes.length > 0) {
      await supabase
        .from('equipment_history')
        .insert({
          equipment_id: equipmentId,
          organization_id: organizationId,
          changed_by: user.id,
          changed_by_name: userName,
          change_type: 'update',
          changes: changes,
        });
    }

    return c.json({
      success: true,
      equipment,
      message: '備品を更新しました',
    });

  } catch (error) {
    console.error('Update equipment error:', error);
    return c.json({ error: `備品更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品の状態のみをクイック更新（一覧からの変更用）
app.patch("/make-server-04680042/equipment/:organizationId/:equipmentId/status", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');
    const body = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // ユーザー名を取得
    const { data: userData } = await supabase
      .from('profiles')
      .select('user_name')
      .eq('user_id', user.id)
      .single();

    const userName = userData?.user_name || user.user_metadata?.name || 'Unknown';

    // 現在の備品情報を取得（履歴用）
    const { data: oldEquipment } = await supabase
      .from('equipment')
      .select('*')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .single();

    if (!oldEquipment) {
      return c.json({ error: '備品が見つかりません' }, 404);
    }

    const statusLabels: Record<string, string> = {
      available: '利用可能',
      lending: '貸し出し中',
      broken: '故障',
      disposed: '廃棄済み',
    };

    // 状態を更新
    const updateData: Record<string, unknown> = {
      status: body.status,
      updated_at: new Date().toISOString(),
    };

    // 貸し出し中の場合は貸し出し先も更新
    if (body.status === 'lending' && body.lendingTo) {
      updateData.lending_to = body.lendingTo.trim();
    } else if (body.status !== 'lending') {
      updateData.lending_to = null;
    }

    const { data: equipment, error: updateError } = await supabase
      .from('equipment')
      .update(updateData)
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (updateError) {
      console.error('Update equipment status error:', updateError);
      return c.json({ error: '状態の更新に失敗しました' }, 500);
    }

    // 履歴を記録
    const changes = [];
    if (oldEquipment.status !== body.status) {
      changes.push({
        field: 'status',
        field_label: '状態',
        old_value: statusLabels[oldEquipment.status] || oldEquipment.status,
        new_value: statusLabels[body.status] || body.status,
      });
    }
    if (body.status === 'lending' && body.lendingTo && oldEquipment.lending_to !== body.lendingTo) {
      changes.push({
        field: 'lending_to',
        field_label: '貸し出し先',
        old_value: oldEquipment.lending_to || '-',
        new_value: body.lendingTo,
      });
    }

    if (changes.length > 0) {
      await supabase
        .from('equipment_history')
        .insert({
          equipment_id: equipmentId,
          organization_id: organizationId,
          changed_by: user.id,
          changed_by_name: userName,
          change_type: 'update',
          changes: changes,
        });
    }

    return c.json({
      success: true,
      equipment,
      message: '状態を更新しました',
    });

  } catch (error) {
    console.error('Update equipment status error:', error);
    return c.json({ error: `状態更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品の変更履歴を取得
app.get("/make-server-04680042/equipment/:organizationId/:equipmentId/history", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 履歴を取得
    const { data: history, error: historyError } = await supabase
      .from('equipment_history')
      .select('*')
      .eq('equipment_id', equipmentId)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (historyError) {
      console.error('Get equipment history error:', historyError);
      return c.json({ error: '履歴の取得に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      history: history || [],
    });

  } catch (error) {
    console.error('Get equipment history error:', error);
    return c.json({ error: `履歴取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品削除
app.delete("/make-server-04680042/equipment/:organizationId/:equipmentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // メンバーシップ確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 備品を削除
    const { error: deleteError } = await supabase
      .from('equipment')
      .delete()
      .eq('id', equipmentId)
      .eq('organization_id', organizationId);

    if (deleteError) {
      console.error('Delete equipment error:', deleteError);
      return c.json({ error: '備品の削除に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: '備品を削除しました',
    });

  } catch (error) {
    console.error('Delete equipment error:', error);
    return c.json({ error: `備品削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品画像アップロード
app.post("/make-server-04680042/equipment/:organizationId/:equipmentId/image", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const formData = await c.req.formData();
    const file = formData.get('image') as File;

    if (!file) {
      return c.json({ error: '画像ファイルが必要です' }, 400);
    }

    // 古い画像があれば削除
    const { data: existingEquipment } = await supabase
      .from('equipment')
      .select('image_url')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .single();

    if (existingEquipment?.image_url) {
      // URLからパスを抽出して削除
      const oldUrl = existingEquipment.image_url;
      const pathMatch = oldUrl.match(/\/equipment\/(.+)$/);
      if (pathMatch) {
        await supabase.storage.from('equipment').remove([pathMatch[1]]);
      }
    }

    // 画像をアップロード
    const fileExt = file.name.split('.').pop() || 'jpg';
    const filePath = `${organizationId}/${equipmentId}/${Date.now()}.${fileExt}`;
    const arrayBuffer = await file.arrayBuffer();

    const { error: uploadError } = await supabase.storage
      .from('equipment')
      .upload(filePath, arrayBuffer, {
        contentType: file.type,
        upsert: true,
      });

    if (uploadError) {
      console.error('Equipment image upload error:', uploadError);
      return c.json({ error: '画像のアップロードに失敗しました' }, 500);
    }

    // 公開URLを取得
    const { data: publicUrlData } = supabase.storage
      .from('equipment')
      .getPublicUrl(filePath);

    const imageUrl = publicUrlData?.publicUrl || '';

    // equipmentテーブルを更新
    const { error: updateError } = await supabase
      .from('equipment')
      .update({ image_url: imageUrl })
      .eq('id', equipmentId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Update equipment image_url error:', updateError);
      return c.json({ error: '画像URLの保存に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      imageUrl,
      message: '画像をアップロードしました',
    });

  } catch (error) {
    console.error('Equipment image upload error:', error);
    return c.json({ error: `画像アップロード中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 備品画像削除
app.delete("/make-server-04680042/equipment/:organizationId/:equipmentId/image", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const equipmentId = c.req.param('equipmentId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 現在の画像URLを取得
    const { data: equipment } = await supabase
      .from('equipment')
      .select('image_url')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .single();

    if (equipment?.image_url) {
      const pathMatch = equipment.image_url.match(/\/equipment\/(.+)$/);
      if (pathMatch) {
        await supabase.storage.from('equipment').remove([pathMatch[1]]);
      }
    }

    // image_urlをnullに更新
    const { error: updateError } = await supabase
      .from('equipment')
      .update({ image_url: null })
      .eq('id', equipmentId)
      .eq('organization_id', organizationId);

    if (updateError) {
      console.error('Remove equipment image error:', updateError);
      return c.json({ error: '画像の削除に失敗しました' }, 500);
    }

    return c.json({ success: true, message: '画像を削除しました' });

  } catch (error) {
    console.error('Equipment image delete error:', error);
    return c.json({ error: `画像削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== プッシュ通知API =====

// プッシュ購読を保存
app.post("/make-server-04680042/push-subscriptions", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { userId, organizationId, subscription } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!subscription?.endpoint || !subscription?.keys) {
      return c.json({ error: '無効な購読情報です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 購読を保存（既存の場合は更新）
    const { error: upsertError } = await supabase
      .from('push_subscriptions')
      .upsert({
        user_id: userId,
        organization_id: organizationId,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
        updated_at: new Date().toISOString(),
      }, {
        onConflict: 'user_id,organization_id'
      });

    if (upsertError) {
      console.error('Upsert push subscription error:', upsertError);
      return c.json({ error: '購読の保存に失敗しました' }, 500);
    }

    return c.json({ success: true, message: 'プッシュ通知を有効にしました' });

  } catch (error) {
    console.error('Save push subscription error:', error);
    return c.json({ error: `購読保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プッシュ購読を全団体に保存
app.post("/make-server-04680042/push-subscriptions/all", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { userId, subscription } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!subscription?.endpoint || !subscription?.keys) {
      return c.json({ error: '無効な購読情報です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーが所属する全団体を取得
    const { data: memberships, error: membershipError } = await supabase
      .from('organization_members')
      .select('organization_id')
      .eq('user_id', userId);

    if (membershipError) {
      console.error('Fetch memberships error:', membershipError);
      return c.json({ error: '団体情報の取得に失敗しました' }, 500);
    }

    if (!memberships || memberships.length === 0) {
      return c.json({ error: '所属団体が見つかりません' }, 404);
    }

    // 各団体に対して購読を保存
    const upsertPromises = memberships.map((m: { organization_id: string }) =>
      supabase
        .from('push_subscriptions')
        .upsert({
          user_id: userId,
          organization_id: m.organization_id,
          endpoint: subscription.endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          updated_at: new Date().toISOString(),
        }, {
          onConflict: 'user_id,organization_id'
        })
    );

    const results = await Promise.all(upsertPromises);
    const errors = results.filter(r => r.error);

    if (errors.length > 0) {
      console.error('Upsert push subscription errors:', errors);
      return c.json({ error: '一部の購読の保存に失敗しました' }, 500);
    }

    return c.json({
      success: true,
      message: `プッシュ通知を全ての団体(${memberships.length}件)で有効にしました`
    });

  } catch (error) {
    console.error('Save push subscription for all organizations error:', error);
    return c.json({ error: `購読保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プッシュ購読を全団体から削除
app.delete("/make-server-04680042/push-subscriptions/all", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // ユーザーの全ての購読を削除
    const { error: deleteError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('user_id', user.id);

    if (deleteError) {
      console.error('Delete push subscriptions error:', deleteError);
      return c.json({ error: '購読の削除に失敗しました' }, 500);
    }

    return c.json({ success: true, message: '全ての団体でプッシュ通知を無効にしました' });

  } catch (error) {
    console.error('Delete push subscriptions for all organizations error:', error);
    return c.json({ error: `購読削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ===== ネイティブアプリ用 FCMトークン管理 =====

// FCMトークンを保存（Capacitor Androidネイティブアプリ用）
app.post("/make-server-04680042/push-subscriptions/fcm", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { fcmToken } = await c.req.json();

    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!fcmToken) return c.json({ error: 'fcmToken is required' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // KVに保存（user_id → FCMトークン）
    await kv.set(`fcm_token:${user.id}`, { token: fcmToken, updated_at: new Date().toISOString() });

    return c.json({ success: true });
  } catch (error) {
    console.error('Save FCM token error:', error);
    return c.json({ error: `FCMトークン保存中にエラー: ${error.message}` }, 500);
  }
});

// FCMトークンを削除
app.delete("/make-server-04680042/push-subscriptions/fcm", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    await kv.del(`fcm_token:${user.id}`);

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete FCM token error:', error);
    return c.json({ error: `FCMトークン削除中にエラー: ${error.message}` }, 500);
  }
});

// プッシュ購読を削除 (団体指定)
// /push-subscriptions/all と /push-subscriptions/fcm より後に登録すること。Hono は登録順に照合するので、
// 先に置くと organizationId='all' / 'fcm' として拾ってしまい、全団体解除や FCM トークン削除が実行されない
app.delete("/make-server-04680042/push-subscriptions/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 購読を削除
    const { error: deleteError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('user_id', user.id)
      .eq('organization_id', organizationId);

    if (deleteError) {
      console.error('Delete push subscription error:', deleteError);
      return c.json({ error: '購読の削除に失敗しました' }, 500);
    }

    return c.json({ success: true, message: 'プッシュ通知を無効にしました' });

  } catch (error) {
    console.error('Delete push subscription error:', error);
    return c.json({ error: `購読削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// FCM HTTP v1 API でプッシュ通知を送信
// 環境変数 FCM_SERVICE_ACCOUNT_JSON にFirebase Admin SDK のサービスアカウントJSON文字列を設定
async function sendFCMNotification(fcmToken: string, payload: {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}): Promise<boolean> {
  try {
    const serviceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
    if (!serviceAccountJson) {
      console.warn('[FCM] FCM_SERVICE_ACCOUNT_JSON not configured');
      return false;
    }

    const serviceAccount = JSON.parse(serviceAccountJson);
    const accessToken = await getFCMAccessToken(serviceAccount);
    if (!accessToken) return false;

    const projectId = serviceAccount.project_id;
    const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

    // dataフィールドの値はすべて文字列に変換（FCM v1の仕様）
    const stringData: Record<string, string> = {};
    if (payload.data) {
      for (const [key, value] of Object.entries(payload.data)) {
        if (value !== undefined && value !== null) {
          stringData[key] = typeof value === 'string' ? value : JSON.stringify(value);
        }
      }
    }

    const message = {
      message: {
        token: fcmToken,
        notification: {
          title: payload.title,
          body: payload.body,
        },
        data: stringData,
        android: {
          priority: 'HIGH' as const,
          notification: {
            channel_id: 'kendai_works_default',
            sound: 'default',
            // click_action は設定しない（設定するとそのactionに対応するActivityがないとタップが無効化される）
            // デフォルトでLauncherActivity (MainActivity) が開く
            // 小アイコン: 白シルエットの K（ステータスバー用）
            icon: 'ic_stat_notification',
            // 通知バー背景色
            color: '#3B82F6',
            // 大画像（展開時に表示）として、アプリアイコンを使用
            // FCM は SVG 非対応なので PNG を指定
            image: 'https://kendai-works.vercel.app/icon-512x512.png',
          },
        },
      },
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(message),
    });

    if (!response.ok) {
      const errBody = await response.text();
      console.error(`[FCM] Send failed (${response.status}):`, errBody);
      return false;
    }

    console.log(`[FCM] Notification sent to token ending ...${fcmToken.slice(-8)}`);
    return true;
  } catch (e) {
    console.error('[FCM] sendFCMNotification error:', e);
    return false;
  }
}

// FCMアクセストークンをサービスアカウントから生成（Google OAuth2 JWT Bearer）
async function getFCMAccessToken(serviceAccount: { client_email: string; private_key: string }): Promise<string | null> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    };

    // PEM形式の秘密鍵をインポート
    const pemKey = serviceAccount.private_key.replace(/\\n/g, '\n');
    const pemHeader = '-----BEGIN PRIVATE KEY-----';
    const pemFooter = '-----END PRIVATE KEY-----';
    const pemContents = pemKey.replace(pemHeader, '').replace(pemFooter, '').replace(/\s/g, '');
    const binaryDer = Uint8Array.from(atob(pemContents), c => c.charCodeAt(0));

    const cryptoKey = await crypto.subtle.importKey(
      'pkcs8',
      binaryDer.buffer,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );

    // JWTを生成
    const header = { alg: 'RS256', typ: 'JWT' };
    const encodeBase64Url = (obj: object) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    const headerB64 = encodeBase64Url(header);
    const payloadB64 = encodeBase64Url(payload);
    const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, data);
    const signatureB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

    const jwt = `${headerB64}.${payloadB64}.${signatureB64}`;

    // OAuth2 トークンエンドポイントにリクエスト
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
    });

    if (!tokenResponse.ok) {
      console.error('[FCM] OAuth token request failed:', await tokenResponse.text());
      return null;
    }

    const tokenData = await tokenResponse.json();
    return tokenData.access_token;
  } catch (e) {
    console.error('[FCM] getFCMAccessToken error:', e);
    return null;
  }
}

// プッシュ通知を送信するヘルパー関数
// organizationId は任意。未指定または該当サブスクリプションがない場合は
// 当該ユーザーの任意のサブスクリプションにフォールバックする。
// ネイティブアプリ用FCMトークンが存在する場合は FCM 経由でも送信する。
async function sendPushNotification(
  supabase: ReturnType<typeof createClient>,
  targetUserId: string,
  organizationId: string | null | undefined,
  payload: {
    title: string;
    body: string;
    data?: Record<string, unknown>;
  }
): Promise<boolean> {
  // ネイティブアプリ用FCMトークンがあれば FCM 経由で優先送信
  // FCMが成功した場合は Web Push 送信をスキップ（重複通知防止）
  let fcmSent = false;
  try {
    const fcmEntry = await kv.get(`fcm_token:${targetUserId}`);
    if (fcmEntry?.token) {
      fcmSent = await sendFCMNotification(fcmEntry.token, payload);
      if (fcmSent) {
        console.log(`[push] FCM sent successfully for user ${targetUserId}, skipping Web Push`);
        return true; // ネイティブアプリに届いたのでWeb Pushはスキップ
      }
    }
  } catch (e) {
    console.error('[push] FCM send error:', e);
  }

  try {
    // ユーザーの全Web Pushサブスクリプションを取得（FCM未送信の場合のみ）
    const { data: allSubs, error: listError } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth, organization_id')
      .eq('user_id', targetUserId);

    if (listError) {
      console.error(`Failed to fetch push subscriptions for user ${targetUserId}:`, listError);
      return fcmSent;
    }

    if (!allSubs || allSubs.length === 0) {
      if (!fcmSent) console.log(`[push] No subscription for user ${targetUserId}`);
      return fcmSent;
    }

    // 指定団体のサブスクリプションを優先、なければ最初のもの
    const subscription = (organizationId
      ? allSubs.find((s: { organization_id: string }) => s.organization_id === organizationId)
      : null) || allSubs[0];

    // 注: 同一デバイスは org が違っても同じ endpoint に対して保存されるため、1つ送れば届く

    // プッシュ通知を送信
    const pushSubscription = {
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.p256dh,
        auth: subscription.auth,
      },
    };

    await webpush.sendNotification(
      pushSubscription,
      JSON.stringify({
        title: payload.title,
        body: payload.body,
        icon: '/icon-192x192.png',
        badge: '/icon-72x72.png',
        data: payload.data || {},
        tag: payload.data?.tag || 'kendai-works',
      }),
      {
        urgency: 'high', // Androidでヘッドアップ通知を表示するために必要
        TTL: 60 * 60 * 24, // 24時間有効
      }
    );

    console.log(`Push notification sent to user ${targetUserId}`);
    return true;

  } catch (error) {
    console.error(`Failed to send push notification to user ${targetUserId}:`, error);

    // 410 Gone エラーの場合は購読を削除（ユーザーが購読解除した）
    if (error.statusCode === 410) {
      await supabase
        .from('push_subscriptions')
        .delete()
        .eq('user_id', targetUserId)
        .eq('organization_id', organizationId);
    }

    return false;
  }
}

// =====================================================
// 団体間接続機能
// =====================================================

// 団体接続コード生成
app.post("/make-server-04680042/organizations/:organizationId/connection-code", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // 団体名を取得
    const { data: orgMember } = await supabase
      .from('organization_members')
      .select('organization_name')
      .eq('organization_id', organizationId)
      .limit(1)
      .single();

    const organizationName = orgMember?.organization_name || '不明な団体';

    // ランダムな接続コードを生成（10文字の英数字）
    const generateCode = () => {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      let code = '';
      for (let i = 0; i < 10; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      return code;
    };

    let connectionCode = generateCode();
    let attempts = 0;

    // コードの重複チェック
    while (attempts < 10) {
      const existingCode = await kv.get(`org_connection_code:${connectionCode}`);
      if (!existingCode) break;
      connectionCode = generateCode();
      attempts++;
    }

    if (attempts >= 10) {
      return c.json({ error: '接続コードの生成に失敗しました。もう一度お試しください。' }, 500);
    }

    // 有効期限を24時間後に設定
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    // 接続コードを保存
    const codeData = {
      code: connectionCode,
      organizationId: organizationId,
      organizationName: organizationName,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    await kv.set(`org_connection_code:${connectionCode}`, codeData);

    console.log('Organization connection code generated:', connectionCode, 'for organization:', organizationId);

    return c.json({
      success: true,
      connectionCode: connectionCode,
      expiresAt: expiresAt.toISOString(),
    });

  } catch (error) {
    console.error('Generate connection code error:', error);
    return c.json({ error: `接続コード生成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体接続（接続コードで他団体と接続）
app.post("/make-server-04680042/organizations/:organizationId/connect", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { connectionCode } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!connectionCode) {
      return c.json({ error: '接続コードを入力してください' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role, organization_name')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者権限が必要です' }, 403);
    }

    // 接続コードの検証
    const codeKey = `org_connection_code:${connectionCode.trim().toUpperCase()}`;
    const codeData = await kv.get(codeKey);

    if (!codeData) {
      return c.json({ error: '無効な接続コードです' }, 400);
    }

    if (new Date(codeData.expiresAt) < new Date()) {
      return c.json({ error: 'この接続コードは有効期限切れです' }, 400);
    }

    // 自分の団体のコードかチェック
    if (codeData.organizationId === organizationId) {
      return c.json({ error: '自分の団体の接続コードは使用できません' }, 400);
    }

    const targetOrganizationId = codeData.organizationId;
    const targetOrganizationName = codeData.organizationName;
    const myOrganizationName = membership.organization_name || '不明な団体';

    // 既に接続済みかチェック
    const existingConnection = await kv.get(`org_connection:${organizationId}:${targetOrganizationId}`);
    if (existingConnection) {
      return c.json({ error: 'この団体とは既に接続済みです' }, 400);
    }

    // 双方向の接続を保存
    const connectionData = {
      connectedAt: new Date().toISOString(),
      connectedBy: user.id,
    };

    // 接続情報を双方向で保存
    await kv.set(`org_connection:${organizationId}:${targetOrganizationId}`, {
      ...connectionData,
      targetOrganizationId: targetOrganizationId,
      targetOrganizationName: targetOrganizationName,
    });

    await kv.set(`org_connection:${targetOrganizationId}:${organizationId}`, {
      ...connectionData,
      targetOrganizationId: organizationId,
      targetOrganizationName: myOrganizationName,
    });

    // 接続済み団体リストを更新
    const myConnectionsKey = `org_connections:${organizationId}`;
    const myConnections = await kv.get(myConnectionsKey) || [];
    if (!myConnections.includes(targetOrganizationId)) {
      myConnections.push(targetOrganizationId);
      await kv.set(myConnectionsKey, myConnections);
    }

    const targetConnectionsKey = `org_connections:${targetOrganizationId}`;
    const targetConnections = await kv.get(targetConnectionsKey) || [];
    if (!targetConnections.includes(organizationId)) {
      targetConnections.push(organizationId);
      await kv.set(targetConnectionsKey, targetConnections);
    }

    // 接続コードを削除
    await kv.del(codeKey);

    console.log('Organizations connected:', organizationId, '<->', targetOrganizationId);

    return c.json({
      success: true,
      message: `${targetOrganizationName}と接続しました`,
      connectedOrganization: {
        id: targetOrganizationId,
        name: targetOrganizationName,
      },
    });

  } catch (error) {
    console.error('Connect organizations error:', error);
    return c.json({ error: `団体接続中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 接続済み団体一覧取得
app.get("/make-server-04680042/organizations/:organizationId/connections", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 所属確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership) {
      return c.json({ error: 'この団体に所属していません' }, 403);
    }

    // 接続済み団体IDリストを取得
    const connectionsKey = `org_connections:${organizationId}`;
    const connectionIds = await kv.get(connectionsKey) || [];

    // 各接続の詳細情報をまとめて取得 (以前は接続ごとに直列で kv.get していた)
    const connectionDataByKey = await kvGetMany(
      supabase, Array.from(connectionIds, (targetOrgId) => `org_connection:${organizationId}:${targetOrgId}`),
    );
    const connections = [];
    for (const targetOrgId of connectionIds) {
      const connectionData = connectionDataByKey.get(`org_connection:${organizationId}:${targetOrgId}`);
      if (connectionData) {
        connections.push({
          id: targetOrgId,
          name: connectionData.targetOrganizationName,
          connectedAt: connectionData.connectedAt,
        });
      }
    }

    return c.json({
      success: true,
      connections: connections,
    });

  } catch (error) {
    console.error('Get connections error:', error);
    return c.json({ error: `接続団体取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体接続解除
app.delete("/make-server-04680042/organizations/:organizationId/connections/:targetOrgId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetOrgId = c.req.param('targetOrgId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者確認
    const { data: membership } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (!membership || membership.role !== 'admin') {
      return c.json({ error: '管理者のみが接続を解除できます' }, 403);
    }

    // 接続確認
    const connectionData = await kv.get(`org_connection:${organizationId}:${targetOrgId}`);
    if (!connectionData) {
      return c.json({ error: 'この団体とは接続されていません' }, 404);
    }

    // 双方の接続を削除
    await kv.del(`org_connection:${organizationId}:${targetOrgId}`);
    await kv.del(`org_connection:${targetOrgId}:${organizationId}`);

    // 接続IDリストから削除
    const connectionsKey1 = `org_connections:${organizationId}`;
    const connectionIds1 = await kv.get(connectionsKey1) || [];
    const updatedIds1 = connectionIds1.filter((id: string) => id !== targetOrgId);
    await kv.set(connectionsKey1, updatedIds1);

    const connectionsKey2 = `org_connections:${targetOrgId}`;
    const connectionIds2 = await kv.get(connectionsKey2) || [];
    const updatedIds2 = connectionIds2.filter((id: string) => id !== organizationId);
    await kv.set(connectionsKey2, updatedIds2);

    return c.json({
      success: true,
      message: '接続を解除しました',
    });

  } catch (error) {
    console.error('Disconnect organizations error:', error);
    return c.json({ error: `接続解除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 接続済み団体のメンバー一覧取得
app.get("/make-server-04680042/organizations/:organizationId/connections/:targetOrgId/members", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const targetOrgId = c.req.param('targetOrgId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 呼び出し元がこの団体のメンバーか確認 (以前は未確認で、接続さえあれば無関係なユーザーでも
    // 接続先団体のメンバー一覧を取得できた) と、接続の確認を並列に行う
    const [{ data: myMemberships, error: myMembershipError }, connectionData] = await Promise.all([
      supabase
        .from('organization_members')
        .select('id')
        .eq('user_id', user.id)
        .eq('organization_id', organizationId)
        .limit(1),
      kv.get(`org_connection:${organizationId}:${targetOrgId}`),
    ]);
    if (myMembershipError) {
      throw myMembershipError;
    }
    if (!myMemberships || myMemberships.length === 0) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }
    if (!connectionData) {
      return c.json({ error: 'この団体とは接続されていません' }, 403);
    }

    // ターゲット団体のメンバーを取得
    const { data: members, error: membersError } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', targetOrgId);

    if (membersError) {
      throw membersError;
    }

    // 各メンバーの詳細情報をまとめて取得 (以前は 1 人ずつ直列に getUserById / kv.get / 署名 URL 発行)。
    // Auth に存在しないユーザー (= プロフィールが無い) は以前と同じく一覧から除く
    const directory = await fetchMemberDirectory(supabase, (members || []).map((m: { user_id: string }) => m.user_id));
    const memberDetails = [];
    for (const member of members || []) {
      const profile = directory.get(member.user_id);
      if (profile) {
        memberDetails.push({
          id: member.user_id,
          name: profile.name || profile.email,
          busynessLevel: profile.busynessLevel || 3,
          profileImageUrl: profile.profileImageUrl,
          organizationId: targetOrgId,
          organizationName: connectionData.targetOrganizationName,
        });
      }
    }

    return c.json({
      success: true,
      organizationName: connectionData.targetOrganizationName,
      members: memberDetails,
    });

  } catch (error) {
    console.error('Get connected org members error:', error);
    return c.json({ error: `メンバー取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体間個人チャットのメッセージ取得
app.get("/make-server-04680042/cross-org-chats/:organizationId/:partnerId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');
    const skipMarkRead = c.req.query('markRead') === 'false';

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // チャットキーを生成（ユーザーIDをソートして一意のキーを作成）
    const chatKey = [user.id, partnerId].sort().join(':');
    const messagesKey = `cross_org_chat:${chatKey}:messages`;

    // メッセージを取得
    const messages = await kv.get(messagesKey) || [];

    // 既読処理（プリフェッチ時はスキップ）
    let updatedMessages = messages;
    if (!skipMarkRead) {
      updatedMessages = messages.map((msg: any) => {
        if (msg.senderId === partnerId && !msg.isRead) {
          return { ...msg, isRead: true };
        }
        return msg;
      });
      await kv.set(messagesKey, updatedMessages);
    }

    return c.json({
      success: true,
      messages: updatedMessages,
    });

  } catch (error) {
    console.error('Get cross-org chat messages error:', error);
    return c.json({ error: `メッセージ取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体間個人チャットのメッセージ送信
app.post("/make-server-04680042/cross-org-chats/:organizationId/:partnerId/messages", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const partnerId = c.req.param('partnerId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const contentType = c.req.header('Content-Type') || '';
    let type = 'text';
    let content = '';
    let fileUrl = '';
    let fileName = '';
    let fileSize = 0;
    let replyToId: string | undefined;
    let replyToContent: string | undefined;
    let replyToSenderName: string | undefined;

    if (contentType.includes('multipart/form-data')) {
      // ファイルアップロード
      const formData = await c.req.formData();
      const file = formData.get('file') as File;
      type = formData.get('type') as string || 'file';

      if (!file) {
        return c.json({ error: 'ファイルが必要です' }, 400);
      }

      // ファイルをStorageにアップロード
      const fileExt = file.name.split('.').pop();
      const filePath = `cross-org-chats/${user.id}/${Date.now()}.${fileExt}`;

      const arrayBuffer = await file.arrayBuffer();
      const { error: uploadError } = await supabase.storage
        .from('chat-files')
        .upload(filePath, arrayBuffer, {
          contentType: file.type,
          upsert: false,
        });

      if (uploadError) {
        throw uploadError;
      }

      // 署名付きURLを取得
      const { data: signedUrlData } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(filePath, 3600 * 24 * 7);

      fileUrl = signedUrlData?.signedUrl || '';
      fileName = file.name;
      fileSize = file.size;
      content = file.name;
    } else {
      // テキストメッセージ
      const body = await c.req.json();
      type = body.type || 'text';
      content = body.content;
      replyToId = body.replyToId;
      replyToContent = body.replyToContent;
      replyToSenderName = body.replyToSenderName;

      if (!content) {
        return c.json({ error: 'メッセージ内容が必要です' }, 400);
      }
    }

    // チャットキーを生成
    const chatKey = [user.id, partnerId].sort().join(':');
    const messagesKey = `cross_org_chat:${chatKey}:messages`;

    // 新しいメッセージを作成
    const newMessage: any = {
      id: crypto.randomUUID(),
      senderId: user.id,
      senderName: user.user_metadata?.name || user.email,
      receiverId: partnerId,
      content: content,
      type: type,
      timestamp: new Date().toISOString(),
      fileUrl: fileUrl || undefined,
      fileName: fileName || undefined,
      fileSize: fileSize || undefined,
      isRead: false,
      reactions: [],
    };
    if (replyToId) newMessage.replyToId = replyToId;
    if (replyToContent) newMessage.replyToContent = replyToContent;
    if (replyToSenderName) newMessage.replyToSenderName = replyToSenderName;

    // メッセージを保存
    const messages = await kv.get(messagesKey) || [];
    messages.push(newMessage);
    await kv.set(messagesKey, messages);

    // プッシュ通知を送信（クロスオーグDM）
    // sendPushNotification は organizationId なしでも任意のサブスクリプションにフォールバックする
    try {
      const senderName = user.user_metadata?.name || user.email || 'Unknown';
      let notificationBody = content;
      if (type === 'image') notificationBody = '画像を送信しました';
      else if (type === 'video') notificationBody = '動画を送信しました';
      else if (type === 'file') notificationBody = `ファイル: ${fileName}`;
      else if (type === 'task_share') {
        try {
          const taskInfo = JSON.parse(content);
          notificationBody = `仕事の割り振り: ${taskInfo.taskTitle || 'タスク'}`;
        } catch { notificationBody = '仕事の割り振り'; }
      }
      if (notificationBody.length > 50) notificationBody = notificationBody.substring(0, 50) + '...';

      await sendPushNotification(supabase, partnerId, null, {
        title: `${senderName} さんからメッセージ`,
        body: notificationBody,
        data: {
          type: 'chat_message',
          relatedId: newMessage.id,
          senderId: user.id,
          link: `chat:crossOrgMember:${user.id}`,
          tag: `chat_message-${newMessage.id}`,
        },
      });
    } catch (pushError) {
      console.error('Cross-org push notification error:', pushError);
    }

    return c.json({
      success: true,
      message: newMessage,
    });

  } catch (error) {
    console.error('Send cross-org chat message error:', error);
    return c.json({ error: `メッセージ送信中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体間個人チャットのリアクション切替（KVベース）
app.post("/make-server-04680042/cross-org-chats/:organizationId/:partnerId/messages/:messageId/reactions", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const partnerId = c.req.param('partnerId');
    const messageId = c.req.param('messageId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { emoji } = await c.req.json();
    if (!emoji) {
      return c.json({ error: '絵文字が必要です' }, 400);
    }

    // チャットキーを生成
    const chatKey = [user.id, partnerId].sort().join(':');
    const messagesKey = `cross_org_chat:${chatKey}:messages`;

    // メッセージを取得
    const messages: any[] = await kv.get(messagesKey) || [];
    const idx = messages.findIndex((m: any) => m.id === messageId);
    if (idx === -1) {
      return c.json({ error: 'メッセージが見つかりません' }, 404);
    }

    const userName = user.user_metadata?.name || user.email || 'Unknown';

    // 既存のリアクション配列（無ければ初期化）
    const reactions: any[] = Array.isArray(messages[idx].reactions) ? messages[idx].reactions : [];

    // 自分の既存リアクション
    const myExistingIdx = reactions.findIndex((r: any) => r.userId === user.id);

    if (myExistingIdx >= 0) {
      const existing = reactions[myExistingIdx];
      if (existing.emoji === emoji) {
        // 同じ絵文字 → 削除（トグル）
        reactions.splice(myExistingIdx, 1);
      } else {
        // 違う絵文字 → 更新
        reactions[myExistingIdx] = { ...existing, emoji, updatedAt: new Date().toISOString() };
      }
    } else {
      // 新規リアクション追加
      reactions.push({
        userId: user.id,
        userName,
        emoji,
        createdAt: new Date().toISOString(),
      });
    }

    messages[idx].reactions = reactions;
    await kv.set(messagesKey, messages);

    return c.json({ success: true, reactions });
  } catch (error) {
    console.error('Cross-org reaction error:', error);
    return c.json({ error: `リアクション切替中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 団体間チャットの会話一覧取得
app.get("/make-server-04680042/cross-org-chats/:organizationId/conversations", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 接続済み団体を取得
    const connectionsKey = `org_connections:${organizationId}`;
    const connectionIds = await kv.get(connectionsKey) || [];

    const conversations = [];

    // 各接続団体のメンバーとの会話を確認
    for (const targetOrgId of connectionIds) {
      const connectionData = await kv.get(`org_connection:${organizationId}:${targetOrgId}`);
      if (!connectionData) continue;

      // ターゲット団体のメンバーを取得
      const { data: members } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', targetOrgId);

      for (const member of members || []) {
        const chatKey = [user.id, member.user_id].sort().join(':');
        const messagesKey = `cross_org_chat:${chatKey}:messages`;
        const messages = await kv.get(messagesKey) || [];

        if (messages.length > 0) {
          const lastMessage = messages[messages.length - 1];
          const unreadCount = messages.filter((m: any) => m.senderId === member.user_id && !m.isRead).length;

          // ユーザー情報を取得
          const { data: userData } = await supabase.auth.admin.getUserById(member.user_id);
          if (userData?.user) {
            // 忙しさレベルを取得
            const busynessData = await kv.get(`busyness:${member.user_id}`);

            // プロフィール画像のURLを取得
            let profileImageUrl = '';
            const profileImagePath = userData.user.user_metadata?.profileImagePath;
            if (profileImagePath) {
              const { data: signedUrlData } = await supabase.storage
                .from('chat-files')
                .createSignedUrl(profileImagePath, 3600);
              if (signedUrlData?.signedUrl) {
                profileImageUrl = signedUrlData.signedUrl;
              }
            }

            conversations.push({
              id: member.user_id,
              name: userData.user.user_metadata?.name || userData.user.email,
              busynessLevel: busynessData?.level || 3,
              profileImageUrl: profileImageUrl,
              lastMessage: lastMessage.content,
              lastMessageTime: lastMessage.timestamp,
              lastMessageType: lastMessage.type,
              unreadCount: unreadCount,
              organizationId: targetOrgId,
              organizationName: connectionData.targetOrganizationName,
              isCrossOrg: true,
            });
          }
        }
      }
    }

    // 最終メッセージ時刻でソート
    conversations.sort((a, b) =>
      new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime()
    );

    return c.json({
      success: true,
      conversations: conversations,
    });

  } catch (error) {
    console.error('Get cross-org conversations error:', error);
    return c.json({ error: `会話一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ========================================
// アンケート機能
// ========================================

// アンケート一覧取得
app.get("/make-server-04680042/surveys/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // KVからアンケート一覧を取得
    const surveysKey = `surveys:${organizationId}`;
    const surveysData = await kv.get(surveysKey) || [];

    // 各アンケートの回答数と回答済みかどうかを確認
    const allSurveysWithStats = await Promise.all(surveysData.map(async (survey: any) => {
      const responsesKey = `survey_responses:${survey.id}`;
      const responses = await kv.get(responsesKey) || [];
      const hasResponded = responses.some((r: any) => r.user_id === user.id);

      return {
        ...survey,
        response_count: responses.length,
        has_responded: hasResponded,
        is_shared: false,
      };
    }));

    // target_membersフィルタリング: メンバー選択送信の場合、対象外のユーザーには非表示
    const surveysWithStats = allSurveysWithStats.filter((survey: any) => {
      if (survey.target_type === 'members' && survey.target_members && Array.isArray(survey.target_members)) {
        return survey.created_by === user.id || survey.target_members.includes(user.id);
      }
      return true; // 'all' or undefined → 全員に表示
    });

    // 共有されたアンケートを取得
    const { data: sharedSurveys } = await supabase
      .from('shared_surveys')
      .select('survey_id, source_organization_id')
      .eq('target_organization_id', organizationId);

    if (sharedSurveys && sharedSurveys.length > 0) {
      // 共有元団体ごとにアンケートを取得
      const sourceOrgIds = [...new Set(sharedSurveys.map(s => s.source_organization_id))];

      for (const sourceOrgId of sourceOrgIds) {
        const sourceKey = `surveys:${sourceOrgId}`;
        const sourceSurveys = await kv.get(sourceKey) || [];

        // 共有元団体の名前を取得
        const { data: sourceOrgMember } = await supabase
          .from('organization_members')
          .select('organization_name')
          .eq('organization_id', sourceOrgId)
          .limit(1)
          .single();

        const sourceOrgName = sourceOrgMember?.organization_name || sourceOrgId;

        // 共有されたアンケートのIDリスト
        const sharedSurveyIds = sharedSurveys
          .filter(s => s.source_organization_id === sourceOrgId)
          .map(s => s.survey_id);

        for (const sourceSurvey of sourceSurveys) {
          if (sharedSurveyIds.includes(sourceSurvey.id)) {
            const responsesKey = `survey_responses:${sourceSurvey.id}`;
            const responses = await kv.get(responsesKey) || [];
            const hasResponded = responses.some((r: any) => r.user_id === user.id);

            surveysWithStats.push({
              ...sourceSurvey,
              response_count: responses.length,
              has_responded: hasResponded,
              is_shared: true,
              source_organization_id: sourceOrgId,
              source_organization_name: sourceOrgName,
            });
          }
        }
      }
    }

    // 作成日時の新しい順にソート
    surveysWithStats.sort((a: any, b: any) =>
      new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    // 遅延クリーンアップ:
    // 既に締切済みのアンケート (本アップデート以前に締め切られた分も含む) に
    // 紐づく未読通知をまとめて既読化する。これにより「未回答アンケート」
    // カードや未読バッジから締切済みアンケートが消える。
    // 副作用としては SQL 1 本走るだけで、未読通知が無ければ 0 行更新。
    try {
      const closedSurveyIds = surveysWithStats
        .filter((s: any) => s.is_active === false)
        .map((s: any) => s.id);
      if (closedSurveyIds.length > 0) {
        await supabase
          .from('notifications')
          .update({ is_read: true })
          .eq('type', 'survey')
          .in('related_id', closedSurveyIds)
          .eq('is_read', false);
      }
    } catch (e) {
      console.error('Failed to clean up notifications for closed surveys:', e);
    }

    return c.json({
      success: true,
      surveys: surveysWithStats,
    });

  } catch (error) {
    console.error('Get surveys error:', error);
    return c.json({ error: `アンケート一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケート作成
app.post("/make-server-04680042/surveys/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { title, description, sections, sharedOrganizations, targetType, targetMembers, allowAppResponse } = await c.req.json();

    if (!title || !sections || sections.length === 0) {
      return c.json({ error: 'タイトルとセクションは必須です' }, 400);
    }

    // 新しいアンケートを作成
    const newSurvey: any = {
      id: crypto.randomUUID(),
      title,
      description: description || '',
      survey_type: 'general',
      sections,
      created_by: user.id,
      created_by_name: user.user_metadata?.name || user.email,
      created_at: new Date().toISOString(),
      is_active: true,
      // 調整さん風の公開回答リンク用トークン
      public_token: crypto.randomUUID(),
    };

    // アプリ内回答を受け付けるか（未指定は許可）
    newSurvey.allow_app_response = allowAppResponse !== false;

    // 送信先タイプを保存
    if (targetType) {
      newSurvey.target_type = targetType;
    }
    if (targetType === 'members' && targetMembers && targetMembers.length > 0) {
      newSurvey.target_members = targetMembers;
    }

    // KVに保存
    const surveysKey = `surveys:${organizationId}`;
    const existingSurveys = await kv.get(surveysKey) || [];
    await kv.set(surveysKey, [newSurvey, ...existingSurveys]);

    // 公開リンク用の逆引き（token -> organizationId/surveyId）
    await kv.set(`survey_token:${newSurvey.public_token}`, { organizationId, surveyId: newSurvey.id });


    return c.json({
      success: true,
      survey: newSurvey,
    });

  } catch (error) {
    console.error('Create survey error:', error);
    return c.json({ error: `アンケート作成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケート削除
app.delete("/make-server-04680042/surveys/:organizationId/:surveyId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // アンケートを取得
    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === surveyId);

    if (!survey) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    // 作成者のみ削除可能
    if (survey.created_by !== user.id) {
      return c.json({ error: '作成者のみ削除できます' }, 403);
    }

    // アンケートを削除
    const updatedSurveys = surveys.filter((s: any) => s.id !== surveyId);
    await kv.set(surveysKey, updatedSurveys);

    // 回答データも削除
    const responsesKey = `survey_responses:${surveyId}`;
    await kv.del(responsesKey);

    return c.json({
      success: true,
      message: 'アンケートを削除しました',
    });

  } catch (error) {
    console.error('Delete survey error:', error);
    return c.json({ error: `アンケート削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケートを締め切り (作成者のみ)
// is_active を false にし、closed_at にタイムスタンプを記録する。
// 締め切り後は新規回答を受け付けない。
app.patch("/make-server-04680042/surveys/:organizationId/:surveyId/close", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const surveyIndex = surveys.findIndex((s: any) => s.id === surveyId);

    if (surveyIndex === -1) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    if (surveys[surveyIndex].created_by !== user.id) {
      return c.json({ error: '作成者のみ締め切ることができます' }, 403);
    }

    surveys[surveyIndex].is_active = false;
    surveys[surveyIndex].closed_at = new Date().toISOString();
    await kv.set(surveysKey, surveys);

    // 締め切ったアンケートに紐づく未読通知を全て既読化する。
    // → ホーム画面の「未回答アンケート」カードや more タブの未読バッジから
    //   締切済みアンケートが消える。
    try {
      await supabase
        .from('notifications')
        .update({ is_read: true })
        .eq('type', 'survey')
        .eq('related_id', surveyId)
        .eq('is_read', false);
    } catch (e) {
      console.error('Failed to mark survey notifications as read on close:', e);
      // 通知の更新失敗は致命的ではないので、アンケート締め切り自体は成功扱いにする
    }

    return c.json({
      success: true,
      message: 'アンケートを締め切りました',
      closed_at: surveys[surveyIndex].closed_at,
    });

  } catch (error) {
    console.error('Close survey error:', error);
    return c.json({ error: `アンケート締め切り中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケート回答
app.post("/make-server-04680042/surveys/:organizationId/:surveyId/respond", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const { answers, respondentOrganizationId } = await c.req.json();

    // アンケートの存在確認
    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === surveyId);

    if (!survey) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    // 締め切り済みなら回答を受け付けない
    if (survey.is_active === false) {
      return c.json({ error: 'このアンケートは締め切られています' }, 400);
    }

    // 既に回答済みかチェック
    const responsesKey = `survey_responses:${surveyId}`;
    const responses = await kv.get(responsesKey) || [];
    const existingResponse = responses.find((r: any) => r.user_id === user.id);

    if (existingResponse) {
      return c.json({ error: '既に回答済みです' }, 400);
    }

    // 回答者の団体情報を取得
    let respondentOrgName = null;
    const actualRespondentOrgId = respondentOrganizationId || organizationId;

    const { data: respondentOrgMember } = await supabase
      .from('organization_members')
      .select('organization_name')
      .eq('organization_id', actualRespondentOrgId)
      .eq('user_id', user.id)
      .limit(1)
      .single();

    if (respondentOrgMember) {
      respondentOrgName = respondentOrgMember.organization_name;
    }

    // プロフィール画像の署名付きURLを取得
    let userAvatarUrl = null;
    const profileImagePath = user.user_metadata?.profileImagePath;
    if (profileImagePath) {
      const { data: signedUrlData } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(profileImagePath, 86400 * 30); // 30日間有効
      if (signedUrlData?.signedUrl) {
        userAvatarUrl = signedUrlData.signedUrl;
      }
    }

    // 回答を保存
    const newResponse = {
      id: crypto.randomUUID(),
      survey_id: surveyId,
      user_id: user.id,
      user_name: user.user_metadata?.name || user.email,
      user_avatar_url: userAvatarUrl,
      organization_id: actualRespondentOrgId,
      organization_name: respondentOrgName,
      answers,
      submitted_at: new Date().toISOString(),
    };

    await kv.set(responsesKey, [...responses, newResponse]);

    return c.json({
      success: true,
      message: '回答を送信しました',
    });

  } catch (error) {
    console.error('Submit survey response error:', error);
    return c.json({ error: `回答送信中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケート回答一覧取得（作成者のみ）
app.get("/make-server-04680042/surveys/:organizationId/:surveyId/responses", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // アンケートの存在確認と作成者チェック
    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === surveyId);

    if (!survey) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    const resultViewers: string[] = survey.result_viewers || [];
    if (survey.created_by !== user.id && !resultViewers.includes(user.id)) {
      return c.json({ error: '回答を閲覧する権限がありません' }, 403);
    }

    // 回答一覧を取得
    const responsesKey = `survey_responses:${surveyId}`;
    const responses = await kv.get(responsesKey) || [];

    // 回答日時の新しい順にソート
    responses.sort((a: any, b: any) =>
      new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime()
    );

    return c.json({
      success: true,
      responses,
    });

  } catch (error) {
    console.error('Get survey responses error:', error);
    return c.json({ error: `回答一覧取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケート回答閲覧者の更新（作成者のみ）
app.put("/make-server-04680042/surveys/:organizationId/:surveyId/viewers", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    const body = await c.req.json();
    const { viewerIds } = body;

    if (!Array.isArray(viewerIds)) {
      return c.json({ error: '閲覧者リストが必要です' }, 400);
    }

    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const surveyIndex = surveys.findIndex((s: any) => s.id === surveyId);

    if (surveyIndex === -1) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    if (surveys[surveyIndex].created_by !== user.id) {
      return c.json({ error: '作成者のみ閲覧者を変更できます' }, 403);
    }

    surveys[surveyIndex].result_viewers = viewerIds;
    await kv.set(surveysKey, surveys);

    return c.json({
      success: true,
      result_viewers: viewerIds,
    });

  } catch (error) {
    console.error('Update survey viewers error:', error);
    return c.json({ error: `閲覧者更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケートの公開回答リンク（調整さん風）用トークンを取得/生成（団体メンバー）
app.post("/make-server-04680042/surveys/:organizationId/:surveyId/share-link", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role')
      .eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const idx = surveys.findIndex((s: any) => s.id === surveyId);
    if (idx === -1) return c.json({ error: 'アンケートが見つかりません' }, 404);

    // 既存トークンが無ければ生成して永続化
    let token = surveys[idx].public_token;
    if (!token) {
      token = crypto.randomUUID();
      surveys[idx].public_token = token;
      await kv.set(surveysKey, surveys);
    }
    // 逆引きを常に最新化
    await kv.set(`survey_token:${token}`, { organizationId, surveyId });

    return c.json({ success: true, token });
  } catch (error) {
    console.error('Survey share-link error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 公開アンケート取得（認証不要）: トークンから設問を返す
// 注: /surveys/:organizationId/:surveyId/respond 等のパラメータ経路との衝突を避けるため
//     公開系は /public-survey/ プレフィックスで定義する。
app.get("/make-server-04680042/public-survey/:token", async (c) => {
  try {
    const token = c.req.param('token');
    if (!token) return c.json({ valid: false, error: 'トークンが必要です' }, 400);

    const ref = await kv.get(`survey_token:${token}`);
    if (!ref) return c.json({ valid: false, error: '無効なリンクです' }, 404);

    const surveys = await kv.get(`surveys:${ref.organizationId}`) || [];
    const survey = surveys.find((s: any) => s.id === ref.surveyId);
    if (!survey) return c.json({ valid: false, error: 'アンケートが見つかりません' }, 404);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    let organizationName = '';
    const { data: om } = await supabase
      .from('organization_members').select('organization_name')
      .eq('organization_id', ref.organizationId).limit(1).maybeSingle();
    if (om) organizationName = om.organization_name || '';

    return c.json({
      valid: true,
      survey: {
        id: survey.id,
        title: survey.title,
        description: survey.description || '',
        sections: (survey.sections || []).map((sec: any) => ({
          id: sec.id,
          title: sec.title,
          questions: (sec.questions || []).map((q: any) => ({
            id: q.id, type: q.type, question: q.question, options: q.options || [], required: !!q.required,
          })),
        })),
        is_active: survey.is_active !== false,
        createdByName: survey.created_by_name || '',
        organizationName,
      },
    });
  } catch (error) {
    console.error('Get survey by token error:', error);
    return c.json({ valid: false, error: 'アンケートの取得に失敗しました' }, 500);
  }
});

// 公開アンケート回答（認証不要・アプリ未利用者でも回答可）
app.post("/make-server-04680042/public-survey/:token/respond", async (c) => {
  try {
    const token = c.req.param('token');
    const body = await c.req.json();
    const respondentName = (body.respondentName || '').toString().trim();
    const answers = (body.answers && typeof body.answers === 'object') ? body.answers : {};
    if (!token) return c.json({ error: 'トークンが必要です' }, 400);
    if (!respondentName) return c.json({ error: 'お名前を入力してください' }, 400);

    const ref = await kv.get(`survey_token:${token}`);
    if (!ref) return c.json({ error: '無効なリンクです' }, 404);

    const surveysKey = `surveys:${ref.organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === ref.surveyId);
    if (!survey) return c.json({ error: 'アンケートが見つかりません' }, 404);
    if (survey.is_active === false) return c.json({ error: 'このアンケートは締め切られています' }, 400);

    const responsesKey = `survey_responses:${ref.surveyId}`;
    const responses = await kv.get(responsesKey) || [];
    const newResponse = {
      id: crypto.randomUUID(),
      survey_id: ref.surveyId,
      user_id: null,
      user_name: respondentName,
      user_avatar_url: null,
      organization_id: null,
      organization_name: null,
      external: true, // アプリ外（公開リンク）からの回答
      answers,
      submitted_at: new Date().toISOString(),
    };
    await kv.set(responsesKey, [...responses, newResponse]);

    return c.json({ success: true, message: '回答を送信しました' });
  } catch (error) {
    console.error('Public survey respond error:', error);
    return c.json({ error: `回答送信中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ============================================================
// 招待リンク機能（24時間有効、何度でも使用可能）
// ============================================================

// 招待リンク生成（管理者のみ）
app.post("/make-server-04680042/invite-links/generate", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { organizationId, organizationName } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!organizationId || !organizationName) {
      return c.json({ error: '団体情報が不足しています' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待リンクの生成は管理者のみが行えます' }, 403);
    }

    const token = crypto.randomUUID();
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    const inviteLinkData = {
      token,
      organizationId,
      organizationName,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    await kv.set(`invite_link:${token}`, inviteLinkData);

    // 団体の招待リンク一覧に追加
    const orgLinksKey = `org_invite_links:${organizationId}`;
    const orgLinks = await kv.get(orgLinksKey) || [];
    orgLinks.push(token);
    await kv.set(orgLinksKey, orgLinks);

    console.log('Invite link generated:', token, 'for organization:', organizationId);

    return c.json({
      success: true,
      token,
      expiresAt: expiresAt.toISOString(),
    });

  } catch (error) {
    console.error('Invite link generation error:', error);
    return c.json({ error: `招待リンク生成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 無期限(永続)招待リンクを生成（管理者のみ・団体ごとに1つ・何度でも使用可）
app.post("/make-server-04680042/invite-links/generate-permanent", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { organizationId, organizationName } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }
    if (!organizationId || !organizationName) {
      return c.json({ error: '団体情報が不足しています' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待リンクの生成は管理者のみが行えます' }, 403);
    }

    const orgLinksKey = `org_invite_links:${organizationId}`;
    const orgLinks: string[] = (await kv.get(orgLinksKey)) || [];

    // 既存の永続リンクを削除（団体ごとに1つにする。一時リンクは保持）
    const keptTokens: string[] = [];
    for (const t of orgLinks) {
      const data = await kv.get(`invite_link:${t}`);
      if (!data) continue; // 既に消えているトークンはスキップ
      if (data.permanent) {
        await kv.del(`invite_link:${t}`);
      } else {
        keptTokens.push(t);
      }
    }

    // 新しい永続リンクを作成（有効期限なし）
    const token = crypto.randomUUID();
    const inviteLinkData = {
      token,
      organizationId,
      organizationName,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      permanent: true,
    };
    await kv.set(`invite_link:${token}`, inviteLinkData);
    keptTokens.push(token);
    await kv.set(orgLinksKey, keptTokens);

    console.log('Permanent invite link generated:', token, 'for organization:', organizationId);

    return c.json({ success: true, token, permanent: true });
  } catch (error) {
    console.error('Permanent invite link generation error:', error);
    return c.json({ error: `招待リンク生成中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 招待リンク検証（認証不要）
app.get("/make-server-04680042/invite-links/validate/:token", async (c) => {
  try {
    const token = c.req.param('token');

    const inviteData = await kv.get(`invite_link:${token}`);

    if (!inviteData) {
      return c.json({ valid: false, error: '無効な招待リンクです' });
    }

    if (!inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
      // 期限切れのリンクを削除
      await kv.del(`invite_link:${token}`);
      const orgLinksKey = `org_invite_links:${inviteData.organizationId}`;
      const orgLinks = await kv.get(orgLinksKey) || [];
      await kv.set(orgLinksKey, orgLinks.filter((t: string) => t !== token));
      return c.json({ valid: false, error: 'この招待リンクは有効期限切れです' });
    }

    return c.json({
      valid: true,
      organizationId: inviteData.organizationId,
      organizationName: inviteData.organizationName,
    });

  } catch (error) {
    console.error('Invite link validation error:', error);
    return c.json({ valid: false, error: '招待リンクの検証に失敗しました' });
  }
});

// 既存ユーザーが招待リンクで団体に参加
app.post("/make-server-04680042/invite-links/join", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { token } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!token) {
      return c.json({ error: '招待トークンが必要です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 招待リンクの検証
    const inviteData = await kv.get(`invite_link:${token}`);
    if (!inviteData) {
      return c.json({ error: '無効な招待リンクです' }, 400);
    }

    if (!inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
      return c.json({ error: 'この招待リンクは有効期限切れです' }, 400);
    }

    // 既に所属しているかチェック
    const { data: existingMember } = await supabase
      .from('organization_members')
      .select('id')
      .eq('user_id', user.id)
      .eq('organization_id', inviteData.organizationId)
      .single();

    if (existingMember) {
      return c.json({ error: 'この団体には既に所属しています', alreadyMember: true }, 400);
    }

    // organization_members に追加
    const { error: insertError } = await supabase
      .from('organization_members')
      .insert({
        user_id: user.id,
        organization_id: inviteData.organizationId,
        organization_name: inviteData.organizationName,
        role: 'member',
        invited_by: inviteData.createdBy,
      });

    if (insertError) {
      console.error('Join via invite link error:', insertError);
      return c.json({ error: '団体への参加に失敗しました' }, 500);
    }

    // user_metadata.organizations を更新
    const currentOrgs = user.user_metadata?.organizations || [];
    await supabase.auth.admin.updateUserById(user.id, {
      user_metadata: {
        ...user.user_metadata,
        organizations: [...currentOrgs, inviteData.organizationId],
      },
    });

    // 既存メンバーに通知
    const userName = user.user_metadata?.name || user.email;
    const { data: existingMembers } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', inviteData.organizationId)
      .neq('user_id', user.id);

    if (existingMembers && existingMembers.length > 0) {
      for (const member of existingMembers) {
        await createNotification(
          supabase,
          member.user_id,
          inviteData.organizationId,
          'new_member',
          '新メンバーが加入しました',
          `${userName}さんが${inviteData.organizationName}に加入しました`,
          user.id,
          userName,
          undefined,
          '/members'
        );
      }
    }

    // トークンは削除しない（何度でも使えるため）

    console.log('User joined via invite link:', { userId: user.id, organizationId: inviteData.organizationId });

    return c.json({
      success: true,
      message: `${inviteData.organizationName}に参加しました`,
      organization: {
        id: inviteData.organizationId,
        name: inviteData.organizationName,
      },
    });

  } catch (error) {
    console.error('Invite link join error:', error);
    return c.json({ error: `参加処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 新規ユーザーが招待リンク経由で登録
app.post("/make-server-04680042/auth/signup-with-link", async (c) => {
  try {
    const { name, email, studentId, password, token, faculty, department, grade } = await c.req.json();
    const origin = c.req.header('Origin') || c.req.header('Referer')?.replace(/\/$/, '') || 'https://kendai-works.vercel.app';

    if (!name || !email || !password) {
      return c.json({ error: '必要な情報が不足しています' }, 400);
    }

    // テスト用バックドア: 学籍番号 "shekary02035" のみ @gmail.com を許可
    const expectedDomain = '@takasaki-u.ac.jp';
    const TEST_BACKDOOR_EMAIL = 'shekary02035@gmail.com';
    const isBackdoor = email.toLowerCase() === TEST_BACKDOOR_EMAIL;
    if (!isBackdoor && !email.toLowerCase().endsWith(expectedDomain)) {
      return c.json({ error: '学校配布のメールアドレス (学籍番号' + expectedDomain + ') で登録してください' }, 400);
    }

    if (password.length < 8) {
      return c.json({ error: 'パスワードは8文字以上で入力してください' }, 400);
    }

    if (!token) {
      return c.json({ error: '招待トークンが必要です' }, 400);
    }

    // 招待リンクの検証
    const inviteData = await kv.get(`invite_link:${token}`);
    if (!inviteData) {
      return c.json({ error: '無効な招待リンクです' }, 400);
    }

    if (!inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
      return c.json({ error: 'この招待リンクは有効期限切れです' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // ユーザー作成 (メール認証あり: email_confirm: false で未確認状態にし、
    // フロント側で6桁コードを送信→verifyOtp で本人確認する)
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      user_metadata: {
        name,
        organizations: [inviteData.organizationId],
        ...(studentId ? { studentId } : {}),
        ...(faculty ? { faculty } : {}),
        ...(department ? { department } : {}),
        ...(grade ? { grade } : {}),
      },
      email_confirm: false,
    });

    if (error) {
      console.error('User creation error:', error);
      if (error.message.includes('already registered')) {
        return c.json({ error: 'この学籍番号は既に登録されています' }, 400);
      }
      return c.json({ error: `ユーザー登録エラー: ${error.message}` }, 400);
    }

    // organization_members に追加
    const { error: memberError } = await supabase
      .from('organization_members')
      .insert({
        user_id: data.user.id,
        organization_id: inviteData.organizationId,
        organization_name: inviteData.organizationName,
        role: 'member',
        invited_by: inviteData.createdBy,
      });

    if (memberError) {
      console.error('Member insert error:', memberError);
    }

    // 既存メンバーに通知
    if (!memberError) {
      const { data: existingMembers } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', inviteData.organizationId)
        .neq('user_id', data.user.id);

      if (existingMembers && existingMembers.length > 0) {
        for (const member of existingMembers) {
          await createNotification(
            supabase,
            member.user_id,
            inviteData.organizationId,
            'new_member',
            '新メンバーが加入しました',
            `${name}さんが${inviteData.organizationName}に加入しました`,
            data.user.id,
            name,
            undefined,
            '/members'
          );
        }
      }
    }

    // トークンは削除しない（何度でも使えるため）

    console.log('User created via invite link:', { id: data.user.id, email, organization: inviteData.organizationId });

    return c.json({
      success: true,
      message: 'ユーザー登録が完了しました',
      user: {
        id: data.user.id,
        email: data.user.email,
        name,
      },
    });

  } catch (error) {
    console.error('Signup with link error:', error);
    return c.json({ error: `登録処理中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 招待リンク一覧取得（管理者のみ）
app.get("/make-server-04680042/invite-links/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 管理者権限チェック（永続コードを含む一覧を返すため、その団体の管理者に限る）
    const { data: memberData, error: memberError } = await supabase
      .from('organization_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('organization_id', organizationId)
      .single();

    if (memberError || !memberData || memberData.role !== 'admin') {
      return c.json({ error: '招待リンクの一覧は管理者のみが閲覧できます' }, 403);
    }

    // 招待リンク一覧を取得
    const orgLinksKey = `org_invite_links:${organizationId}`;
    const tokens = await kv.get(orgLinksKey) || [];

    // 各リンクの詳細をまとめて取得 (以前はトークンごとに直列で kv.get / kv.del していた)
    const linkDataByKey = await kvGetMany(supabase, Array.from(tokens, (token) => `invite_link:${token}`));
    const inviteLinks = [];
    const validTokens = [];
    const expiredKeys: string[] = [];
    for (const token of tokens) {
      const linkData = linkDataByKey.get(`invite_link:${token}`);
      if (linkData) {
        // 期限切れのものは除外・削除
        if (!linkData.permanent && linkData.expiresAt && new Date(linkData.expiresAt) < new Date()) {
          expiredKeys.push(`invite_link:${token}`);
        } else {
          inviteLinks.push(linkData);
          validTokens.push(token);
        }
      }
    }
    if (expiredKeys.length > 0) {
      await kv.mdel(expiredKeys);
    }

    // クリーンアップ: 有効なトークンのみ保持
    if (validTokens.length !== tokens.length) {
      await kv.set(orgLinksKey, validTokens);
    }

    return c.json({
      success: true,
      inviteLinks,
    });

  } catch (error) {
    console.error('Invite links fetch error:', error);
    return c.json({ error: `招待リンク取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// ============================================================
// 会計管理 API
// ============================================================

// ヘルパー: 会計権限メンバー全員に通知
async function notifyAccountants(
  supabase: any,
  organizationId: string,
  type: string,
  title: string,
  message: string,
  senderId: string,
  senderName: string,
  relatedId?: string,
  link?: string,
) {
  const { data: accountants } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('organization_id', organizationId)
    .eq('role', 'accountant');

  if (accountants && accountants.length > 0) {
    for (const acc of accountants) {
      if (acc.user_id !== senderId) {
        await createNotification(supabase, acc.user_id, organizationId, type, title, message, senderId, senderName, relatedId, link || 'accounting');
      }
    }
  }
}

async function notifyAdmins(
  supabase: any,
  organizationId: string,
  type: string,
  title: string,
  message: string,
  senderId: string,
  senderName: string,
  relatedId?: string,
  link?: string,
) {
  const { data: admins } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('organization_id', organizationId)
    .eq('role', 'admin');

  if (admins && admins.length > 0) {
    for (const admin of admins) {
      if (admin.user_id !== senderId) {
        await createNotification(supabase, admin.user_id, organizationId, type, title, message, senderId, senderName, relatedId, link || 'accounting');
      }
    }
  }
}

// 0. カテゴリ（ラベル）
//   支出伺いに付ける団体ごとのラベル（名前＋色）。登録/編集/削除は管理者・会計担当、閲覧はメンバー全員。
//   カテゴリを削除しても支出伺いは残り、FK の ON DELETE SET NULL でカテゴリなしになる（migration 034）。
const EXPENSE_CATEGORY_NAME_MAX = 30;
const EXPENSE_CATEGORY_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// カテゴリ名の検証。問題があればエラー文言、無ければ null を返す（呼び出し側で trim 済みの値を渡す）
function validateExpenseCategoryName(name: string): string | null {
  if (!name) return 'カテゴリ名を入力してください';
  if (name.length > EXPENSE_CATEGORY_NAME_MAX) return `カテゴリ名は${EXPENSE_CATEGORY_NAME_MAX}文字以内で入力してください`;
  return null;
}

// 0-1. GET /accounting/:organizationId/categories — カテゴリ一覧（全メンバー）
app.get('/make-server-04680042/accounting/:organizationId/categories', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: categories, error } = await supabase
      .from('expense_categories')
      .select('*')
      .eq('organization_id', organizationId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) throw error;

    return c.json({ categories: categories || [] });
  } catch (error) {
    console.error('Expense categories fetch error:', error);
    return c.json({ error: 'カテゴリの取得に失敗しました' }, 500);
  }
});

// 0-2. POST /accounting/:organizationId/categories — カテゴリ追加（管理者・会計担当）
app.post('/make-server-04680042/accounting/:organizationId/categories', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }
  if (membership.role !== 'admin' && membership.role !== 'accountant') {
    return c.json({ error: 'カテゴリの管理は管理者または会計担当のみ行えます' }, 403);
  }

  try {
    const body = await c.req.json();
    const name = String(body?.name ?? '').trim();
    const nameError = validateExpenseCategoryName(name);
    if (nameError) {
      return c.json({ error: nameError }, 400);
    }
    const colorRaw = String(body?.color ?? '');
    if (!EXPENSE_CATEGORY_COLOR_RE.test(colorRaw)) {
      return c.json({ error: '色の形式が正しくありません' }, 400);
    }
    const color = colorRaw.toUpperCase();

    // 並び順は団体内の現在の最大値 + 1（0 件なら 0）
    const { data: last } = await supabase
      .from('expense_categories')
      .select('sort_order')
      .eq('organization_id', organizationId)
      .order('sort_order', { ascending: false })
      .limit(1)
      .maybeSingle();
    const sortOrder = last ? Number(last.sort_order) + 1 : 0;

    const { data: category, error } = await supabase
      .from('expense_categories')
      .insert({
        organization_id: organizationId,
        name,
        color,
        sort_order: sortOrder,
        created_by: user.id,
        created_by_name: user.user_metadata?.name || 'ユーザー',
      })
      .select()
      .single();

    if (error) {
      // UNIQUE(organization_id, name) 違反
      if (error.code === '23505') {
        return c.json({ error: '同じ名前のカテゴリが既にあります' }, 409);
      }
      throw error;
    }

    return c.json({ success: true, category });
  } catch (error) {
    console.error('Expense category creation error:', error);
    return c.json({ error: 'カテゴリの追加に失敗しました' }, 500);
  }
});

// 0-3. PUT /accounting/:organizationId/categories/:categoryId — カテゴリ更新（管理者・会計担当）
app.put('/make-server-04680042/accounting/:organizationId/categories/:categoryId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const categoryId = c.req.param('categoryId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }
  if (membership.role !== 'admin' && membership.role !== 'accountant') {
    return c.json({ error: 'カテゴリの管理は管理者または会計担当のみ行えます' }, 403);
  }

  try {
    const body = await c.req.json();
    const hasName = body?.name !== undefined && body?.name !== null;
    const hasColor = body?.color !== undefined && body?.color !== null;
    if (!hasName && !hasColor) {
      return c.json({ error: '更新内容がありません' }, 400);
    }

    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    if (hasName) {
      const name = String(body.name).trim();
      const nameError = validateExpenseCategoryName(name);
      if (nameError) {
        return c.json({ error: nameError }, 400);
      }
      updates.name = name;
    }
    if (hasColor) {
      const colorRaw = String(body.color);
      if (!EXPENSE_CATEGORY_COLOR_RE.test(colorRaw)) {
        return c.json({ error: '色の形式が正しくありません' }, 400);
      }
      updates.color = colorRaw.toUpperCase();
    }

    // 団体内に存在するか確認（他団体のカテゴリ ID を指定された場合も 404）
    const { data: existing } = await supabase
      .from('expense_categories')
      .select('id')
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (!existing) {
      return c.json({ error: 'カテゴリが見つかりません' }, 404);
    }

    const { data: category, error } = await supabase
      .from('expense_categories')
      .update(updates)
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (error) {
      // 既存の別カテゴリと同じ名前に変更しようとした
      if (error.code === '23505') {
        return c.json({ error: '同じ名前のカテゴリが既にあります' }, 409);
      }
      throw error;
    }

    return c.json({ success: true, category });
  } catch (error) {
    console.error('Expense category update error:', error);
    return c.json({ error: 'カテゴリの更新に失敗しました' }, 500);
  }
});

// 0-4. DELETE /accounting/:organizationId/categories/:categoryId — カテゴリ削除（管理者・会計担当）
//   付いていた支出伺いは FK の ON DELETE SET NULL でカテゴリなしになる（支出伺い自体は消えない）
app.delete('/make-server-04680042/accounting/:organizationId/categories/:categoryId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const categoryId = c.req.param('categoryId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }
  if (membership.role !== 'admin' && membership.role !== 'accountant') {
    return c.json({ error: 'カテゴリの管理は管理者または会計担当のみ行えます' }, 403);
  }

  try {
    const { data: existing } = await supabase
      .from('expense_categories')
      .select('id')
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (!existing) {
      return c.json({ error: 'カテゴリが見つかりません' }, 404);
    }

    const { error } = await supabase
      .from('expense_categories')
      .delete()
      .eq('id', categoryId)
      .eq('organization_id', organizationId);

    if (error) throw error;

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense category deletion error:', error);
    return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
  }
});

// 1. GET /accounting/:organizationId/budget-items — 予算項目一覧
app.get('/make-server-04680042/accounting/:organizationId/budget-items', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  // メンバー確認
  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    // 24時間経過した削除申請を自動破棄（予算項目）
    const expiredBudgetCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: expiredBudgetItems } = await supabase
      .from('budget_items')
      .select('id, previous_status')
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .lt('delete_requested_at', expiredBudgetCutoff);

    // 戻し先のステータスごとに 1 回の update にまとめる (以前は 1 件ずつ直列に update していた)
    for (const [restoreStatus, ids] of groupIdsByRestoreStatus(expiredBudgetItems, 'approved')) {
      await supabase
        .from('budget_items')
        .update({
          status: restoreStatus,
          delete_requested_by: null,
          delete_requested_by_name: null,
          delete_requested_at: null,
          previous_status: null,
          updated_at: new Date().toISOString(),
        })
        .in('id', ids);
    }

    // 24時間経過した削除申請を自動破棄（支出伺い）
    const { data: expiredExpenses } = await supabase
      .from('expense_requests')
      .select('id, previous_status')
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .lt('delete_requested_at', expiredBudgetCutoff);

    for (const [restoreStatus, ids] of groupIdsByRestoreStatus(expiredExpenses, 'settlement_pending')) {
      await supabase
        .from('expense_requests')
        .update({
          status: restoreStatus,
          delete_requested_by: null,
          delete_requested_by_name: null,
          delete_requested_at: null,
          previous_status: null,
          updated_at: new Date().toISOString(),
        })
        .in('id', ids);
    }

    // 予算項目取得
    const { data: items, error } = await supabase
      .from('budget_items')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    // 全項目の支出を 1 回でまとめて取得し、項目ごとに合計・件数を算出する
    // (以前は予算項目ごとに expense_requests へ問い合わせていた。取得に失敗したら 0 円と返さず 500 にする)
    const expenseRows = await selectRowsIn(
      supabase,
      'expense_requests',
      'budget_item_id, amount, status, settled_amount, change_amount',
      'budget_item_id',
      (items || []).map((item: any) => item.id),
      (q) => q.in('status', ['pending', 'settlement_pending', 'settlement_review', 'settled', 'delete_requested']),
    );
    const expensesByItem = groupRowsBy(expenseRows, 'budget_item_id');
    const itemsWithSpent = (items || []).map((item: any) => {
      const allExpenses = expensesByItem.get(item.id) || [];
      const spentAmount = sumBudgetSpent(allExpenses);
      const pendingCount = allExpenses.filter((e: any) => e.status === 'pending').length;
      const settlementPendingCount = allExpenses.filter((e: any) => e.status === 'settlement_pending').length;
      const settlementReviewCount = allExpenses.filter((e: any) => e.status === 'settlement_review').length;
      return {
        ...item,
        budget_amount: Number(item.budget_amount),
        spent_amount: spentAmount,
        remaining: Number(item.budget_amount) - spentAmount,
        pending_count: pendingCount,
        settlement_pending_count: settlementPendingCount,
        settlement_review_count: settlementReviewCount,
      };
    });

    return c.json({ items: itemsWithSpent });
  } catch (error) {
    console.error('Budget items fetch error:', error);
    return c.json({ error: '予算項目の取得に失敗しました' }, 500);
  }
});

// 2. POST /accounting/:organizationId/budget-items — 予算項目登録（管理者のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '予算項目の登録は管理者のみが行えます' }, 403);
  }

  try {
    const { name, description, budgetAmount } = await c.req.json();

    if (!name || budgetAmount === undefined) {
      return c.json({ error: '項目名と予算金額は必須です' }, 400);
    }

    const userName = user.user_metadata?.name || 'ユーザー';

    const { data: item, error } = await supabase
      .from('budget_items')
      .insert({
        organization_id: organizationId,
        name,
        description: description || null,
        budget_amount: budgetAmount,
        status: 'pending',
        created_by: user.id,
        created_by_name: userName,
      })
      .select()
      .single();

    if (error) throw error;

    // 会計メンバーに通知
    await notifyAccountants(
      supabase, organizationId, 'budget_pending',
      '予算項目の承認依頼',
      `${userName}が予算項目「${name}」(¥${Number(budgetAmount).toLocaleString()})を登録しました。承認をお願いします。`,
      user.id, userName, item.id,
    );

    return c.json({ success: true, item: { ...item, budget_amount: Number(item.budget_amount) } });
  } catch (error) {
    console.error('Budget item creation error:', error);
    return c.json({ error: '予算項目の登録に失敗しました' }, 500);
  }
});

// 3. PUT /accounting/:organizationId/budget-items/:itemId — 予算項目更新（管理者のみ、pending時のみ）
app.put('/make-server-04680042/accounting/:organizationId/budget-items/:itemId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    // 現在のステータス確認
    const { data: existing } = await supabase
      .from('budget_items')
      .select('status')
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .single();

    if (!existing) {
      return c.json({ error: '予算項目が見つかりません' }, 404);
    }

    if (existing.status !== 'pending') {
      return c.json({ error: '承認済みの項目は編集できません' }, 400);
    }

    const { name, description, budgetAmount } = await c.req.json();

    const { data: item, error } = await supabase
      .from('budget_items')
      .update({
        name,
        description: description || null,
        budget_amount: budgetAmount,
        updated_at: new Date().toISOString(),
      })
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .select()
      .single();

    if (error) throw error;

    return c.json({ success: true, item: { ...item, budget_amount: Number(item.budget_amount) } });
  } catch (error) {
    console.error('Budget item update error:', error);
    return c.json({ error: '予算項目の更新に失敗しました' }, 500);
  }
});

// 4. POST /accounting/:organizationId/budget-items/:itemId/approve — 予算項目承認（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items/:itemId/approve', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '予算項目の承認は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const approverName = user.user_metadata?.name || 'ユーザー';

    const { data: item, error } = await supabase
      .from('budget_items')
      .update({
        status: 'approved',
        approved_by: user.id,
        approved_by_name: approverName,
        approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .select()
      .single();

    if (error || !item) {
      return c.json({ error: '承認に失敗しました。項目が見つからないか、既に処理済みです。' }, 400);
    }

    // 作成者に通知
    await createNotification(
      supabase, item.created_by, organizationId, 'budget_approved',
      '予算項目が承認されました',
      `予算項目「${item.name}」が${approverName}によって承認されました。`,
      user.id, approverName, item.id, 'accounting',
    );

    return c.json({ success: true, item: { ...item, budget_amount: Number(item.budget_amount) } });
  } catch (error) {
    console.error('Budget item approve error:', error);
    return c.json({ error: '承認処理に失敗しました' }, 500);
  }
});

// 5. POST /accounting/:organizationId/budget-items/:itemId/reject — 予算項目却下（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items/:itemId/reject', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const approverName = user.user_metadata?.name || 'ユーザー';

    const { data: item, error } = await supabase
      .from('budget_items')
      .update({
        status: 'rejected',
        approved_by: user.id,
        approved_by_name: approverName,
        approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .select()
      .single();

    if (error || !item) {
      return c.json({ error: '却下に失敗しました。' }, 400);
    }

    await createNotification(
      supabase, item.created_by, organizationId, 'budget_rejected',
      '予算項目が却下されました',
      `予算項目「${item.name}」が${approverName}によって却下されました。`,
      user.id, approverName, item.id, 'accounting',
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Budget item reject error:', error);
    return c.json({ error: '却下処理に失敗しました' }, 500);
  }
});

// 5b. POST /accounting/:organizationId/budget-items/:itemId/request-delete — 予算項目削除申請（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items/:itemId/request-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '予算項目の削除申請は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { data: item } = await supabase
      .from('budget_items')
      .select('*')
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .in('status', ['pending', 'approved', 'rejected'])
      .single();

    if (!item) {
      return c.json({ error: '予算項目が見つからないか、既に削除申請中です' }, 400);
    }


    const userName = user.user_metadata?.name || 'ユーザー';

    const { error: updateError } = await supabase
      .from('budget_items')
      .update({
        status: 'delete_requested',
        previous_status: item.status,
        delete_requested_by: user.id,
        delete_requested_by_name: userName,
        delete_requested_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', itemId);

    if (updateError) throw updateError;

    await notifyAdmins(
      supabase, organizationId, 'budget_delete_requested',
      '予算項目の削除申請',
      `${userName}が予算項目「${item.name}」(¥${Number(item.budget_amount).toLocaleString()}) の削除を申請しました。`,
      user.id, userName, item.id,
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Budget delete request error:', error);
    return c.json({ error: '削除申請に失敗しました' }, 500);
  }
});

// 5c. POST /accounting/:organizationId/budget-items/:itemId/approve-delete — 予算項目削除承認（管理者のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items/:itemId/approve-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '予算項目の削除承認は管理者のみが行えます' }, 403);
  }

  try {
    const { data: item } = await supabase
      .from('budget_items')
      .select('*')
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .single();

    if (!item) {
      return c.json({ error: '削除申請中の予算項目が見つかりません' }, 400);
    }

    const { error: deleteError } = await supabase
      .from('budget_items')
      .delete()
      .eq('id', itemId);

    if (deleteError) throw deleteError;

    const approverName = user.user_metadata?.name || 'ユーザー';

    // 作成者に通知
    await createNotification(
      supabase, item.created_by, organizationId, 'budget_deleted',
      '予算項目が削除されました',
      `予算項目「${item.name}」が${approverName}の承認により削除されました。`,
      user.id, approverName, null, 'accounting',
    );

    // 削除申請者に通知（作成者と異なる場合）
    if (item.delete_requested_by && item.delete_requested_by !== item.created_by) {
      await createNotification(
        supabase, item.delete_requested_by, organizationId, 'budget_deleted',
        '予算項目の削除が承認されました',
        `予算項目「${item.name}」の削除申請が${approverName}によって承認されました。`,
        user.id, approverName, null, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Budget approve-delete error:', error);
    return c.json({ error: '削除承認に失敗しました' }, 500);
  }
});

// 5d. POST /accounting/:organizationId/budget-items/:itemId/reject-delete — 予算項目削除却下（管理者のみ）
app.post('/make-server-04680042/accounting/:organizationId/budget-items/:itemId/reject-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const itemId = c.req.param('itemId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: item } = await supabase
      .from('budget_items')
      .select('*')
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .single();

    if (!item) {
      return c.json({ error: '削除申請中の予算項目が見つかりません' }, 400);
    }

    const revertStatus = item.previous_status || 'approved';

    const { error: updateError } = await supabase
      .from('budget_items')
      .update({
        status: revertStatus,
        delete_requested_by: null,
        delete_requested_by_name: null,
        delete_requested_at: null,
        previous_status: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', itemId);

    if (updateError) throw updateError;

    const approverName = user.user_metadata?.name || 'ユーザー';

    // 削除申請者（会計担当）に通知
    if (item.delete_requested_by) {
      await createNotification(
        supabase, item.delete_requested_by, organizationId, 'budget_delete_rejected',
        '予算項目の削除申請が却下されました',
        `予算項目「${item.name}」の削除申請が${approverName}によって却下されました。`,
        user.id, approverName, item.id, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Budget reject-delete error:', error);
    return c.json({ error: '却下処理に失敗しました' }, 500);
  }
});

// 5.5. GET /accounting/:organizationId/expense-counts — 支出伺いバッジ用カウント
app.get('/make-server-04680042/accounting/:organizationId/expense-counts', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  try {
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: member } = await supabase
      .from('organization_members')
      .select('role')
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .single();

    if (!member) return c.json({ error: 'Not a member' }, 403);

    // 自分が作成した決算待ちの件数
    const { count: mySettlementPendingCount } = await supabase
      .from('expense_requests')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId)
      .eq('created_by', user.id)
      .eq('status', 'settlement_pending');

    let pendingApprovalCount = 0;
    if (member.role === 'admin' || member.role === 'accountant') {
      const { count } = await supabase
        .from('expense_requests')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
        .eq('status', 'pending');
      pendingApprovalCount = count || 0;
    }

    return c.json({
      mySettlementPendingCount: mySettlementPendingCount || 0,
      pendingApprovalCount,
    });
  } catch (error) {
    console.error('Expense counts error:', error);
    return c.json({ error: 'カウント取得に失敗しました' }, 500);
  }
});

// 6. GET /accounting/:organizationId/expenses — 支出伺い一覧
app.get('/make-server-04680042/accounting/:organizationId/expenses', async (c) => {
  const organizationId = c.req.param('organizationId');
  const budgetItemId = c.req.query('budgetItemId');
  const categoryId = c.req.query('categoryId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    let query = supabase
      .from('expense_requests')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (budgetItemId) {
      query = query.eq('budget_item_id', budgetItemId);
    }

    // カテゴリで絞り込み（'none' はカテゴリなしのみ。uuid 以外を DB に投げると 22P02 で 500 になるので先に弾く）
    if (categoryId === 'none') {
      query = query.is('category_id', null);
    } else if (categoryId) {
      if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(categoryId)) {
        return c.json({ error: 'カテゴリの指定が正しくありません' }, 400);
      }
      query = query.eq('category_id', categoryId);
    }

    const { data: expenses, error } = await query;
    if (error) throw error;

    // 予算項目名を一括取得
    const budgetItemIds = [...new Set((expenses || []).map((e: any) => e.budget_item_id))];
    const { data: budgetItems } = await supabase
      .from('budget_items')
      .select('id, name')
      .in('id', budgetItemIds);
    const budgetNameMap: Record<string, string> = {};
    (budgetItems || []).forEach((b: any) => { budgetNameMap[b.id] = b.name; });

    // カテゴリ名・色を紐付ける（団体のカテゴリを 1 回で取得。カテゴリ付きの行が無ければ問い合わせない）
    const categoryMap = new Map<string, { name: string; color: string }>();
    if ((expenses || []).some((e: any) => e.category_id)) {
      const { data: categoryRows } = await supabase
        .from('expense_categories')
        .select('id, name, color')
        .eq('organization_id', organizationId);
      (categoryRows || []).forEach((cat: any) => { categoryMap.set(cat.id, { name: cat.name, color: cat.color }); });
    }

    // 買い出し記録（途中決算）の合計を支出伺いごとに集計し、一覧で「現在の残金」を出せるようにする
    const expenseIds = (expenses || []).map((e: any) => e.id);
    const purchaseTotalMap: Record<string, number> = {};
    if (expenseIds.length > 0) {
      const { data: purchaseRows } = await supabase
        .from('expense_purchases')
        .select('expense_id, amount')
        .in('expense_id', expenseIds);
      (purchaseRows || []).forEach((p: any) => {
        purchaseTotalMap[p.expense_id] = (purchaseTotalMap[p.expense_id] || 0) + Number(p.amount || 0);
      });
    }

    return c.json({
      expenses: (expenses || []).map((e: any) => ({
        ...e,
        amount: Number(e.amount),
        change_amount: Number(e.change_amount || 0),
        settled_amount: e.settled_amount != null ? Number(e.settled_amount) : null,
        purchase_total: purchaseTotalMap[e.id] || 0,
        budget_item_name: budgetNameMap[e.budget_item_id] || '不明',
        category_name: e.category_id ? (categoryMap.get(e.category_id)?.name ?? null) : null,
        category_color: e.category_id ? (categoryMap.get(e.category_id)?.color ?? null) : null,
      })),
    });
  } catch (error) {
    console.error('Expenses fetch error:', error);
    return c.json({ error: '支出伺いの取得に失敗しました' }, 500);
  }
});

// 7. POST /accounting/:organizationId/expenses — 支出伺い登録（全メンバー）
app.post('/make-server-04680042/accounting/:organizationId/expenses', async (c) => {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { budgetItemId, title, items, paymentMethod, checkBudget, confirmOverBudget, categoryId } = await c.req.json();

    if (!budgetItemId || !title || !items || !Array.isArray(items) || items.length === 0) {
      return c.json({ error: '全てのフィールドを入力してください' }, 400);
    }

    const validPaymentMethods = ['cash', 'transfer', 'remittance'];
    if (paymentMethod && !validPaymentMethods.includes(paymentMethod)) {
      return c.json({ error: '無効な支払方法です' }, 400);
    }

    // items: [{name: string, unitPrice: number, quantity: number, amount: number}, ...]
    const totalAmount = items.reduce((sum: number, item: any) => sum + (Number(item.amount) || 0), 0);
    if (totalAmount <= 0) {
      return c.json({ error: '金額を正しく入力してください' }, 400);
    }

    // 予算項目が承認済みか確認
    const { data: budgetItem } = await supabase
      .from('budget_items')
      .select('name, status, budget_amount')
      .eq('id', budgetItemId)
      .eq('organization_id', organizationId)
      .single();

    if (!budgetItem || budgetItem.status !== 'approved') {
      return c.json({ error: '指定された予算項目は利用できません' }, 400);
    }

    // カテゴリ（任意）。空文字 / null / undefined は「カテゴリなし」。指定時は団体のカテゴリに存在するか確認する
    const normalizedCategoryId: string | null = categoryId ? String(categoryId) : null;
    if (normalizedCategoryId) {
      const { data: category } = await supabase
        .from('expense_categories')
        .select('id')
        .eq('id', normalizedCategoryId)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (!category) {
        return c.json({ error: '指定されたカテゴリは利用できません' }, 400);
      }
    }

    // 予算超過チェック（checkBudget: true を送るクライアントのみ）
    // 申請額が予算残高を超える場合は 409 で残高を返し、利用者が確認ダイアログで同意したら
    // confirmOverBudget: true を付けて再送してもらう。フラグを送らない旧クライアントは従来どおり登録できる。
    if (checkBudget && !confirmOverBudget) {
      const { data: spentRows, error: spentError } = await supabase
        .from('expense_requests')
        .select('amount, status, settled_amount')
        .eq('budget_item_id', budgetItemId)
        .in('status', BUDGET_SPENT_STATUSES);

      if (spentError) throw spentError;

      const remaining = Number(budgetItem.budget_amount) - sumBudgetSpent(spentRows || []);
      if (totalAmount > remaining) {
        return c.json({
          error: `予算項目「${budgetItem.name}」の残高を超えています`,
          code: 'BUDGET_EXCEEDED',
          budgetItemName: budgetItem.name,
          remaining,
          amount: totalAmount,
          overage: totalAmount - remaining,
        }, 409);
      }
    }

    const userName = user.user_metadata?.name || 'ユーザー';

    const { data: expense, error } = await supabase
      .from('expense_requests')
      .insert({
        organization_id: organizationId,
        budget_item_id: budgetItemId,
        title,
        items: JSON.stringify(items),
        amount: totalAmount,
        status: 'pending',
        created_by: user.id,
        created_by_name: userName,
        payment_method: paymentMethod || null,
        // カテゴリ未指定ならキー自体を送らない（DB 既定値 NULL と同じ。migration 034 が未適用でも従来の登録が通る）
        ...(normalizedCategoryId ? { category_id: normalizedCategoryId } : {}),
      })
      .select()
      .single();

    if (error) throw error;

    // 会計・管理者に通知（プッシュ通知あり）
    await notifyAccountants(
      supabase, organizationId, 'expense_submitted',
      '支出伺いの承認依頼',
      `${userName}さんが支出伺い「${title}」(¥${totalAmount.toLocaleString()})を提出しました`,
      user.id, userName, expense.id, 'accounting',
    );
    await notifyAdmins(
      supabase, organizationId, 'expense_submitted',
      '支出伺いの承認依頼',
      `${userName}さんが支出伺い「${title}」(¥${totalAmount.toLocaleString()})を提出しました`,
      user.id, userName, expense.id, 'accounting',
    );

    return c.json({ success: true, expense: { ...expense, amount: Number(expense.amount) } });
  } catch (error) {
    console.error('Expense creation error:', error);
    return c.json({ error: '支出伺いの登録に失敗しました' }, 500);
  }
});

// 8. GET /accounting/:organizationId/expenses/:expenseId — 支出伺い詳細
app.get('/make-server-04680042/accounting/:organizationId/expenses/:expenseId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: expense, error } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (error || !expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    // 予算項目名も取得
    const { data: budgetItem } = await supabase
      .from('budget_items')
      .select('name')
      .eq('id', expense.budget_item_id)
      .single();

    // カテゴリ名・色（カテゴリなし、または削除済みなら null）
    let category: { name: string; color: string } | null = null;
    if (expense.category_id) {
      const { data: categoryRow } = await supabase
        .from('expense_categories')
        .select('name, color')
        .eq('id', expense.category_id)
        .maybeSingle();
      category = categoryRow || null;
    }

    // 領収書を取得
    const { data: receipts } = await supabase
      .from('expense_receipts')
      .select('*')
      .eq('expense_id', expenseId)
      .order('created_at', { ascending: true });

    const receiptsWithUrls = await Promise.all((receipts || []).map(async (receipt: any) => {
      const { data: signedUrlData } = await supabase.storage
        .from('receipts')
        .createSignedUrl(receipt.file_path, 3600);
      return {
        ...receipt,
        url: signedUrlData?.signedUrl || null,
      };
    }));

    // 買い出し記録（途中決算）を取得
    const { data: purchases } = await supabase
      .from('expense_purchases')
      .select('*')
      .eq('expense_id', expenseId)
      .order('created_at', { ascending: true });

    return c.json({
      expense: {
        ...expense,
        amount: Number(expense.amount),
        change_amount: Number(expense.change_amount || 0),
        settled_amount: expense.settled_amount ? Number(expense.settled_amount) : null,
        budget_item_name: budgetItem?.name || '不明',
        category_name: category?.name ?? null,
        category_color: category?.color ?? null,
        receipts: receiptsWithUrls,
        purchases: (purchases || []).map((p: any) => ({ ...p, amount: Number(p.amount) })),
      },
    });
  } catch (error) {
    console.error('Expense detail fetch error:', error);
    return c.json({ error: '支出伺いの取得に失敗しました' }, 500);
  }
});

// 8b. PATCH /accounting/:organizationId/expenses/:expenseId/category — 支出伺いのカテゴリ変更（会計・管理者・申請者本人）
//   body: { categoryId: string | null }。null でカテゴリなしに戻す。承認/決算の status には影響しない。
app.patch('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/category', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const body = await c.req.json();
    // 空文字 / null / undefined は「カテゴリなし」
    const categoryId: string | null = body?.categoryId ? String(body.categoryId) : null;

    const { data: expense } = await supabase
      .from('expense_requests')
      .select('id, created_by')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    const canChange = membership.role === 'admin'
      || membership.role === 'accountant'
      || expense.created_by === user.id;
    if (!canChange) {
      return c.json({ error: 'カテゴリの変更権限がありません' }, 403);
    }

    // 指定時は団体のカテゴリに存在するか確認（POST /expenses と同じ）
    let category: { id: string; name: string; color: string } | null = null;
    if (categoryId) {
      const { data: categoryRow } = await supabase
        .from('expense_categories')
        .select('id, name, color')
        .eq('id', categoryId)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (!categoryRow) {
        return c.json({ error: '指定されたカテゴリは利用できません' }, 400);
      }
      category = categoryRow;
    }

    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        category_id: category ? category.id : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId)
      .eq('organization_id', organizationId);

    if (updateError) throw updateError;

    return c.json({
      success: true,
      expense: {
        id: expense.id,
        category_id: category ? category.id : null,
        category_name: category ? category.name : null,
        category_color: category ? category.color : null,
      },
    });
  } catch (error) {
    console.error('Expense category change error:', error);
    return c.json({ error: 'カテゴリの変更に失敗しました' }, 500);
  }
});

// 8c. PUT /accounting/:organizationId/expenses/:expenseId — 支出伺いの編集・再提出（会計担当・管理者のみ）
//   body: { budgetItemId, title, items, paymentMethod, categoryId, checkBudget, confirmOverBudget }（登録 POST と同じ形）
//   保存すると常に再提出扱い: 承認待ち(pending)に戻し、承認・却下の記録と業務フロー（印刷〜受取）をリセットする。
//   買い出し記録・領収書は expense_id に紐づいたまま残す（再承認後に決算待ちへ戻れば引き続き使える）。
//   決算承認待ち(settlement_review)・決算済み(settled)・削除申請中(delete_requested)は編集できない。
//   ⚠️ resubmitted_at / resubmitted_by_name 列は migration 035 で追加。Edge デプロイより前に適用すること。
const EDITABLE_EXPENSE_STATUSES = ['pending', 'rejected', 'settlement_pending', 'approved'];

// 編集の導入で「承認待ちのまま内容が変わる」ことが起きるようになったため、承認・却下・編集は
// クライアントが表示していた内容の版番号（expense_requests.revision。編集のたびに +1、他の操作では不変）を
// expectedRevision として送り、違っていたら 409 にする。キーを送らない旧クライアントは確認を省くが、
// 更新は「取得時の版番号のまま」を条件にするので、取得〜更新の間の競合は常に防ぐ。
const sameRevision = (expected: unknown, actual: unknown) => Number(expected ?? 0) === Number(actual ?? 0);
const EXPENSE_CHANGED_ERROR = {
  error: '支出伺いの内容または状態が変わりました。画面を更新して最新の内容を確認してから、もう一度操作してください',
  code: 'EXPENSE_CHANGED',
};
// body の指定キーを読む（body なし・JSON でない旧クライアントは provided: false）
async function readOptionalBodyKey(c: any, key: string): Promise<{ provided: boolean; value: any }> {
  try {
    const body = await c.req.json();
    if (body && typeof body === 'object' && key in body) {
      return { provided: true, value: body[key] ?? null };
    }
  } catch { /* body なし */ }
  return { provided: false, value: null };
}

app.put('/make-server-04680042/accounting/:organizationId/expenses/:expenseId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const body = await c.req.json();
    const { budgetItemId, title, items, paymentMethod, categoryId, checkBudget, confirmOverBudget } = body;
    // 編集画面を開いた時点の内容の版番号（その後に別の人が修正していたら上書きせず 409）
    const expectedRevisionProvided = !!body && typeof body === 'object' && 'expectedRevision' in body;

    // 入力検証は登録（POST /expenses）と同じ。名目は前後の空白を除いて空なら未入力扱い
    const normalizedTitle = title ? String(title).trim() : '';
    if (!budgetItemId || !normalizedTitle || !items || !Array.isArray(items) || items.length === 0) {
      return c.json({ error: '全てのフィールドを入力してください' }, 400);
    }

    const validPaymentMethods = ['cash', 'transfer', 'remittance'];
    if (paymentMethod && !validPaymentMethods.includes(paymentMethod)) {
      return c.json({ error: '無効な支払方法です' }, 400);
    }

    // items: [{name: string, unitPrice: number, quantity: number, amount: number}, ...]
    const totalAmount = items.reduce((sum: number, item: any) => sum + (Number(item.amount) || 0), 0);
    if (totalAmount <= 0) {
      return c.json({ error: '金額を正しく入力してください' }, 400);
    }

    // 編集対象の支出伺い（uuid 形式でない id は DB に問い合わせず「見つからない」扱い）
    if (!UUID_PATTERN.test(expenseId)) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }
    const { data: expense, error: expenseError } = await supabase
      .from('expense_requests')
      .select('id, status, created_by, title, revision')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (expenseError) throw expenseError;
    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    // 権限: 管理者・会計担当のみ（申請者本人でも一般メンバーは編集できない）
    const canEdit = membership.role === 'admin' || membership.role === 'accountant';
    if (!canEdit) {
      return c.json({ error: '支出伺いの編集は会計担当または管理者のみが行えます' }, 403);
    }

    // 状態: 決算済み・決算承認待ち・削除申請中は編集不可
    if (expense.status === 'settled') {
      return c.json({ error: '決算済みの支出伺いは編集できません', code: 'EXPENSE_CHANGED' }, 400);
    }
    if (expense.status === 'settlement_review') {
      return c.json({ error: '決算承認待ちの支出伺いは編集できません。決算報告を取り消してから編集してください', code: 'EXPENSE_CHANGED' }, 400);
    }
    if (expense.status === 'delete_requested') {
      return c.json({ error: '削除申請中の支出伺いは編集できません', code: 'EXPENSE_CHANGED' }, 400);
    }
    if (!EDITABLE_EXPENSE_STATUSES.includes(expense.status)) {
      return c.json({ error: 'この支出伺いは編集できません', code: 'EXPENSE_CHANGED' }, 400);
    }
    // 編集画面を開いた後に別の人が内容を修正していた（版番号が進んでいる）
    if (expectedRevisionProvided && !sameRevision(body.expectedRevision, expense.revision)) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }
    // 編集画面を開いた後に状態が変わった（承認・却下など）。承認済みになっていた場合は承認・業務フローの
    // リセットを利用者が承知していないので、上書きせず 409 にして確認し直してもらう
    if (body && typeof body === 'object' && 'expectedStatus' in body && body.expectedStatus !== expense.status) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }
    const currentRevision = Number(expense.revision ?? 0);

    // 予算項目が承認済みか確認（登録と同じ）
    const { data: budgetItem } = await supabase
      .from('budget_items')
      .select('name, status, budget_amount')
      .eq('id', budgetItemId)
      .eq('organization_id', organizationId)
      .single();

    if (!budgetItem || budgetItem.status !== 'approved') {
      return c.json({ error: '指定された予算項目は利用できません' }, 400);
    }

    // カテゴリ（任意）。空文字 / null / undefined は「カテゴリなし」（編集でカテゴリを外せる）。
    // 編集開始時のカテゴリ（originalCategoryId）から変えていなければ category_id は更新しない
    // （編集中に他の人がカテゴリ変更で付け替えた値を黙って戻さないため。カテゴリは版番号の対象外）。
    // 変更する場合は団体のカテゴリに存在するか確認する
    const normalizedCategoryId: string | null = categoryId ? String(categoryId) : null;
    const categoryUnchanged = !!body && typeof body === 'object' && 'originalCategoryId' in body
      && (body.originalCategoryId ? String(body.originalCategoryId) : null) === normalizedCategoryId;
    let category: { id: string; name: string; color: string } | null = null;
    if (normalizedCategoryId && !categoryUnchanged) {
      // uuid 形式でない値をそのまま DB に渡すと 22P02 で 500 になるため先に 400 で弾く
      if (!UUID_PATTERN.test(normalizedCategoryId)) {
        return c.json({ error: '指定されたカテゴリは利用できません' }, 400);
      }
      const { data: categoryRow } = await supabase
        .from('expense_categories')
        .select('id, name, color')
        .eq('id', normalizedCategoryId)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (!categoryRow) {
        return c.json({ error: '指定されたカテゴリは利用できません' }, 400);
      }
      category = categoryRow;
    }

    // 予算超過チェック（登録と同じ 2 段階。checkBudget: true を送るクライアントのみ）
    // 承認済みの支出伺いを編集する場合、自身の旧金額が使用済み額に含まれているので、編集対象自身を除いて残高を計算する
    if (checkBudget && !confirmOverBudget) {
      const { data: spentRows, error: spentError } = await supabase
        .from('expense_requests')
        .select('amount, status, settled_amount')
        .eq('budget_item_id', budgetItemId)
        .in('status', BUDGET_SPENT_STATUSES)
        .neq('id', expenseId);

      if (spentError) throw spentError;

      const remaining = Number(budgetItem.budget_amount) - sumBudgetSpent(spentRows || []);
      if (totalAmount > remaining) {
        return c.json({
          error: `予算項目「${budgetItem.name}」の残高を超えています`,
          code: 'BUDGET_EXCEEDED',
          budgetItemName: budgetItem.name,
          remaining,
          amount: totalAmount,
          overage: totalAmount - remaining,
        }, 409);
      }
    }

    const userName = user.user_metadata?.name || 'ユーザー';
    const nowIso = new Date().toISOString();

    // 競合対策: 取得後に承認・決算報告・削除申請などで状態が変わっていた、または同時に別の人が修正して
    // 版番号が進んでいたら更新しない（0 行 → 409）。保存のたびに版番号を 1 進める
    const { data: updated, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        budget_item_id: budgetItemId,
        title: normalizedTitle,
        items: JSON.stringify(items),
        amount: totalAmount,
        payment_method: paymentMethod || null,
        ...(categoryUnchanged ? {} : { category_id: category ? category.id : null }),
        // 再提出: 承認待ちに戻し、承認・却下の記録を消す
        status: 'pending',
        approved_by: null,
        approved_by_name: null,
        approved_at: null,
        // 書類の内容が変わるので業務フローは印刷からやり直し（再承認時に approve ルートが「印刷待ち」にする）
        workflow_stage: null,
        workflow_updated_at: null,
        workflow_updated_by_name: null,
        previous_status: null,
        resubmitted_at: nowIso,
        resubmitted_by_name: userName,
        revision: currentRevision + 1,
        updated_at: nowIso,
      })
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      // 取得時の状態（編集可能であることは確認済み）と版番号のままであること
      .eq('status', expense.status)
      .eq('revision', currentRevision)
      .select('*')
      .maybeSingle();

    if (updateError) throw updateError;
    if (!updated) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }

    // レスポンス用のカテゴリ名・色（カテゴリを変えなかった場合は現在の category_id から引く）
    let responseCategory: { name: string; color: string } | null =
      category && updated.category_id === category.id ? category : null;
    if (!responseCategory && updated.category_id) {
      const { data: currentCategory } = await supabase
        .from('expense_categories')
        .select('name, color')
        .eq('id', updated.category_id)
        .maybeSingle();
      responseCategory = currentCategory || null;
    }

    // 会計・管理者に再承認を依頼（プッシュ通知あり。編集者本人は除外される）
    const resubmitMessage = `${userName}さんが支出伺い「${normalizedTitle}」(¥${totalAmount.toLocaleString()})を修正して再提出しました`;
    await notifyAccountants(
      supabase, organizationId, 'expense_submitted',
      '支出伺いの再提出（承認依頼）',
      resubmitMessage,
      user.id, userName, expense.id, 'accounting',
    );
    await notifyAdmins(
      supabase, organizationId, 'expense_submitted',
      '支出伺いの再提出（承認依頼）',
      resubmitMessage,
      user.id, userName, expense.id, 'accounting',
    );

    // 申請者以外（会計・管理者）が修正した場合は申請者にも知らせる
    if (expense.created_by && expense.created_by !== user.id) {
      await createNotification(
        supabase, expense.created_by, organizationId, 'expense_submitted',
        '支出伺いが修正されました',
        `支出伺い「${normalizedTitle}」が${userName}さんによって修正・再提出されました。再度承認をお待ちください。`,
        user.id, userName, expense.id, 'accounting',
      );
    }

    return c.json({
      success: true,
      expense: {
        ...updated,
        amount: Number(updated.amount),
        change_amount: Number(updated.change_amount || 0),
        settled_amount: updated.settled_amount != null ? Number(updated.settled_amount) : null,
        budget_item_name: budgetItem.name,
        category_name: responseCategory ? responseCategory.name : null,
        category_color: responseCategory ? responseCategory.color : null,
      },
    });
  } catch (error) {
    console.error('Expense update error:', error);
    return c.json({ error: '支出伺いの更新に失敗しました' }, 500);
  }
});

// 9. POST /accounting/:organizationId/expenses/:expenseId/approve — 支出承認（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/approve', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '支出の承認は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    // 支出伺い取得
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つからないか、既に処理済みです。' }, 400);
    }

    // 承認者が見ていた内容の版番号と違えば承認しない（見ていない修正内容を承認させない）
    const expected = await readOptionalBodyKey(c, 'expectedRevision');
    if (expected.provided && !sameRevision(expected.value, expense.revision)) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }

    const approverName = user.user_metadata?.name || 'ユーザー';

    const nowIso = new Date().toISOString();
    // 取得後に再提出・却下などで変わっていたら更新しない（0 行 → 409）
    const { data: approvedRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settlement_pending',
        approved_by: user.id,
        approved_by_name: approverName,
        approved_at: nowIso,
        updated_at: nowIso,
        // 承認と同時に業務フローを自動的に「印刷待ち」に設定する（印刷待ち→押印待ち→押印済み→提出済み→受取済み）
        workflow_stage: 'awaiting_print',
        workflow_updated_at: nowIso,
        workflow_updated_by_name: approverName,
        // 再提出の印（「承認待ち（再提出）」表示）は承認で役目を終えるので外す
        resubmitted_at: null,
        resubmitted_by_name: null,
      })
      .eq('id', expenseId)
      .eq('status', 'pending')
      .eq('revision', Number(expense.revision ?? 0))
      .select('id');

    if (updateError) throw updateError;
    if (!approvedRows || approvedRows.length === 0) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }

    // 作成者に通知
    await createNotification(
      supabase, expense.created_by, organizationId, 'expense_approved',
      '支出伺いが承認されました',
      `支出伺い「${expense.title}」(¥${Number(expense.amount).toLocaleString()})が${approverName}によって承認されました。決算処理をお待ちください。`,
      user.id, approverName, expense.id, 'accounting',
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense approve error:', error);
    return c.json({ error: '承認処理に失敗しました' }, 500);
  }
});

// 10. POST /accounting/:organizationId/expenses/:expenseId/reject — 支出却下（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/reject', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つからないか、既に処理済みです。' }, 400);
    }

    // 承認者が見ていた内容の版番号と違えば却下しない
    const expected = await readOptionalBodyKey(c, 'expectedRevision');
    if (expected.provided && !sameRevision(expected.value, expense.revision)) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }

    const approverName = user.user_metadata?.name || 'ユーザー';

    // 取得後に再提出・承認などで変わっていたら更新しない（0 行 → 409）
    const { data: rejectedRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'rejected',
        approved_by: user.id,
        approved_by_name: approverName,
        approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId)
      .eq('status', 'pending')
      .eq('revision', Number(expense.revision ?? 0))
      .select('id');

    if (updateError) throw updateError;
    if (!rejectedRows || rejectedRows.length === 0) {
      return c.json(EXPENSE_CHANGED_ERROR, 409);
    }

    await createNotification(
      supabase, expense.created_by, organizationId, 'expense_rejected',
      '支出伺いが却下されました',
      `支出伺い「${expense.title}」が${approverName}によって却下されました。`,
      user.id, approverName, expense.id, 'accounting',
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense reject error:', error);
    return c.json({ error: '却下処理に失敗しました' }, 500);
  }
});

// 10b. POST /accounting/:organizationId/expenses/:expenseId/cancel-approval — 承認の取り消し（会計・管理者）
// 承認済み（決算前: settlement_pending / approved）の支出伺いを「承認待ち(pending)」へ戻す
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/cancel-approval', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '承認の取り消しは会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }
    if (expense.status !== 'settlement_pending' && expense.status !== 'approved') {
      return c.json({ error: 'この支出伺いは承認の取り消しができません（決算処理が進んでいる可能性があります）。' }, 400);
    }

    const actorName = user.user_metadata?.name || 'ユーザー';

    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'pending',
        approved_by: null,
        approved_by_name: null,
        approved_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    // 作成者に通知（会計カテゴリの通知設定に従う）
    await createNotification(
      supabase, expense.created_by, organizationId, 'expense_rejected',
      '支出伺いの承認が取り消されました',
      `支出伺い「${expense.title}」の承認が${actorName}によって取り消されました。再度承認をお待ちください。`,
      user.id, actorName, expense.id, 'accounting',
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense cancel-approval error:', error);
    return c.json({ error: '承認の取り消しに失敗しました' }, 500);
  }
});

// 10c. DELETE /accounting/:organizationId/expenses/:expenseId — 却下された支出伺いの削除（作成者・会計・管理者）
app.delete('/make-server-04680042/accounting/:organizationId/expenses/:expenseId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }
    if (expense.status !== 'rejected') {
      return c.json({ error: '却下された支出伺いのみ削除できます。' }, 400);
    }
    const isOwner = expense.created_by === user.id;
    const isAccountantOrAdmin = membership.role === 'accountant' || membership.role === 'admin';
    if (!isOwner && !isAccountantOrAdmin) {
      return c.json({ error: 'この支出伺いを削除する権限がありません' }, 403);
    }

    // 関連領収書（通常は無いが念のため）を削除
    try { await supabase.from('expense_receipts').delete().eq('expense_id', expenseId); } catch (e) { console.error('delete expense_receipts error:', e); }

    const { error: deleteError } = await supabase
      .from('expense_requests')
      .delete()
      .eq('id', expenseId);

    if (deleteError) throw deleteError;

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete rejected expense error:', error);
    return c.json({ error: '削除に失敗しました' }, 500);
  }
});

// 11. POST /accounting/:organizationId/expenses/:expenseId/request-delete — 支出削除申請（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/request-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '支出伺いの削除申請は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .in('status', ['pending', 'settlement_pending', 'settled'])
      .single();

    if (!expense) {
      return c.json({ error: '削除可能な支出伺いが見つかりません' }, 400);
    }

    const userName = user.user_metadata?.name || 'ユーザー';

    // 取得後に再提出などで状態が変わっていたら更新しない（古い状態を previous_status に残すと、
    // 削除申請の却下で承認済みに戻り再承認を飛ばせてしまう）
    const { data: deleteRequestedRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'delete_requested',
        previous_status: expense.status,
        delete_requested_by: user.id,
        delete_requested_by_name: userName,
        delete_requested_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId)
      .eq('status', expense.status)
      .select('id');

    if (updateError) throw updateError;
    if (!deleteRequestedRows || deleteRequestedRows.length === 0) {
      return c.json({ error: '支出伺いの状態が変わったため削除申請できませんでした。画面を更新してから再度お試しください', code: 'EXPENSE_CHANGED' }, 409);
    }

    // 予算項目名を取得
    const { data: budgetItem } = await supabase
      .from('budget_items')
      .select('name')
      .eq('id', expense.budget_item_id)
      .single();

    // 管理者に通知
    await notifyAdmins(
      supabase, organizationId, 'expense_delete_requested',
      '支出伺いの削除申請',
      `${userName}が支出伺い「${expense.title}」(¥${Number(expense.amount).toLocaleString()}) の削除を申請しました。（${budgetItem?.name || '不明'}）`,
      user.id, userName, expense.id,
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense delete request error:', error);
    return c.json({ error: '削除申請に失敗しました' }, 500);
  }
});

// 12. POST /accounting/:organizationId/expenses/:expenseId/approve-delete — 支出削除承認（管理者のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/approve-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '支出の削除承認は管理者のみが行えます' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .single();

    if (!expense) {
      return c.json({ error: '削除申請中の支出伺いが見つかりません' }, 400);
    }

    // 物理削除
    const { error: deleteError } = await supabase
      .from('expense_requests')
      .delete()
      .eq('id', expenseId);

    if (deleteError) throw deleteError;

    const approverName = user.user_metadata?.name || 'ユーザー';

    // 作成者に通知
    await createNotification(
      supabase, expense.created_by, organizationId, 'expense_deleted',
      '支出伺いが削除されました',
      `支出伺い「${expense.title}」(¥${Number(expense.amount).toLocaleString()}) が${approverName}の承認により削除されました。`,
      user.id, approverName, null, 'accounting',
    );

    // 削除申請者に通知（作成者と異なる場合）
    if (expense.delete_requested_by && expense.delete_requested_by !== expense.created_by) {
      await createNotification(
        supabase, expense.delete_requested_by, organizationId, 'expense_deleted',
        '支出伺いの削除が承認されました',
        `支出伺い「${expense.title}」の削除申請が${approverName}によって承認されました。`,
        user.id, approverName, null, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense approve-delete error:', error);
    return c.json({ error: '削除承認に失敗しました' }, 500);
  }
});

// 13. POST /accounting/:organizationId/expenses/:expenseId/reject-delete — 支出削除却下（管理者のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/reject-delete', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || membership.role !== 'admin') {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'delete_requested')
      .single();

    if (!expense) {
      return c.json({ error: '削除申請中の支出伺いが見つかりません' }, 400);
    }

    const revertStatus = expense.previous_status || 'settlement_pending';

    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: revertStatus,
        delete_requested_by: null,
        delete_requested_by_name: null,
        delete_requested_at: null,
        previous_status: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    const approverName = user.user_metadata?.name || 'ユーザー';

    // 削除申請者（会計担当）に通知
    if (expense.delete_requested_by) {
      await createNotification(
        supabase, expense.delete_requested_by, organizationId, 'expense_delete_rejected',
        '支出伺いの削除申請が却下されました',
        `支出伺い「${expense.title}」の削除申請が${approverName}によって却下されました。`,
        user.id, approverName, expense.id, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense reject-delete error:', error);
    return c.json({ error: '却下処理に失敗しました' }, 500);
  }
});

// 14. POST /accounting/:organizationId/expenses/:expenseId/settle — 決算処理（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/settle', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const contentType = c.req.header('Content-Type') || '';

    let changeAmount = 0;
    const receiptFiles: { file: any; name: string; type: string }[] = [];

    if (contentType.includes('multipart/form-data') || contentType.includes('multipart')) {
      const formData = await c.req.formData();
      changeAmount = Number(formData.get('changeAmount') || 0);

      // 複数のレシート画像を取得（duck-typing for Deno compatibility）
      for (const [key, value] of formData.entries()) {
        if (key === 'receipts' && typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
          const file = value as any;
          const fileSize = file.size || 0;
          if (fileSize > 0) {
            const fileName = file.name || `receipt_${Date.now()}.jpg`;
            const fileType = file.type || 'image/jpeg';
            receiptFiles.push({ file, name: fileName, type: fileType });
          }
        }
      }
    } else {
      const body = await c.req.json();
      changeAmount = Number(body.changeAmount || 0);
    }

    // 支出伺い取得
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'settlement_pending')
      .single();

    if (!expense) {
      return c.json({ error: '決算待ちの支出伺いが見つかりません。画面を更新して最新の状態を確認してください', code: 'EXPENSE_CHANGED' }, 400);
    }

    // 権限チェック: 管理者、会計担当、または支出伺い作成者のみ
    const isSettleAdmin = membership.role === 'admin';
    const isSettleAccountant = membership.role === 'accountant';
    const isSettleCreator = expense.created_by === user.id;
    if (!isSettleAdmin && !isSettleAccountant && !isSettleCreator) {
      return c.json({ error: '決算処理は管理者、会計担当、または作成者のみが行えます' }, 403);
    }

    // 「決算終了」: 買い出し記録（途中決算）があればその合計を決算額とし、
    // お釣り = 予定額 − 買い出し合計（使い過ぎの場合は 0）として自動算出する。
    // 買い出し記録が無い場合のみ、従来どおりリクエストの changeAmount を使う。
    const { data: purchaseRows } = await supabase
      .from('expense_purchases')
      .select('amount')
      .eq('expense_id', expenseId);
    const purchaseCount = (purchaseRows || []).length;
    const purchaseTotal = (purchaseRows || []).reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);

    let settledAmount: number;
    if (purchaseCount > 0) {
      settledAmount = purchaseTotal;
      changeAmount = Math.max(0, Number(expense.amount) - purchaseTotal);
    } else {
      if (changeAmount < 0) {
        return c.json({ error: 'お釣りは0以上で入力してください' }, 400);
      }
      if (changeAmount > Number(expense.amount)) {
        return c.json({ error: 'お釣りが支出金額を超えています' }, 400);
      }
      settledAmount = Number(expense.amount) - changeAmount;
    }
    const settlerName = user.user_metadata?.name || 'ユーザー';

    // レシート画像のアップロード
    const uploadErrors: string[] = [];
    for (const receipt of receiptFiles) {
      try {
        const ext = receipt.name.split('.').pop() || 'jpg';
        const fileName = `${organizationId}/${expenseId}/${crypto.randomUUID()}.${ext}`;
        const arrayBuffer = await receipt.file.arrayBuffer();
        const fileBuffer = new Uint8Array(arrayBuffer);

        const uploadContentType = receipt.type || 'image/jpeg';

        const { error: uploadError } = await supabase.storage
          .from('receipts')
          .upload(fileName, fileBuffer, {
            cacheControl: '3600',
            upsert: false,
            contentType: uploadContentType,
          });

        if (uploadError) {
          console.error('Receipt upload error:', uploadError);
          uploadErrors.push(`${receipt.name}: ${uploadError.message}`);
          continue;
        }

        // expense_receipts テーブルに記録
        await supabase.from('expense_receipts').insert({
          expense_id: expenseId,
          organization_id: organizationId,
          file_name: receipt.name,
          file_path: fileName,
          file_size: receipt.file.size || 0,
          uploaded_by: user.id,
          uploaded_by_name: settlerName,
        });
      } catch (fileError) {
        console.error('Receipt file processing error:', fileError);
        uploadErrors.push(`${receipt.name}: ファイル処理エラー`);
      }
    }

    // 支出伺いを「決算承認待ち」に更新（決算報告を提出。承認はまだ）
    // 別の管理者・会計が承認して初めて settled に反映される
    const { data: settledRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settlement_review',
        change_amount: changeAmount,
        settled_amount: settledAmount,
        settled_by: user.id,
        settled_by_name: settlerName,
        settled_at: new Date().toISOString(),
        // 前回の承認情報をクリア（差し戻し後の再決算に備える）
        settlement_approved_by: null,
        settlement_approved_by_name: null,
        settlement_approved_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId)
      // 取得後に再提出（承認待ちへ戻る）などで状態や内容が変わっていたら決算承認待ちにしない（再承認を飛ばさせない。
      // 再提出→再承認を挟むと状態は同じでも内容が変わっているので版番号も確認する）
      .eq('status', 'settlement_pending')
      .eq('revision', Number(expense.revision ?? 0))
      .select('id');

    if (updateError) throw updateError;
    if (!settledRows || settledRows.length === 0) {
      return c.json({ error: '支出伺いの状態が変わったため決算終了できませんでした。画面を更新してから再度お試しください', code: 'EXPENSE_CHANGED' }, 409);
    }

    // 会計・管理者（決算者本人以外）に承認依頼通知
    await notifyAccountants(
      supabase, organizationId, 'expense_settlement_review',
      '決算の承認をお願いします',
      `支出伺い「${expense.title}」の決算報告が${settlerName}によって提出されました。承認をお願いします。決算額: ¥${settledAmount.toLocaleString()}`,
      user.id, settlerName, expense.id, 'accounting',
    );
    await notifyAdmins(
      supabase, organizationId, 'expense_settlement_review',
      '決算の承認をお願いします',
      `支出伺い「${expense.title}」の決算報告が${settlerName}によって提出されました。承認をお願いします。決算額: ¥${settledAmount.toLocaleString()}`,
      user.id, settlerName, expense.id, 'accounting',
    );

    return c.json({ success: true });
  } catch (error) {
    console.error('Expense settle error:', error);
    return c.json({ error: '決算処理に失敗しました' }, 500);
  }
});

// 決算承認 — 決算報告を承認して「決算済み」に反映（決算者本人は承認不可）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/settlement-approve', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '決算の承認は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'settlement_review')
      .single();

    if (!expense) {
      return c.json({ error: '決算承認待ちの支出伺いが見つかりません' }, 400);
    }

    // 決算報告をした本人は承認できない
    if (expense.settled_by === user.id) {
      return c.json({ error: '自分が行った決算は承認できません。別の管理者・会計担当が承認する必要があります。' }, 403);
    }

    const approverName = user.user_metadata?.name || 'ユーザー';
    const settledAmount = Number(expense.settled_amount ?? expense.amount);

    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settled',
        settlement_approved_by: user.id,
        settlement_approved_by_name: approverName,
        settlement_approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    // 作成者・決算者に決算完了通知
    await createNotification(
      supabase, expense.created_by, organizationId, 'expense_settled',
      '支出伺いの決算が承認されました',
      `支出伺い「${expense.title}」の決算が${approverName}によって承認され、決算済みになりました。決算額: ¥${settledAmount.toLocaleString()}`,
      user.id, approverName, expense.id, 'accounting',
    );
    if (expense.settled_by && expense.settled_by !== expense.created_by) {
      await createNotification(
        supabase, expense.settled_by, organizationId, 'expense_settled',
        '決算が承認されました',
        `あなたが行った支出伺い「${expense.title}」の決算が${approverName}によって承認されました。決算額: ¥${settledAmount.toLocaleString()}`,
        user.id, approverName, expense.id, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Settlement approve error:', error);
    return c.json({ error: '決算承認処理に失敗しました' }, 500);
  }
});

// 決算却下 — 決算報告を取り消して「決算待ち」に戻す（再度決算が必要・決算者本人は却下不可）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/settlement-reject', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '決算の却下は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'settlement_review')
      .single();

    if (!expense) {
      return c.json({ error: '決算承認待ちの支出伺いが見つかりません' }, 400);
    }

    // 決算報告をした本人は却下できない
    if (expense.settled_by === user.id) {
      return c.json({ error: '自分が行った決算は却下できません。別の管理者・会計担当が確認する必要があります。' }, 403);
    }

    const approverName = user.user_metadata?.name || 'ユーザー';
    const settlerId = expense.settled_by;

    // 決算情報を取り消して「決算待ち」に戻す
    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settlement_pending',
        change_amount: 0,
        settled_amount: null,
        settled_by: null,
        settled_by_name: null,
        settled_at: null,
        settlement_approved_by: null,
        settlement_approved_by_name: null,
        settlement_approved_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    // 決算者に差し戻し通知
    if (settlerId) {
      await createNotification(
        supabase, settlerId, organizationId, 'expense_settlement_rejected',
        '決算が差し戻されました',
        `支出伺い「${expense.title}」の決算が${approverName}によって取り消されました。もう一度決算を行ってください。`,
        user.id, approverName, expense.id, 'accounting',
      );
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Settlement reject error:', error);
    return c.json({ error: '決算却下処理に失敗しました' }, 500);
  }
});

// 14c. POST /accounting/:organizationId/expenses/:expenseId/purchases — 途中決算（買い出し1回分）を記録
//   使った金額 + 領収書(任意・複数可)を登録。会計・管理者・作成者が、決算待ち(settlement_pending)の間に追加できる。
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/purchases', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

  const { data: membership } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', user.id).eq('organization_id', organizationId).single();
  if (!membership) return c.json({ error: '権限がありません' }, 403);

  try {
    const { data: expense } = await supabase
      .from('expense_requests').select('id, status, created_by')
      .eq('id', expenseId).eq('organization_id', organizationId).single();
    if (!expense) return c.json({ error: '支出伺いが見つかりません' }, 404);

    if (membership.role !== 'accountant' && membership.role !== 'admin' && expense.created_by !== user.id) {
      return c.json({ error: '買い出しの記録は会計担当・管理者・作成者のみが行えます' }, 403);
    }
    if (expense.status !== 'settlement_pending') {
      return c.json({ error: '買い出しの記録は決算待ちの支出伺いのみで行えます' }, 400);
    }

    const contentType = c.req.header('Content-Type') || '';
    if (!contentType.includes('multipart')) {
      return c.json({ error: 'フォームデータが必要です' }, 400);
    }
    const formData = await c.req.formData();
    const amountRaw = formData.get('amount');
    // note カラムには「購入場所」を保存する（必須）
    const note = ((formData.get('note') as string) || '').trim() || null;
    // 備考（任意メモ）
    const memo = ((formData.get('memo') as string) || '').trim() || null;
    const amount = Number(amountRaw);
    if (amountRaw === null || isNaN(amount) || amount < 0) {
      return c.json({ error: '使った金額を正しく入力してください' }, 400);
    }
    if (!note) {
      return c.json({ error: '購入場所を入力してください' }, 400);
    }

    const userName = user.user_metadata?.name || 'ユーザー';
    const { data: purchase, error: insertError } = await supabase
      .from('expense_purchases')
      .insert({ expense_id: expenseId, organization_id: organizationId, amount, note, memo, created_by: user.id, created_by_name: userName })
      .select().single();
    if (insertError || !purchase) throw insertError || new Error('purchase insert failed');

    // 領収書（任意・複数可）をこの買い出し回に紐付けてアップロード
    for (const [key, value] of formData.entries()) {
      if (key === 'receipts' && typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
        const file = value as any;
        if ((file.size || 0) <= 0) continue;
        const fileName0 = file.name || `receipt_${Date.now()}.jpg`;
        const ext = fileName0.split('.').pop() || 'jpg';
        const path = `${organizationId}/${expenseId}/${crypto.randomUUID()}.${ext}`;
        const arrayBuffer = await file.arrayBuffer();
        const { error: upErr } = await supabase.storage.from('receipts').upload(path, new Uint8Array(arrayBuffer), { cacheControl: '3600', upsert: false, contentType: file.type || 'image/jpeg' });
        if (upErr) { console.error('purchase receipt upload error:', upErr); continue; }
        await supabase.from('expense_receipts').insert({
          expense_id: expenseId, organization_id: organizationId, purchase_id: purchase.id,
          file_name: fileName0, file_path: path, file_size: file.size || 0, uploaded_by: user.id, uploaded_by_name: userName,
        });
      }
    }

    return c.json({ success: true, purchase: { ...purchase, amount: Number(purchase.amount) } });
  } catch (error) {
    console.error('Purchase create error:', error);
    return c.json({ error: '買い出しの記録に失敗しました' }, 500);
  }
});

// 14d. DELETE /accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId — 買い出し記録を削除
app.delete('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const purchaseId = c.req.param('purchaseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

  const { data: membership } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', user.id).eq('organization_id', organizationId).single();
  if (!membership) return c.json({ error: '権限がありません' }, 403);

  try {
    const { data: purchase } = await supabase
      .from('expense_purchases').select('id, created_by')
      .eq('id', purchaseId).eq('expense_id', expenseId).eq('organization_id', organizationId).single();
    if (!purchase) return c.json({ error: '買い出し記録が見つかりません' }, 404);
    if (membership.role !== 'accountant' && membership.role !== 'admin' && purchase.created_by !== user.id) {
      return c.json({ error: '削除は会計担当・管理者・記録者のみが行えます' }, 403);
    }

    const { data: recs } = await supabase.from('expense_receipts').select('file_path').eq('purchase_id', purchaseId);
    const paths = (recs || []).map((r: any) => r.file_path).filter(Boolean);
    if (paths.length > 0) {
      try { await supabase.storage.from('receipts').remove(paths); } catch (e) { console.error('receipt storage remove error:', e); }
    }
    await supabase.from('expense_receipts').delete().eq('purchase_id', purchaseId);
    await supabase.from('expense_purchases').delete().eq('id', purchaseId);

    return c.json({ success: true });
  } catch (error) {
    console.error('Purchase delete error:', error);
    return c.json({ error: '買い出し記録の削除に失敗しました' }, 500);
  }
});

// 買い出し記録の領収書を編集できるか: 管理者、その買い出しを記録した人（途中決算者）、決算終了を行った人（settled_by）
const canEditPurchaseReceipts = (role: string, userId: string, purchase: any, expense: any) =>
  role === 'admin' || purchase.created_by === userId || (expense.settled_by && expense.settled_by === userId);

// 14e. POST /accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId/receipts — 買い出し記録に領収書を追加
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId/receipts', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const purchaseId = c.req.param('purchaseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

  const { data: membership } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', user.id).eq('organization_id', organizationId).single();
  if (!membership) return c.json({ error: '権限がありません' }, 403);

  try {
    const { data: expense } = await supabase
      .from('expense_requests').select('id, settled_by')
      .eq('id', expenseId).eq('organization_id', organizationId).single();
    if (!expense) return c.json({ error: '支出伺いが見つかりません' }, 404);
    const { data: purchase } = await supabase
      .from('expense_purchases').select('id, created_by')
      .eq('id', purchaseId).eq('expense_id', expenseId).eq('organization_id', organizationId).single();
    if (!purchase) return c.json({ error: '買い出し記録が見つかりません' }, 404);
    if (!canEditPurchaseReceipts(membership.role, user.id, purchase, expense)) {
      return c.json({ error: '領収書の編集は決算を行った人または管理者のみが行えます' }, 403);
    }

    const contentType = c.req.header('Content-Type') || '';
    if (!contentType.includes('multipart')) {
      return c.json({ error: '領収書ファイルが必要です' }, 400);
    }
    const formData = await c.req.formData();
    const userName = user.user_metadata?.name || 'ユーザー';
    let uploaded = 0;
    const uploadErrors: string[] = [];
    for (const [key, value] of formData.entries()) {
      if (key === 'receipts' && typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
        const file = value as any;
        if ((file.size || 0) <= 0) continue;
        const fileName0 = file.name || `receipt_${Date.now()}.jpg`;
        const ext = fileName0.split('.').pop() || 'jpg';
        const path = `${organizationId}/${expenseId}/${crypto.randomUUID()}.${ext}`;
        try {
          const arrayBuffer = await file.arrayBuffer();
          const { error: upErr } = await supabase.storage.from('receipts').upload(path, new Uint8Array(arrayBuffer), { cacheControl: '3600', upsert: false, contentType: file.type || 'image/jpeg' });
          if (upErr) { console.error('purchase receipt upload error:', upErr); uploadErrors.push(`${fileName0}: ${upErr.message}`); continue; }
          await supabase.from('expense_receipts').insert({
            expense_id: expenseId, organization_id: organizationId, purchase_id: purchaseId,
            file_name: fileName0, file_path: path, file_size: file.size || 0, uploaded_by: user.id, uploaded_by_name: userName,
          });
          uploaded++;
        } catch (fileError) {
          console.error('purchase receipt processing error:', fileError);
          uploadErrors.push(`${fileName0}: ファイル処理エラー`);
        }
      }
    }
    if (uploaded === 0) {
      return c.json({ error: uploadErrors.length > 0 ? '領収書のアップロードに失敗しました' : '領収書ファイルが選択されていません', details: uploadErrors }, uploadErrors.length > 0 ? 500 : 400);
    }
    return c.json({ success: true, uploaded, errors: uploadErrors });
  } catch (error) {
    console.error('Purchase receipt add error:', error);
    return c.json({ error: '領収書の追加に失敗しました' }, 500);
  }
});

// 14f. DELETE /accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId/receipts/:receiptId — 買い出し記録の領収書を削除
app.delete('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/purchases/:purchaseId/receipts/:receiptId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const purchaseId = c.req.param('purchaseId');
  const receiptId = c.req.param('receiptId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

  const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

  const { data: membership } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', user.id).eq('organization_id', organizationId).single();
  if (!membership) return c.json({ error: '権限がありません' }, 403);

  try {
    const { data: expense } = await supabase
      .from('expense_requests').select('id, settled_by')
      .eq('id', expenseId).eq('organization_id', organizationId).single();
    if (!expense) return c.json({ error: '支出伺いが見つかりません' }, 404);
    const { data: purchase } = await supabase
      .from('expense_purchases').select('id, created_by')
      .eq('id', purchaseId).eq('expense_id', expenseId).eq('organization_id', organizationId).single();
    if (!purchase) return c.json({ error: '買い出し記録が見つかりません' }, 404);
    if (!canEditPurchaseReceipts(membership.role, user.id, purchase, expense)) {
      return c.json({ error: '領収書の編集は決算を行った人または管理者のみが行えます' }, 403);
    }

    const { data: receipt } = await supabase
      .from('expense_receipts').select('id, file_path')
      .eq('id', receiptId).eq('expense_id', expenseId).eq('purchase_id', purchaseId).eq('organization_id', organizationId).single();
    if (!receipt) return c.json({ error: '領収書が見つかりません' }, 404);

    if (receipt.file_path) {
      const { error: storageError } = await supabase.storage.from('receipts').remove([receipt.file_path]);
      if (storageError) console.error('Purchase receipt storage delete error:', storageError);
    }
    const { error: deleteError } = await supabase.from('expense_receipts').delete().eq('id', receiptId);
    if (deleteError) throw deleteError;

    return c.json({ success: true });
  } catch (error) {
    console.error('Purchase receipt delete error:', error);
    return c.json({ error: '領収書の削除に失敗しました' }, 500);
  }
});

// 14b. POST /accounting/:organizationId/expenses/:expenseId/workflow-stage — 業務フロー段階の更新（会計・管理者）
//   大学への提出〜入金〜決算報告の進捗（印刷待ち→押印待ち→押印済み→提出済み→受取済み→決算報告提出済み）を管理する。
//   承認/決算の status とは独立だが、最終段階「決算報告提出済み(report_submitted)」だけは決算済み(settled)の時のみ設定できる。
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/workflow-stage', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership || (membership.role !== 'accountant' && membership.role !== 'admin')) {
    return c.json({ error: '業務フローの更新は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const { stage } = await c.req.json();
    const validStages = ['awaiting_print', 'awaiting_seal', 'sealed', 'submitted', 'received', 'report_submitted'];
    if (stage !== null && stage !== undefined && !validStages.includes(stage)) {
      return c.json({ error: '無効な業務フローの段階です' }, 400);
    }

    const { data: expense } = await supabase
      .from('expense_requests')
      .select('id, status')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    // 決算報告提出済みは決算承認後（決算済み）にだけ設定できる
    if (stage === 'report_submitted' && expense.status !== 'settled') {
      return c.json({ error: '「決算報告提出済み」は決算承認後（決算済み）の支出伺いにのみ設定できます' }, 400);
    }

    const updaterName = user.user_metadata?.name || 'ユーザー';
    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        workflow_stage: stage ?? null,
        workflow_updated_at: new Date().toISOString(),
        workflow_updated_by_name: updaterName,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    return c.json({ success: true, workflow_stage: stage ?? null });
  } catch (error) {
    console.error('Workflow stage update error:', error);
    return c.json({ error: '業務フローの更新に失敗しました' }, 500);
  }
});

// 15. GET /accounting/:organizationId/expenses/:expenseId/receipts — 領収書一覧
app.get('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/receipts', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const { data: receipts, error } = await supabase
      .from('expense_receipts')
      .select('*')
      .eq('expense_id', expenseId)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    // 各領収書にsigned URLを付与
    const receiptsWithUrls = await Promise.all((receipts || []).map(async (receipt: any) => {
      const { data: signedUrlData } = await supabase.storage
        .from('receipts')
        .createSignedUrl(receipt.file_path, 3600);

      return {
        ...receipt,
        url: signedUrlData?.signedUrl || null,
      };
    }));

    return c.json({ receipts: receiptsWithUrls });
  } catch (error) {
    console.error('Receipts fetch error:', error);
    return c.json({ error: '領収書の取得に失敗しました' }, 500);
  }
});

// 16. POST /accounting/:organizationId/expenses/:expenseId/receipts — 領収書追加（会計のみ）
app.post('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/receipts', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    // 支出伺いの存在確認
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('id, title, status, created_by')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    // 権限チェック: 管理者、会計担当、または作成者
    if (membership.role !== 'accountant' && membership.role !== 'admin' && expense.created_by !== user.id) {
      return c.json({ error: '領収書の追加は会計担当、管理者、または作成者のみが行えます' }, 403);
    }

    const contentType = c.req.header('Content-Type') || '';
    if (!contentType.includes('multipart/form-data') && !contentType.includes('multipart')) {
      return c.json({ error: '領収書ファイルが必要です' }, 400);
    }

    const formData = await c.req.formData();
    const receiptFiles: { file: any; name: string; type: string }[] = [];

    for (const [key, value] of formData.entries()) {
      if (key === 'receipts' && typeof value === 'object' && value !== null && 'arrayBuffer' in value) {
        const file = value as any;
        const fileSize = file.size || 0;
        if (fileSize > 0) {
          const fileName = file.name || `receipt_${Date.now()}.jpg`;
          const fileType = file.type || 'image/jpeg';
          receiptFiles.push({ file, name: fileName, type: fileType });
        }
      }
    }

    if (receiptFiles.length === 0) {
      return c.json({ error: '領収書ファイルが選択されていません' }, 400);
    }

    const uploaderName = user.user_metadata?.name || 'ユーザー';
    const uploadedReceipts: any[] = [];
    const uploadErrors: string[] = [];

    for (const receipt of receiptFiles) {
      try {
        const ext = receipt.name.split('.').pop() || 'jpg';
        const fileName = `${organizationId}/${expenseId}/${crypto.randomUUID()}.${ext}`;
        const arrayBuffer = await receipt.file.arrayBuffer();
        const fileBuffer = new Uint8Array(arrayBuffer);

        const uploadContentType = receipt.type || 'image/jpeg';

        const { error: uploadError } = await supabase.storage
          .from('receipts')
          .upload(fileName, fileBuffer, {
            cacheControl: '3600',
            upsert: false,
            contentType: uploadContentType,
          });

        if (uploadError) {
          console.error('Receipt upload error:', uploadError);
          uploadErrors.push(`${receipt.name}: ${uploadError.message}`);
          continue;
        }

        const { data: insertedReceipt } = await supabase.from('expense_receipts').insert({
          expense_id: expenseId,
          organization_id: organizationId,
          file_name: receipt.name,
          file_path: fileName,
          file_size: receipt.file.size || 0,
          uploaded_by: user.id,
          uploaded_by_name: uploaderName,
        }).select().single();

        if (insertedReceipt) {
          const { data: signedUrlData } = await supabase.storage
            .from('receipts')
            .createSignedUrl(fileName, 3600);

          uploadedReceipts.push({
            ...insertedReceipt,
            url: signedUrlData?.signedUrl || null,
          });
        }
      } catch (fileError) {
        console.error('Receipt file processing error:', fileError);
        uploadErrors.push(`${receipt.name}: ファイル処理エラー`);
      }
    }

    if (uploadedReceipts.length === 0) {
      return c.json({ error: '領収書のアップロードに失敗しました', details: uploadErrors }, 500);
    }

    return c.json({ success: true, receipts: uploadedReceipts, errors: uploadErrors });
  } catch (error) {
    console.error('Receipt add error:', error);
    return c.json({ error: '領収書の追加に失敗しました' }, 500);
  }
});

// 17. DELETE /accounting/:organizationId/expenses/:expenseId/receipts/:receiptId — 領収書削除（会計のみ）
app.delete('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/receipts/:receiptId', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const receiptId = c.req.param('receiptId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    // 支出伺い取得（作成者チェック用）
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('created_by')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!expense) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    // 権限チェック: 管理者、会計担当、または作成者
    if (membership.role !== 'accountant' && membership.role !== 'admin' && expense.created_by !== user.id) {
      return c.json({ error: '領収書の削除は会計担当、管理者、または作成者のみが行えます' }, 403);
    }

    // 領収書レコード取得
    const { data: receipt } = await supabase
      .from('expense_receipts')
      .select('*')
      .eq('id', receiptId)
      .eq('expense_id', expenseId)
      .eq('organization_id', organizationId)
      .single();

    if (!receipt) {
      return c.json({ error: '領収書が見つかりません' }, 404);
    }

    // Storageからファイルを削除
    const { error: storageError } = await supabase.storage
      .from('receipts')
      .remove([receipt.file_path]);

    if (storageError) {
      console.error('Receipt storage delete error:', storageError);
    }

    // DBレコードを削除
    const { error: deleteError } = await supabase
      .from('expense_receipts')
      .delete()
      .eq('id', receiptId);

    if (deleteError) throw deleteError;

    return c.json({ success: true });
  } catch (error) {
    console.error('Receipt delete error:', error);
    return c.json({ error: '領収書の削除に失敗しました' }, 500);
  }
});

// 18. PATCH /accounting/:organizationId/expenses/:expenseId/settle — 決算内容修正（お釣り変更）
app.patch('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/settle', async (c) => {
  const organizationId = c.req.param('organizationId');
  const expenseId = c.req.param('expenseId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];

  if (!accessToken) {
    return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) {
    return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();

  if (!membership) {
    return c.json({ error: '権限がありません' }, 403);
  }

  try {
    const body = await c.req.json();
    const changeAmount = Number(body.changeAmount ?? 0);

    // 支出伺い取得
    const { data: expense } = await supabase
      .from('expense_requests')
      .select('*')
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .eq('status', 'settled')
      .single();

    if (!expense) {
      return c.json({ error: '決算済みの支出伺いが見つかりません' }, 400);
    }

    // 権限チェック: 管理者、会計担当、または作成者
    if (membership.role !== 'accountant' && membership.role !== 'admin' && expense.created_by !== user.id) {
      return c.json({ error: '決算内容の修正は会計担当、管理者、または作成者のみが行えます' }, 403);
    }

    if (changeAmount < 0) {
      return c.json({ error: 'お釣りは0以上で入力してください' }, 400);
    }

    if (changeAmount > Number(expense.amount)) {
      return c.json({ error: 'お釣りが支出金額を超えています' }, 400);
    }

    const settledAmount = Number(expense.amount) - changeAmount;

    const { error: updateError } = await supabase
      .from('expense_requests')
      .update({
        change_amount: changeAmount,
        settled_amount: settledAmount,
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId);

    if (updateError) throw updateError;

    return c.json({ success: true, settledAmount });
  } catch (error) {
    console.error('Settle update error:', error);
    return c.json({ error: '決算内容の修正に失敗しました' }, 500);
  }
});

// ==============================
// 収入報告（会計記入様式２（収入））
// ==============================
//   協賛金・企画売上などの収入を「収入報告書」1 枚単位で登録する（migration 036: income_reports）。
//   登録はメンバー全員。入金確認・確認の取り消しは会計担当・管理者。
//   編集・削除は会計担当・管理者はいつでも、登録者本人は入金確認前だけ。
//   入金確認済みの報告を編集すると入金確認待ちに戻す（確認した内容と変わってしまうため）。
//   入金確認と編集の保存は画面で見ていた版（expectedRevision）を条件にし、違えば 409 (INCOME_CHANGED)。
//   ⚠️ income_reports は migration 036 で作成。Edge デプロイより前に適用すること。
const INCOME_CATEGORIES = ['sales', 'sponsorship', 'other'];
const INCOME_METHODS = ['cash', 'transfer', 'other'];
const INCOME_ATTACHMENTS = ['receipt_copy', 'transfer_statement', 'change_sheet', 'other'];
const INCOME_MAX_ITEMS = 100;
const INCOME_MAX_AMOUNT = 100_000_000;
const INCOME_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const INCOME_CHANGED_ERROR = {
  error: '収入報告の内容または状態が変わりました。画面を更新して最新の内容を確認してから、もう一度操作してください',
  code: 'INCOME_CHANGED',
};

// 'YYYY-MM-DD' として実在する日付か
function isValidIncomeDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// 登録・編集の body を検証し、income_reports に書き込む形にする。不備があれば { error } を返す
function parseIncomeReportBody(body: any): { error: string } | { value: Record<string, unknown> & { department: string; total_amount: number } } {
  const department = String(body?.department ?? '').trim();
  if (!department) return { error: '部門（担当）を入力してください' };
  if (department.length > 50) return { error: '部門（担当）は50文字以内で入力してください' };

  const reportDate = String(body?.reportDate ?? '');
  if (!isValidIncomeDate(reportDate)) return { error: '記入日を正しく入力してください' };

  const rawItems = body?.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) return { error: '収入明細を1件以上入力してください' };
  if (rawItems.length > INCOME_MAX_ITEMS) return { error: `収入明細は${INCOME_MAX_ITEMS}件までです` };

  const items: { date: string; category: string; source: string; method: string; amount: number; note: string }[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const row = `収入明細の${i + 1}行目`;
    const date = String(it.date ?? '');
    if (!isValidIncomeDate(date)) return { error: `${row}の入金日を入力してください` };
    const category = String(it.category ?? '');
    if (!INCOME_CATEGORIES.includes(category)) return { error: `${row}の区分を選んでください` };
    const source = String(it.source ?? '').trim();
    if (!source) return { error: `${row}の内容・入金元を入力してください` };
    if (source.length > 100) return { error: `${row}の内容・入金元は100文字以内で入力してください` };
    const method = String(it.method ?? '');
    if (!INCOME_METHODS.includes(method)) return { error: `${row}の入金方法を選んでください` };
    const amount = Number(it.amount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > INCOME_MAX_AMOUNT) {
      return { error: `${row}の金額を正しく入力してください` };
    }
    const note = String(it.note ?? '').trim();
    if (note.length > 100) return { error: `${row}の備考は100文字以内で入力してください` };
    items.push({ date, category, source, method, amount, note });
  }

  // 添付書類は既知のキーだけ、様式の並び順で保存する。「その他」の内容はその他にチェックがある時だけ残す
  const attachments = Array.isArray(body?.attachments)
    ? INCOME_ATTACHMENTS.filter(key => body.attachments.includes(key))
    : [];
  const attachmentOther = String(body?.attachmentOther ?? '').trim();
  if (attachmentOther.length > 50) return { error: '添付書類の「その他」は50文字以内で入力してください' };
  const remarks = String(body?.remarks ?? '').trim();
  if (remarks.length > 1000) return { error: '特記事項は1000文字以内で入力してください' };

  return {
    value: {
      department,
      report_date: reportDate,
      items,
      total_amount: items.reduce((sum, it) => sum + it.amount, 0),
      attachments,
      attachment_other: attachments.includes('other') && attachmentOther ? attachmentOther : null,
      remarks: remarks || null,
    },
  };
}

// 応答の数値をそろえる（bigint の total_amount は文字列で返ることがある）
const normalizeIncomeReport = (r: any) => ({
  ...r,
  total_amount: Number(r.total_amount || 0),
  revision: Number(r.revision || 0),
  items: Array.isArray(r.items) ? r.items.map((it: any) => ({ ...it, amount: Number(it?.amount || 0) })) : [],
  attachments: Array.isArray(r.attachments) ? r.attachments : [],
});

// 収入ルート共通の認証と所属確認。失敗時は { response } を返す。
// 書き込み系（fresh = true）は本人の最新の名前を記録するため Auth サーバーに問い合わせる
async function authorizeIncomeRequest(c: any, fresh: boolean) {
  const organizationId = c.req.param('organizationId');
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) {
    return { response: c.json({ error: 'Unauthorized: トークンが必要です' }, 401) };
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );

  const { data: { user }, error: authError } = fresh
    ? await getAuthUserFresh(accessToken)
    : await supabase.auth.getUser(accessToken);
  if (authError || !user) {
    return { response: c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401) };
  }

  const { data: membership } = await supabase
    .from('organization_members')
    .select('role')
    .eq('user_id', user.id)
    .eq('organization_id', organizationId)
    .single();
  if (!membership) {
    return { response: c.json({ error: '権限がありません' }, 403) };
  }

  return {
    supabase,
    user,
    organizationId,
    // 入金確認・確認の取り消しと、入金確認後の編集・削除ができる人
    isManager: membership.role === 'admin' || membership.role === 'accountant',
  };
}

// 対象の収入報告を取得する（ID の形式が違う・別団体・存在しない場合は null）
async function fetchIncomeReport(supabase: any, organizationId: string, incomeId: string) {
  if (!INCOME_ID_RE.test(incomeId)) return null;
  const { data, error } = await supabase
    .from('income_reports')
    .select('*')
    .eq('id', incomeId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// 19. GET /accounting/:organizationId/incomes — 収入報告一覧（全メンバー）
app.get('/make-server-04680042/accounting/:organizationId/incomes', async (c) => {
  const auth = await authorizeIncomeRequest(c, false);
  if ('response' in auth) return auth.response;
  const { supabase, organizationId } = auth;

  try {
    // PostgREST は 1 回の応答を 1000 行で打ち切るので、ページングして全件取る
    const PAGE_SIZE = 1000;
    const rows: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('income_reports')
        .select('*')
        .eq('organization_id', organizationId)
        .order('report_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }

    return c.json({ incomes: rows.map(normalizeIncomeReport) });
  } catch (error) {
    console.error('Income reports fetch error:', error);
    return c.json({ error: '収入報告の取得に失敗しました' }, 500);
  }
});

// 20. POST /accounting/:organizationId/incomes — 収入報告の登録（全メンバー）
//   body: { department, reportDate, items: [{ date, category, source, method, amount, note }], attachments, attachmentOther, remarks }
app.post('/make-server-04680042/accounting/:organizationId/incomes', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId } = auth;

  try {
    const parsed = parseIncomeReportBody(await c.req.json().catch(() => null));
    if ('error' in parsed) {
      return c.json({ error: parsed.error }, 400);
    }

    const userName = user.user_metadata?.name || 'ユーザー';
    const { data: income, error } = await supabase
      .from('income_reports')
      .insert({
        organization_id: organizationId,
        ...parsed.value,
        status: 'pending',
        created_by: user.id,
        created_by_name: userName,
      })
      .select()
      .single();

    if (error) throw error;

    // 会計担当・管理者に入金確認を依頼（プッシュ通知あり）
    const message = `${userName}さんが収入報告（${parsed.value.department}・¥${parsed.value.total_amount.toLocaleString()}）を登録しました。入金を確認してください`;
    await notifyAccountants(
      supabase, organizationId, 'income_submitted',
      '収入報告の入金確認依頼', message,
      user.id, userName, income.id, 'accounting',
    );
    await notifyAdmins(
      supabase, organizationId, 'income_submitted',
      '収入報告の入金確認依頼', message,
      user.id, userName, income.id, 'accounting',
    );

    return c.json({ success: true, income: normalizeIncomeReport(income) });
  } catch (error) {
    console.error('Income report creation error:', error);
    return c.json({ error: '収入の登録に失敗しました' }, 500);
  }
});

// 21. PUT /accounting/:organizationId/incomes/:incomeId — 収入報告の編集（登録者本人は入金確認前のみ・会計担当・管理者）
//   body: 登録と同じ形 + expectedRevision（画面で見ていた版）。入金確認済みだった場合は入金確認待ちに戻る
app.put('/make-server-04680042/accounting/:organizationId/incomes/:incomeId', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId, isManager } = auth;
  const incomeId = c.req.param('incomeId');

  try {
    const body = await c.req.json().catch(() => null);
    const current = await fetchIncomeReport(supabase, organizationId, incomeId);
    if (!current) {
      return c.json({ error: '収入報告が見つかりません' }, 404);
    }

    const isOwner = current.created_by === user.id;
    if (!isManager && !(isOwner && current.status === 'pending')) {
      return c.json({
        error: isOwner
          ? '入金確認済みの収入報告は会計担当または管理者のみ編集できます'
          : '収入報告の編集は登録者本人・会計担当・管理者のみ行えます',
      }, 403);
    }

    if (!sameRevision(body?.expectedRevision, current.revision)) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    const parsed = parseIncomeReportBody(body);
    if ('error' in parsed) {
      return c.json({ error: parsed.error }, 400);
    }

    const currentRevision = Number(current.revision ?? 0);
    // 取得後に他の人が編集・入金確認していたら更新しない（0 行 → 409）
    const { data: updatedRows, error } = await supabase
      .from('income_reports')
      .update({
        ...parsed.value,
        status: 'pending',
        confirmed_by: null,
        confirmed_by_name: null,
        confirmed_at: null,
        revision: currentRevision + 1,
        updated_by_name: user.user_metadata?.name || 'ユーザー',
        updated_at: new Date().toISOString(),
      })
      .eq('id', incomeId)
      .eq('organization_id', organizationId)
      .eq('status', current.status)
      .eq('revision', currentRevision)
      .select();

    if (error) throw error;
    if (!updatedRows || updatedRows.length === 0) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    return c.json({ success: true, income: normalizeIncomeReport(updatedRows[0]) });
  } catch (error) {
    console.error('Income report update error:', error);
    return c.json({ error: '収入報告の更新に失敗しました' }, 500);
  }
});

// 22. DELETE /accounting/:organizationId/incomes/:incomeId — 収入報告の削除（登録者本人は入金確認前のみ・会計担当・管理者）
app.delete('/make-server-04680042/accounting/:organizationId/incomes/:incomeId', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId, isManager } = auth;
  const incomeId = c.req.param('incomeId');

  try {
    const current = await fetchIncomeReport(supabase, organizationId, incomeId);
    if (!current) {
      return c.json({ error: '収入報告が見つかりません' }, 404);
    }

    const isOwner = current.created_by === user.id;
    if (!isManager && !(isOwner && current.status === 'pending')) {
      return c.json({
        error: isOwner
          ? '入金確認済みの収入報告は会計担当または管理者のみ削除できます'
          : '収入報告の削除は登録者本人・会計担当・管理者のみ行えます',
      }, 403);
    }

    let query = supabase
      .from('income_reports')
      .delete()
      .eq('id', incomeId)
      .eq('organization_id', organizationId);
    // 本人の削除は、取得後に入金確認されていたら行わない
    if (!isManager) query = query.eq('status', 'pending');
    const { data: deletedRows, error } = await query.select('id');

    if (error) throw error;
    if (!deletedRows || deletedRows.length === 0) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Income report delete error:', error);
    return c.json({ error: '収入報告の削除に失敗しました' }, 500);
  }
});

// 23. POST /accounting/:organizationId/incomes/:incomeId/confirm — 入金確認（会計担当・管理者）
//   body: { expectedRevision }。確認した人が収入報告書の「入金確認者」になる
app.post('/make-server-04680042/accounting/:organizationId/incomes/:incomeId/confirm', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId, isManager } = auth;
  const incomeId = c.req.param('incomeId');

  if (!isManager) {
    return c.json({ error: '入金確認は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const body = await c.req.json().catch(() => null);
    const current = await fetchIncomeReport(supabase, organizationId, incomeId);
    if (!current) {
      return c.json({ error: '収入報告が見つかりません' }, 404);
    }
    // 確認者が見ていた内容から変わっていたら（編集・他の人の確認）確認しない
    if (current.status !== 'pending' || !sameRevision(body?.expectedRevision, current.revision)) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    const confirmerName = user.user_metadata?.name || 'ユーザー';
    const nowIso = new Date().toISOString();
    const { data: updatedRows, error } = await supabase
      .from('income_reports')
      .update({
        status: 'confirmed',
        confirmed_by: user.id,
        confirmed_by_name: confirmerName,
        confirmed_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', incomeId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .eq('revision', Number(current.revision ?? 0))
      .select();

    if (error) throw error;
    if (!updatedRows || updatedRows.length === 0) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    if (current.created_by !== user.id) {
      await createNotification(
        supabase, current.created_by, organizationId, 'income_confirmed',
        '収入の入金が確認されました',
        `収入報告（${current.department}・¥${Number(current.total_amount || 0).toLocaleString()}）の入金が${confirmerName}によって確認されました`,
        user.id, confirmerName, current.id, 'accounting',
      );
    }

    return c.json({ success: true, income: normalizeIncomeReport(updatedRows[0]) });
  } catch (error) {
    console.error('Income report confirm error:', error);
    return c.json({ error: '入金確認に失敗しました' }, 500);
  }
});

// 24. POST /accounting/:organizationId/incomes/:incomeId/unconfirm — 入金確認の取り消し（会計担当・管理者）
app.post('/make-server-04680042/accounting/:organizationId/incomes/:incomeId/unconfirm', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, organizationId, isManager } = auth;
  const incomeId = c.req.param('incomeId');

  if (!isManager) {
    return c.json({ error: '入金確認の取り消しは会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const current = await fetchIncomeReport(supabase, organizationId, incomeId);
    if (!current) {
      return c.json({ error: '収入報告が見つかりません' }, 404);
    }

    const { data: updatedRows, error } = await supabase
      .from('income_reports')
      .update({
        status: 'pending',
        confirmed_by: null,
        confirmed_by_name: null,
        confirmed_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', incomeId)
      .eq('organization_id', organizationId)
      .eq('status', 'confirmed')
      .select();

    if (error) throw error;
    if (!updatedRows || updatedRows.length === 0) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }

    return c.json({ success: true, income: normalizeIncomeReport(updatedRows[0]) });
  } catch (error) {
    console.error('Income report unconfirm error:', error);
    return c.json({ error: '入金確認の取り消しに失敗しました' }, 500);
  }
});

// ==============================
// チャットノート機能
// ==============================

// ノートKVキー生成（member/crossOrgは両ユーザーIDをソートして正規化）
function getNoteKvKey(organizationId: string, chatTargetType: string, chatTargetId: string, userId: string): string {
  if (chatTargetType === 'member' || chatTargetType === 'crossOrg') {
    const sortedIds = [userId, chatTargetId].sort();
    return `chat_notes:${organizationId}:${chatTargetType}:${sortedIds[0]}_${sortedIds[1]}`;
  }
  return `chat_notes:${organizationId}:${chatTargetType}:${chatTargetId}`;
}

// コメント一覧取得（ルート衝突回避のためノートCRUDより先に定義）
app.get("/make-server-04680042/chat-notes/:organizationId/comments/:noteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { noteId } = c.req.param();
    const comments = await kv.get(`chat_note_comments:${noteId}`) || [];

    return c.json({ success: true, comments });
  } catch (error) {
    console.error('Get note comments error:', error);
    return c.json({ error: 'コメント取得に失敗しました' }, 500);
  }
});

// コメント追加
app.post("/make-server-04680042/chat-notes/:organizationId/comments/:noteId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { organizationId, noteId } = c.req.param();
    const { content, chatTargetType, chatTargetId, noteTitle } = await c.req.json();

    if (!content?.trim()) return c.json({ error: 'コメント内容は必須です' }, 400);

    const newComment = {
      id: crypto.randomUUID(),
      note_id: noteId,
      user_id: user.id,
      user_name: user.user_metadata?.name || user.email,
      content: content.trim(),
      created_at: new Date().toISOString(),
    };

    const existing = await kv.get(`chat_note_comments:${noteId}`) || [];
    await kv.set(`chat_note_comments:${noteId}`, [...existing, newComment]);

    // コメント通知をチャットに送信
    if (chatTargetType && chatTargetId) {
      try {
        const noteShareContent = JSON.stringify({
          noteId: noteId,
          noteTitle: noteTitle || '',
          commenterName: newComment.user_name,
          commentContent: content.trim(),
          actionType: 'comment',
        });

        console.log('Comment notification: type=', chatTargetType, 'targetId=', chatTargetId);
        const commenterName = newComment.user_name;
        if (chatTargetType === 'member') {
          const { error: msgError } = await supabase.from('chat_messages').insert({
            organization_id: organizationId,
            sender_id: user.id,
            receiver_id: chatTargetId,
            message_type: 'note_share',
            content: noteShareContent,
            is_read: false,
          });
          if (msgError) console.error('Comment chat_messages insert error:', msgError);
          // プッシュ通知
          await createNotification(
            supabase,
            chatTargetId,
            organizationId,
            'chat_message',
            `${commenterName}さんがノートにコメント`,
            `「${noteTitle || ''}」: ${content.trim().substring(0, 50)}`,
            user.id,
            commenterName,
            noteId,
            `chat:member:${user.id}:note:${noteId}`
          );
        } else if (chatTargetType === 'group') {
          const { error: msgError } = await supabase.from('chat_group_messages').insert({
            group_id: chatTargetId,
            sender_id: user.id,
            message_type: 'note_share',
            content: noteShareContent,
          });
          if (msgError) console.error('Comment chat_group_messages insert error:', msgError);
          // プッシュ通知: グループメンバーへ
          const { data: groupData } = await supabase
            .from('chat_groups')
            .select('member_ids')
            .eq('id', chatTargetId)
            .single();
          if (groupData?.member_ids) {
            for (const memberId of groupData.member_ids) {
              if (memberId !== user.id) {
                await createNotification(
                  supabase,
                  memberId,
                  organizationId,
                  'chat_message',
                  `${commenterName}さんがノートにコメント`,
                  `「${noteTitle || ''}」: ${content.trim().substring(0, 50)}`,
                  user.id,
                  commenterName,
                  noteId,
                  `chat:group:${chatTargetId}:note:${noteId}`
                );
              }
            }
          }
        } else if (chatTargetType === 'crossOrg') {
          const chatKey = [user.id, chatTargetId].sort().join(':');
          const messagesKey = `cross_org_chat:${chatKey}:messages`;
          const chatMessages = await kv.get(messagesKey) || [];
          chatMessages.push({
            id: crypto.randomUUID(),
            senderId: user.id,
            senderName: user.user_metadata?.name || user.email,
            receiverId: chatTargetId,
            content: noteShareContent,
            type: 'note_share',
            timestamp: new Date().toISOString(),
            isRead: false,
          });
          await kv.set(messagesKey, chatMessages);
        }
      } catch (notifyError) {
        console.error('Comment notification error:', notifyError);
      }
    }

    return c.json({ success: true, comment: newComment });
  } catch (error) {
    console.error('Create note comment error:', error);
    return c.json({ error: 'コメント追加に失敗しました' }, 500);
  }
});

// コメント削除
app.delete("/make-server-04680042/chat-notes/:organizationId/comments/:noteId/:commentId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { noteId, commentId } = c.req.param();
    const comments = await kv.get(`chat_note_comments:${noteId}`) || [];
    const comment = comments.find((c: any) => c.id === commentId);

    if (!comment) return c.json({ error: 'コメントが見つかりません' }, 404);
    if (comment.user_id !== user.id) return c.json({ error: '削除権限がありません' }, 403);

    const updated = comments.filter((c: any) => c.id !== commentId);
    await kv.set(`chat_note_comments:${noteId}`, updated);

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete note comment error:', error);
    return c.json({ error: 'コメント削除に失敗しました' }, 500);
  }
});

// ノート一覧取得
app.get("/make-server-04680042/chat-notes/:organizationId/:chatTargetType/:chatTargetId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { organizationId, chatTargetType, chatTargetId } = c.req.param();
    const kvKey = getNoteKvKey(organizationId, chatTargetType, chatTargetId, user.id);
    const notes = await kv.get(kvKey) || [];

    // 署名付きURLを再生成（期限切れ対策）
    for (const note of notes) {
      if (note.filePath) {
        const { data: signedUrl } = await supabase.storage.from('chat-files').createSignedUrl(note.filePath, 60 * 60 * 24 * 7);
        if (signedUrl) note.fileUrl = signedUrl.signedUrl;
      }
    }

    return c.json({ success: true, notes });
  } catch (error) {
    console.error('Get chat notes error:', error);
    return c.json({ error: 'ノート取得に失敗しました' }, 500);
  }
});

// ノート作成
app.post("/make-server-04680042/chat-notes/:organizationId/:chatTargetType/:chatTargetId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { organizationId, chatTargetType, chatTargetId } = c.req.param();
    const contentType = c.req.header('Content-Type') || '';

    let title = '', description = '', content = '';
    let filePath = '', fileName = '', fileUrl = '', fileSize = 0;

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      title = (formData.get('title') as string) || '';
      description = (formData.get('description') as string) || '';
      content = (formData.get('content') as string) || '';
      const file = formData.get('file') as File | null;

      if (file) {
        const fileExt = file.name.split('.').pop();
        const timestamp = Date.now();
        const path = `${organizationId}/notes/${user.id}/${timestamp}.${fileExt}`;
        const arrayBuffer = await file.arrayBuffer();
        const { error: uploadError } = await supabase.storage.from('chat-files').upload(path, arrayBuffer, { contentType: file.type });
        if (uploadError) {
          console.error('Note file upload error:', uploadError);
          return c.json({ error: 'ファイルのアップロードに失敗しました' }, 500);
        }
        const { data: signedUrl } = await supabase.storage.from('chat-files').createSignedUrl(path, 60 * 60 * 24 * 7);
        filePath = path;
        fileName = file.name;
        fileUrl = signedUrl?.signedUrl || '';
        fileSize = file.size;
      }
    } else {
      const body = await c.req.json();
      title = body.title || '';
      description = body.description || '';
      content = body.content || '';
    }

    if (!title.trim()) return c.json({ error: 'タイトルは必須です' }, 400);

    const newNote: any = {
      id: crypto.randomUUID(),
      title: title.trim(),
      description: description.trim(),
      content: content.trim(),
      created_by: user.id,
      created_by_name: user.user_metadata?.name || user.email,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    if (filePath) {
      newNote.filePath = filePath;
      newNote.fileName = fileName;
      newNote.fileUrl = fileUrl;
      newNote.fileSize = fileSize;
    }

    const kvKey = getNoteKvKey(organizationId, chatTargetType, chatTargetId, user.id);
    const existing = await kv.get(kvKey) || [];
    await kv.set(kvKey, [newNote, ...existing]);

    // ノート作成通知をチャットに送信
    try {
      const noteShareContent = JSON.stringify({
        noteId: newNote.id,
        noteTitle: newNote.title,
        noteDescription: newNote.description,
        creatorName: newNote.created_by_name,
        actionType: 'create',
      });

      console.log('Note share notification: type=', chatTargetType, 'targetId=', chatTargetId);
      if (chatTargetType === 'member') {
        const { error: msgError } = await supabase.from('chat_messages').insert({
          organization_id: organizationId,
          sender_id: user.id,
          receiver_id: chatTargetId,
          message_type: 'note_share',
          content: noteShareContent,
          is_read: false,
        });
        if (msgError) console.error('Note share chat_messages insert error:', msgError);
        // プッシュ通知: 相手メンバーへ
        await createNotification(
          supabase,
          chatTargetId,
          organizationId,
          'chat_message',
          `${newNote.created_by_name}さんがノートを作成`,
          newNote.title,
          user.id,
          newNote.created_by_name,
          newNote.id,
          `chat:member:${user.id}:note:${newNote.id}`
        );
      } else if (chatTargetType === 'group') {
        const { error: msgError } = await supabase.from('chat_group_messages').insert({
          group_id: chatTargetId,
          sender_id: user.id,
          message_type: 'note_share',
          content: noteShareContent,
        });
        if (msgError) console.error('Note share chat_group_messages insert error:', msgError);
        // プッシュ通知: グループメンバー全員へ（自分以外）
        const { data: groupData } = await supabase
          .from('chat_groups')
          .select('member_ids')
          .eq('id', chatTargetId)
          .single();
        if (groupData?.member_ids) {
          for (const memberId of groupData.member_ids) {
            if (memberId !== user.id) {
              await createNotification(
                supabase,
                memberId,
                organizationId,
                'chat_message',
                `${newNote.created_by_name}さんがノートを作成`,
                newNote.title,
                user.id,
                newNote.created_by_name,
                newNote.id,
                `chat:group:${chatTargetId}:note:${newNote.id}`
              );
            }
          }
        }
      } else if (chatTargetType === 'crossOrg') {
        const chatKey = [user.id, chatTargetId].sort().join(':');
        const messagesKey = `cross_org_chat:${chatKey}:messages`;
        const chatMessages = await kv.get(messagesKey) || [];
        chatMessages.push({
          id: crypto.randomUUID(),
          senderId: user.id,
          senderName: user.user_metadata?.name || user.email,
          receiverId: chatTargetId,
          content: noteShareContent,
          type: 'note_share',
          timestamp: new Date().toISOString(),
          isRead: false,
        });
        await kv.set(messagesKey, chatMessages);
      }
    } catch (notifyError) {
      console.error('Note share notification error:', notifyError);
    }

    return c.json({ success: true, note: newNote });
  } catch (error) {
    console.error('Create chat note error:', error);
    return c.json({ error: 'ノート作成に失敗しました' }, 500);
  }
});

// ノート削除
app.delete("/make-server-04680042/chat-notes/:organizationId/:noteId/:chatTargetType/:chatTargetId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { organizationId, noteId, chatTargetType, chatTargetId } = c.req.param();
    const kvKey = getNoteKvKey(organizationId, chatTargetType, chatTargetId, user.id);
    const notes = await kv.get(kvKey) || [];
    const note = notes.find((n: any) => n.id === noteId);

    if (!note) return c.json({ error: 'ノートが見つかりません' }, 404);
    if (note.created_by !== user.id) return c.json({ error: '削除権限がありません' }, 403);

    // ファイルがあれば削除
    if (note.filePath) {
      await supabase.storage.from('chat-files').remove([note.filePath]);
    }

    const updated = notes.filter((n: any) => n.id !== noteId);
    await kv.set(kvKey, updated);

    // コメントも削除
    await kv.del(`chat_note_comments:${noteId}`);

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete chat note error:', error);
    return c.json({ error: 'ノート削除に失敗しました' }, 500);
  }
});

// コメントエンドポイントは削除済み（ルート衝突回避のため上部に移動）

// ============================================================
// 日程調整（調整さん風）API
// schedule_polls / schedule_poll_responses
// ============================================================

// 作成（団体メンバー）
app.post("/make-server-04680042/organizations/:organizationId/schedule-polls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const body = await c.req.json();
    const title = (body.title || '').toString().trim();
    const description = (body.description || '').toString();
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];
    if (!title) return c.json({ error: 'タイトルを入力してください' }, 400);
    if (candidates.length === 0) return c.json({ error: '候補日時を1つ以上追加してください' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role')
      .eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    // 候補を正規化（id, label, sortKey のみ保持）
    const normCandidates = candidates.map((cd: any, i: number) => ({
      id: (cd.id || `c-${i}`).toString(),
      label: (cd.label || '').toString(),
      sortKey: (cd.sortKey || '').toString(),
    }));

    const { data: poll, error: insErr } = await supabase
      .from('schedule_polls')
      .insert({
        organization_id: organizationId,
        title,
        description,
        candidates: normCandidates,
        created_by: user.id,
        created_by_name: user.user_metadata?.name || user.email || '',
      })
      .select('id, title, description, candidates, public_token, status, created_by, created_by_name, created_at')
      .single();
    if (insErr) {
      console.error('Create schedule poll error:', insErr);
      return c.json({ error: '日程調整の作成に失敗しました' }, 500);
    }
    return c.json({ success: true, poll });
  } catch (error) {
    console.error('Create schedule poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 一覧（団体メンバー）。回答数付き
app.get("/make-server-04680042/organizations/:organizationId/schedule-polls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role')
      .eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: polls, error: fetchErr } = await supabase
      .from('schedule_polls')
      .select('id, title, description, candidates, public_token, status, created_by, created_by_name, created_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });
    if (fetchErr) {
      console.error('List schedule polls error:', fetchErr);
      return c.json({ error: '一覧の取得に失敗しました' }, 500);
    }

    // 回答数をまとめて取得 (以前は調査ごとに count クエリを投げていた)。
    // 1 つの調査で 1000 件以上の回答がある場合だけ、その調査を従来どおり count で数え直す
    const responseRows = await selectRowsIn(
      supabase, 'schedule_poll_responses', 'poll_id', 'poll_id', (polls || []).map((p: any) => p.id),
    );
    const responseCountByPoll = new Map<string, number>();
    for (const row of responseRows) responseCountByPoll.set(row.poll_id, (responseCountByPoll.get(row.poll_id) || 0) + 1);
    await Promise.all([...responseCountByPoll].filter(([, n]) => n >= POSTGREST_MAX_ROWS).map(async ([pollId]) => {
      const { count } = await supabase
        .from('schedule_poll_responses')
        .select('id', { count: 'exact', head: true })
        .eq('poll_id', pollId);
      responseCountByPoll.set(pollId, count || 0);
    }));
    const withCounts = (polls || []).map((p: any) => ({
      ...p, responseCount: responseCountByPoll.get(p.id) || 0, isOwner: p.created_by === user.id,
    }));

    return c.json({ success: true, polls: withCounts, isAdmin: membership.role === 'admin' || membership.role === 'attendance_manager' });
  } catch (error) {
    console.error('List schedule polls error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// --- 日程調整: 回答の本人確認まわりの共通ヘルパー ---

// Authorization ヘッダーからログインユーザーを任意で取得（anonキー/未ログイン/無効なら null）
async function getOptionalPollUser(c: any, supabase: any): Promise<any | null> {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return null;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    if (anonKey && accessToken === anonKey) return null;
    const { data: { user }, error } = await supabase.auth.getUser(accessToken);
    if (error || !user) return null;
    return user;
  } catch {
    return null;
  }
}

// ログインユーザーがその日程調整の作成者、または団体の管理者（admin / attendance_manager）か
async function canManageSchedulePoll(
  supabase: any,
  poll: { organization_id: string; created_by: string },
  user: any | null,
): Promise<boolean> {
  if (!user) return false;
  // 団体を抜けた作成者は管理できない（PATCH/DELETE ルートと同じく所属を先に確認）
  const { data: membership } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', user.id).eq('organization_id', poll.organization_id).maybeSingle();
  if (!membership) return false;
  if (poll.created_by === user.id) return true;
  return membership.role === 'admin' || membership.role === 'attendance_manager';
}

const SCHEDULE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 回答が本人のものか（editToken 一致、またはログインユーザー一致）
function isOwnScheduleResponse(
  row: { user_id: string | null; edit_token: string | null },
  editToken: string | null,
  user: any | null,
): boolean {
  if (editToken && row.edit_token && editToken === row.edit_token) return true;
  if (user && row.user_id && row.user_id === user.id) return true;
  return false;
}

// 公開取得（認証不要）: 公開トークンで本体＋回答を返す
// ログイン中なら各回答に isMine（自分の回答か）、viewerCanManage（作成者/管理者か）を付与する。
// edit_token / user_id は返さない。
app.get("/make-server-04680042/schedule-polls/by-token/:token", async (c) => {
  try {
    const token = c.req.param('token');
    if (!token) return c.json({ valid: false, error: 'トークンが必要です' }, 400);
    // UUID でないトークン（リンクが途中で切れた等）は DB に投げると 22P02 で 500 になるため先に弾く
    if (!SCHEDULE_UUID_RE.test(token)) return c.json({ valid: false, error: '無効なリンクです' }, 404);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: poll, error: pollErr } = await supabase
      .from('schedule_polls')
      .select('id, organization_id, title, description, candidates, status, created_by, created_by_name, created_at')
      .eq('public_token', token)
      .maybeSingle();
    if (pollErr) {
      console.error('Get poll by token error:', pollErr);
      return c.json({ valid: false, error: '取得に失敗しました' }, 500);
    }
    if (!poll) return c.json({ valid: false, error: '無効なリンクです' }, 404);

    const viewer = await getOptionalPollUser(c, supabase);
    const viewerCanManage = await canManageSchedulePoll(supabase, poll, viewer);

    // 団体名
    let organizationName = '';
    const { data: om } = await supabase
      .from('organization_members').select('organization_name')
      .eq('organization_id', poll.organization_id).limit(1).maybeSingle();
    if (om) organizationName = om.organization_name || '';

    // 回答（1000件超でも漏らさないようページング）
    const responses: any[] = [];
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data: rows, error: rErr } = await supabase
        .from('schedule_poll_responses')
        .select('id, user_id, respondent_name, comment, marks, created_at')
        .eq('poll_id', poll.id)
        .order('created_at', { ascending: true })
        .range(from, from + pageSize - 1);
      if (rErr) { console.error('Get responses error:', rErr); break; }
      const list = rows || [];
      responses.push(...list);
      if (list.length < pageSize) break;
      from += pageSize;
    }

    return c.json({
      valid: true,
      poll: {
        id: poll.id,
        title: poll.title,
        description: poll.description,
        candidates: poll.candidates || [],
        status: poll.status,
        createdByName: poll.created_by_name || '',
        organizationName,
      },
      viewerCanManage,
      responses: responses.map((r: any) => ({
        id: r.id,
        name: r.respondent_name,
        comment: r.comment || '',
        marks: r.marks || {},
        createdAt: r.created_at,
        isMine: !!(viewer && r.user_id && r.user_id === viewer.id),
      })),
    });
  } catch (error) {
    console.error('Get poll by token error:', error);
    return c.json({ valid: false, error: 'スケジュールの取得に失敗しました' }, 500);
  }
});

// 公開回答の登録/更新（認証不要）
// 新規: 回答を作成し editToken を返す（回答者の端末にのみ保存される秘密）。ログイン中なら user_id も記録。
// 更新: responseId + editToken の一致、またはログインユーザー（user_id）の一致が必要。他人の回答は編集不可。
app.post("/make-server-04680042/schedule-polls/by-token/:token/respond", async (c) => {
  try {
    const token = c.req.param('token');
    const body = await c.req.json();
    const name = (body.name || '').toString().trim();
    const comment = (body.comment || '').toString();
    const marks = (body.marks && typeof body.marks === 'object') ? body.marks : {};
    const responseId = body.responseId ? body.responseId.toString() : null;
    const editToken = body.editToken ? body.editToken.toString() : null;
    if (!token) return c.json({ error: 'トークンが必要です' }, 400);
    if (!SCHEDULE_UUID_RE.test(token)) return c.json({ error: '無効なリンクです' }, 404);
    if (!name) return c.json({ error: '名前を入力してください' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: poll } = await supabase
      .from('schedule_polls').select('id, status').eq('public_token', token).maybeSingle();
    if (!poll) return c.json({ error: '無効なリンクです' }, 404);
    if (poll.status !== 'active') return c.json({ error: 'この日程調整は締め切られています' }, 400);

    const viewer = await getOptionalPollUser(c, supabase);

    if (responseId) {
      if (!SCHEDULE_UUID_RE.test(responseId)) return c.json({ error: '対象の回答が見つかりません' }, 404);
      const { data: existing, error: exErr } = await supabase
        .from('schedule_poll_responses')
        .select('id, user_id, edit_token')
        .eq('id', responseId).eq('poll_id', poll.id)
        .maybeSingle();
      if (exErr) { console.error('Find response error:', exErr); return c.json({ error: '回答の更新に失敗しました' }, 500); }
      if (!existing) return c.json({ error: '対象の回答が見つかりません' }, 404);
      if (!isOwnScheduleResponse(existing, editToken, viewer)) {
        return c.json({ error: '自分の回答のみ編集できます' }, 403);
      }

      const patch: Record<string, any> = { respondent_name: name, comment, marks, updated_at: new Date().toISOString() };
      // 公開リンクで回答した後にログインして編集した場合は、以後ログインでも編集できるよう紐付ける
      if (viewer && !existing.user_id) patch.user_id = viewer.id;

      const { data: updated, error: upErr } = await supabase
        .from('schedule_poll_responses')
        .update(patch)
        .eq('id', responseId).eq('poll_id', poll.id)
        .select('id, edit_token').maybeSingle();
      if (upErr) { console.error('Update response error:', upErr); return c.json({ error: '回答の更新に失敗しました' }, 500); }
      if (!updated) return c.json({ error: '対象の回答が見つかりません' }, 404);
      return c.json({ success: true, responseId: updated.id, editToken: updated.edit_token });
    }

    const { data: created, error: insErr } = await supabase
      .from('schedule_poll_responses')
      .insert({ poll_id: poll.id, user_id: viewer?.id ?? null, respondent_name: name, comment, marks })
      .select('id, edit_token').single();
    if (insErr) { console.error('Insert response error:', insErr); return c.json({ error: '回答の送信に失敗しました' }, 500); }
    return c.json({ success: true, responseId: created.id, editToken: created.edit_token });
  } catch (error) {
    console.error('Respond schedule poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 公開回答の削除（認証不要）
// 本人（editToken 一致 or ログインユーザー一致）、または日程調整の作成者/団体管理者のみ削除できる。
// 締め切り後は作成者/管理者のみ削除できる（回答者が集計結果を後から変えられないようにする）。
// editToken はクエリ ?editToken=... で受け取る。
app.delete("/make-server-04680042/schedule-polls/by-token/:token/responses/:responseId", async (c) => {
  try {
    const token = c.req.param('token');
    const responseId = c.req.param('responseId');
    const editToken = (c.req.query('editToken') || '').toString() || null;
    if (!SCHEDULE_UUID_RE.test(token || '')) return c.json({ error: '無効なリンクです' }, 404);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: poll } = await supabase
      .from('schedule_polls').select('id, organization_id, created_by, status').eq('public_token', token).maybeSingle();
    if (!poll) return c.json({ error: '無効なリンクです' }, 404);
    if (!SCHEDULE_UUID_RE.test(responseId || '')) return c.json({ error: '対象の回答が見つかりません' }, 404);

    const { data: existing, error: exErr } = await supabase
      .from('schedule_poll_responses')
      .select('id, user_id, edit_token')
      .eq('id', responseId).eq('poll_id', poll.id)
      .maybeSingle();
    if (exErr) { console.error('Find response error:', exErr); return c.json({ error: '回答の削除に失敗しました' }, 500); }
    if (!existing) return c.json({ error: '対象の回答が見つかりません' }, 404);

    const viewer = await getOptionalPollUser(c, supabase);
    const own = isOwnScheduleResponse(existing, editToken, viewer);
    const closed = poll.status !== 'active';
    let manage = false;
    if (!own || closed) manage = await canManageSchedulePoll(supabase, poll, viewer);
    if (!own && !manage) return c.json({ error: '自分の回答のみ削除できます' }, 403);
    if (closed && !manage) return c.json({ error: 'この日程調整は締め切られています' }, 400);

    const { error: delErr } = await supabase
      .from('schedule_poll_responses').delete().eq('id', responseId).eq('poll_id', poll.id);
    if (delErr) { console.error('Delete response error:', delErr); return c.json({ error: '回答の削除に失敗しました' }, 500); }
    return c.json({ success: true });
  } catch (error) {
    console.error('Delete response error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// ステータス変更（締切/再開）: 作成者または管理者
app.patch("/make-server-04680042/organizations/:organizationId/schedule-polls/:pollId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const pollId = c.req.param('pollId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json();
    const status = body.status === 'closed' ? 'closed' : 'active';

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role')
      .eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: poll } = await supabase
      .from('schedule_polls').select('id, created_by')
      .eq('id', pollId).eq('organization_id', organizationId).maybeSingle();
    if (!poll) return c.json({ error: '日程調整が見つかりません' }, 404);
    if (poll.created_by !== user.id && membership.role !== 'admin' && membership.role !== 'attendance_manager') {
      return c.json({ error: '作成者または管理者のみ操作できます' }, 403);
    }

    const { error: upErr } = await supabase
      .from('schedule_polls')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', pollId);
    if (upErr) { console.error('Update poll status error:', upErr); return c.json({ error: '更新に失敗しました' }, 500); }
    return c.json({ success: true, status });
  } catch (error) {
    console.error('Update poll status error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 削除: 作成者または管理者
app.delete("/make-server-04680042/organizations/:organizationId/schedule-polls/:pollId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const pollId = c.req.param('pollId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data: membership } = await supabase
      .from('organization_members').select('role')
      .eq('user_id', user.id).eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: poll } = await supabase
      .from('schedule_polls').select('id, created_by')
      .eq('id', pollId).eq('organization_id', organizationId).maybeSingle();
    if (!poll) return c.json({ error: '日程調整が見つかりません' }, 404);
    if (poll.created_by !== user.id && membership.role !== 'admin' && membership.role !== 'attendance_manager') {
      return c.json({ error: '作成者または管理者のみ削除できます' }, 403);
    }

    await supabase.from('schedule_poll_responses').delete().eq('poll_id', pollId);
    const { error: delErr } = await supabase.from('schedule_polls').delete().eq('id', pollId);
    if (delErr) { console.error('Delete poll error:', delErr); return c.json({ error: '削除に失敗しました' }, 500); }
    return c.json({ success: true });
  } catch (error) {
    console.error('Delete poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

Deno.serve(app.fetch);