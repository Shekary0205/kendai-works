/**
 * 認証付き fetch のユーティリティ。
 *
 * 課題: Supabase の access_token は 1 時間で失効する。Supabase クライアントは
 * バックグラウンドで自動更新する設計だが、アプリがフォアグラウンドに戻った
 * 直後やネットワークが不安定な場面では更新が間に合わず、サーバー側で 401 が
 * 返ることがあった (例: チャット送信時の「Unauthorized: 認証に失敗しました」)。
 *
 * このヘルパーは:
 *   1. リクエスト前にセッションを取得し、有効期限が近ければ事前に refresh
 *   2. 万一 401 が返ったら refreshSession して 1 度だけリトライ
 * を行う。これでトークン期限切れ起因の 401 は自動的に回復する。
 */
import { createClient } from './supabase/client';

const REFRESH_BUFFER_SEC = 60; // expires_at がこれ以下に近づいていたら事前 refresh

async function getFreshAccessToken(forceRefresh = false): Promise<string | null> {
  const supabase = createClient();
  if (forceRefresh) {
    const { data } = await supabase.auth.refreshSession();
    return data.session?.access_token ?? null;
  }
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = session.expires_at ?? 0;
  if (expiresAt - nowSec <= REFRESH_BUFFER_SEC) {
    // 期限が近いので refresh
    const { data } = await supabase.auth.refreshSession();
    return data.session?.access_token ?? session.access_token;
  }
  return session.access_token;
}

export interface AuthedFetchOptions extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
}

/**
 * Authorization: Bearer <token> を付与して fetch する。
 * 401 が返った場合は token を refresh して 1 度だけリトライする。
 */
export async function authedFetch(
  url: string,
  options: AuthedFetchOptions = {},
): Promise<Response> {
  const { headers: incomingHeaders = {}, ...rest } = options;

  const buildHeaders = (token: string): Record<string, string> => {
    const h: Record<string, string> = { ...incomingHeaders };
    h['Authorization'] = `Bearer ${token}`;
    return h;
  };

  let token = await getFreshAccessToken(false);
  if (!token) {
    // セッション無し → 認証エラーを正規にエミュレート
    return new Response(JSON.stringify({ error: '認証セッションが見つかりません' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let res = await fetch(url, { ...rest, headers: buildHeaders(token) });
  if (res.status !== 401) return res;

  // 401 → 強制 refresh して 1 度だけリトライ
  const refreshed = await getFreshAccessToken(true);
  if (!refreshed || refreshed === token) return res;

  res = await fetch(url, { ...rest, headers: buildHeaders(refreshed) });
  return res;
}
