/**
 * Storage の画像を表示するための「期限つきの URL」を端末に覚えておく。
 *
 * これまではボードを開くたびに新しい URL を発行していた。URL が毎回変わると、
 * ブラウザは同じ画像でも別物とみなして毎回ダウンロードし直すため、表示が遅くなる。
 * 期限内の URL を使い回せば、2 回目以降はブラウザに残っている画像がすぐに出る。
 *
 * ログアウト時は clearUserLocalData が 'kw-' で始まるキーを消すので、ここに残した URL も消える。
 */

export const SIGNED_URL_TTL_SEC = 24 * 60 * 60; // 発行する URL の有効期間 (24 時間)
export const RENEW_BEFORE_MS = 60 * 60 * 1000; // 期限まで 1 時間を切ったら発行し直す
const STORAGE_KEY = 'kw-signed-urls:v1';
const MAX_ENTRIES = 500;

type Entry = { url: string; exp: number };
type Store = Record<string, Entry>;

const keyOf = (bucket: string, path: string) => `${bucket}/${path}`;

function load(): Store {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Store) : {};
  } catch {
    return {};
  }
}

function save(store: Store, now: number): void {
  try {
    // 期限切れを捨て、多すぎるときは期限の近いものから捨てる
    let entries = Object.entries(store).filter(([, e]) => e && e.exp > now);
    if (entries.length > MAX_ENTRIES) {
      entries = entries.sort((a, b) => b[1].exp - a[1].exp).slice(0, MAX_ENTRIES);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // 端末の保存領域が使えなくても表示は続ける
  }
}

type Signer = (paths: string[], expiresIn: number) => Promise<{ data: { path: string | null; signedUrl: string }[] | null }>;

/**
 * path → 表示用 URL の Map を返す。覚えている URL がまだ使えるものはそのまま返し、
 * 足りない分だけまとめて発行する。
 */
export async function getSignedUrls(bucket: string, paths: string[], sign: Signer, now: number = Date.now()): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const store = load();
  const missing: string[] = [];
  for (const p of Array.from(new Set(paths.filter(Boolean)))) {
    const e = store[keyOf(bucket, p)];
    if (e && e.exp - now > RENEW_BEFORE_MS) result.set(p, e.url);
    else missing.push(p);
  }
  if (missing.length > 0) {
    try {
      const { data } = await sign(missing, SIGNED_URL_TTL_SEC);
      const exp = now + SIGNED_URL_TTL_SEC * 1000;
      (data || []).forEach(s => {
        if (s.path && s.signedUrl) {
          result.set(s.path, s.signedUrl);
          store[keyOf(bucket, s.path)] = { url: s.signedUrl, exp };
        }
      });
      save(store, now);
    } catch (e) {
      console.warn('[signedUrlCache] URL の発行に失敗しました:', e);
    }
  }
  return result;
}

/** 画像が読めなかったとき (URL の期限切れなど) に、その画像の URL を忘れる */
export function forgetSignedUrl(bucket: string, path: string): void {
  const store = load();
  delete store[keyOf(bucket, path)];
  save(store, Date.now());
}

// ---- サーバーが発行した URL の使い回し ----
// 会計の領収書などはサーバーが毎回新しい URL を付けて返す。保存場所 (path) が同じで、
// 前に受け取った URL がまだ期限内なら、そちらを使って端末に残った画像を表示する。
// path が毎回別の名前になるもの (領収書・議事録の PDF) にだけ使う。同じ名前で上書きされる
// プロフィール画像に使うと、変更後も古い画像が出てしまうので使わない。
const SIGN_MARKER = '/storage/v1/object/sign/';
const STABLE_MIN_LEFT_MS = 5 * 60 * 1000;

/** 署名付き URL から「バケット/パス」と期限 (ミリ秒) を取り出す。形が違えば null */
export function parseSignedUrl(url: string): { key: string; exp: number } | null {
  try {
    const at = url.indexOf(SIGN_MARKER);
    if (at < 0) return null;
    const rest = url.slice(at + SIGN_MARKER.length);
    const [pathPart, query = ''] = rest.split('?');
    const token = new URLSearchParams(query).get('token');
    if (!token) return null;
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof json.exp !== 'number') return null;
    return { key: decodeURIComponent(pathPart), exp: json.exp * 1000 };
  } catch {
    return null;
  }
}

export function stableSignedUrl<T extends string | null | undefined>(url: T, now: number = Date.now()): T {
  if (!url) return url;
  const parsed = parseSignedUrl(url);
  if (!parsed) return url;
  const store = load();
  const cached = store[parsed.key];
  if (cached && cached.exp - now > STABLE_MIN_LEFT_MS) return cached.url as T;
  if (parsed.exp - now > STABLE_MIN_LEFT_MS) {
    store[parsed.key] = { url, exp: parsed.exp };
    save(store, now);
  }
  return url;
}
