import { createClient as createSupabaseClient, type SupabaseClient, type SupportedStorage } from '@supabase/supabase-js'
import { projectId, publicAnonKey } from './info'

// 型の付いていない DB 定義のまま使う (以前の createBrowserClient と同じ扱い)
let supabaseClient: SupabaseClient<any> | null = null;

// 後方互換のためのプレースホルダ（main.tsxから呼ばれる）
export function initSupabaseStorage(): Promise<void> {
  return Promise.resolve();
}

// ── ログイン状態の保存先 ─────────────────────────────────────────
// 以前は @supabase/ssr の createBrowserClient を使っており、ログイン状態を
// ブラウザの Cookie (document.cookie) に保存していた。iPhone の Safari /
// ホーム画面に追加したアプリでは、スクリプトが書いた Cookie の有効期限が
// 最長 7 日に切り詰められるため、1 週間ほど開かないとログインが切れていた。
// また Android アプリ (WebView) でも Cookie はディスクへの書き出しが遅れて
// 失われることがある。そこで保存先を localStorage に変える。
//
// すでにログインしている人を一度ログアウトさせないよう、localStorage に
// 無いときだけ以前の Cookie から読み、書き込み時に Cookie を消して移し替える。

const COOKIE_CHUNK_MAX = 10;

function readAllCookies(): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof document === 'undefined' || !document.cookie) return out;
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

function decodeBase64Url(value: string): string {
  let b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** @supabase/ssr が Cookie に書いた値を読む (分割 key.0, key.1... と "base64-" 形式に対応) */
export function readLegacyCookie(key: string): string | null {
  const cookies = readAllCookies();
  let value: string | undefined = cookies[key];
  if (value === undefined) {
    const chunks: string[] = [];
    for (let i = 0; i < COOKIE_CHUNK_MAX; i++) {
      const chunk = cookies[`${key}.${i}`];
      if (chunk === undefined) break;
      chunks.push(chunk);
    }
    if (chunks.length === 0) return null;
    value = chunks.join('');
  }
  if (value.startsWith('base64-')) {
    try {
      return decodeBase64Url(value.slice('base64-'.length));
    } catch {
      return null;
    }
  }
  return value;
}

/** 以前の Cookie を消す (分割分も含む) */
export function removeLegacyCookie(key: string): void {
  if (typeof document === 'undefined') return;
  const cookies = readAllCookies();
  const names = [key, ...Array.from({ length: COOKIE_CHUNK_MAX }, (_, i) => `${key}.${i}`)];
  for (const name of names) {
    if (name in cookies) {
      document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
    }
  }
}

export const persistentAuthStorage: SupportedStorage = {
  getItem(key) {
    // Cookie が残っていれば、それが今のログイン状態 (localStorage にもっと古い
    // 値が残っている可能性があるため、Cookie を優先して上書きで移し替える)
    const legacy = readLegacyCookie(key);
    if (legacy !== null) {
      try {
        localStorage.setItem(key, legacy);
        removeLegacyCookie(key);
      } catch {
        // 書けなければ Cookie のまま使い続ける
      }
      return legacy;
    }
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      return;
    }
    removeLegacyCookie(key);
  },
  removeItem(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // 何もしない
    }
    removeLegacyCookie(key);
  },
};

export function createClient() {
  if (!supabaseClient) {
    const isBrowser = typeof window !== 'undefined';
    supabaseClient = createSupabaseClient<any>(
      `https://${projectId}.supabase.co`,
      publicAnonKey,
      {
        auth: {
          // 以前の createBrowserClient と同じ設定 (パスワード再設定メールの code の交換に使う)
          flowType: 'pkce',
          autoRefreshToken: isBrowser,
          detectSessionInUrl: isBrowser,
          persistSession: true,
          storage: persistentAuthStorage,
        },
      }
    );
  }
  return supabaseClient;
}
