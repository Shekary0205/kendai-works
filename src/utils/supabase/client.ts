import { createClient as createSupabaseClient, type SupabaseClient, type SupportedStorage } from '@supabase/supabase-js'
import { projectId, publicAnonKey } from './info'

// 型の付いていない DB 定義のまま使う (以前の createBrowserClient と同じ扱い)
let supabaseClient: SupabaseClient<any> | null = null;

// ── アプリ (iPhone・Android) では、ログイン状態を端末の設定領域にも控える ──
// iPhone アプリの WebView (WKWebView) は localStorage をディスクに書くのが遅く、
// アプリを閉じる (上にスワイプして終了する・OS に止められる) と書き込みが失われ、
// 次に開くと毎回ログイン画面になることがある。そこでアプリでは、ログイン状態
// (Supabase の "sb-" で始まる項目) を @capacitor/preferences (iPhone は UserDefaults、
// Android は SharedPreferences) にも書き、起動時に localStorage へ戻す。
// ブラウザ版・ホーム画面に追加した版は今までどおり localStorage だけを使う。

function isNativeAppShell(): boolean {
  if (typeof window === 'undefined') return false;
  const c = (window as any).Capacitor;
  if (!c) return false;
  if (typeof c.isNativePlatform === 'function' && c.isNativePlatform()) return true;
  const p = typeof c.getPlatform === 'function' ? c.getPlatform() : c.platform;
  return p === 'ios' || p === 'android';
}

/** ログイン状態の項目か (Supabase の保存キーは sb-<プロジェクト>-auth-token など) */
export function isAuthKey(key: string): boolean {
  return key.startsWith('sb-');
}

/**
 * ログイン状態のほかに控える、アプリの使い心地にかかわる項目。
 * localStorage が消えたとき、ログインは残っても「最後に開いた団体」や
 * 「初回の案内を見た印」が消えると、団体の選択や「ようこそ」から始まってしまうため。
 */
const APP_STATE_KEYS = new Set(['selectedOrganization', 'cachedUserData', 'kendai-theme']);
const APP_STATE_PREFIXES = ['firstLoginGuideShown_', 'kendai-theme:user:', 'read_announcements_'];
/** ログイン状態そのもの (sb-<プロジェクト>-auth-token)。code-verifier などは含めない */
export function isSessionKey(key: string): boolean {
  return key.startsWith('sb-') && key.endsWith('-auth-token');
}

export function isAppStateKey(key: string): boolean {
  return APP_STATE_KEYS.has(key) || APP_STATE_PREFIXES.some(p => key.startsWith(p));
}

type PreferencesApi = {
  get(o: { key: string }): Promise<{ value: string | null }>;
  set(o: { key: string; value: string }): Promise<void>;
  remove(o: { key: string }): Promise<void>;
  keys(): Promise<{ keys: string[] }>;
};
// 注意: Capacitor のプラグインは Proxy で、どんな名前 (then も) を聞かれても「ネイティブの処理」を返す。
// そのため Promise の結果としてプラグインそのものを返すと、then を持つ値と取り違えられ、
// 返事の来ないネイティブ呼び出しを永久に待つ (2026-12-10 の起動しない障害、PR 127)。
// 必ず { prefs } のように包んで返す。
type PreferencesBox = { prefs: PreferencesApi } | null;
let preferencesPromise: Promise<PreferencesBox> | null = null;
function nativePreferences(): Promise<PreferencesBox> {
  if (!isNativeAppShell()) return Promise.resolve(null);
  if (!preferencesPromise) {
    preferencesPromise = import('@capacitor/preferences')
      .then((m): PreferencesBox => {
        const prefs = m?.Preferences as unknown as PreferencesApi | undefined;
        return prefs ? { prefs } : null;
      })
      .catch(() => null);
  }
  return preferencesPromise;
}

/** 起動前に控えを戻すのを待つ上限 (ミリ秒)。超えたら控えを使わずに画面を出す */
export const RESTORE_TIMEOUT_MS = 1500;

/** promise を最長 ms まで待つ。間に合わなければ undefined で先に進む */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

/** ログイン情報の有効期限 (秒)。読めなければ 0 */
function sessionExpiresAt(value: string | null): number {
  if (!value) return 0;
  try {
    const v = JSON.parse(value);
    const exp = v?.expires_at ?? v?.currentSession?.expires_at;
    return typeof exp === 'number' ? exp : 0;
  } catch {
    return 0;
  }
}

/**
 * 端末の設定領域と localStorage のどちらを使うか。
 * 片方にしか無ければそれを、両方あれば有効期限の新しい方を使う
 * (古い更新用トークンを使うと Supabase に弾かれ、ログインが切れるため)
 */
export function pickNewerAuthValue(local: string | null, saved: string | null): string | null {
  if (saved === null) return local;
  if (local === null) return saved;
  return sessionExpiresAt(saved) > sessionExpiresAt(local) ? saved : local;
}

let restorePromise: Promise<void> | null = null;

/** 起動時 (画面を描く前) に、端末の設定領域に控えたログイン状態を localStorage へ戻す */
export function initSupabaseStorage(): Promise<void> {
  if (!restorePromise) {
    restorePromise = (async () => {
      const box = await nativePreferences();
      if (!box) return;
      const { prefs } = box;
      const keys = new Set((await prefs.keys()).keys.filter(isAuthKey));
      // 以前の版でログインした人の分も控えるよう、localStorage にだけある項目も見る
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && isAuthKey(k)) keys.add(k);
        }
      } catch { /* 読めなければ控えの分だけ */ }
      for (const key of keys) {
        const { value: saved } = await prefs.get({ key });
        let local: string | null = null;
        try { local = localStorage.getItem(key); } catch { /* 読めなければ無しとして扱う */ }
        const chosen = pickNewerAuthValue(local, saved);
        if (chosen === null) continue;
        if (chosen !== local) {
          try { localStorage.setItem(key, chosen); } catch { /* 書けなければ次回に任せる */ }
        }
        if (chosen !== saved) await prefs.set({ key, value: chosen });
      }
      // ログイン以外の項目は、ログイン状態があるときだけ、localStorage に無いものを控えから戻す。
      // (ログアウト後に「最後に開いた団体」などだけが戻ると、ログインしていないのに
      //  中身の空いたホームが出てしまうため)
      let signedIn = false;
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && isSessionKey(k) && localStorage.getItem(k)) { signedIn = true; break; }
        }
      } catch { /* 読めなければ戻さない */ }
      const appKeys = signedIn ? (await prefs.keys()).keys.filter(isAppStateKey) : [];
      for (const key of appKeys) {
        let has = true;
        try { has = localStorage.getItem(key) !== null; } catch { /* 読めなければ戻さない */ }
        if (has) continue;
        const { value } = await prefs.get({ key });
        if (value !== null) {
          try { localStorage.setItem(key, value); } catch { /* 書けなければ次回に任せる */ }
        }
      }
      startAppStateSnapshots(prefs);
    })().catch(err => {
      console.warn('[auth storage] restore failed:', err);
    });
  }
  // 何があっても画面を出せるよう、待つのは最長 RESTORE_TIMEOUT_MS まで
  return withTimeout(restorePromise, RESTORE_TIMEOUT_MS).then(() => undefined);
}

/** localStorage のアプリの項目を控えにそろえる (無くなった項目は控えからも消す) */
// 最後に控えた中身 (ネイティブに毎回聞かずに差分だけ書くため)。null は「まだ読んでいない」
let lastSnapshot: Map<string, string> | null = null;

async function snapshotAppState(prefs: PreferencesApi): Promise<void> {
  const local = new Map<string, string>();
  let signedIn = false;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isAppStateKey(k)) local.set(k, localStorage.getItem(k) ?? '');
      if (k && isSessionKey(k) && localStorage.getItem(k)) signedIn = true;
    }
  } catch {
    return; // 読めないときは控えを触らない
  }
  // ログインしていなければ、控えは持たない (ログアウト後に抜け殻のホームが出ないように)
  if (!signedIn) local.clear();
  if (!lastSnapshot) {
    const prev = new Map<string, string>();
    const keys = (await prefs.keys()).keys.filter(isAppStateKey);
    const values = await Promise.all(keys.map(k => prefs.get({ key: k })));
    keys.forEach((k, i) => { const v = values[i].value; if (v !== null) prev.set(k, v); });
    lastSnapshot = prev;
  }
  const prev = lastSnapshot;
  const writes: Promise<void>[] = [];
  for (const k of prev.keys()) if (!local.has(k)) writes.push(prefs.remove({ key: k }));
  for (const [k, v] of local) if (prev.get(k) !== v) writes.push(prefs.set({ key: k, value: v }));
  lastSnapshot = local;
  // iPhone は裏に回したアプリをすぐ止めるので、1件ずつ待たずにまとめて投げる
  await Promise.all(writes);
}

let snapshotsStarted = false;
/**
 * 控えるのは、変わったときにすぐ (2秒ごとに localStorage と見比べ、差分だけ書く)、
 * アプリが裏に回るとき、起動の少しあと。localStorage を読むだけなら軽いので 2 秒ごとでも負担はない
 */
function startAppStateSnapshots(prefs: PreferencesApi): void {
  if (snapshotsStarted || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  snapshotsStarted = true;
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    snapshotAppState(prefs).catch(() => {}).finally(() => { running = false; });
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') run(); });
  window.addEventListener('pagehide', run);
  setTimeout(run, 1000);
  setInterval(() => { if (document.visibilityState !== 'hidden') run(); }, 2000);
}

/** ログアウトしたら、ログイン以外の控え (最後に開いた団体・ユーザー情報など) もすぐ消す */
async function clearAppStateSnapshot(prefs: PreferencesApi): Promise<void> {
  const keys = (await prefs.keys()).keys.filter(isAppStateKey);
  await Promise.all(keys.map(k => prefs.remove({ key: k })));
  lastSnapshot = new Map();
}

function mirrorToNative(key: string, value: string | null): void {
  if (!isAuthKey(key)) return;
  nativePreferences()
    .then(async box => {
      if (!box) return;
      if (value !== null) return box.prefs.set({ key, value });
      await box.prefs.remove({ key });
      if (isSessionKey(key)) await clearAppStateSnapshot(box.prefs);
    })
    .catch(() => { /* 控えに失敗しても localStorage は使える */ });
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
    mirrorToNative(key, value);
    try {
      localStorage.setItem(key, value);
    } catch {
      return;
    }
    removeLegacyCookie(key);
  },
  removeItem(key) {
    mirrorToNative(key, null);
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
