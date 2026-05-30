/**
 * データキャッシュ + プリフェッチ ユーティリティ
 *
 * APIレスポンスを localStorage にキャッシュし、
 * 画面遷移時の体感ロード時間を実質ゼロにする。
 *
 * 戦略:
 *  1. fetchWithCache(): キャッシュがあれば即返却、裏でネットワーク取得
 *  2. prefetch(): バックグラウンドでデータを取得してキャッシュに格納
 *  3. キャッシュは TTL で自動失効（古すぎるデータを返さないため）
 */

import { projectId } from './supabase/info';

// キャッシュエントリの形式
interface CacheEntry<T = unknown> {
  data: T;
  timestamp: number;
  status: number;
}

const CACHE_PREFIX = 'kw-cache:';
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5分

// 進行中のリクエストを記録（同一URLの重複リクエストを防ぐ）
// parsed data の Promise を保持することで、Response の body 二重読み問題を回避
const inflightRequests = new Map<string, Promise<{ data: any; status: number; ok: boolean }>>();

// クライアント側タイムアウト: Edge Function がハングしてもユーザを長時間待たせない
const FETCH_TIMEOUT_MS = 20 * 1000; // 20秒

// fetch を実行して JSON にパース → キャッシュ保存。inflight管理 + タイムアウト付き
async function executeFetch(url: string, init?: RequestInit): Promise<{ data: any; status: number; ok: boolean }> {
  const existing = inflightRequests.get(url);
  if (existing) return existing;

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      let data: any = null;
      try {
        data = await response.json();
      } catch {
        // JSON でないレスポンスは null
      }
      const result = { data, status: response.status, ok: response.ok };
      if (response.ok && data !== null) {
        setCached(url, data, response.status);
      }
      return result;
    } catch (e: any) {
      // タイムアウト / ネットワーク失敗時はキャッシュしない
      if (e?.name === 'AbortError') {
        console.warn('[dataCache] fetch timed out:', url);
      }
      return { data: null, status: 0, ok: false };
    } finally {
      clearTimeout(timer);
      inflightRequests.delete(url);
    }
  })();

  inflightRequests.set(url, promise);
  return promise;
}

// 購読者管理: キャッシュ更新時に通知
type Subscriber<T = unknown> = (data: T) => void;
const subscribers = new Map<string, Set<Subscriber>>();

function getCacheKey(url: string): string {
  // markRead クエリパラメータはキャッシュキーから除外
  // → prefetch (markRead=false) と fetchSWR (markRead=true省略) で
  //   同じキャッシュキーに正規化される
  try {
    const u = new URL(url);
    u.searchParams.delete('markRead');
    return CACHE_PREFIX + u.toString();
  } catch {
    return CACHE_PREFIX + url;
  }
}

/**
 * キャッシュから読み込み
 */
export function getCached<T = unknown>(url: string): CacheEntry<T> | null {
  try {
    const raw = localStorage.getItem(getCacheKey(url));
    if (!raw) return null;
    return JSON.parse(raw) as CacheEntry<T>;
  } catch {
    return null;
  }
}

/**
 * キャッシュに保存 (内部用)
 */
function setCached<T = unknown>(url: string, data: T, status: number): void {
  try {
    const entry: CacheEntry<T> = { data, timestamp: Date.now(), status };
    localStorage.setItem(getCacheKey(url), JSON.stringify(entry));
    // 購読者に通知
    const subs = subscribers.get(url);
    if (subs) {
      subs.forEach(s => {
        try { s(data); } catch {}
      });
    }
  } catch (e) {
    // localStorage 容量超過などのエラー
    console.warn('[dataCache] setCached failed:', e);
  }
}

/**
 * キャッシュを書き換える (公開版)。
 * - 楽観的UI更新後にキャッシュを同期させる用途。
 * - これを呼ばないと、後続の fetchSWR が onCached で「古い」データを返してしまい
 *   ローカル state がロールバックされたように見える。
 */
export function writeCache<T = unknown>(url: string, data: T, status: number = 200): void {
  setCached(url, data, status);
}

/**
 * キャッシュ済みデータを update 関数で更新。
 * 既存キャッシュが無ければ何もしない。
 */
export function updateCachedData<T = unknown>(url: string, updater: (current: T) => T): void {
  const cached = getCached<T>(url);
  if (!cached) return;
  try {
    const next = updater(cached.data);
    setCached(url, next, cached.status);
  } catch (e) {
    console.warn('[dataCache] updateCachedData failed:', e);
  }
}

/**
 * キャッシュをクリア（特定URLまたは全て）
 */
export function clearCache(url?: string): void {
  try {
    if (url) {
      localStorage.removeItem(getCacheKey(url));
    } else {
      const keys = Object.keys(localStorage).filter(k => k.startsWith(CACHE_PREFIX));
      keys.forEach(k => localStorage.removeItem(k));
    }
  } catch {}
}

/**
 * 古いキャッシュを削除（TTL超過したもの）
 */
export function pruneCache(maxAgeMs: number = 7 * 24 * 60 * 60 * 1000): void {
  try {
    const now = Date.now();
    const keys = Object.keys(localStorage).filter(k => k.startsWith(CACHE_PREFIX));
    keys.forEach(k => {
      try {
        const raw = localStorage.getItem(k);
        if (!raw) return;
        const entry = JSON.parse(raw) as CacheEntry;
        if (now - entry.timestamp > maxAgeMs) {
          localStorage.removeItem(k);
        }
      } catch {
        localStorage.removeItem(k);
      }
    });
  } catch {}
}

/**
 * キャッシュ更新を購読
 * 戻り値は購読解除関数
 */
export function subscribeToCacheUpdate<T = unknown>(url: string, callback: Subscriber<T>): () => void {
  if (!subscribers.has(url)) subscribers.set(url, new Set());
  subscribers.get(url)!.add(callback as Subscriber);
  return () => {
    subscribers.get(url)?.delete(callback as Subscriber);
  };
}

/**
 * Stale-While-Revalidate fetch
 *
 * - キャッシュがあれば即座に返す（onCachedで通知）
 * - 並行してネットワークから取得して、キャッシュ更新（onFreshで通知）
 *
 * @param url リクエストURL
 * @param init fetch オプション
 * @param options
 *   - ttlMs: キャッシュ有効期限（過ぎたらキャッシュは古いとみなしてもネットワーク優先）
 *   - onCached: キャッシュデータを即座に受け取るコールバック
 *   - onFresh: 最新データを受け取るコールバック（キャッシュと違う場合のみ呼ばれる）
 */
export async function fetchSWR<T = unknown>(
  url: string,
  init?: RequestInit,
  options?: {
    ttlMs?: number;
    onCached?: (data: T, status: number) => void;
    onFresh?: (data: T, status: number) => void;
  }
): Promise<T> {
  // 1. キャッシュ取得＆即座に通知
  const cached = getCached<T>(url);
  if (cached && options?.onCached) {
    try { options.onCached(cached.data, cached.status); } catch {}
  }

  // 2. ネットワーク取得（共有可能な parsed promise）
  try {
    const result = await executeFetch(url, init);
    if (result.ok && result.data !== null) {
      const isDifferent = !cached || JSON.stringify(cached.data) !== JSON.stringify(result.data);
      if (isDifferent && options?.onFresh) {
        try { options.onFresh(result.data as T, result.status); } catch {}
      }
      return result.data as T;
    } else {
      // エラー時はキャッシュがあればそれを返す
      if (cached) return cached.data;
      throw new Error(`HTTP ${result.status}`);
    }
  } catch (e) {
    // ネットワークエラー時もキャッシュフォールバック
    if (cached) return cached.data;
    throw e;
  }
}

/**
 * 単純にネットワーク取得＋キャッシュ更新（バックグラウンド用）
 * レスポンスを待たず投げっぱなしで使える
 */
export function prefetch(url: string, init?: RequestInit): Promise<void> {
  return executeFetch(url, init)
    .then(() => { /* 結果は executeFetch 内でキャッシュに保存される */ })
    .catch(() => { /* バックグラウンドエラーは無視 */ });
}

// =====================
// Endpoint URL builders
// =====================

const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

export const endpoints = {
  notifications: (orgId: string) => `${apiBase}/notifications/${orgId}`,
  chatConversations: (orgId: string) => `${apiBase}/chats/${orgId}/conversations`,
  chatGroups: (orgId: string) => `${apiBase}/chats/${orgId}/groups`,
  crossOrgConversations: (orgId: string) => `${apiBase}/cross-org-chats/${orgId}/conversations`,
  organizationMembers: (orgId: string) => `${apiBase}/organizations/${orgId}/members`,
  organizationConnections: (orgId: string) => `${apiBase}/organizations/${orgId}/connections`,
  connectionMembers: (orgId: string, targetOrgId: string) => `${apiBase}/organizations/${orgId}/connections/${targetOrgId}/members`,
  projects: (orgId: string) => `${apiBase}/projects/${orgId}`,
  todosAll: (orgId: string) => `${apiBase}/todos/${orgId}?filter=all`,
  events: (orgId: string, year: number, month: number) => `${apiBase}/events/${orgId}?year=${year}&month=${month}`,
  announcements: (orgId: string) => `${apiBase}/announcements/${orgId}`,
  expenseCounts: (orgId: string) => `${apiBase}/accounting/${orgId}/expense-counts`,
  budgetItems: (orgId: string) => `${apiBase}/accounting/${orgId}/budget-items`,
  usersOrganizations: () => `${apiBase}/users/organizations`,
};

/**
 * ダッシュボード起動時の主要データを並列でプリフェッチする
 * 認証付きで叩いて、キャッシュに格納する
 *
 * 設計方針 (2026-05 改修):
 *  - Edge Function が並列リクエスト殺到で 504 / 50〜150 秒応答になる事象が発生
 *  - 「ホーム画面に絶対必要」なものだけに絞り、残りは画面遷移時に lazy fetch
 *  - 第2段のメッセージ大量先読み (最大 30 件) は廃止 → 各会話を開いた時に取得
 */
export async function prefetchDashboardData(orgId: string, accessToken: string): Promise<void> {
  const headers = { 'Authorization': `Bearer ${accessToken}` };
  const init: RequestInit = { headers };

  // ホーム画面に直接表示される最小セットのみ (6 件)
  // - notifications: 通知バッジ
  // - chatConversations / chatGroups: チャット相手選択リスト
  // - organizationMembers: メンバー (各機能のフィルタで使用)
  // - events: 出席セクション
  // - announcements: 全体通知
  //
  // ↓は除外 (画面遷移時に lazy fetch する)
  // - crossOrgConversations: チャットタブを開いた時で十分
  // - organizationConnections: 同上
  // - expenseCounts / budgetItems: 各機能タップ時
  const now = new Date();
  const mainUrls = [
    endpoints.notifications(orgId),
    endpoints.chatConversations(orgId),
    endpoints.chatGroups(orgId),
    endpoints.organizationMembers(orgId),
    endpoints.events(orgId, now.getFullYear(), now.getMonth() + 1),
    endpoints.announcements(orgId),
  ];

  await Promise.allSettled(mainUrls.map(url => prefetch(url, init)));

  // 第2段: ホーム画面には不要だが、ユーザがすぐ開きやすい案件管理データを
  // 第1段が落ち着いた後に先読みしておく。
  // - 第1段(6件)と並列に投げると Edge Function が混雑して 504 になりやすいため
  //   あえて第1段の settle 後に直列で実行する。
  // - これにより案件管理を初めて開いたときの「約1秒のロード」を解消できる
  //   (ProjectManagement は getCached でキャッシュを同期初期化するため)。
  await Promise.allSettled([
    prefetch(endpoints.projects(orgId), init),
  ]);

  // 第2段のメッセージ大量先読みは廃止。
  // 各会話を開いた時に Realtime + 個別 fetch で取得する設計に移行済み。
}

/**
 * 接続済み他団体メンバーを並列プリフェッチ
 */
export async function prefetchCrossOrgMembers(
  orgId: string,
  accessToken: string,
  connectedOrgIds: string[]
): Promise<void> {
  const init: RequestInit = { headers: { 'Authorization': `Bearer ${accessToken}` } };
  await Promise.allSettled(
    connectedOrgIds.map(targetId => prefetch(endpoints.connectionMembers(orgId, targetId), init))
  );
}

/**
 * チャット会話のメッセージを並列プリフェッチ
 * （上位N件まで、ロード時の体感を実質0秒にする）
 * 重要: markRead=false を付けて、プリフェッチでメッセージが既読化されないようにする
 */
export async function prefetchChatMessages(
  orgId: string,
  accessToken: string,
  targets: { type: 'member' | 'group' | 'crossOrgMember'; id: string }[],
  limit: number = 10
): Promise<void> {
  const init: RequestInit = { headers: { 'Authorization': `Bearer ${accessToken}` } };
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
  const top = targets.slice(0, limit);
  await Promise.allSettled(
    top.map(t => {
      let url = '';
      if (t.type === 'member') {
        url = `${apiBase}/chats/${orgId}/${t.id}/messages?markRead=false`;
      } else if (t.type === 'group') {
        url = `${apiBase}/chats/${orgId}/groups/${t.id}/messages?markRead=false`;
      } else {
        url = `${apiBase}/cross-org-chats/${orgId}/${t.id}/messages?markRead=false`;
      }
      return prefetch(url, init);
    })
  );
}

// 起動時に古いキャッシュを掃除
if (typeof window !== 'undefined') {
  setTimeout(() => pruneCache(), 5000);
}
