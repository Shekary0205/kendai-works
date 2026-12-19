import { Hono } from "npm:hono@4.13.20";
import { cors } from "npm:hono@4.13.20/cors";
import { createClient as _createSupabaseClient } from "npm:@supabase/supabase-js@2.119.2";
import webpush from "npm:web-push@3.6.7";
import * as kv from "./kv_store.ts";
import {
  isPastFiscalYear,
  isPastYearOperationAllowed,
  isSameFiscalYearForBudgetMove,
  matchFiscalGuardTarget,
  receiptFiscalYear,
} from "./fiscal_guard.ts";
import { buildFeedIcs, isFeedEventVisible, parseFeedFile, type FeedEventRow } from "./calendar_feed.ts";
import { MAX_WEB_PUSH_ENDPOINTS_PER_USER, pickWebPushTargets, staleWebPushEndpoints } from "./web_push_targets.ts";
import {
  LINK_CODE_TTL_MS, buildMinuteText, buildReminderText, dueReminderKinds, extractLinkCode, isLineUserId,
  jstDate, reminderDateRange, reminderRefKey, verifyLineSignature,
  LINE_CREATE_HELP_TEXT, LINE_HELP_TEXT, buildEventConfirmText, lineAppUrl, buildEventListText, clip, formatJpDate, listDateRange, parseEventInput,
  parseLineCommand, parsePostbackData, quickLabel, type ListedEvent,
  addDays, buildNotifyText, buildTaskDueText, isTaskDueWindow, lineNotifyPrefFor, lineNotifyLink, lineOpenUrl, type DueTask,
  LINE_APP_URL,
  LINE_GROUP_CODE_TTL_MS, LINE_GROUP_HELP_TEXT, LINE_GROUP_JOIN_TEXT, LINE_GROUP_UNLINKED_TEXT, extractGroupCode, isGroupEventCommand, isLineGroupId, parseGroupInvocation, buildGroupAttendText, isGroupAttendDue,
} from "./line.ts";
import { computeGradePromotion, currentAcademicYearJst } from "./grade.ts";
import { isValidRawNonce, verifyAppleIdentityTokenOnline } from "./apple.ts";
import {
  NOTE_BODY_MAX, NOTE_COMMENT_MAX, NOTE_TITLE_MAX, buildNoteAnnounceText, countNoteChoices, isGroupNoteCommand, normalizeNoteFields,
  validateNoteAnswers, type NoteField,
} from "./line_notes.ts";
import { pickEveryoneEventIds } from "./everyone_events.ts";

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

// Drive のクエリ (q) に埋め込む文字列リテラルのエスケープ。
// バックスラッシュを先に \\ にしてから ' を \' にする (逆順だと \' の \ が打ち消されて
// クォートを抜けられてしまう)。
function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// =====================================================
// Drive の「団体のルートフォルダ配下か」判定
// =====================================================
// 全団体が 1 つのサービスアカウントを共有しているため、クライアントから渡された
// fileId / folderId をそのまま Drive API に渡すと、他団体の Drive まで閲覧・アップロード
// できてしまう。親フォルダをルートまで辿り、団体のルートフォルダ配下 (ルート自身を含む)
// にあるものだけを許可する。
// 親フォルダの参照結果は isolate 内のメモリに TTL 付きでキャッシュする
// (フォルダの移動はキャッシュの TTL ぶん遅れて反映される)。
const DRIVE_PARENT_CACHE_TTL_MS = 5 * 60 * 1000;
const DRIVE_PARENT_CACHE_MAX = 5000;
const DRIVE_ANCESTOR_MAX_DEPTH = 30;
const DRIVE_ANCESTOR_MAX_LOOKUPS = 60;
// 一覧の絞り込み (filterDriveItemsInsideRoot) で 1 リクエストあたりに Drive へ問い合わせる親フォルダの上限と、
// 同時に問い合わせる数。1 回の一覧で数百件の Drive API 呼び出しを一度に投げないようにする
const DRIVE_FILTER_MAX_LOOKUPS = 100;
const DRIVE_FILTER_CONCURRENCY = 8;
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

type DriveParentInfo = { parents: string[]; driveId: string | null };
type DriveParentLookup = DriveParentInfo | 'notfound' | 'error';
type DriveScope = 'inside' | 'outside' | 'error';
// 1 リクエスト内で Drive へ親フォルダを問い合わせてよい残り回数 (キャッシュに当たった分は数えない)
type DriveLookupBudget = { remaining: number };

const _driveParentCache = new Map<string, DriveParentInfo & { exp: number }>();
const _driveParentInflight = new Map<string, Promise<DriveParentLookup>>();

function toDriveParentInfo(raw: any): DriveParentInfo {
  return {
    parents: Array.isArray(raw?.parents) ? raw.parents.filter((p: any) => typeof p === 'string' && p) : [],
    driveId: typeof raw?.driveId === 'string' && raw.driveId ? raw.driveId : null,
  };
}

function setDriveParentCache(itemId: string, info: DriveParentInfo) {
  if (!itemId) return;
  _driveParentCache.delete(itemId);
  if (_driveParentCache.size >= DRIVE_PARENT_CACHE_MAX) {
    // Map は挿入順なので先頭 (一番古いもの) から捨てる
    const oldest = _driveParentCache.keys().next().value;
    if (oldest !== undefined) _driveParentCache.delete(oldest);
  }
  _driveParentCache.set(itemId, { ...info, exp: Date.now() + DRIVE_PARENT_CACHE_TTL_MS });
}

// 一覧 API の結果 (parents / driveId を含む) からフォルダの親情報をキャッシュに積む。
// サブフォルダへ入るたびに Drive へ親を問い合わせずに済むようにする。
function primeDriveParentCache(files: any[]) {
  for (const f of files || []) {
    if (f && typeof f.id === 'string' && f.mimeType === DRIVE_FOLDER_MIME && Array.isArray(f.parents)) {
      setDriveParentCache(f.id, toDriveParentInfo(f));
    }
  }
}

// Drive 上のアイテムの親フォルダ / 所属共有ドライブを取得 (キャッシュ優先)。
// 見えない・存在しない ID は 'notfound'、それ以外の失敗は 'error'。
async function getDriveParentInfo(itemId: string): Promise<DriveParentLookup> {
  const hit = _driveParentCache.get(itemId);
  if (hit) {
    if (hit.exp > Date.now()) return { parents: hit.parents, driveId: hit.driveId };
    _driveParentCache.delete(itemId);
  }
  const inflight = _driveParentInflight.get(itemId);
  if (inflight) return inflight;
  const pending = (async (): Promise<DriveParentLookup> => {
    try {
      const res = await driveFetch(
        `/files/${encodeURIComponent(itemId)}?supportsAllDrives=true&fields=id,driveId,parents`,
      );
      if (!res.ok) {
        await res.text().catch(() => '');
        if (res.status === 404 || res.status === 400) return 'notfound';
        console.error('[Drive] parent lookup failed:', res.status);
        return 'error';
      }
      const info = toDriveParentInfo(await res.json());
      setDriveParentCache(itemId, info);
      return info;
    } catch (e) {
      console.error('[Drive] parent lookup error:', e);
      return 'error';
    } finally {
      _driveParentInflight.delete(itemId);
    }
  })();
  _driveParentInflight.set(itemId, pending);
  return pending;
}

// 親情報がキャッシュ済み (Drive へ問い合わせずに済む) か
function isDriveParentCached(itemId: string): boolean {
  const hit = _driveParentCache.get(itemId);
  return !!hit && hit.exp > Date.now();
}

// itemId が団体のルートフォルダ (rootFolderId) の配下か。ルート自身も配下として扱う。
// 親を辿ってルートに着けば 'inside'、すべての経路を辿り切っても着かなければ 'outside'、Drive の確認に失敗したら 'error'。
// 深さ (DRIVE_ANCESTOR_MAX_DEPTH) や問い合わせ回数 (DRIVE_ANCESTOR_MAX_LOOKUPS) の上限で辿り切れなかったときも
// 'error' (判定不能) を返す (Drive 設定の重なり確認などで「配下ではない」と誤って通さないように)。
// budget を渡すと、キャッシュに無い親の問い合わせごとに残り回数を減らし、使い切ったら 'error' (判定不能) を返す。
async function checkDriveItemInsideRoot(itemId: string, rootFolderId: string, budget?: DriveLookupBudget): Promise<DriveScope> {
  if (!itemId || !rootFolderId) return 'outside';
  if (itemId === rootFolderId) return 'inside';
  const visited = new Set<string>([itemId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: itemId, depth: 0 }];
  let lookups = 0;
  // 深さの上限で先を辿らずに打ち切った経路があるか
  let truncated = false;
  while (queue.length > 0 && lookups < DRIVE_ANCESTOR_MAX_LOOKUPS) {
    const { id, depth } = queue.shift()!;
    lookups++;
    if (budget && !isDriveParentCached(id)) {
      if (budget.remaining <= 0) return 'error';
      budget.remaining--;
    }
    const info = await getDriveParentInfo(id);
    if (info === 'error') return 'error';
    // 見えない親 (他人の My Drive の上位フォルダなど) はその経路を打ち切る
    if (info === 'notfound') continue;
    // ルートが共有ドライブそのものの場合は所属ドライブの一致で判定できる
    if (info.driveId && info.driveId === rootFolderId) return 'inside';
    for (const parentId of info.parents) {
      if (parentId === rootFolderId) return 'inside';
      if (visited.has(parentId)) continue;
      if (depth + 1 > DRIVE_ANCESTOR_MAX_DEPTH) {
        truncated = true;
        continue;
      }
      visited.add(parentId);
      queue.push({ id: parentId, depth: depth + 1 });
    }
  }
  // 問い合わせ回数の上限で未確認の親が残った / 深さの上限で打ち切った経路がある → 判定不能
  if (queue.length > 0 || truncated) return 'error';
  return 'outside';
}

// 団体ルート外 / 確認失敗のときのレスポンス
function driveOutsideRootResponse(c: any, scope: DriveScope) {
  if (scope === 'error') {
    return c.json({ error: 'Drive の確認に失敗しました。時間をおいて再度お試しください' }, 500);
  }
  return c.json({ error: '指定されたファイル・フォルダが見つからないか、この団体の Drive の範囲外です' }, 403);
}

// items を最大 limit 件ずつ並行で fn に通し、items と同じ順で結果を返す
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// 一覧結果 (parents / driveId を含む) のうち団体ルート配下のものだけを残す。
// 判定できなかったもの ('error'。問い合わせ上限・深さ上限に達したものを含む) は一覧全体を失敗にせず、その項目だけ除外する。
// budget は 1 リクエスト内で複数ページを絞り込むときに共有する (省略時はこの呼び出しだけで DRIVE_FILTER_MAX_LOOKUPS 回まで)。
// 親を辿る処理は同時に DRIVE_FILTER_CONCURRENCY 件まで (1 件の中の問い合わせは逐次) なので、
// Drive への同時リクエストもその数に収まる。
async function filterDriveItemsInsideRoot<T extends { id?: string; parents?: string[]; driveId?: string }>(
  files: T[],
  rootFolderId: string,
  budget: DriveLookupBudget = { remaining: DRIVE_FILTER_MAX_LOOKUPS },
): Promise<T[]> {
  const memo = new Map<string, Promise<DriveScope>>();
  const checkFolder = (folderId: string) => {
    let p = memo.get(folderId);
    if (!p) {
      p = checkDriveItemInsideRoot(folderId, rootFolderId, budget);
      memo.set(folderId, p);
    }
    return p;
  };
  const flags = await mapWithConcurrency(files || [], DRIVE_FILTER_CONCURRENCY, async (f) => {
    if (!f) return false;
    if (f.id === rootFolderId) return true;
    if (f.driveId && f.driveId === rootFolderId) return true;
    const parents = Array.isArray(f.parents) ? f.parents : [];
    for (const parentId of parents) {
      if (parentId === rootFolderId) return true;
      if ((await checkFolder(parentId)) === 'inside') return true;
    }
    return false;
  });
  return (files || []).filter((_, i) => flags[i]);
}

const app = new Hono();

// アクセスログ (hono/logger の代わり)。hono/logger はクエリ文字列ごとパスを出すため、回答の編集トークンや
// 公開リンクのトークンがログに残っていた。クエリは出さず、公開リンクのトークンはパスから伏せる。
const LOG_REDACTED_PATH_RE = /\/(public-survey|invite-links\/validate|schedule-polls\/by-token|calendar-feed)\/[^/]+/;
function pathForAccessLog(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split('?')[0];
  }
  return pathname.replace(LOG_REDACTED_PATH_RE, '/$1/***');
}
app.use('*', async (c, next) => {
  const start = Date.now();
  const path = pathForAccessLog(c.req.url);
  console.log(`<-- ${c.req.method} ${path}`);
  await next();
  console.log(`--> ${c.req.method} ${path} ${c.res.status} ${Date.now() - start}ms`);
});

// Enable CORS for all routes and methods
// 本番環境では許可するオリジンを環境変数で設定
// Capacitorアプリ(https://localhost)など多様なオリジンに対応するため、
// 環境変数未設定時はリクエスト元のオリジンを動的に許可する
const ALLOWED_ORIGINS = Deno.env.get('ALLOWED_ORIGINS')?.split(',').map(s => s.trim()).filter(Boolean) || [];
// 確認用の画面 (Vercel がブランチごとに作るプレビュー)。このプロジェクトのプレビューの URL だけを通す。
// これが無いと、プレビューからはこの関数を呼べず、会計・案件・年度などが表示されない。
const PREVIEW_ORIGIN_PATTERN = /^https:\/\/kendai-works-[a-z0-9-]+-shekary0205s-projects\.vercel\.app$/;
app.use(
  "/*",
  cors({
    origin: (origin) => {
      // 環境変数で明示的に許可オリジンが指定されている場合はそれをチェック
      if (ALLOWED_ORIGINS.length > 0) {
        return ALLOWED_ORIGINS.includes(origin) || PREVIEW_ORIGIN_PATTERN.test(origin) ? origin : null;
      }
      // 未指定の場合はリクエスト元オリジンをそのまま返す（認証付きリクエスト対応）
      return origin || '*';
    },
    allowHeaders: ["Content-Type", "Authorization", "X-Requested-With", "X-Edit-Token"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    credentials: true,
    maxAge: 600,
  }),
);

// =====================================================
// 年度切り替え (migration 044)
// =====================================================
// 団体ごとに「今の年度」を持ち、管理者が始めたときだけ次の年度へ進む。
// 年度で分かれるのは 予算項目・支出伺い(予算項目の年度に従う)・収入報告・案件・議事録・予定・ボードの投稿。
// 過去の年度の記録は見るだけ。ただし支出伺いは、決算が済むまで進められる (新規登録はできない)。
// 予算項目・収入報告も、年度をまたいで途中のまま残ったものは最後まで進められる (fiscal_guard.ts)。

// 団体の今の年度 (まだ無い団体は DB 側でその時点の年度を作る)。失敗したら例外。
async function getCurrentFiscalYear(supabase: any, organizationId: string): Promise<number> {
  const { data, error } = await supabase.rpc('ensure_fiscal_year', { org: organizationId });
  if (error) throw error;
  const year = Number(data);
  if (!Number.isInteger(year)) throw new Error('fiscal year unavailable');
  return year;
}

// 一覧で見る年度。?fiscalYear=2025 の指定があればその年度、無ければ今の年度。形式が正しくなければ null。
async function resolveListFiscalYear(c: any, supabase: any, organizationId: string): Promise<number | null> {
  const raw = c.req.query('fiscalYear');
  if (raw === undefined || raw === null || raw === '') return await getCurrentFiscalYear(supabase, organizationId);
  if (!/^\d{4}$/.test(String(raw))) return null;
  return Number(raw);
}

// 過去の年度の記録への変更を止める。対象は 予算項目・収入報告・案件(タスク・コメントを含む)・議事録・予定・ボードの投稿。
// 予算項目と収入報告は、年度をまたいで途中のまま残ったもの (承認待ち・入金確認待ちなど) を最後まで進められるよう、
// 操作と状態ごとに判定する (fiscal_guard.ts の isPastYearOperationAllowed)。
// 権限の確認は各ハンドラーが行う。ここでは年度だけを見るので、トークンの無い要求は素通しして 401 に任せる。
// 年度が取れない (列がまだ無い など) 場合も素通しする。
app.use('/make-server-04680042/*', async (c, next) => {
  const method = c.req.method;
  if (!c.req.header('Authorization')) return next();
  const path = new URL(c.req.url).pathname;
  const target = matchFiscalGuardTarget(method, path);
  if (!target || !UUID_PATTERN.test(target.id)) return next();
  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: row, error } = await supabase
      .from(target.table)
      .select(target.statusAware ? 'organization_id, fiscal_year, status' : 'organization_id, fiscal_year')
      .eq('id', target.id)
      .maybeSingle();
    if (error || !row || row.fiscal_year === null || row.fiscal_year === undefined) return next();
    const currentYear = await getCurrentFiscalYear(supabase, row.organization_id);
    if (isPastFiscalYear(row.fiscal_year, currentYear)
      && !isPastYearOperationAllowed(target.table, method, target.action, target.statusAware ? row.status : null)) {
      return c.json({ error: '過去の年度の記録は変更できません', code: 'PAST_FISCAL_YEAR' }, 409);
    }
  } catch (error) {
    console.error('fiscal year guard error:', error);
  }
  return next();
});

// 年度の一覧 (メンバー全員)。決算が済んでいない今の年度の支出伺いの件数も返す。
app.get('/make-server-04680042/organizations/:organizationId/fiscal-years', async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (!role) return c.json({ error: '権限がありません' }, 403);

    const currentYear = await getCurrentFiscalYear(supabase, organizationId);
    const { data: rows, error } = await supabase
      .from('organization_fiscal_years')
      .select('fiscal_year, started_at, started_by_name')
      .eq('organization_id', organizationId)
      .order('fiscal_year', { ascending: false });
    if (error) throw error;

    // 今の年度の予算項目にぶら下がる、決算が済んでいない支出伺い
    const { data: budgetRows, error: budgetError } = await supabase
      .from('budget_items')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', currentYear);
    if (budgetError) throw budgetError;
    const openExpenses = await selectRowsIn(
      supabase,
      'expense_requests',
      'id, budget_item_id',
      'budget_item_id',
      (budgetRows || []).map((b: any) => b.id),
      (q) => q.in('status', ['pending', 'approved', 'settlement_pending', 'settlement_review']),
    );

    const { data: calendarYear } = await supabase.rpc('fiscal_year_of', { ts: new Date().toISOString() });

    return c.json({
      success: true,
      currentYear,
      years: (rows || []).map((r: any) => ({
        year: r.fiscal_year,
        startedAt: r.started_at,
        startedByName: r.started_by_name,
        current: r.fiscal_year === currentYear,
      })),
      unsettledExpenseCount: openExpenses.length,
      // 暦の上の年度の 1 つ先までしか進められない
      canStartNext: role === 'admin' && Number.isInteger(Number(calendarYear)) && currentYear + 1 <= Number(calendarYear) + 1,
    });
  } catch (error) {
    console.error('Fiscal years fetch error:', error);
    return c.json({ error: '年度の取得に失敗しました' }, 500);
  }
});

// 新しい年度を始める (管理者のみ)。
//   body: { expectedCurrentYear: number, carryBudgetItems: boolean, carryProjects: boolean }
app.post('/make-server-04680042/organizations/:organizationId/fiscal-years/start', async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (role !== 'admin') return c.json({ error: '新しい年度を始められるのは管理者だけです' }, 403);

    const body = await c.req.json().catch(() => null);
    const expectedYear = Number(body?.expectedCurrentYear);
    if (!Number.isInteger(expectedYear)) return c.json({ error: '年度の指定が正しくありません' }, 400);

    const { data, error } = await supabase.rpc('start_fiscal_year', {
      org: organizationId,
      expected_year: expectedYear,
      carry_budget_items: body?.carryBudgetItems === true,
      carry_projects: body?.carryProjects === true,
      by_user: user.id,
      by_name: user.user_metadata?.name || null,
    });
    if (error) {
      const message = String(error.message || '');
      if (message.includes('fiscal_year_changed')) {
        return c.json({ error: '年度がすでに切り替わっています。画面を開き直してください' }, 409);
      }
      if (message.includes('fiscal_year_too_far')) {
        return c.json({ error: 'これより先の年度はまだ始められません' }, 409);
      }
      throw error;
    }
    console.log('Fiscal year started for organization:', organizationId, data);
    return c.json({ success: true, currentYear: Number(data) });
  } catch (error) {
    console.error('Fiscal year start error:', error);
    return c.json({ error: '新しい年度を始められませんでした' }, 500);
  }
});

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

// ユーザー ID (auth.users の id) は UUID。パスパラメータ等の外部入力をフィルタに渡す前の形式チェックに使う。
const USER_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 団体内でのユーザーの役割を返す (admin / member / accountant など)。所属していなければ null。
// 認可の判定に使うので、問い合わせに失敗した場合も null (= 非メンバー扱い) にして拒否側に倒す。
// JSON ボディ由来の配列・オブジェクト等の文字列以外が渡された場合も null (拒否側) にする。
// 予定で選んだ出席ボタンの送り先 (LINE グループ ID) を整える。形の違うものは捨てる
function cleanLineGroupIds(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === 'string' && isLineGroupId(x)))].slice(0, 20);
}

async function getOrgMemberRole(supabase: any, userId: string | null | undefined, organizationId: string | null | undefined): Promise<string | null> {
  if (typeof userId !== 'string' || typeof organizationId !== 'string' || !userId || !organizationId) return null;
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
// .in() は値中の " をエスケープしないので、パスパラメータ由来の '<uuid1>",<uuid2>,"<uuid3>' のような値が
// 別の値に分かれてフィルタを広げられる (無関係な人でも true になる)。UUID 形式以外は拒否側 (false) に倒す。
async function sharesOrganization(supabase: any, userIdA: string, userIdB: string): Promise<boolean> {
  if (typeof userIdA !== 'string' || typeof userIdB !== 'string') return false;
  if (!USER_ID_UUID_RE.test(userIdA) || !USER_ID_UUID_RE.test(userIdB)) return false;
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
      // 決算額 0 円（使わずに全額返金）も決算額として数える。|| だと 0 が申請額に戻ってしまう
      if (e.status === 'settled' && e.settled_amount != null) {
        return sum + Number(e.settled_amount);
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

// プロフィール画像の Storage パスの許可リスト。user_metadata (profileImagePath / profileImageUrl) は本人が
// 書き換えられるので、service_role で署名する前に必ず通す (他人のファイルの署名 URL を作らせない)。
// アップロード処理 (PUT /users/profile) が使う profiles/<そのユーザーの id>/avatar.<拡張子> のときだけ path を返し、それ以外は ''。
function safeAvatarPath(userId: string, path: unknown): string {
  if (typeof userId !== 'string' || !userId || typeof path !== 'string') return '';
  const expectedPrefix = `profiles/${userId}/`;
  if (!path.startsWith(expectedPrefix)) return '';
  return /^avatar\.[A-Za-z0-9]+$/.test(path.slice(expectedPrefix.length)) ? path : '';
}

// 保存済みの profileImageUrl (本人が書き換えられる) を返してよいときだけ返す。このプロジェクトの chat-files の
// 署名 URL で、パスが safeAvatarPath を通るもの以外は '' (外部 URL や他人のファイルの URL は返さない)。
function safeStoredAvatarUrl(userId: string, url: unknown): string {
  if (typeof url !== 'string') return '';
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
  if (!supabaseUrl) return '';
  const prefix = `${supabaseUrl}${AVATAR_SIGNED_URL_MARKER}`;
  if (!url.startsWith(prefix)) return '';
  let path = '';
  try {
    path = decodeURIComponent(url.slice(prefix.length).split('?')[0]);
  } catch {
    return ''; // 不正なエンコード
  }
  return safeAvatarPath(userId, path) ? url : '';
}

// ふりがなを保存用にそろえる。全角・半角の違いをそろえ (半角カナ → 全角)、空白は1つの半角空白に。
// ひらがな・カタカナ・長音「ー」・中点「・」・空白 以外が入っていたら null (受け付けない)。最大 40 文字。
function normalizeNameKana(raw: unknown): string | null {
  const t = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (t === '') return '';
  if (t.length > 40) return null;
  if (!/^[\u3041-\u3096\u309D\u309E\u30A1-\u30FA\u30FC-\u30FE\u30FB ]+$/.test(t)) return null;
  return t;
}

// メンバーのふりがな (public_user_profiles.name_kana、058 で追加)。
// 列がまだ無い (058 の適用前) などで読めなくても、メンバー一覧自体は返せるよう空の Map にする
async function fetchMemberNameKana(supabase: any, userIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set((userIds || []).filter(Boolean))) as string[];
  const result = new Map<string, string>();
  try {
    const queries = [];
    for (let i = 0; i < ids.length; i += MEMBER_DIRECTORY_CHUNK) {
      queries.push(supabase.from('public_user_profiles').select('id, name_kana').in('id', ids.slice(i, i + MEMBER_DIRECTORY_CHUNK)));
    }
    for (const r of await Promise.all(queries)) {
      if (r.error) { console.warn('fetchMemberNameKana:', r.error.message); return new Map(); }
      for (const row of r.data || []) if (row?.id && row.name_kana) result.set(row.id, String(row.name_kana));
    }
  } catch (e) {
    console.warn('fetchMemberNameKana failed:', e);
    return new Map();
  }
  return result;
}

// ===== 学年の自動繰り上げ =====
// 学年 (user_metadata.grade) は「どの年度の学年か」(gradeYear) と組で持つ。4 月 1 日 (日本時間) に年度が変わったら、
// 経った年数ぶん学年を上げる (薬学部は 6 年、ほかは 4 年まで)。gradeYear が無い人 (この仕組みより前に入力した人) は
// 2026 年度の学年として扱う。上げたら gradePromotedYear / gradePromotedFrom を残し、本人に通知を 1 回送る。
// アプリは gradePromotionSeenYear が gradePromotedYear より前なら「学年が繰り上がりました」を 1 回だけ出す (端末をまたいで 1 回)。
// 必要なら学年を上げて保存し、上げたときは通知を送る。保存後の user_metadata を返す (何もしなければそのまま)
async function promoteUserGradeIfNeeded(supabase: any, user: any, nowMs: number = Date.now()): Promise<any> {
  const meta = user?.user_metadata || {};
  const nowYear = currentAcademicYearJst(nowMs);
  const p = computeGradePromotion(meta, nowYear);
  if (!p) return meta;
  const promoted = p.to > p.from;
  const next: Record<string, any> = { ...meta, grade: p.grade, gradeYear: p.gradeYear };
  if (promoted) { next.gradePromotedYear = nowYear; next.gradePromotedFrom = String(p.from); }
  const { error } = await supabase.auth.admin.updateUserById(user.id, { user_metadata: next });
  if (error) { console.error('grade promotion update error:', error); return meta; }
  if (promoted) {
    try {
      const { data: orgs } = await supabase.from('organization_members')
        .select('organization_id, joined_at').eq('user_id', user.id).order('joined_at', { ascending: true });
      const title = '学年が繰り上がりました';
      const message = `${nowYear}年度になりました。学年が${p.from}年から${p.to}年に繰り上がります。`;
      const list = (orgs || []) as { organization_id: string }[];
      // プッシュは 1 回だけ (最初に参加した団体の通知として送る)。ほかの団体の通知一覧にはアプリ内通知だけ入れる
      for (let i = 0; i < list.length; i++) {
        if (i === 0) await createNotification(supabase, user.id, list[i].organization_id, 'grade_promoted', title, message);
        else await supabase.from('notifications').insert({ user_id: user.id, organization_id: list[i].organization_id, type: 'grade_promoted', title, message, is_read: false });
      }
    } catch (e) {
      console.error('grade promotion notify error:', e);
    }
  }
  return next;
}

// アプリに出す「学年が繰り上がりました」(まだ見ていないときだけ)
function pendingGradePromotion(meta: any): { year: number; from: string; to: string } | null {
  const y = Number(meta?.gradePromotedYear) || 0;
  if (!y || (Number(meta?.gradePromotionSeenYear) || 0) >= y) return null;
  return { year: y, from: String(meta?.gradePromotedFrom || ''), to: String(meta?.grade || '') };
}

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
      if (safeAvatarPath(p.id, path)) avatarPathByUser.set(p.id, path);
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

// >>> receipt-signed-urls
// 領収書 (receipts バケット) の表示用署名 URL を、この Edge の実行環境が生きている間だけ覚えておく。
// 支出伺いの詳細を開くたびに新しい URL を発行すると、ブラウザは同じ画像でも別物とみなして毎回
// 読み込み直すため表示が遅くなる。期限まで 1 時間以上ある URL はそのまま返す。
// 呼び出し側 (詳細 API) が団体の権限を確かめてから呼ぶこと。
const RECEIPT_URL_TTL_SEC = 24 * 60 * 60;
const RECEIPT_URL_RENEW_BEFORE_MS = 60 * 60 * 1000;
const RECEIPT_URL_MEMO_MAX = 3000;
const receiptUrlMemo = new Map<string, { url: string; exp: number }>();

async function signReceiptUrls(supabase: any, paths: (string | null | undefined)[]): Promise<Map<string, string>> {
  const now = Date.now();
  const result = new Map<string, string>();
  const missing: string[] = [];
  for (const p of Array.from(new Set(paths.filter((x): x is string => typeof x === 'string' && !!x)))) {
    const e = receiptUrlMemo.get(p);
    if (e && e.exp - now > RECEIPT_URL_RENEW_BEFORE_MS) result.set(p, e.url);
    else missing.push(p);
  }
  if (missing.length === 0) return result;
  const { data, error } = await supabase.storage.from('receipts').createSignedUrls(missing, RECEIPT_URL_TTL_SEC);
  if (error) {
    console.error('signReceiptUrls: createSignedUrls error:', error);
    return result;
  }
  const exp = now + RECEIPT_URL_TTL_SEC * 1000;
  for (const s of data || []) {
    if (s?.path && s?.signedUrl && !s?.error) {
      result.set(s.path, s.signedUrl);
      receiptUrlMemo.set(s.path, { url: s.signedUrl, exp });
    }
  }
  // 覚えすぎないよう、古いものから捨てる (Map は入れた順に並ぶ)
  while (receiptUrlMemo.size > RECEIPT_URL_MEMO_MAX) {
    const oldest = receiptUrlMemo.keys().next().value;
    if (oldest === undefined) break;
    receiptUrlMemo.delete(oldest);
  }
  return result;
}
// <<< receipt-signed-urls

// Health check endpoint
app.get("/make-server-04680042/health", (c) => {
  return c.json({ status: "ok" });
});

// ===== 新規登録: メール確認が終わるまで団体のメンバーにしない =====
// 登録 API は「メール確認前」のアカウントを作るだけにして、団体への所属と既存メンバーへの通知は
// 確認コードの入力が済んで初めてログインしたとき (GET /users/organizations) に行う。
// 招待コードを知っているだけで偽のメンバーを作ったり、全員に通知を飛ばしたりできないようにするため。
const PENDING_MEMBERSHIP_PREFIX = 'pending_membership:';
// 確認されないまま残っている登録は、この時間が過ぎたら同じ学籍番号での登録で置き換えられる
// (他人の学籍番号で先に登録されて、本人が登録できなくなるのを防ぐ。確認コードは本人のメールにしか届かない)
const UNCONFIRMED_SIGNUP_REPLACE_AFTER_MS = 10 * 60 * 1000;

async function findAuthUserByEmail(supabase: any, email: string): Promise<any | null> {
  const target = email.toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users || [];
    const hit = users.find((u: any) => (u.email || '').toLowerCase() === target);
    if (hit) return hit;
    if (users.length < 1000) break;
  }
  return null;
}

// 未確認アカウントを作る。同じメールの「確認されていない古い登録」があれば消して作り直す。
async function createUnconfirmedSignupUser(supabase: any, params: { email: string; password: string; user_metadata: Record<string, unknown> }) {
  const attempt = () => supabase.auth.admin.createUser({ ...params, email_confirm: false });
  let result = await attempt();
  if (result.error && /already (been )?registered/i.test(result.error.message || '')) {
    const existing = await findAuthUserByEmail(supabase, params.email);
    const createdAt = existing?.created_at ? new Date(existing.created_at).getTime() : Date.now();
    if (existing && !existing.email_confirmed_at && Date.now() - createdAt > UNCONFIRMED_SIGNUP_REPLACE_AFTER_MS) {
      console.log('[Signup] replacing stale unconfirmed account:', existing.id);
      await kv.del(`${PENDING_MEMBERSHIP_PREFIX}${existing.id}`);
      const { error: delError } = await supabase.auth.admin.deleteUser(existing.id);
      if (!delError) result = await attempt();
    }
  }
  return result;
}

// 確認済みのユーザーに、登録時に保留していた団体所属を反映し、既存メンバーへ通知する
// =====================================================
// 参加の承認 (migration 050)
// =====================================================
// 既定は招待で即参加。管理者が承認制をオンにした団体だけ、招待で参加しようとした人を
// organization_join_requests に「承認待ち」で入れ、管理者の承認で organization_members に入れる。
// 表が無い・読めないとき (050 の適用前) は、これまでどおり即参加として扱う。
async function isJoinApprovalRequired(supabase: any, organizationId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('organization_join_settings')
      .select('approval_required')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) {
      console.warn('[JoinApproval] settings read failed:', error.message);
      return false;
    }
    return !!data?.approval_required;
  } catch (e) {
    console.warn('[JoinApproval] settings read error:', e);
    return false;
  }
}

// 承認待ちの申請を作り、管理者に知らせる。すでに申請中なら何もしない (通知も重ねない)。
async function createJoinRequest(supabase: any, opts: {
  user: any;
  organizationId: string;
  organizationName: string;
  invitedBy: string | null;
  name?: string;
  via: 'code' | 'link' | 'signup';
}): Promise<{ error: any }> {
  const { user, organizationId, organizationName, invitedBy, via } = opts;
  const name = opts.name || user.user_metadata?.name || user.email || 'メンバー';
  const { data: existing } = await supabase
    .from('organization_join_requests')
    .select('user_id')
    .eq('organization_id', organizationId)
    .eq('user_id', user.id)
    .maybeSingle();
  if (existing) return { error: null };

  const { error } = await supabase
    .from('organization_join_requests')
    .insert({
      organization_id: organizationId,
      user_id: user.id,
      organization_name: organizationName,
      user_name: name,
      user_email: user.email || null,
      invited_by: invitedBy,
      via,
    });
  if (error) return { error };

  const { data: admins } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('organization_id', organizationId)
    .eq('role', 'admin');
  for (const a of admins || []) {
    await createNotification(
      supabase,
      a.user_id,
      organizationId,
      'join_request',
      '参加の申請が届きました',
      `${name}さんが${organizationName}への参加を申請しました`,
      user.id,
      name,
      undefined,
      '/members'
    );
  }
  return { error: null };
}

// 承認待ちになったときの応答。古いアプリは success と organization があると参加できたものとして
// 団体を一覧に足してしまうため、success は false にし、error にも同じ案内文を入れる (古いアプリはそれを表示する)。
function joinPendingBody(organizationName: string) {
  const msg = `${organizationName}への参加を申請しました。管理者が承認すると使えるようになります。`;
  return { success: false, pending: true, message: msg, error: msg, organizationName };
}

// 新しく加入したメンバーを、今日以降の「全員参加」の予定 (既存メンバー全員が参加者の予定) に加える。
// 加入そのものは済んでいるので、ここで失敗しても加入は取り消さず、ログだけ残す。
async function addNewMemberToEveryoneEvents(supabase: any, organizationId: string, userId: string): Promise<void> {
  try {
    const today = jstDate(Date.now());
    const events: any[] = [];
    for (let offset = 0; offset < 5000; offset += POSTGREST_MAX_ROWS) {
      const { data, error } = await supabase
        .from('events')
        .select('id, event_date, end_date')
        .eq('organization_id', organizationId)
        .or(`event_date.gte.${today},end_date.gte.${today}`)
        .order('id')
        .range(offset, offset + POSTGREST_MAX_ROWS - 1);
      if (error) throw new Error(`events の取得に失敗しました: ${error.message}`);
      events.push(...(data || []));
      if (!data || data.length < POSTGREST_MAX_ROWS) break;
    }
    if (events.length === 0) return;
    const { data: memberRows, error: memberErr } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId);
    if (memberErr) throw new Error(`organization_members の取得に失敗しました: ${memberErr.message}`);
    const participants = await selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', events.map((e) => e.id));
    const targetIds = pickEveryoneEventIds(
      events, participants, (memberRows || []).map((m: any) => m.user_id), userId, today,
    );
    for (let i = 0; i < targetIds.length; i += 500) {
      const rows = targetIds.slice(i, i + 500).map((eventId) => ({ event_id: eventId, user_id: userId }));
      const { error } = await supabase
        .from('event_participants')
        .upsert(rows, { onConflict: 'event_id,user_id', ignoreDuplicates: true });
      if (error) throw new Error(`event_participants の追加に失敗しました: ${error.message}`);
    }
    if (targetIds.length > 0) {
      console.log(`[EveryoneEvents] added user ${userId} to ${targetIds.length} event(s) in org ${organizationId}`);
    }
  } catch (e) {
    console.error('[EveryoneEvents] failed:', e);
  }
}

async function finalizePendingMembership(supabase: any, user: any): Promise<void> {
  if (!user?.email_confirmed_at) return;
  const key = `${PENDING_MEMBERSHIP_PREFIX}${user.id}`;
  const pending = await kv.get(key);
  if (!pending?.organizationId) return;

  const { data: existing } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('user_id', user.id)
    .eq('organization_id', pending.organizationId)
    .maybeSingle();

  if (!existing && await isJoinApprovalRequired(supabase, pending.organizationId)) {
    // 承認制の団体: 所属にはせず、承認待ちの申請にする
    const { error: reqError } = await createJoinRequest(supabase, {
      user,
      organizationId: pending.organizationId,
      organizationName: pending.organizationName,
      invitedBy: pending.invitedBy || null,
      name: pending.name,
      via: 'signup',
    });
    if (reqError) {
      // 次回のログインでやり直せるよう、保留情報は残す
      console.error('[Signup] create join request error:', reqError);
      return;
    }
  } else if (!existing) {
    const { error: memberError } = await supabase
      .from('organization_members')
      .insert({
        user_id: user.id,
        organization_id: pending.organizationId,
        organization_name: pending.organizationName,
        role: 'member',
        invited_by: pending.invitedBy || null,
      });
    if (memberError) {
      // 次回のログインでやり直せるよう、保留情報は残す
      console.error('[Signup] finalize membership error:', memberError);
      return;
    }
    await addNewMemberToEveryoneEvents(supabase, pending.organizationId, user.id);

    const name = pending.name || user.user_metadata?.name || 'メンバー';
    const { data: existingMembers } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', pending.organizationId)
      .neq('user_id', user.id);
    for (const member of existingMembers || []) {
      await createNotification(
        supabase,
        member.user_id,
        pending.organizationId,
        'new_member',
        '新メンバーが加入しました',
        `${name}さんが${pending.organizationName}に加入しました`,
        user.id,
        name,
        undefined,
        '/members'
      );
    }
  }
  await kv.del(key);
}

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
    const expectedDomain = '@takasaki-u.ac.jp';
    if (!email.toLowerCase().endsWith(expectedDomain)) {
      return c.json({ error: '学校配布のメールアドレス (学籍番号' + expectedDomain + ') で登録してください' }, 400);
    }

    if (password.length < 8) {
      return c.json({ error: "パスワードは8文字以上で入力してください" }, 400);
    }

    // 招待コードは任意。無い場合は、どの団体にも属さないアカウントを作る
    // (確認コードの後、団体を選ぶ画面で新しい団体を作るか、招待コードで参加する)
    if (inviteCode !== undefined && inviteCode !== null && typeof inviteCode !== 'string') {
      return c.json({ error: "招待コードの形式が正しくありません" }, 400);
    }
    const inviteCodeRaw = (inviteCode ?? '').trim();
    const hasInviteCode = inviteCodeRaw.length > 0;

    // 招待コードの検証（大文字小文字を区別せず、永続コードに対応）
    // 通常コードは大文字保存だが、永続コード "toryu2026" のような任意のキーも検索する
    let inviteCodeKey = `invite_code:${inviteCodeRaw}`;
    let inviteData: any = hasInviteCode ? await kv.get(inviteCodeKey) : null;
    if (hasInviteCode && !inviteData) {
      // 大文字版でも検索
      const upperKey = `invite_code:${inviteCodeRaw.toUpperCase()}`;
      if (upperKey !== inviteCodeKey) {
        inviteData = await kv.get(upperKey);
        if (inviteData) inviteCodeKey = upperKey;
      }
    }
    if (hasInviteCode && !inviteData) {
      // 小文字版でも検索
      const lowerKey = `invite_code:${inviteCodeRaw.toLowerCase()}`;
      if (lowerKey !== inviteCodeKey) {
        inviteData = await kv.get(lowerKey);
        if (inviteData) inviteCodeKey = lowerKey;
      }
    }

    if (hasInviteCode && !inviteData) {
      return c.json({ error: "無効な招待コードです" }, 400);
    }

    // 招待コードの有効期限と使用状況を確認（永続コードはスキップ）
    if (inviteData && !inviteData.permanent && inviteData.used) {
      return c.json({ error: "この招待コードは既に使用されています" }, 400);
    }

    if (inviteData && !inviteData.permanent && inviteData.expiresAt && new Date(inviteData.expiresAt) < new Date()) {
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
    const { data, error } = await createUnconfirmedSignupUser(supabase, {
      email: email,
      password: password,
      user_metadata: {
        name: name,
        organizations: inviteData ? [inviteData.organizationId] : [],
        ...(studentId ? { studentId } : {}),
        ...(faculty ? { faculty } : {}),
        ...(department ? { department } : {}),
        ...(grade ? { grade } : {}),
      },
    });

    if (error) {
      console.error('User creation error:', error);

      // Check for duplicate email
      if (error.message.includes('already registered')) {
        return c.json({ error: 'この学籍番号は既に登録されています' }, 400);
      }

      return c.json({ error: `ユーザー登録エラー: ${error.message}` }, 400);
    }

    if (!inviteData) {
      // 招待コードなしの登録: 団体への所属はなし
      console.log('User created without invite code:', { id: data.user.id });
      return c.json({
        success: true,
        message: 'ユーザー登録が完了しました',
        user: { id: data.user.id, email: data.user.email, name },
      });
    }

    // 団体への所属と既存メンバーへの通知は、メール確認後の初回ログインで行う (finalizePendingMembership)
    await kv.set(`${PENDING_MEMBERSHIP_PREFIX}${data.user.id}`, {
      organizationId: inviteData.organizationId,
      organizationName: inviteData.organizationName,
      invitedBy: inviteData.createdBy === 'system' ? null : inviteData.createdBy,
      name,
      createdAt: new Date().toISOString(),
    });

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

    console.log('Invite code generated for organization:', organizationId);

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

    console.log('Permanent invite code set for organization:', organizationId);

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

    // 承認制の団体は、所属にせず承認待ちの申請にする (招待コードの扱いは即参加と同じ)
    const needsApproval = await isJoinApprovalRequired(supabase, inviteData.organizationId);
    if (needsApproval) {
      const { error: reqError } = await createJoinRequest(supabase, {
        user,
        organizationId: inviteData.organizationId,
        organizationName: inviteData.organizationName,
        invitedBy: inviteData.createdBy === 'system' ? null : inviteData.createdBy,
        via: 'code',
      });
      if (reqError) {
        console.error('Create join request error:', reqError);
        return c.json({ error: '参加の申請に失敗しました' }, 500);
      }
    } else {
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
      await addNewMemberToEveryoneEvents(supabase, inviteData.organizationId, user.id);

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

    console.log(needsApproval ? 'User requested to join organization:' : 'User joined organization:', {
      userId: user.id,
      organizationId: inviteData.organizationId,
      permanent: !!inviteData.permanent,
    });

    if (needsApproval) {
      return c.json(joinPendingBody(inviteData.organizationName));
    }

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

// =====================================================
// 参加の承認 API (migration 050)
// =====================================================
async function requireOrgAdminFresh(c: any, organizationId: string) {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return { res: c.json({ error: 'Unauthorized' }, 401) };
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return { res: c.json({ error: 'Unauthorized' }, 401) };
  const { data: membership } = await supabase
    .from('organization_members').select('role, organization_name').eq('user_id', user.id)
    .eq('organization_id', organizationId).maybeSingle();
  if (!membership) return { res: c.json({ error: 'この団体のメンバーではありません' }, 403) };
  if (membership.role !== 'admin') return { res: c.json({ error: '管理者のみ操作可能です' }, 403) };
  return { supabase, user, organizationName: membership.organization_name as string };
}

// 承認制の設定と承認待ちの人数 (管理者のみ)
app.get("/make-server-04680042/organizations/:organizationId/join-settings", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const { data: row, error } = await g.supabase
      .from('organization_join_settings').select('approval_required')
      .eq('organization_id', organizationId).maybeSingle();
    if (error) return c.json({ error: '設定の取得に失敗しました' }, 500);
    const { count } = await g.supabase
      .from('organization_join_requests').select('user_id', { count: 'exact', head: true })
      .eq('organization_id', organizationId);
    return c.json({ success: true, approvalRequired: !!row?.approval_required, pendingCount: count || 0 });
  } catch (error) {
    console.error('Get join settings error:', error);
    return c.json({ error: '設定の取得に失敗しました' }, 500);
  }
});

app.put("/make-server-04680042/organizations/:organizationId/join-settings", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.approvalRequired !== 'boolean') return c.json({ error: '設定の値が正しくありません' }, 400);
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const { error } = await g.supabase
      .from('organization_join_settings')
      .upsert({
        organization_id: organizationId,
        approval_required: body.approvalRequired,
        updated_at: new Date().toISOString(),
        updated_by: g.user.id,
      }, { onConflict: 'organization_id' });
    if (error) {
      console.error('Update join settings error:', error);
      return c.json({ error: '設定の保存に失敗しました' }, 500);
    }
    return c.json({ success: true, approvalRequired: body.approvalRequired });
  } catch (error) {
    console.error('Update join settings error:', error);
    return c.json({ error: '設定の保存に失敗しました' }, 500);
  }
});

// 承認待ちの一覧 (管理者のみ)
app.get("/make-server-04680042/organizations/:organizationId/join-requests", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const { data, error } = await g.supabase
      .from('organization_join_requests')
      .select('user_id, user_name, user_email, via, created_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });
    if (error) return c.json({ error: '承認待ちの取得に失敗しました' }, 500);
    const requests = [];
    for (const r of (data || []) as any[]) {
      // 学年・学科は本人のプロフィール (user_metadata) から。取れなくても一覧は返す
      let meta: any = {};
      try {
        const { data: u } = await g.supabase.auth.admin.getUserById(r.user_id);
        meta = u?.user?.user_metadata || {};
      } catch (_) { /* 無視 */ }
      requests.push({
        userId: r.user_id,
        name: meta.name || r.user_name || '',
        email: r.user_email || '',
        via: r.via,
        requestedAt: r.created_at,
        grade: meta.grade || '',
        faculty: meta.faculty || '',
        department: meta.department || '',
      });
    }
    return c.json({ success: true, requests });
  } catch (error) {
    console.error('Get join requests error:', error);
    return c.json({ error: '承認待ちの取得に失敗しました' }, 500);
  }
});

// 承認する (管理者のみ)
app.post("/make-server-04680042/organizations/:organizationId/join-requests/:userId/approve", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const targetId = c.req.param('userId');
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const supabase = g.supabase;

    const { data: reqRow } = await supabase
      .from('organization_join_requests').select('*')
      .eq('organization_id', organizationId).eq('user_id', targetId).maybeSingle();
    if (!reqRow) return c.json({ error: 'この申請は見つかりません (ほかの管理者が対応済みの可能性があります)' }, 404);

    const orgName = g.organizationName || reqRow.organization_name || '';
    const { data: existing } = await supabase
      .from('organization_members').select('user_id')
      .eq('organization_id', organizationId).eq('user_id', targetId).maybeSingle();
    if (!existing) {
      const { error: insertError } = await supabase
        .from('organization_members')
        .insert({
          user_id: targetId,
          organization_id: organizationId,
          organization_name: orgName,
          role: 'member',
          invited_by: reqRow.invited_by || null,
        });
      if (insertError) {
        console.error('Approve join request insert error:', insertError);
        return c.json({ error: '承認に失敗しました' }, 500);
      }
    }
    await supabase.from('organization_join_requests').delete()
      .eq('organization_id', organizationId).eq('user_id', targetId);
    await addNewMemberToEveryoneEvents(supabase, organizationId, targetId);

    // user_metadata.organizations にも入れる (取得失敗時の予備の一覧で使われる)
    let name = reqRow.user_name || 'メンバー';
    try {
      const { data: u } = await supabase.auth.admin.getUserById(targetId);
      if (u?.user) {
        const meta = u.user.user_metadata || {};
        name = meta.name || name;
        const orgs: string[] = Array.isArray(meta.organizations) ? meta.organizations : [];
        if (!orgs.includes(organizationId)) {
          await supabase.auth.admin.updateUserById(targetId, {
            user_metadata: { ...meta, organizations: [...orgs, organizationId] },
          });
        }
      }
    } catch (e) { console.error('Approve join request metadata error:', e); }

    if (!existing) {
      const approverName = g.user.user_metadata?.name || '管理者';
      await createNotification(
        supabase, targetId, organizationId, 'join_approved',
        '参加が承認されました', `${orgName}に参加できるようになりました`,
        g.user.id, approverName, undefined, '/'
      );
      const { data: others } = await supabase
        .from('organization_members').select('user_id')
        .eq('organization_id', organizationId).neq('user_id', targetId);
      for (const m of others || []) {
        await createNotification(
          supabase, m.user_id, organizationId, 'new_member',
          '新メンバーが加入しました', `${name}さんが${orgName}に加入しました`,
          targetId, name, undefined, '/members'
        );
      }
    }
    return c.json({ success: true });
  } catch (error) {
    console.error('Approve join request error:', error);
    return c.json({ error: '承認に失敗しました' }, 500);
  }
});

// 見送る (管理者のみ)。申請を消すだけで、本人の団体一覧からは「承認待ち」が消える
app.post("/make-server-04680042/organizations/:organizationId/join-requests/:userId/reject", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const targetId = c.req.param('userId');
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const { data: deleted, error } = await g.supabase
      .from('organization_join_requests').delete()
      .eq('organization_id', organizationId).eq('user_id', targetId).select('user_id');
    if (error) return c.json({ error: '見送りに失敗しました' }, 500);
    if (!deleted || deleted.length === 0) return c.json({ error: 'この申請は見つかりません (ほかの管理者が対応済みの可能性があります)' }, 404);
    // 新規登録時に入れた予備の団体 ID を外す (所属していない団体を指したままにしない)
    try {
      const { data: u } = await g.supabase.auth.admin.getUserById(targetId);
      const meta = u?.user?.user_metadata || {};
      if (Array.isArray(meta.organizations) && meta.organizations.includes(organizationId)) {
        await g.supabase.auth.admin.updateUserById(targetId, {
          user_metadata: { ...meta, organizations: meta.organizations.filter((o: string) => o !== organizationId) },
        });
      }
    } catch (e) { console.error('Reject join request metadata error:', e); }
    return c.json({ success: true });
  } catch (error) {
    console.error('Reject join request error:', error);
    return c.json({ error: '見送りに失敗しました' }, 500);
  }
});

// 自分の承認待ち (団体選択画面に出す)
app.get("/make-server-04680042/users/join-requests", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { data, error } = await supabase
      .from('organization_join_requests')
      .select('organization_id, organization_name, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: true });
    // 表が無い (050 の適用前) ときは空として返す
    if (error) return c.json({ success: true, requests: [] });
    return c.json({
      success: true,
      requests: (data || []).map((r: any) => ({
        organizationId: r.organization_id,
        organizationName: r.organization_name || '',
        requestedAt: r.created_at,
      })),
    });
  } catch (error) {
    console.error('Get my join requests error:', error);
    return c.json({ error: '承認待ちの取得に失敗しました' }, 500);
  }
});

// 自分の申請を取り下げる
app.delete("/make-server-04680042/users/join-requests/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const { error } = await supabase
      .from('organization_join_requests').delete()
      .eq('organization_id', organizationId).eq('user_id', user.id);
    if (error) return c.json({ error: '取り下げに失敗しました' }, 500);
    return c.json({ success: true });
  } catch (error) {
    console.error('Cancel join request error:', error);
    return c.json({ error: '取り下げに失敗しました' }, 500);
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

// =====================
// 団体削除の実行ロジック
// 削除対象の台帳 (テーブル / Storage / KV) は docs/data-deletion.md に記載。
// テーブル・バケット・KV キーを追加したら台帳とこの関数の両方を更新すること。
// =====================

const ORG_DELETE_CHUNK = 100;
const ORG_DELETE_PAGE = 1000;
const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function orgDeleteChunks<T>(arr: T[], size = ORG_DELETE_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// 条件に合う行を全件取得する (ページング)。エラーは例外にして呼び出し側で記録する。
async function orgDeleteSelectAll(supabase: any, table: string, select: string, col: string, vals: string[]): Promise<any[]> {
  const rows: any[] = [];
  for (const chunk of orgDeleteChunks(vals)) {
    for (let from = 0; ; from += ORG_DELETE_PAGE) {
      const { data, error } = await supabase.from(table).select(select).in(col, chunk).range(from, from + ORG_DELETE_PAGE - 1);
      if (error) throw new Error(`${table} 取得: ${error.message}`);
      rows.push(...(data || []));
      if (!data || data.length < ORG_DELETE_PAGE) break;
    }
  }
  return rows;
}

async function orgDeleteIds(supabase: any, table: string, col: string, vals: string[]): Promise<string[]> {
  if (vals.length === 0) return [];
  return (await orgDeleteSelectAll(supabase, table, 'id', col, vals)).map((r) => r.id);
}

// col IN (vals) の行を削除する。vals が空なら何もしない。
async function orgDeleteIn(supabase: any, table: string, col: string, vals: string[]): Promise<void> {
  for (const chunk of orgDeleteChunks(vals)) {
    const { error } = await supabase.from(table).delete().in(col, chunk);
    if (error) throw new Error(`${table} 削除: ${error.message}`);
  }
}

// Storage のプレフィックス配下のファイルパスを再帰的に列挙する
async function orgDeleteListStorage(supabase: any, bucket: string, prefix: string, depth = 0): Promise<string[]> {
  if (depth > 6) return [];
  const paths: string[] = [];
  for (let offset = 0; ; offset += ORG_DELETE_PAGE) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: ORG_DELETE_PAGE, offset });
    if (error) throw new Error(`${bucket} 一覧取得: ${error.message}`);
    for (const entry of data || []) {
      const full = `${prefix}/${entry.name}`;
      // id が null のエントリはフォルダ
      if (entry.id === null || entry.id === undefined) {
        paths.push(...await orgDeleteListStorage(supabase, bucket, full, depth + 1));
      } else {
        paths.push(full);
      }
    }
    if (!data || data.length < ORG_DELETE_PAGE) break;
  }
  return paths;
}

async function orgDeleteRemoveStorage(supabase: any, bucket: string, paths: string[]): Promise<void> {
  for (const chunk of orgDeleteChunks(Array.from(new Set(paths.filter(Boolean))))) {
    const { error } = await supabase.storage.from(bucket).remove(chunk);
    if (error) throw new Error(`${bucket} 削除: ${error.message}`);
  }
}

// KV の key プレフィックスに一致する行を (key, value) で取得する。LIKE の _ と % はエスケープする。
async function orgDeleteKvScan(supabase: any, prefix: string): Promise<{ key: string; value: any }[]> {
  const pattern = prefix.replace(/[\\%_]/g, (m) => `\\${m}`) + '%';
  const rows: { key: string; value: any }[] = [];
  for (let from = 0; ; from += ORG_DELETE_PAGE) {
    const { data, error } = await supabase.from('kv_store_04680042').select('key, value').like('key', pattern).range(from, from + ORG_DELETE_PAGE - 1);
    if (error) throw new Error(`KV 検索(${prefix}): ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < ORG_DELETE_PAGE) break;
  }
  return rows;
}

// 団体のデータ (団体本体・メンバー行を除く) をすべて削除する。失敗した項目は failures に追加する。
// 削除順: 子テーブル → 親テーブル → Storage → KV。
async function purgeOrganizationData(supabase: any, organizationId: string, failures: string[]): Promise<void> {
  const org = organizationId;
  const step = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[OrgDelete] ${label} 失敗:`, msg);
      failures.push(`${label} (${msg})`);
    }
  };
  const delEq = async (table: string, col: string, val: string = org) => {
    const { error } = await supabase.from(table).delete().eq(col, val);
    if (error) throw new Error(`${table} 削除: ${error.message}`);
  };

  // --- 0. Storage の削除対象を DB 行が消える前に収集 (プレフィックス外に保存された古いパス対策) ---
  const explicitPaths: Record<string, string[]> = { 'receipts': [], 'meeting-minutes': [], 'manuals': [], 'chat-files': [] };
  await step('Storage パス収集', async () => {
    const fromTable = async (table: string, select: string, bucket: string, pick: (r: any) => (string | null | undefined)[]) => {
      const rows = await orgDeleteSelectAll(supabase, table, select, 'organization_id', [org]);
      for (const r of rows) for (const p of pick(r)) if (p) explicitPaths[bucket].push(p);
    };
    await fromTable('expense_receipts', 'file_path', 'receipts', (r) => [r.file_path]);
    await fromTable('meeting_minutes', 'pdf_path, image_paths', 'meeting-minutes', (r) => [r.pdf_path, ...(r.image_paths || [])]);
    await fromTable('board_posts', 'image_paths', 'meeting-minutes', (r) => r.image_paths || []);
    await fromTable('manuals', 'file_path', 'manuals', (r) => [r.file_path]);
    await fromTable('chat_messages', 'file_path', 'chat-files', (r) => [r.file_path]);
    await fromTable('user_stamps', 'file_path', 'chat-files', (r) => [r.file_path]);
  });

  // --- 1. 子テーブル → 親テーブル (ID を実クエリで解決してから .in() で削除) ---
  await step('ToDo 関連', async () => {
    const todoIds = await orgDeleteIds(supabase, 'todos', 'organization_id', [org]);
    for (const t of ['todo_comments', 'todo_assignees', 'subtasks']) await orgDeleteIn(supabase, t, 'todo_id', todoIds);
    await delEq('todo_comments', 'organization_id');
    await delEq('todos', 'organization_id');
    await delEq('todo_categories', 'organization_id');
  });

  await step('プロジェクト関連', async () => {
    const projectIds = await orgDeleteIds(supabase, 'projects', 'organization_id', [org]);
    const taskIds = await orgDeleteIds(supabase, 'project_tasks', 'project_id', projectIds);
    await orgDeleteIn(supabase, 'task_assignees', 'task_id', taskIds);
    await orgDeleteIn(supabase, 'task_comments', 'task_id', taskIds);
    await orgDeleteIn(supabase, 'project_tasks', 'project_id', projectIds);
    const noteIds = await orgDeleteIds(supabase, 'project_notes', 'project_id', projectIds);
    await orgDeleteIn(supabase, 'project_note_comments', 'note_id', noteIds);
    await orgDeleteIn(supabase, 'project_notes', 'project_id', projectIds);
    await orgDeleteIn(supabase, 'project_assignees', 'project_id', projectIds);
    await orgDeleteIn(supabase, 'project_comments', 'project_id', projectIds);
    await delEq('projects', 'organization_id');
  });

  await step('イベント関連', async () => {
    const eventIds = await orgDeleteIds(supabase, 'events', 'organization_id', [org]);
    for (const t of ['event_attendance', 'event_comments', 'event_hopefuls', 'event_participants', 'event_shared_organizations', 'event_minute_links']) {
      await orgDeleteIn(supabase, t, 'event_id', eventIds);
    }
    await delEq('event_minute_links', 'organization_id');
    // 他団体のイベントがこの団体に共有されている行
    await delEq('event_shared_organizations', 'shared_organization_id');
    await delEq('events', 'organization_id');
  });

  await step('議事録', async () => {
    await delEq('meeting_minute_drafts', 'organization_id');
    await delEq('meeting_minutes', 'organization_id');
    await delEq('meeting_minute_categories', 'organization_id');
  });

  await step('掲示板', async () => {
    const postIds = await orgDeleteIds(supabase, 'board_posts', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'board_comments', 'board_post_id', postIds);
    await orgDeleteIn(supabase, 'board_reactions', 'post_id', postIds);
    await delEq('board_reactions', 'organization_id');
    await delEq('board_posts', 'organization_id');
  });

  await step('お知らせ', async () => {
    const annIds = await orgDeleteIds(supabase, 'organization_announcements', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'announcement_reactions', 'announcement_id', annIds);
    await orgDeleteIn(supabase, 'announcement_reads', 'announcement_id', annIds);
    await delEq('announcement_reactions', 'organization_id');
    await delEq('announcement_reads', 'organization_id');
    await delEq('organization_announcements', 'organization_id');
  });

  await step('備品', async () => {
    const eqIds = await orgDeleteIds(supabase, 'equipment', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'equipment_history', 'equipment_id', eqIds);
    await delEq('equipment_history', 'organization_id');
    await delEq('equipment', 'organization_id');
    await delEq('equipment_categories', 'organization_id');
  });

  await step('マニュアル', async () => {
    const manualIds = await orgDeleteIds(supabase, 'manuals', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'manual_shared_members', 'manual_id', manualIds);
    await delEq('manuals', 'organization_id');
    await delEq('manual_categories', 'organization_id');
  });

  await step('会計 (予算・経費・領収書・収入)', async () => {
    const expenseIds = await orgDeleteIds(supabase, 'expense_requests', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'expense_receipts', 'expense_id', expenseIds);
    await orgDeleteIn(supabase, 'expense_purchases', 'expense_id', expenseIds);
    await delEq('expense_receipts', 'organization_id');
    await delEq('expense_purchases', 'organization_id');
    await delEq('expense_requests', 'organization_id');
    await delEq('income_receipts', 'organization_id');
    await delEq('income_receipt_settings', 'organization_id');
    await delEq('organization_fiscal_years', 'organization_id');
    await delEq('income_reports', 'organization_id');
    await delEq('budget_items', 'organization_id');
    await delEq('expense_categories', 'organization_id');
  });

  await step('チャット', async () => {
    const msgIds = await orgDeleteIds(supabase, 'chat_messages', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'chat_message_reactions', 'message_id', msgIds);
    await delEq('chat_messages', 'organization_id');
    const groupIds = await orgDeleteIds(supabase, 'chat_groups', 'organization_id', [org]);
    const gMsgIds = await orgDeleteIds(supabase, 'chat_group_messages', 'group_id', groupIds);
    await orgDeleteIn(supabase, 'chat_group_message_reactions', 'message_id', gMsgIds);
    await orgDeleteIn(supabase, 'chat_group_message_reads', 'message_id', gMsgIds);
    await orgDeleteIn(supabase, 'chat_group_messages', 'group_id', groupIds);
    await orgDeleteIn(supabase, 'chat_group_members', 'group_id', groupIds);
    await delEq('chat_groups', 'organization_id');
  });

  await step('スタンプ', async () => { await delEq('user_stamps', 'organization_id'); });

  await step('日程調整', async () => {
    const pollIds = await orgDeleteIds(supabase, 'schedule_polls', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'schedule_poll_responses', 'poll_id', pollIds);
    await delEq('schedule_polls', 'organization_id');
  });

  await step('アンケートフォーム (DB)', async () => {
    const formIds = await orgDeleteIds(supabase, 'survey_forms', 'organization_id', [org]);
    await orgDeleteIn(supabase, 'survey_form_responses', 'survey_id', formIds);
    await delEq('survey_form_responses', 'organization_id');
    await delEq('survey_forms', 'organization_id');
    await delEq('shared_surveys', 'source_organization_id');
    await delEq('shared_surveys', 'target_organization_id');
  });

  await step('Drive / ログ', async () => {
    // Gmail 機能は 2026-11 に廃止 (表は migration 052 で削除済み)
    for (const t of [
      'drive_uploads', 'google_login_records', 'organization_drive_pins', 'organization_drive_settings',
      'organization_totp_secrets', 'google_login_roster',
    ]) await delEq(t, 'organization_id');
  });

  await step('通知 / プッシュ購読', async () => {
    await delEq('notifications', 'organization_id');
    await delEq('push_subscriptions', 'organization_id');
  });

  await step('団体アイコン', async () => {
    await delEq('organization_icons', 'organization_id');
  });

  await step('参加の承認 (設定・承認待ち)', async () => {
    await delEq('organization_join_requests', 'organization_id');
    await delEq('organization_join_settings', 'organization_id');
  });

  await step('部署', async () => {
    await delEq('organization_member_departments', 'organization_id');
    await delEq('organization_departments', 'organization_id');
  });

  // 旧 uuid 系テーブル (団体 ID が UUID 形式のときのみ。非 UUID を渡すと型エラーになるため)
  if (ORG_UUID_RE.test(org)) {
    await step('旧テーブル (chat_rooms / members / notification_recipients)', async () => {
      await delEq('notification_recipients', 'org_id');
      await delEq('chat_rooms', 'org_id');
      await delEq('members', 'org_id');
    });
  }

  // --- 2. Storage (団体 ID プレフィックス配下 + DB に記録されていたパス) ---
  const buckets = ['receipts', 'meeting-minutes', 'manuals', 'equipment', 'chat-files', 'survey-files'];
  for (const bucket of buckets) {
    await step(`Storage(${bucket})`, async () => {
      const listed = await orgDeleteListStorage(supabase, bucket, org);
      await orgDeleteRemoveStorage(supabase, bucket, [...listed, ...(explicitPaths[bucket] || [])]);
    });
  }

  // --- 3. KV ---
  await step('KV (アンケート)', async () => {
    const surveys = (await kv.get(`surveys:${org}`)) || [];
    const keys: string[] = [`surveys:${org}`];
    for (const s of Array.isArray(surveys) ? surveys : []) {
      // 回答は旧配列 (survey_responses:{id}) と 1 件 1 キー (survey_response:{id}:{responseId}) の両方を消す
      if (s?.id) await deleteSurveyResponses(s.id);
      if (s?.public_token) keys.push(`survey_token:${s.public_token}`);
    }
    for (const chunk of orgDeleteChunks(keys)) await kv.mdel(chunk);
  });

  await step('KV (招待コード・招待リンク)', async () => {
    const keys: string[] = [];
    const codes = (await kv.get(`org_invite_codes:${org}`)) || [];
    for (const code of Array.isArray(codes) ? codes : []) keys.push(`invite_code:${code}`);
    const links = (await kv.get(`org_invite_links:${org}`)) || [];
    for (const token of Array.isArray(links) ? links : []) keys.push(`invite_link:${token}`);
    keys.push(`org_invite_codes:${org}`, `org_invite_links:${org}`);
    for (const chunk of orgDeleteChunks(keys)) await kv.mdel(chunk);
  });

  await step('KV (団体間接続)', async () => {
    const targets = (await kv.get(`org_connections:${org}`)) || [];
    const keys: string[] = [`org_connections:${org}`];
    for (const t of Array.isArray(targets) ? targets : []) {
      keys.push(`org_connection:${org}:${t}`, `org_connection:${t}:${org}`);
      // 相手団体の接続リストからこの団体を外す
      const list = (await kv.get(`org_connections:${t}`)) || [];
      if (Array.isArray(list) && list.includes(org)) {
        await kv.set(`org_connections:${t}`, list.filter((id: string) => id !== org));
      }
    }
    // 接続コード (値の organizationId が一致するもの)
    for (const row of await orgDeleteKvScan(supabase, 'org_connection_code:')) {
      if (row.value?.organizationId === org) keys.push(row.key);
    }
    for (const chunk of orgDeleteChunks(keys)) await kv.mdel(chunk);
  });

  await step('KV (タスク履歴)', async () => {
    const rows = await orgDeleteKvScan(supabase, `task_history:${org}:`);
    for (const chunk of orgDeleteChunks(rows.map((r) => r.key))) await kv.mdel(chunk);
  });
}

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

    console.log(`Starting organization deletion: ${organizationId}`);

    // user_metadata の掃除に使うため、メンバー一覧を先に取得しておく
    const { data: members, error: membersError } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId);
    if (membersError) {
      return c.json({ error: `団体メンバーの取得に失敗したため削除を中止しました: ${membersError.message}` }, 500);
    }

    // 団体のデータ (DB・Storage・KV) をすべて削除。失敗項目は failures に集める
    const failures: string[] = [];
    await purgeOrganizationData(supabase, organizationId, failures);

    // 途中で失敗した場合は団体本体とメンバーを残す (管理者が再実行できるように)
    if (failures.length > 0) {
      console.error('Organization deletion incomplete:', { organizationId, failures });
      return c.json({
        error: `団体データの削除を完了できませんでした。次の項目で失敗しました: ${failures.join(' / ')}。団体は削除されていません。時間をおいて再度お試しください。`,
        failures,
      }, 500);
    }

    // 最後にメンバーと団体本体を削除
    const finalFailures: string[] = [];
    {
      const { error } = await supabase.from('organization_members').delete().eq('organization_id', organizationId);
      if (error) finalFailures.push(`団体メンバー (${error.message})`);
    }
    if (finalFailures.length === 0 && ORG_UUID_RE.test(organizationId)) {
      const { error } = await supabase.from('organizations').delete().eq('id', organizationId);
      if (error) finalFailures.push(`団体本体 (${error.message})`);
    }
    if (finalFailures.length > 0) {
      console.error('Organization deletion final step failed:', { organizationId, finalFailures });
      return c.json({
        error: `団体データの削除を完了できませんでした。次の項目で失敗しました: ${finalFailures.join(' / ')}。時間をおいて再度お試しください。`,
        failures: finalFailures,
      }, 500);
    }

    // 削除リクエストを削除
    try {
      await kv.del(deleteRequestKey);
    } catch (e) {
      console.error('削除リクエストの削除に失敗:', e);
    }

    // 各メンバーの user_metadata から団体 ID を外す (失敗しても団体データは削除済みのため警告として返す)
    const warnings: string[] = [];
    for (const member of members || []) {
      try {
        const { data: { user: memberUser } } = await supabase.auth.admin.getUserById(member.user_id);
        if (!memberUser) continue;
        const currentOrgs = memberUser.user_metadata?.organizations || [];
        const newOrgs = currentOrgs.filter((id: string) => id !== organizationId);
        const { error: updateError } = await supabase.auth.admin.updateUserById(member.user_id, {
          user_metadata: { ...memberUser.user_metadata, organizations: newOrgs },
        });
        if (updateError) throw new Error(updateError.message);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error('メンバーのメタデータ更新エラー:', member.user_id, msg);
        warnings.push(`ユーザー ${member.user_id} のメタデータ更新 (${msg})`);
      }
    }

    console.log(`Organization deleted: ${organizationId}`);

    return c.json({
      success: true,
      message: '団体を削除しました',
      ...(warnings.length > 0 ? { warnings } : {}),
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

    const memberUserIds = members.map((m: { user_id: string }) => m.user_id);
    const [directory, kanaByUser] = await Promise.all([
      fetchMemberDirectory(supabase, memberUserIds),
      fetchMemberNameKana(supabase, memberUserIds),
    ]);
    const memberDetails = members.map(
      (member: { id: string; user_id: string; role: string; joined_at: string; position?: string }) => {
        const profile = directory.get(member.user_id);
        return {
          id: member.user_id,
          name: profile?.name || 'Unknown',
          nameKana: kanaByUser.get(member.user_id) || '',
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

// 部門名を変更（管理者のみ）。body: { name }
// 部門名は所属・ボード・案件などにも文字のまま入っているため、DB 関数 (migration 049) で 1 つのトランザクションとしてまとめて書き換える
app.put("/make-server-04680042/organizations/:organizationId/department-list/:deptId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const deptId = c.req.param('deptId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const body = await c.req.json().catch(() => ({}));
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: '部門名を入力してください' }, 400);
    if (name.length > 30) return c.json({ error: '部門名は30文字以内で入力してください' }, 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    // 重大操作: ログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    const { data: membership } = await supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle();
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (membership.role !== 'admin') return c.json({ error: '管理者のみ操作可能です' }, 403);

    const { data: dept } = await supabase
      .from('organization_departments').select('id, name')
      .eq('id', deptId).eq('organization_id', organizationId).maybeSingle();
    if (!dept) return c.json({ error: '部門が見つかりません' }, 404);
    if (dept.name === name) return c.json({ success: true, department: { id: dept.id, name } });

    const { error: rpcError } = await supabase.rpc('rename_organization_department', {
      p_organization_id: organizationId,
      p_old_name: dept.name,
      p_new_name: name,
    });
    if (rpcError) {
      const msg = String(rpcError.message || '');
      if (rpcError.code === '23505' || msg.includes('duplicate')) return c.json({ error: '同じ名前の部門がすでにあります' }, 409);
      if (rpcError.code === 'P0002' || msg.includes('not_found')) return c.json({ error: '部門が見つかりません' }, 404);
      console.error('Rename department error:', rpcError);
      return c.json({ error: '部門名の変更に失敗しました' }, 500);
    }

    return c.json({ success: true, department: { id: dept.id, name }, oldName: dept.name });
  } catch (error) {
    console.error('Rename department error:', error);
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
        // user_metadata は本人が書き換えられるので、自プロジェクトのアイコンの署名 URL 以外は返さない
        profileImageUrl: safeStoredAvatarUrl(uid, meta.profile_image_url || meta.profileImageUrl) || null,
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

    // 集計する年度 (?fiscalYear=2025。無ければ今の年度)。予定の年度 (events.fiscal_year) で分ける
    const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);

    // 部門所属 user_id
    const { data: assignments } = await supabase
      .from('organization_member_departments')
      .select('user_id')
      .eq('organization_id', organizationId)
      .eq('department', department);
    const userIds = (assignments || []).map((a: any) => a.user_id);
    if (userIds.length === 0) {
      return c.json({ success: true, fiscalYear, members: [] });
    }

    // その年度のイベント取得 (新しい順、終了済のもののみ)
    const nowIso = new Date().toISOString();
    const { data: events } = await supabase
      .from('events')
      .select('id, title, event_date, end_date, start_time, end_time, created_by, participants_only')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
      .order('event_date', { ascending: false });
    const endedEvents = (events || []).filter((e: any) => {
      // 終了時刻が現在より前のもの (= 開催済み) のみ対象
      const dateStr = (e.event_date || '').substring(0, 10);
      // 終了 <= 開始 の日またぎイベントは翌日終了として扱う
      const endAt = e.start_time && e.end_time
        ? getEventWindow(dateStr, e.start_time, e.end_time, e.end_date).end
        : new Date(`${dateStr}T${e.end_time || '23:59:59'}+09:00`);
      return endAt.toISOString() < nowIso;
    });

    // 限定公開 (participants_only) のイベントは作成者と参加者にだけ見せる (一覧 GET /events/:organizationId の
    // isVisible と同じ規則)。管理者・出席管理担当は出席マトリクスで全イベントを見られるので、ここでも全件を対象にする
    const canSeeAllEvents = membership.role === 'admin' || membership.role === 'attendance_manager';
    const limitedEventIds = canSeeAllEvents
      ? []
      : endedEvents
          .filter((e: any) => e.participants_only && e.created_by !== user.id)
          .map((e: any) => e.id);
    const myLimitedEventIds = new Set<string>();
    if (limitedEventIds.length > 0) {
      const myRows = await selectRowsIn(supabase, 'event_participants', 'event_id', 'event_id', limitedEventIds,
        (q) => q.eq('user_id', user.id));
      (myRows as Array<{ event_id: string }>).forEach((r) => myLimitedEventIds.add(r.event_id));
    }
    const hiddenEventIds = new Set(limitedEventIds.filter((id: string) => !myLimitedEventIds.has(id)));
    const eventList = endedEvents.filter((e: any) => !hiddenEventIds.has(e.id));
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
          // user_metadata は本人が書き換えられるので、自プロジェクトのアイコンの署名 URL 以外は返さない
          profileImageUrl: safeStoredAvatarUrl(uid, meta.profile_image_url || meta.profileImageUrl) || null,
          totalCount: myEvents.length,
          attendedCount,
          absentCount: myEvents.length - attendedCount,
          events: myEvents,
        };
      })
      .filter((m: any) => m !== null);

    // 名前順
    members.sort((a: any, b: any) => a.name.localeCompare(b.name, 'ja'));

    return c.json({ success: true, fiscalYear, members });
  } catch (error: any) {
    console.error('Get dept attendance history error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// 議事録 API
// - 全団体: カテゴリ (各団体が自分で登録)
// =====================================================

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

    // カテゴリ名を取得し、このカテゴリを使っている議事録があれば削除させない
    // (議事録はカテゴリ名の文字列で紐付くため、削除すると一覧から開けなくなる)
    const { data: category, error: categoryError } = await supabase
      .from('meeting_minute_categories')
      .select('name')
      .eq('id', categoryId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (categoryError) {
      console.error('Fetch category error:', categoryError);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }
    if (!category) return c.json({ error: 'カテゴリが見つかりません' }, 404);

    const { data: minutesUsingCategory, error: usageError } = await supabase
      .from('meeting_minutes')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('department', category.name)
      .limit(1);
    if (usageError) {
      console.error('Check category usage error:', usageError);
      return c.json({ error: 'カテゴリの削除に失敗しました' }, 500);
    }
    if (minutesUsingCategory && minutesUsingCategory.length > 0) {
      return c.json({ error: 'このカテゴリを使用している議事録があるため削除できません' }, 400);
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
      .from('meeting_minutes').select('created_by, pdf_path, image_paths')
      .eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
    if (!minute) return c.json({ error: '議事録が見つかりません' }, 404);
    // 作成者または管理者のみ削除可
    if (minute.created_by !== user.id && membership.role !== 'admin') {
      return c.json({ error: '削除権限がありません' }, 403);
    }

    // 先に DB 行を削除する (失敗したときに PDF だけ失われないように)
    const { error: delErr } = await supabase
      .from('meeting_minutes').delete()
      .eq('id', minuteId).eq('organization_id', organizationId);
    if (delErr) {
      console.error('Delete minute error:', delErr);
      return c.json({ error: '削除に失敗しました' }, 500);
    }

    // 行を消した後に PDF と添付画像を Storage から削除する。失敗はログのみで、リクエストは失敗させない
    const storagePaths: string[] = [
      ...(minute.pdf_path ? [minute.pdf_path] : []),
      ...(Array.isArray(minute.image_paths) ? (minute.image_paths as string[]) : []),
    ].filter((p) => typeof p === 'string' && p);
    if (storagePaths.length > 0) {
      try {
        const { error: removeErr } = await supabase.storage.from('meeting-minutes').remove(storagePaths);
        if (removeErr) console.error('[Minutes] storage remove error:', removeErr, storagePaths);
      } catch (e) {
        console.error('[Minutes] storage remove exception:', e, storagePaths);
      }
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

// ---- リアクションの絵文字の検査（ボード・全体通知で共用） ----
// 好きな絵文字を選べるが、受け付けるのは「絵文字1つ」だけ（長い文字列や普通の文字は拒否）。
// フロント（src/utils/emoji.ts）の isReactionEmoji / MAX_REACTIONS_PER_USER と必ず揃えること。
const MAX_REACTIONS_PER_USER = 10;
let RGI_EMOJI_RE: RegExp | null = null;
try {
  // 起動時に失敗して関数全体が落ちないよう、使えない環境では下の判定に切り替える
  RGI_EMOJI_RE = new RegExp('^\\p{RGI_Emoji}$', 'v');
} catch {
  RGI_EMOJI_RE = null;
}
const EMOJI_PARTS_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3)+$/u;
const EMOJI_HAS_PICTO_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
function isReactionEmoji(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32) return false;
  if (RGI_EMOJI_RE) return RGI_EMOJI_RE.test(value);
  if (!EMOJI_PARTS_RE.test(value) || !EMOJI_HAS_PICTO_RE.test(value)) return false;
  let n = 0;
  for (const _ of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(value)) n++;
  return n === 1;
}

// ---- ボード絵文字リアクション（匿名） ----
// DDL(適用済み): board_reactions(post_id uuid FK ON DELETE CASCADE, user_id uuid,
//   organization_id text, emoji text, created_at, PRIMARY KEY(post_id,user_id,emoji))
//   RLS: SELECT は authenticated かつ user_id=auth.uid()（自分の行のみ＝匿名）、
//        書き込みは service_role のみ（この /react 経由）。
//   集計は SECURITY DEFINER の RPC board_reaction_counts で emoji ごとの件数のみ返す。
// body: { emoji: string, reacted: boolean } — reacted=true で付与、false で解除（トグル）
// emoji は絵文字1つなら自由（isReactionEmoji）。1人1投稿あたり MAX_REACTIONS_PER_USER 種類まで。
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
    if (!isReactionEmoji(emoji)) return c.json({ error: '不正なリアクションです' }, 400);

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
      const { data: mineRows, error: mineErr } = await supabase
        .from('board_reactions').select('emoji').eq('post_id', postId).eq('user_id', user.id);
      if (mineErr) {
        console.error('[Board] reaction count error:', mineErr);
        return c.json({ error: `リアクションに失敗しました: ${mineErr.message}` }, 500);
      }
      const mine = (mineRows || []).map((r: any) => r.emoji);
      if (!mine.includes(emoji) && mine.length >= MAX_REACTIONS_PER_USER) {
        return c.json({ error: `1つの投稿に付けられるリアクションは${MAX_REACTIONS_PER_USER}種類までです` }, 400);
      }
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

// 指定したメンバーが団体の「最後の管理者」かどうか。
// 管理者が 0 人になると、招待コードの発行・役割変更・団体削除が誰もできず復旧できなくなるため、
// 退出・除外・降格の前に確認する。
async function isLastOrgAdmin(supabase: any, organizationId: string, userId: string): Promise<boolean> {
  const { data: admins, error } = await supabase
    .from('organization_members')
    .select('user_id')
    .eq('organization_id', organizationId)
    .eq('role', 'admin');
  if (error) throw error;
  const list = (admins || []) as Array<{ user_id: string }>;
  return list.some((a) => a.user_id === userId) && list.length <= 1;
}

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

    if (!targetMembership) {
      return c.json({ error: 'メンバーが見つかりません' }, 404);
    }

    const oldRole = targetMembership?.role;
    const orgName = targetMembership?.organization_name || '団体';

    // 最後の管理者を管理者以外に変えると、団体を管理できる人がいなくなるので止める
    if (oldRole === 'admin' && role !== 'admin' && await isLastOrgAdmin(supabase, organizationId, targetUserId)) {
      return c.json({ error: 'この団体の管理者がいなくなるため、役割を変更できません。先に別のメンバーを管理者にしてください。', code: 'LAST_ADMIN' }, 400);
    }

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

    // 最後の管理者は退出・除外できない (団体を管理できる人がいなくなるため。アカウント削除と同じ扱い)
    if (await isLastOrgAdmin(supabase, organizationId, targetUserId)) {
      return c.json({
        error: user.id === targetUserId
          ? 'あなたはこの団体の唯一の管理者のため退出できません。先に別のメンバーを管理者にしてください。'
          : 'この団体の唯一の管理者のため削除できません。',
        code: 'LAST_ADMIN',
      }, 400);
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

    // メール確認後の初回ログイン: 登録時に保留した団体所属を反映する (失敗しても一覧の取得は続ける)
    try {
      await finalizePendingMembership(supabase, user);
    } catch (e) {
      console.error('[Signup] finalize pending membership failed:', e);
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

    // 団体アイコンは画像そのものではなく「版」(更新日時) だけを返す。端末は版が変わったときだけ
    // GET /organizations/:id/icon で取り直す。表が無い・読めないときはアイコンなし扱いにして一覧は返す。
    const iconVersionByOrg = new Map<string, string>();
    const orgIds = Array.from(new Set(memberships.map((m: { organization_id: string }) => m.organization_id).filter(Boolean)));
    if (orgIds.length > 0) {
      const { data: icons, error: iconsError } = await supabase
        .from('organization_icons')
        .select('organization_id, updated_at')
        .in('organization_id', orgIds);
      if (iconsError) {
        console.warn('Organization icons fetch error:', iconsError.message);
      } else {
        for (const row of (icons || []) as Array<{ organization_id: string; updated_at: string }>) {
          iconVersionByOrg.set(row.organization_id, String(new Date(row.updated_at).getTime()));
        }
      }
    }

    const organizations = memberships.map((m: { organization_id: string; organization_name: string; role: string }) => ({
      id: m.organization_id,
      name: m.organization_name,
      role: m.role,
      iconVersion: iconVersionByOrg.get(m.organization_id) ?? null,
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
// 団体アイコン API
// =====================================================
// 画像は端末で正方形に縮めた data URL を organization_icons (migration 046) に 1 団体 1 枚で持つ。
// 読むのは団体のメンバー、設定・削除は管理者だけ。

const ORG_ICON_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const ORG_ICON_MAX_CHARS = 200000;

app.get("/make-server-04680042/organizations/:organizationId/icon", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (!role) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data, error } = await supabase
      .from('organization_icons')
      .select('image_data, updated_at')
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) {
      console.error('Organization icon fetch error:', error);
      return c.json({ error: '団体アイコンの取得に失敗しました' }, 500);
    }
    return c.json({
      success: true,
      icon: data?.image_data ?? null,
      version: data ? String(new Date(data.updated_at).getTime()) : null,
    });
  } catch (error) {
    console.error('Get organization icon error:', error);
    return c.json({ error: '団体アイコンの取得中にエラーが発生しました' }, 500);
  }
});

app.put("/make-server-04680042/organizations/:organizationId/icon", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const organizationId = c.req.param('organizationId');
    const body = await c.req.json().catch(() => null);
    const image = body && typeof body.image === 'string' ? body.image : '';
    if (!image || image.length > ORG_ICON_MAX_CHARS || !ORG_ICON_DATA_URL_RE.test(image)) {
      return c.json({ error: '画像の形式または大きさが正しくありません' }, 400);
    }
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (role !== 'admin') return c.json({ error: '管理者権限が必要です' }, 403);

    const updatedAt = new Date().toISOString();
    const { error } = await supabase
      .from('organization_icons')
      .upsert({ organization_id: organizationId, image_data: image, updated_at: updatedAt, updated_by: user.id }, { onConflict: 'organization_id' });
    if (error) {
      console.error('Organization icon save error:', error);
      return c.json({ error: '団体アイコンの保存に失敗しました' }, 500);
    }
    return c.json({ success: true, version: String(new Date(updatedAt).getTime()) });
  } catch (error) {
    console.error('Put organization icon error:', error);
    return c.json({ error: '団体アイコンの保存中にエラーが発生しました' }, 500);
  }
});

// 団体名の変更 (管理者のみ)。団体名は所属の行 (organization_members.organization_name) ごとに持っているので全員分を直し、
// 承認待ちの申請・招待コード・招待リンク・メール確認待ちの登録に入っている団体名もそろえる
// (そのまま残すと、あとから参加した人の所属に古い団体名が入るため)。
app.put("/make-server-04680042/organizations/:organizationId/name", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: '団体名を入力してください' }, 400);
    if (name.length > 50) return c.json({ error: '団体名は50文字以内で入力してください' }, 400);
    const g = await requireOrgAdminFresh(c, organizationId);
    if (g.res) return g.res;
    const supabase = g.supabase;
    if (g.organizationName === name) return c.json({ success: true, name });

    const { error: memberError } = await supabase
      .from('organization_members').update({ organization_name: name })
      .eq('organization_id', organizationId);
    if (memberError) {
      console.error('Rename organization (members) error:', memberError);
      return c.json({ error: '団体名の変更に失敗しました' }, 500);
    }

    // ここから下は失敗しても団体名の変更自体は済んでいるので、記録だけ残して続ける
    const { error: reqError } = await supabase
      .from('organization_join_requests').update({ organization_name: name })
      .eq('organization_id', organizationId);
    if (reqError) console.error('Rename organization (join requests) error:', reqError);

    try {
      const codes: string[] = (await kv.get(`org_invite_codes:${organizationId}`)) || [];
      const tokens: string[] = (await kv.get(`org_invite_links:${organizationId}`)) || [];
      const keys = [...codes.map(code => `invite_code:${code}`), ...tokens.map(t => `invite_link:${t}`)];
      if (keys.length > 0) {
        const byKey = await kvGetMany(supabase, keys);
        const setKeys: string[] = [];
        const setValues: any[] = [];
        for (const [k, v] of byKey) {
          if (v && v.organizationId === organizationId && v.organizationName !== name) {
            setKeys.push(k);
            setValues.push({ ...v, organizationName: name });
          }
        }
        if (setKeys.length > 0) await kv.mset(setKeys, setValues);
      }
    } catch (e) {
      console.error('Rename organization (invites) error:', e);
    }

    try {
      const { data: rows } = await supabase
        .from('kv_store_04680042').select('key, value')
        .like('key', `${PENDING_MEMBERSHIP_PREFIX}%`)
        .eq('value->>organizationId', organizationId);
      const pend = (rows || []) as Array<{ key: string; value: any }>;
      if (pend.length > 0) {
        await kv.mset(pend.map(r => r.key), pend.map(r => ({ ...r.value, organizationName: name })));
      }
    } catch (e) {
      console.error('Rename organization (pending signups) error:', e);
    }

    console.log('Organization renamed:', { organizationId, by: g.user.id });
    return c.json({ success: true, name });
  } catch (error) {
    console.error('Rename organization error:', error);
    return c.json({ error: '団体名の変更中にエラーが発生しました' }, 500);
  }
});

app.delete("/make-server-04680042/organizations/:organizationId/icon", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (role !== 'admin') return c.json({ error: '管理者権限が必要です' }, 403);

    const { error } = await supabase.from('organization_icons').delete().eq('organization_id', organizationId);
    if (error) {
      console.error('Organization icon delete error:', error);
      return c.json({ error: '団体アイコンの削除に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error) {
    console.error('Delete organization icon error:', error);
    return c.json({ error: '団体アイコンの削除中にエラーが発生しました' }, 500);
  }
});

// =====================================================
// イベント API
// =====================================================

// イベントの参加者・参加希望者として一度に受け付ける user_id の上限 (重複除去後)。
// 最大の団体でも 100 名程度なので、これを超える指定は不正な入力として 400 にする。
const EVENT_MEMBER_IDS_MAX = 500;

// 参加者 / 参加希望者として送られてきた user_id の配列を正規化する (文字列化・空と重複の除去)。
// 配列でなければ空配列 (= 従来どおり「誰もいない」扱い)。上限を超えたら null を返す (呼び出し側で 400)。
function normalizeEventUserIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return [];
  const ids = Array.from(new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean)));
  return ids.length > EVENT_MEMBER_IDS_MAX ? null : ids;
}

// user_id の配列から、団体のメンバーであるものだけを元の順序で返す。
// keepIds (すでに登録済みの参加者など) は、その後に団体を抜けていても編集で黙って外さないようそのまま残す。
// メンバー判定は selectRowsIn で取る (素の .in() は 1000 行で黙って欠ける)。取得に失敗したら例外。
async function filterEventOrgMembers(
  supabase: any,
  organizationId: string,
  userIds: string[],
  keepIds: string[] = [],
): Promise<string[]> {
  const keep = new Set(keepIds);
  const candidates = userIds.filter((id) => !keep.has(id) && UUID_PATTERN.test(id));
  const rows = candidates.length > 0
    ? await selectRowsIn(supabase, 'organization_members', 'user_id', 'user_id', candidates,
        (q) => q.eq('organization_id', organizationId))
    : [];
  const members = new Set((rows as Array<{ user_id: string }>).map((r) => r.user_id));
  return userIds.filter((id) => keep.has(id) || members.has(id));
}

// イベントの共有先 (event_shared_organizations) として一度に受け付ける団体数の上限 (重複除去後)。
// カレンダーの「◯◯から共有」に出す先なので、これを超える指定は不正な入力として 400 にする。
const EVENT_SHARED_ORGS_MAX = 20;
// 団体 ID の形式。実際の ID は既存団体の org-001 などと、団体作成 (POST /organizations/create) が作る org-<8 桁の 16 進>。
// これに合わない文字列は .in() に渡さず 400 にする
const EVENT_SHARED_ORG_ID_RE = /^org-[0-9A-Za-z_-]{1,60}$/;

// 共有先として送られてきた団体 ID を検証する。配列でなければ空配列 (= 従来どおり「共有なし」扱い)。
// 文字列化・空と重複を除き、イベント自身の団体は外す。団体 ID の形式 (EVENT_SHARED_ORG_ID_RE) に合わないものを
// 含む場合はエラーを返す (呼び出し側で 400)。受け付けるのは
//  (a) このイベントですでに共有済みの団体 (alreadySharedIds。編集フォームは既存の共有先をそのまま送り直す)
//  (b) 呼び出し者が所属している団体
// だけで、それ以外を含む場合はエラーを返す (呼び出し側で 400)。任意の団体のカレンダーに
// 「◯◯から共有」としてイベントを送り込めないようにするため。所属の取得に失敗したら例外。
async function validateEventSharedOrgIds(
  supabase: any,
  userId: string,
  eventOrganizationId: string,
  raw: unknown,
  alreadySharedIds: string[] = [],
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  if (!Array.isArray(raw)) return { ok: true, ids: [] };
  const ids = Array.from(new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean)))
    .filter((id) => id !== eventOrganizationId);
  if (ids.length > EVENT_SHARED_ORGS_MAX) {
    return { ok: false, error: `共有先は${EVENT_SHARED_ORGS_MAX}団体までしか指定できません` };
  }
  if (ids.some((id) => !EVENT_SHARED_ORG_ID_RE.test(id))) {
    return { ok: false, error: '共有先の団体 ID が不正です' };
  }
  const allowed = new Set(alreadySharedIds);
  const candidates = ids.filter((id) => !allowed.has(id));
  if (candidates.length > 0) {
    const rows = await selectRowsIn(supabase, 'organization_members', 'organization_id', 'organization_id', candidates,
      (q) => q.eq('user_id', userId));
    (rows as Array<{ organization_id: string }>).forEach((r) => allowed.add(r.organization_id));
  }
  if (ids.some((id) => !allowed.has(id))) {
    return { ok: false, error: '共有先に指定できない団体が含まれています' };
  }
  return { ok: true, ids };
}

// /events/:organizationId/:eventId 配下のルートの共通アクセス判定。次をすべて満たすときだけイベントを返す。
//  - 呼び出し者がパスの団体 (organizationId) のメンバー
//  - イベントが存在する
//  - イベントがパスの団体のもの。sameOrgOnly でなければ、パスの団体に共有されたイベント (カレンダーの
//    「◯◯から共有」) と、呼び出し者がイベントの団体にも所属しているイベント (カレンダーの「他団体の
//    イベント」表示) も可。フロントはどちらも表示中の団体 ID をパスに入れて呼ぶため
//  - 限定公開 (participants_only) のイベントは作成者と参加者のみ (一覧 GET /events/:organizationId の isVisible と同じ規則)
// eventRole はイベントの団体での呼び出し者の役割 (所属していなければ null)。書き込み系の権限はこちらで判定する。
type EventAccess =
  | { ok: true; event: any; role: string; eventRole: string | null; isParticipant: boolean }
  | { ok: false; status: 403 | 404; error: string };

async function resolveEventAccess(
  supabase: any,
  userId: string,
  organizationId: string,
  eventId: string,
  opts: { sameOrgOnly?: boolean } = {},
): Promise<EventAccess> {
  const role = await getOrgMemberRole(supabase, userId, organizationId);
  if (!role) return { ok: false, status: 403, error: 'この団体のメンバーではありません' };

  const { data: event, error: eventError } = await supabase
    .from('events')
    .select('id, organization_id, created_by, participants_only, event_date, end_date, start_time, end_time')
    .eq('id', eventId)
    .maybeSingle();
  if (eventError || !event) return { ok: false, status: 404, error: 'イベントが見つかりません' };

  let eventRole: string | null = role;
  if (event.organization_id !== organizationId) {
    if (opts.sameOrgOnly) return { ok: false, status: 403, error: 'このイベントへのアクセス権がありません' };
    eventRole = await getOrgMemberRole(supabase, userId, event.organization_id);
    if (!eventRole) {
      const { data: shared, error: sharedError } = await supabase
        .from('event_shared_organizations')
        .select('event_id')
        .eq('event_id', eventId)
        .eq('shared_organization_id', organizationId)
        .limit(1);
      if (sharedError || !shared || shared.length === 0) {
        return { ok: false, status: 403, error: 'このイベントへのアクセス権がありません' };
      }
    }
  }

  const { data: participantRows } = await supabase
    .from('event_participants')
    .select('user_id')
    .eq('event_id', eventId)
    .eq('user_id', userId)
    .limit(1);
  const isParticipant = !!participantRows && participantRows.length > 0;
  if (event.participants_only && event.created_by !== userId && !isParticipant) {
    return { ok: false, status: 403, error: 'このイベントへのアクセス権がありません' };
  }

  return { ok: true, event, role, eventRole, isParticipant };
}

// イベント一覧取得エンドポイント
// =====================================================
// カレンダーの購読用URL (migration 048)
// =====================================================
// 端末のカレンダーに「URLで追加」してもらうと、スケジュールの予定が自動で入り、変更・削除も反映される。
// カレンダーのアプリはログインできないので、人ごとの秘密の鍵を URL に入れて本人を見分ける。
//   GET    /calendar-feed/settings  … 自分の購読の状態 (鍵・参加する予定だけか)。無ければ feed: null
//   POST   /calendar-feed/settings  … 購読を始める / 鍵を作り直す (regenerate) / 参加する予定だけにする (onlyParticipating)
//   DELETE /calendar-feed/settings  … 購読をやめる (URL が使えなくなる)
//   GET    /calendar-feed/<鍵>.ics  … 予定ファイル。トークン不要。画面からは https://kendai-works.vercel.app/cal/<鍵>.ics で配る
// 中身は配信のたびに作る。今入っている団体の予定だけを、アプリと同じ見え方の決まりで出す (calendar_feed.ts)。
// 期間は 90 日前から先のすべて (年度は問わない)。
const CALENDAR_FEED_PAST_DAYS = 90;
const CALENDAR_FEED_MAX_EVENTS = 5000;

function newCalendarFeedToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function calendarFeedView(row: any) {
  if (!row) return null;
  return {
    token: row.token,
    onlyParticipating: !!row.only_participating,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastFetchedAt: row.last_fetched_at,
  };
}

async function calendarFeedUser(c: any) {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return { error: c.json({ error: 'Unauthorized: トークンが必要です' }, 401) };
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );
  const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
  if (authError || !user) return { error: c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401) };
  return { supabase, user };
}

app.get('/make-server-04680042/calendar-feed/settings', async (c) => {
  try {
    const auth = await calendarFeedUser(c);
    if ('error' in auth) return auth.error;
    const { data, error } = await auth.supabase
      .from('calendar_feed_tokens')
      .select('token, only_participating, created_at, updated_at, last_fetched_at')
      .eq('user_id', auth.user.id)
      .maybeSingle();
    if (error) throw error;
    return c.json({ success: true, feed: calendarFeedView(data) });
  } catch (error) {
    console.error('calendar feed settings error:', error);
    return c.json({ error: '購読の状態を取得できませんでした' }, 500);
  }
});

app.post('/make-server-04680042/calendar-feed/settings', async (c) => {
  try {
    const auth = await calendarFeedUser(c);
    if ('error' in auth) return auth.error;
    const body = await c.req.json().catch(() => ({}));
    const regenerate = body?.regenerate === true;
    const onlyParticipating = typeof body?.onlyParticipating === 'boolean' ? body.onlyParticipating : undefined;

    const { data: existing, error: readError } = await auth.supabase
      .from('calendar_feed_tokens')
      .select('token, only_participating')
      .eq('user_id', auth.user.id)
      .maybeSingle();
    if (readError) throw readError;

    const now = new Date().toISOString();
    const row = {
      user_id: auth.user.id,
      token: !existing || regenerate ? newCalendarFeedToken() : existing.token,
      only_participating: onlyParticipating ?? !!existing?.only_participating,
      updated_at: now,
      ...(existing ? {} : { created_at: now }),
      ...(regenerate ? { last_fetched_at: null } : {}),
    };
    const { data, error } = await auth.supabase
      .from('calendar_feed_tokens')
      .upsert(row, { onConflict: 'user_id' })
      .select('token, only_participating, created_at, updated_at, last_fetched_at')
      .single();
    if (error) throw error;
    return c.json({ success: true, feed: calendarFeedView(data) });
  } catch (error) {
    console.error('calendar feed update error:', error);
    return c.json({ error: '購読の設定を保存できませんでした' }, 500);
  }
});

app.delete('/make-server-04680042/calendar-feed/settings', async (c) => {
  try {
    const auth = await calendarFeedUser(c);
    if ('error' in auth) return auth.error;
    const { error } = await auth.supabase.from('calendar_feed_tokens').delete().eq('user_id', auth.user.id);
    if (error) throw error;
    return c.json({ success: true, feed: null });
  } catch (error) {
    console.error('calendar feed delete error:', error);
    return c.json({ error: '購読をやめられませんでした' }, 500);
  }
});

app.get('/make-server-04680042/calendar-feed/:file', async (c) => {
  const token = parseFeedFile(c.req.param('file'));
  if (!token) return c.text('Not Found', 404);
  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: feed, error: feedError } = await supabase
      .from('calendar_feed_tokens')
      .select('user_id, only_participating, last_fetched_at')
      .eq('token', token)
      .maybeSingle();
    if (feedError) throw feedError;
    if (!feed) return c.text('Not Found', 404);
    const userId: string = feed.user_id;

    // 今入っている団体
    const { data: memberships, error: memberError } = await supabase
      .from('organization_members')
      .select('organization_id, organization_name')
      .eq('user_id', userId);
    if (memberError) throw memberError;
    const orgNames = new Map<string, string>();
    (memberships || []).forEach((m: any) => { if (m.organization_id) orgNames.set(m.organization_id, m.organization_name || ''); });
    const orgIds = Array.from(orgNames.keys());

    // 90 日前 (日本時間) から先の予定
    const jstToday = new Date(Date.now() + 9 * 3600000);
    jstToday.setUTCDate(jstToday.getUTCDate() - CALENDAR_FEED_PAST_DAYS);
    const fromDate = jstToday.toISOString().slice(0, 10);
    const events: FeedEventRow[] = [];
    if (orgIds.length > 0) {
      for (let offset = 0; offset < CALENDAR_FEED_MAX_EVENTS; offset += POSTGREST_MAX_ROWS) {
        const { data, error } = await supabase
          .from('events')
          .select('id, organization_id, title, description, event_date, end_date, start_time, end_time, location, created_by, participants_only, created_at, updated_at')
          .in('organization_id', orgIds)
          // 90 日前より前に始まって、まだ続いている複数日の予定も含める
          .or(`event_date.gte.${fromDate},end_date.gte.${fromDate}`)
          .order('event_date', { ascending: true })
          .order('id', { ascending: true })
          .range(offset, offset + POSTGREST_MAX_ROWS - 1);
        if (error) throw error;
        events.push(...(data || []));
        if (!data || data.length < POSTGREST_MAX_ROWS) break;
      }
    }

    // 自分が参加者に入っている予定
    const joined = await selectRowsIn(
      supabase, 'event_participants', 'event_id', 'event_id', events.map((e) => e.id),
      (q: any) => q.eq('user_id', userId),
    );
    const joinedIds = new Set<string>((joined || []).map((r: any) => r.event_id));
    const me = new Set([userId]);
    const visible = events.filter((ev) => isFeedEventVisible(ev, userId, joinedIds.has(ev.id) ? me : undefined, !!feed.only_participating));

    const ics = buildFeedIcs(visible, {
      calendarName: orgNames.size === 1 ? `${Array.from(orgNames.values())[0]} (KENDAI WORKS)` : 'KENDAI WORKS',
      orgNameById: orgNames.size > 1 ? orgNames : undefined,
    });

    // 最後に取りに来た時刻 (画面で「つながっているか」を見せる)。10 分に 1 回だけ書く
    const last = feed.last_fetched_at ? new Date(feed.last_fetched_at).getTime() : 0;
    if (Date.now() - last > 10 * 60000) {
      supabase.from('calendar_feed_tokens').update({ last_fetched_at: new Date().toISOString() }).eq('token', token)
        .then(({ error }: any) => { if (error) console.error('calendar feed touch error:', error); });
    }

    return c.body(ics, 200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="kendai-works.ics"',
      'Cache-Control': 'private, max-age=900',
    });
  } catch (error) {
    console.error('calendar feed error:', error);
    return c.text('Internal Server Error', 500);
  }
});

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

    // 見る年度 (指定が無ければ今の年度)
    const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);

    // イベント取得クエリ構築
    let query = supabase
      .from('events')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear);

    // 期間フィルタ
    if (year && month) {
      const startDate = `${year}-${month.padStart(2, '0')}-01`;
      const lastDay = new Date(parseInt(year), parseInt(month), 0).getDate();
      const endDate = `${year}-${month.padStart(2, '0')}-${lastDay}`;
      query = eventsInRange(query, startDate, endDate);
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
        sharedQuery = eventsInRange(sharedQuery, startDate, endDate);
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

// イベント作成エンドポイント
// イベントの入力検証（作成・更新で共通）。問題があればエラーメッセージ、なければ null を返す
// 終了時刻が開始時刻より前（例 22:00〜01:00）は翌日終了として許可し、開始 = 終了のみ拒否する
// multiDay: 終了日が開始日より後の予定 (終了時刻は終了日の時刻なので、開始と同じ時刻でもよい)
function validateEventFields(title: unknown, date: unknown, startTime: unknown, endTime: unknown, multiDay = false): string | null {
  if (typeof title !== 'string' || !title.trim()) return 'タイトルを入力してください';
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return '日付の形式が正しくありません (YYYY-MM-DD)';
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().substring(0, 10) !== date) return '日付が正しくありません';
  // DB の値をそのまま送り返す画面もあるため、秒付き (HH:MM:SS) も受け付ける
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
  if (typeof startTime !== 'string' || !timeRe.test(startTime)) return '開始時刻の形式が正しくありません (HH:MM)';
  if (typeof endTime !== 'string' || !timeRe.test(endTime)) return '終了時刻の形式が正しくありません (HH:MM)';
  if (!multiDay && startTime.substring(0, 5) === endTime.substring(0, 5)) return '開始時刻と終了時刻が同じです';
  return null;
}

// イベントの開始・終了日時（JST）。終了日 (end_date) があれば終了はその日の終了時刻。
// 単日のイベントで 終了 <= 開始 のときは翌日終了として扱う
function getEventWindow(eventDate: string, startTime: string, endTime: string, endDate?: string | null): { start: Date; end: Date } {
  const date = eventDate.substring(0, 10);
  const st = startTime.substring(0, 5);
  const et = endTime.substring(0, 5);
  const start = new Date(`${date}T${st}:00+09:00`);
  const lastDay = typeof endDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(endDate) && endDate.substring(0, 10) > date
    ? endDate.substring(0, 10)
    : null;
  if (lastDay) return { start, end: new Date(`${lastDay}T${et}:00+09:00`) };
  let end = new Date(`${date}T${et}:00+09:00`);
  if (et <= st) end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

// 予定の期間の上限 (開始日から何日後まで終了日にできるか)。DB の events_end_date_check と画面の EVENT_MAX_SPAN_DAYS と同じ
const EVENT_MAX_SPAN_DAYS = 90;

// 終了日 (endDate) を確かめて、DB に入れる値にする。空・未指定・開始日と同じ日は単日 (null)。
// 形が違う・開始日より前・長すぎるときは error
function normalizeEventEndDate(date: string, endDate: unknown): { value: string | null; error?: string } {
  if (endDate === undefined || endDate === null || endDate === '') return { value: null };
  if (typeof endDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return { value: null, error: '終了日の形式が正しくありません (YYYY-MM-DD)' };
  const d = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().substring(0, 10) !== endDate) return { value: null, error: '終了日が正しくありません' };
  const days = Math.round((d.getTime() - new Date(`${date}T00:00:00Z`).getTime()) / 86400000);
  if (days < 0) return { value: null, error: '終了日が開始日より前です' };
  if (days > EVENT_MAX_SPAN_DAYS) return { value: null, error: `予定の期間は${EVENT_MAX_SPAN_DAYS}日までです` };
  return { value: days === 0 ? null : endDate };
}

// 月 (YYYY-MM-DD の startDate〜endDate) にかかる予定に絞る。月の前から続く複数日の予定も含める
function eventsInRange(query: any, startDate: string, endDate: string): any {
  return query.lte('event_date', endDate).or(`event_date.gte.${startDate},end_date.gte.${startDate}`);
}

app.post("/make-server-04680042/events/:organizationId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const { title, date, endDate, startTime, endTime, location, description, color, participantIds, sharedOrganizationIds, participatingOrganizations, sendNotification, participantsOnly, lineGroupAttend, lineGroupIds } = await c.req.json();
    // sendNotification: 未指定の場合は true（互換性のためデフォルトON）
    const shouldNotify = sendNotification !== false;

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!title || !date || !startTime || !endTime) {
      return c.json({ error: '必要な情報が不足しています' }, 400);
    }
    const endDateCheck = normalizeEventEndDate(date, endDate);
    // 複数日の予定は終了日の時刻なので、開始と同じ時刻でもよい
    const fieldError = validateEventFields(title, date, startTime, endTime, !!endDateCheck.value) || endDateCheck.error;
    if (fieldError) {
      return c.json({ error: fieldError }, 400);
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

    // 参加者は重複を除き、この団体のメンバーだけを受け付ける (無関係なユーザーを参加者にして
    // 出席状況・プロフィールを見せたり、通知を送り付けたりできないようにする)。イベント作成前に検証する
    const requestedParticipantIds = normalizeEventUserIds(participantIds);
    if (!requestedParticipantIds) {
      return c.json({ error: `参加者は${EVENT_MEMBER_IDS_MAX}人までしか指定できません` }, 400);
    }
    const validParticipantIds = await filterEventOrgMembers(supabase, organizationId, requestedParticipantIds);

    // 共有先は呼び出し者が所属している団体だけを受け付ける (イベント作成前に検証する)
    const sharedCheck = await validateEventSharedOrgIds(supabase, user.id, organizationId, sharedOrganizationIds);
    if (!sharedCheck.ok) {
      return c.json({ error: sharedCheck.error }, 400);
    }
    const validSharedOrgIds = sharedCheck.ids;

    // イベント作成
    const { data: event, error: eventError } = await supabase
      .from('events')
      .insert({
        organization_id: organizationId,
        title,
        event_date: date,
        end_date: endDateCheck.value,
        start_time: startTime,
        end_time: endTime,
        location: location || '',
        description: description || '',
        color: color || 'bg-blue-500',
        created_by: user.id,
        participating_organizations: participatingOrganizations || '',
        participants_only: !!participantsOnly,
        line_group_attend: lineGroupAttend === true,
        line_group_ids: cleanLineGroupIds(lineGroupIds),
      })
      .select()
      .single();

    if (eventError) {
      console.error('Event creation error:', eventError);
      return c.json({ error: 'イベントの作成に失敗しました' }, 500);
    }

    // 参加者追加
    if (validParticipantIds.length > 0) {
      const participantInserts = validParticipantIds.map((userId: string) => ({
        event_id: event.id,
        user_id: userId,
      }));

      const { error: participantError } = await supabase
        .from('event_participants')
        .insert(participantInserts);

      if (participantError) {
        console.error('Participant insert error:', participantError);
        // 参加者のいないイベントを残さないよう、作成したイベントごと取り消す
        await supabase.from('event_participants').delete().eq('event_id', event.id);
        await supabase.from('events').delete().eq('id', event.id);
        return c.json({ error: '参加者の登録に失敗したため、イベントを作成できませんでした。もう一度お試しください' }, 500);
      }
    }

    // 共有団体追加
    if (validSharedOrgIds.length > 0) {
      const sharedInserts = validSharedOrgIds.map((orgId: string) => ({
        event_id: event.id,
        shared_organization_id: orgId,
      }));

      const { error: sharedError } = await supabase
        .from('event_shared_organizations')
        .insert(sharedInserts);

      if (sharedError) {
        console.error('Shared org insert error:', sharedError);
        // 共有先の登録に失敗したら、作成したイベントと参加者も取り消す
        await supabase.from('event_shared_organizations').delete().eq('event_id', event.id);
        await supabase.from('event_participants').delete().eq('event_id', event.id);
        await supabase.from('events').delete().eq('id', event.id);
        return c.json({ error: '共有先の登録に失敗したため、イベントを作成できませんでした。もう一度お試しください' }, 500);
      }
    }

    console.log('Event created:', event.id);

    // 参加者へプッシュ通知を送信（shouldNotify=trueかつ参加者がいる場合のみ）
    // 自分自身（作成者）には通知しない
    if (shouldNotify && validParticipantIds.length > 0) {
      try {
        // 作成者名を取得
        const { data: senderData } = await supabase.auth.admin.getUserById(user.id);
        const senderName = senderData?.user?.user_metadata?.name || 'メンバー';

        const targets = validParticipantIds.filter((uid: string) => uid !== user.id);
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
    const body = await c.req.json();
    const { title, date, startTime, endTime, location, description, color, participantIds, sharedOrganizationIds, participatingOrganizations, participantsOnly, lineGroupAttend, lineGroupIds } = body;
    // 終了日を送らない古い画面からの更新は、下で今の予定の日数を保ったまま開始日に合わせてずらす
    const endDateSent = Object.prototype.hasOwnProperty.call(body || {}, 'endDate');

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const sentEndDate = endDateSent ? normalizeEventEndDate(date, body.endDate) : { value: null as string | null };
    if (sentEndDate.error) {
      return c.json({ error: sentEndDate.error }, 400);
    }
    // 古い画面 (終了日なし) は、まず単日として形だけ確かめる。複数日かどうかはイベントを読んでから決める
    const preFieldError = validateEventFields(title, date, startTime, endTime, endDateSent ? !!sentEndDate.value : true);
    if (preFieldError) {
      return c.json({ error: preFieldError }, 400);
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

    // パスの団体のイベントであること (編集はカレンダーの自団体イベントからのみ行う)
    if (event.organization_id !== organizationId) {
      return c.json({ error: 'このイベントへのアクセス権がありません' }, 403);
    }

    // 終了日。送られていなければ、今の予定の日数 (終了日 - 開始日) を新しい開始日に足す
    let newEndDate: string | null = sentEndDate.value;
    if (!endDateSent && event.end_date) {
      const span = Math.round((new Date(`${String(event.end_date).substring(0, 10)}T00:00:00Z`).getTime()
        - new Date(`${String(event.event_date).substring(0, 10)}T00:00:00Z`).getTime()) / 86400000);
      if (span > 0) {
        const d = new Date(`${date}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + span);
        newEndDate = d.toISOString().substring(0, 10);
      }
    }
    if (!newEndDate && startTime.substring(0, 5) === endTime.substring(0, 5)) {
      return c.json({ error: '開始時刻と終了時刻が同じです' }, 400);
    }

    // 編集権限チェック（団体メンバーであり、作成者または管理者）
    const role = await getOrgMemberRole(supabase, user.id, event.organization_id);
    if (!role) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }
    if (event.created_by !== user.id && role !== 'admin' && role !== 'attendance_manager') {
      return c.json({ error: '編集権限がありません' }, 403);
    }

    // 参加者は重複を除き、イベントの団体のメンバーだけを受け付ける。
    // すでに参加者として登録済みの人 (その後に団体を抜けた人を含む) は編集で黙って外さないよう残す。
    // 書き込みの前に検証する
    const requestedParticipantIds = normalizeEventUserIds(participantIds);
    if (!requestedParticipantIds) {
      return c.json({ error: `参加者は${EVENT_MEMBER_IDS_MAX}人までしか指定できません` }, 400);
    }
    const { data: currentParticipants, error: currentParticipantsError } = await supabase
      .from('event_participants')
      .select('user_id')
      .eq('event_id', eventId);
    if (currentParticipantsError) {
      console.error('Participants fetch error:', currentParticipantsError);
      return c.json({ error: 'イベントの更新に失敗しました' }, 500);
    }
    const validParticipantIds = await filterEventOrgMembers(
      supabase,
      event.organization_id,
      requestedParticipantIds,
      (currentParticipants || []).map((p: { user_id: string }) => p.user_id),
    );

    // 共有先は、すでにこのイベントを共有している団体 (編集フォームはそのまま送り直す) と
    // 呼び出し者が所属している団体だけを受け付ける。既存の共有先が取れなければ書き込まずに止める
    const { data: currentShared, error: currentSharedError } = await supabase
      .from('event_shared_organizations')
      .select('shared_organization_id')
      .eq('event_id', eventId);
    if (currentSharedError) {
      console.error('Shared org fetch error:', currentSharedError);
      return c.json({ error: 'イベントの更新に失敗しました' }, 500);
    }
    const sharedCheck = await validateEventSharedOrgIds(
      supabase,
      user.id,
      event.organization_id,
      sharedOrganizationIds,
      (currentShared || []).map((s: { shared_organization_id: string }) => s.shared_organization_id),
    );
    if (!sharedCheck.ok) {
      return c.json({ error: sharedCheck.error }, 400);
    }
    const validSharedOrgIds = sharedCheck.ids;

    // イベント更新
    const { error: updateError } = await supabase
      .from('events')
      .update({
        title: title.trim(),
        event_date: date,
        end_date: newEndDate,
        start_time: startTime,
        end_time: endTime,
        location: location || '',
        description: description || '',
        color: color || 'bg-blue-500',
        participating_organizations: participatingOrganizations || '',
        participants_only: !!participantsOnly,
        // 古い画面からの更新では送られてこないので、そのときは変えない
        ...(typeof lineGroupAttend === 'boolean' ? { line_group_attend: lineGroupAttend } : {}),
        ...(Array.isArray(lineGroupIds) ? { line_group_ids: cleanLineGroupIds(lineGroupIds) } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', eventId);

    if (updateError) {
      console.error('Event update error:', updateError);
      return c.json({ error: 'イベントの更新に失敗しました' }, 500);
    }

    // 失敗時はイベント本体を更新前の値に戻す（ベストエフォート）
    const revertEvent = async () => {
      try {
        await supabase.from('events').update({
          title: event.title,
          event_date: event.event_date,
          end_date: event.end_date ?? null,
          start_time: event.start_time,
          end_time: event.end_time,
          location: event.location,
          description: event.description,
          color: event.color,
          participating_organizations: event.participating_organizations,
          participants_only: event.participants_only,
          updated_at: event.updated_at,
        }).eq('id', eventId);
      } catch (e) {
        console.error('Event revert error:', e);
      }
    };

    // 参加者を差分で更新（追加された人だけ insert、外れた人だけ delete）
    const currentParticipantIds = (currentParticipants || []).map((p: { user_id: string }) => p.user_id);
    const participantsToAdd = validParticipantIds.filter((id: string) => !currentParticipantIds.includes(id));
    const participantsToRemove = currentParticipantIds.filter((id: string) => !validParticipantIds.includes(id));

    if (participantsToAdd.length > 0) {
      const { error: addError } = await supabase
        .from('event_participants')
        .insert(participantsToAdd.map((userId: string) => ({ event_id: eventId, user_id: userId })));
      if (addError) {
        console.error('Participant insert error:', addError);
        await revertEvent();
        return c.json({ error: '参加者の更新に失敗しました。もう一度お試しください' }, 500);
      }
    }
    if (participantsToRemove.length > 0) {
      const { error: removeError } = await supabase
        .from('event_participants')
        .delete()
        .eq('event_id', eventId)
        .in('user_id', participantsToRemove);
      if (removeError) {
        console.error('Participant delete error:', removeError);
        // 追加済みの参加者を取り消してイベントも元に戻す
        if (participantsToAdd.length > 0) {
          await supabase.from('event_participants').delete().eq('event_id', eventId).in('user_id', participantsToAdd);
        }
        await revertEvent();
        return c.json({ error: '参加者の更新に失敗しました。もう一度お試しください' }, 500);
      }
    }

    // 共有団体も差分で更新
    const currentSharedIds = (currentShared || []).map((s: { shared_organization_id: string }) => s.shared_organization_id);
    const sharedToAdd = validSharedOrgIds.filter((id: string) => !currentSharedIds.includes(id));
    const sharedToRemove = currentSharedIds.filter((id: string) => !validSharedOrgIds.includes(id));

    if (sharedToAdd.length > 0) {
      const { error: sharedAddError } = await supabase
        .from('event_shared_organizations')
        .insert(sharedToAdd.map((orgId: string) => ({ event_id: eventId, shared_organization_id: orgId })));
      if (sharedAddError) {
        console.error('Shared org insert error:', sharedAddError);
        await revertEvent();
        return c.json({ error: '共有先の更新に失敗しました。もう一度お試しください' }, 500);
      }
    }
    if (sharedToRemove.length > 0) {
      const { error: sharedRemoveError } = await supabase
        .from('event_shared_organizations')
        .delete()
        .eq('event_id', eventId)
        .in('shared_organization_id', sharedToRemove);
      if (sharedRemoveError) {
        console.error('Shared org delete error:', sharedRemoveError);
        if (sharedToAdd.length > 0) {
          await supabase.from('event_shared_organizations').delete().eq('event_id', eventId).in('shared_organization_id', sharedToAdd);
        }
        await revertEvent();
        return c.json({ error: '共有先の更新に失敗しました。もう一度お試しください' }, 500);
      }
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

    // パスの団体のイベントであること (削除はカレンダーの自団体イベントからのみ行う)
    if (event.organization_id !== organizationId) {
      return c.json({ error: 'このイベントへのアクセス権がありません' }, 403);
    }

    // 削除権限チェック（団体メンバーであり、作成者または管理者）
    const role = await getOrgMemberRole(supabase, user.id, event.organization_id);
    if (!role) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }
    if (event.created_by !== user.id && role !== 'admin' && role !== 'attendance_manager') {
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
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // イベントの存在・団体・閲覧権限の確認（日時は下の時間チェックで使う）
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    const event = access.event;

    // 現在時刻がイベント時間内かチェック（JST基準）
    // Edge FunctionランタイムはUTCのため、JSTに合わせてオフセット +09:00 を付与
    const now = new Date();
    // 開始時刻と終了時刻をJSTとして解釈（終了 <= 開始 の日またぎイベントは翌日終了）
    const { start: startDateTime, end: endDateTime } = getEventWindow(event.event_date, event.start_time, event.end_time, event.end_date);
    if (now < startDateTime) return c.json({ error: 'イベント開始前です' }, 400);
    if (now > endDateTime) return c.json({ error: 'イベントは終了しています' }, 400);

    // 参加者として登録されているか確認
    if (!access.isParticipant) return c.json({ error: 'このイベントの出席対象者ではありません' }, 403);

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
    const organizationId = c.req.param('organizationId');
    const eventId = c.req.param('eventId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // イベントの団体 (または共有先・自分も所属する他団体) のメンバーで、イベントを閲覧できる人だけに返す。
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    // 学年・学部などのプロフィール列 (Excel 出力・参加希望者一覧で使う) と、名前が無いときのメールアドレスは
    // イベントの団体のメンバーにだけ返す。共有先の団体のメンバー (カレンダーの「◯◯から共有」から開いた人) には
    // 名前と出席状況だけを返す
    const showProfile = access.eventRole !== null;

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
    const hopefulIds = (hopefulRows || []).map((h: any) => h.user_id);

    // ユーザー名・プロフィールを必要分だけ一括取得（listUsers の全件取得を回避）
    const userMap = await fetchProfilesMap(supabase, [...participantIds, ...hopefulIds]);

    // プロフィール列とメールアドレスは、いまイベントの団体に所属している人の分だけ返す。
    // 参加者・参加希望者の登録時のメンバー確認が入る前に登録された団体外の人や、その後に団体を抜けた人は
    // id・名前 (無ければ「メンバー」)・出席状況だけにする。共有先の団体のメンバーには全員分を出さないので確認しない。
    // メンバー判定は selectRowsIn で取る (素の .in() は 1000 行で黙って欠ける)。取得に失敗したら例外 (500)。
    const currentMemberIds = showProfile
      ? new Set(await filterEventOrgMembers(
          supabase, access.event.organization_id, [...participantIds, ...hopefulIds]))
      : new Set<string>();
    const canShowProfile = (uid: string) => showProfile && currentMemberIds.has(uid);
    const displayName = (uid: string, u: any) =>
      u?.user_metadata?.name || (canShowProfile(uid) ? (u?.email || 'Unknown') : 'メンバー');

    const attendees: Array<any> = [];
    const absentees: Array<any> = [];
    for (const pid of participantIds) {
      const u = userMap.get(pid);
      const meta = (u as any)?.user_metadata || {};
      const name = displayName(pid, u);
      // Excel カスタム出力用にプロフィール情報も付与 (イベントの団体の現メンバーの分を、イベントの団体のメンバーにだけ)
      const profile = canShowProfile(pid) ? {
        grade: meta.grade || '',
        faculty: meta.faculty || '',
        academicDepartment: meta.department || '', // 学科（団体の部門とは別）
        course: meta.course || '',
        livingSituation: meta.livingSituation || '',
      } : {};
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
        name: displayName(h.user_id, u),
        ...(canShowProfile(h.user_id) ? {
          grade: meta.grade || '',
          faculty: meta.faculty || '',
          academicDepartment: meta.department || '',
          course: meta.course || '',
          livingSituation: meta.livingSituation || '',
        } : {}),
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
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    // 登録できるのはイベントの団体の管理者のみ (共有先・他団体の画面から開いた場合もイベントの団体での役割で判定する)
    if (!access.eventRole) return c.json({ error: '他団体のイベントの参加希望者は登録できません' }, 403);
    if (access.eventRole !== 'admin') return c.json({ error: '参加希望者の登録は管理者のみが行えます' }, 403);

    const body = await c.req.json();
    // 重複を除き、イベントの団体のメンバーだけを受け付ける (登録済みの参加希望者は団体を抜けていても残す)
    const requestedUserIds = normalizeEventUserIds(body?.userIds);
    if (!requestedUserIds) {
      return c.json({ error: `参加希望者は${EVENT_MEMBER_IDS_MAX}人までしか指定できません` }, 400);
    }
    const { data: currentHopefuls } = await supabase
      .from('event_hopefuls').select('user_id').eq('event_id', eventId);
    const userIds = await filterEventOrgMembers(
      supabase,
      access.event.organization_id,
      requestedUserIds,
      (currentHopefuls || []).map((h: { user_id: string }) => h.user_id),
    );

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

    // イベントの閲覧権限 + 管理者チェック
    // 出席を修正できるのはイベントの団体の管理者・出席管理担当のみ (共有先・他団体の画面から開いた場合も
    // イベントの団体での役割で判定する)
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId);
    if (!access.ok) return c.json({ error: access.error }, access.status);
    if (!access.eventRole) return c.json({ error: '他団体のイベントの出席は修正できません' }, 403);
    if (access.eventRole !== 'admin' && access.eventRole !== 'attendance_manager') {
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

    // 集計する年度 (?fiscalYear=2025。無ければ今の年度)。予定の年度 (events.fiscal_year) で分ける
    const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);

    // 1) 団体メンバー
    const { data: memberRows } = await supabase
      .from('organization_members')
      .select('user_id, role, position')
      .eq('organization_id', organizationId);
    const memberIds = (memberRows || []).map((m: any) => m.user_id);

    // 2) イベント（時系列昇順）
    const { data: eventRows } = await supabase
      .from('events')
      .select('id, title, event_date, end_date, start_time, end_time')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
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
      // 終了 <= 開始 の日またぎイベントは翌日終了として扱う
      const endAt = day && e.start_time && e.end_time
        ? getEventWindow(day, e.start_time, e.end_time, e.end_date).end
        : new Date(`${day}T${e.end_time || '23:59:59'}+09:00`);
      return {
        id: e.id,
        title: e.title || '',
        eventDate: day,
        startTime: e.start_time || '',
        endTime: e.end_time || '',
        ended: !!day && endAt < now,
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

    return c.json({ success: true, fiscalYear, events: outEvents, members, departments });
  } catch (error: any) {
    console.error('Attendance matrix error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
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

    // 議事録の紐付けは自団体のイベントのみ (他団体・共有イベントでは議事録欄を表示しない)
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId, { sameOrgOnly: true });
    if (!access.ok) return c.json({ error: access.error }, access.status);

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

    // 議事録の紐付けは自団体のイベントのみ (他団体・共有イベントでは議事録欄を表示しない)
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId, { sameOrgOnly: true });
    if (!access.ok) return c.json({ error: access.error }, access.status);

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

    // 議事録の紐付けは自団体のイベントのみ (他団体・共有イベントでは議事録欄を表示しない)
    const access = await resolveEventAccess(supabase, user.id, organizationId, eventId, { sameOrgOnly: true });
    if (!access.ok) return c.json({ error: access.error }, access.status);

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
    const membershipRows = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', assigneeIds);
    // 団体間接続は廃止 (接続は常に無いものとして扱う)
    const connections: string[] = [];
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
  // 団体間接続は廃止 (接続は常に無いものとして扱う)
  const allowedOrgIds = new Set<string>([projectOrgId]);
  const rows = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', candidates);
  const allowedUserIds = new Set(
    (rows as Array<{ user_id: string; organization_id: string }>)
      .filter((r) => allowedOrgIds.has(r.organization_id))
      .map((r) => r.user_id),
  );
  return [...invalid, ...candidates.filter((id) => !allowedUserIds.has(id))];
}

// 案件のタスクの通知 (コメント・担当) を受信者ごとにどの団体の通知として届けるかを決め、
// 受信者 ID → 団体 ID の Map で返す。通知一覧は選択中の団体で絞り込むので、受信者が所属していない
// 団体の通知はアプリ内で見えない (接続済み団体のメンバーに案件の団体の通知を送っても届かない)。
// 受信者ごとに 1) 案件の団体のメンバーなら案件の団体 2) パスの団体のメンバーならパスの団体
// 3) 案件の団体の接続済み団体一覧 (org_connections) を順に見て、受信者が所属する最初の団体
//    (GET /projects/:organizationId の primary via_org と同じ = その団体の案件一覧に案件が表示される)
// 4) どれにも当てはまらなければ案件の団体。取得に失敗した場合は全員 案件の団体 (従来どおり) にする。
async function resolveProjectNotificationOrgs(
  supabase: any,
  projectOrgId: string,
  pathOrgId: string,
  recipientIds: string[],
): Promise<Map<string, string>> {
  const targets = [...new Set(recipientIds.filter((id) => typeof id === 'string' && !!id))];
  const orgByRecipient = new Map<string, string>(targets.map((id) => [id, projectOrgId]));
  if (targets.length === 0) return orgByRecipient;
  try {
    const membershipRows = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', targets);
    // 団体間接続は廃止 (接続は常に無いものとして扱う)
    const connections: string[] = [];
    const orgsByUser = new Map<string, Set<string>>();
    for (const m of membershipRows as Array<{ user_id: string; organization_id: string }>) {
      if (!orgsByUser.has(m.user_id)) orgsByUser.set(m.user_id, new Set());
      orgsByUser.get(m.user_id)!.add(m.organization_id);
    }
    for (const recipientId of targets) {
      const userOrgs = orgsByUser.get(recipientId);
      if (!userOrgs || userOrgs.has(projectOrgId)) continue;
      if (pathOrgId && userOrgs.has(pathOrgId)) {
        orgByRecipient.set(recipientId, pathOrgId);
        continue;
      }
      const primaryViaOrg = connections.find((orgId) => userOrgs.has(orgId));
      if (primaryViaOrg) orgByRecipient.set(recipientId, primaryViaOrg);
    }
  } catch (error) {
    console.error('resolveProjectNotificationOrgs error:', error);
  }
  return orgByRecipient;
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

    // プロジェクト取得 (見ている年度のものだけ)
    const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);
    let query = supabase
      .from('projects')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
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
          // 団体間接続は廃止 (接続は常に無いものとして扱う)
          const sourceConnectionValues = new Map<string, any>();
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
      // 団体間接続は廃止 (接続は常に無いものとして扱う)
      const connectionValues = new Map<string, any>();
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
    // 重複を除いた担当者 (同じユーザーを並べて担当通知を大量に送れないように。以降はこちらだけを使う)
    const uniqueAssigneeIds: string[] = Array.isArray(assigneeIds)
      ? [...new Set<string>(assigneeIds.filter((x: unknown): x is string => typeof x === 'string'))]
      : [];
    if (uniqueAssigneeIds.length > 200) {
      return c.json({ error: '担当者が多すぎます' }, 400);
    }
    if (uniqueAssigneeIds.length > 0) {
      const invalidAssigneeIds = await findInvalidAssigneeIds(supabase, organizationId, uniqueAssigneeIds);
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
    if (uniqueAssigneeIds.length > 0) {
      const assigneeInserts = uniqueAssigneeIds.map((userId: string) => ({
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
        for (const assigneeId of uniqueAssigneeIds) {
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
// Google Drive 連携 エンドポイント
// =====================================================
// - 団体の管理者がルートフォルダを 1 つ登録し、全団体共通のサービスアカウントで読み書きする
// - どの API も「団体のルートフォルダの中か」を確かめてから Drive に触る (他団体の Drive を覗けないように)
// - ピンは個人のもの (organization_drive_pins.user_id)。アクセス履歴は取らない (051 で廃止)
// - アプリから追加したファイルは drive_uploads に記録し、一覧の「追加した人」と新着通知に使う

// 一覧・検索で Drive から受け取る項目
const DRIVE_FILE_FIELDS = 'id,name,mimeType,webViewLink,modifiedTime,createdTime,size,parents,driveId,lastModifyingUser(displayName)';
// アプリ内で見る・保存するときの上限 (Edge Function を通すため)
const DRIVE_CONTENT_MAX_BYTES = 100 * 1024 * 1024;
// 新着ファイルの確認は団体ごとに 10 分に 1 回まで
const DRIVE_NEW_FILES_INTERVAL_MS = 10 * 60 * 1000;
// Google ドキュメント類を書き出すときの形式 (見る: PDF / 保存: Office 形式)
const DRIVE_EXPORTS: Record<string, { view: string; download: string; ext: string }> = {
  'application/vnd.google-apps.document': { view: 'application/pdf', download: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
  'application/vnd.google-apps.spreadsheet': { view: 'application/pdf', download: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' },
  'application/vnd.google-apps.presentation': { view: 'application/pdf', download: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' },
  'application/vnd.google-apps.drawing': { view: 'application/pdf', download: 'application/pdf', ext: 'pdf' },
};

type DriveCtx = {
  supabase: any;
  user: any;
  role: string;
  organizationId: string;
  settings: any;
};

// 認証・メンバー確認・Drive 設定の取得をまとめる。失敗したときは res に返す応答が入る
async function driveContext(
  c: any,
  opts: { fresh?: boolean; admin?: boolean; needSettings?: boolean } = {},
): Promise<{ ctx: DriveCtx; res?: undefined } | { ctx?: undefined; res: Response }> {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  const organizationId = c.req.param('organizationId');
  if (!accessToken) return { res: c.json({ error: 'Unauthorized' }, 401) };
  const supabase = createClient();
  // 重大操作 (設定の変更) はログアウト・削除済みのセッションを即時に拒否するため Auth サーバーで検証する
  const { data: { user } } = opts.fresh ? await getAuthUserFresh(accessToken) : await supabase.auth.getUser(accessToken);
  if (!user) return { res: c.json({ error: 'Unauthorized' }, 401) };
  // メンバー確認と設定の取得は同時に (どちらも結果を見てから使う)
  const [{ data: membership }, settingsRes] = await Promise.all([
    supabase
      .from('organization_members').select('role').eq('user_id', user.id)
      .eq('organization_id', organizationId).maybeSingle(),
    opts.needSettings
      ? supabase.from('organization_drive_settings').select('*').eq('organization_id', organizationId).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  if (!membership) return { res: c.json({ error: 'メンバーではありません' }, 403) };
  if (opts.admin && membership.role !== 'admin') return { res: c.json({ error: '管理者権限が必要です' }, 403) };
  let settings: any = null;
  if (opts.needSettings) {
    const data = (settingsRes as any).data;
    if (!data?.root_folder_id) return { res: c.json({ error: 'Drive 連携が設定されていません' }, 400) };
    if (!getGoogleServiceAccount()) {
      return { res: c.json({ error: 'Drive 連携の準備ができていません。管理者に連絡してください' }, 500) };
    }
    settings = data;
  }
  return { ctx: { supabase, user, role: membership.role, organizationId, settings } };
}

// Drive API の失敗を利用者向けの文にする (英語の生のエラーは出さず、ログにだけ残す)
async function driveApiError(c: any, res: Response, where: string) {
  const text = await res.text().catch(() => '');
  console.error(`[Drive] ${where} failed:`, res.status, text.slice(0, 500));
  if (res.status === 404) return c.json({ error: 'ファイルが見つかりません。削除・移動された可能性があります' }, 404);
  if (res.status === 403) return c.json({ error: 'Drive の権限が足りません。管理者に連携設定を確認してもらってください' }, 403);
  if (res.status === 429) return c.json({ error: 'Drive が混み合っています。少し待ってからもう一度お試しください' }, 503);
  return c.json({ error: 'Drive との通信に失敗しました。時間をおいて再度お試しください' }, 502);
}

// 画面に渡すファイル情報 (Drive の生の値のうち必要なものだけ)
function toClientDriveFile(f: any, uploaders: Map<string, string>, folderNames?: Map<string, string>) {
  const parent = Array.isArray(f?.parents) ? f.parents[0] : undefined;
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    webViewLink: f.webViewLink,
    modifiedTime: f.modifiedTime,
    createdTime: f.createdTime,
    size: f.size,
    parentId: parent || null,
    folderName: parent && folderNames ? folderNames.get(parent) || null : undefined,
    modifiedBy: f.lastModifyingUser?.displayName || null,
    uploadedBy: uploaders.get(f.id) || null,
  };
}

// アプリから追加したファイルの「追加した人」の名前を引く
async function driveUploaderNames(supabase: any, organizationId: string, fileIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = Array.from(new Set(fileIds.filter(Boolean)));
  if (ids.length === 0) return out;
  try {
    const rows: any[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await supabase
        .from('drive_uploads').select('drive_file_id, user_id')
        .eq('organization_id', organizationId).in('drive_file_id', ids.slice(i, i + 200));
      rows.push(...(data || []));
    }
    const userIds = Array.from(new Set(rows.map(r => r.user_id)));
    if (userIds.length === 0) return out;
    const { data: profiles } = await supabase.from('public_user_profiles').select('id, name').in('id', userIds);
    const names = new Map<string, string>((profiles || []).map((p: any) => [p.id, p.name || '']));
    for (const r of rows) {
      const n = names.get(r.user_id);
      if (n) out.set(r.drive_file_id, n);
    }
  } catch (e) {
    console.error('[Drive] uploader lookup error:', e);
  }
  return out;
}

// フォルダ名のキャッシュ (検索結果に「どのフォルダにあるか」を出すため)
const _driveNameCache = new Map<string, { name: string; exp: number }>();
async function driveFolderNames(ids: string[], rootFolderId: string, rootName: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const todo: string[] = [];
  for (const id of Array.from(new Set(ids.filter(Boolean)))) {
    if (id === rootFolderId) { out.set(id, rootName); continue; }
    const hit = _driveNameCache.get(id);
    if (hit && hit.exp > Date.now()) out.set(id, hit.name);
    else todo.push(id);
  }
  // 1 回の検索で問い合わせるのは 30 件まで (残りはフォルダ名なしで返す)
  await mapWithConcurrency(todo.slice(0, 30), DRIVE_FILTER_CONCURRENCY, async (id) => {
    try {
      const res = await driveFetch(`/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name`);
      if (!res.ok) { await res.text().catch(() => ''); return; }
      const data = await res.json();
      if (typeof data?.name === 'string') {
        out.set(id, data.name);
        if (_driveNameCache.size >= DRIVE_PARENT_CACHE_MAX) {
          const oldest = _driveNameCache.keys().next().value;
          if (oldest !== undefined) _driveNameCache.delete(oldest);
        }
        _driveNameCache.set(id, { name: data.name, exp: Date.now() + DRIVE_PARENT_CACHE_TTL_MS });
      }
    } catch { /* 名前なしで返す */ }
  });
  return out;
}

// ルートからそのファイルの親フォルダまでの道すじ ([ルート, …, 親])。ピンや通知からフォルダを開くときのパンくず用。
// たどれなかったときは [ルート] だけを返す
async function driveAncestorPath(itemId: string, rootFolderId: string, rootName: string): Promise<{ id: string; name: string }[]> {
  const ids: string[] = [];
  let cur = itemId;
  for (let i = 0; i < DRIVE_ANCESTOR_MAX_DEPTH; i++) {
    const info = await getDriveParentInfo(cur);
    if (info === 'error' || info === 'notfound' || info.parents.length === 0) return [{ id: rootFolderId, name: rootName }];
    const parent = info.parents[0];
    if (parent === rootFolderId) break;
    if (info.driveId && info.driveId === rootFolderId && parent === info.driveId) break;
    ids.unshift(parent);
    cur = parent;
    if (i === DRIVE_ANCESTOR_MAX_DEPTH - 1) return [{ id: rootFolderId, name: rootName }];
  }
  const names = await driveFolderNames(ids, rootFolderId, rootName);
  return [{ id: rootFolderId, name: rootName }, ...ids.map(id => ({ id, name: names.get(id) || 'フォルダ' }))];
}

// 団体のルートフォルダの中から条件 (q) に合うファイルを探す。検索・最近の更新・新着の確認で使う。
// - ルートが共有ドライブの中なら、まずそのドライブだけを探す (corpora=drive)。
//   サービスアカウントがフォルダ単位でしか共有されていないと 403/404 になるので、そのときは全ドライブを探す。
// - ルートと所属ドライブが違うものは除き、ルートが共有ドライブそのものでなければ親をたどってルートの中のものだけ残す。
async function searchDriveInsideRoot(
  rootFolderId: string,
  q: string,
  opts: { orderBy?: string; maxResults?: number; maxPages?: number } = {},
): Promise<{ files: any[] } | { error: 'notfound' | 'lookup' } | { apiError: Response }> {
  const rootInfo = await getDriveParentInfo(rootFolderId);
  if (rootInfo === 'error') return { error: 'lookup' };
  if (rootInfo === 'notfound') return { error: 'notfound' };
  const rootDriveId = rootInfo.driveId;
  const rootIsDrive = !!rootDriveId && rootDriveId === rootFolderId;
  let useDriveCorpora = !!rootDriveId;
  const maxResults = opts.maxResults ?? 100;
  const maxPages = opts.maxPages ?? 3;

  const buildParams = (pageToken: string) => {
    const params = new URLSearchParams({
      q,
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `nextPageToken,files(${DRIVE_FILE_FIELDS})`,
    });
    if (opts.orderBy) params.set('orderBy', opts.orderBy);
    if (useDriveCorpora && rootDriveId) {
      params.set('corpora', 'drive');
      params.set('driveId', rootDriveId);
    } else {
      params.set('corpora', 'allDrives');
    }
    if (pageToken) params.set('pageToken', pageToken);
    return params;
  };

  const lookupBudget: DriveLookupBudget = { remaining: DRIVE_FILTER_MAX_LOOKUPS };
  const files: any[] = [];
  let nextPageToken = '';
  let page = 0;
  while (page < (useDriveCorpora && rootIsDrive ? 1 : maxPages) && files.length < maxResults) {
    const res = await driveFetch(`/files?${buildParams(nextPageToken).toString()}`);
    if (!res.ok) {
      if (page === 0 && useDriveCorpora && (res.status === 403 || res.status === 404)) {
        await res.text().catch(() => '');
        useDriveCorpora = false;
        continue;
      }
      if (page > 0) { await res.text().catch(() => ''); break; }
      return { apiError: res };
    }
    const data = await res.json();
    const pageFiles = Array.isArray(data.files) ? data.files : [];
    primeDriveParentCache(pageFiles);
    const sameDrive = pageFiles.filter((f: any) => (f?.driveId || null) === rootDriveId);
    const kept = rootIsDrive ? sameDrive : await filterDriveItemsInsideRoot(sameDrive, rootFolderId, lookupBudget);
    files.push(...kept.filter((f: any) => f.id !== rootFolderId));
    page++;
    nextPageToken = data.nextPageToken || '';
    if (!nextPageToken) break;
  }
  return { files: files.slice(0, maxResults) };
}

// 団体の Drive 設定を取得
app.get("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const r = await driveContext(c);
    if (r.res) return r.res;
    const { supabase, role, organizationId } = r.ctx;
    const { data: settings } = await supabase
      .from('organization_drive_settings')
      .select('organization_id, root_folder_id, root_folder_name, root_folder_url')
      .eq('organization_id', organizationId)
      .maybeSingle();
    const sa = getGoogleServiceAccount();
    // アプリから追加できるか (サービスアカウントには保存容量がないため、共有ドライブの中だけ追加できる)
    let canUpload = true;
    let inSharedDrive: boolean | null = null;
    if (settings?.root_folder_id && sa) {
      const info = await getDriveParentInfo(settings.root_folder_id);
      if (info !== 'error' && info !== 'notfound') {
        inSharedDrive = !!info.driveId;
        canUpload = inSharedDrive;
      }
    }
    const isAdmin = role === 'admin';
    return c.json({
      success: true,
      settings: settings ? {
        root_folder_name: settings.root_folder_name,
        root_folder_url: settings.root_folder_url,
        root_folder_id: settings.root_folder_id,
      } : null,
      serviceAccountConfigured: !!sa,
      // 共有先のメールアドレスは連携を設定する管理者にだけ返す
      serviceAccountEmail: isAdmin ? sa?.client_email || null : null,
      canUpload,
      inSharedDrive,
      isAdmin,
    });
  } catch (error: any) {
    console.error('Get drive settings error:', error);
    return c.json({ error: '設定の取得に失敗しました' }, 500);
  }
});

// 団体の Drive 設定を更新 (admin のみ)
// body: { rootFolderId }
app.post("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const r = await driveContext(c, { fresh: true, admin: true });
    if (r.res) return r.res;
    const { supabase, user, organizationId } = r.ctx;

    const sa = getGoogleServiceAccount();
    if (!sa) {
      return c.json({ error: 'Drive 連携の準備ができていません (サーバーにサービスアカウントが設定されていません)' }, 500);
    }

    const body = await c.req.json().catch(() => ({}));
    const rootFolderId = (body.rootFolderId || '').toString().trim();
    if (!rootFolderId || !/^[A-Za-z0-9_-]{5,200}$/.test(rootFolderId)) {
      return c.json({ error: 'フォルダの URL または ID を確認してください' }, 400);
    }

    // 検証: フォルダ取得を試みる
    const folder = await getDriveFolder(rootFolderId);
    if ('error' in folder) {
      // サービスアカウントは全団体で共有しているため、見えている共有ドライブの一覧
      // (他団体のドライブ名・ID) はヒントとして返さない
      let hint: string;
      if (folder.status === 404) {
        hint = `フォルダが見つかりません。次のどれかが原因です。
・URL や ID のコピーまちがい (Drive の URL の "/folders/" より後ろが ID です)
・下のメールアドレスが、そのフォルダ (またはそのフォルダがある共有ドライブ) に共有されていない
・共有したばかりで、まだ反映されていない (数分かかることがあります)`;
      } else if (folder.status === 403) {
        hint = 'フォルダを読む権限がありません。下のメールアドレスを、そのフォルダ (または共有ドライブ) に「投稿者」以上で共有してください。';
      } else {
        console.error('[Drive] settings folder lookup failed:', folder.status, folder.error);
        hint = 'Drive との通信に失敗しました。時間をおいて再度お試しください。';
      }
      return c.json({ error: hint }, 400);
    }

    // 他の団体のルートフォルダと重なるフォルダは登録させない
    // (同じサービスアカウントを使うため、他団体のルートと同じフォルダ・その親 (共有ドライブ含む)・
    //  その中のサブフォルダを登録できると、他団体の Drive を閲覧・アップロードできてしまう)
    // 団体を作れば誰でも管理者になれるので、完全一致だけでなく親子関係も両方向で確認する。
    // ただし、相手の団体でも管理者である場合は、自分の団体同士を意図して入れ子にしているものとして許可する。
    const otherRoots: Array<{ organization_id: string; root_folder_id: string }> = [];
    for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
      const { data: rows, error: rootsErr } = await supabase
        .from('organization_drive_settings')
        .select('organization_id, root_folder_id')
        .neq('organization_id', organizationId)
        .order('organization_id', { ascending: true })
        .range(from, from + POSTGREST_MAX_ROWS - 1);
      if (rootsErr) {
        console.error('Check drive settings duplication error:', rootsErr);
        return c.json({ error: '設定の確認に失敗しました' }, 500);
      }
      for (const row of rows || []) {
        if (row?.root_folder_id) otherRoots.push(row);
      }
      if (!rows || rows.length < POSTGREST_MAX_ROWS) break;
    }
    // 'inside' = 重なっている (同じフォルダ / どちらかがもう一方の配下)、'error' = Drive の確認に失敗
    const overlapWith = async (otherRootId: string): Promise<DriveScope> => {
      if (otherRootId === folder.id) return 'inside';
      // 他団体のルートが、このフォルダのある共有ドライブそのもの
      if (folder.driveId && otherRootId === folder.driveId) return 'inside';
      // 所属するドライブが違えば (別の共有ドライブ同士、または共有ドライブとマイドライブ) 入れ子にはなり得ない。
      // 親を辿る前にここで判定しておく (他団体のルートの階層が深いと、辿る上限に達して保存できなくなるため)
      const otherInfo = await getDriveParentInfo(otherRootId);
      // 他団体のルートが見つからない場合も、このフォルダの親をたどった先にそのルートが無いかは確認する
      if (otherInfo === 'notfound') return await checkDriveItemInsideRoot(folder.id, otherRootId);
      if (otherInfo !== 'error') {
        const folderDriveId = folder.driveId || null;
        const otherDriveId = otherInfo.driveId;
        if (otherDriveId !== folderDriveId && folder.id !== otherDriveId && (folderDriveId !== null || otherDriveId !== null)) {
          return 'outside';
        }
      }
      // このフォルダが他団体のルートの配下か
      const up = await checkDriveItemInsideRoot(folder.id, otherRootId);
      if (up === 'inside') return 'inside';
      // 他団体のルートがこのフォルダの配下か
      // (このフォルダが共有ドライブそのものなら、同じドライブ内のルートは所属ドライブの一致で 'inside' になる)
      const down = await checkDriveItemInsideRoot(otherRootId, folder.id);
      if (down === 'inside') return 'inside';
      return up === 'error' || down === 'error' ? 'error' : 'outside';
    };
    const overlaps = await mapWithConcurrency(otherRoots, DRIVE_FILTER_CONCURRENCY, (row) => overlapWith(row.root_folder_id));
    let overlapCheckFailed = false;
    for (let i = 0; i < otherRoots.length; i++) {
      const overlap = overlaps[i];
      if (overlap === 'outside') continue;
      // 相手の団体でも管理者なら許可 (問い合わせ失敗時は null = 非管理者扱いで拒否側に倒す)
      if ((await getOrgMemberRole(supabase, user.id, otherRoots[i].organization_id)) === 'admin') continue;
      if (overlap === 'inside') {
        return c.json({
          error: otherRoots[i].root_folder_id === folder.id
            ? 'このフォルダは他の団体の Drive 連携に登録されているため設定できません'
            : 'このフォルダは他の団体の Drive 連携フォルダと重なっている (親フォルダ・サブフォルダの関係にある) ため設定できません',
        }, 403);
      }
      overlapCheckFailed = true;
    }
    if (overlapCheckFailed) {
      return c.json({ error: 'Drive の確認に失敗しました。時間をおいて再度お試しください' }, 500);
    }


    const { data: before } = await supabase
      .from('organization_drive_settings').select('root_folder_id')
      .eq('organization_id', organizationId).maybeSingle();
    const changed = before?.root_folder_id !== folder.id;
    const nowIso = new Date().toISOString();
    const { error: upsertErr } = await supabase
      .from('organization_drive_settings')
      .upsert({
        organization_id: organizationId,
        root_folder_id: folder.id,
        root_folder_name: folder.name,
        root_folder_url: folder.webViewLink,
        configured_by: user.id,
        updated_at: nowIso,
        // 連携先を変えたときは、これより前に作られたファイルを新着として知らせない
        ...(changed ? { new_files_checked_at: null, new_files_seen_until: nowIso } : {}),
      });
    if (upsertErr) {
      console.error('Upsert drive settings error:', upsertErr);
      return c.json({ error: '設定の保存に失敗しました' }, 500);
    }
    if (changed) {
      // 前の連携先のピン・追加の記録は、新しい連携先では開けないので消す
      await supabase.from('organization_drive_pins').delete().eq('organization_id', organizationId);
      await supabase.from('drive_uploads').delete().eq('organization_id', organizationId);
    }

    return c.json({
      success: true,
      settings: {
        root_folder_id: folder.id,
        root_folder_name: folder.name,
        root_folder_url: folder.webViewLink,
      },
      canUpload: !!folder.driveId,
      inSharedDrive: !!folder.driveId,
    });
  } catch (error: any) {
    console.error('Save drive settings error:', error);
    return c.json({ error: '設定の保存に失敗しました' }, 500);
  }
});

// 団体の Drive 設定を解除 (admin のみ。Drive 上のフォルダは削除しない)
app.delete("/make-server-04680042/organizations/:organizationId/drive-settings", async (c) => {
  try {
    const r = await driveContext(c, { fresh: true, admin: true });
    if (r.res) return r.res;
    const { supabase, organizationId } = r.ctx;
    for (const t of ['organization_drive_settings', 'organization_drive_pins', 'drive_uploads']) {
      const { error } = await supabase.from(t).delete().eq('organization_id', organizationId);
      if (error) {
        console.error('Delete drive settings error:', t, error);
        return c.json({ error: '連携の解除に失敗しました' }, 500);
      }
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Delete drive settings error:', error);
    return c.json({ error: '連携の解除に失敗しました' }, 500);
  }
});

// フォルダの中身を Drive から 1 ページ取る (団体ルートの中かの確認は呼ぶ側で済ませる)。
// ルートが共有ドライブの中なら、そのドライブだけを探す (corpora=drive)。全ドライブ (allDrives) を
// 対象にするより Google 側の処理が軽い。サービスアカウントがフォルダ単位でしか共有されておらず
// ドライブとして見えない (403/404) ときは allDrives でやり直す。
async function listDriveFolderPage(
  folderId: string,
  rootFolderId: string,
  sort: 'name' | 'modified',
  pageToken = '',
): Promise<{ files: any[]; nextPageToken: string | null } | { apiError: Response }> {
  const rootInfo = await getDriveParentInfo(rootFolderId);
  const rootDriveId = rootInfo !== 'error' && rootInfo !== 'notfound' ? rootInfo.driveId : null;
  const build = (useDrive: boolean) => {
    const params = new URLSearchParams({
      q: `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`,
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `nextPageToken,files(${DRIVE_FILE_FIELDS})`,
      orderBy: sort === 'modified' ? 'folder,modifiedTime desc' : 'folder,name',
    });
    if (useDrive && rootDriveId) {
      params.set('corpora', 'drive');
      params.set('driveId', rootDriveId);
    } else {
      params.set('corpora', 'allDrives');
    }
    if (pageToken) params.set('pageToken', pageToken);
    return params;
  };
  let res = await driveFetch(`/files?${build(!!rootDriveId).toString()}`);
  if (!res.ok && rootDriveId && !pageToken && (res.status === 403 || res.status === 404)) {
    await res.text().catch(() => '');
    res = await driveFetch(`/files?${build(false).toString()}`);
  }
  if (!res.ok) return { apiError: res };
  const data = await res.json();
  const files = Array.isArray(data.files) ? data.files : [];
  // 一覧に含まれるサブフォルダの親情報をキャッシュしておく (次にそのフォルダへ入るときの判定用)
  primeDriveParentCache(files);
  return { files, nextPageToken: data.nextPageToken || null };
}

// フォルダの中身の一覧
// クエリ: folderId (省略時は団体のルート)、pageToken (続き)、sort (name | modified)
app.get("/make-server-04680042/organizations/:organizationId/drive-list", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;

    const folderId = c.req.query('folderId') || settings.root_folder_id;
    const pageToken = c.req.query('pageToken') || '';
    const sort = c.req.query('sort') === 'modified' ? 'modified' : 'name';

    // 団体のルートフォルダの中のフォルダだけ一覧できる (他団体の Drive を覗けないように)
    // ルートの所属ドライブ (一覧の corpora に使う) も同時に引いておく
    const [scope] = await Promise.all([
      checkDriveItemInsideRoot(folderId, settings.root_folder_id),
      getDriveParentInfo(settings.root_folder_id),
    ]);
    if (scope !== 'inside') return driveOutsideRootResponse(c, scope);

    const page = await listDriveFolderPage(folderId, settings.root_folder_id, sort, pageToken);
    if ('apiError' in page) return await driveApiError(c, page.apiError, 'list');
    const uploaders = await driveUploaderNames(supabase, organizationId, page.files.map((f: any) => f.id));
    return c.json({
      success: true,
      files: page.files.map((f: any) => toClientDriveFile(f, uploaders)),
      nextPageToken: page.nextPageToken,
    });
  } catch (error: any) {
    console.error('Drive list error:', error);
    return c.json({ error: 'ファイル一覧の取得に失敗しました' }, 500);
  }
});

// 複数のフォルダの中身 (1 ページ目) をまとめて返す。画面が、いま開いているフォルダの中のフォルダを
// 先に読んでおき、押したときにすぐ出せるようにするため。認証と設定の確認は 1 回で済む。
// クエリ: folderIds (カンマ区切り、8 件まで)、sort (name | modified)
// 応答: { lists: { [folderId]: { files, nextPageToken } } } (範囲外・取れなかったフォルダは入れない)
const DRIVE_BATCH_MAX_FOLDERS = 8;
app.get("/make-server-04680042/organizations/:organizationId/drive-list-batch", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;
    const sort = c.req.query('sort') === 'modified' ? 'modified' : 'name';
    const ids = Array.from(new Set(String(c.req.query('folderIds') || '').split(',').map(s => s.trim()).filter(s => /^[A-Za-z0-9_-]{1,200}$/.test(s))))
      .slice(0, DRIVE_BATCH_MAX_FOLDERS);
    if (ids.length === 0) return c.json({ success: true, lists: {} });
    const budget: DriveLookupBudget = { remaining: 20 };
    const pages = await mapWithConcurrency(ids, 4, async (id) => {
      try {
        if ((await checkDriveItemInsideRoot(id, settings.root_folder_id, budget)) !== 'inside') return null;
        const page = await listDriveFolderPage(id, settings.root_folder_id, sort);
        if ('apiError' in page) {
          await page.apiError.text().catch(() => '');
          return null;
        }
        return page;
      } catch {
        return null;
      }
    });
    const uploaders = await driveUploaderNames(supabase, organizationId, pages.flatMap(p => (p ? p.files.map((f: any) => f.id) : [])));
    const lists: Record<string, { files: any[]; nextPageToken: string | null }> = {};
    ids.forEach((id, i) => {
      const p = pages[i];
      if (p) lists[id] = { files: p.files.map((f: any) => toClientDriveFile(f, uploaders)), nextPageToken: p.nextPageToken };
    });
    return c.json({ success: true, lists });
  } catch (error: any) {
    console.error('Drive list batch error:', error);
    return c.json({ error: 'ファイル一覧の取得に失敗しました' }, 500);
  }
});

// 団体の Drive 全体からの検索 (ファイル名と、Drive が読める本文)
// クエリ: q (検索語、1〜100 文字)
app.get("/make-server-04680042/organizations/:organizationId/drive-search", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;
    const term = (c.req.query('q') || '').trim().slice(0, 100);
    if (!term) return c.json({ success: true, files: [] });
    const safe = escapeDriveQueryValue(term);
    // 本文検索 (fullText) のときは Drive が並べ替えを受け付けないので、関連の高い順のまま返す
    const found = await searchDriveInsideRoot(
      settings.root_folder_id,
      `(name contains '${safe}' or fullText contains '${safe}') and trashed = false`,
      { maxResults: 50, maxPages: 3 },
    );
    if ('apiError' in found) return await driveApiError(c, found.apiError, 'search');
    if ('error' in found) {
      return c.json({ error: found.error === 'notfound' ? '連携しているフォルダが見つかりません。管理者に連携設定を確認してもらってください' : 'Drive の確認に失敗しました。時間をおいて再度お試しください' }, found.error === 'notfound' ? 400 : 500);
    }
    // 名前に一致するものを先に並べる
    const lower = term.toLowerCase();
    const files = [...found.files].sort((a, b) => {
      const an = String(a.name || '').toLowerCase().includes(lower) ? 0 : 1;
      const bn = String(b.name || '').toLowerCase().includes(lower) ? 0 : 1;
      return an - bn;
    });
    const [uploaders, folderNames] = await Promise.all([
      driveUploaderNames(supabase, organizationId, files.map((f: any) => f.id)),
      driveFolderNames(files.map((f: any) => f.parents?.[0]), settings.root_folder_id, settings.root_folder_name || 'ルート'),
    ]);
    return c.json({ success: true, files: files.map((f: any) => toClientDriveFile(f, uploaders, folderNames)) });
  } catch (error: any) {
    console.error('Drive search error:', error);
    return c.json({ error: '検索に失敗しました' }, 500);
  }
});

// 最近追加・更新されたファイル (フォルダは含めない)
// クエリ: days (1〜30、既定 7)
app.get("/make-server-04680042/organizations/:organizationId/drive-recent", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;
    const days = Math.min(Math.max(parseInt(c.req.query('days') || '7', 10) || 7, 1), 30);
    const sinceIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const found = await searchDriveInsideRoot(
      settings.root_folder_id,
      `trashed = false and modifiedTime > '${sinceIso}' and mimeType != '${DRIVE_FOLDER_MIME}'`,
      { orderBy: 'modifiedTime desc', maxResults: 100, maxPages: 3 },
    );
    if ('apiError' in found) return await driveApiError(c, found.apiError, 'recent');
    if ('error' in found) {
      return c.json({ error: found.error === 'notfound' ? '連携しているフォルダが見つかりません。管理者に連携設定を確認してもらってください' : 'Drive の確認に失敗しました。時間をおいて再度お試しください' }, found.error === 'notfound' ? 400 : 500);
    }
    const [uploaders, folderNames] = await Promise.all([
      driveUploaderNames(supabase, organizationId, found.files.map((f: any) => f.id)),
      driveFolderNames(found.files.map((f: any) => f.parents?.[0]), settings.root_folder_id, settings.root_folder_name || 'ルート'),
    ]);
    return c.json({ success: true, files: found.files.map((f: any) => toClientDriveFile(f, uploaders, folderNames)), days });
  } catch (error: any) {
    console.error('Drive recent error:', error);
    return c.json({ error: '最近のファイルの取得に失敗しました' }, 500);
  }
});

// 1 件のファイル・フォルダの情報 (ピンや通知から開くとき用)
app.get("/make-server-04680042/organizations/:organizationId/drive-file/:fileId", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;
    const fileId = c.req.param('fileId');
    const scope = await checkDriveItemInsideRoot(fileId, settings.root_folder_id);
    if (scope !== 'inside') return driveOutsideRootResponse(c, scope);
    const res = await driveFetch(`/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS + ',trashed')}`);
    if (!res.ok) return await driveApiError(c, res, 'file');
    const f = await res.json();
    if (f.trashed) return c.json({ error: 'このファイルはゴミ箱に移動されています' }, 404);
    const rootName = settings.root_folder_name || 'ルート';
    const [uploaders, folderNames, path] = await Promise.all([
      driveUploaderNames(supabase, organizationId, [f.id]),
      driveFolderNames([f.parents?.[0]], settings.root_folder_id, rootName),
      f.id === settings.root_folder_id ? Promise.resolve([]) : driveAncestorPath(f.id, settings.root_folder_id, rootName),
    ]);
    return c.json({ success: true, file: toClientDriveFile(f, uploaders, folderNames), path });
  } catch (error: any) {
    console.error('Drive file error:', error);
    return c.json({ error: 'ファイルの情報の取得に失敗しました' }, 500);
  }
});

// ファイルの中身 (アプリ内で見る・保存する)。サービスアカウントで取り出して、そのまま流す。
// クエリ: mode=view (見る。Google ドキュメント類は PDF) | download (保存。Google ドキュメント類は Office 形式)
// 応答は必ず「添付ファイル」として返し、画面は fetch で受け取って種類を自分で決めて表示する
// (HTML や SVG などをこのドメインのページとして開かせないため)
app.get("/make-server-04680042/organizations/:organizationId/drive-file/:fileId/content", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { settings } = r.ctx;
    const fileId = c.req.param('fileId');
    const mode = c.req.query('mode') === 'download' ? 'download' : 'view';
    const scope = await checkDriveItemInsideRoot(fileId, settings.root_folder_id);
    if (scope !== 'inside') return driveOutsideRootResponse(c, scope);

    const metaRes = await driveFetch(`/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,mimeType,size,trashed`);
    if (!metaRes.ok) return await driveApiError(c, metaRes, 'content meta');
    const meta = await metaRes.json();
    if (meta.trashed) return c.json({ error: 'このファイルはゴミ箱に移動されています' }, 404);
    const mime = String(meta.mimeType || '');
    let name = String(meta.name || 'file');
    let upstream: Response;
    let contentType: string;
    if (mime.startsWith('application/vnd.google-apps.')) {
      const ex = DRIVE_EXPORTS[mime];
      if (!ex) return c.json({ error: 'この種類のファイルはアプリ内で開けません。「Google で開く」を使ってください' }, 415);
      contentType = mode === 'view' ? ex.view : ex.download;
      const ext = mode === 'view' ? 'pdf' : ex.ext;
      if (!name.toLowerCase().endsWith(`.${ext}`)) name = `${name}.${ext}`;
      upstream = await driveFetch(`/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(contentType)}`);
      // Google の書き出しは 10MB までなので、大きいものは Google で開いてもらう
      if (!upstream.ok && upstream.status === 403) {
        const text = await upstream.text().catch(() => '');
        if (/exportSizeLimitExceeded/i.test(text)) {
          return c.json({ error: 'ファイルが大きいため、アプリ内では開けません。「Google で開く」を使ってください' }, 413);
        }
        console.error('[Drive] export failed:', upstream.status, text.slice(0, 300));
        return c.json({ error: 'Drive の権限が足りません。管理者に連携設定を確認してもらってください' }, 403);
      }
    } else {
      const size = Number(meta.size || 0);
      if (size > DRIVE_CONTENT_MAX_BYTES) {
        return c.json({ error: `ファイルが大きいため (${Math.round(size / 1024 / 1024)}MB)、アプリ内では開けません。「Google で開く」を使ってください` }, 413);
      }
      contentType = mime || 'application/octet-stream';
      upstream = await driveFetch(`/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    }
    if (!upstream.ok || !upstream.body) return await driveApiError(c, upstream, 'content');
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, X-File-Name',
      'X-File-Name': encodeURIComponent(name),
    };
    const len = upstream.headers.get('content-length');
    if (len) headers['Content-Length'] = len;
    return c.body(upstream.body, 200, headers);
  } catch (error: any) {
    console.error('Drive content error:', error);
    return c.json({ error: 'ファイルの取り出しに失敗しました' }, 500);
  }
});

// === ピン留め (個人) ===
// 一覧 (自分のピンだけ。連携していない団体では空)
app.get("/make-server-04680042/organizations/:organizationId/drive-pins", async (c) => {
  try {
    const r = await driveContext(c);
    if (r.res) return r.res;
    const { supabase, user, organizationId } = r.ctx;
    const { data: settings } = await supabase
      .from('organization_drive_settings').select('root_folder_id')
      .eq('organization_id', organizationId).maybeSingle();
    if (!settings?.root_folder_id) return c.json({ success: true, pins: [], configured: false });
    const { data: pins } = await supabase
      .from('organization_drive_pins')
      .select('drive_file_id, name, mime_type, web_view_link, pinned_at')
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .order('pinned_at', { ascending: false });
    return c.json({ success: true, pins: pins || [], configured: true });
  } catch (error: any) {
    console.error('Drive pins error:', error);
    return c.json({ error: 'ピンの取得に失敗しました' }, 500);
  }
});

// 追加 (body: { fileId }。名前・種類・リンクは Drive から取り直す)
app.post("/make-server-04680042/organizations/:organizationId/drive-pins", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, user, organizationId, settings } = r.ctx;
    const body = await c.req.json().catch(() => ({}));
    const fileId = (body.fileId || '').toString().trim();
    if (!fileId) return c.json({ error: 'fileId が必要です' }, 400);

    // 団体のルートフォルダの中のファイル・フォルダだけピン留めできる
    const scope = await checkDriveItemInsideRoot(fileId, settings.root_folder_id);
    if (scope !== 'inside') return driveOutsideRootResponse(c, scope);

    const metaRes = await driveFetch(
      `/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,mimeType,webViewLink`,
    );
    if (!metaRes.ok) return await driveApiError(c, metaRes, 'pin meta');
    const meta = await metaRes.json();
    const pinInfo = {
      name: typeof meta?.name === 'string' ? meta.name : '',
      mime_type: typeof meta?.mimeType === 'string' ? meta.mimeType : '',
      web_view_link: typeof meta?.webViewLink === 'string' && meta.webViewLink ? meta.webViewLink : null,
    };
    // 1 人 50 件まで
    const { count } = await supabase
      .from('organization_drive_pins').select('drive_file_id', { count: 'exact', head: true })
      .eq('organization_id', organizationId).eq('user_id', user.id);
    if ((count || 0) >= 50) return c.json({ error: 'ピンは 50 件までです。使わないピンを外してください' }, 400);

    const { data: pin, error: upsertErr } = await supabase
      .from('organization_drive_pins')
      .upsert({
        organization_id: organizationId,
        user_id: user.id,
        drive_file_id: fileId,
        ...pinInfo,
        pinned_by: user.id,
        pinned_at: new Date().toISOString(),
      }, { onConflict: 'organization_id,user_id,drive_file_id' })
      .select('drive_file_id, name, mime_type, web_view_link, pinned_at')
      .single();
    if (upsertErr) {
      console.error('[Drive] pin upsert error:', upsertErr);
      return c.json({ error: 'ピン留めに失敗しました' }, 500);
    }
    return c.json({ success: true, pin });
  } catch (error: any) {
    console.error('Drive pin error:', error);
    return c.json({ error: 'ピン留めに失敗しました' }, 500);
  }
});

// 解除 (自分のピンだけ)
app.delete("/make-server-04680042/organizations/:organizationId/drive-pins/:fileId", async (c) => {
  try {
    const r = await driveContext(c);
    if (r.res) return r.res;
    const { supabase, user, organizationId } = r.ctx;
    const { error } = await supabase
      .from('organization_drive_pins')
      .delete()
      .eq('organization_id', organizationId)
      .eq('user_id', user.id)
      .eq('drive_file_id', c.req.param('fileId'));
    if (error) {
      console.error('[Drive] unpin error:', error);
      return c.json({ error: 'ピンを外せませんでした' }, 500);
    }
    return c.json({ success: true });
  } catch (error: any) {
    console.error('Drive unpin error:', error);
    return c.json({ error: 'ピンを外せませんでした' }, 500);
  }
});

// Drive へのファイルの追加 (Edge Function を通してサービスアカウントで送る)
// - Edge Function のリクエストの大きさの都合で、1 ファイル 25MB まで
// - 追加した人を drive_uploads に記録する (Drive 上はサービスアカウントが作ったことになるため)
// FormData: file (必須)、parentFolderId (省略時は団体のルート)
app.post("/make-server-04680042/organizations/:organizationId/drive-upload", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, user, organizationId, settings } = r.ctx;

    const formData = await c.req.formData();
    const file = formData.get('file') as File | null;
    const rawParentFolderId = formData.get('parentFolderId');
    const parentFolderId = (typeof rawParentFolderId === 'string' ? rawParentFolderId.trim() : '') || settings.root_folder_id;
    if (!file || typeof (file as any).arrayBuffer !== 'function') return c.json({ error: 'ファイルが必要です' }, 400);
    if (file.size > 25 * 1024 * 1024) return c.json({ error: 'ファイルが大きすぎます (25MB まで)' }, 413);
    const fileName = String(file.name || 'file').slice(0, 250);

    // 団体のルートフォルダの中にだけ追加できる (他団体の Drive へ書き込めないように)
    const scope = await checkDriveItemInsideRoot(parentFolderId, settings.root_folder_id);
    if (scope !== 'inside') return driveOutsideRootResponse(c, scope);

    const token = await getGoogleAccessToken();
    if (!token) return c.json({ error: 'Drive の認証に失敗しました。時間をおいて再度お試しください' }, 500);

    const fileBytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = file.type || 'application/octet-stream';
    const metadata = JSON.stringify({ name: fileName, parents: [parentFolderId], mimeType });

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
      `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`,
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
      console.error('[Drive] multipart upload failed:', driveRes.status, text.slice(0, 500));
      if (/storageQuotaExceeded|storage quota/i.test(text)) {
        return c.json({ error: '連携しているフォルダが共有ドライブの中にないため、アプリからは追加できません。管理者に連携設定を確認してもらってください' }, 400);
      }
      if (driveRes.status === 403) {
        return c.json({ error: 'Drive に追加する権限がありません。管理者に連携設定を確認してもらってください' }, 403);
      }
      return c.json({ error: 'Drive への追加に失敗しました。時間をおいて再度お試しください' }, 502);
    }
    const data = await driveRes.json();
    const { error: logErr } = await supabase.from('drive_uploads').upsert({
      organization_id: organizationId,
      drive_file_id: data.id,
      user_id: user.id,
      file_name: data.name || fileName,
    });
    if (logErr) console.error('[Drive] upload record error:', logErr);
    const uploaders = await driveUploaderNames(supabase, organizationId, [data.id]);
    return c.json({ success: true, file: toClientDriveFile(data, uploaders) });
  } catch (error: any) {
    console.error('Upload error:', error);
    return c.json({ error: 'Drive への追加に失敗しました' }, 500);
  }
});

// アプリから追加したファイルを、ほかのメンバーに知らせる (追加し終えたあとにまとめて 1 回呼ぶ)
// body: { fileIds: string[] } … 自分がこの 1 時間に追加したものだけが対象
app.post("/make-server-04680042/organizations/:organizationId/drive-upload/notify", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, user, organizationId } = r.ctx;
    const body = await c.req.json().catch(() => ({}));
    const ids: string[] = Array.isArray(body.fileIds) ? body.fileIds.filter((x: any) => typeof x === 'string').slice(0, 100) : [];
    const folderId = typeof body.folderId === 'string' ? body.folderId : '';
    if (ids.length === 0) return c.json({ success: true, notified: 0 });
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data: rows } = await supabase
      .from('drive_uploads').select('drive_file_id, file_name, created_at')
      .eq('organization_id', organizationId).eq('user_id', user.id)
      .in('drive_file_id', ids).gte('created_at', since)
      .order('created_at', { ascending: true });
    const list = rows || [];
    if (list.length === 0) return c.json({ success: true, notified: 0 });
    const { data: profile } = await supabase.from('public_user_profiles').select('name').eq('id', user.id).maybeSingle();
    const who = profile?.name || 'メンバー';
    const first = list[0].file_name || 'ファイル';
    const message = list.length === 1
      ? `${who}さんが「${first}」を追加しました`
      : `${who}さんが「${first}」ほか${list.length - 1}件を追加しました`;
    // 通知を押したら、追加したフォルダを開く (フォルダが団体の中かは開くときに確かめる)
    const link = folderId && /^[A-Za-z0-9_-]{5,200}$/.test(folderId) ? `drive:${folderId}` : 'drive';
    await notifyOrgMembers(supabase, organizationId, 'drive_file', 'Google Drive に新しいファイル', message, user.id, who, undefined, link);
    return c.json({ success: true, notified: list.length });
  } catch (error: any) {
    console.error('Drive upload notify error:', error);
    return c.json({ error: '通知に失敗しました' }, 500);
  }
});

// Drive で直接追加された新着ファイルを確かめて、メンバーに知らせる。
// 定期実行の仕組みが無いため、メンバーがアプリ (ホーム・Drive の画面) を開いたときに呼ばれる。
// 団体ごとに 10 分に 1 回まで。アプリから追加したもの (drive_uploads) は追加したときに知らせているので除く。
app.post("/make-server-04680042/organizations/:organizationId/drive-new-files/check", async (c) => {
  try {
    const r = await driveContext(c, { needSettings: true });
    if (r.res) return r.res;
    const { supabase, organizationId, settings } = r.ctx;
    const nowIso = new Date().toISOString();
    const limitIso = new Date(Date.now() - DRIVE_NEW_FILES_INTERVAL_MS).toISOString();
    // 確認の順番取り (同時に呼ばれても 1 回だけ進む)
    const { data: claimed, error: claimErr } = await supabase
      .from('organization_drive_settings')
      .update({ new_files_checked_at: nowIso })
      .eq('organization_id', organizationId)
      .eq('root_folder_id', settings.root_folder_id)
      .or(`new_files_checked_at.is.null,new_files_checked_at.lt.${limitIso}`)
      .select('new_files_seen_until');
    if (claimErr) {
      console.error('[Drive] new files claim error:', claimErr);
      return c.json({ success: true, checked: false });
    }
    if (!claimed || claimed.length === 0) return c.json({ success: true, checked: false });
    const seenUntil: string | null = claimed[0].new_files_seen_until;
    if (!seenUntil) {
      // はじめての確認: いまより前のファイルは知らせない
      await supabase.from('organization_drive_settings').update({ new_files_seen_until: nowIso }).eq('organization_id', organizationId);
      return c.json({ success: true, checked: true, notified: 0 });
    }
    const found = await searchDriveInsideRoot(
      settings.root_folder_id,
      `trashed = false and createdTime > '${seenUntil}' and mimeType != '${DRIVE_FOLDER_MIME}'`,
      { orderBy: 'createdTime desc', maxResults: 50, maxPages: 2 },
    );
    if ('apiError' in found) {
      await found.apiError.text().catch(() => '');
      return c.json({ success: true, checked: false });
    }
    if ('error' in found) return c.json({ success: true, checked: false });
    const files = found.files;
    if (files.length === 0) return c.json({ success: true, checked: true, notified: 0 });
    const latest = files.reduce((m: string, f: any) => (f.createdTime && f.createdTime > m ? f.createdTime : m), seenUntil);
    const { data: uploadedRows } = await supabase
      .from('drive_uploads').select('drive_file_id')
      .eq('organization_id', organizationId).in('drive_file_id', files.map((f: any) => f.id));
    const appIds = new Set((uploadedRows || []).map((r: any) => r.drive_file_id));
    const outside = files.filter((f: any) => !appIds.has(f.id));
    await supabase.from('organization_drive_settings').update({ new_files_seen_until: latest }).eq('organization_id', organizationId);
    if (outside.length === 0) return c.json({ success: true, checked: true, notified: 0 });
    const first = outside[outside.length - 1];
    const message = outside.length === 1
      ? `「${first.name}」が追加されました`
      : `「${first.name}」ほか${outside.length - 1}件のファイルが追加されました`;
    const parents = new Set(outside.map((f: any) => f.parents?.[0]).filter(Boolean));
    const link = parents.size === 1 ? `drive:${Array.from(parents)[0]}` : 'drive';
    await notifyOrgMembers(supabase, organizationId, 'drive_file', 'Google Drive に新しいファイル', message, '', 'Google Drive', undefined, link);
    return c.json({ success: true, checked: true, notified: outside.length });
  } catch (error: any) {
    console.error('Drive new files check error:', error);
    return c.json({ success: true, checked: false });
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
// コードの発行記録 (IP・ブラウザの情報を含む) を残す期間。名簿 (google_login_roster) は消さない
const GOOGLE_LOGIN_RECORD_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const GOOGLE_LOGIN_ROSTER_DEVICES_MAX = 10;

// 2週間より古い発行記録を消す (全団体分。発行・一覧のたびに呼ぶ。失敗しても処理は続ける)
async function purgeOldGoogleLoginRecords(supabase: any) {
  const cutoff = new Date(Date.now() - GOOGLE_LOGIN_RECORD_KEEP_MS).toISOString();
  const { error } = await supabase.from('google_login_records').delete().lt('created_at', cutoff);
  if (error) console.error('google-login purge error:', error);
}

// ログインしたことのあるメンバーの名簿を更新する (1人1行。氏名・日時・ログイン端末・回数)
async function recordGoogleLoginRoster(
  supabase: any, organizationId: string, userId: string, userName: string | null, device: string, atIso: string,
) {
  const { data: row, error: selectError } = await supabase
    .from('google_login_roster')
    .select('login_devices, login_count')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .maybeSingle();
  if (selectError) { console.error('google-login roster select error:', selectError); return; }
  const devices = [device, ...((row?.login_devices as string[] | null) || []).filter(d => d !== device)]
    .slice(0, GOOGLE_LOGIN_ROSTER_DEVICES_MAX);
  const { error } = row
    ? await supabase.from('google_login_roster').update({
        user_name: userName,
        last_login_at: atIso,
        last_login_device: device,
        login_devices: devices,
        login_count: (row.login_count || 0) + 1,
      }).eq('organization_id', organizationId).eq('user_id', userId)
    : await supabase.from('google_login_roster').insert({
        organization_id: organizationId,
        user_id: userId,
        user_name: userName,
        first_login_at: atIso,
        last_login_at: atIso,
        last_login_device: device,
        login_devices: devices,
        login_count: 1,
      });
  if (error) console.error('google-login roster write error:', error);
}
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

    // 名簿の更新・管理者への通知・古い記録の削除は、コードの表示を待たせないよう裏で行う
    const afterSession = (async () => {
      await recordGoogleLoginRoster(supabase, organizationId, user.id, userName, device.label, nowIso);
      const { data: org } = await supabase.from('organizations').select('name').eq('id', organizationId).maybeSingle();
      const { data: admins } = await supabase
        .from('organization_members').select('user_id')
        .eq('organization_id', organizationId).eq('role', 'admin');
      for (const a of admins || []) {
        if (a.user_id === user.id) continue;
        await createNotification(
          supabase, a.user_id, organizationId, 'google_login',
          'Google認証でログインがありました',
          `${userName || 'メンバー'}さんが${org?.name ? `${org.name}の` : ''}Googleアカウントにログインします (${device.label})`,
          user.id, userName || undefined, record.id, 'googleAuth:records',
        );
      }
      await purgeOldGoogleLoginRecords(supabase);
    })().catch(err => console.error('google-login after-session error:', err));
    // 応答を返したあとも裏の処理を最後まで走らせる (Supabase Edge Runtime の waitUntil があれば使う)
    try { (globalThis as any).EdgeRuntime?.waitUntil?.(afterSession); } catch { /* 無い環境では fire-and-forget */ }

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

    await purgeOldGoogleLoginRecords(supabase);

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

// ログインしたことのあるメンバーの名簿 (管理者のみ)。発行記録と違い2週間では消えない
app.get("/make-server-04680042/organizations/:organizationId/google-login/roster", async (c) => {
  try {
    const auth = await authorizeGoogleLoginRequest(c, { adminOnly: true });
    if ('res' in auth) return auth.res;
    const { supabase, organizationId } = auth;
    const { data: rows, error } = await supabase
      .from('google_login_roster')
      .select('user_id, user_name, first_login_at, last_login_at, last_login_device, login_devices, login_count')
      .eq('organization_id', organizationId)
      .order('last_login_at', { ascending: false })
      .limit(500);
    if (error) {
      console.error('google-login roster select error:', error);
      return c.json({ error: '名簿の取得に失敗しました' }, 500);
    }
    // いまの所属 (退会した人は「退会済み」と出す)
    const ids = (rows || []).map((r: any) => r.user_id);
    const memberIds = new Set<string>();
    if (ids.length > 0) {
      const { data: members } = await supabase
        .from('organization_members').select('user_id')
        .eq('organization_id', organizationId).in('user_id', ids);
      for (const m of members || []) memberIds.add(m.user_id);
    }
    return c.json({
      success: true,
      roster: (rows || []).map((r: any) => ({
        userId: r.user_id,
        userName: r.user_name,
        firstLoginAt: r.first_login_at,
        lastLoginAt: r.last_login_at,
        lastLoginDevice: r.last_login_device,
        loginDevices: r.login_devices || [],
        loginCount: r.login_count || 0,
        isMember: memberIds.has(r.user_id),
      })),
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

// プロジェクト更新
app.put("/make-server-04680042/projects/:organizationId/:projectId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const projectId = c.req.param('projectId');
    const body = await c.req.json();
    const { title, description, status, priority, startDate, dueDate, assigneeIds, department, departments } = body;
    // 担当部門（複数）。後方互換で単一 department も受け付ける
    const deptArray: string[] = Array.isArray(departments)
      ? departments.filter((d: any) => typeof d === 'string' && d)
      : (department ? [department] : []);
    // 部分更新: リクエストに含まれるフィールドだけを更新する（未指定は既存値を維持）
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
    if (has('title') && (typeof title !== 'string' || !title.trim())) {
      return c.json({ error: 'タイトルを入力してください' }, 400);
    }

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
    // 重複を除いた担当者 (以降はこちらだけを使う)
    const uniqueAssigneeIds: string[] = Array.isArray(assigneeIds)
      ? [...new Set<string>(assigneeIds.filter((x: unknown): x is string => typeof x === 'string'))]
      : [];
    if (uniqueAssigneeIds.length > 200) {
      return c.json({ error: '担当者が多すぎます' }, 400);
    }
    // 担当者は assigneeIds が指定された場合のみ更新対象にする
    const assigneesProvided = assigneeIds != null;
    let currentAssigneeIds: string[] = [];
    if (assigneesProvided) {
      const { data: currentAssignees, error: currentAssigneesError } = await supabase
        .from('project_assignees')
        .select('user_id')
        .eq('project_id', projectId);
      if (currentAssigneesError) {
        console.error('Project assignees fetch error:', currentAssigneesError);
        return c.json({ error: 'プロジェクトの更新に失敗しました' }, 500);
      }
      currentAssigneeIds = (currentAssignees || []).map((a: { user_id: string }) => a.user_id);
    }
    if (uniqueAssigneeIds.length > 0) {
      const invalidAssigneeIds = await findInvalidAssigneeIds(
        supabase, access.project.organization_id, uniqueAssigneeIds,
        currentAssigneeIds,
      );
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    // プロジェクト更新（指定されたフィールドのみ）
    const projectUpdate: Record<string, unknown> = {};
    if (has('title')) projectUpdate.title = title.trim();
    if (has('description')) projectUpdate.description = description || '';
    if (has('status')) projectUpdate.status = status;
    if (has('priority')) projectUpdate.priority = priority;
    if (has('startDate')) projectUpdate.start_date = startDate || null;
    if (has('dueDate')) projectUpdate.due_date = dueDate || null;
    if (has('departments') || has('department')) {
      projectUpdate.departments = deptArray;
      projectUpdate.department = deptArray[0] || null;
    }

    if (Object.keys(projectUpdate).length > 0) {
      const { error: updateError } = await supabase
        .from('projects')
        .update(projectUpdate)
        .eq('id', projectId);

      if (updateError) {
        console.error('Project update error:', updateError);
        return c.json({ error: 'プロジェクトの更新に失敗しました' }, 500);
      }
    }

    // 担当者を差分で更新（削除は外れた人のみ、追加は増えた人のみ）
    if (assigneesProvided) {
      const toRemove = currentAssigneeIds.filter((id) => !uniqueAssigneeIds.includes(id));
      const toAdd = uniqueAssigneeIds.filter((id) => !currentAssigneeIds.includes(id));

      if (toAdd.length > 0) {
        const { error: insertError } = await supabase
          .from('project_assignees')
          .insert(toAdd.map((userId: string) => ({ project_id: projectId, user_id: userId })));
        if (insertError) {
          console.error('Project assignees insert error:', insertError);
          return c.json({ error: '担当者の更新に失敗しました' }, 500);
        }
      }
      if (toRemove.length > 0) {
        const { error: deleteError } = await supabase
          .from('project_assignees')
          .delete()
          .eq('project_id', projectId)
          .in('user_id', toRemove);
        if (deleteError) {
          console.error('Project assignees delete error:', deleteError);
          return c.json({ error: '担当者の更新に失敗しました' }, 500);
        }
      }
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
    // 重複を除いた担当者 (同じユーザーを並べて担当通知を大量に送れないように。以降はこちらだけを使う)
    const uniqueAssigneeIds: string[] = Array.isArray(assigneeIds)
      ? [...new Set<string>(assigneeIds.filter((x: unknown): x is string => typeof x === 'string'))]
      : [];
    if (uniqueAssigneeIds.length > 200) {
      return c.json({ error: '担当者が多すぎます' }, 400);
    }
    if (uniqueAssigneeIds.length > 0) {
      const invalidAssigneeIds = await findInvalidAssigneeIds(supabase, access.project.organization_id, uniqueAssigneeIds);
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

    if (uniqueAssigneeIds.length > 0) {
      // project_task_assignees
      const taskAssigneeInserts = uniqueAssigneeIds.map((userId: string) => ({
        task_id: task.id,
        user_id: userId,
      }));
      const { error: taskAssigneesError } = await supabase.from('task_assignees').insert(taskAssigneeInserts);

      // todo_assignees
      const todoAssigneeInserts = uniqueAssigneeIds.map((userId: string) => ({
        todo_id: todo.id,
        user_id: userId,
      }));
      const { error: todoAssigneesError } = await supabase.from('todo_assignees').insert(todoAssigneeInserts);

      if (taskAssigneesError || todoAssigneesError) {
        console.error('Task assignees creation error:', taskAssigneesError || todoAssigneesError);
        // ベストエフォートでこのリクエストの書き込みを巻き戻す
        await supabase.from('task_assignees').delete().eq('task_id', task.id);
        await supabase.from('todo_assignees').delete().eq('todo_id', todo.id);
        await supabase.from('project_tasks').delete().eq('id', task.id);
        await supabase.from('todos').delete().eq('id', todo.id);
        return c.json({ error: 'タスクの担当者の登録に失敗しました。もう一度お試しください' }, 500);
      }

      // 担当者（自分以外）に通知を送信
      // 通知の団体は受信者ごとに決める (接続済み団体の担当者にも、その人が所属する団体の通知として届ける)
      if (shouldNotify) {
        const notificationOrgs = await resolveProjectNotificationOrgs(
          supabase, access.project.organization_id, organizationId,
          uniqueAssigneeIds.filter((assigneeId) => assigneeId !== user.id),
        );
        for (const assigneeId of uniqueAssigneeIds) {
          if (assigneeId !== user.id) {
            await createNotification(
              supabase,
              assigneeId,
              notificationOrgs.get(assigneeId) || access.project.organization_id,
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
    // 重複を除いた担当者 (同じユーザーを並べて担当通知を大量に送れないように。以降はこちらだけを使う)
    let uniqueAssigneeIds: string[] = [];
    if (assigneeIds !== undefined) {
      if (!Array.isArray(assigneeIds)) {
        return c.json({ error: '担当者の指定が不正です' }, 400);
      }
      uniqueAssigneeIds = [...new Set<string>(assigneeIds.filter((x: unknown): x is string => typeof x === 'string'))];
      if (uniqueAssigneeIds.length > 200) {
        return c.json({ error: '担当者が多すぎます' }, 400);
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
        supabase, access.project.organization_id, uniqueAssigneeIds,
        (currentTaskAssignees || []).map((a: { user_id: string }) => a.user_id),
      );
      if (invalidAssigneeIds.length > 0) {
        return c.json({ error: '担当者に指定できないユーザーが含まれています' }, 400);
      }
    }

    const userName = user.user_metadata?.name || user.email || 'Unknown';

    // 履歴記録用のtodoId（todo_idがある場合はそれを使用、ない場合はtaskIdを使用）
    const historyTodoId = task?.todo_id || taskId;
    // 履歴は案件の所属団体のキーに記録する (他団体の案件の完了切り替えも同じ履歴に残し、GET history と揃える)
    const historyOrgId = access.project.organization_id;

    // 更新データを構築
    const updateData: Record<string, unknown> = {};
    if (title !== undefined) updateData.title = title;
    if (description !== undefined) updateData.description = description;
    if (completed !== undefined) updateData.completed = completed;
    if (dueDate !== undefined) updateData.due_date = dueDate || null;
    if (location !== undefined) updateData.location = location;

    // 失敗時にこのリクエストの書き込みを巻き戻すための取り消し処理（後入れ先出し）
    const undoStack: Array<() => PromiseLike<unknown>> = [];
    const rollbackAll = async () => {
      for (const undo of [...undoStack].reverse()) {
        try { await undo(); } catch (e) { console.error('Task update rollback error:', e); }
      }
    };
    // 履歴は1リクエストにつき1回だけ KV へ追記する
    const historyEntries: Array<ReturnType<typeof makeTaskHistoryEntry>> = [];

    // タスク更新（変更するフィールドがあるときのみ）
    if (Object.keys(updateData).length > 0) {
      const { error: updateError } = await supabase
        .from('project_tasks')
        .update(updateData)
        .eq('id', taskId);

      if (updateError) {
        console.error('Task update error:', updateError);
        return c.json({ error: 'タスクの更新に失敗しました' }, 500);
      }
      const prevTaskValues: Record<string, unknown> = {};
      for (const k of Object.keys(updateData)) prevTaskValues[k] = (task as Record<string, unknown>)[k];
      undoStack.push(() => supabase.from('project_tasks').update(prevTaskValues).eq('id', taskId));
    }

    // 編集履歴を記録
    if (task) {
      // completedの変更（ステータス変更）
      if (completed !== undefined && task.completed !== completed) {
        historyEntries.push(makeTaskHistoryEntry(
          'status_change',
          user.id,
          userName,
          'completed',
          String(task.completed),
          String(completed)
        ));
      }

      // タイトルの変更
      if (title !== undefined && task.title !== title) {
        historyEntries.push(makeTaskHistoryEntry(
          'edit',
          user.id,
          userName,
          'title',
          task.title || '',
          title
        ));
      }

      // 説明の変更
      if (description !== undefined && task.description !== description) {
        historyEntries.push(makeTaskHistoryEntry(
          'edit',
          user.id,
          userName,
          'description',
          task.description || '',
          description
        ));
      }

      // 期限の変更
      if (dueDate !== undefined && task.due_date !== dueDate) {
        historyEntries.push(makeTaskHistoryEntry(
          'edit',
          user.id,
          userName,
          'due_date',
          task.due_date?.split('T')[0] || '',
          dueDate || ''
        ));
      }

      // 場所の変更
      if (location !== undefined && task.location !== location) {
        historyEntries.push(makeTaskHistoryEntry(
          'edit',
          user.id,
          userName,
          'location',
          task.location || '',
          location
        ));
      }
    }

    // 紐付けられたTodoも同期更新
    if (task?.todo_id && Object.keys(updateData).length > 0) {
      const todoUpdateData: Record<string, unknown> = {};
      if (title !== undefined) todoUpdateData.title = title;
      if (description !== undefined) todoUpdateData.description = description;
      if (completed !== undefined) todoUpdateData.completed = completed;
      if (dueDate !== undefined) todoUpdateData.due_date = dueDate || null;
      if (location !== undefined) todoUpdateData.location = location;

      const { data: prevTodo } = await supabase
        .from('todos')
        .select('title, description, completed, due_date, location')
        .eq('id', task.todo_id)
        .maybeSingle();

      const { error: todoUpdateError } = await supabase
        .from('todos')
        .update(todoUpdateData)
        .eq('id', task.todo_id);

      if (todoUpdateError) {
        console.error('Todo sync update error:', todoUpdateError);
        await rollbackAll();
        return c.json({ error: 'タスクの更新に失敗しました' }, 500);
      }
      if (prevTodo) {
        const prevTodoValues: Record<string, unknown> = {};
        for (const k of Object.keys(todoUpdateData)) prevTodoValues[k] = (prevTodo as Record<string, unknown>)[k];
        undoStack.push(() => supabase.from('todos').update(prevTodoValues).eq('id', task.todo_id));
      }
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
      const newAssigneeNames = await getAssigneeNames(uniqueAssigneeIds);

      // 担当者が変更されたか確認
      const assigneesChanged = JSON.stringify(existingIds.sort()) !== JSON.stringify([...uniqueAssigneeIds].sort());

      // 差分で更新（外れた人だけ削除、増えた人だけ追加）
      const toRemove = existingIds.filter((id) => !uniqueAssigneeIds.includes(id));
      const toAdd = uniqueAssigneeIds.filter((id) => !existingIds.includes(id));

      if (toAdd.length > 0) {
        const { error: addTaskErr } = await supabase
          .from('task_assignees')
          .insert(toAdd.map((userId: string) => ({ task_id: taskId, user_id: userId })));
        if (addTaskErr) {
          console.error('Task assignees insert error:', addTaskErr);
          await rollbackAll();
          return c.json({ error: '担当者の更新に失敗しました' }, 500);
        }
        undoStack.push(() => supabase.from('task_assignees').delete().eq('task_id', taskId).in('user_id', toAdd));
      }
      if (toRemove.length > 0) {
        const { error: delTaskErr } = await supabase
          .from('task_assignees')
          .delete()
          .eq('task_id', taskId)
          .in('user_id', toRemove);
        if (delTaskErr) {
          console.error('Task assignees delete error:', delTaskErr);
          await rollbackAll();
          return c.json({ error: '担当者の更新に失敗しました' }, 500);
        }
        undoStack.push(() => supabase.from('task_assignees').insert(toRemove.map((userId: string) => ({ task_id: taskId, user_id: userId }))));
      }

      // todo_assignees（紐付けられたTodoがある場合）
      if (task?.todo_id) {
        const todoId = task.todo_id;
        if (toAdd.length > 0) {
          const { error: addTodoErr } = await supabase
            .from('todo_assignees')
            .insert(toAdd.map((userId: string) => ({ todo_id: todoId, user_id: userId })));
          if (addTodoErr) {
            console.error('Todo assignees insert error:', addTodoErr);
            await rollbackAll();
            return c.json({ error: '担当者の更新に失敗しました' }, 500);
          }
          undoStack.push(() => supabase.from('todo_assignees').delete().eq('todo_id', todoId).in('user_id', toAdd));
        }
        if (toRemove.length > 0) {
          const { error: delTodoErr } = await supabase
            .from('todo_assignees')
            .delete()
            .eq('todo_id', todoId)
            .in('user_id', toRemove);
          if (delTodoErr) {
            console.error('Todo assignees delete error:', delTodoErr);
            await rollbackAll();
            return c.json({ error: '担当者の更新に失敗しました' }, 500);
          }
          undoStack.push(() => supabase.from('todo_assignees').insert(toRemove.map((userId: string) => ({ todo_id: todoId, user_id: userId }))));
        }
      }

      // 担当者変更の履歴を記録
      if (assigneesChanged) {
        historyEntries.push(makeTaskHistoryEntry(
          'edit',
          user.id,
          userName,
          'assignees',
          oldAssigneeNames.join(', ') || '(未設定)',
          newAssigneeNames.join(', ') || '(未設定)'
        ));
      }

      // 新しく追加された担当者に通知を送信
      // 通知の団体は受信者ごとに決める (接続済み団体の担当者にも、その人が所属する団体の通知として届ける)
      const assignerName = user.user_metadata?.name || user.email;
      const taskTitle = title || '（タスク）';
      const notificationOrgs = await resolveProjectNotificationOrgs(
        supabase, access.project.organization_id, organizationId,
        uniqueAssigneeIds.filter((assigneeId) => !existingIds.includes(assigneeId) && assigneeId !== user.id),
      );

      for (const assigneeId of uniqueAssigneeIds) {
        if (!existingIds.includes(assigneeId) && assigneeId !== user.id) {
          await createNotification(
            supabase,
            assigneeId,
            notificationOrgs.get(assigneeId) || access.project.organization_id,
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

    // 編集履歴を1回の読み書きでまとめて保存
    await appendTaskHistory(historyOrgId, historyTodoId, historyEntries);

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

    // 紐付けられたTodoも削除（サブタスク・コメント・担当者を含む）
    // project_tasks は削除済みのため、付随データの失敗は記録して継続し、todos の削除失敗のみエラーにする
    if (task?.todo_id) {
      const todoCleanupSteps: Array<[string, PromiseLike<{ error: unknown }>]> = [
        ['subtasks', supabase.from('subtasks').delete().eq('todo_id', task.todo_id)],
        ['todo_assignees', supabase.from('todo_assignees').delete().eq('todo_id', task.todo_id)],
        ['todo_comments', supabase.from('todo_comments').delete().eq('todo_id', task.todo_id)],
      ];
      for (const [label, q] of todoCleanupSteps) {
        const { error } = await q;
        if (error) console.error(`Task delete cleanup error (${label}):`, error);
      }
      const { error: todoDeleteError } = await supabase.from('todos').delete().eq('id', task.todo_id);
      if (todoDeleteError) {
        console.error('Todo delete error:', todoDeleteError);
        return c.json({ error: 'タスクの削除は完了しましたが、関連データの削除に失敗しました。画面を更新してください' }, 500);
      }

      // 編集履歴 (KV) も削除する
      try {
        await kv.del(`task_history:${access.project.organization_id}:${task.todo_id}`);
      } catch (e) {
        console.error('Task history delete error:', e);
      }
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
    const access = await getProjectAccess(supabase, user.id, organizationId, projectId);
    if (!access) {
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

    // 通知の団体は受信者ごとに決める (案件の団体のメンバーには案件の団体、それ以外はパスの団体、
    // それも無ければ案件の一覧に表示される接続済み団体の通知として届ける。resolveProjectNotificationOrgs 参照)
    const notificationOrgs = await resolveProjectNotificationOrgs(
      supabase, access.project.organization_id, organizationId, [...notificationTargets],
    );
    for (const targetUserId of notificationTargets) {
      await createNotification(
        supabase,
        targetUserId,
        notificationOrgs.get(targetUserId) || access.project.organization_id,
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
// Todoリスト（タスク）API
// =====================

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
    // 履歴の団体: 案件タスクは案件の所属団体 (タスク更新時の記録先と同じ)、それ以外はパスの団体
    let historyOrgId = organizationId;

    // まずproject_tasksテーブルでtodo_idを探す (取得に失敗した場合は拒否)
    const { data: projectTask, error: projectTaskError } = await supabase
      .from('project_tasks')
      .select('todo_id, project_id')
      .eq('id', todoId)
      .maybeSingle();
    if (projectTaskError) {
      console.error('Project task fetch error:', projectTaskError);
      return c.json({ error: '編集履歴の取得に失敗しました' }, 500);
    }

    // 認可: 案件タスクの場合は案件へのアクセス権 (他団体の案件も閲覧可)。
    // 案件タスクの ID でない場合は todo の ID として getTodoAccess で判定
    // (todo がパスの団体のものでそのメンバーであること。判定に失敗した場合は拒否)
    if (projectTask) {
      const access = await getProjectAccess(supabase, user.id, organizationId, projectTask.project_id);
      if (!access) {
        return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
      }
      historyOrgId = access.project.organization_id;
    } else if (!(await getTodoAccess(supabase, user.id, organizationId, todoId))) {
      return c.json({ error: 'このタスクにアクセスする権限がありません' }, 403);
    }

    if (projectTask?.todo_id) {
      // project_taskに紐付くtodo_idがある場合はそれを使用
      historyTodoId = projectTask.todo_id;
    }

    // KVから編集履歴を取得 (案件の所属団体のキー + 以前パスの団体のキーで記録された分も合わせる)
    const historyOrgIds = [...new Set([historyOrgId, organizationId])];
    const readHistory = async (id: string) => {
      const lists = await Promise.all(historyOrgIds.map((orgId) => kv.get(`task_history:${orgId}:${id}`)));
      return lists.flatMap((list) => (Array.isArray(list) ? list : []));
    };
    let history = await readHistory(historyTodoId);

    // もし履歴が見つからず、project_taskの場合はtaskId自体でも検索
    if (history.length === 0 && projectTask) {
      history = await readHistory(todoId);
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
  await appendTaskHistory(organizationId, todoId, [
    makeTaskHistoryEntry(action, userId, userName, field, oldValue, newValue),
  ]);
}

// 履歴エントリを1件組み立てる（保存はしない）
function makeTaskHistoryEntry(
  action: string,
  userId: string,
  userName: string,
  field?: string,
  oldValue?: string,
  newValue?: string
) {
  return {
    id: crypto.randomUUID(),
    action,
    field,
    oldValue,
    newValue,
    userId,
    userName,
    changedAt: new Date().toISOString(),
  };
}

// 複数の履歴エントリを1回の読み書き (get → set) でまとめて追記する
// 1リクエスト内で何度も get/set を繰り返すと同時編集で履歴が欠落するため
async function appendTaskHistory(
  organizationId: string,
  todoId: string,
  entries: Array<ReturnType<typeof makeTaskHistoryEntry>>
) {
  if (entries.length === 0) return;
  try {
    const historyKey = `task_history:${organizationId}:${todoId}`;
    const history = await kv.get(historyKey) || [];

    history.push(...entries);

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

    if (!title || !category || !shareType || !file || typeof file === 'string') {
      return c.json({ error: '必要な情報が不足しています' }, 400);
    }

    // 共有範囲は all / admin / specific のみ
    if (!['all', 'admin', 'specific'].includes(shareType)) {
      return c.json({ error: '共有範囲の指定が正しくありません' }, 400);
    }

    // ファイルはPDFのみ（拡張子と content-type の両方を確認）・20MB以内
    // (スマホのブラウザは PDF でも content-type を空や octet-stream で送ることがあるため、
    //  その場合はファイル先頭が %PDF かどうかで判定する)
    const pdfTypeOk = file.type === 'application/pdf' || file.type === '' || file.type === 'application/octet-stream';
    const pdfHead = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    const pdfMagicOk = String.fromCharCode(...pdfHead).startsWith('%PDF-');
    if (!/\.pdf$/i.test(file.name) || !pdfTypeOk || !pdfMagicOk) {
      return c.json({ error: 'PDFファイルのみアップロードできます' }, 400);
    }
    if (file.size > MANUAL_FILE_MAX_BYTES) {
      return c.json({ error: 'ファイルサイズは20MB以内にしてください' }, 400);
    }

    // カテゴリは同じ団体のカテゴリIDのみ
    const { data: categoryRow } = await supabase
      .from('manual_categories')
      .select('id')
      .eq('id', category)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!categoryRow) {
      return c.json({ error: 'カテゴリの指定が正しくありません' }, 400);
    }

    // 特定メンバー共有: JSON を先に検証し、団体メンバー以外が含まれていたら拒否（登録前に判定する）
    let validatedMemberIds: string[] = [];
    if (shareType === 'specific') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(sharedMemberIds);
      } catch {
        return c.json({ error: '共有メンバーの指定が正しくありません' }, 400);
      }
      if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === 'string')) {
        return c.json({ error: '共有メンバーの指定が正しくありません' }, 400);
      }
      validatedMemberIds = Array.from(new Set(parsed as string[]));
      if (validatedMemberIds.length > 0) {
        const { data: orgRows } = await supabase
          .from('organization_members')
          .select('user_id')
          .eq('organization_id', organizationId)
          .in('user_id', validatedMemberIds);
        const orgIds = new Set((orgRows || []).map((r: any) => r.user_id));
        if (!validatedMemberIds.every((id) => orgIds.has(id))) {
          return c.json({ error: '共有メンバーに団体のメンバーでない人が含まれています' }, 400);
        }
      }
    }

    // ファイルをStorageにアップロード（検証済みなので拡張子は pdf 固定）
    const fileName = `${organizationId}/${crypto.randomUUID()}.pdf`;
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
      const memberIds = validatedMemberIds;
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
// マニュアルカテゴリで選べる色（ManualManagement.tsx の CATEGORY_COLORS と同じ）
const MANUAL_CATEGORY_COLORS = ['#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444', '#EC4899', '#06B6D4', '#6366F1'];
// マニュアルPDFのサイズ上限（20MB）
const MANUAL_FILE_MAX_BYTES = 20 * 1024 * 1024;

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

    // カテゴリの追加は管理者・書記のみ（議事録カテゴリと同じ方針）
    if (membership.role !== 'admin' && membership.role !== 'secretary') {
      return c.json({ error: 'カテゴリを追加できるのは管理者・書記のみです' }, 403);
    }

    const body = await c.req.json();
    const { name, color } = body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return c.json({ error: 'カテゴリ名を入力してください' }, 400);
    }
    // 色はフロントのパレットのいずれか（未指定は既定色）
    if (color !== undefined && color !== null && (typeof color !== 'string' || !MANUAL_CATEGORY_COLORS.includes(color.toUpperCase()))) {
      return c.json({ error: 'カテゴリの色が正しくありません' }, 400);
    }

    const { data: category, error: insertError } = await supabase
      .from('manual_categories')
      .insert({
        organization_id: organizationId,
        name: name.trim(),
        color: color ? color.toUpperCase() : '#3B82F6',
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
    let nameKana: string | undefined;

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
      nameKana = (formData.get('nameKana') ?? undefined) as string | undefined;
    } else {
      const body = await c.req.json();
      name = body.name;
      faculty = body.faculty;
      department = body.department;
      course = body.course;
      grade = body.grade;
      livingSituation = body.livingSituation;
      birthday = body.birthday;
      nameKana = body.nameKana;
    }

    // ふりがなは ひらがな・カタカナ (と長音・中点・空白) だけ。空文字は「未入力に戻す」
    if (nameKana !== undefined && nameKana !== null) {
      const normalized = normalizeNameKana(nameKana);
      if (normalized === null) {
        return c.json({ error: 'ふりがなは ひらがな か カタカナ で入力してください' }, 400);
      }
      nameKana = normalized;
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
      // 拡張子はファイル名 (クライアントが自由に付けられる) から取り出し、小文字にして許可リストにあるものだけ使う
      // (それ以外・拡張子なしは jpg)。保存先が必ず safeAvatarPath を通る profiles/<id>/avatar.<英数字> になるようにする
      const AVATAR_FILE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif'];
      const originalName = typeof profileImage.name === 'string' ? profileImage.name : '';
      const dotIndex = originalName.lastIndexOf('.');
      const rawExt = dotIndex >= 0 ? originalName.slice(dotIndex + 1).toLowerCase() : '';
      const fileExt = AVATAR_FILE_EXTENSIONS.includes(rawExt) ? rawExt : 'jpg';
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
    if (grade !== undefined) { updateData.grade = grade; updateData.gradeYear = currentAcademicYearJst(); }
    if (livingSituation !== undefined) updateData.livingSituation = livingSituation;
    if (birthday !== undefined && birthday !== null) updateData.birthday = birthday;
    if (nameKana !== undefined && nameKana !== null) updateData.nameKana = nameKana;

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
      nameKana: (nameKana ?? user.user_metadata?.nameKana) || '',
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

    // 年度が変わっていたら学年を繰り上げる (毎年 4 月 1 日の定期実行より先に開いた人の分)
    const meta = await promoteUserGradeIfNeeded(supabase, user);
    user.user_metadata = meta;

    // 忙しさレベルも取得
    const busynessData = await kv.get(`busyness:${user.id}`);

    // プロフィール画像のURLを取得
    // user_metadata は本人が書き換えられるので、profiles/<本人の id>/avatar.<拡張子> 以外のパスには署名せず、
    // 保存済み URL も自プロジェクトの同じパスの署名 URL のときだけ返す (safeAvatarPath / safeStoredAvatarUrl)
    let profileImageUrl = safeStoredAvatarUrl(user.id, user.user_metadata?.profileImageUrl);
    const profileImagePath = safeAvatarPath(user.id, user.user_metadata?.profileImagePath);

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
      nameKana: typeof user.user_metadata?.nameKana === 'string' ? user.user_metadata.nameKana : '',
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
      gradePromotion: pendingGradePromotion(user.user_metadata),
    });

  } catch (error) {
    console.error('Get profile error:', error);
    return c.json({ error: `プロフィール取得中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 「学年が繰り上がりました」を見た (どの端末で見ても、そのアカウントでは二度と出さない)
app.post("/make-server-04680042/users/grade-promotion/seen", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    const y = Number(user.user_metadata?.gradePromotedYear) || 0;
    if (y && (Number(user.user_metadata?.gradePromotionSeenYear) || 0) < y) {
      const { error } = await supabase.auth.admin.updateUserById(user.id, {
        user_metadata: { ...user.user_metadata, gradePromotionSeenYear: y },
      });
      if (error) return c.json({ error: '保存に失敗しました' }, 500);
    }
    return c.json({ success: true });
  } catch (error) {
    console.error('grade promotion seen error:', error);
    return c.json({ error: '保存に失敗しました' }, 500);
  }
});

// 学年の繰り上げ (pg_cron から 3 月・4 月の毎日 0:10 (日本時間)。年度が変わった日にまとめて上げる。
// 合言葉は LINE の定期実行と同じ line_cron_keys)
app.post("/make-server-04680042/users/grade-promotion/cron", async (c) => {
  try {
    const key = c.req.header('x-cron-key') || '';
    const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
    const { data: keyRow } = await supabase.from('line_cron_keys').select('key').eq('id', 1).maybeSingle();
    if (!keyRow?.key || key.length !== keyRow.key.length || key !== keyRow.key) return c.json({ error: 'forbidden' }, 403);
    const nowMs = Date.now();
    const nowYear = currentAcademicYearJst(nowMs);
    const targets: any[] = [];
    for (let page = 1; page <= 50; page++) {
      const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw error;
      const users = data?.users || [];
      for (const u of users) if (computeGradePromotion(u.user_metadata, nowYear)) targets.push(u);
      if (users.length < 1000) break;
    }
    for (let i = 0; i < targets.length; i += 10) {
      await Promise.all(targets.slice(i, i + 10).map((u) => promoteUserGradeIfNeeded(supabase, u, nowMs)));
    }
    return c.json({ success: true, academicYear: nowYear, updated: targets.length });
  } catch (error) {
    console.error('grade promotion cron error:', error);
    return c.json({ error: '学年の繰り上げに失敗しました' }, 500);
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

// 特定ユーザーのプロフィール取得（他のユーザーから閲覧用。本人と、共通の団体のメンバーのみ）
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

    // 本人か、共通の団体に所属しているメンバーのプロフィールだけ閲覧できる
    // (以前はログインさえしていれば、無関係なユーザーのメール・誕生日・住まい・時間割まで取得できた)。
    // ユーザーの有無を探られないよう、対象ユーザーの取得より先に確認する
    // :userId は URL デコード済みの外部入力なので、UUID 形式でなければ何も問い合わせずに弾く
    if (!USER_ID_UUID_RE.test(targetUserId || '')) {
      return c.json({ error: '不正なユーザーIDです' }, 400);
    }
    if (requestingUser.id !== targetUserId && !(await sharesOrganization(supabase, requestingUser.id, targetUserId))) {
      return c.json({ error: 'このユーザーのプロフィールを閲覧する権限がありません' }, 403);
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
    // user_metadata は対象ユーザー本人が書き換えられるので、profiles/<対象の id>/avatar.<拡張子> 以外のパスには
    // service_role で署名しない (他人のファイルを読ませない)。保存済み URL も同じパスの自プロジェクトの署名 URL のときだけ返す
    let profileImageUrl = safeStoredAvatarUrl(targetUser.id, targetUser.user_metadata?.profileImageUrl);
    const profileImagePath = safeAvatarPath(targetUser.id, targetUser.user_metadata?.profileImagePath);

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

    if (membershipError) console.error('Fetch memberships for profile error:', membershipError);

    let organizations: { id: string; name: string; position?: string }[] = [];
    if (!membershipError && memberships && memberships.length > 0) {
      // organization_membersから直接団体情報を取得
      organizations = memberships.map(m => ({
        id: m.organization_id,
        name: m.organization_name || '不明な団体',
        position: m.position || undefined,
      }));
    }

    return c.json({
      success: true,
      profile: {
        id: targetUser.id,
        email: targetUser.email,
        name: targetUser.user_metadata?.name || '',
        nameKana: typeof targetUser.user_metadata?.nameKana === 'string' ? targetUser.user_metadata.nameKana : '',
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
  join_request: 'member',
  join_approved: 'member',
  survey: 'survey',
  schedule_poll: 'schedule_poll',
  drive_file: 'drive',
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
  google_login: 'google_auth',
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
      'join_request',
      'join_approved',
      'manual_added',
      'survey',
      'schedule_poll',
      'drive_file',
      'announcement',
      'expense_submitted',
      'expense_approved',
      'expense_settled',
      'expense_settlement_review',
      'expense_settlement_rejected',
      'income_submitted',
      'income_confirmed',
      'event_participant',
      'google_login',
      'grade_promoted',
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
    // 承認依頼・参加の申請など、届く人が少ないものは LINE でも送る (連携していて、その種類をオンにしている人だけ)
    if (lineNotifyPrefFor(type)) {
      lineSendNotification(supabase, userId, organizationId, type, title, message, relatedId, link)
        .catch((err) => console.error('LINE notification failed:', err));
    }
  } catch (error) {
    console.error('Create notification error:', error);
  }
}

// 団体メンバー全員（実行者を除く）へ通知する。通知設定は createNotification 側で判定される
async function notifyOrgMembers(
  supabase: any,
  organizationId: string,
  type: string,
  title: string,
  message: string,
  senderId: string,
  senderName: string,
  relatedId?: string,
  link?: string,
  onlyUserIds?: string[],
) {
  try {
    const { data: members } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId);
    const targets = (members || [])
      .map((m: any) => m.user_id)
      .filter((id: string) => id !== senderId && (!onlyUserIds || onlyUserIds.includes(id)));
    // 逐次 await だと人数が多いときに遅いため、少数ずつ並列で送る
    for (let i = 0; i < targets.length; i += 10) {
      await Promise.all(targets.slice(i, i + 10).map((uid: string) =>
        createNotification(supabase, uid, organizationId, type, title, message, senderId, senderName, relatedId, link)
      ));
    }
  } catch (e) {
    console.error('notifyOrgMembers error:', e);
  }
}

// 機能別通知設定: 既定値
const NOTIFICATION_PREF_KEYS = ['board', 'schedule', 'task', 'project', 'accounting', 'manual', 'member', 'survey', 'schedule_poll', 'drive', 'google_auth'];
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
const USER_THEME_IDS = ['default', 'forest', 'sakura', 'umi', 'aero', 'win98', 'kira8bit', 'haijinja', 'kpal', 'touryu', 'gakuyu', 'neon'];

// 団体専用テーマ: テーマID → 選択に必要な団体ID (いずれかに所属していればOK)
// フロントの src/utils/theme.ts の requiredOrganizationIds と一致させること
// ※ organization_members.organization_id の値 ("org-xxx" 形式)。organizations テーブルの UUID ではない
const RESTRICTED_THEME_ORGS: Record<string, string[]> = {
  kpal: ['org-004'],   // KPAL
  touryu: ['org-002'], // 藤龍祭実行委員会
  gakuyu: ['org-001'], // 学友会執行部
  neon: ['org-10e5c455'], // ゆるっとIT部(サークル) (チカチカネオン)
};

// 団体専用テーマの別判定: プロフィール設定「所属団体 > 団体を追加」で登録した団体名
// (user_metadata.externalOrganizations) がこの名称のいずれかと一致しても選択可。
// フロントの src/utils/theme.ts の requiredOrganizationNames と一致させること
const RESTRICTED_THEME_ORG_NAMES: Record<string, string[]> = {
  kpal: ['KPAL', 'ケーパル'],
  touryu: ['藤龍祭実行委員会', '藤龍祭', '藤龍祭実行委員'],
  gakuyu: ['学友会執行部', '学友会'],
  neon: ['ゆるっとIT部', 'ゆるっとIT部(サークル)', 'ゆるっとIT'],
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
    try { await supabase.from('organization_join_requests').delete().eq('user_id', userId); } catch (e) { console.error('delete join_requests error:', e); }
    // Drive の個人のピン (追加したファイルの記録 drive_uploads は団体のファイルの情報として残す)
    try { await supabase.from('organization_drive_pins').delete().eq('user_id', userId); } catch (e) { console.error('delete drive pins error:', e); }

    // 通知・プッシュ購読を削除
    try { await supabase.from('notifications').delete().eq('user_id', userId); } catch (e) { console.error('delete notifications error:', e); }
    try { await supabase.from('push_subscriptions').delete().eq('user_id', userId); } catch (e) { console.error('delete push_subscriptions error:', e); }

    // KV データを削除
    try { await kv.del(`busyness:${userId}`); } catch (e) {}
    try {
      // 端末ごとの FCM トークン一覧と逆引きインデックスも削除
      const tokens = await loadFcmTokens(userId);
      for (const t of tokens) { try { await kv.del(`fcm_token_owner:${t.token}`); } catch (e) {} }
      await kv.del(`fcm_tokens:${userId}`);
      await kv.del(`fcm_token:${userId}`);
    } catch (e) {}
    try { await kv.del(`notification_prefs:${userId}`); } catch (e) {}
    // 着せ替えテーマ (旧アカウント単位 + 団体ごと。所属団体は上で取得済みの myMemberships を使う)
    try { await kv.del(legacyUserThemeKey(userId)); } catch (e) {}
    for (const m of (myMemberships || [])) {
      try { await kv.del(userThemeKey(userId, (m as any).organization_id)); } catch (e) {}
    }

    // プロフィール画像を削除（chat-files バケットの profiles/{userId}/avatar.<拡張子>）
    // user_metadata.profileImagePath は本人が書き換えられるので、safeAvatarPath を通る本人の画像のパスだけを
    // service_role で消す (他人のファイルを消させない)
    try {
      const path = safeAvatarPath(userId, (user.user_metadata as any)?.profileImagePath);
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

// 通知を削除するエンドポイント（自分宛ての通知のみ）
app.delete("/make-server-04680042/notifications/:notificationId", async (c) => {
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

    // user_id で絞るので他人の通知は削除できない
    const { error: deleteError } = await supabase
      .from('notifications')
      .delete()
      .eq('id', notificationId)
      .eq('user_id', user.id);

    if (deleteError) {
      console.error('Delete notification error:', deleteError);
      return c.json({ error: '通知の削除に失敗しました' }, 500);
    }

    return c.json({ success: true });

  } catch (error) {
    console.error('Delete notification error:', error);
    return c.json({ error: `通知削除中にエラーが発生しました: ${error.message}` }, 500);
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

    // 通知: 管理者作成（即公開）は全メンバーへ、一般メンバーの申請は管理者へ
    if (isAdmin) {
      await notifyOrgMembers(supabase, organizationId, 'announcement', `お知らせ: ${announcement.title}`, announcement.description || '新しいお知らせが公開されました', user.id, creatorName, announcement.id);
    } else {
      await notifyAdmins(supabase, organizationId, 'announcement', 'お知らせの承認依頼', `${creatorName}さんがお知らせ「${announcement.title}」を申請しました`, user.id, creatorName, announcement.id);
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
    const { data: approved, error: updateError } = await supabase
      .from('organization_announcements')
      .update({
        is_approved: true,
        approved_by: user.id,
        approved_at: new Date().toISOString(),
      })
      .eq('id', announcementId)
      .eq('organization_id', organizationId)
      .select('title, description')
      .maybeSingle();

    if (updateError) {
      console.error('Approve announcement error:', updateError);
      return c.json({ error: '通知の承認に失敗しました' }, 500);
    }

    // 承認されたお知らせを全メンバーへ通知（承認した管理者本人は除く）
    if (approved) {
      const approverName = user.user_metadata?.name || user.email;
      await notifyOrgMembers(supabase, organizationId, 'announcement', `お知らせ: ${approved.title}`, approved.description || '新しいお知らせが公開されました', user.id, approverName, announcementId);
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
// emoji は絵文字1つなら自由（isReactionEmoji、ボードの /react の上で定義）。1人1通知あたり MAX_REACTIONS_PER_USER 種類まで。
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
    if (!isReactionEmoji(emoji)) return c.json({ error: '不正なリアクションです' }, 400);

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
      const { data: mineRows, error: mineErr } = await supabase
        .from('announcement_reactions').select('emoji').eq('announcement_id', announcementId).eq('user_id', user.id);
      if (mineErr) {
        console.error('Announcement reaction count error:', mineErr);
        return c.json({ error: `リアクションに失敗しました: ${mineErr.message}` }, 500);
      }
      const mine = (mineRows || []).map((r: any) => r.emoji);
      if (!mine.includes(emoji) && mine.length >= MAX_REACTIONS_PER_USER) {
        return c.json({ error: `1つの通知に付けられるリアクションは${MAX_REACTIONS_PER_USER}種類までです` }, 400);
      }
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

    // 読み取った時点の状態・貸出先のままである場合だけ更新する（同時操作での上書きを防ぐ）
    let statusUpdate = supabase
      .from('equipment')
      .update(updateData)
      .eq('id', equipmentId)
      .eq('organization_id', organizationId);
    statusUpdate = oldEquipment.status == null
      ? statusUpdate.is('status', null)
      : statusUpdate.eq('status', oldEquipment.status);
    statusUpdate = oldEquipment.lending_to == null
      ? statusUpdate.is('lending_to', null)
      : statusUpdate.eq('lending_to', oldEquipment.lending_to);
    const { data: equipment, error: updateError } = await statusUpdate
      .select()
      .maybeSingle();

    if (updateError) {
      console.error('Update equipment status error:', updateError);
      return c.json({ error: '状態の更新に失敗しました' }, 500);
    }
    if (!equipment) {
      // 条件に一致する行がない = 他の人が先に状態を変更した
      return c.json({ error: '他の人が先に状態を変更しました。画面を更新してください' }, 409);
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

    // 削除は管理者または登録者のみ（貸出などの日常操作は全メンバー可）
    const { data: target } = await supabase
      .from('equipment')
      .select('created_by')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (!target) {
      return c.json({ error: '備品が見つかりません' }, 404);
    }
    if (membership.role !== 'admin' && target.created_by !== user.id) {
      return c.json({ error: '備品を削除できるのは、管理者または登録した本人のみです' }, 403);
    }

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
      .select('image_url, created_by')
      .eq('id', equipmentId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (!equipment) {
      return c.json({ error: '備品が見つかりません' }, 404);
    }
    // 画像の削除も管理者または登録者のみ
    if (membership.role !== 'admin' && equipment.created_by !== user.id) {
      return c.json({ error: '画像を削除できるのは、管理者または登録した本人のみです' }, 403);
    }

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

// Web Push の購読情報 (PushSubscription.toJSON() の形) を検証する。
// endpoint にはサーバーから送信するので、既知のプッシュサービス以外の宛先 (内部ネットワーク等) は受け付けない。
//   Chrome / Android / Opera / Samsung Internet など: fcm.googleapis.com
//   Firefox: updates.push.services.mozilla.com
//   Safari (macOS / iOS): web.push.apple.com (Apple は *.push.apple.com を許可するよう案内している)
//   Edge (WNS 経由): *.notify.windows.com / *.wns.windows.com
// keys.p256dh は P-256 公開鍵 (非圧縮 65 バイト)、keys.auth は 16 バイトの認証シークレットを base64url にしたもの。
const WEB_PUSH_ENDPOINT_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
const WEB_PUSH_ENDPOINT_HOST_SUFFIXES = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com', '.wns.windows.com'];

function base64UrlDecodedLength(value: unknown): number {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return -1;
  try {
    const base64 = value.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
    return atob(base64 + '='.repeat((4 - base64.length % 4) % 4)).length;
  } catch {
    return -1;
  }
}

// endpoint が既知のプッシュサービスの https URL かを確認する (購読の保存とログアウト時の削除で共通)
function isValidWebPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string') return false;

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return WEB_PUSH_ENDPOINT_HOSTS.includes(host)
    || WEB_PUSH_ENDPOINT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function parseWebPushSubscription(subscription: any): { endpoint: string; p256dh: string; auth: string } | null {
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (typeof endpoint !== 'string' || typeof p256dh !== 'string' || typeof auth !== 'string') return null;

  if (!isValidWebPushEndpoint(endpoint)) return null;

  if (base64UrlDecodedLength(p256dh) !== 65 || base64UrlDecodedLength(auth) !== 16) return null;

  return { endpoint, p256dh, auth };
}

// Web Push の購読は「ユーザー × 団体 × 端末 (endpoint)」で 1 行 (migration 054 で一意キーを変更)。
// 以前は「ユーザー × 団体」で 1 行だったため、PC とスマホなど 2 台目の端末を登録すると 1 台目の行が上書きされ、
// 1 台目には通知が届かなくなっていた。
// 054 を当てる前の DB (一意キーが user_id,organization_id のまま) でも保存できるよう、
// 新しい一意キーが無いエラー (42P10) のときだけ旧キーで保存し直す。054 適用後は旧キーの分岐は通らない
async function upsertWebPushRows(
  supabase: ReturnType<typeof createClient>,
  rows: Array<{ user_id: string; organization_id: string; endpoint: string; p256dh: string; auth: string; updated_at: string }>,
): Promise<{ error: any }> {
  if (rows.length === 0) return { error: null };
  const first = await supabase.from('push_subscriptions').upsert(rows, { onConflict: 'user_id,organization_id,endpoint' });
  if (first.error?.code !== '42P10') return { error: first.error };
  console.warn('[push] new unique key (user_id,organization_id,endpoint) not found; falling back to user_id,organization_id');
  const legacy = await supabase.from('push_subscriptions').upsert(rows, { onConflict: 'user_id,organization_id' });
  return { error: legacy.error };
}

// 1 ユーザーの端末 (endpoint) が上限を超えたら、最後に保存した日時が古い端末から行を消す。
// 端末を作り直すと新しい endpoint になり、古い endpoint は送信時の 404/410 まで残るため、増えすぎないようにする
async function pruneWebPushEndpoints(supabase: ReturnType<typeof createClient>, userId: string): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('push_subscriptions')
      .select('endpoint, updated_at')
      .eq('user_id', userId);
    if (error || !data) return;
    const stale = staleWebPushEndpoints(data as Array<{ endpoint: string; updated_at: string | null }>, MAX_WEB_PUSH_ENDPOINTS_PER_USER);
    if (stale.length === 0) return;
    const { error: delError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('user_id', userId)
      .in('endpoint', stale);
    if (delError) console.error('[push] prune old endpoints error:', delError);
  } catch (e) {
    console.error('[push] prune old endpoints error:', e);
  }
}

// プッシュ購読を保存
// 購読は必ずログイン中のユーザー本人のものとして保存する (リクエストボディの userId は使わない)。
// 他人の userId で保存できると、その人宛ての通知を自分の端末に横取りできてしまう
app.post("/make-server-04680042/push-subscriptions", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { organizationId, subscription } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const parsedSubscription = parseWebPushSubscription(subscription);
    if (!parsedSubscription) {
      return c.json({ error: '無効な購読情報です' }, 400);
    }

    if (!organizationId || typeof organizationId !== 'string') {
      return c.json({ error: '団体IDが必要です' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) {
      return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    }

    // 所属していない団体の購読は作らない
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (!role) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // 同じ endpoint (= 同じ端末のブラウザ) を他のユーザーが登録していれば、その行を先に消す。
    // endpoint は最後に登録したユーザーのものにする (共用端末で前の人宛ての通知が届き続けないように)
    const { error: takeoverError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', parsedSubscription.endpoint)
      .neq('user_id', user.id);

    if (takeoverError) {
      console.error('Delete other users push subscription error:', takeoverError);
      return c.json({ error: '購読の保存に失敗しました' }, 500);
    }

    // 購読を保存（同じ端末の行があれば更新。同じユーザーの別の端末の行は残す）
    const { error: upsertError } = await upsertWebPushRows(supabase, [{
      user_id: user.id,
      organization_id: organizationId,
      endpoint: parsedSubscription.endpoint,
      p256dh: parsedSubscription.p256dh,
      auth: parsedSubscription.auth,
      updated_at: new Date().toISOString(),
    }]);

    if (upsertError) {
      console.error('Upsert push subscription error:', upsertError);
      return c.json({ error: '購読の保存に失敗しました' }, 500);
    }
    await pruneWebPushEndpoints(supabase, user.id);

    return c.json({ success: true, message: 'プッシュ通知を有効にしました' });

  } catch (error) {
    console.error('Save push subscription error:', error);
    return c.json({ error: `購読保存中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プッシュ購読を全団体に保存
// 対象はログイン中のユーザー本人が所属する団体のみ (リクエストボディの userId は使わない)
app.post("/make-server-04680042/push-subscriptions/all", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { subscription } = await c.req.json();

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    const parsedSubscription = parseWebPushSubscription(subscription);
    if (!parsedSubscription) {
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
      .eq('user_id', user.id);

    if (membershipError) {
      console.error('Fetch memberships error:', membershipError);
      return c.json({ error: '団体情報の取得に失敗しました' }, 500);
    }

    if (!memberships || memberships.length === 0) {
      return c.json({ error: '所属団体が見つかりません' }, 404);
    }

    // 同じ endpoint (= 同じ端末のブラウザ) を他のユーザーが登録していれば、その行を先に消す。
    // endpoint は最後に登録したユーザーのものにする (共用端末で前の人宛ての通知が届き続けないように)
    const { error: takeoverError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', parsedSubscription.endpoint)
      .neq('user_id', user.id);

    if (takeoverError) {
      console.error('Delete other users push subscription error:', takeoverError);
      return c.json({ error: '購読の保存に失敗しました' }, 500);
    }

    // 各団体に対して、この端末 (endpoint) の購読を保存する (同じユーザーの別の端末の行は残す)
    const now = new Date().toISOString();
    const orgIds = [...new Set(memberships.map((m: { organization_id: string }) => m.organization_id))];
    const { error: upsertError } = await upsertWebPushRows(supabase, orgIds.map((orgId) => ({
      user_id: user.id,
      organization_id: orgId,
      endpoint: parsedSubscription.endpoint,
      p256dh: parsedSubscription.p256dh,
      auth: parsedSubscription.auth,
      updated_at: now,
    })));

    if (upsertError) {
      console.error('Upsert push subscription errors:', upsertError);
      return c.json({ error: '一部の購読の保存に失敗しました' }, 500);
    }
    await pruneWebPushEndpoints(supabase, user.id);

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

// FCM トークンはユーザーごとに端末分の一覧 (fcm_tokens:{userId}) で持つ。最大件数を超えたら古いものから捨てる
const MAX_FCM_TOKENS_PER_USER = 10;
type FcmTokenEntry = { token: string; updatedAt: string; platform?: string };

// 旧形式 (fcm_token:{userId} = 単一トークン) も読み込んで一覧にマージする
async function loadFcmTokens(userId: string): Promise<FcmTokenEntry[]> {
  const list: FcmTokenEntry[] = [];
  const stored = await kv.get(`fcm_tokens:${userId}`);
  if (Array.isArray(stored)) {
    for (const e of stored) {
      if (e && typeof e.token === 'string') list.push({ token: e.token, updatedAt: e.updatedAt || '', platform: e.platform });
    }
  }
  const legacy = await kv.get(`fcm_token:${userId}`);
  if (legacy?.token && !list.some((e) => e.token === legacy.token)) {
    list.push({ token: legacy.token, updatedAt: legacy.updated_at || '' });
  }
  return list;
}

// 一覧を保存する。旧キーはここで削除して新形式へ移行する
async function saveFcmTokens(userId: string, list: FcmTokenEntry[]): Promise<void> {
  if (list.length === 0) {
    await kv.del(`fcm_tokens:${userId}`);
  } else {
    await kv.set(`fcm_tokens:${userId}`, list);
  }
  await kv.del(`fcm_token:${userId}`);
}

// 指定ユーザーの一覧から指定トークンを取り除く (逆引きが自分を指している場合は逆引きも消す)
async function removeFcmTokens(userId: string, tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;
  const list = await loadFcmTokens(userId);
  const next = list.filter((e) => !tokens.includes(e.token));
  if (next.length !== list.length) await saveFcmTokens(userId, next);
  for (const t of tokens) {
    try {
      const owner = await kv.get(`fcm_token_owner:${t}`);
      if (owner === userId) await kv.del(`fcm_token_owner:${t}`);
    } catch (e) {}
  }
}

// FCMトークンを保存（Capacitor Androidネイティブアプリ用）
app.post("/make-server-04680042/push-subscriptions/fcm", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const { fcmToken } = await c.req.json();

    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!fcmToken) return c.json({ error: 'fcmToken is required' }, 400);
    // FCM 登録トークンは英数字と _ : - だけの文字列。それ以外 (オブジェクトや巨大な文字列など) は KV に保存しない
    if (typeof fcmToken !== 'string' || fcmToken.length > 4096 || !/^[A-Za-z0-9_:\-]+$/.test(fcmToken)) {
      return c.json({ error: 'Invalid fcmToken' }, 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);

    // 共用端末: 別ユーザーが登録済みのトークンなら、前のユーザーの一覧から外す
    const prevOwner = await kv.get(`fcm_token_owner:${fcmToken}`);
    if (typeof prevOwner === 'string' && prevOwner !== user.id) {
      await removeFcmTokens(prevOwner, [fcmToken]);
    }

    // 一覧に追加 / 更新 (新しい順に並べ、上限を超えた古いものは捨てる)
    const current = (await loadFcmTokens(user.id)).filter((e) => e.token !== fcmToken);
    current.unshift({ token: fcmToken, updatedAt: new Date().toISOString(), platform: 'android' });
    const kept = current.slice(0, MAX_FCM_TOKENS_PER_USER);
    const dropped = current.slice(MAX_FCM_TOKENS_PER_USER).map((e) => e.token);
    await saveFcmTokens(user.id, kept);
    await kv.set(`fcm_token_owner:${fcmToken}`, user.id);
    for (const t of dropped) { try { await kv.del(`fcm_token_owner:${t}`); } catch (e) {} }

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

    // ?token= で指定された端末のトークンだけ削除する。未指定 (旧クライアント) の場合は全件削除
    const target = c.req.query('token');
    if (target) {
      await removeFcmTokens(user.id, [target]);
    } else {
      const all = (await loadFcmTokens(user.id)).map((e) => e.token);
      await removeFcmTokens(user.id, all);
      await kv.del(`fcm_tokens:${user.id}`);
      await kv.del(`fcm_token:${user.id}`);
    }

    return c.json({ success: true });
  } catch (error) {
    console.error('Delete FCM token error:', error);
    return c.json({ error: `FCMトークン削除中にエラー: ${error.message}` }, 500);
  }
});

// この端末 (endpoint 指定) のプッシュ購読を削除 (Web のログアウト時に呼ぶ)
// 消すのはログイン中のユーザー本人の行のうち、指定 endpoint のものだけ (他のユーザーの行や他の端末の行は消さない)。
// 共用端末で次にログインした人に、ログアウトした人宛ての通知が届かないようにするため
app.delete("/make-server-04680042/push-subscriptions/endpoint", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const body = await c.req.json().catch(() => ({}));
    const endpoint = body?.endpoint;

    if (!accessToken) {
      return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    }

    if (!isValidWebPushEndpoint(endpoint)) {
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

    const { error: deleteError } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('user_id', user.id)
      .eq('endpoint', endpoint);

    if (deleteError) {
      console.error('Delete push subscription by endpoint error:', deleteError);
      return c.json({ error: '購読の削除に失敗しました' }, 500);
    }

    return c.json({ success: true });

  } catch (error) {
    console.error('Delete push subscription by endpoint error:', error);
    return c.json({ error: `購読削除中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// プッシュ購読を削除 (団体指定)
// /push-subscriptions/all・/push-subscriptions/fcm・/push-subscriptions/endpoint より後に登録すること。Hono は登録順に照合するので、
// 先に置くと organizationId='all' / 'fcm' / 'endpoint' として拾ってしまい、全団体解除・FCM トークン削除・端末の購読削除が実行されない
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
}): Promise<'ok' | 'invalid' | 'error'> {
  try {
    const serviceAccountJson = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON');
    if (!serviceAccountJson) {
      console.warn('[FCM] FCM_SERVICE_ACCOUNT_JSON not configured');
      return 'error';
    }

    const serviceAccount = JSON.parse(serviceAccountJson);
    const accessToken = await getFCMAccessToken(serviceAccount);
    if (!accessToken) return 'error';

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
        // iPhone アプリ (FCM 経由で Apple の通知に渡る) では、指定しないと音が鳴らない
        apns: {
          payload: {
            aps: { sound: 'default' },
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
      // 無効になったトークン (アンインストール・再発行など) は呼び出し側で一覧から削除する
      if (response.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(errBody)) return 'invalid';
      return 'error';
    }

    console.log(`[FCM] Notification sent to token ending ...${fcmToken.slice(-8)}`);
    return 'ok';
  } catch (e) {
    console.error('[FCM] sendFCMNotification error:', e);
    return 'error';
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
  // ネイティブアプリ用FCMトークン (端末ごと) の全件に送信する。
  // アプリと PC ブラウザなど別系統の端末にも届くよう、FCM の成否にかかわらず Web Push も送る
  let fcmSent = false;
  try {
    const entries = await loadFcmTokens(targetUserId);
    const invalid: string[] = [];
    for (const entry of entries) {
      const result = await sendFCMNotification(entry.token, payload);
      if (result === 'ok') fcmSent = true;
      else if (result === 'invalid') invalid.push(entry.token);
    }
    if (invalid.length > 0) await removeFcmTokens(targetUserId, invalid);
  } catch (e) {
    console.error('[push] FCM send error:', e);
  }

  // Web Push: このユーザーが登録した端末 (endpoint) ごとに 1 回ずつ送る。
  // 同じ端末は団体ごとに行があるので endpoint で重複を除く (同じ通知が同じ端末に何度も届かないように)。
  // 団体ごとに通知を切る画面は無く、設定は「全ての団体」でまとめて ON/OFF するので、送り先は団体で絞らない
  // (後から入った団体の行が無い端末にも届くようにするため。以前は団体の行を優先し、無ければ先頭の 1 件だった)
  let allSubs: Array<{ endpoint: string; p256dh: string; auth: string; organization_id: string; updated_at: string | null }> = [];
  try {
    const { data, error: listError } = await supabase
      .from('push_subscriptions')
      .select('endpoint, p256dh, auth, organization_id, updated_at')
      .eq('user_id', targetUserId);
    if (listError) {
      console.error(`Failed to fetch push subscriptions for user ${targetUserId}:`, listError);
      return fcmSent;
    }
    allSubs = data || [];
  } catch (e) {
    console.error(`Failed to fetch push subscriptions for user ${targetUserId}:`, e);
    return fcmSent;
  }

  if (allSubs.length === 0) {
    if (!fcmSent) console.log(`[push] No subscription for user ${targetUserId}`);
    return fcmSent;
  }

  const targets = pickWebPushTargets(allSubs, organizationId, MAX_WEB_PUSH_ENDPOINTS_PER_USER);

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    icon: '/icon-192x192.png',
    badge: '/icon-72x72.png',
    data: payload.data || {},
    tag: payload.data?.tag || 'kendai-works',
  });

  const results = await Promise.all(targets.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
        {
          urgency: 'high', // Androidでヘッドアップ通知を表示するために必要
          TTL: 60 * 60 * 24, // 24時間有効
        }
      );
      return true;
    } catch (error) {
      console.error(`Failed to send push notification to user ${targetUserId}:`, error);
      // プッシュサービスが購読の消滅を返した場合 (404 Not Found / 410 Gone) は、その endpoint の購読を全団体分削除する。
      // それ以外のステータス (429 / 5xx / 鍵不一致の 401・403 など) では消さない
      const statusCode = (error as any)?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        try {
          const { error: deleteError } = await supabase
            .from('push_subscriptions')
            .delete()
            .eq('user_id', targetUserId)
            .eq('endpoint', sub.endpoint);
          if (deleteError) {
            console.error(`Failed to delete expired push subscription for user ${targetUserId}:`, deleteError);
          }
        } catch (deleteException) {
          console.error(`Failed to delete expired push subscription for user ${targetUserId}:`, deleteException);
        }
      }
      return false;
    }
  }));

  const webSent = results.some(Boolean);
  if (webSent) console.log(`Push notification sent to user ${targetUserId} (${results.filter(Boolean).length}/${targets.length} devices)`);
  return fcmSent || webSent;
}

// ========================================
// アンケート機能
// ========================================

// 「特定のメンバー」に送ったアンケート (target_type 'members') は作成者と対象メンバーだけが見られる。
// 一覧の表示条件・アプリ内回答・回答リンクの発行で同じ判定を使う。
// target_members が無い・空・配列でない場合も全員には開かない (作成者だけ)。
function isSurveyVisibleToUser(survey: any, userId: string): boolean {
  if (survey?.target_type === 'members') {
    if (survey.created_by === userId) return true;
    return Array.isArray(survey.target_members) && survey.target_members.includes(userId);
  }
  return true; // 'all' or undefined → 全員に表示
}

// 受付を終えているか (手で締め切った、または締切日時を過ぎた)
function isSurveyClosed(survey: any): boolean {
  if (survey?.is_active === false) return true;
  const t = typeof survey?.deadline === 'string' ? Date.parse(survey.deadline) : NaN;
  return Number.isFinite(t) && Date.now() >= t;
}

// 締切日時の入力 (ISO 文字列 / null / 未指定)。未来の日時で、1年以内に限る
const SURVEY_DEADLINE_MAX_MS = 366 * 24 * 60 * 60 * 1000;
function parseSurveyDeadline(value: unknown): { error: string } | { deadline: string | null } {
  if (value === undefined || value === null || value === '') return { deadline: null };
  if (typeof value !== 'string' || value.length > 40) return { error: '締切日時の形式が正しくありません' };
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return { error: '締切日時の形式が正しくありません' };
  if (t <= Date.now()) return { error: '締切日時は今より後にしてください' };
  if (t - Date.now() > SURVEY_DEADLINE_MAX_MS) return { error: '締切日時は1年以内にしてください' };
  return { deadline: new Date(t).toISOString() };
}

// 「特定のメンバー」の指定を確かめる (作成・編集で共通)
async function parseSurveyTargets(supabase: any, organizationId: string, targetType: unknown, targetMembers: unknown):
  Promise<{ error: string } | { targetType: 'all' | 'members'; targetMemberIds: string[] }> {
  if (targetType !== undefined && targetType !== null && targetType !== 'all' && targetType !== 'members') {
    return { error: '表示するメンバーの指定が正しくありません' };
  }
  if (targetType !== 'members') return { targetType: 'all', targetMemberIds: [] };
  if (!Array.isArray(targetMembers) || targetMembers.length === 0) {
    return { error: '表示するメンバーを1人以上選択してください' };
  }
  if (!targetMembers.every((id: unknown) => typeof id === 'string' && UUID_PATTERN.test(id))) {
    return { error: '表示するメンバーの指定が正しくありません' };
  }
  const ids = Array.from(new Set(targetMembers as string[]));
  if (ids.length > SURVEY_TARGET_MEMBERS_MAX) return { error: `表示するメンバーは${SURVEY_TARGET_MEMBERS_MAX}人までです` };
  const memberRows = await selectRowsIn(supabase, 'organization_members', 'user_id', 'user_id', ids,
    (q: any) => q.eq('organization_id', organizationId));
  const orgMemberIds = new Set((memberRows as Array<{ user_id: string }>).map((r) => r.user_id));
  if (!ids.every((id) => orgMemberIds.has(id))) {
    return { error: '表示するメンバーに団体のメンバーでない人が含まれています' };
  }
  return { targetType: 'members', targetMemberIds: ids };
}

// アンケート作成・回答閲覧者の入力上限 (作成画面から送られる内容はこの範囲に収まる)
const SURVEY_TITLE_MAX = 200;
const SURVEY_DESCRIPTION_MAX = 5000;
const SURVEY_SECTIONS_MAX = 50;
const SURVEY_QUESTIONS_PER_SECTION_MAX = 100;
const SURVEY_TARGET_MEMBERS_MAX = 1000;
const SURVEY_RESULT_VIEWERS_MAX = 500;
const SURVEY_ITEM_ID_MAX = 100; // セクション・質問の id (作成画面は section-<時刻> / question-<時刻> を振る)
const SURVEY_SECTION_TITLE_MAX = 200;
const SURVEY_SCHEDULE_SLOTS_MAX = 200;
const SURVEY_QUESTION_TEXT_MAX = 1000;
const SURVEY_OPTIONS_MAX = 100;
const SURVEY_OPTION_TEXT_MAX = 500;
const SURVEY_SECTIONS_JSON_MAX = 200000;
const SURVEY_QUESTION_TYPES = new Set(['text', 'single', 'multiple']);
// 日程候補は作成画面が作る "2026-03-29"（終日）/ "2026-03-29T14:00" / "2026-03-29T14:00-16:00" の3形式
const SURVEY_SCHEDULE_SLOT_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(-\d{2}:\d{2})?)?$/;

// 作成時に送られた sections を、作成画面が使う項目だけで組み立て直す (送られた内容をそのまま保存しない)。
// 保存した内容は一覧・回答・集計画面でそのまま描画されるため、文字列であるべき項目にオブジェクト等が入っていると、
// 見た人全員の画面が描画エラーで落ちる。知らない項目は捨て、各項目の型・長さ・個数を確かめる。
// 問題があれば { error }、なければ組み立て直した { sections } を返す。
function buildSurveySections(sections: unknown): { error: string } | { sections: any[] } {
  if (!Array.isArray(sections) || sections.length === 0) return { error: 'タイトルとセクションは必須です' };
  if (sections.length > SURVEY_SECTIONS_MAX) return { error: `セクションは${SURVEY_SECTIONS_MAX}個までです` };
  const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
  const isItemId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= SURVEY_ITEM_ID_MAX;
  const built: any[] = [];
  for (const section of sections) {
    if (!isPlainObject(section)) return { error: 'セクションの形式が正しくありません' };
    if (!isItemId(section.id)) return { error: 'セクションの形式が正しくありません' };
    if (typeof section.title !== 'string') return { error: 'セクション名の形式が正しくありません' };
    if (section.title.length > SURVEY_SECTION_TITLE_MAX) {
      return { error: `セクション名は${SURVEY_SECTION_TITLE_MAX}文字以内で入力してください` };
    }
    // 種類は日程調整 ('schedule') か通常 (未指定。型定義上の 'normal' も通常として扱う) だけ
    if (section.type !== undefined && section.type !== null && section.type !== 'schedule' && section.type !== 'normal') {
      return { error: 'セクションの種類が正しくありません' };
    }
    const isSchedule = section.type === 'schedule';
    let scheduleSlots: string[] | undefined;
    if (section.schedule_slots !== undefined && section.schedule_slots !== null) {
      if (!Array.isArray(section.schedule_slots)
        || !section.schedule_slots.every((slot: unknown) => typeof slot === 'string' && SURVEY_SCHEDULE_SLOT_RE.test(slot))) {
        return { error: '日程候補の形式が正しくありません' };
      }
      if (section.schedule_slots.length > SURVEY_SCHEDULE_SLOTS_MAX) {
        return { error: `日程候補は1つのセクションにつき${SURVEY_SCHEDULE_SLOTS_MAX}件までです` };
      }
      scheduleSlots = [...section.schedule_slots];
    }
    if (!Array.isArray(section.questions)) return { error: '質問の形式が正しくありません' };
    if (section.questions.length > SURVEY_QUESTIONS_PER_SECTION_MAX) {
      return { error: `質問は1つのセクションにつき${SURVEY_QUESTIONS_PER_SECTION_MAX}個までです` };
    }
    // 日程調整セクションの質問の選択肢は日程候補 (表示用に整形したもの) と同じ数になるため、候補の上限まで認める
    const optionsMax = isSchedule ? SURVEY_SCHEDULE_SLOTS_MAX : SURVEY_OPTIONS_MAX;
    const questions: any[] = [];
    for (const q of section.questions) {
      if (!isPlainObject(q)) return { error: '質問の形式が正しくありません' };
      if (!isItemId(q.id)) return { error: '質問の形式が正しくありません' };
      if (typeof q.type !== 'string' || !SURVEY_QUESTION_TYPES.has(q.type)) return { error: '質問の種類が正しくありません' };
      if (typeof q.question !== 'string') return { error: '質問文の形式が正しくありません' };
      if (q.question.length > SURVEY_QUESTION_TEXT_MAX) {
        return { error: `質問文は${SURVEY_QUESTION_TEXT_MAX}文字以内で入力してください` };
      }
      const question: any = { id: q.id, type: q.type, question: q.question, required: q.required === true };
      // 選択式の「その他(自由記入)」。回答は「その他: <記入>」の文字列で届く
      if (q.type !== 'text' && q.allow_other === true) question.allow_other = true;
      // 記述式は選択肢なし (送られない)。あるときは文字列の配列に限る (日程調整の質問は記述式でも候補を選択肢に持つ)
      if (q.options !== undefined && q.options !== null) {
        if (!Array.isArray(q.options) || !q.options.every((opt: unknown) => typeof opt === 'string')) {
          return { error: '選択肢の形式が正しくありません' };
        }
        if (q.options.length > optionsMax) return { error: `選択肢は1つの質問につき${optionsMax}個までです` };
        if (q.options.some((opt: string) => opt.length > SURVEY_OPTION_TEXT_MAX)) {
          return { error: `選択肢は${SURVEY_OPTION_TEXT_MAX}文字以内で入力してください` };
        }
        question.options = [...q.options];
      }
      questions.push(question);
    }
    const builtSection: any = { id: section.id, title: section.title, questions };
    if (isSchedule) {
      builtSection.type = 'schedule';
      builtSection.schedule_slots = scheduleSlots ?? [];
    }
    built.push(builtSection);
  }
  if (JSON.stringify(built).length > SURVEY_SECTIONS_JSON_MAX) {
    return { error: 'アンケートの内容が大きすぎます。質問や選択肢を減らしてください' };
  }
  return { sections: built };
}

// 回答の上限 (回答画面から送られる内容はこの範囲に収まる)
const SURVEY_ANSWER_TEXT_MAX = 5000;
// 日程調整の質問は、候補ごとの ○/△/× を JSON 文字列 ({"<候補>":"○", ...}) で持つ形も集計画面が読むため長めに認める
const SURVEY_SCHEDULE_ANSWER_TEXT_MAX = 20000;
const SURVEY_ANSWER_CHOICES_MAX = 100;
const SURVEY_ANSWER_CHOICE_TEXT_MAX = 500;
const SURVEY_RESPONDENT_NAME_MAX = 100;
const SURVEY_PUBLIC_RESPONSES_MAX = 5000;
// 公開リンクはログイン不要なので、1 件の回答の大きさと、アンケート 1 件分の回答全体の大きさにも上限を設ける
// (回答は 1 つの KV 行にまとめて保存し、回答・集計のたびに丸ごと読み書きするため)
const SURVEY_PUBLIC_RESPONSE_JSON_MAX = 30000;
const SURVEY_RESPONSES_JSON_BUDGET = 5_000_000;

// アプリ内回答と公開リンク回答で共通の answers の確認。
// answers は { <このアンケートの質問 id>: 文字列 | 文字列の配列 } の形に限る (知らない質問 id や他の型は受け付けない)。
// 必須チェックは従来どおり回答画面側で行う。問題があればエラーメッセージ、なければ null を返す。
function validateSurveyAnswers(survey: any, answers: unknown): string | null {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)
    || Object.getPrototypeOf(answers) !== Object.prototype) {
    return '回答の形式が正しくありません';
  }
  // 質問 id → 日程調整セクションの質問か
  const questionIsSchedule = new Map<string, boolean>();
  for (const section of Array.isArray(survey?.sections) ? survey.sections : []) {
    const isSchedule = section?.type === 'schedule';
    for (const q of Array.isArray(section?.questions) ? section.questions : []) {
      if (typeof q?.id === 'string' && !questionIsSchedule.get(q.id)) questionIsSchedule.set(q.id, isSchedule);
    }
  }
  for (const [questionId, value] of Object.entries(answers as Record<string, unknown>)) {
    if (!questionIsSchedule.has(questionId)) return '回答の形式が正しくありません';
    if (typeof value === 'string') {
      const max = questionIsSchedule.get(questionId) ? SURVEY_SCHEDULE_ANSWER_TEXT_MAX : SURVEY_ANSWER_TEXT_MAX;
      if (value.length > max) return `回答は${max}文字以内で入力してください`;
    } else if (Array.isArray(value)) {
      if (value.length > SURVEY_ANSWER_CHOICES_MAX
        || !value.every((v: unknown) => typeof v === 'string' && v.length <= SURVEY_ANSWER_CHOICE_TEXT_MAX)) {
        return '回答の形式が正しくありません';
      }
    } else {
      return '回答の形式が正しくありません';
    }
  }
  return null;
}

// アンケートに保存する本人の表示名。user_metadata.name は本人が書き換えられ文字列とは限らない
// (文字列以外を保存すると一覧・回答一覧の描画エラーになる) ので、文字列でなければメールアドレス → 'メンバー' の順に使う。
function surveyUserDisplayName(user: any): string {
  const name = user?.user_metadata?.name;
  if (typeof name === 'string' && name) return name;
  return typeof user?.email === 'string' && user.email ? user.email : 'メンバー';
}

// ---- アンケート回答の保存 ----
// 新しい回答は 1 件 1 キー (survey_response:{surveyId}:{responseId}) に単独で保存する。
// 以前は survey_responses:{surveyId} の配列を読んで書き戻していたため、同時送信で回答が消えていた。
// 既存の配列 (旧形式) も読めるよう、読み取りは必ず loadSurveyResponses で両方をマージする。
function surveyResponseKey(surveyId: string, responseId: string): string {
  return `survey_response:${surveyId}:${responseId}`;
}
function surveyResponsePrefix(surveyId: string): string {
  return `survey_response:${surveyId}:`;
}

// 旧形式の配列と 1 件 1 キーの回答をマージして返す (id で重複排除。1 件 1 キーを優先)
async function loadSurveyResponses(surveyId: string): Promise<any[]> {
  const [legacy, perKey] = await Promise.all([
    kv.get(`survey_responses:${surveyId}`),
    kv.getByPrefix(surveyResponsePrefix(surveyId)),
  ]);
  const byId = new Map<string, any>();
  for (const r of Array.isArray(legacy) ? legacy : []) {
    if (r?.id) byId.set(r.id, r);
  }
  for (const r of Array.isArray(perKey) ? perKey : []) {
    if (r?.id) byId.set(r.id, r);
  }
  return Array.from(byId.values());
}

// 既存の回答を更新する。1 件 1 キーならそのキーを上書きし、旧配列にある回答は 1 件 1 キーへ移行して
// 旧配列から取り除く (旧配列の書き換えは編集時だけの読み書きで、競合しうる範囲はそこに限る)。
async function saveEditedSurveyResponse(surveyId: string, updated: any): Promise<void> {
  await kv.set(surveyResponseKey(surveyId, updated.id), updated);
  const legacyKey = `survey_responses:${surveyId}`;
  const legacy = await kv.get(legacyKey);
  if (Array.isArray(legacy) && legacy.some((r: any) => r?.id === updated.id)) {
    await kv.set(legacyKey, legacy.filter((r: any) => r?.id !== updated.id));
  }
}

// アンケート削除時に、旧配列と 1 件 1 キーの回答をすべて消す
async function deleteSurveyResponses(surveyId: string): Promise<void> {
  const perKey = await kv.getByPrefix(surveyResponsePrefix(surveyId));
  const keys = (Array.isArray(perKey) ? perKey : [])
    .filter((r: any) => r?.id)
    .map((r: any) => surveyResponseKey(surveyId, r.id));
  keys.push(`survey_responses:${surveyId}`);
  await kv.mdel(keys);
}

// アンケート一覧 (surveys:{org} の配列) の書き換え。書き込む直前に最新を読み直し、1 件分の変更だけを反映して
// 長い await をまたいだ古いコピーで他の変更を上書きしないようにする。
// 注: これは競合の窓を小さくするだけで、根本対応にはアンケートごとの 1 キー化が必要。
async function mutateSurveyList(key: string, mutate: (list: any[]) => any[]): Promise<void> {
  const latest = await kv.get(key);
  await kv.set(key, mutate(Array.isArray(latest) ? latest : []));
}

// 公開リンクの送信元 IP (基盤が付与するヘッダーを優先)
function surveyPublicClientIp(c: any): string {
  const ip = c.req.header('cf-connecting-ip')
    || (c.req.header('x-forwarded-for') || '').split(',')[0]
    || '';
  return ip.trim() || 'unknown';
}

async function surveySha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 公開リンクの送信回数制限 (IP ごと): 10 分あたりアンケートごとに 10 件、1 時間あたり全アンケート合計 60 件。
// KV のカウンターを窓ごとのキーで持つ。読み書きは分離しているため同時送信では多少超えることがあるが、
// スパム抑止が目的なので許容する。
const SURVEY_PUBLIC_RATE_SURVEY_MAX = 10;
const SURVEY_PUBLIC_RATE_SURVEY_WINDOW_MS = 10 * 60 * 1000;
const SURVEY_PUBLIC_RATE_IP_MAX = 60;
const SURVEY_PUBLIC_RATE_IP_WINDOW_MS = 60 * 60 * 1000;

async function surveyPublicRateLimited(c: any, surveyId: string): Promise<{ limited: boolean; commit: () => Promise<void> }> {
  const ipHash = (await surveySha256Hex(`${Deno.env.get('SURVEY_ANON_SALT') ?? ''}:ip:${surveyPublicClientIp(c)}`)).slice(0, 32);
  const now = Date.now();
  const surveyKey = `survey_rl:s:${surveyId}:${ipHash}:${Math.floor(now / SURVEY_PUBLIC_RATE_SURVEY_WINDOW_MS)}`;
  const ipKey = `survey_rl:ip:${ipHash}:${Math.floor(now / SURVEY_PUBLIC_RATE_IP_WINDOW_MS)}`;
  const [surveyCount, ipCount] = await Promise.all([kv.get(surveyKey), kv.get(ipKey)]);
  const sc = Number(surveyCount) || 0;
  const ic = Number(ipCount) || 0;
  const limited = sc >= SURVEY_PUBLIC_RATE_SURVEY_MAX || ic >= SURVEY_PUBLIC_RATE_IP_MAX;
  // 実際に回答を保存できた場合だけカウントする (検証エラーでの失敗では消費しない)
  const commit = async () => {
    await Promise.all([kv.set(surveyKey, sc + 1), kv.set(ipKey, ic + 1)]);
  };
  return { limited, commit };
}

// 匿名アンケートの回答者識別子。user_id の代わりに保存する SHA-256 ハッシュで、
// 二重回答の防止にだけ使う (画面・API には一切返さない)。
async function surveyAnonymousRespondentHash(surveyId: string, userId: string): Promise<string> {
  const salt = Deno.env.get('SURVEY_ANON_SALT') ?? '';
  const data = new TextEncoder().encode(`${salt}:${surveyId}:${userId}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 本人の回答 (匿名アンケートはハッシュで、記名アンケートは user_id で探す)。なければ null
async function findOwnSurveyResponse(survey: any, responses: any[], userId: string): Promise<any | null> {
  if (survey?.anonymous === true) {
    const hash = await surveyAnonymousRespondentHash(survey.id, userId);
    return responses.find((r: any) => r.respondent_hash === hash) || null;
  }
  return responses.find((r: any) => r.user_id === userId) || null;
}

// 一覧に返す形。締切日時を過ぎたものは締め切りとして返し、公開リンクの鍵は返さない
function surveyForList(survey: any): any {
  const { public_token: _publicToken, ...rest } = survey;
  if (survey.is_active !== false && isSurveyClosed(survey)) {
    return { ...rest, is_active: false, closed_at: survey.deadline, closed_by_deadline: true };
  }
  return rest;
}

// 回答に付けるプロフィール画像のパスが、アップロード処理が使う profiles/<本人の id>/avatar.<拡張子> の形か。
// user_metadata.profileImagePath は本人が書き換えられるので、この形以外のパスには service_role で署名しない
// (他人のファイルの署名 URL を作らせない)。
function isOwnSurveyAvatarPath(path: unknown, userId: string): path is string {
  if (typeof path !== 'string') return false;
  const prefix = `profiles/${userId}/`;
  return path.startsWith(prefix) && /^avatar\.[A-Za-z0-9]+$/.test(path.slice(prefix.length));
}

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

    // 団体メンバーのみ一覧を取得できる
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    // KVからアンケート一覧を取得
    const surveysKey = `surveys:${organizationId}`;
    const surveysData = await kv.get(surveysKey) || [];

    // 各アンケートの回答数と回答済みかどうかを確認
    const allSurveysWithStats = await Promise.all(surveysData.map(async (survey: any) => {
      const responses = await loadSurveyResponses(survey.id);
      const mine = await findOwnSurveyResponse(survey, responses, user.id);

      return {
        ...surveyForList(survey),
        response_count: responses.length,
        has_responded: !!mine,
        my_answers: mine ? mine.answers : undefined,
        my_submitted_at: mine ? (mine.updated_at || mine.submitted_at) : undefined,
        is_shared: false,
      };
    }));

    // target_membersフィルタリング: メンバー選択送信の場合、対象外のユーザーには非表示
    const surveysWithStats = allSurveysWithStats.filter((survey: any) => isSurveyVisibleToUser(survey, user.id));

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
          // 共有分にも同じ表示条件を適用する (アプリ内回答の判定と揃える)
          if (sharedSurveyIds.includes(sourceSurvey.id) && isSurveyVisibleToUser(sourceSurvey, user.id)) {
            const responses = await loadSurveyResponses(sourceSurvey.id);
            const mine = await findOwnSurveyResponse(sourceSurvey, responses, user.id);

            surveysWithStats.push({
              ...surveyForList(sourceSurvey),
              response_count: responses.length,
              has_responded: !!mine,
              my_answers: mine ? mine.answers : undefined,
              my_submitted_at: mine ? (mine.updated_at || mine.submitted_at) : undefined,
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
    // 一覧の取得で他のユーザーの通知まで書き換えないよう、呼び出した本人の通知だけを対象にする。
    try {
      const closedSurveyIds = surveysWithStats
        .filter((s: any) => s.is_active === false)
        .map((s: any) => s.id);
      if (closedSurveyIds.length > 0) {
        await supabase
          .from('notifications')
          .update({ is_read: true })
          .eq('user_id', user.id)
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

    // 団体メンバーのみ作成できる
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
    }

    const { title, description, sections, sharedOrganizations, targetType, targetMembers, allowAppResponse, anonymous, deadline } = await c.req.json();

    if (typeof title !== 'string' || !title.trim() || !Array.isArray(sections) || sections.length === 0) {
      return c.json({ error: 'タイトルとセクションは必須です' }, 400);
    }
    if (title.length > SURVEY_TITLE_MAX) {
      return c.json({ error: `アンケート名は${SURVEY_TITLE_MAX}文字以内で入力してください` }, 400);
    }
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return c.json({ error: '説明の形式が正しくありません' }, 400);
    }
    if (typeof description === 'string' && description.length > SURVEY_DESCRIPTION_MAX) {
      return c.json({ error: `説明は${SURVEY_DESCRIPTION_MAX}文字以内で入力してください` }, 400);
    }
    // 保存するのは作成画面が使う項目だけで組み立て直した sections (送られた内容をそのまま保存しない)
    const builtSections = buildSurveySections(sections);
    if ('error' in builtSections) {
      return c.json({ error: builtSections.error }, 400);
    }

    // 表示するメンバー (「全員」か「特定のメンバー」)
    const targets = await parseSurveyTargets(supabase, organizationId, targetType, targetMembers);
    if ('error' in targets) return c.json({ error: targets.error }, 400);
    const targetMemberIds = targets.targetMemberIds;
    // 締切日時 (任意)
    const parsedDeadline = parseSurveyDeadline(deadline);
    if ('error' in parsedDeadline) return c.json({ error: parsedDeadline.error }, 400);

    // 新しいアンケートを作成
    const newSurvey: any = {
      id: crypto.randomUUID(),
      title,
      description: description || '',
      survey_type: 'general',
      sections: builtSections.sections,
      created_by: user.id,
      created_by_name: surveyUserDisplayName(user),
      created_at: new Date().toISOString(),
      is_active: true,
      // 調整さん風の公開回答リンク用トークン
      public_token: crypto.randomUUID(),
    };

    // アプリ内回答を受け付けるか（未指定は許可）
    newSurvey.allow_app_response = allowAppResponse !== false;

    // 匿名で回答を集めるか (未指定は記名。作成後は変更できない)
    newSurvey.anonymous = anonymous === true;

    // 締切日時 (この日時を過ぎると受付を終える)
    if (parsedDeadline.deadline) newSurvey.deadline = parsedDeadline.deadline;

    // 送信先タイプを保存
    if (targetType) {
      newSurvey.target_type = targetType;
    }
    if (targetType === 'members') {
      newSurvey.target_members = targetMemberIds;
    }

    // KVに保存
    const surveysKey = `surveys:${organizationId}`;
    await mutateSurveyList(surveysKey, (list) => [newSurvey, ...list.filter((s: any) => s?.id !== newSurvey.id)]);

    // 公開リンク用の逆引き（token -> organizationId/surveyId）
    await kv.set(`survey_token:${newSurvey.public_token}`, { organizationId, surveyId: newSurvey.id });

    // 対象メンバー（全員 or 指定メンバー。作成者は除く）へ通知。通知設定（survey）は createNotification 側で判定
    await notifyOrgMembers(
      supabase, organizationId, 'survey',
      `新しいアンケート: ${newSurvey.title}`,
      `${newSurvey.created_by_name}さんがアンケートを作成しました`,
      user.id, newSurvey.created_by_name, newSurvey.id, `survey:${newSurvey.id}`,
      targetType === 'members' ? targetMemberIds : undefined,
    );

    return c.json({
      success: true,
      survey: surveyForList(newSurvey),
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

    // 団体メンバーのみ (団体を抜けた作成者は削除できない)
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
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
    await mutateSurveyList(surveysKey, (list) => list.filter((s: any) => s.id !== surveyId));

    // 回答データも削除 (旧配列と 1 件 1 キーの両方)
    await deleteSurveyResponses(surveyId);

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

    // 団体メンバーのみ (団体を抜けた作成者は締め切れない)
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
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

    const closedAt = new Date().toISOString();
    await mutateSurveyList(surveysKey, (list) =>
      list.map((s: any) => s.id === surveyId ? { ...s, is_active: false, closed_at: closedAt } : s));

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
      closed_at: closedAt,
    });

  } catch (error) {
    console.error('Close survey error:', error);
    return c.json({ error: `アンケート締め切り中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// アンケートの作成者が、自分のアンケートを読み込む共通処理 (編集・再開)。
// 問題があれば Response、なければ { user, survey, surveysKey }
async function loadOwnSurveyForChange(c: any, organizationId: string, surveyId: string): Promise<Response | { user: any; survey: any; surveysKey: string; supabase: any }> {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );
  const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
  if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
  if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
    return c.json({ error: 'この団体のメンバーではありません' }, 403);
  }
  const surveysKey = `surveys:${organizationId}`;
  const surveys = await kv.get(surveysKey) || [];
  const survey = surveys.find((s: any) => s.id === surveyId);
  if (!survey) return c.json({ error: 'アンケートが見つかりません' }, 404);
  if (survey.created_by !== user.id) return c.json({ error: '作成者だけが変更できます' }, 403);
  return { user, survey, surveysKey, supabase };
}

// アンケートの編集 (作成者のみ)。記名・匿名は変えられない。
// 回答が集まったあとに質問を消しても、その質問への回答は残る (結果には出なくなる)。
app.put("/make-server-04680042/surveys/:organizationId/:surveyId", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');
    const loaded = await loadOwnSurveyForChange(c, organizationId, surveyId);
    if (loaded instanceof Response) return loaded;
    const { survey, surveysKey, supabase } = loaded;

    const { title, description, sections, targetType, targetMembers, allowAppResponse, deadline } = await c.req.json();
    if (typeof title !== 'string' || !title.trim()) return c.json({ error: 'アンケート名を入力してください' }, 400);
    if (title.length > SURVEY_TITLE_MAX) return c.json({ error: `アンケート名は${SURVEY_TITLE_MAX}文字以内で入力してください` }, 400);
    if (description !== undefined && description !== null && typeof description !== 'string') {
      return c.json({ error: '説明の形式が正しくありません' }, 400);
    }
    if (typeof description === 'string' && description.length > SURVEY_DESCRIPTION_MAX) {
      return c.json({ error: `説明は${SURVEY_DESCRIPTION_MAX}文字以内で入力してください` }, 400);
    }
    const builtSections = buildSurveySections(sections);
    if ('error' in builtSections) return c.json({ error: builtSections.error }, 400);
    // 以前の日程調整セクションは、編集画面に出さないので元のまま残す
    const keptSchedule = (Array.isArray(survey.sections) ? survey.sections : []).filter((sec: any) => sec?.type === 'schedule');
    const targets = await parseSurveyTargets(supabase, organizationId, targetType, targetMembers);
    if ('error' in targets) return c.json({ error: targets.error }, 400);
    // 締切日時: 変えないときは元の値を送ってくるので、過去でも同じ値ならそのまま認める
    let nextDeadline: string | null;
    if (deadline && typeof deadline === 'string' && survey.deadline && Date.parse(deadline) === Date.parse(survey.deadline)) {
      nextDeadline = survey.deadline;
    } else {
      const parsed = parseSurveyDeadline(deadline);
      if ('error' in parsed) return c.json({ error: parsed.error }, 400);
      nextDeadline = parsed.deadline;
    }

    let updated: any = null;
    await mutateSurveyList(surveysKey, (list) => list.map((s: any) => {
      if (s.id !== surveyId) return s;
      const next: any = {
        ...s,
        title: title.trim(),
        description: typeof description === 'string' ? description : '',
        sections: [...keptSchedule, ...builtSections.sections],
        allow_app_response: allowAppResponse !== false,
        target_type: targets.targetType,
        updated_at: new Date().toISOString(),
      };
      if (targets.targetType === 'members') next.target_members = targets.targetMemberIds;
      else delete next.target_members;
      if (nextDeadline) next.deadline = nextDeadline; else delete next.deadline;
      updated = next;
      return next;
    }));
    if (!updated) return c.json({ error: 'アンケートが見つかりません' }, 404);
    return c.json({ success: true, survey: surveyForList(updated) });
  } catch (error) {
    console.error('Update survey error:', error);
    return c.json({ error: `アンケートの更新中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 締め切ったアンケートの受付を再開する (作成者のみ)。過ぎた締切日時は消す
app.patch("/make-server-04680042/surveys/:organizationId/:surveyId/reopen", async (c) => {
  try {
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');
    const loaded = await loadOwnSurveyForChange(c, organizationId, surveyId);
    if (loaded instanceof Response) return loaded;
    const { surveysKey } = loaded;
    const { deadline } = await c.req.json().catch(() => ({}));
    const parsed = parseSurveyDeadline(deadline);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    let updated: any = null;
    await mutateSurveyList(surveysKey, (list) => list.map((s: any) => {
      if (s.id !== surveyId) return s;
      const next: any = { ...s, is_active: true };
      delete next.closed_at;
      if (parsed.deadline) next.deadline = parsed.deadline; else delete next.deadline;
      updated = next;
      return next;
    }));
    if (!updated) return c.json({ error: 'アンケートが見つかりません' }, 404);
    return c.json({ success: true, survey: surveyForList(updated) });
  } catch (error) {
    console.error('Reopen survey error:', error);
    return c.json({ error: `受付の再開中にエラーが発生しました: ${error.message}` }, 500);
  }
});

// 自分の回答を直す (アプリ内で回答した本人のみ。受付中に限る)
app.put("/make-server-04680042/surveys/:organizationId/:surveyId/respond", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const surveyId = c.req.param('surveyId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

    const surveys = await kv.get(`surveys:${organizationId}`) || [];
    const survey = surveys.find((s: any) => s.id === surveyId);
    if (!survey) return c.json({ error: 'アンケートが見つかりません' }, 404);
    if (isSurveyClosed(survey)) return c.json({ error: 'このアンケートは締め切られているため、回答を直せません' }, 400);

    const { answers } = await c.req.json();
    const answersError = validateSurveyAnswers(survey, answers);
    if (answersError) return c.json({ error: answersError }, 400);
    if (JSON.stringify(answers).length > SURVEY_PUBLIC_RESPONSE_JSON_MAX) return c.json({ error: '回答の内容が長すぎます' }, 400);

    // 本人の回答だけを探す (記名は user_id、匿名はハッシュ)。見つからなければ直せない
    const responses = await loadSurveyResponses(surveyId);
    const mine = await findOwnSurveyResponse(survey, responses, user.id);
    if (!mine) return c.json({ error: '直せる回答が見つかりません' }, 404);

    await saveEditedSurveyResponse(surveyId, { ...mine, answers, updated_at: new Date().toISOString() });
    return c.json({ success: true, message: '回答を更新しました' });
  } catch (error) {
    console.error('Update survey response error:', error);
    return c.json({ error: `回答の更新中にエラーが発生しました: ${error.message}` }, 500);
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

    // 回答できるのは、アンケートの団体 (パスの団体) のメンバーと、
    // このアンケートが共有された団体 (shared_surveys の共有先。一覧の「共有」表示と同じ) のメンバーだけ。
    const { data: myMemberships, error: myMembershipsError } = await supabase
      .from('organization_members')
      .select('organization_id, organization_name')
      .eq('user_id', user.id);
    if (myMembershipsError) {
      console.error('Survey respond membership lookup error:', myMembershipsError);
      return c.json({ error: '所属団体の確認に失敗しました' }, 500);
    }
    const myOrgNames = new Map<string, string | null>();
    for (const m of (myMemberships || []) as Array<{ organization_id: string; organization_name: string | null }>) {
      myOrgNames.set(m.organization_id, m.organization_name);
    }

    // 本人が「どの団体のメンバーとして」回答できるか (回答者の団体の候補)
    const answerableOrgIds: string[] = [];
    if (myOrgNames.has(organizationId)) answerableOrgIds.push(organizationId);
    const { data: shareRows } = await supabase
      .from('shared_surveys')
      .select('target_organization_id')
      .eq('survey_id', surveyId)
      .eq('source_organization_id', organizationId);
    for (const row of (shareRows || []) as Array<{ target_organization_id: string }>) {
      if (myOrgNames.has(row.target_organization_id) && !answerableOrgIds.includes(row.target_organization_id)) {
        answerableOrgIds.push(row.target_organization_id);
      }
    }
    if (answerableOrgIds.length === 0) {
      return c.json({ error: 'このアンケートに回答する権限がありません' }, 403);
    }

    // 回答者の団体は、本人が実際に所属していて回答できる団体に限る (未指定なら従来どおりパスの団体)
    let actualRespondentOrgId: string;
    if (respondentOrganizationId) {
      if (!answerableOrgIds.includes(respondentOrganizationId)) {
        return c.json({ error: '回答者の団体が正しくありません' }, 403);
      }
      actualRespondentOrgId = respondentOrganizationId;
    } else {
      actualRespondentOrgId = answerableOrgIds.includes(organizationId) ? organizationId : answerableOrgIds[0];
    }

    // アンケートの存在確認
    const surveysKey = `surveys:${organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === surveyId);

    if (!survey) {
      return c.json({ error: 'アンケートが見つかりません' }, 404);
    }

    // 「特定のメンバー」に送ったアンケートは、作成者と対象メンバーだけが回答できる
    if (!isSurveyVisibleToUser(survey, user.id)) {
      return c.json({ error: 'このアンケートの回答対象ではありません' }, 403);
    }

    // 締め切り済み (締切日時を過ぎたものも) なら回答を受け付けない
    if (isSurveyClosed(survey)) {
      return c.json({ error: 'このアンケートは締め切られています' }, 400);
    }

    // 回答はこのアンケートの質問 id → 文字列 / 文字列の配列 の形に限る
    const answersError = validateSurveyAnswers(survey, answers);
    if (answersError) {
      return c.json({ error: answersError }, 400);
    }

    // 既に回答済みかチェック
    const responses = await loadSurveyResponses(surveyId);
    const isAnonymous = survey.anonymous === true;
    const respondentHash = isAnonymous ? await surveyAnonymousRespondentHash(surveyId, user.id) : null;
    const existingResponse = isAnonymous
      ? responses.find((r: any) => r.respondent_hash === respondentHash)
      : responses.find((r: any) => r.user_id === user.id);

    if (existingResponse) {
      return c.json({ error: '既に回答済みです' }, 400);
    }

    // 回答者の団体情報 (所属確認で取得済みの団体名を使う)
    const respondentOrgName = myOrgNames.get(actualRespondentOrgId) ?? null;

    // プロフィール画像の署名付きURLを取得
    // 本人のアバター (profiles/<本人の id>/avatar.<拡張子>) 以外のパスには署名せず、画像なし ('') で保存する
    let userAvatarUrl: string | null = null;
    const profileImagePath = user.user_metadata?.profileImagePath;
    if (isAnonymous) {
      // 匿名アンケートはプロフィール画像を保存しない
    } else if (profileImagePath && !isOwnSurveyAvatarPath(profileImagePath, user.id)) {
      userAvatarUrl = '';
    } else if (profileImagePath) {
      const { data: signedUrlData } = await supabase.storage
        .from('chat-files')
        .createSignedUrl(profileImagePath, 86400 * 30); // 30日間有効
      if (signedUrlData?.signedUrl) {
        userAvatarUrl = signedUrlData.signedUrl;
      }
    }

    // 回答を保存
    // 匿名アンケートは user_id・名前・アバター・団体を保存せず、ハッシュだけを持つ
    const newResponse = isAnonymous
      ? {
        id: crypto.randomUUID(),
        survey_id: surveyId,
        respondent_hash: respondentHash,
        answers,
        submitted_at: new Date().toISOString(),
      }
      : {
        id: crypto.randomUUID(),
        survey_id: surveyId,
        user_id: user.id,
        user_name: surveyUserDisplayName(user),
        user_avatar_url: userAvatarUrl,
        organization_id: actualRespondentOrgId,
        organization_name: respondentOrgName,
        answers,
        submitted_at: new Date().toISOString(),
      };

    // 1 件 1 キーで単独保存 (他の回答を読み書きしない)
    await kv.set(surveyResponseKey(surveyId, newResponse.id), newResponse);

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

    // 閲覧できるのは作成者 (団体のメンバーである間) と、作成者が指定した回答閲覧者だけ。
    // 回答閲覧者には接続済みの他団体のメンバーも指定できるため、閲覧者は団体の所属を問わない。
    const resultViewers: string[] = Array.isArray(survey.result_viewers) ? survey.result_viewers : [];
    const isViewer = resultViewers.includes(user.id);
    const isCreatorMember = survey.created_by === user.id
      && !!(await getOrgMemberRole(supabase, user.id, organizationId));
    if (!isCreatorMember && !isViewer) {
      return c.json({ error: '回答を閲覧する権限がありません' }, 403);
    }

    // 回答一覧を取得
    const responses = await loadSurveyResponses(surveyId);

    // 回答日時の新しい順にソート
    responses.sort((a: any, b: any) =>
      new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime()
    );

    // 匿名アンケートは回答者を特定できる項目 (ハッシュ・user_id 等) を一切返さない
    if (survey.anonymous === true) {
      return c.json({
        success: true,
        responses: responses.map((r: any) => ({
          id: r.id,
          survey_id: r.survey_id,
          user_name: '匿名',
          user_avatar_url: null,
          answers: r.answers,
          submitted_at: r.submitted_at,
        })),
      });
    }

    // 端末識別用のハッシュは画面・API には返さない
    return c.json({
      success: true,
      responses: responses.map(({ device_hash: _deviceHash, ...rest }: any) => rest),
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

    if (!Array.isArray(viewerIds) || !viewerIds.every((id: unknown) => typeof id === 'string')) {
      return c.json({ error: '閲覧者リストが必要です' }, 400);
    }
    // 閲覧者はユーザー ID (UUID) だけ (メンバー選択画面はユーザー ID を送る)
    if (!viewerIds.every((id: string) => USER_ID_UUID_RE.test(id))) {
      return c.json({ error: '閲覧者の指定が正しくありません' }, 400);
    }
    // 重複は除き、人数には上限を設ける (接続済みの他団体のメンバーも指定できるため団体の所属は問わない)
    const uniqueViewerIds = Array.from(new Set(viewerIds as string[]));
    if (uniqueViewerIds.length > SURVEY_RESULT_VIEWERS_MAX) {
      return c.json({ error: `回答閲覧者は${SURVEY_RESULT_VIEWERS_MAX}人までです` }, 400);
    }

    // 団体メンバーのみ (団体を抜けた作成者は閲覧者を変更できない)
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) {
      return c.json({ error: 'この団体のメンバーではありません' }, 403);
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

    await mutateSurveyList(surveysKey, (list) =>
      list.map((s: any) => s.id === surveyId ? { ...s, result_viewers: uniqueViewerIds } : s));

    return c.json({
      success: true,
      result_viewers: uniqueViewerIds,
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
    // 「特定のメンバー」に送ったアンケートは、一覧に表示される人 (作成者と対象メンバー) だけがリンクを発行できる
    if (!isSurveyVisibleToUser(surveys[idx], user.id)) {
      return c.json({ error: 'このアンケートのリンクを発行する権限がありません' }, 403);
    }

    // 既存トークンが無ければ生成して永続化
    let token = surveys[idx].public_token;
    if (!token) {
      const newToken = crypto.randomUUID();
      token = newToken;
      await mutateSurveyList(surveysKey, (list) =>
        list.map((s: any) => s.id === surveyId && !s.public_token ? { ...s, public_token: newToken } : s));
      // 同時に別のリクエストが先にトークンを付けていた場合は、そちらを採用する
      const latest = ((await kv.get(surveysKey)) || []).find((s: any) => s.id === surveyId);
      if (latest?.public_token) token = latest.public_token;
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
            allow_other: q.allow_other === true,
          })),
          type: sec.type === 'schedule' ? 'schedule' : undefined,
        })),
        is_active: !isSurveyClosed(survey),
        deadline: survey.deadline || null,
        anonymous: survey.anonymous === true,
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
    const answers = body.answers;
    if (!token) return c.json({ error: 'トークンが必要です' }, 400);

    const ref = await kv.get(`survey_token:${token}`);
    if (!ref) return c.json({ error: '無効なリンクです' }, 404);

    const surveysKey = `surveys:${ref.organizationId}`;
    const surveys = await kv.get(surveysKey) || [];
    const survey = surveys.find((s: any) => s.id === ref.surveyId);
    if (!survey) return c.json({ error: 'アンケートが見つかりません' }, 404);

    // お名前は文字列に限り、長さに上限を設ける (回答一覧にそのまま表示される)。匿名アンケートは名前を受け取らず保存もしない
    let respondentName = '';
    if (survey.anonymous !== true) {
      if (typeof body?.respondentName !== 'string') return c.json({ error: 'お名前を入力してください' }, 400);
      respondentName = body.respondentName.trim();
      if (!respondentName) return c.json({ error: 'お名前を入力してください' }, 400);
      if (respondentName.length > SURVEY_RESPONDENT_NAME_MAX) {
        return c.json({ error: `お名前は${SURVEY_RESPONDENT_NAME_MAX}文字以内で入力してください` }, 400);
      }
    }
    if (isSurveyClosed(survey)) return c.json({ error: 'このアンケートは締め切られています' }, 400);

    // 回答はこのアンケートの質問 id → 文字列 / 文字列の配列 の形に限る (アプリ内回答と同じ確認)
    const answersError = validateSurveyAnswers(survey, answers);
    if (answersError) return c.json({ error: answersError }, 400);

    // 送信元 IP ごとの送信回数制限 (スパム対策)
    const rate = await surveyPublicRateLimited(c, ref.surveyId);
    if (rate.limited) {
      return c.json({ error: '短時間に回答を送信しすぎです。しばらく時間をおいてからもう一度お試しください' }, 429);
    }

    const responses = await loadSurveyResponses(ref.surveyId);

    // 端末ごとの重複回答防止: フォームが端末に保存した回答者トークンのハッシュが同じ回答があれば拒否する
    let deviceHash: string | null = null;
    if (body?.respondentToken !== undefined && body?.respondentToken !== null) {
      const t = body.respondentToken;
      if (typeof t !== 'string' || t.length < 16 || t.length > 128) {
        return c.json({ error: '回答者の識別情報が正しくありません。ページを再読み込みしてください' }, 400);
      }
      deviceHash = await surveySha256Hex(`${Deno.env.get('SURVEY_ANON_SALT') ?? ''}:device:${ref.surveyId}:${t}`);
      if (responses.some((r: any) => r.device_hash === deviceHash)) {
        return c.json({ error: 'この端末からは既に回答済みです' }, 409);
      }
    }

    // 認証なしで送れるため、1つのアンケートに保存する回答数と回答全体の大きさに上限を設ける
    if (responses.length >= SURVEY_PUBLIC_RESPONSES_MAX) {
      return c.json({ error: `このアンケートは回答数の上限(${SURVEY_PUBLIC_RESPONSES_MAX}件)に達したため、これ以上回答できません` }, 400);
    }
    const answersJsonLength = JSON.stringify(answers).length;
    if (answersJsonLength > SURVEY_PUBLIC_RESPONSE_JSON_MAX) {
      return c.json({ error: '回答の内容が長すぎます' }, 400);
    }
    if (JSON.stringify(responses).length + answersJsonLength > SURVEY_RESPONSES_JSON_BUDGET) {
      return c.json({ error: 'このアンケートは回答の保存容量の上限に達したため、これ以上回答できません' }, 400);
    }
    const newResponse = {
      id: crypto.randomUUID(),
      survey_id: ref.surveyId,
      user_id: null,
      user_name: survey.anonymous === true ? '' : respondentName,
      user_avatar_url: null,
      organization_id: null,
      organization_name: null,
      external: true, // アプリ外（公開リンク）からの回答
      device_hash: deviceHash,
      answers,
      submitted_at: new Date().toISOString(),
    };
    // 1 件 1 キーで単独保存 (他の回答を読み書きしない)
    await kv.set(surveyResponseKey(ref.surveyId, newResponse.id), newResponse);
    await rate.commit();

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

    console.log('Invite link generated for organization:', organizationId);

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

    console.log('Permanent invite link generated for organization:', organizationId);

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

    // 承認制の団体は、所属にせず承認待ちの申請にする
    if (await isJoinApprovalRequired(supabase, inviteData.organizationId)) {
      const { error: reqError } = await createJoinRequest(supabase, {
        user,
        organizationId: inviteData.organizationId,
        organizationName: inviteData.organizationName,
        invitedBy: inviteData.createdBy || null,
        via: 'link',
      });
      if (reqError) {
        console.error('Create join request (link) error:', reqError);
        return c.json({ error: '参加の申請に失敗しました' }, 500);
      }
      console.log('User requested to join via invite link:', { userId: user.id, organizationId: inviteData.organizationId });
      return c.json(joinPendingBody(inviteData.organizationName));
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
    await addNewMemberToEveryoneEvents(supabase, inviteData.organizationId, user.id);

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

    const expectedDomain = '@takasaki-u.ac.jp';
    if (!email.toLowerCase().endsWith(expectedDomain)) {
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
    const { data, error } = await createUnconfirmedSignupUser(supabase, {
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
    });

    if (error) {
      console.error('User creation error:', error);
      if (error.message.includes('already registered')) {
        return c.json({ error: 'この学籍番号は既に登録されています' }, 400);
      }
      return c.json({ error: `ユーザー登録エラー: ${error.message}` }, 400);
    }

    // 団体への所属と既存メンバーへの通知は、メール確認後の初回ログインで行う (finalizePendingMembership)
    await kv.set(`${PENDING_MEMBERSHIP_PREFIX}${data.user.id}`, {
      organizationId: inviteData.organizationId,
      organizationName: inviteData.organizationName,
      invitedBy: inviteData.createdBy || null,
      name,
      createdAt: new Date().toISOString(),
    });

    // トークンは削除しない（何度でも使えるため）

    console.log('User created via invite link:', { id: data.user.id, organization: inviteData.organizationId });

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
// 本人以外に、指定した役割の承認者が団体内にいるか。
// 承認できる人が本人しかいない団体では、本人の承認を認める（承認者がいないため手続きが止まるのを防ぐ）。
// 取得に失敗したときは「いる」とみなし、本人の承認を認めない（安全側）
async function hasOtherApprover(
  supabase: any,
  organizationId: string,
  userId: string,
  roles: string[],
): Promise<boolean> {
  const { count, error } = await supabase
    .from('organization_members')
    .select('user_id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .in('role', roles)
    .neq('user_id', userId);
  if (error) {
    console.error('hasOtherApprover error:', error);
    return true;
  }
  return (count ?? 0) > 0;
}

const ACCOUNTING_APPROVER_ROLES = ['admin', 'accountant'];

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
    // 互いに関係しない準備の問い合わせを同時に出す (以前は 1 つずつ順に待っていた)。
    // - 24時間経過した削除申請の自動破棄 (予算項目・支出伺い。それぞれ「探す → 戻す」の順は保つ)
    // - 見ている年度
    // - 本人以外に承認できる人の人数
    // 自動破棄は状態を変えるので、予算項目と支出伺いの読み取りはこれらが終わってから行う。
    const expiredBudgetCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const restoreExpiredBudgetItems = async () => {
      const { data: expiredBudgetItems } = await supabase
        .from('budget_items')
        .select('id, previous_status')
        .eq('organization_id', organizationId)
        .eq('status', 'delete_requested')
        .lt('delete_requested_at', expiredBudgetCutoff);
      // 戻し先のステータスごとに 1 回の update にまとめる
      await Promise.all(Array.from(groupIdsByRestoreStatus(expiredBudgetItems, 'approved'), ([restoreStatus, ids]) => supabase
        .from('budget_items')
        .update({
          status: restoreStatus,
          delete_requested_by: null,
          delete_requested_by_name: null,
          delete_requested_at: null,
          previous_status: null,
          updated_at: new Date().toISOString(),
        })
        .in('id', ids)));
    };
    const restoreExpiredExpenses = async () => {
      const { data: expiredExpenses } = await supabase
        .from('expense_requests')
        .select('id, previous_status')
        .eq('organization_id', organizationId)
        .eq('status', 'delete_requested')
        .lt('delete_requested_at', expiredBudgetCutoff);
      await Promise.all(Array.from(groupIdsByRestoreStatus(expiredExpenses, 'settlement_pending'), ([restoreStatus, ids]) => supabase
        .from('expense_requests')
        .update({
          status: restoreStatus,
          delete_requested_by: null,
          delete_requested_by_name: null,
          delete_requested_at: null,
          previous_status: null,
          updated_at: new Date().toISOString(),
        })
        .in('id', ids)));
    };
    // 画面で「本人以外に承認できる人がいるか」を判断するための人数（管理者・会計担当）
    const approverQuery = supabase
      .from('organization_members')
      .select('role')
      .eq('organization_id', organizationId)
      .in('role', ACCOUNTING_APPROVER_ROLES);

    const [, , fiscalYear, { data: approverRows }] = await Promise.all([
      restoreExpiredBudgetItems(),
      restoreExpiredExpenses(),
      resolveListFiscalYear(c, supabase, organizationId),
      approverQuery,
    ]);

    // 予算項目取得 (見ている年度のものだけ)
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);
    const { data: items, error } = await supabase
      .from('budget_items')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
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

    const approvers = {
      admins: (approverRows || []).filter((r: any) => r.role === 'admin').length,
      accountants: (approverRows || []).filter((r: any) => r.role === 'accountant').length,
    };

    return c.json({ items: itemsWithSpent, approvers });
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

    // 自分が登録した予算項目は承認できない（登録と承認を別の人が行う）
    const { data: target } = await supabase
      .from('budget_items')
      .select('created_by')
      .eq('id', itemId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (target && target.created_by === user.id
      && await hasOtherApprover(supabase, organizationId, user.id, ACCOUNTING_APPROVER_ROLES)) {
      return c.json({ error: '自分が登録した予算項目は承認できません。別の管理者・会計担当が承認する必要があります。', code: 'SELF_APPROVAL' }, 403);
    }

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

    // 削除を申請した本人は承認できない（申請と承認を別の人が行う）
    if (item.delete_requested_by === user.id
      && await hasOtherApprover(supabase, organizationId, user.id, ['admin'])) {
      return c.json({ error: '自分が出した削除申請は承認できません。別の管理者が承認する必要があります。', code: 'SELF_APPROVAL' }, 403);
    }

    // 過去の年度の予算項目は、支出伺いがぶら下がっていれば消さない（年度の記録が支出伺いごと消えるため）。
    // 削除申請の却下で元に戻せる
    if (isPastFiscalYear(item.fiscal_year, await getCurrentFiscalYear(supabase, organizationId))) {
      const { count: expenseCount, error: expenseCountError } = await supabase
        .from('expense_requests')
        .select('id', { count: 'exact', head: true })
        .eq('budget_item_id', itemId);
      if (expenseCountError) throw expenseCountError;
      if ((expenseCount || 0) > 0) {
        return c.json({ error: '過去の年度の予算項目に支出伺いがあるため削除できません。削除申請を却下してください', code: 'PAST_FISCAL_YEAR' }, 409);
      }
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

    // 2 つの件数を同時に数える (以前は順に待っていた)
    const canApprove = member.role === 'admin' || member.role === 'accountant';
    const [{ count: mySettlementPendingCount }, approvalResult] = await Promise.all([
      // 自分が作成した決算待ちの件数
      supabase
        .from('expense_requests')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
        .eq('created_by', user.id)
        .eq('status', 'settlement_pending'),
      // 承認待ちの件数 (管理者・会計担当だけ)
      canApprove
        ? supabase
          .from('expense_requests')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', organizationId)
          .eq('status', 'pending')
        : Promise.resolve({ count: 0 }),
    ]);
    const pendingApprovalCount = approvalResult.count || 0;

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
    } else {
      // 予算項目の指定が無いときは、見ている年度の予算項目の支出伺いだけ
      const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
      if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);
      const { data: yearItems, error: yearItemsError } = await supabase
        .from('budget_items')
        .select('id')
        .eq('organization_id', organizationId)
        .eq('fiscal_year', fiscalYear);
      if (yearItemsError) throw yearItemsError;
      const yearItemIds = (yearItems || []).map((b: any) => b.id);
      if (yearItemIds.length === 0) return c.json({ expenses: [] });
      query = query.in('budget_item_id', yearItemIds);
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
      .select('id, name, fiscal_year')
      .in('id', budgetItemIds);
    const budgetNameMap: Record<string, string> = {};
    const budgetYearMap: Record<string, number | null> = {};
    (budgetItems || []).forEach((b: any) => { budgetNameMap[b.id] = b.name; budgetYearMap[b.id] = b.fiscal_year ?? null; });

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
        budget_item_fiscal_year: budgetYearMap[e.budget_item_id] ?? null,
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
      .select('name, status, budget_amount, fiscal_year')
      .eq('id', budgetItemId)
      .eq('organization_id', organizationId)
      .single();

    if (!budgetItem || budgetItem.status !== 'approved') {
      return c.json({ error: '指定された予算項目は利用できません' }, 400);
    }
    // 過去の年度の予算項目には、新しい支出伺いを登録できない
    if (budgetItem.fiscal_year !== null && budgetItem.fiscal_year !== undefined
      && Number(budgetItem.fiscal_year) < await getCurrentFiscalYear(supabase, organizationId)) {
      return c.json({ error: '過去の年度の予算項目には登録できません' }, 409);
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

    // 予算項目名と年度も取得（年度は編集画面で同じ年度の予算項目だけを選べるようにするため）
    const { data: budgetItem } = await supabase
      .from('budget_items')
      .select('name, fiscal_year')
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

    // 領収書の表示用 URL はまとめて 1 回で発行し、同じ領収書には同じ URL を返す (URL が変わらなければ
    // 端末のブラウザに残った画像がすぐ出る)。領収書のファイルは上書きされない (毎回新しいパス) ので使い回してよい
    const receiptUrlByPath = await signReceiptUrls(supabase, (receipts || []).map((r: any) => r.file_path));
    const receiptsWithUrls = (receipts || []).map((receipt: any) => ({
      ...receipt,
      url: receiptUrlByPath.get(receipt.file_path) || null,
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
        settled_amount: expense.settled_amount != null ? Number(expense.settled_amount) : null,
        budget_item_name: budgetItem?.name || '不明',
        budget_item_fiscal_year: budgetItem?.fiscal_year ?? null,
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

// 8b2. PATCH /accounting/:organizationId/expenses/:expenseId/number — 支出伺いの番号の変更（会計担当・管理者）
//   body: { requestNumber: number }（1〜99999 の整数）
//   番号は印刷した支出伺いを提出する単位に合わせるためのもので、ほかの伺いと同じ番号にもできる。
//   金額や承認には関係しないので、どの状態でも変えられ、版番号（revision）も進めない。
//   ⚠️ request_number 列は migration 061 で追加。Edge デプロイより前に適用すること。
app.patch('/make-server-04680042/accounting/:organizationId/expenses/:expenseId/number', async (c) => {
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
  if (membership.role !== 'admin' && membership.role !== 'accountant') {
    return c.json({ error: '番号を変えられるのは会計担当または管理者だけです' }, 403);
  }

  try {
    let body: any = null;
    try { body = await c.req.json(); } catch { /* body なし */ }
    const raw = body?.requestNumber;
    const requestNumber = typeof raw === 'string' ? Number(raw.normalize('NFKC').trim()) : Number(raw);
    if (raw === null || raw === undefined || raw === '' || !Number.isInteger(requestNumber) || requestNumber < 1 || requestNumber > 99999) {
      return c.json({ error: '番号は 1 から 99999 までの数字で入力してください' }, 400);
    }

    if (!UUID_PATTERN.test(expenseId)) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }
    const { data: updated, error: updateError } = await supabase
      .from('expense_requests')
      .update({ request_number: requestNumber, updated_at: new Date().toISOString() })
      .eq('id', expenseId)
      .eq('organization_id', organizationId)
      .select('id, request_number')
      .maybeSingle();

    if (updateError) throw updateError;
    if (!updated) {
      return c.json({ error: '支出伺いが見つかりません' }, 404);
    }

    return c.json({ success: true, expense: { id: updated.id, request_number: Number(updated.request_number) } });
  } catch (error) {
    console.error('Expense number change error:', error);
    return c.json({ error: '番号の変更に失敗しました' }, 500);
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
      .select('id, status, created_by, title, revision, budget_item_id')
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
      .select('name, status, budget_amount, fiscal_year')
      .eq('id', budgetItemId)
      .eq('organization_id', organizationId)
      .single();

    if (!budgetItem || budgetItem.status !== 'approved') {
      return c.json({ error: '指定された予算項目は利用できません' }, 400);
    }

    // 予算項目を付け替えるときは、元の予算項目と同じ年度のものに限る
    // （過去の年度の支出伺いを今の年度の予算へ移したり、その逆をしたりしない）
    if (expense.budget_item_id && String(expense.budget_item_id) !== String(budgetItemId)) {
      const { data: originalBudget, error: originalBudgetError } = await supabase
        .from('budget_items')
        .select('fiscal_year')
        .eq('id', expense.budget_item_id)
        .maybeSingle();
      if (originalBudgetError) throw originalBudgetError;
      if (!isSameFiscalYearForBudgetMove(originalBudget?.fiscal_year, budgetItem.fiscal_year)) {
        return c.json({
          error: '支出伺いの予算項目は、同じ年度の予算項目にしか変更できません',
          code: 'FISCAL_YEAR_MISMATCH',
        }, 409);
      }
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

    // 支出伺いは、登録・編集した本人でも会計担当・管理者なら承認できる（2026-11-24 シェカリさん決定）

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

    // 削除を申請した本人は承認できない（申請と承認を別の人が行う）
    if (expense.delete_requested_by === user.id
      && await hasOtherApprover(supabase, organizationId, user.id, ['admin'])) {
      return c.json({ error: '自分が出した削除申請は承認できません。別の管理者が承認する必要があります。', code: 'SELF_APPROVAL' }, 403);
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

// 決算承認 — 決算報告を承認して「決算済み」に反映（決算者本人も承認可）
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

    // 決算報告をした本人・支出伺いを出した本人でも、会計担当・管理者なら承認できる（2026-11-24 シェカリさん決定）

    const approverName = user.user_metadata?.name || 'ユーザー';
    const settledAmount = Number(expense.settled_amount ?? expense.amount);

    const { data: approvedRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settled',
        settlement_approved_by: user.id,
        settlement_approved_by_name: approverName,
        settlement_approved_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', expenseId)
      // 取得後に却下・修正などで状態や決算者が変わっていたら承認しない（見ていない決算内容を承認させない）
      .eq('status', 'settlement_review')
      .eq('settled_by', expense.settled_by)
      .eq('settled_amount', expense.settled_amount)
      .select('id');

    if (updateError) throw updateError;
    if (!approvedRows || approvedRows.length === 0) {
      return c.json({ error: '決算内容が変わったため承認できませんでした。画面を更新してから再度お試しください', code: 'EXPENSE_CHANGED' }, 409);
    }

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

// 18. PATCH /accounting/:organizationId/expenses/:expenseId/settle — 決算内容修正（お釣り変更。修正後は決算承認待ちに戻る）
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

    // 買い出し記録がある場合、決算額は記録の合計で決まるので、お釣りの直接修正は受け付けない
    const { count: purchaseCount } = await supabase
      .from('expense_purchases')
      .select('id', { count: 'exact', head: true })
      .eq('expense_id', expenseId);
    if ((purchaseCount ?? 0) > 0) {
      return c.json({ error: '買い出し記録がある支出伺いは、決算額が記録の合計で決まるため、お釣りを直接修正できません' }, 400);
    }

    const settledAmount = Number(expense.amount) - changeAmount;
    const editorName = user.user_metadata?.name || 'ユーザー';
    const nowIso = new Date().toISOString();

    // 決算済みの内容を変えたら「決算承認待ち」に戻し、承認を受け直す
    // （修正者を決算者として記録する）
    const { data: updatedRows, error: updateError } = await supabase
      .from('expense_requests')
      .update({
        status: 'settlement_review',
        change_amount: changeAmount,
        settled_amount: settledAmount,
        settled_by: user.id,
        settled_by_name: editorName,
        settled_at: nowIso,
        settlement_approved_by: null,
        settlement_approved_by_name: null,
        settlement_approved_at: null,
        updated_at: nowIso,
      })
      .eq('id', expenseId)
      .eq('status', 'settled')
      .eq('revision', Number(expense.revision ?? 0))
      .select('id');

    if (updateError) throw updateError;
    if (!updatedRows || updatedRows.length === 0) {
      return c.json({ error: '支出伺いの状態が変わったため修正できませんでした。画面を更新してから再度お試しください', code: 'EXPENSE_CHANGED' }, 409);
    }

    const reviewMessage = `支出伺い「${expense.title}」の決算額が${editorName}によって修正されました（¥${Number(expense.settled_amount ?? expense.amount).toLocaleString()} → ¥${settledAmount.toLocaleString()}）。承認をお願いします。`;
    await notifyAccountants(
      supabase, organizationId, 'expense_settlement_review',
      '修正された決算の承認をお願いします', reviewMessage,
      user.id, editorName, expense.id, 'accounting',
    );
    await notifyAdmins(
      supabase, organizationId, 'expense_settlement_review',
      '修正された決算の承認をお願いします', reviewMessage,
      user.id, editorName, expense.id, 'accounting',
    );

    return c.json({ success: true, settledAmount, status: 'settlement_review' });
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
function parseIncomeReportBody(body: any): { error: string } | { value: Record<string, unknown> & { title: string; total_amount: number } } {
  // タイトルは必須（部門（担当）の代わり。migration 040）。department 列にはもう書き込まない
  const title = String(body?.title ?? '').trim();
  if (!title) return { error: 'タイトルを入力してください' };
  if (title.length > 100) return { error: 'タイトルは100文字以内で入力してください' };

  const reportDate = String(body?.reportDate ?? '');
  if (!isValidIncomeDate(reportDate)) return { error: '記入日を正しく入力してください' };

  const rawItems = body?.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) return { error: '収入明細を1件以上入力してください' };
  if (rawItems.length > INCOME_MAX_ITEMS) return { error: `収入明細は${INCOME_MAX_ITEMS}件までです` };

  const items: { id: string; date: string; category: string; source: string; method: string; amount: number; note: string }[] = [];
  const usedItemIds = new Set<string>();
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
    // 明細の id（協賛金領収書との結びつけに使う）。編集では既存の id を引き継ぎ、新しい行や不正な値には新しく振る
    const rawId = typeof it.id === 'string' ? it.id : '';
    const id = INCOME_ID_RE.test(rawId) && !usedItemIds.has(rawId) ? rawId : crypto.randomUUID();
    usedItemIds.add(id);
    items.push({ id, date, category, source, method, amount, note });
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
      title,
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

const normalizeIncomeReceipt = (r: any) => ({
  ...r,
  amount: Number(r.amount || 0),
  fiscal_year: Number(r.fiscal_year),
  seq: Number(r.seq),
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
    const fiscalYear = await resolveListFiscalYear(c, supabase, organizationId);
    if (fiscalYear === null) return c.json({ error: '年度の指定が正しくありません' }, 400);
    const PAGE_SIZE = 1000;
    const rows: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('income_reports')
        .select('*')
        .eq('organization_id', organizationId)
        .eq('fiscal_year', fiscalYear)
        .order('report_date', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }

    // 協賛金領収書（取り消し済みも含む）を収入報告ごとに付ける
    const receipts: any[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('income_receipts')
        .select('*')
        .eq('organization_id', organizationId)
        .not('income_id', 'is', null)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      receipts.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    const receiptsByIncome = new Map<string, any[]>();
    for (const r of receipts) {
      const list = receiptsByIncome.get(r.income_id) || [];
      list.push(normalizeIncomeReceipt(r));
      receiptsByIncome.set(r.income_id, list);
    }

    return c.json({
      incomes: rows.map(r => ({ ...normalizeIncomeReport(r), receipts: receiptsByIncome.get(r.id) || [] })),
    });
  } catch (error) {
    console.error('Income reports fetch error:', error);
    return c.json({ error: '収入報告の取得に失敗しました' }, 500);
  }
});

// 20. POST /accounting/:organizationId/incomes — 収入報告の登録（全メンバー）
//   body: { title, reportDate, items: [{ date, category, source, method, amount, note }], remarks }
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
    const message = `${userName}さんが収入報告「${parsed.value.title}」（¥${parsed.value.total_amount.toLocaleString()}）を登録しました。入金を確認してください`;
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

    // 発行済み（取り消していない）の協賛金領収書がある収入報告は削除できない（番号の控えを明細ごと失わないため）
    const { count: activeReceiptCount, error: receiptCountError } = await supabase
      .from('income_receipts')
      .select('id', { count: 'exact', head: true })
      .eq('income_id', incomeId)
      .is('voided_at', null);
    if (receiptCountError) throw receiptCountError;
    if ((activeReceiptCount || 0) > 0) {
      return c.json({ error: '発行済みの領収書があるため削除できません。先に領収書を取り消してください' }, 409);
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
        `収入報告${current.title ? `「${current.title}」` : ''}（¥${Number(current.total_amount || 0).toLocaleString()}）の入金が${confirmerName}によって確認されました`,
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
// 協賛金領収書（収入報告の協賛金明細から発行）
// ==============================
//   入金確認済みの収入報告の協賛金明細 1 行につき 1 枚、番号を自動採番して控えを記録する（migration 037）。
//   PDF はブラウザで生成する。発行は登録者本人・会計担当・管理者、取り消しと番号設定は会計担当・管理者。
//   番号は「年度-3桁」（年度は収入報告の年度 = 団体の年度。年度の無い古い行だけ発行日の 4 月始まり）。次の番号 = max(設定の next_seq, 年度内の発行済み最大 + 1)。
//   取り消した番号は再利用しない。
//   ⚠️ income_receipts / income_receipt_settings は migration 037 で作成。Edge デプロイより前に適用すること。
const RECEIPT_HONORIFICS = ['御中', '様'];
const RECEIPT_RECIPIENT_MAX = 60;

const formatReceiptNumber = (fiscalYear: number, seq: number) => `${fiscalYear}-${String(seq).padStart(3, '0')}`;

// 年度内の次の番号（seq）と、発行済みの最大番号を求める
async function nextIncomeReceiptSeq(supabase: any, organizationId: string, fiscalYear: number) {
  const [{ data: setting, error: settingError }, { data: last, error: lastError }] = await Promise.all([
    supabase
      .from('income_receipt_settings')
      .select('next_seq')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
      .maybeSingle(),
    supabase
      .from('income_receipts')
      .select('seq')
      .eq('organization_id', organizationId)
      .eq('fiscal_year', fiscalYear)
      .order('seq', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (settingError) throw settingError;
  if (lastError) throw lastError;
  const lastSeq = last ? Number(last.seq) : 0;
  const configured = setting ? Number(setting.next_seq) : null;
  return { seq: Math.max(configured ?? 1, lastSeq + 1), lastSeq, configured };
}

// 25. POST /accounting/:organizationId/incomes/:incomeId/receipts — 協賛金領収書の発行（登録者本人・会計担当・管理者）
//   body: { itemId, recipient, honorific: '御中' | '様', issuedDate: 'YYYY-MM-DD' }
//   金額・受領日・受領方法は明細から取り、発行時点の値を控えとして保存する
app.post('/make-server-04680042/accounting/:organizationId/incomes/:incomeId/receipts', async (c) => {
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
    if (!isManager && current.created_by !== user.id) {
      return c.json({ error: '領収書の発行は登録者本人・会計担当・管理者のみ行えます' }, 403);
    }
    if (current.status !== 'confirmed') {
      return c.json({ error: '領収書は入金確認後に発行できます', code: 'INCOME_NOT_CONFIRMED' }, 400);
    }

    const itemId = String(body?.itemId ?? '');
    const item = (Array.isArray(current.items) ? current.items : []).find((it: any) => it?.id === itemId);
    if (!item) {
      return c.json(INCOME_CHANGED_ERROR, 409);
    }
    if (item.category !== 'sponsorship') {
      return c.json({ error: '領収書は協賛金の明細だけ発行できます' }, 400);
    }

    const recipient = String(body?.recipient ?? '').trim();
    if (!recipient) return c.json({ error: '宛名を入力してください' }, 400);
    if (recipient.length > RECEIPT_RECIPIENT_MAX) return c.json({ error: `宛名は${RECEIPT_RECIPIENT_MAX}文字以内で入力してください` }, 400);
    const honorific = String(body?.honorific ?? '');
    if (!RECEIPT_HONORIFICS.includes(honorific)) return c.json({ error: '敬称を選んでください' }, 400);
    const issuedDate = String(body?.issuedDate ?? '');
    if (!isValidIncomeDate(issuedDate)) return c.json({ error: '発行日を正しく入力してください' }, 400);

    const findActive = async () => {
      const { data, error } = await supabase
        .from('income_receipts')
        .select('*')
        .eq('income_id', incomeId)
        .eq('item_id', itemId)
        .is('voided_at', null)
        .maybeSingle();
      if (error) throw error;
      return data;
    };
    const existing = await findActive();
    if (existing) {
      return c.json({ error: `この明細の領収書は発行済みです（${existing.receipt_number}）`, code: 'RECEIPT_EXISTS', receipt: normalizeIncomeReceipt(existing) }, 409);
    }

    // 番号の年度は収入報告の年度 (団体の年度)。年度の無い古い行だけ発行日の暦の年度
    const fiscalYear = receiptFiscalYear(current.fiscal_year, issuedDate);
    const issuerName = user.user_metadata?.name || 'ユーザー';
    // 同時に発行されて番号がぶつかった場合（一意制約違反）は番号を取り直して数回まで再試行する
    for (let attempt = 0; attempt < 5; attempt++) {
      const { seq } = await nextIncomeReceiptSeq(supabase, organizationId, fiscalYear);
      const { data: receipt, error } = await supabase
        .from('income_receipts')
        .insert({
          organization_id: organizationId,
          income_id: incomeId,
          item_id: itemId,
          fiscal_year: fiscalYear,
          seq,
          receipt_number: formatReceiptNumber(fiscalYear, seq),
          recipient,
          honorific,
          amount: Number(item.amount),
          received_date: item.date,
          method: item.method,
          issued_date: issuedDate,
          issued_by: user.id,
          issued_by_name: issuerName,
        })
        .select()
        .single();
      if (!error) {
        return c.json({ success: true, receipt: normalizeIncomeReceipt(receipt) });
      }
      if (error.code !== '23505') throw error;
      // 同じ明細が同時に発行された場合は、先に発行された方を返す
      const raced = await findActive();
      if (raced) {
        return c.json({ error: `この明細の領収書は発行済みです（${raced.receipt_number}）`, code: 'RECEIPT_EXISTS', receipt: normalizeIncomeReceipt(raced) }, 409);
      }
    }
    return c.json({ error: '領収書番号の採番が混み合っています。もう一度お試しください' }, 503);
  } catch (error) {
    console.error('Income receipt issue error:', error);
    return c.json({ error: '領収書の発行に失敗しました' }, 500);
  }
});

// 26. POST /accounting/:organizationId/receipts/:receiptId/void — 協賛金領収書の取り消し（会計担当・管理者）
//   番号は欠番として残る（再利用しない）。取り消すと同じ明細から新しい番号で発行し直せる
app.post('/make-server-04680042/accounting/:organizationId/receipts/:receiptId/void', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId, isManager } = auth;
  const receiptId = c.req.param('receiptId');

  if (!isManager) {
    return c.json({ error: '領収書の取り消しは会計担当または管理者のみが行えます' }, 403);
  }
  if (!INCOME_ID_RE.test(receiptId)) {
    return c.json({ error: '領収書が見つかりません' }, 404);
  }

  try {
    const { data: updatedRows, error } = await supabase
      .from('income_receipts')
      .update({ voided_at: new Date().toISOString(), voided_by_name: user.user_metadata?.name || 'ユーザー' })
      .eq('id', receiptId)
      .eq('organization_id', organizationId)
      .is('voided_at', null)
      .select();

    if (error) throw error;
    if (!updatedRows || updatedRows.length === 0) {
      return c.json({ error: '領収書が見つからないか、既に取り消されています' }, 409);
    }

    return c.json({ success: true, receipt: normalizeIncomeReceipt(updatedRows[0]) });
  } catch (error) {
    console.error('Income receipt void error:', error);
    return c.json({ error: '領収書の取り消しに失敗しました' }, 500);
  }
});

// 27. GET /accounting/:organizationId/receipt-settings?fiscalYear=2026 — 次に発行する領収書番号（全メンバー）
app.get('/make-server-04680042/accounting/:organizationId/receipt-settings', async (c) => {
  const auth = await authorizeIncomeRequest(c, false);
  if ('response' in auth) return auth.response;
  const { supabase, organizationId } = auth;

  const fiscalYear = Number(c.req.query('fiscalYear'));
  if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2100) {
    return c.json({ error: '年度の指定が正しくありません' }, 400);
  }

  try {
    const { seq, lastSeq } = await nextIncomeReceiptSeq(supabase, organizationId, fiscalYear);
    return c.json({
      fiscalYear,
      nextSeq: seq,
      nextNumber: formatReceiptNumber(fiscalYear, seq),
      lastNumber: lastSeq > 0 ? formatReceiptNumber(fiscalYear, lastSeq) : null,
    });
  } catch (error) {
    console.error('Income receipt settings fetch error:', error);
    return c.json({ error: '領収書番号の取得に失敗しました' }, 500);
  }
});

// 28. PUT /accounting/:organizationId/receipt-settings — 次に発行する領収書番号の変更（会計担当・管理者）
//   body: { fiscalYear, nextSeq }。アプリで発行済みの番号以下には戻せない
app.put('/make-server-04680042/accounting/:organizationId/receipt-settings', async (c) => {
  const auth = await authorizeIncomeRequest(c, true);
  if ('response' in auth) return auth.response;
  const { supabase, user, organizationId, isManager } = auth;

  if (!isManager) {
    return c.json({ error: '領収書番号の変更は会計担当または管理者のみが行えます' }, 403);
  }

  try {
    const body = await c.req.json().catch(() => null);
    const fiscalYear = Number(body?.fiscalYear);
    const nextSeq = Number(body?.nextSeq);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2100) {
      return c.json({ error: '年度の指定が正しくありません' }, 400);
    }
    if (!Number.isInteger(nextSeq) || nextSeq < 1 || nextSeq > 999999) {
      return c.json({ error: '番号は1以上の整数で入力してください' }, 400);
    }

    const { lastSeq } = await nextIncomeReceiptSeq(supabase, organizationId, fiscalYear);
    if (nextSeq <= lastSeq) {
      return c.json({ error: `${formatReceiptNumber(fiscalYear, lastSeq)} までアプリで発行済みのため、それより大きい番号を指定してください` }, 400);
    }

    const { error } = await supabase
      .from('income_receipt_settings')
      .upsert({
        organization_id: organizationId,
        fiscal_year: fiscalYear,
        next_seq: nextSeq,
        updated_by_name: user.user_metadata?.name || 'ユーザー',
        updated_at: new Date().toISOString(),
      }, { onConflict: 'organization_id,fiscal_year' });
    if (error) throw error;

    return c.json({
      success: true,
      fiscalYear,
      nextSeq,
      nextNumber: formatReceiptNumber(fiscalYear, nextSeq),
      lastNumber: lastSeq > 0 ? formatReceiptNumber(fiscalYear, lastSeq) : null,
    });
  } catch (error) {
    console.error('Income receipt settings update error:', error);
    return c.json({ error: '領収書番号の変更に失敗しました' }, 500);
  }
});

// ============================================================
// 日程調整（調整さん風）API
// schedule_polls / schedule_poll_responses
//   - 公開リンク(public_token)で団体外の人も名前を入れて回答できる
//   - ログイン中の人の回答は user_id で紐づけ、1人1回答にする (047 の一意索引)
//   - deadline(締切)を過ぎた日程調整は回答を受け付けない
//   - target_user_ids(回答してほしいメンバー)には作成・追加のときに通知し、未回答を一覧にできる
// ============================================================

const SCHEDULE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEDULE_LIMITS = {
  title: 100,
  description: 2000,
  candidates: 60,
  candidateLabel: 80,
  name: 50,
  comment: 500,
  targets: 500,
  responsesPerPoll: 500,
};
const SCHEDULE_REMIND_INTERVAL_MS = 60 * 60 * 1000; // 再通知は1時間に1回まで
const SCHEDULE_MARKS = new Set(['maru', 'sankaku', 'batsu']);
const SCHEDULE_POLL_COLUMNS = 'id, organization_id, title, description, candidates, public_token, status, deadline, target_user_ids, reminded_at, created_by, created_by_name, created_at, updated_at';

const scheduleServiceClient = () => createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
);

// 締切を過ぎていないか、締め切られていないか
function isSchedulePollOpen(poll: { status: string; deadline?: string | null }): boolean {
  if (poll.status !== 'active') return false;
  if (poll.deadline && new Date(poll.deadline).getTime() <= Date.now()) return false;
  return true;
}

// 候補の正規化。id / label / sortKey に加え、日付(YYYY-MM-DD)と開始・終了時刻(HH:MM)を持てる。
// 返り値が文字列ならエラー。
function normalizeScheduleCandidates(input: unknown): any[] | string {
  if (!Array.isArray(input)) return '候補日時を1つ以上追加してください';
  if (input.length === 0) return '候補日時を1つ以上追加してください';
  if (input.length > SCHEDULE_LIMITS.candidates) return `候補日時は${SCHEDULE_LIMITS.candidates}件までです`;
  const seen = new Set<string>();
  const out: any[] = [];
  for (let i = 0; i < input.length; i++) {
    const cd: any = input[i] || {};
    const id = (cd.id || `c-${i}`).toString().slice(0, 60);
    if (seen.has(id)) return '候補日時が重複しています';
    seen.add(id);
    const label = (cd.label || '').toString().trim().slice(0, SCHEDULE_LIMITS.candidateLabel);
    if (!label) return '候補日時の表示が空です';
    const date = typeof cd.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cd.date) ? cd.date : '';
    const start = typeof cd.start === 'string' && /^\d{2}:\d{2}$/.test(cd.start) ? cd.start : '';
    const end = typeof cd.end === 'string' && /^\d{2}:\d{2}$/.test(cd.end) ? cd.end : '';
    out.push({ id, label, sortKey: (cd.sortKey || '').toString().slice(0, 80), ...(date ? { date } : {}), ...(start ? { start } : {}), ...(end ? { end } : {}) });
  }
  return out;
}

// 締切の正規化: null / '' なら締切なし。それ以外は日時として読めるものだけ。
function normalizeScheduleDeadline(input: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (input === null || input === undefined || input === '') return { ok: true, value: null };
  const d = new Date(String(input));
  if (Number.isNaN(d.getTime())) return { ok: false, error: '締切日の形式が正しくありません' };
  return { ok: true, value: d.toISOString() };
}

// 回答してほしいメンバー: 重複を除き、この団体のメンバーだけ残す
async function filterScheduleTargets(supabase: any, organizationId: string, input: unknown): Promise<string[] | string> {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return '回答してほしいメンバーの形式が正しくありません';
  const ids = Array.from(new Set(input.map((v) => String(v)).filter((v) => SCHEDULE_UUID_RE.test(v))));
  if (ids.length > SCHEDULE_LIMITS.targets) return `回答してほしいメンバーは${SCHEDULE_LIMITS.targets}人までです`;
  if (ids.length === 0) return [];
  const rows = await selectRowsIn(supabase, 'organization_members', 'user_id', 'user_id', ids, (q: any) => q.eq('organization_id', organizationId));
  const valid = new Set(rows.map((r: any) => r.user_id));
  return ids.filter((id) => valid.has(id));
}

async function getScheduleMembership(supabase: any, userId: string, organizationId: string) {
  const { data } = await supabase
    .from('organization_members').select('role')
    .eq('user_id', userId).eq('organization_id', organizationId).maybeSingle();
  return data as { role: string } | null;
}

const isScheduleManagerRole = (role?: string | null) => role === 'admin' || role === 'attendance_manager';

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
  // 団体を抜けた作成者は管理できない
  const membership = await getScheduleMembership(supabase, user.id, poll.organization_id);
  if (!membership) return false;
  if (poll.created_by === user.id) return true;
  return isScheduleManagerRole(membership.role);
}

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

const scheduleUserName = (user: any) => (user?.user_metadata?.name || user?.email || '').toString().slice(0, SCHEDULE_LIMITS.name);

// 回答依頼の通知 (作成者自身には送らない。通知設定 schedule_poll は createNotification 側で判定)
async function notifySchedulePollTargets(
  supabase: any, poll: { id: string; organization_id: string; title: string }, userIds: string[],
  sender: { id: string; name: string }, kind: 'new' | 'remind',
) {
  const targets = userIds.filter((id) => id !== sender.id);
  const title = kind === 'remind' ? `日程調整の回答をお願いします: ${poll.title}` : `日程調整: ${poll.title}`;
  const message = kind === 'remind'
    ? `${sender.name}さんから、まだ回答していない日程調整のお知らせです`
    : `${sender.name}さんから日程調整の回答依頼が届きました`;
  for (let i = 0; i < targets.length; i += 10) {
    await Promise.all(targets.slice(i, i + 10).map((uid) =>
      createNotification(supabase, uid, poll.organization_id, 'schedule_poll', title, message, sender.id, sender.name, poll.id, `schedulePoll:${poll.id}`)
        .catch((e: any) => console.error('Schedule poll notify error:', e))
    ));
  }
}

// 回答の読み込み（1000件超でも漏らさないようページング）
async function loadSchedulePollResponses(supabase: any, pollId: string): Promise<any[]> {
  const responses: any[] = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data: rows, error } = await supabase
      .from('schedule_poll_responses')
      .select('id, user_id, respondent_name, comment, marks, created_at, updated_at')
      .eq('poll_id', pollId)
      .order('created_at', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`回答の取得に失敗しました: ${error.message}`);
    const list = rows || [];
    responses.push(...list);
    if (list.length < pageSize) break;
    from += pageSize;
  }
  return responses;
}

// 作成（団体メンバー）
app.post("/make-server-04680042/organizations/:organizationId/schedule-polls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized: トークンが必要です' }, 401);

    const body = await c.req.json();
    const title = (body.title || '').toString().trim();
    const description = (body.description || '').toString();
    if (!title) return c.json({ error: 'タイトルを入力してください' }, 400);
    if (title.length > SCHEDULE_LIMITS.title) return c.json({ error: `タイトルは${SCHEDULE_LIMITS.title}文字までです` }, 400);
    if (description.length > SCHEDULE_LIMITS.description) return c.json({ error: `説明は${SCHEDULE_LIMITS.description}文字までです` }, 400);
    const candidates = normalizeScheduleCandidates(body.candidates);
    if (typeof candidates === 'string') return c.json({ error: candidates }, 400);
    const deadline = normalizeScheduleDeadline(body.deadline);
    if (!deadline.ok) return c.json({ error: deadline.error }, 400);
    if (deadline.value && new Date(deadline.value).getTime() <= Date.now()) return c.json({ error: '締切日は今より後にしてください' }, 400);

    const supabase = scheduleServiceClient();
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
    const membership = await getScheduleMembership(supabase, user.id, organizationId);
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const targets = await filterScheduleTargets(supabase, organizationId, body.targetUserIds);
    if (typeof targets === 'string') return c.json({ error: targets }, 400);

    const senderName = scheduleUserName(user);
    const { data: poll, error: insErr } = await supabase
      .from('schedule_polls')
      .insert({
        organization_id: organizationId,
        title,
        description,
        candidates,
        deadline: deadline.value,
        target_user_ids: targets,
        created_by: user.id,
        created_by_name: senderName,
      })
      .select(SCHEDULE_POLL_COLUMNS)
      .single();
    if (insErr) {
      console.error('Create schedule poll error:', insErr);
      return c.json({ error: '日程調整の作成に失敗しました' }, 500);
    }
    await notifySchedulePollTargets(supabase, poll, targets, { id: user.id, name: senderName || 'メンバー' }, 'new');
    return c.json({ success: true, poll: { ...poll, isOwner: true, responseCount: 0, isOpen: isSchedulePollOpen(poll) } });
  } catch (error) {
    console.error('Create schedule poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 一覧（団体メンバー）。回答数・自分が回答したか・回答を頼まれているか付き
app.get("/make-server-04680042/organizations/:organizationId/schedule-polls", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);

    const supabase = scheduleServiceClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const membership = await getScheduleMembership(supabase, user.id, organizationId);
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: polls, error: fetchErr } = await supabase
      .from('schedule_polls')
      .select(SCHEDULE_POLL_COLUMNS)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });
    if (fetchErr) {
      console.error('List schedule polls error:', fetchErr);
      return c.json({ error: '一覧の取得に失敗しました' }, 500);
    }

    // 回答数と、メンバーの回答(紐づけ)をまとめて取得
    const responseRows = await selectRowsIn(
      supabase, 'schedule_poll_responses', 'poll_id, user_id', 'poll_id', (polls || []).map((p: any) => p.id),
    );
    const countByPoll = new Map<string, number>();
    const answeredByPoll = new Map<string, Set<string>>();
    for (const row of responseRows) {
      countByPoll.set(row.poll_id, (countByPoll.get(row.poll_id) || 0) + 1);
      if (row.user_id) {
        if (!answeredByPoll.has(row.poll_id)) answeredByPoll.set(row.poll_id, new Set());
        answeredByPoll.get(row.poll_id)!.add(row.user_id);
      }
    }
    const isManager = isScheduleManagerRole(membership.role);
    const list = (polls || []).map((p: any) => {
      const answered = answeredByPoll.get(p.id) || new Set<string>();
      const targets: string[] = p.target_user_ids || [];
      return {
        ...p,
        responseCount: countByPoll.get(p.id) || 0,
        isOwner: p.created_by === user.id,
        isOpen: isSchedulePollOpen(p),
        myResponded: answered.has(user.id),
        isTarget: targets.includes(user.id),
        unansweredCount: targets.filter((id) => !answered.has(id)).length,
      };
    });

    return c.json({ success: true, polls: list, isAdmin: isManager });
  } catch (error) {
    console.error('List schedule polls error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 公開取得（認証不要）: 公開トークンで本体＋回答を返す
// ログイン中なら各回答に isMine、作成者/管理者なら viewerCanManage を付ける。
// 団体のメンバーが見ているときだけ、回答と紐づいたメンバーID・回答してほしいメンバーを返す
// (団体外の人には部員の ID を渡さない)。edit_token は返さない。
app.get("/make-server-04680042/schedule-polls/by-token/:token", async (c) => {
  try {
    const token = c.req.param('token');
    if (!token) return c.json({ valid: false, error: 'トークンが必要です' }, 400);
    // UUID でないトークン（リンクが途中で切れた等）は DB に投げると 22P02 で 500 になるため先に弾く
    if (!SCHEDULE_UUID_RE.test(token)) return c.json({ valid: false, error: '無効なリンクです' }, 404);

    const supabase = scheduleServiceClient();
    const { data: poll, error: pollErr } = await supabase
      .from('schedule_polls')
      .select(SCHEDULE_POLL_COLUMNS)
      .eq('public_token', token)
      .maybeSingle();
    if (pollErr) {
      console.error('Get poll by token error:', pollErr);
      return c.json({ valid: false, error: '取得に失敗しました' }, 500);
    }
    if (!poll) return c.json({ valid: false, error: '無効なリンクです' }, 404);

    const viewer = await getOptionalPollUser(c, supabase);
    const viewerMembership = viewer ? await getScheduleMembership(supabase, viewer.id, poll.organization_id) : null;
    const viewerCanManage = !!viewerMembership && (poll.created_by === viewer.id || isScheduleManagerRole(viewerMembership.role));

    // 団体名
    let organizationName = '';
    const { data: om } = await supabase
      .from('organization_members').select('organization_name')
      .eq('organization_id', poll.organization_id).limit(1).maybeSingle();
    if (om) organizationName = om.organization_name || '';

    const responses = await loadSchedulePollResponses(supabase, poll.id);
    const isMember = !!viewerMembership;

    return c.json({
      valid: true,
      poll: {
        id: poll.id,
        title: poll.title,
        description: poll.description,
        candidates: poll.candidates || [],
        status: poll.status,
        deadline: poll.deadline,
        isOpen: isSchedulePollOpen(poll),
        createdBy: isMember ? poll.created_by : undefined,
        createdByName: poll.created_by_name || '',
        organizationId: isMember ? poll.organization_id : undefined,
        organizationName,
        targetUserIds: isMember ? (poll.target_user_ids || []) : [],
        remindedAt: isMember ? poll.reminded_at : null,
        updatedAt: poll.updated_at,
      },
      viewerCanManage,
      // ログイン中の人には、その人の名前を返す (回答フォームの名前に使う)
      viewer: viewer ? { name: scheduleUserName(viewer), isMember } : null,
      responses: responses.map((r: any) => ({
        id: r.id,
        name: r.respondent_name,
        comment: r.comment || '',
        marks: r.marks || {},
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        isMine: !!(viewer && r.user_id && r.user_id === viewer.id),
        isMember: !!r.user_id,
        userId: isMember ? (r.user_id || null) : undefined,
      })),
    });
  } catch (error) {
    console.error('Get poll by token error:', error);
    return c.json({ valid: false, error: '日程調整の取得に失敗しました' }, 500);
  }
});

// 回答の登録/更新（認証不要）
// - ログイン中で asSelf (既定) の回答は、その人の回答として紐づける。既に回答があればそれを更新する (1人1回答)。
// - asSelf=false は「別の人の分を代わりに入力する」回答で、紐づけない。
// - 編集: responseId + editToken の一致、またはログインユーザー一致が必要。
app.post("/make-server-04680042/schedule-polls/by-token/:token/respond", async (c) => {
  try {
    const token = c.req.param('token');
    const body = await c.req.json();
    const comment = (body.comment || '').toString().trim();
    const rawMarks = (body.marks && typeof body.marks === 'object' && !Array.isArray(body.marks)) ? body.marks : {};
    const responseId = body.responseId ? body.responseId.toString() : null;
    const editToken = body.editToken ? body.editToken.toString() : null;
    const asSelf = body.asSelf !== false;
    if (!token) return c.json({ error: 'トークンが必要です' }, 400);
    if (!SCHEDULE_UUID_RE.test(token)) return c.json({ error: '無効なリンクです' }, 404);
    if (comment.length > SCHEDULE_LIMITS.comment) return c.json({ error: `コメントは${SCHEDULE_LIMITS.comment}文字までです` }, 400);

    const supabase = scheduleServiceClient();
    const { data: poll } = await supabase
      .from('schedule_polls').select('id, status, deadline, candidates').eq('public_token', token).maybeSingle();
    if (!poll) return c.json({ error: '無効なリンクです' }, 404);
    if (!isSchedulePollOpen(poll)) return c.json({ error: 'この日程調整は締め切られています' }, 400);

    // 今ある候補の ○△× だけを受け付ける
    const candidateIds = new Set((poll.candidates || []).map((cd: any) => String(cd.id)));
    const marks: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMarks)) {
      if (candidateIds.has(k) && SCHEDULE_MARKS.has(String(v))) marks[k] = String(v);
    }

    const viewer = await getOptionalPollUser(c, supabase);
    const linkSelf = !!viewer && asSelf;
    // 紐づける回答の名前は、ログイン中の人の名前を使う (別の名前で本人の回答を作れないように)
    const name = (linkSelf ? (scheduleUserName(viewer) || (body.name || '').toString().trim()) : (body.name || '').toString().trim()).slice(0, SCHEDULE_LIMITS.name);
    if (!name) return c.json({ error: '名前を入力してください' }, 400);

    // 自分の回答が既にあるか (1人1回答)
    let mineRow: any = null;
    if (linkSelf) {
      const { data } = await supabase
        .from('schedule_poll_responses').select('id, user_id, edit_token')
        .eq('poll_id', poll.id).eq('user_id', viewer.id).maybeSingle();
      mineRow = data || null;
    }

    let targetId: string | null = responseId;
    if (targetId) {
      if (!SCHEDULE_UUID_RE.test(targetId)) return c.json({ error: '対象の回答が見つかりません' }, 404);
      const { data: existing, error: exErr } = await supabase
        .from('schedule_poll_responses')
        .select('id, user_id, edit_token')
        .eq('id', targetId).eq('poll_id', poll.id)
        .maybeSingle();
      if (exErr) { console.error('Find response error:', exErr); return c.json({ error: '回答の更新に失敗しました' }, 500); }
      if (!existing) return c.json({ error: '対象の回答が見つかりません' }, 404);
      if (!isOwnScheduleResponse(existing, editToken, viewer)) {
        return c.json({ error: '自分の回答のみ編集できます' }, 403);
      }
      const patch: Record<string, any> = { respondent_name: name, comment, marks, updated_at: new Date().toISOString() };
      // 公開リンクで回答した後にログインして編集した場合は、本人の回答がまだ無ければ紐づける
      if (linkSelf && !existing.user_id && !mineRow) patch.user_id = viewer.id;
      // 紐づいていない回答 (代わりに入力した分) は、名前を入力どおりにする
      if (!existing.user_id && !patch.user_id) patch.respondent_name = ((body.name || '').toString().trim() || name).slice(0, SCHEDULE_LIMITS.name);
      const { data: updated, error: upErr } = await supabase
        .from('schedule_poll_responses')
        .update(patch)
        .eq('id', targetId).eq('poll_id', poll.id)
        .select('id, edit_token').maybeSingle();
      if (upErr) { console.error('Update response error:', upErr); return c.json({ error: '回答の更新に失敗しました' }, 500); }
      if (!updated) return c.json({ error: '対象の回答が見つかりません' }, 404);
      return c.json({ success: true, responseId: updated.id, editToken: updated.edit_token });
    }

    if (mineRow) {
      // 既に本人の回答がある: 新しく作らずに上書きする
      const { data: updated, error: upErr } = await supabase
        .from('schedule_poll_responses')
        .update({ respondent_name: name, comment, marks, updated_at: new Date().toISOString() })
        .eq('id', mineRow.id).eq('poll_id', poll.id)
        .select('id, edit_token').maybeSingle();
      if (upErr || !updated) { console.error('Update own response error:', upErr); return c.json({ error: '回答の更新に失敗しました' }, 500); }
      return c.json({ success: true, responseId: updated.id, editToken: updated.edit_token });
    }

    const { count } = await supabase
      .from('schedule_poll_responses').select('id', { count: 'exact', head: true }).eq('poll_id', poll.id);
    if ((count || 0) >= SCHEDULE_LIMITS.responsesPerPoll) {
      return c.json({ error: `回答は${SCHEDULE_LIMITS.responsesPerPoll}件までです` }, 400);
    }

    const { data: created, error: insErr } = await supabase
      .from('schedule_poll_responses')
      .insert({ poll_id: poll.id, user_id: linkSelf ? viewer.id : null, respondent_name: name, comment, marks })
      .select('id, edit_token').single();
    if (insErr) {
      // 同時に2回送ったなどで一意索引に当たったときは、本人の回答を上書きする
      if (insErr.code === '23505' && linkSelf) {
        const { data: again } = await supabase
          .from('schedule_poll_responses')
          .update({ respondent_name: name, comment, marks, updated_at: new Date().toISOString() })
          .eq('poll_id', poll.id).eq('user_id', viewer.id)
          .select('id, edit_token').maybeSingle();
        if (again) return c.json({ success: true, responseId: again.id, editToken: again.edit_token });
      }
      console.error('Insert response error:', insErr);
      return c.json({ error: '回答の送信に失敗しました' }, 500);
    }
    return c.json({ success: true, responseId: created.id, editToken: created.edit_token });
  } catch (error) {
    console.error('Respond schedule poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 回答の削除（認証不要）
// 本人（editToken 一致 or ログインユーザー一致）、または日程調整の作成者/団体管理者のみ削除できる。
// 締め切り後は作成者/管理者のみ削除できる（回答者が集計結果を後から変えられないようにする）。
// editToken は X-Edit-Token ヘッダーで受け取る (URL に載せるとアクセスログに残るため)。
// 古い画面がキャッシュに残っている間は、クエリ ?editToken=... も受け付ける。
app.delete("/make-server-04680042/schedule-polls/by-token/:token/responses/:responseId", async (c) => {
  try {
    const token = c.req.param('token');
    const responseId = c.req.param('responseId');
    const editToken = (c.req.header('X-Edit-Token') || c.req.query('editToken') || '').toString() || null;
    if (!SCHEDULE_UUID_RE.test(token || '')) return c.json({ error: '無効なリンクです' }, 404);
    const supabase = scheduleServiceClient();
    const { data: poll } = await supabase
      .from('schedule_polls').select('id, organization_id, created_by, status, deadline').eq('public_token', token).maybeSingle();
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
    const closed = !isSchedulePollOpen(poll);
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

// 回答とメンバーの紐づけ（作成者・管理者）: 公開リンクから名前で答えた人を、団体のメンバーにつなぐ。
// userId: null で紐づけを外す。
app.patch("/make-server-04680042/schedule-polls/by-token/:token/responses/:responseId/member", async (c) => {
  try {
    const token = c.req.param('token');
    const responseId = c.req.param('responseId');
    if (!SCHEDULE_UUID_RE.test(token || '') || !SCHEDULE_UUID_RE.test(responseId || '')) return c.json({ error: '対象の回答が見つかりません' }, 404);
    const body = await c.req.json();
    const userId = body.userId ? String(body.userId) : null;
    if (userId && !SCHEDULE_UUID_RE.test(userId)) return c.json({ error: 'メンバーが見つかりません' }, 400);

    const supabase = scheduleServiceClient();
    const { data: poll } = await supabase
      .from('schedule_polls').select('id, organization_id, created_by').eq('public_token', token).maybeSingle();
    if (!poll) return c.json({ error: '無効なリンクです' }, 404);
    const viewer = await getOptionalPollUser(c, supabase);
    if (!(await canManageSchedulePoll(supabase, poll, viewer))) return c.json({ error: '作成者または管理者のみ操作できます' }, 403);

    if (userId) {
      const member = await getScheduleMembership(supabase, userId, poll.organization_id);
      if (!member) return c.json({ error: 'この団体のメンバーではありません' }, 400);
      const { data: dup } = await supabase
        .from('schedule_poll_responses').select('id').eq('poll_id', poll.id).eq('user_id', userId).maybeSingle();
      if (dup && dup.id !== responseId) return c.json({ error: 'このメンバーの回答は既にあります' }, 409);
    }
    const { data: updated, error: upErr } = await supabase
      .from('schedule_poll_responses')
      .update({ user_id: userId })
      .eq('id', responseId).eq('poll_id', poll.id)
      .select('id').maybeSingle();
    if (upErr) {
      if (upErr.code === '23505') return c.json({ error: 'このメンバーの回答は既にあります' }, 409);
      console.error('Link response error:', upErr);
      return c.json({ error: '紐づけに失敗しました' }, 500);
    }
    if (!updated) return c.json({ error: '対象の回答が見つかりません' }, 404);
    return c.json({ success: true });
  } catch (error) {
    console.error('Link response error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 変更（作成者または管理者）: 締切/再開、タイトル・説明・候補・締切日・回答してほしいメンバー
app.patch("/make-server-04680042/organizations/:organizationId/schedule-polls/:pollId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const pollId = c.req.param('pollId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!SCHEDULE_UUID_RE.test(pollId || '')) return c.json({ error: '日程調整が見つかりません' }, 404);
    const body = await c.req.json();

    const supabase = scheduleServiceClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const membership = await getScheduleMembership(supabase, user.id, organizationId);
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: poll } = await supabase
      .from('schedule_polls').select(SCHEDULE_POLL_COLUMNS)
      .eq('id', pollId).eq('organization_id', organizationId).maybeSingle();
    if (!poll) return c.json({ error: '日程調整が見つかりません' }, 404);
    if (poll.created_by !== user.id && !isScheduleManagerRole(membership.role)) {
      return c.json({ error: '作成者または管理者のみ操作できます' }, 403);
    }

    const patch: Record<string, any> = { updated_at: new Date().toISOString() };
    if (body.status !== undefined) patch.status = body.status === 'closed' ? 'closed' : 'active';
    if (body.title !== undefined) {
      const title = (body.title || '').toString().trim();
      if (!title) return c.json({ error: 'タイトルを入力してください' }, 400);
      if (title.length > SCHEDULE_LIMITS.title) return c.json({ error: `タイトルは${SCHEDULE_LIMITS.title}文字までです` }, 400);
      patch.title = title;
    }
    if (body.description !== undefined) {
      const description = (body.description || '').toString();
      if (description.length > SCHEDULE_LIMITS.description) return c.json({ error: `説明は${SCHEDULE_LIMITS.description}文字までです` }, 400);
      patch.description = description;
    }
    if (body.candidates !== undefined) {
      const candidates = normalizeScheduleCandidates(body.candidates);
      if (typeof candidates === 'string') return c.json({ error: candidates }, 400);
      patch.candidates = candidates;
    }
    if (body.deadline !== undefined) {
      const deadline = normalizeScheduleDeadline(body.deadline);
      if (!deadline.ok) return c.json({ error: deadline.error }, 400);
      patch.deadline = deadline.value;
    }
    let newTargets: string[] = [];
    if (body.targetUserIds !== undefined) {
      const targets = await filterScheduleTargets(supabase, organizationId, body.targetUserIds);
      if (typeof targets === 'string') return c.json({ error: targets }, 400);
      const before = new Set<string>(poll.target_user_ids || []);
      newTargets = targets.filter((id) => !before.has(id));
      patch.target_user_ids = targets;
    }

    const next = { ...poll, ...patch };
    // 受付中に戻すのに締切日が過ぎたままのときは、締切日を変えてもらう
    if (patch.status === 'active' && next.deadline && new Date(next.deadline).getTime() <= Date.now()) {
      return c.json({ error: '締切日を過ぎています。締切日を変えるか、締切日をなしにしてください' }, 400);
    }

    const { data: updated, error: upErr } = await supabase
      .from('schedule_polls')
      .update(patch)
      .eq('id', pollId).eq('organization_id', organizationId)
      .select(SCHEDULE_POLL_COLUMNS).maybeSingle();
    if (upErr) { console.error('Update poll error:', upErr); return c.json({ error: '更新に失敗しました' }, 500); }
    if (!updated) return c.json({ error: '日程調整が見つかりません' }, 404);

    // 新しく選ばれた人に回答依頼を送る (受付中のときだけ)
    if (newTargets.length > 0 && isSchedulePollOpen(updated)) {
      await notifySchedulePollTargets(supabase, updated, newTargets, { id: user.id, name: scheduleUserName(user) || 'メンバー' }, 'new');
    }
    return c.json({ success: true, status: updated.status, poll: { ...updated, isOpen: isSchedulePollOpen(updated) } });
  } catch (error) {
    console.error('Update poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 未回答の人へ再通知（作成者または管理者）。1時間に1回まで
app.post("/make-server-04680042/organizations/:organizationId/schedule-polls/:pollId/remind", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const pollId = c.req.param('pollId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!SCHEDULE_UUID_RE.test(pollId || '')) return c.json({ error: '日程調整が見つかりません' }, 404);

    const supabase = scheduleServiceClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const membership = await getScheduleMembership(supabase, user.id, organizationId);
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: poll } = await supabase
      .from('schedule_polls').select(SCHEDULE_POLL_COLUMNS)
      .eq('id', pollId).eq('organization_id', organizationId).maybeSingle();
    if (!poll) return c.json({ error: '日程調整が見つかりません' }, 404);
    if (poll.created_by !== user.id && !isScheduleManagerRole(membership.role)) {
      return c.json({ error: '作成者または管理者のみ操作できます' }, 403);
    }
    if (!isSchedulePollOpen(poll)) return c.json({ error: '締め切られた日程調整には通知できません' }, 400);
    if (poll.reminded_at && Date.now() - new Date(poll.reminded_at).getTime() < SCHEDULE_REMIND_INTERVAL_MS) {
      return c.json({ error: 'お知らせは1時間に1回まで送れます。少し時間をおいてください' }, 429);
    }

    const { data: rows } = await supabase
      .from('schedule_poll_responses').select('user_id').eq('poll_id', poll.id).not('user_id', 'is', null);
    const answered = new Set((rows || []).map((r: any) => r.user_id));
    // 団体を抜けた人には送らない
    const stillMembers = await filterScheduleTargets(supabase, organizationId, poll.target_user_ids || []);
    if (typeof stillMembers === 'string') return c.json({ error: stillMembers }, 400);
    const unanswered = stillMembers.filter((id) => !answered.has(id) && id !== user.id);
    if (unanswered.length === 0) return c.json({ error: '未回答の人はいません' }, 400);

    const now = new Date().toISOString();
    await supabase.from('schedule_polls').update({ reminded_at: now }).eq('id', poll.id);
    await notifySchedulePollTargets(supabase, poll, unanswered, { id: user.id, name: scheduleUserName(user) || 'メンバー' }, 'remind');
    return c.json({ success: true, count: unanswered.length, remindedAt: now });
  } catch (error) {
    console.error('Remind poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// 削除: 作成者または管理者 (回答は外部キーの ON DELETE CASCADE で一緒に消える)
app.delete("/make-server-04680042/organizations/:organizationId/schedule-polls/:pollId", async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    const organizationId = c.req.param('organizationId');
    const pollId = c.req.param('pollId');
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    if (!SCHEDULE_UUID_RE.test(pollId || '')) return c.json({ error: '日程調整が見つかりません' }, 404);

    const supabase = scheduleServiceClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const membership = await getScheduleMembership(supabase, user.id, organizationId);
    if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

    const { data: poll } = await supabase
      .from('schedule_polls').select('id, created_by')
      .eq('id', pollId).eq('organization_id', organizationId).maybeSingle();
    if (!poll) return c.json({ error: '日程調整が見つかりません' }, 404);
    if (poll.created_by !== user.id && !isScheduleManagerRole(membership.role)) {
      return c.json({ error: '作成者または管理者のみ削除できます' }, 403);
    }

    const { error: delErr } = await supabase.from('schedule_polls').delete().eq('id', pollId);
    if (delErr) { console.error('Delete poll error:', delErr); return c.json({ error: '削除に失敗しました' }, 500); }
    return c.json({ success: true });
  } catch (error) {
    console.error('Delete poll error:', error);
    return c.json({ error: `エラー: ${error.message}` }, 500);
  }
});

// =====================================================
// LINE 連携 (migration 056)
// =====================================================
// アプリ全体で 1 つの LINE 公式アカウント (Messaging API) を使い、連携した本人の LINE にお知らせを送る。
//  - 連携: アプリで 6 桁の確認コードを出し、本人が LINE で公式アカウントに送る → Webhook で照合して結びつける。
//    返事は reply (送信数に数えない) で返す。
//  - 予定のリマインド: pg_cron が 10 分ごとに /line/cron を呼ぶ。予定の参加者のうち連携済みの人にだけ送る。
//  - 議事録: 作成者か管理者・書記が「LINEで知らせる」を押すと、選んだ送り先の連携済みの人に送る。
// Secret: LINE_CHANNEL_ACCESS_TOKEN (長期のチャネルアクセストークン)、LINE_CHANNEL_SECRET (チャネルシークレット)。
// 未登録の間は、画面には「準備中」と出し、cron は何もしない。

const lineEnv = () => ({
  token: Deno.env.get('LINE_CHANNEL_ACCESS_TOKEN') ?? '',
  secret: Deno.env.get('LINE_CHANNEL_SECRET') ?? '',
});
const lineConfigured = () => { const e = lineEnv(); return !!e.token && !!e.secret; };

async function lineApi(path: string, init: { method?: string; body?: unknown; retryKey?: string } = {}): Promise<{ ok: boolean; status: number; data: any }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${lineEnv().token}` };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.retryKey) headers['X-Line-Retry-Key'] = init.retryKey;
  try {
    const res = await fetch(`https://api.line.me${path}`, {
      method: init.method || 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) console.error(`[LINE] ${init.method || 'GET'} ${path} -> ${res.status}`, typeof data === 'object' ? data?.message : '');
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    console.error(`[LINE] ${path} error:`, e);
    return { ok: false, status: 0, data: null };
  }
}

// 公式アカウントの ID (@xxxx)。友だち追加とメッセージ画面のリンクに使う。起動中は使い回す
let _lineBotInfo: { basicId: string; displayName: string; at: number } | null = null;
async function getLineBotInfo(): Promise<{ basicId: string; displayName: string } | null> {
  if (!lineConfigured()) return null;
  if (_lineBotInfo && Date.now() - _lineBotInfo.at < 6 * 60 * 60 * 1000) return _lineBotInfo;
  const r = await lineApi('/v2/bot/info');
  if (!r.ok || !r.data?.basicId) return null;
  _lineBotInfo = { basicId: String(r.data.basicId), displayName: String(r.data.displayName || ''), at: Date.now() };
  return _lineBotInfo;
}
const lineFriendUrl = (basicId: string) => `https://line.me/R/ti/p/${encodeURIComponent(basicId)}`;
const lineMessageUrl = (basicId: string, text: string) => `https://line.me/R/oaMessage/${encodeURIComponent(basicId)}/?${encodeURIComponent(text)}`;

async function lineReply(replyToken: string, text: string) {
  if (!replyToken) return;
  await lineApi('/v2/bot/message/reply', { method: 'POST', body: { replyToken, messages: [{ type: 'text', text }] } });
}

// 複数人へ同じ文を送る (500 人ずつ)。送れた LINE ユーザー ID を返す
// text の代わりに吹き出しの配列 (5 つまで) も渡せる。1 回の送信は吹き出しの数によらず 1 人 1 通と数えられる
async function lineMulticast(lineUserIds: string[], text: string | any[]): Promise<Set<string>> {
  const messages = typeof text === 'string' ? [{ type: 'text', text }] : text.slice(0, 5);
  const sent = new Set<string>();
  for (let i = 0; i < lineUserIds.length; i += 500) {
    const chunk = lineUserIds.slice(i, i + 500);
    const r = await lineApi('/v2/bot/message/multicast', {
      method: 'POST',
      body: { to: chunk, messages },
      retryKey: crypto.randomUUID(),
    });
    if (r.ok) chunk.forEach((id) => sent.add(id));
  }
  return sent;
}

// 送る前に記録を取り (同じ人へ二重に送らないため。cron が重なっても片方だけが送る)、送れなかった分は記録を消す
async function lineDeliver(
  supabase: any,
  kind: 'remind_day' | 'remind_hour' | 'minute' | 'notify' | 'task_due',
  refKey: string,
  organizationId: string,
  sentBy: string | null,
  targets: Array<{ user_id: string; line_user_id: string }>,
  text: string | any[],
): Promise<number> {
  if (targets.length === 0) return 0;
  const { data: claimed, error } = await supabase
    .from('line_deliveries')
    .upsert(
      targets.map((t) => ({ kind, ref_key: refKey, user_id: t.user_id, organization_id: organizationId, sent_by: sentBy })),
      { onConflict: 'kind,ref_key,user_id', ignoreDuplicates: true },
    )
    .select('user_id');
  if (error) { console.error('[LINE] delivery claim error:', error); return 0; }
  const claimedIds = new Set((claimed || []).map((r: any) => r.user_id));
  const toSend = targets.filter((t) => claimedIds.has(t.user_id));
  if (toSend.length === 0) return 0;
  const sent = await lineMulticast(toSend.map((t) => t.line_user_id), text);
  const failed = toSend.filter((t) => !sent.has(t.line_user_id)).map((t) => t.user_id);
  if (failed.length > 0) {
    await supabase.from('line_deliveries').delete().eq('kind', kind).eq('ref_key', refKey).in('user_id', failed);
  }
  return toSend.length - failed.length;
}

async function lineOrgName(supabase: any, organizationId: string): Promise<string> {
  const { data } = await supabase.from('organization_members').select('organization_name')
    .eq('organization_id', organizationId).limit(1).maybeSingle();
  return data?.organization_name || '';
}

async function lineAuthUser(c: any): Promise<any | null> {
  const accessToken = c.req.header('Authorization')?.split(' ')[1];
  if (!accessToken) return null;
  const supabase = createClient();
  const { data: { user }, error } = await supabase.auth.getUser(accessToken);
  return error || !user ? null : user;
}

const LINE_PREF_KEYS = ['remind_day_before', 'remind_hour_before', 'minutes_enabled', 'approvals_enabled', 'join_requests_enabled', 'tasks_enabled'] as const;
const LINE_PREF_COLUMNS = LINE_PREF_KEYS.join(', ');

// アプリ内通知と同時に LINE でも送る (createNotification から呼ぶ)
async function lineSendNotification(
  supabase: any, userId: string, organizationId: string, type: string, title: string, message: string,
  relatedId?: string, link?: string,
) {
  const pref = lineNotifyPrefFor(type);
  if (!pref || !lineConfigured()) return;
  const { data: l, error } = await supabase.from('line_links').select(`line_user_id, active, ${pref}`).eq('user_id', userId).maybeSingle();
  if (error || !l || !l.active || !l[pref]) return;
  const orgName = await lineOrgName(supabase, organizationId);
  await lineDeliver(supabase, 'notify', `${type}:${relatedId || ''}:${crypto.randomUUID()}`, organizationId, null,
    [{ user_id: userId, line_user_id: l.line_user_id }],
    buildNotifyText(title, message, orgName, lineOpenUrl(lineNotifyLink(type, relatedId, link), organizationId)));
}

// 担当している案件のタスクの期限が明日なら、前日の 20 時ごろに 1 人 1 通にまとめて送る (cron から)
async function lineSendTaskDue(supabase: any, nowMs: number): Promise<number> {
  if (!isTaskDueWindow(nowMs)) return 0;
  const due = addDays(jstDate(nowMs), 1);
  const { data: tasks, error } = await supabase.from('project_tasks')
    .select('id, project_id, title, due_date').eq('due_date', due).eq('completed', false).limit(2000);
  if (error) throw error;
  if (!tasks || tasks.length === 0) return 0;
  const projects = await selectRowsIn(supabase, 'projects', 'id, title, organization_id, status', 'id', [...new Set<string>(tasks.map((t: any) => t.project_id))]);
  const projectById = new Map(projects.filter((p: any) => p.status !== 'completed').map((p: any) => [p.id, p]));
  const liveTasks = tasks.filter((t: any) => projectById.has(t.project_id));
  if (liveTasks.length === 0) return 0;
  const assignees = await selectRowsIn(supabase, 'task_assignees', 'task_id, user_id', 'task_id', liveTasks.map((t: any) => t.id));
  const links = await selectRowsIn(supabase, 'line_links', 'user_id, line_user_id', 'user_id', [...new Set<string>(assignees.map((a: any) => a.user_id))],
    (q: any) => q.eq('active', true).eq('tasks_enabled', true));
  if (links.length === 0) return 0;
  const linkByUser = new Map(links.map((l: any) => [l.user_id, l]));
  const memberships = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', [...linkByUser.keys()]);
  const member = new Set(memberships.map((m: any) => `${m.user_id}|${m.organization_id}`));
  const taskById = new Map(liveTasks.map((t: any) => [t.id, t]));
  const byUser = new Map<string, any[]>();
  for (const a of assignees) {
    const t: any = taskById.get(a.task_id);
    const p: any = t && projectById.get(t.project_id);
    if (!t || !p || !linkByUser.has(a.user_id) || !member.has(`${a.user_id}|${p.organization_id}`)) continue;
    if (!byUser.has(a.user_id)) byUser.set(a.user_id, []);
    byUser.get(a.user_id)!.push({ task: t, project: p });
  }
  const orgNames = new Map<string, string>();
  let sent = 0;
  for (const [userId, items] of byUser) {
    // 送る前に記録を取る (cron が重なっても二重に送らない)
    const { data: claimed, error: claimErr } = await supabase.from('line_deliveries')
      .upsert(items.map((it) => ({ kind: 'task_due', ref_key: `${it.task.id}|${due}`, user_id: userId, organization_id: it.project.organization_id, sent_by: null })),
        { onConflict: 'kind,ref_key,user_id', ignoreDuplicates: true })
      .select('ref_key');
    if (claimErr) { console.error('[LINE] task due claim error:', claimErr); continue; }
    const claimedKeys = new Set((claimed || []).map((r: any) => r.ref_key));
    const toSend = items.filter((it) => claimedKeys.has(`${it.task.id}|${due}`));
    if (toSend.length === 0) continue;
    const multiOrg = new Set(toSend.map((it) => it.project.organization_id)).size > 1;
    const list: DueTask[] = [];
    for (const it of toSend) {
      const orgId = it.project.organization_id;
      if (multiOrg && !orgNames.has(orgId)) orgNames.set(orgId, await lineOrgName(supabase, orgId));
      list.push({ title: it.task.title, projectTitle: it.project.title, orgName: multiOrg ? orgNames.get(orgId) : undefined });
    }
    const ok = await lineMulticast([linkByUser.get(userId).line_user_id], buildTaskDueText(due, list, lineOpenUrl(toSend.length === 1 ? `task:${toSend[0].task.id}` : 'projects', multiOrg ? null : toSend[0].project.organization_id)));
    if (ok.size === 0) {
      await supabase.from('line_deliveries').delete().eq('kind', 'task_due').eq('user_id', userId).in('ref_key', toSend.map((it) => `${it.task.id}|${due}`));
    } else sent += 1;
  }
  return sent;
}

// 自分の連携の状態
app.get('/make-server-04680042/line/status', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const configured = lineConfigured();
    const info = configured ? await getLineBotInfo() : null;
    // 列名を組み立てて選ぶので、型の推論は使わない
    const { data: link }: { data: any } = await (supabase as any).from('line_links')
      .select(`active, linked_at, ${LINE_PREF_COLUMNS}`)
      .eq('user_id', user.id).maybeSingle();
    return c.json({
      success: true,
      configured: configured && !!info,
      botName: info?.displayName || '',
      friendUrl: info ? lineFriendUrl(info.basicId) : null,
      linked: !!link,
      active: link ? !!link.active : false,
      linkedAt: link?.linked_at || null,
      preferences: {
        remind_day_before: link ? !!link.remind_day_before : true,
        remind_hour_before: link ? !!link.remind_hour_before : false,
        minutes_enabled: link ? !!link.minutes_enabled : true,
        approvals_enabled: link ? link.approvals_enabled !== false : true,
        join_requests_enabled: link ? link.join_requests_enabled !== false : true,
        tasks_enabled: link ? link.tasks_enabled !== false : true,
      },
    });
  } catch (error) {
    console.error('LINE status error:', error);
    return c.json({ error: 'LINE連携の状態を取得できませんでした' }, 500);
  }
});

// 連携の確認コードを出す (10 分有効。出し直すと前のコードは使えなくなる)
app.post('/make-server-04680042/line/link-code', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const info = await getLineBotInfo();
    if (!info) return c.json({ error: 'LINE連携はまだ準備中です' }, 503);
    const supabase = createClient();
    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS).toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
      const code = String(n).padStart(6, '0');
      const { error } = await supabase.from('line_link_codes')
        .upsert({ user_id: user.id, code, expires_at: expiresAt, created_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (!error) {
        return c.json({
          success: true,
          code,
          expiresAt,
          friendUrl: lineFriendUrl(info.basicId),
          messageUrl: lineMessageUrl(info.basicId, `連携コード ${code}`),
        });
      }
      if (error.code !== '23505') { console.error('LINE link code error:', error); break; }
    }
    return c.json({ error: '確認コードを作れませんでした。もう一度お試しください' }, 500);
  } catch (error) {
    console.error('LINE link code error:', error);
    return c.json({ error: '確認コードを作れませんでした' }, 500);
  }
});

// 連携を解除する
app.delete('/make-server-04680042/line/link', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    await supabase.from('line_link_codes').delete().eq('user_id', user.id);
    const { error } = await supabase.from('line_links').delete().eq('user_id', user.id);
    if (error) throw error;
    return c.json({ success: true });
  } catch (error) {
    console.error('LINE unlink error:', error);
    return c.json({ error: '連携を解除できませんでした' }, 500);
  }
});

// 送る種類の設定
app.put('/make-server-04680042/line/preferences', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    for (const k of LINE_PREF_KEYS) if (typeof body?.[k] === 'boolean') patch[k] = body[k];
    const supabase = createClient();
    const { data, error } = await supabase.from('line_links').update(patch).eq('user_id', user.id)
      .select(LINE_PREF_COLUMNS).maybeSingle();
    if (error) throw error;
    if (!data) return c.json({ error: 'LINEと連携していません' }, 404);
    return c.json({ success: true, preferences: data });
  } catch (error) {
    console.error('LINE preferences error:', error);
    return c.json({ error: '設定を保存できませんでした' }, 500);
  }
});

// ---- LINE のトークでの操作 (返事はすべて reply なので送信数に数えない) ----
const LINE_EVENT_DRAFT_TTL_MS = 30 * 60 * 1000;

async function lineReplyMessages(replyToken: string, messages: any[]) {
  if (!replyToken || messages.length === 0) return;
  await lineApi('/v2/bot/message/reply', { method: 'POST', body: { replyToken, messages: messages.slice(0, 5) } });
}

// 連携しているアプリのユーザー (ブロック中は除く)
async function lineLinkedUserId(supabase: any, lineUserId: string): Promise<string | null> {
  const { data } = await supabase.from('line_links').select('user_id').eq('line_user_id', lineUserId).eq('active', true).maybeSingle();
  return data?.user_id || null;
}

async function lineUserOrgs(supabase: any, userId: string): Promise<Array<{ id: string; name: string }>> {
  const { data } = await supabase.from('organization_members').select('organization_id, organization_name, joined_at')
    .eq('user_id', userId).order('joined_at', { ascending: true });
  return (data || []).filter((m: any) => m.organization_id).map((m: any) => ({ id: m.organization_id, name: m.organization_name || '' }));
}

// 予定の一覧。カレンダーの購読 (calendar-feed) と同じく、入っている団体の予定のうち見てよいものだけ
async function lineListEvents(supabase: any, userId: string, from: string, to: string): Promise<ListedEvent[]> {
  const orgs = await lineUserOrgs(supabase, userId);
  if (orgs.length === 0) return [];
  const orgName = new Map(orgs.map((o) => [o.id, o.name]));
  const { data, error } = await eventsInRange(
    supabase.from('events')
      .select('id, organization_id, title, event_date, end_date, start_time, end_time, location, created_by, participants_only')
      .in('organization_id', orgs.map((o) => o.id)),
    from, to,
  ).order('event_date', { ascending: true }).order('start_time', { ascending: true }).limit(200);
  if (error) throw error;
  const events = data || [];
  const joined = await selectRowsIn(supabase, 'event_participants', 'event_id', 'event_id', events.map((e: any) => e.id),
    (q: any) => q.eq('user_id', userId));
  const joinedIds = new Set<string>((joined || []).map((r: any) => r.event_id));
  const me = new Set([userId]);
  return events
    .filter((ev: any) => isFeedEventVisible(ev, userId, joinedIds.has(ev.id) ? me : undefined, false))
    .map((ev: any) => ({
      title: ev.title, event_date: ev.event_date, end_date: ev.end_date, start_time: ev.start_time, end_time: ev.end_time,
      location: ev.location, orgName: orgs.length > 1 ? orgName.get(ev.organization_id) : undefined,
      participant: joinedIds.has(ev.id),
    }));
}

// 回答をお願いされていて、まだ答えていない日程調整
async function lineUnansweredText(supabase: any, userId: string): Promise<string> {
  const orgs = await lineUserOrgs(supabase, userId);
  const orgName = new Map(orgs.map((o) => [o.id, o.name]));
  let polls: any[] = [];
  if (orgs.length > 0) {
    const { data, error } = await supabase.from('schedule_polls')
      .select('id, organization_id, title, status, deadline, public_token')
      .in('organization_id', orgs.map((o) => o.id))
      .contains('target_user_ids', [userId])
      .eq('status', 'active')
      .limit(50);
    if (error) throw error;
    polls = (data || []).filter((p: any) => isSchedulePollOpen(p));
  }
  if (polls.length > 0) {
    const answered = await selectRowsIn(supabase, 'schedule_poll_responses', 'poll_id', 'poll_id', polls.map((p) => p.id),
      (q: any) => q.eq('user_id', userId));
    const done = new Set((answered || []).map((r: any) => r.poll_id));
    polls = polls.filter((p) => !done.has(p.id));
  }
  const lines = ['【未回答のもの】'];
  if (polls.length === 0) {
    lines.push('', '回答をお願いされている日程調整はありません。');
  } else {
    lines.push('', '■ 日程調整');
    for (const p of polls.slice(0, 20)) {
      const dl = p.deadline ? `(締切 ${formatJpDate(jstDate(new Date(p.deadline).getTime()))})` : '';
      const org = orgs.length > 1 && orgName.get(p.organization_id) ? ` / ${clip(orgName.get(p.organization_id), 20)}` : '';
      lines.push(`・${clip(p.title, 50)}${dl}${org}`, `  ${lineAppUrl(`s/${p.public_token}`)}`);
    }
  }
  lines.push('', 'アンケートは、届いたリンクから回答してください。');
  return clip(lines.join('\n'), 5000);
}

// LINE から予定を登録する。送られた内容は下書きとして 30 分だけ覚え、ボタンが押されたら登録する
async function lineStartEventDraft(supabase: any, replyToken: string, userId: string, lineUserId: string, body: string) {
  const parsed = parseEventInput(body, Date.now());
  if ('error' in parsed) {
    await lineReply(replyToken, `${parsed.error}\n\n例: 予定 12/5 18:00-20:00 練習 @部室`);
    return;
  }
  const orgs = (await lineUserOrgs(supabase, userId)).slice(0, 12);
  if (orgs.length === 0) { await lineReply(replyToken, '団体に参加していないため、予定を登録できません。'); return; }
  const draftId = crypto.randomUUID().replace(/-/g, '');
  await kv.set(`line_event_draft:${draftId}`, { userId, lineUserId, parsed, orgIds: orgs.map((o) => o.id), at: Date.now() });
  const items = orgs.length > 1
    ? orgs.map((o, i) => ({ type: 'action', action: { type: 'postback', label: quickLabel(o.name || '団体'), data: `a=evadd&k=${draftId}&o=${i}`, displayText: `${o.name}に登録` } }))
    : [{ type: 'action', action: { type: 'postback', label: '登録する', data: `a=evadd&k=${draftId}&o=0`, displayText: '登録する' } }];
  items.push({ type: 'action', action: { type: 'postback', label: 'やめる', data: `a=evno&k=${draftId}`, displayText: 'やめる' } });
  await lineReplyMessages(replyToken, [{
    type: 'text',
    text: buildEventConfirmText(parsed, orgs.map((o) => o.name)),
    quickReply: { items },
  }]);
}

async function lineFinishEventDraft(supabase: any, replyToken: string, lineUserId: string, data: Record<string, string>) {
  const key = `line_event_draft:${data.k || ''}`;
  const draft = data.k ? (await kv.get(key)) as any : null;
  if (!draft || draft.lineUserId !== lineUserId || Date.now() - draft.at > LINE_EVENT_DRAFT_TTL_MS) {
    await lineReply(replyToken, 'この内容は有効期限が切れたか、すでに処理されています。もう一度送ってください。');
    return;
  }
  // 二度押しで二重に登録しないよう、先に下書きを消す
  await kv.del(key);
  if (data.a === 'evno') { await lineReply(replyToken, '予定の登録をやめました。'); return; }
  const userId = await lineLinkedUserId(supabase, lineUserId);
  const orgId = draft.orgIds?.[Number(data.o)];
  if (!userId || userId !== draft.userId || !orgId) { await lineReply(replyToken, '予定を登録できませんでした。'); return; }
  const role = await getOrgMemberRole(supabase, userId, orgId);
  if (!role) { await lineReply(replyToken, 'この団体のメンバーではないため、予定を登録できません。'); return; }
  const p = draft.parsed as { date: string; startTime: string; endTime: string; title: string; location: string };
  const fieldError = validateEventFields(p.title, p.date, p.startTime, p.endTime);
  if (fieldError) { await lineReply(replyToken, fieldError); return; }
  const event = await lineCreateEvent(supabase, userId, orgId, p);
  if (!event) {
    await lineReply(replyToken, '予定を登録できませんでした。時間をおいて、再度お試しください。');
    return;
  }
  const orgName = await lineOrgName(supabase, orgId);
  await lineReply(replyToken, [
    '予定を登録しました。',
    '',
    `名前: ${p.title}`,
    `日時: ${formatJpDate(p.date)} ${p.startTime}〜${p.endTime}`,
    ...(p.location ? [`場所: ${p.location}`] : []),
    `団体: ${orgName}`,
    '',
    `アプリで見る: ${lineOpenUrl('calendar')}`,
  ].join('\n'));
}

// LINE からの予定の登録 (トークの下書きと登録フォームで共通)。登録した本人を参加者にする
// (リマインドと「今週の予定」に出るように)
async function lineCreateEvent(supabase: any, userId: string, orgId: string,
  p: { date: string; startTime: string; endTime: string; title: string; location: string },
  groupAttend?: { on: boolean; groupIds: string[] }, everyone = false): Promise<{ id: string } | null> {
  const { data: event, error } = await supabase.from('events').insert({
    organization_id: orgId,
    title: p.title,
    event_date: p.date,
    end_date: null,
    start_time: p.startTime,
    end_time: p.endTime,
    location: p.location || '',
    description: '',
    color: 'bg-blue-500',
    created_by: userId,
    participating_organizations: '',
    participants_only: false,
    line_group_attend: groupAttend?.on === true,
    line_group_ids: groupAttend?.on ? groupAttend.groupIds : [],
  }).select('id').single();
  if (error || !event) {
    console.error('LINE event create error:', error);
    return null;
  }
  // 全員参加なら団体のメンバー全員を参加者にする (アプリと同じく、メンバー全員が参加者の予定を「全員」とみなす)
  let ids = [userId];
  if (everyone) {
    const { data: members, error: memErr } = await supabase.from('organization_members').select('user_id').eq('organization_id', orgId);
    if (memErr) console.error('LINE event members error:', memErr);
    ids = Array.from(new Set([userId, ...(members || []).map((m: any) => String(m.user_id)).filter(Boolean)]));
  }
  const { error: partErr } = await supabase.from('event_participants').insert(ids.map((uid) => ({ event_id: event.id, user_id: uid })));
  if (partErr) console.error('LINE event participant error:', partErr);
  return event;
}

// リマインドに付ける「出席する」ボタン (予定の時間中に押すと、アプリで出席を押したのと同じになる)
function lineAttendButtons(eventId: string) {
  return {
    type: 'template',
    altText: '予定の時間になったら、「出席する」を押すと出席を記録できます。',
    template: {
      type: 'buttons',
      text: '予定の時間になったら、下のボタンで出席を記録できます。',
      actions: [{ type: 'postback', label: '出席する', data: `a=att&e=${eventId}`, displayText: '出席する' }],
    },
  };
}

// 出席を記録する (トークの「出席する」ボタンとグループの出席ボタンで共通)。返事の文を返す
async function lineAttendCore(supabase: any, userId: string, eventId: string): Promise<{ ok: boolean; message: string; title?: string }> {
  if (!UUID_PATTERN.test(eventId || '')) return { ok: false, message: '予定が見つかりませんでした。' };
  const { data: event } = await supabase.from('events')
    .select('id, organization_id, title, event_date, end_date, start_time, end_time').eq('id', eventId).maybeSingle();
  if (!event) return { ok: false, message: 'この予定は削除されたため、出席を記録できません。' };
  const title = clip(event.title, 50);
  // アプリの「出席」と同じ条件: 予定の団体か共有先の団体に入っていて、参加者であること、予定の時間中であること
  const access = await resolveEventAccess(supabase, userId, event.organization_id, eventId);
  const sharedOk = access.ok ? true : await (async () => {
    const orgs = await lineUserOrgs(supabase, userId);
    const { data: shared } = await supabase.from('event_shared_organizations').select('shared_organization_id').eq('event_id', eventId);
    return (shared || []).some((r: any) => orgs.some((o) => o.id === r.shared_organization_id));
  })();
  if (!sharedOk) return { ok: false, title, message: `この団体のメンバーではないため、「${title}」の出席を記録できません。` };
  const { data: part } = await supabase.from('event_participants').select('user_id').eq('event_id', eventId).eq('user_id', userId).maybeSingle();
  if (!part) return { ok: false, title, message: `「${title}」の参加者ではないため、出席を記録できません。` };
  const { start, end } = getEventWindow(event.event_date, event.start_time, event.end_time, event.end_date);
  const now = new Date();
  const fmt = (d: Date) => `${formatJpDate(jstDate(d.getTime()))} ${new Date(d.getTime() + 9 * 3600000).toISOString().slice(11, 16)}`;
  if (now < start) return { ok: false, title, message: `「${title}」はまだ始まっていません。\n出席は ${fmt(start)}〜${fmt(end)} の間に押してください。` };
  if (now > end) return { ok: false, title, message: `「${title}」は終了したため、出席を記録できません。\n記録の修正は、管理者か出席管理担当にご依頼ください。` };
  const { error } = await supabase.from('event_attendance')
    .upsert({ event_id: eventId, user_id: userId, attended_at: now.toISOString() }, { onConflict: 'event_id,user_id' });
  if (error) { console.error('LINE attend error:', error); return { ok: false, title, message: '出席を記録できませんでした。アプリから出席してください。' }; }
  return { ok: true, title, message: `「${title}」の出席を記録しました。` };
}

async function lineAttend(supabase: any, replyToken: string, lineUserId: string, eventId: string) {
  const userId = await lineLinkedUserId(supabase, lineUserId);
  if (!userId) { await lineReply(replyToken, 'KENDAI WORKS との連携が解除されているため、出席を記録できません。'); return; }
  const r = await lineAttendCore(supabase, userId, eventId);
  await lineReply(replyToken, r.message);
}

// 連携済みの人が送った言葉への返事。対応する言葉でなければ false
async function lineHandleCommand(supabase: any, replyToken: string, lineUserId: string, text: string): Promise<boolean> {
  const cmd = parseLineCommand(text);
  if (!cmd) return false;
  const userId = await lineLinkedUserId(supabase, lineUserId);
  if (!userId) {
    await lineReply(replyToken, 'この機能は、KENDAI WORKS と連携すると使えます。\nアプリのメニューの「LINE連携」→「LINEと連携」で表示される6桁の確認コードを、本トークに送信してください。');
    return true;
  }
  if (cmd.kind === 'help') { await lineReply(replyToken, LINE_HELP_TEXT); return true; }
  if (cmd.kind === 'createHelp') {
    // 登録フォーム (LIFF) が使えるときは、フォームを開くボタンを先に出す
    const { liffId } = lineLoginEnv();
    if (lineLoginConfigured() && liffId) {
      await lineReplyMessages(replyToken, [{
        type: 'template',
        altText: '予定の登録フォームを開く',
        template: {
          type: 'buttons',
          text: '下のボタンで予定の登録フォームが開きます。',
          actions: [{ type: 'uri', label: '登録フォームを開く', uri: `https://liff.line.me/${liffId}` }],
        },
      }, { type: 'text', text: `メッセージで登録することもできます。\n\n${LINE_CREATE_HELP_TEXT}` }]);
    } else {
      await lineReply(replyToken, LINE_CREATE_HELP_TEXT);
    }
    return true;
  }
  if (cmd.kind === 'list') {
    const r = listDateRange(cmd.range, Date.now());
    const events = await lineListEvents(supabase, userId, r.from, r.to);
    await lineReply(replyToken, buildEventListText(r.label, r.from, r.to, events));
    return true;
  }
  if (cmd.kind === 'unanswered') { await lineReply(replyToken, await lineUnansweredText(supabase, userId)); return true; }
  await lineStartEventDraft(supabase, replyToken, userId, lineUserId, cmd.body);
  return true;
}

// LINE からの Webhook (友だち追加・ブロック・メッセージ)。署名で LINE からの要求かを確かめる
const LINE_CODE_FAIL_LIMIT = 5; // 1 時間に間違えられる回数 (総当たり対策)

// ===== グループLINE =====
// グループのトークでは、公式アカウントを入れた時の案内、確認コードでの結び付け、呼び出しへの返事 (無料の reply) をする。
// グループに送る議事録の知らせ (push) は、グループの人数分が送信数に数えられる。

async function lineGroupRow(supabase: any, groupId: string): Promise<{ organization_id: string; group_name: string; active: boolean } | null> {
  const { data } = await supabase.from('line_groups').select('organization_id, group_name, active').eq('group_id', groupId).maybeSingle();
  return data || null;
}

// グループの名前と人数 (公式アカウントを除く)。読めなければ空
async function lineGroupInfo(groupId: string): Promise<{ name: string; count: number | null }> {
  const [sum, cnt] = await Promise.all([
    lineApi(`/v2/bot/group/${groupId}/summary`),
    lineApi(`/v2/bot/group/${groupId}/members/count`),
  ]);
  return {
    name: sum.ok && typeof sum.data?.groupName === 'string' ? sum.data.groupName : '',
    count: cnt.ok && Number.isFinite(Number(cnt.data?.count)) ? Number(cnt.data.count) : null,
  };
}

async function lineHandleGroupEvent(supabase: any, ev: any) {
  const groupId: string = ev.source.groupId;
  const now = new Date().toISOString();
  if (ev.type === 'join') {
    const row = await lineGroupRow(supabase, groupId);
    if (row) await supabase.from('line_groups').update({ active: true, updated_at: now }).eq('group_id', groupId);
    await lineReply(ev.replyToken, row ? `${LINE_GROUP_HELP_TEXT}` : LINE_GROUP_JOIN_TEXT);
    return;
  }
  if (ev.type === 'leave') {
    await supabase.from('line_groups').update({ active: false, updated_at: now }).eq('group_id', groupId);
    return;
  }
  if (ev.type !== 'message' || ev.message?.type !== 'text') return;
  const text: string = ev.message.text || '';
  const invoked = parseGroupInvocation(text, ev.message?.mention?.mentionees);
  const row = await lineGroupRow(supabase, groupId);
  // 確認コード: 結び付け前は8桁の数字だけの発言、結び付け後は呼び出しに続けた8桁だけ
  // (結び付け後の普段の会話で、日付などの8桁の数字に反応しないように)
  const code = extractGroupCode(invoked ?? (row ? '' : text));
  if (code) { await lineLinkGroupByCode(supabase, ev.replyToken, groupId, code); return; }
  if (invoked === null) return; // 呼び出されていない発言には何もしない
  if (!row) { await lineReply(ev.replyToken, LINE_GROUP_UNLINKED_TEXT); return; }
  if (!row.active) await supabase.from('line_groups').update({ active: true, updated_at: now }).eq('group_id', groupId);
  if (isGroupEventCommand(invoked)) {
    // 予定の登録フォーム (LIFF) を開くボタンを返す (返信なので送信数に数えない)。フォームはこのグループの団体を選んだ状態で開く
    const { liffId } = lineLoginEnv();
    if (!lineLoginConfigured() || !liffId) { await lineReply(ev.replyToken, '予定の登録フォームは準備中です。'); return; }
    // このボタンで登録できるのは1回だけ (k= で見分ける)。参加登録と間違えて何度も押されないように
    const buttonKey = newLineEventButtonKey();
    await kv.set(lineEventButtonKvKey(buttonKey), { groupId, organizationId: row.organization_id, createdAt: now, used: null });
    await lineReplyMessages(ev.replyToken, [{
      type: 'template',
      altText: '予定の登録フォームを開く',
      template: {
        type: 'buttons',
        text: '下のボタンで予定の登録フォームが開きます。このボタンで登録できるのは1件だけです(参加の登録ではありません)。',
        // g= は開いたグループ。フォームでは、出席ボタンの送り先としてこのグループを初めから選んでおく
        actions: [{ type: 'uri', label: '登録フォームを開く', uri: `https://liff.line.me/${liffId}?o=${encodeURIComponent(row.organization_id)}&g=${encodeURIComponent(groupId)}&k=${buttonKey}` }],
      },
    }]);
    return;
  }
  if (isGroupNoteCommand(invoked)) {
    // ノートを作る・一覧を見るボタンを返す (返信なので送信数に数えない)。どちらも LIFF でこのグループを開く
    const { liffId } = lineLoginEnv();
    if (!lineLoginConfigured() || !liffId) { await lineReply(ev.replyToken, 'ノートは準備中です。'); return; }
    const g = encodeURIComponent(groupId);
    await lineReplyMessages(ev.replyToken, [{
      type: 'template',
      altText: 'ノートを作る・見る',
      template: {
        type: 'buttons',
        text: 'このグループのノートです。作ったノートはグループに知らせが届き、メンバーが見たり回答したりできます。',
        actions: [
          { type: 'uri', label: 'ノートを作る', uri: `https://liff.line.me/${liffId}?a=note-new&g=${g}` },
          { type: 'uri', label: 'ノート一覧', uri: `https://liff.line.me/${liffId}?a=notes&g=${g}` },
        ],
      },
    }]);
    return;
  }
  await lineReply(ev.replyToken, LINE_GROUP_HELP_TEXT);
}

async function lineLinkGroupByCode(supabase: any, replyToken: string, groupId: string, code: string) {
  const failKey = `line_group_code_fail:${groupId}`;
  const fail = (await kv.get(failKey)) as { n: number; at: number } | null;
  const failing = fail && Date.now() - fail.at < 60 * 60 * 1000 ? fail : null;
  if (failing && failing.n >= LINE_CODE_FAIL_LIMIT) {
    await lineReply(replyToken, '確認コードの誤りが続いたため、一時的に受け付けを停止しています。1時間ほど経ってから、アプリで新しい確認コードを出して送ってください。');
    return;
  }
  const { data: row } = await supabase.from('line_group_codes').select('organization_id, created_by, expires_at').eq('code', code).maybeSingle();
  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    await kv.set(failKey, { n: (failing?.n || 0) + 1, at: failing?.at || Date.now() });
    await lineReply(replyToken, 'この確認コードは無効です。確認コードの有効期限は10分間です。アプリで新しい確認コードを出して、もう一度送ってください。');
    return;
  }
  // コードを出した人が今も団体のメンバーであること
  const role = row.created_by ? await getOrgMemberRole(supabase, row.created_by, row.organization_id) : null;
  if (!role) {
    await supabase.from('line_group_codes').delete().eq('organization_id', row.organization_id);
    await lineReply(replyToken, 'この確認コードは使えません。団体のメンバーが、アプリで新しい確認コードを出してください。');
    return;
  }
  const info = await lineGroupInfo(groupId);
  const now = new Date().toISOString();
  const { error } = await supabase.from('line_groups').upsert({
    group_id: groupId, organization_id: row.organization_id, group_name: clip(info.name, 100), active: true,
    linked_by: row.created_by, linked_at: now, updated_at: now,
  }, { onConflict: 'group_id' });
  if (error) {
    console.error('LINE group link error:', error);
    await lineReply(replyToken, '結び付けに失敗しました。時間をおいて、もう一度お試しください。');
    return;
  }
  await supabase.from('line_group_codes').delete().eq('organization_id', row.organization_id);
  await kv.del(failKey);
  const orgName = await lineOrgName(supabase, row.organization_id);
  await lineReply(replyToken, `このグループを「${clip(orgName, 40)}」と結び付けました。\n\n${LINE_GROUP_HELP_TEXT}`);
}

// 団体のメンバー: グループ用の確認コードを出す
app.post('/make-server-04680042/line/groups/:organizationId/code', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient();
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    const expiresAt = new Date(Date.now() + LINE_GROUP_CODE_TTL_MS).toISOString();
    for (let i = 0; i < 5; i++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] % 100000000;
      const code = String(n).padStart(8, '0');
      const { error } = await supabase.from('line_group_codes').upsert(
        { organization_id: organizationId, code, created_by: user.id, expires_at: expiresAt, created_at: new Date().toISOString() },
        { onConflict: 'organization_id' },
      );
      if (!error) return c.json({ success: true, code, expiresAt, configured: lineConfigured() });
      if (error.code !== '23505') { console.error('LINE group code error:', error); break; }
    }
    return c.json({ error: '確認コードを出せませんでした' }, 500);
  } catch (error) {
    console.error('LINE group code error:', error);
    return c.json({ error: '確認コードを出せませんでした' }, 500);
  }
});

// 団体のメンバー: 結び付けたグループの名前 (予定の「LINEグループに出席ボタンを送る」を出すかどうかに使う)
app.get('/make-server-04680042/line/groups/:organizationId/names', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient();
    if (!(await getOrgMemberRole(supabase, user.id, organizationId))) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (!lineConfigured() || !lineLoginConfigured()) return c.json({ success: true, names: [], groups: [] });
    const { data } = await supabase.from('line_groups').select('group_id, group_name')
      .eq('organization_id', organizationId).eq('active', true).order('linked_at', { ascending: true });
    const groups = (data || []).slice(0, 20).map((g: any) => ({ id: g.group_id, name: g.group_name || 'LINEグループ' }));
    return c.json({ success: true, names: groups.map((g: any) => g.name), groups });
  } catch (error) {
    console.error('LINE group names error:', error);
    return c.json({ error: 'グループを読み込めませんでした' }, 500);
  }
});

// 団体のメンバー: 結び付けたグループの一覧 (外せるのは結び付けた本人と管理者)
app.get('/make-server-04680042/line/groups/:organizationId', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient();
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (!role) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    const { data } = await supabase.from('line_groups').select('group_id, group_name, active, linked_at, linked_by')
      .eq('organization_id', organizationId).order('linked_at', { ascending: true });
    const linkers = await fetchProfilesMap(supabase, (data || []).map((g: any) => g.linked_by).filter(Boolean));
    const groups = await Promise.all((data || []).slice(0, 20).map(async (g: any) => {
      const info = g.active && lineConfigured() ? await lineGroupInfo(g.group_id) : { name: '', count: null };
      if (info.name && info.name !== g.group_name) {
        await supabase.from('line_groups').update({ group_name: clip(info.name, 100) }).eq('group_id', g.group_id);
      }
      return {
        id: g.group_id, name: info.name || g.group_name || 'LINEグループ', active: g.active, linkedAt: g.linked_at, members: info.count,
        linkedByName: (g.linked_by && linkers.get(g.linked_by)?.user_metadata?.name) || '',
        canUnlink: role === 'admin' || g.linked_by === user.id,
      };
    }));
    return c.json({ success: true, configured: lineConfigured(), groups });
  } catch (error) {
    console.error('LINE groups error:', error);
    return c.json({ error: 'グループを読み込めませんでした' }, 500);
  }
});

// 結び付けを外す (公式アカウントもグループから退出する)。結び付けた本人と管理者だけ
app.delete('/make-server-04680042/line/groups/:organizationId/:groupId', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const groupId = c.req.param('groupId');
    if (!isLineGroupId(groupId)) return c.json({ error: 'グループが見つかりません' }, 404);
    const supabase = createClient();
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (!role) return c.json({ error: 'この団体のメンバーではありません' }, 403);
    if (role !== 'admin') {
      const { data: g } = await supabase.from('line_groups').select('linked_by').eq('group_id', groupId).eq('organization_id', organizationId).maybeSingle();
      if (!g) return c.json({ error: 'グループが見つかりません' }, 404);
      if (g.linked_by !== user.id) return c.json({ error: '外せるのは、結び付けた人と管理者だけです' }, 403);
    }
    const { data: removed } = await supabase.from('line_groups').delete().eq('group_id', groupId).eq('organization_id', organizationId).select('group_id');
    if (!removed || removed.length === 0) return c.json({ error: 'グループが見つかりません' }, 404);
    if (lineConfigured()) await lineApi(`/v2/bot/group/${groupId}/leave`, { method: 'POST' });
    return c.json({ success: true });
  } catch (error) {
    console.error('LINE group unlink error:', error);
    return c.json({ error: '結び付けを外せませんでした' }, 500);
  }
});
app.post('/make-server-04680042/line/webhook', async (c) => {
  const raw = await c.req.text();
  const { secret } = lineEnv();
  if (!(await verifyLineSignature(raw, c.req.header('x-line-signature'), secret))) {
    return c.json({ error: 'invalid signature' }, 401);
  }
  let payload: any = null;
  try { payload = JSON.parse(raw); } catch { return c.json({ success: true }); }
  const supabase = createClient();
  const guide = '本アカウントでは、確認コード以外のメッセージにはお返事いたしかねます。\n連携をご希望の場合は、KENDAI WORKS のメニューの「LINE連携」→「LINEと連携」で表示される6桁の確認コードを、本トークに送信してください。';
  for (const ev of Array.isArray(payload?.events) ? payload.events : []) {
    try {
      // グループのトーク (公式アカウントはすべての発言を受け取る。呼び出されたときだけ返事をする)
      if (ev?.source?.type === 'group') {
        if (isLineGroupId(ev.source.groupId)) await lineHandleGroupEvent(supabase, ev);
        continue;
      }
      const lineUserId = ev?.source?.type === 'user' ? ev.source.userId : null;
      if (!isLineUserId(lineUserId)) continue;
      if (ev.type === 'unfollow') {
        await supabase.from('line_links').update({ active: false, updated_at: new Date().toISOString() }).eq('line_user_id', lineUserId);
        continue;
      }
      if (ev.type === 'follow') {
        const { data: link } = await supabase.from('line_links').update({ active: true, updated_at: new Date().toISOString() })
          .eq('line_user_id', lineUserId).select('user_id').maybeSingle();
        // 友だち追加時の案内は LINE Official Account Manager の「あいさつメッセージ」で送る (二重にならないよう、ここでは返さない)
        void link;
        continue;
      }
      if (ev.type === 'postback') {
        const data = parsePostbackData(ev.postback?.data);
        if (data.a === 'evadd' || data.a === 'evno') await lineFinishEventDraft(supabase, ev.replyToken, lineUserId, data);
        else if (data.a === 'att') await lineAttend(supabase, ev.replyToken, lineUserId, data.e || '');
        continue;
      }
      if (ev.type !== 'message' || ev.message?.type !== 'text') continue;
      if (await lineHandleCommand(supabase, ev.replyToken, lineUserId, ev.message.text)) continue;
      const code = extractLinkCode(ev.message.text);
      if (!code) {
        const linked = await lineLinkedUserId(supabase, lineUserId);
        await lineReply(ev.replyToken, linked ? `${LINE_HELP_TEXT}

そのほかのご連絡には、お返事いたしかねます。` : guide);
        continue;
      }
      const failKey = `line_code_fail:${lineUserId}`;
      const fail = (await kv.get(failKey)) as { n: number; at: number } | null;
      const failing = fail && Date.now() - fail.at < 60 * 60 * 1000 ? fail : null;
      if (failing && failing.n >= LINE_CODE_FAIL_LIMIT) {
        await lineReply(ev.replyToken, '確認コードの誤りが続いたため、一時的に連携を停止しています。1時間ほど経ってから、アプリで新しい確認コードを発行し、再度送信してください。');
        continue;
      }
      const { data: row } = await supabase.from('line_link_codes').select('user_id, expires_at').eq('code', code).maybeSingle();
      if (!row || new Date(row.expires_at).getTime() < Date.now()) {
        await kv.set(failKey, { n: (failing?.n || 0) + 1, at: failing?.at || Date.now() });
        await lineReply(ev.replyToken, 'この確認コードは無効です。確認コードの有効期限は10分間です。アプリで新しい確認コードを発行し、再度送信してください。');
        continue;
      }
      // 同じ LINE を別のアカウントに結びつけていた場合は、そちらを外してから結びつけ直す
      await supabase.from('line_links').delete().eq('line_user_id', lineUserId).neq('user_id', row.user_id);
      const now = new Date().toISOString();
      const { error: linkErr } = await supabase.from('line_links')
        .upsert({ user_id: row.user_id, line_user_id: lineUserId, active: true, linked_at: now, updated_at: now }, { onConflict: 'user_id' });
      if (linkErr) {
        console.error('LINE link error:', linkErr);
        await lineReply(ev.replyToken, '連携処理に失敗しました。時間をおいて、再度お試しください。');
        continue;
      }
      await supabase.from('line_link_codes').delete().eq('user_id', row.user_id);
      await kv.del(failKey);
      await lineReply(ev.replyToken, 'KENDAI WORKS との連携が完了しました。\n今後、KENDAI WORKS からのお知らせを本トークにて配信します。\n配信内容の変更・連携の解除は、アプリのメニューの「LINE連携」から行えます。');
    } catch (e) {
      console.error('LINE webhook event error:', e);
    }
  }
  return c.json({ success: true });
});

// 予定が始まったら、「LINEグループに出席ボタンを送る」をオンにした予定の団体のグループに出席ボタンを送る。
// ボタンは LIFF を開くだけなので、押してもグループのトークには何も書き込まれない (結果は開いた画面だけに出す)。
async function lineSendGroupAttend(supabase: any, nowMs: number): Promise<number> {
  const { liffId } = lineLoginEnv();
  if (!lineLoginConfigured() || !liffId) return 0;
  const today = jstDate(nowMs);
  const { data: events, error } = await supabase.from('events')
    .select('id, organization_id, title, event_date, end_date, start_time, end_time, location, line_group_ids')
    .eq('line_group_attend', true).eq('event_date', today);
  if (error) throw error;
  const due = (events || []).filter((ev: any) => ev.start_time && isGroupAttendDue(ev, nowMs));
  if (due.length === 0) return 0;
  const orgIds = [...new Set<string>(due.map((ev: any) => String(ev.organization_id)))];
  const groups = await selectRowsIn(supabase, 'line_groups', 'group_id, organization_id', 'organization_id', orgIds, (q: any) => q.eq('active', true));
  let sent = 0;
  for (const ev of due) {
    // 予定で選んだグループだけに送る (選んでいない古い予定は、結び付けたすべてのグループ)
    const chosen: string[] = Array.isArray(ev.line_group_ids) ? ev.line_group_ids : [];
    const targets = groups.filter((g: any) => g.organization_id === ev.organization_id && (chosen.length === 0 || chosen.includes(g.group_id)));
    for (const g of targets) {
      const refKey = reminderRefKey(ev);
      const info = await lineGroupInfo(g.group_id);
      // 二重に送らないよう、先に記録してから送る (失敗したら記録を消して次の回に送り直す)
      const { error: claimErr } = await supabase.from('line_group_deliveries').insert({
        kind: 'attend', ref_key: refKey, group_id: g.group_id, organization_id: ev.organization_id, member_count: info.count ?? 0,
      });
      if (claimErr) continue;
      const text = buildGroupAttendText(ev);
      const r = await lineApi('/v2/bot/message/push', {
        method: 'POST',
        retryKey: crypto.randomUUID(),
        body: {
          to: g.group_id,
          messages: [{
            type: 'template',
            altText: clip(text, 400),
            template: {
              type: 'buttons',
              text,
              actions: [{ type: 'uri', label: '出席する', uri: `https://liff.line.me/${liffId}?a=attend&e=${ev.id}` }],
            },
          }],
        },
      });
      if (r.ok) sent++;
      else await supabase.from('line_group_deliveries').delete().eq('kind', 'attend').eq('ref_key', refKey).eq('group_id', g.group_id);
    }
  }
  return sent;
}

// 予定のリマインド (pg_cron から 10 分ごと)。合言葉は DB の line_cron_keys と照らし合わせる
app.post('/make-server-04680042/line/cron', async (c) => {
  try {
    const key = c.req.header('x-cron-key') || '';
    const supabase = createClient();
    const { data: keyRow } = await supabase.from('line_cron_keys').select('key').eq('id', 1).maybeSingle();
    if (!keyRow?.key || key.length !== keyRow.key.length || key !== keyRow.key) return c.json({ error: 'forbidden' }, 403);
    if (!lineConfigured()) return c.json({ success: true, skipped: 'not configured' });

    const nowMs = Date.now();
    let taskDueSent = 0;
    try { taskDueSent = await lineSendTaskDue(supabase, nowMs); } catch (e) { console.error('LINE task due error:', e); }
    let groupAttendSent = 0;
    try { groupAttendSent = await lineSendGroupAttend(supabase, nowMs); } catch (e) { console.error('LINE group attend error:', e); }
    const { from, to } = reminderDateRange(nowMs);
    const { data: events, error } = await supabase.from('events')
      .select('id, organization_id, title, event_date, end_date, start_time, end_time, location')
      .gte('event_date', from).lte('event_date', to);
    if (error) throw error;
    const due = (events || []).flatMap((ev: any) => dueReminderKinds(ev, nowMs).map((kind) => ({ ev, kind })));
    if (due.length === 0) return c.json({ success: true, sent: 0, taskDueSent, groupAttendSent });

    const eventIds = [...new Set(due.map((d) => d.ev.id))];
    const [parts, shared] = await Promise.all([
      selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', eventIds),
      selectRowsIn(supabase, 'event_shared_organizations', 'event_id, shared_organization_id', 'event_id', eventIds),
    ]);
    const userIds = [...new Set(parts.map((p: any) => p.user_id))];
    const links = await selectRowsIn(supabase, 'line_links', 'user_id, line_user_id, active, remind_day_before, remind_hour_before', 'user_id', userIds,
      (q: any) => q.eq('active', true));
    const linkByUser = new Map(links.map((l: any) => [l.user_id, l]));
    const memberships = await selectRowsIn(supabase, 'organization_members', 'user_id, organization_id', 'user_id', [...linkByUser.keys()]);
    const orgsByUser = new Map<string, Set<string>>();
    for (const m of memberships) {
      if (!orgsByUser.has(m.user_id)) orgsByUser.set(m.user_id, new Set());
      orgsByUser.get(m.user_id)!.add(m.organization_id);
    }
    const orgNames = new Map<string, string>();
    let sent = 0;
    for (const { ev, kind } of due) {
      const allowedOrgs = new Set([ev.organization_id, ...shared.filter((s: any) => s.event_id === ev.id).map((s: any) => s.shared_organization_id)]);
      const targets = parts
        .filter((p: any) => p.event_id === ev.id)
        .map((p: any) => linkByUser.get(p.user_id))
        .filter((l: any) => l && (kind === 'remind_day' ? l.remind_day_before : l.remind_hour_before))
        .filter((l: any) => [...(orgsByUser.get(l.user_id) || [])].some((o) => allowedOrgs.has(o)));
      if (targets.length === 0) continue;
      if (!orgNames.has(ev.organization_id)) orgNames.set(ev.organization_id, await lineOrgName(supabase, ev.organization_id));
      sent += await lineDeliver(supabase, kind, reminderRefKey(ev), ev.organization_id, null, targets, [
        { type: 'text', text: buildReminderText(kind, ev, orgNames.get(ev.organization_id) || '') },
        lineAttendButtons(ev.id),
      ]);
    }
    return c.json({ success: true, sent, taskDueSent, groupAttendSent });
  } catch (error) {
    console.error('LINE cron error:', error);
    return c.json({ error: 'cron failed' }, 500);
  }
});

// 議事録を LINE で知らせる: 送り先の候補と人数
const LINE_MINUTE_SENDER_ROLES = ['admin', 'secretary'];
// 議事録の PDF を開くリンク。LINE ではファイルを送れないので、押すとその場で PDF が開くリンクを送る。
// リンクは「議事録 ID.署名」で、開くたびに短い期限の URL を作って移動する (ログイン不要)。
async function lineMinuteSig(minuteId: string): Promise<string> {
  const keyRaw = new TextEncoder().encode(`line-minute-pdf:${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''}`);
  const key = await crypto.subtle.importKey('raw', keyRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(minuteId)));
  return btoa(String.fromCharCode(...sig.slice(0, 18))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function lineMinutePdfUrl(minute: { id: string; pdf_path?: string | null; external_url?: string | null }): Promise<string | null> {
  if (!minute.pdf_path && !minute.external_url) return null;
  const base = `${Deno.env.get('SUPABASE_URL') ?? ''}/functions/v1/make-server-04680042/line/m`;
  return `${base}/${minute.id}.${await lineMinuteSig(minute.id)}`;
}

app.get('/make-server-04680042/line/m/:token', async (c) => {
  // Supabase の関数のドメインでは HTML を表示できないので、文字だけで返す
  const notFound = () => c.text('この議事録は削除されたか、リンクが正しくありません。', 404);
  try {
    const [minuteId, sig] = (c.req.param('token') || '').split('.');
    if (!UUID_PATTERN.test(minuteId || '') || !sig) return notFound();
    const expected = await lineMinuteSig(minuteId);
    if (sig.length !== expected.length || sig !== expected) return notFound();
    const supabase = createClient();
    const { data: m } = await supabase.from('meeting_minutes').select('pdf_path, external_url').eq('id', minuteId).maybeSingle();
    if (m?.pdf_path) {
      const { data, error } = await supabase.storage.from('meeting-minutes').createSignedUrl(m.pdf_path, 600);
      if (!error && data?.signedUrl) return c.redirect(data.signedUrl, 302);
    }
    if (m?.external_url && /^https:\/\//i.test(m.external_url)) return c.redirect(m.external_url, 302);
    return notFound();
  } catch (error) {
    console.error('LINE minute pdf error:', error);
    return notFound();
  }
});

async function lineMinuteContext(c: any) {
  const user = await lineAuthUser(c);
  if (!user) return { error: c.json({ error: 'Unauthorized' }, 401) };
  const organizationId = c.req.param('organizationId');
  const minuteId = c.req.param('minuteId');
  if (!UUID_PATTERN.test(minuteId || '')) return { error: c.json({ error: '議事録が見つかりません' }, 404) };
  const supabase = createClient();
  const role = await getOrgMemberRole(supabase, user.id, organizationId);
  if (!role) return { error: c.json({ error: 'この団体のメンバーではありません' }, 403) };
  const { data: minute } = await supabase.from('meeting_minutes')
    .select('id, organization_id, title, meeting_date, location, department, today_content, next_actions, announcements, is_external, created_by, pdf_path, external_url')
    .eq('id', minuteId).eq('organization_id', organizationId).maybeSingle();
  if (!minute) return { error: c.json({ error: '議事録が見つかりません' }, 404) };
  if (minute.created_by !== user.id && !LINE_MINUTE_SENDER_ROLES.includes(role)) {
    return { error: c.json({ error: '作成者・管理者・書記だけが送れます' }, 403) };
  }
  const [members, depts, deptRows, eventLinks, delivered] = await Promise.all([
    supabase.from('organization_members').select('user_id').eq('organization_id', organizationId).then((r: any) => r.data || []),
    supabase.from('organization_departments').select('name').eq('organization_id', organizationId).order('created_at').then((r: any) => r.data || []),
    supabase.from('organization_member_departments').select('user_id, department').eq('organization_id', organizationId).then((r: any) => r.data || []),
    supabase.from('event_minute_links').select('event_id').eq('minute_id', minuteId).then((r: any) => r.data || []),
    supabase.from('line_deliveries').select('user_id').eq('kind', 'minute').eq('ref_key', minuteId).then((r: any) => r.data || []),
  ]);
  const memberIds: string[] = members.map((m: any) => m.user_id).filter((id: string) => id !== user.id);
  const lineLinks = await selectRowsIn(supabase, 'line_links', 'user_id, line_user_id', 'user_id', memberIds,
    (q: any) => q.eq('active', true).eq('minutes_enabled', true));
  const linkByUser = new Map(lineLinks.map((l: any) => [l.user_id, l]));
  const deliveredSet = new Set(delivered.map((d: any) => d.user_id));
  const eventIds = eventLinks.map((l: any) => l.event_id);
  const [events, parts] = await Promise.all([
    selectRowsIn(supabase, 'events', 'id, title, event_date', 'id', eventIds),
    selectRowsIn(supabase, 'event_participants', 'event_id, user_id', 'event_id', eventIds),
  ]);
  const summarize = (ids: string[]) => {
    const uniq = [...new Set(ids)].filter((id) => memberIds.includes(id));
    const linked = uniq.filter((id) => linkByUser.has(id));
    const toSend = linked.filter((id) => !deliveredSet.has(id));
    return { members: uniq.length, linked: linked.length, already: linked.length - toSend.length, toSend: toSend.length, ids: toSend };
  };
  const targets: Array<{ key: string; label: string; summary: ReturnType<typeof summarize> }> = [
    { key: 'all', label: '団体の全員', summary: summarize(memberIds) },
    ...depts.map((d: any) => ({
      key: `dept:${d.name}`, label: d.name,
      summary: summarize(deptRows.filter((r: any) => r.department === d.name).map((r: any) => r.user_id)),
    })),
    ...events.map((e: any) => ({
      key: `event:${e.id}`, label: `予定「${e.title}」の参加者`,
      summary: summarize(parts.filter((p: any) => p.event_id === e.id).map((p: any) => p.user_id)),
    })),
  ];
  // 結び付けたグループ (送信数はグループの人数分)。人数を読めないグループは出さない
  const { data: groupRows } = await supabase.from('line_groups').select('group_id, group_name')
    .eq('organization_id', organizationId).eq('active', true).limit(20);
  const { data: groupSent } = await supabase.from('line_group_deliveries').select('group_id').eq('kind', 'minute').eq('ref_key', minuteId);
  const groupSentSet = new Set((groupSent || []).map((g: any) => g.group_id));
  const groups = lineConfigured()
    ? (await Promise.all((groupRows || []).map(async (g: any) => ({ g, info: await lineGroupInfo(g.group_id) }))))
      .filter(({ info }) => info.count !== null)
      .map(({ g, info }) => ({
        key: `group:${g.group_id}`, groupId: g.group_id as string, label: `LINEグループ「${info.name || g.group_name || 'グループ'}」`,
        members: info.count as number, already: groupSentSet.has(g.group_id),
      }))
    : [];
  return { user, supabase, organizationId, minute, targets, linkByUser, groups };
}

app.get('/make-server-04680042/line/minutes/:organizationId/:minuteId/targets', async (c) => {
  try {
    const ctx: any = await lineMinuteContext(c);
    if (ctx.error) return ctx.error;
    return c.json({
      success: true,
      configured: lineConfigured(),
      targets: [
        ...ctx.targets.map((t: any) => ({ key: t.key, label: t.label, members: t.summary.members, linked: t.summary.linked, already: t.summary.already, toSend: t.summary.toSend })),
        // グループ: members はグループの人数 (= 使う送信数)、送り済みなら toSend は 0
        ...ctx.groups.map((g: any) => ({ key: g.key, label: g.label, group: true, members: g.members, linked: g.members, already: g.already ? g.members : 0, toSend: g.already ? 0 : g.members })),
      ],
    });
  } catch (error) {
    console.error('LINE minute targets error:', error);
    return c.json({ error: '送り先を取得できませんでした' }, 500);
  }
});

app.post('/make-server-04680042/line/minutes/:organizationId/:minuteId/send', async (c) => {
  try {
    if (!lineConfigured()) return c.json({ error: 'LINE連携はまだ準備中です' }, 503);
    const ctx: any = await lineMinuteContext(c);
    if (ctx.error) return ctx.error;
    const body = await c.req.json().catch(() => ({}));
    const keys: string[] = Array.isArray(body?.targets) ? body.targets.filter((k: unknown) => typeof k === 'string').slice(0, 50) : [];
    const chosen = ctx.targets.filter((t: any) => keys.includes(t.key));
    const chosenGroups = ctx.groups.filter((g: any) => keys.includes(g.key));
    if (chosen.length === 0 && chosenGroups.length === 0) return c.json({ error: '送り先を選んでください' }, 400);
    if (chosenGroups.length > 0) {
      const senderName = (ctx.user.user_metadata?.name || '').toString();
      const text = buildMinuteText(ctx.minute, await lineOrgName(ctx.supabase, ctx.organizationId), senderName, await lineMinutePdfUrl(ctx.minute));
      let sentGroups = 0;
      let failedGroups = 0;
      for (const g of chosenGroups) {
        // 二重に送らないよう、先に記録してから送る (失敗したら記録を消す)
        const { error: claimErr } = await ctx.supabase.from('line_group_deliveries').insert({
          kind: 'minute', ref_key: ctx.minute.id, group_id: g.groupId, organization_id: ctx.organizationId, member_count: g.members, sent_by: ctx.user.id,
        });
        if (claimErr) continue; // 送り済み
        const r = await lineApi('/v2/bot/message/push', { method: 'POST', body: { to: g.groupId, messages: [{ type: 'text', text }] }, retryKey: crypto.randomUUID() });
        if (r.ok) sentGroups++;
        else {
          failedGroups++;
          await ctx.supabase.from('line_group_deliveries').delete().eq('kind', 'minute').eq('ref_key', ctx.minute.id).eq('group_id', g.groupId);
        }
      }
      return c.json({ success: true, group: true, sent: sentGroups, failed: failedGroups });
    }
    const ids = [...new Set(chosen.flatMap((t: any) => t.summary.ids))] as string[];
    const recipients = ids.map((id) => ctx.linkByUser.get(id)).filter(Boolean);
    if (recipients.length === 0) return c.json({ success: true, sent: 0 });
    const senderName = (ctx.user.user_metadata?.name || '').toString();
    const text = buildMinuteText(ctx.minute, await lineOrgName(ctx.supabase, ctx.organizationId), senderName, await lineMinutePdfUrl(ctx.minute));
    const sent = await lineDeliver(ctx.supabase, 'minute', ctx.minute.id, ctx.organizationId, ctx.user.id, recipients, text);
    return c.json({ success: true, sent, failed: recipients.length - sent });
  } catch (error) {
    console.error('LINE minute send error:', error);
    return c.json({ error: 'LINEで送れませんでした' }, 500);
  }
});

// 送信数 (管理者)。上限と今月の数は公式アカウント全体の値。団体の数はこの団体から送った分
app.get('/make-server-04680042/line/usage/:organizationId', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const organizationId = c.req.param('organizationId');
    const supabase = createClient();
    const role = await getOrgMemberRole(supabase, user.id, organizationId);
    if (role !== 'admin') return c.json({ error: '管理者だけが見られます' }, 403);
    const monthStart = `${jstDate(Date.now()).slice(0, 7)}-01T00:00:00+09:00`;
    const { count } = await supabase.from('line_deliveries').select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId).gte('sent_at', monthStart);
    const { data: memberRows } = await supabase.from('organization_members').select('user_id').eq('organization_id', organizationId);
    const memberIds = (memberRows || []).map((m: any) => m.user_id);
    const linkedRows = await selectRowsIn(supabase, 'line_links', 'user_id', 'user_id', memberIds, (q: any) => q.eq('active', true));
    let quota: number | null = null;
    let used: number | null = null;
    if (lineConfigured()) {
      const [q, u] = await Promise.all([lineApi('/v2/bot/message/quota'), lineApi('/v2/bot/message/quota/consumption')]);
      if (q.ok && q.data?.type === 'limited') quota = Number(q.data.value);
      if (u.ok) used = Number(u.data?.totalUsage ?? 0);
    }
    // グループに送った分 (グループの人数分)
    const { data: groupSent } = await supabase.from('line_group_deliveries').select('member_count')
      .eq('organization_id', organizationId).gte('sent_at', monthStart);
    const groupCount = (groupSent || []).reduce((a: number, r: any) => a + (Number(r.member_count) || 0), 0);
    return c.json({ success: true, configured: lineConfigured(), quota, used, orgSent: (count || 0) + groupCount, members: memberIds.length, linked: linkedRows.length });
  } catch (error) {
    console.error('LINE usage error:', error);
    return c.json({ error: '送信数を取得できませんでした' }, 500);
  }
});

// =====================================================
// LINE でログイン、トーク画面の上に開く予定の登録フォーム (LIFF)
// 「LINEログイン」チャネル (Messaging API と同じプロバイダー) を使う。同じプロバイダーなので、
// ログインで分かる LINE のユーザー ID は、連携 (line_links) に入っている ID と同じになる。
// ログインできるのは LINE 連携を済ませた人だけ (連携はアプリにログインした状態で確認コードを送るので、
// アカウントの持ち主であることは確認済み)。
// Secret: LINE_LOGIN_CHANNEL_ID、LINE_LOGIN_CHANNEL_SECRET、LINE_LIFF_ID。未登録の間はボタンを出さない。
const lineLoginEnv = () => ({
  channelId: Deno.env.get('LINE_LOGIN_CHANNEL_ID') ?? '',
  secret: Deno.env.get('LINE_LOGIN_CHANNEL_SECRET') ?? '',
  liffId: Deno.env.get('LINE_LIFF_ID') ?? '',
});
const lineLoginConfigured = () => { const e = lineLoginEnv(); return !!e.channelId && !!e.secret; };
// LINE の設定に登録したコールバック URL と同じもの (本番だけ)
const LINE_LOGIN_REDIRECT_URI = `${LINE_APP_URL}line-login`;

async function lineOAuthPost(path: string, form: Record<string, string>): Promise<{ ok: boolean; data: any }> {
  try {
    const res = await fetch(`https://api.line.me${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) console.error(`[LINE login] ${path} -> ${res.status}`, data?.error_description || data?.error || '');
    return { ok: res.ok, data };
  } catch (e) {
    console.error(`[LINE login] ${path} error:`, e);
    return { ok: false, data: null };
  }
}

// ID トークンを LINE に確かめてもらい、LINE のユーザー ID を返す (別のチャネル向けや期限切れは null)
async function lineVerifyIdToken(idToken: unknown, nonce?: string): Promise<string | null> {
  const { channelId } = lineLoginEnv();
  if (!channelId || typeof idToken !== 'string' || !idToken || idToken.length > 4096) return null;
  const form: Record<string, string> = { id_token: idToken, client_id: channelId };
  if (nonce) form.nonce = nonce;
  const r = await lineOAuthPost('/oauth2/v2.1/verify', form);
  const sub = r.ok ? r.data?.sub : null;
  return isLineUserId(sub) ? sub : null;
}

// 連携しているアプリのユーザー (ログインとフォームでは、公式アカウントをブロック中でもよい)
async function lineLinkedUserIdAny(supabase: any, lineUserId: string): Promise<string | null> {
  const { data } = await supabase.from('line_links').select('user_id').eq('line_user_id', lineUserId).maybeSingle();
  return data?.user_id || null;
}

app.get('/make-server-04680042/line/login-config', (c) => {
  const e = lineLoginEnv();
  const loginEnabled = lineLoginConfigured();
  return c.json({ loginEnabled, channelId: loginEnabled ? e.channelId : '', liffId: loginEnabled ? e.liffId : '', redirectUri: LINE_LOGIN_REDIRECT_URI });
});

// LINE から戻ってきた code を確かめて、アプリにログインするための使い捨てのトークンを返す
app.post('/make-server-04680042/line/login', async (c) => {
  try {
    if (!lineLoginConfigured()) return c.json({ error: 'LINEでのログインは準備中です' }, 503);
    const body = await c.req.json().catch(() => ({}));
    const code = typeof body?.code === 'string' ? body.code : '';
    const nonce = typeof body?.nonce === 'string' ? body.nonce : '';
    if (!code || code.length > 512 || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || body?.redirectUri !== LINE_LOGIN_REDIRECT_URI) {
      return c.json({ error: 'ログインの情報が正しくありません。もう一度お試しください。' }, 400);
    }
    const e = lineLoginEnv();
    const tok = await lineOAuthPost('/oauth2/v2.1/token', {
      grant_type: 'authorization_code', code, redirect_uri: LINE_LOGIN_REDIRECT_URI, client_id: e.channelId, client_secret: e.secret,
    });
    if (!tok.ok || !tok.data?.id_token) return c.json({ error: 'LINEでのログインを確かめられませんでした。もう一度お試しください。' }, 401);
    const lineUserId = await lineVerifyIdToken(tok.data.id_token, nonce);
    if (!lineUserId) return c.json({ error: 'LINEでのログインを確かめられませんでした。もう一度お試しください。' }, 401);
    const supabase = createClient();
    const userId = await lineLinkedUserIdAny(supabase, lineUserId);
    if (!userId) {
      return c.json({ error: 'このLINEアカウントは、まだKENDAI WORKSと連携されていません。メールアドレスでログインしてから、メニューの「LINE連携」で連携してください。', code: 'not_linked' }, 404);
    }
    const { data: u, error: uErr } = await supabase.auth.admin.getUserById(userId);
    const email = u?.user?.email;
    if (uErr || !email) return c.json({ error: 'アカウントが見つかりませんでした' }, 404);
    // メールは送らず、使い捨てのトークンだけを作る (画面が verifyOtp でログインする)
    const { data: link, error: linkErr } = await supabase.auth.admin.generateLink({ type: 'magiclink', email });
    const tokenHash = link?.properties?.hashed_token;
    if (linkErr || !tokenHash) {
      console.error('LINE login generateLink error:', linkErr);
      return c.json({ error: 'ログインできませんでした。時間をおいて、再度お試しください。' }, 500);
    }
    return c.json({ success: true, tokenHash });
  } catch (error) {
    console.error('LINE login error:', error);
    return c.json({ error: 'ログインできませんでした。時間をおいて、再度お試しください。' }, 500);
  }
});

// iOS アプリの「LINEでログイン」: LINE の SDK が LINE アプリから受け取った ID トークンを確かめて、
// /line/login と同じ使い捨てのトークンを返す (iOS アプリでは LINE の画面からアプリへ戻す仕組みが違うため)
app.post('/make-server-04680042/line/login-idtoken', async (c) => {
  try {
    if (!lineLoginConfigured()) return c.json({ error: 'LINEでのログインは準備中です' }, 503);
    const body = await c.req.json().catch(() => ({}));
    const nonce = typeof body?.nonce === 'string' ? body.nonce : '';
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return c.json({ error: 'ログインの情報が正しくありません。もう一度お試しください。' }, 400);
    const lineUserId = await lineVerifyIdToken(body?.idToken, nonce);
    if (!lineUserId) return c.json({ error: 'LINEでのログインを確かめられませんでした。もう一度お試しください。' }, 401);
    const supabase = createClient();
    const userId = await lineLinkedUserIdAny(supabase, lineUserId);
    if (!userId) {
      return c.json({ error: 'このLINEアカウントは、まだKENDAI WORKSと連携されていません。メールアドレスでログインしてから、メニューの「LINE連携」で連携してください。', code: 'not_linked' }, 404);
    }
    return await magicTokenResponse(c, supabase, userId, 'LINE');
  } catch (error) {
    console.error('LINE login (id token) error:', error);
    return c.json({ error: 'ログインできませんでした。時間をおいて、再度お試しください。' }, 500);
  }
});

// 連携済みのユーザーに、画面が verifyOtp でログインするための使い捨てのトークンを返す (メールは送らない)
async function magicTokenResponse(c: any, supabase: any, userId: string, label: string) {
  const { data: u, error: uErr } = await supabase.auth.admin.getUserById(userId);
  const email = u?.user?.email;
  if (uErr || !email) return c.json({ error: 'アカウントが見つかりませんでした' }, 404);
  const { data: link, error: linkErr } = await supabase.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = link?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    console.error(`${label} login generateLink error:`, linkErr);
    return c.json({ error: 'ログインできませんでした。時間をおいて、再度お試しください。' }, 500);
  }
  return c.json({ success: true, tokenHash });
}

// =====================================================
// Appleでサインイン (iOS アプリだけ)。設定で連携した人だけがログインできる (apple_links、062)
// =====================================================
async function appleIdentityFromBody(body: any) {
  if (!isValidRawNonce(body?.nonce)) return null;
  const r = await verifyAppleIdentityTokenOnline(body?.identityToken, body.nonce);
  if ('reason' in r) {
    console.warn('[apple] identity token rejected:', r.reason);
    return null;
  }
  return r.identity;
}

// 連携の状態
app.get('/make-server-04680042/apple/link', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { data, error } = await supabase.from('apple_links').select('apple_email, linked_at').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    return c.json({ linked: !!data, email: data?.apple_email || null, linkedAt: data?.linked_at || null });
  } catch (error) {
    console.error('Apple link status error:', error);
    return c.json({ error: 'Appleとの連携の状態を読み込めませんでした' }, 500);
  }
});

// 連携する (ログイン中の本人と、アプリで「Appleでサインイン」した Apple ID を結び付ける)
app.post('/make-server-04680042/apple/link', async (c) => {
  try {
    const accessToken = c.req.header('Authorization')?.split(' ')[1];
    if (!accessToken) return c.json({ error: 'Unauthorized' }, 401);
    // 本人の結び付けを変える操作なので、セッションが有効かまで認証サーバーで確かめる
    const { data: { user }, error: authError } = await getAuthUserFresh(accessToken);
    if (authError || !user) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const identity = await appleIdentityFromBody(body);
    if (!identity) return c.json({ error: 'Appleの確認ができませんでした。もう一度お試しください。' }, 400);
    const supabase = createClient();
    const { data: other } = await supabase.from('apple_links').select('user_id').eq('apple_sub', identity.sub).maybeSingle();
    if (other && other.user_id !== user.id) {
      return c.json({ error: 'このApple IDは、別のKENDAI WORKSのアカウントと連携しています。そちらで解除してから、もう一度お試しください。', code: 'linked_elsewhere' }, 409);
    }
    const { error } = await supabase.from('apple_links').upsert(
      { user_id: user.id, apple_sub: identity.sub, apple_email: identity.email, linked_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    );
    if (error) {
      if ((error as any).code === '23505') return c.json({ error: 'このApple IDは、別のKENDAI WORKSのアカウントと連携しています。', code: 'linked_elsewhere' }, 409);
      throw error;
    }
    return c.json({ success: true, linked: true, email: identity.email });
  } catch (error) {
    console.error('Apple link error:', error);
    return c.json({ error: 'Appleと連携できませんでした。時間をおいて、再度お試しください。' }, 500);
  }
});

// 連携を解除する
app.delete('/make-server-04680042/apple/link', async (c) => {
  try {
    const user = await lineAuthUser(c);
    if (!user) return c.json({ error: 'Unauthorized' }, 401);
    const supabase = createClient();
    const { error } = await supabase.from('apple_links').delete().eq('user_id', user.id);
    if (error) throw error;
    return c.json({ success: true });
  } catch (error) {
    console.error('Apple unlink error:', error);
    return c.json({ error: '連携を解除できませんでした' }, 500);
  }
});

// ログイン画面の「Appleでサインイン」
app.post('/make-server-04680042/apple/login', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const identity = await appleIdentityFromBody(body);
    if (!identity) return c.json({ error: 'Appleでのサインインを確かめられませんでした。もう一度お試しください。' }, 401);
    const supabase = createClient();
    const { data, error } = await supabase.from('apple_links').select('user_id').eq('apple_sub', identity.sub).maybeSingle();
    if (error) throw error;
    if (!data?.user_id) {
      return c.json({ error: 'このApple IDは、まだKENDAI WORKSと連携されていません。メールアドレスでログインしてから、設定の「Appleと連携」で連携してください。', code: 'not_linked' }, 404);
    }
    return await magicTokenResponse(c, supabase, data.user_id, 'Apple');
  } catch (error) {
    console.error('Apple login error:', error);
    return c.json({ error: 'サインインできませんでした。時間をおいて、再度お試しください。' }, 500);
  }
});

// グループの「イベント」で返す登録ボタンは1回限り。ボタンごとの鍵を KV に置き、登録したら予定名を書き込む
type LineEventButton = { groupId: string; organizationId: string; createdAt: string;
  used: { title: string; date: string; startTime: string; endTime: string; at: string } | null };
function newLineEventButtonKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function lineEventButtonKvKey(key: string) { return `line_event_button:${key}`; }
function cleanLineEventButtonKey(v: unknown): string {
  return typeof v === 'string' && /^[0-9a-f]{24}$/.test(v) ? v : '';
}
// 使われたボタンなら、登録された予定 (登録の途中なら used は null のまま 'claimed')
async function lineEventButtonState(key: string): Promise<{ exists: boolean; claimed: boolean; used: LineEventButton['used'] }> {
  const [btn, claim] = await Promise.all([
    kv.get(lineEventButtonKvKey(key)) as Promise<LineEventButton | null>,
    kv.get(`line_event_button_used:${key}`),
  ]);
  return { exists: !!btn, claimed: !!claim || !!btn?.used, used: btn?.used || null };
}
// ボタンを使う権利を取る。同時に2人が押しても1人だけが取れるよう、主キーの重複で判定する
async function claimLineEventButton(supabase: any, key: string, userId: string): Promise<boolean> {
  const { error } = await supabase.from('kv_store_04680042')
    .insert({ key: `line_event_button_used:${key}`, value: { userId, at: new Date().toISOString() } });
  if (!error) return true;
  if (error.code !== '23505') console.error('LINE event button claim error:', error);
  return false;
}

// 予定の登録フォーム: 入っている団体の一覧
app.post('/make-server-04680042/line/liff/orgs', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const lineUserId = await lineVerifyIdToken(body?.idToken);
    if (!lineUserId) return c.json({ error: 'LINEの確認ができませんでした。フォームを閉じて、開き直してください。', code: 'token' }, 401);
    const supabase = createClient();
    const userId = await lineLinkedUserIdAny(supabase, lineUserId);
    if (!userId) return c.json({ error: 'このLINEアカウントは、まだKENDAI WORKSと連携されていません。アプリのメニューの「LINE連携」で連携してください。', code: 'not_linked' }, 404);
    // グループの登録ボタンから開いたときは、もう使われていないかを先に見る
    const buttonKey = cleanLineEventButtonKey(body?.buttonKey);
    if (buttonKey) {
      const st = await lineEventButtonState(buttonKey);
      if (!st.exists) return c.json({ error: 'このボタンは使えません。グループでもう一度「@KENDAI WORKS イベント」と送ってください。', code: 'button_missing' }, 404);
      if (st.claimed) return c.json({ success: false, code: 'button_used', used: st.used });
    }
    const organizations = await lineUserOrgs(supabase, userId);
    // 団体ごとの結び付けたLINEグループ (フォームで出席ボタンの送り先を選ぶため)
    const lineGroups: Record<string, Array<{ id: string; name: string }>> = {};
    if (organizations.length > 0 && lineConfigured()) {
      const rows = await selectRowsIn(supabase, 'line_groups', 'group_id, group_name, organization_id, linked_at', 'organization_id',
        organizations.map((o) => o.id), (q: any) => q.eq('active', true));
      rows.sort((a: any, b: any) => String(a.linked_at).localeCompare(String(b.linked_at)));
      for (const g of rows) {
        const list = (lineGroups[g.organization_id] ||= []);
        if (list.length < 20) list.push({ id: g.group_id, name: g.group_name || 'LINEグループ' });
      }
    }
    return c.json({ success: true, organizations, lineGroups });
  } catch (error) {
    console.error('LIFF orgs error:', error);
    return c.json({ error: '団体を読み込めませんでした' }, 500);
  }
});

// 予定の登録フォーム: 登録する
app.post('/make-server-04680042/line/liff/event', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const lineUserId = await lineVerifyIdToken(body?.idToken);
    if (!lineUserId) return c.json({ error: 'LINEの確認ができませんでした。フォームを閉じて、開き直してください。', code: 'token' }, 401);
    const supabase = createClient();
    const userId = await lineLinkedUserIdAny(supabase, lineUserId);
    if (!userId) return c.json({ error: 'このLINEアカウントは、まだKENDAI WORKSと連携されていません。', code: 'not_linked' }, 404);
    const orgId = typeof body?.organizationId === 'string' ? body.organizationId : '';
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    const location = typeof body?.location === 'string' ? body.location.trim() : '';
    const p = { title, date: body?.date, startTime: body?.startTime, endTime: body?.endTime, location };
    if (title.length > 100) return c.json({ error: '名前は100文字までにしてください' }, 400);
    if (location.length > 100) return c.json({ error: '場所は100文字までにしてください' }, 400);
    const fieldError = validateEventFields(p.title, p.date, p.startTime, p.endTime);
    if (fieldError) return c.json({ error: fieldError }, 400);
    const role = orgId ? await getOrgMemberRole(supabase, userId, orgId) : null;
    if (!role) return c.json({ error: 'この団体のメンバーではないため、予定を登録できません' }, 403);
    // 出席ボタンの送り先は、この団体に結び付いているグループだけにする
    let groupAttend: { on: boolean; groupIds: string[] } | undefined;
    const wantedGroups = cleanLineGroupIds(body?.lineGroupIds);
    if (body?.lineGroupAttend === true && wantedGroups.length > 0) {
      const { data: own } = await supabase.from('line_groups').select('group_id')
        .eq('organization_id', orgId).eq('active', true).in('group_id', wantedGroups);
      const ids = (own || []).map((g: any) => String(g.group_id));
      if (ids.length > 0) groupAttend = { on: true, groupIds: ids };
    }
    // グループの登録ボタン (1回限り) から開いたときは、登録の前に使う権利を取る
    const buttonKey = cleanLineEventButtonKey(body?.buttonKey);
    let button: LineEventButton | null = null;
    if (buttonKey) {
      button = (await kv.get(lineEventButtonKvKey(buttonKey))) as LineEventButton | null;
      if (!button) return c.json({ error: 'このボタンは使えません。グループでもう一度「@KENDAI WORKS イベント」と送ってください。', code: 'button_missing' }, 404);
      if (button.used || !(await claimLineEventButton(supabase, buttonKey, userId))) {
        const st = await lineEventButtonState(buttonKey);
        return c.json({ error: 'このボタンはすでに使われました', code: 'button_used', used: st.used }, 409);
      }
    }
    const event = await lineCreateEvent(supabase, userId, orgId, p as { date: string; startTime: string; endTime: string; title: string; location: string }, groupAttend, body?.everyone === true);
    if (!event) {
      // 登録できなかったときは、ボタンをもう一度使えるように戻す
      if (buttonKey) await kv.del(`line_event_button_used:${buttonKey}`).catch(() => {});
      return c.json({ error: '予定を登録できませんでした。時間をおいて、再度お試しください。' }, 500);
    }
    if (buttonKey && button) {
      await kv.set(lineEventButtonKvKey(buttonKey), { ...button,
        used: { title: p.title, date: String(p.date), startTime: String(p.startTime), endTime: String(p.endTime), at: new Date().toISOString() } });
    }
    return c.json({ success: true, eventId: event.id });
  } catch (error) {
    console.error('LIFF event error:', error);
    return c.json({ error: '予定を登録できませんでした。時間をおいて、再度お試しください。' }, 500);
  }
});

// グループの出席ボタンから開くフォーム: 押した人の出席を記録する (結果はその人の画面にだけ出る)
app.post('/make-server-04680042/line/liff/attend', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const lineUserId = await lineVerifyIdToken(body?.idToken);
    if (!lineUserId) return c.json({ error: 'LINEの確認ができませんでした。開き直してください。', code: 'token' }, 401);
    const supabase = createClient();
    const userId = await lineLinkedUserIdAny(supabase, lineUserId);
    if (!userId) {
      return c.json({ error: 'KENDAI WORKS に登録して、メニューの「LINE連携」を済ませると、ここから出席できます。', code: 'not_linked' }, 404);
    }
    const r = await lineAttendCore(supabase, userId, typeof body?.eventId === 'string' ? body.eventId : '');
    return c.json({ success: r.ok, message: r.message, title: r.title || '' }, r.ok ? 200 : 409);
  } catch (error) {
    console.error('LIFF attend error:', error);
    return c.json({ error: '出席を記録できませんでした。アプリから出席してください。' }, 500);
  }
});

// ======================================================================
// LINEグループのノート (LINE のノートと同じく、グループに残しておける投稿。簡単な入力フォームを付けられる)
//  - グループで「@KENDAI WORKS ノート」と送ると、「ノートを作る」「ノート一覧」のボタンを返す (返信なので送信数に数えない)
//  - ノートの作成・閲覧・回答・コメントは LIFF (/liff/note) とアプリ (メニューの「LINE連携」) の両方から行う
//  - 操作の中身は lineNoteOp にまとめ、LIFF は LINE の ID トークン、アプリはログインで本人を確かめる
// ======================================================================
type NoteRow = {
  id: string; organization_id: string; group_id: string; group_name: string; title: string; body: string;
  fields: NoteField[]; responses_public: boolean; created_by: string | null; created_at: string; updated_at: string;
};
const NOTE_COLUMNS = 'id, organization_id, group_id, group_name, title, body, fields, responses_public, created_by, created_at, updated_at';
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_PATTERN.test(v);
class NoteOpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function noteLiffUrl(query: string): string {
  const { liffId } = lineLoginEnv();
  return liffId ? `https://liff.line.me/${liffId}?${query}` : '';
}

async function lineNoteOrgRole(supabase: any, userId: string, organizationId: string): Promise<string> {
  const role = organizationId ? await getOrgMemberRole(supabase, userId, organizationId) : null;
  if (!role) throw new NoteOpError(403, 'この団体のメンバーではないため、ノートを使えません');
  return role;
}

async function lineNoteLoad(supabase: any, userId: string, noteId: unknown): Promise<{ note: NoteRow; role: string }> {
  if (!isUuid(noteId)) throw new NoteOpError(404, 'ノートが見つかりません');
  const { data: note } = await supabase.from('line_notes').select(NOTE_COLUMNS).eq('id', noteId).maybeSingle();
  if (!note) throw new NoteOpError(404, 'ノートが見つかりません。削除された可能性があります。');
  const role = await lineNoteOrgRole(supabase, userId, note.organization_id);
  return { note: { ...note, fields: Array.isArray(note.fields) ? note.fields : [] }, role };
}

// 結び付いているグループと、その団体
async function lineNoteGroup(supabase: any, groupId: unknown): Promise<{ groupId: string; organizationId: string; groupName: string }> {
  if (!isLineGroupId(groupId)) throw new NoteOpError(404, 'LINEグループが見つかりません');
  const { data } = await supabase.from('line_groups').select('organization_id, group_name, active').eq('group_id', groupId).maybeSingle();
  if (!data) throw new NoteOpError(404, 'このLINEグループは、まだ団体と結び付けられていません');
  return { groupId, organizationId: data.organization_id, groupName: data.group_name || 'LINEグループ' };
}

function lineNoteInput(body: any): { title: string; text: string; fields: NoteField[]; responsesPublic: boolean } {
  const title = typeof body?.title === 'string' ? body.title.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const text = typeof body?.body === 'string' ? body.body.replace(/\r\n?/g, '\n').trim() : '';
  if (!title) throw new NoteOpError(400, 'タイトルを入力してください');
  if (title.length > NOTE_TITLE_MAX) throw new NoteOpError(400, `タイトルは${NOTE_TITLE_MAX}文字までにしてください`);
  if (text.length > NOTE_BODY_MAX) throw new NoteOpError(400, `本文は${NOTE_BODY_MAX}文字までにしてください`);
  const { fields, error } = normalizeNoteFields(body?.fields);
  if (error) throw new NoteOpError(400, error);
  return { title, text, fields, responsesPublic: body?.responsesPublic !== false };
}

const profileName = (profiles: Map<string, any>, id: string | null | undefined) =>
  (id && profiles.get(id)?.user_metadata?.name) || (id ? '名前未設定' : '退会したメンバー');

// 一覧 (団体ごと、またはグループごと)。新しい順に100件まで
async function lineNoteList(supabase: any, userId: string, filter: { organizationId?: string; groupId?: string }) {
  let q = supabase.from('line_notes').select('id, organization_id, group_id, group_name, title, fields, created_by, created_at, updated_at')
    .order('created_at', { ascending: false }).limit(100);
  q = filter.groupId ? q.eq('group_id', filter.groupId) : q.eq('organization_id', filter.organizationId);
  const { data, error } = await q;
  if (error) throw error;
  const rows = data || [];
  const ids = rows.map((n: any) => n.id);
  const [responses, comments, profiles, groups] = await Promise.all([
    selectRowsIn(supabase, 'line_note_responses', 'note_id, user_id', 'note_id', ids),
    selectRowsIn(supabase, 'line_note_comments', 'note_id', 'note_id', ids),
    fetchProfilesMap(supabase, rows.map((n: any) => n.created_by)),
    // グループ名は結び付けの表の新しい名前を優先する (外したグループはノートに残した名前)
    selectRowsIn(supabase, 'line_groups', 'group_id, group_name', 'group_id', [...new Set<string>(rows.map((n: any) => n.group_id))]),
  ]);
  const gName = new Map<string, string>(groups.map((g: any) => [g.group_id, g.group_name]));
  return rows.map((n: any) => {
    const rs = responses.filter((r: any) => r.note_id === n.id);
    return {
      id: n.id, title: n.title, groupId: n.group_id, groupName: gName.get(n.group_id) || n.group_name || 'LINEグループ',
      authorName: profileName(profiles, n.created_by), createdAt: n.created_at, updatedAt: n.updated_at,
      hasForm: Array.isArray(n.fields) && n.fields.length > 0,
      responseCount: rs.length, answered: rs.some((r: any) => r.user_id === userId),
      commentCount: comments.filter((x: any) => x.note_id === n.id).length,
    };
  });
}

// 1件の中身。回答は公開のノートなら全員、非公開なら作成者と管理者だけが全員分を見られる
async function lineNoteView(supabase: any, userId: string, note: NoteRow, role: string) {
  const [{ data: responses }, { data: comments }, { data: group }] = await Promise.all([
    supabase.from('line_note_responses').select('user_id, answers, created_at, updated_at').eq('note_id', note.id).order('created_at', { ascending: true }),
    supabase.from('line_note_comments').select('id, user_id, body, created_at').eq('note_id', note.id).order('created_at', { ascending: true }).limit(500),
    supabase.from('line_groups').select('group_name').eq('group_id', note.group_id).maybeSingle(),
  ]);
  const rs = responses || [];
  const cs = comments || [];
  const isOwner = !!note.created_by && note.created_by === userId;
  const canSeeAll = note.responses_public || isOwner || role === 'admin';
  const profiles = await fetchProfilesMap(supabase, [note.created_by, ...cs.map((x: any) => x.user_id), ...(canSeeAll ? rs.map((r: any) => r.user_id) : [])]);
  const mine = rs.find((r: any) => r.user_id === userId);
  return {
    id: note.id, organizationId: note.organization_id, groupId: note.group_id, groupName: group?.group_name || note.group_name || 'LINEグループ',
    title: note.title, body: note.body, fields: note.fields, responsesPublic: note.responses_public,
    authorName: profileName(profiles, note.created_by), createdAt: note.created_at, updatedAt: note.updated_at,
    canEdit: isOwner, canDelete: isOwner || role === 'admin', canSeeAllResponses: canSeeAll,
    responseCount: rs.length,
    counts: canSeeAll ? countNoteChoices(note.fields, rs) : null,
    myAnswers: mine?.answers || null,
    responses: canSeeAll ? rs.map((r: any) => ({ userId: r.user_id, name: profileName(profiles, r.user_id), answers: r.answers || {}, updatedAt: r.updated_at, mine: r.user_id === userId })) : [],
    comments: cs.map((x: any) => ({
      id: x.id, name: profileName(profiles, x.user_id), body: x.body, createdAt: x.created_at, mine: x.user_id === userId,
      canDelete: x.user_id === userId || isOwner || role === 'admin',
    })),
  };
}

// グループに「ノートを投稿しました」を送る (LIFF から本人のトークとして送れなかったときと、アプリで作ったとき)。1つのノートにつき1回
async function lineNoteAnnounce(supabase: any, note: NoteRow, authorName: string): Promise<boolean> {
  const url = noteLiffUrl(`a=note&n=${note.id}`);
  if (!lineConfigured() || !url) return false;
  const { data: g } = await supabase.from('line_groups').select('active').eq('group_id', note.group_id).maybeSingle();
  if (!g?.active) return false;
  const info = await lineGroupInfo(note.group_id);
  const { error: claimErr } = await supabase.from('line_group_deliveries').insert({
    kind: 'note', ref_key: note.id, group_id: note.group_id, organization_id: note.organization_id, member_count: info.count ?? 0, sent_by: note.created_by,
  });
  if (claimErr) return false; // 送り済み
  const text = buildNoteAnnounceText(authorName, note.title, note.fields.length > 0);
  const r = await lineApi('/v2/bot/message/push', {
    method: 'POST',
    retryKey: crypto.randomUUID(),
    body: {
      to: note.group_id,
      messages: [{ type: 'template', altText: clip(text, 400), template: { type: 'buttons', text, actions: [{ type: 'uri', label: note.fields.length > 0 ? 'ノートを開いて回答' : 'ノートを開く', uri: url }] } }],
    },
  });
  if (!r.ok) await supabase.from('line_group_deliveries').delete().eq('kind', 'note').eq('ref_key', note.id).eq('group_id', note.group_id);
  return r.ok;
}

async function lineNoteOp(supabase: any, userId: string, body: any): Promise<any> {
  const op = typeof body?.op === 'string' ? body.op : '';
  switch (op) {
    // 団体のノート一覧 (アプリ) / グループのノート一覧 (LIFF)
    case 'list': {
      if (body?.groupId) {
        const g = await lineNoteGroup(supabase, body.groupId);
        await lineNoteOrgRole(supabase, userId, g.organizationId);
        return { group: { id: g.groupId, name: g.groupName, organizationId: g.organizationId }, notes: await lineNoteList(supabase, userId, { groupId: g.groupId }) };
      }
      const organizationId = typeof body?.organizationId === 'string' ? body.organizationId : '';
      await lineNoteOrgRole(supabase, userId, organizationId);
      const { data: groups } = await supabase.from('line_groups').select('group_id, group_name')
        .eq('organization_id', organizationId).eq('active', true).order('linked_at', { ascending: true });
      return {
        notes: await lineNoteList(supabase, userId, { organizationId }),
        groups: (groups || []).slice(0, 20).map((g: any) => ({ id: g.group_id, name: g.group_name || 'LINEグループ' })),
      };
    }
    case 'get': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      return { note: await lineNoteView(supabase, userId, note, role) };
    }
    case 'create': {
      const g = await lineNoteGroup(supabase, body?.groupId);
      if (body?.organizationId && body.organizationId !== g.organizationId) throw new NoteOpError(403, 'このLINEグループは、この団体のものではありません');
      await lineNoteOrgRole(supabase, userId, g.organizationId);
      const input = lineNoteInput(body);
      // 同じ人が短い間に作りすぎないように (1時間に20件まで)
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { count } = await supabase.from('line_notes').select('id', { count: 'exact', head: true }).eq('created_by', userId).gte('created_at', since);
      if ((count ?? 0) >= 20) throw new NoteOpError(429, 'ノートを続けて作りすぎています。しばらく経ってからお試しください。');
      const { data: note, error } = await supabase.from('line_notes').insert({
        organization_id: g.organizationId, group_id: g.groupId, group_name: clip(g.groupName, 100),
        title: input.title, body: input.text, fields: input.fields, responses_public: input.responsesPublic, created_by: userId,
      }).select(NOTE_COLUMNS).single();
      if (error || !note) { console.error('LINE note create error:', error); throw new NoteOpError(500, 'ノートを作れませんでした。時間をおいて、もう一度お試しください。'); }
      const n: NoteRow = { ...note, fields: input.fields };
      let announced = false;
      if (body?.announce === 'server') {
        const p = await fetchProfilesMap(supabase, [userId]);
        announced = await lineNoteAnnounce(supabase, n, profileName(p, userId));
      }
      return { noteId: n.id, announced };
    }
    // LIFF から本人のトークとして送れなかったときに、公式アカウントから知らせる
    case 'announce': {
      const { note } = await lineNoteLoad(supabase, userId, body?.noteId);
      if (note.created_by !== userId) throw new NoteOpError(403, 'グループに知らせられるのは、作成した人だけです');
      const p = await fetchProfilesMap(supabase, [userId]);
      return { announced: await lineNoteAnnounce(supabase, note, profileName(p, userId)) };
    }
    case 'update': {
      const { note } = await lineNoteLoad(supabase, userId, body?.noteId);
      if (note.created_by !== userId) throw new NoteOpError(403, 'ノートを編集できるのは、作成した人だけです');
      const input = lineNoteInput(body);
      const { error } = await supabase.from('line_notes').update({
        title: input.title, body: input.text, fields: input.fields, responses_public: input.responsesPublic, updated_at: new Date().toISOString(),
      }).eq('id', note.id);
      if (error) { console.error('LINE note update error:', error); throw new NoteOpError(500, 'ノートを保存できませんでした'); }
      return { noteId: note.id };
    }
    case 'delete': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      if (note.created_by !== userId && role !== 'admin') throw new NoteOpError(403, 'ノートを削除できるのは、作成した人と管理者だけです');
      const { error } = await supabase.from('line_notes').delete().eq('id', note.id);
      if (error) { console.error('LINE note delete error:', error); throw new NoteOpError(500, 'ノートを削除できませんでした'); }
      return {};
    }
    case 'respond': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      if (note.fields.length === 0) throw new NoteOpError(400, 'このノートには回答の欄がありません');
      const { answers, error: invalid } = validateNoteAnswers(note.fields, body?.answers);
      if (invalid) throw new NoteOpError(400, invalid);
      if (Object.keys(answers).length === 0) throw new NoteOpError(400, '回答を入力してください');
      const now = new Date().toISOString();
      const { error } = await supabase.from('line_note_responses').upsert(
        { note_id: note.id, user_id: userId, answers, updated_at: now }, { onConflict: 'note_id,user_id' },
      );
      if (error) { console.error('LINE note respond error:', error); throw new NoteOpError(500, '回答を送れませんでした'); }
      return { note: await lineNoteView(supabase, userId, note, role) };
    }
    case 'unrespond': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      await supabase.from('line_note_responses').delete().eq('note_id', note.id).eq('user_id', userId);
      return { note: await lineNoteView(supabase, userId, note, role) };
    }
    case 'comment': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      const text = typeof body?.body === 'string' ? body.body.replace(/\r\n?/g, '\n').trim() : '';
      if (!text) throw new NoteOpError(400, 'コメントを入力してください');
      if (text.length > NOTE_COMMENT_MAX) throw new NoteOpError(400, `コメントは${NOTE_COMMENT_MAX}文字までにしてください`);
      const { error } = await supabase.from('line_note_comments').insert({ note_id: note.id, user_id: userId, body: text });
      if (error) { console.error('LINE note comment error:', error); throw new NoteOpError(500, 'コメントを送れませんでした'); }
      return { note: await lineNoteView(supabase, userId, note, role) };
    }
    case 'uncomment': {
      const { note, role } = await lineNoteLoad(supabase, userId, body?.noteId);
      if (!isUuid(body?.commentId)) throw new NoteOpError(404, 'コメントが見つかりません');
      const { data: cm } = await supabase.from('line_note_comments').select('user_id').eq('id', body.commentId).eq('note_id', note.id).maybeSingle();
      if (!cm) throw new NoteOpError(404, 'コメントが見つかりません');
      if (cm.user_id !== userId && note.created_by !== userId && role !== 'admin') throw new NoteOpError(403, 'このコメントは削除できません');
      await supabase.from('line_note_comments').delete().eq('id', body.commentId);
      return { note: await lineNoteView(supabase, userId, note, role) };
    }
    default:
      throw new NoteOpError(400, '操作が正しくありません');
  }
}

async function lineNoteRespond(c: any, run: () => Promise<any>) {
  try {
    return c.json({ success: true, ...(await run()) });
  } catch (e) {
    if (e instanceof NoteOpError) return c.json({ error: e.message }, e.status);
    console.error('LINE note error:', e);
    return c.json({ error: 'ノートを読み込めませんでした。時間をおいて、もう一度お試しください。' }, 500);
  }
}

// アプリ (メニューの「LINE連携」) から
app.post('/make-server-04680042/line/notes', async (c) => {
  const user = await lineAuthUser(c);
  if (!user) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json().catch(() => ({}));
  // アプリで作ったノートは、公式アカウントからグループに知らせる (知らせない選択もできる)
  if (body?.op === 'create') body.announce = body.announce === false ? 'none' : 'server';
  return lineNoteRespond(c, () => lineNoteOp(createClient(), user.id, body));
});

// LINE のトーク画面の上 (LIFF /liff/note) から。本人は LINE の ID トークンで確かめる
app.post('/make-server-04680042/line/liff/notes', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const lineUserId = await lineVerifyIdToken(body?.idToken);
  if (!lineUserId) return c.json({ error: 'LINEの確認ができませんでした。画面を閉じて、開き直してください。', code: 'token' }, 401);
  const supabase = createClient();
  const userId = await lineLinkedUserIdAny(supabase, lineUserId);
  if (!userId) return c.json({ error: 'KENDAI WORKS に登録して、メニューの「LINE連携」を済ませると、ノートを使えます。', code: 'not_linked' }, 404);
  // LIFF の作成は、まず本人のトークとして送る。送れなかったときだけ画面が announce を呼ぶ
  if (body?.op === 'create') body.announce = 'none';
  return lineNoteRespond(c, () => lineNoteOp(supabase, userId, body));
});

Deno.serve(app.fetch);
