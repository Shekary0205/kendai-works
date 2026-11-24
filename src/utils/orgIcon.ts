/**
 * 団体アイコン (管理者が設定する団体の画像) の作成と、端末での保存。
 *
 * 一瞬で出すための考え方 (ボード画像の高速化と同じ):
 *   1. 送る前に端末の中で小さくする: 真ん中を正方形に切り抜き、ICON_EDGE px に縮める (1 枚 10〜30KB 程度)。
 *   2. 端末に覚えておく: 取得した画像はこの端末に保存し、次からは通信せずにすぐ出す。
 *   3. 変わったときだけ取り直す: 団体一覧の応答に載る「版」(iconVersion) が、覚えている版と違うときだけ取りに行く。
 *      団体一覧を受け取った時点で取りに行くので、団体選択の画面を開く頃には揃っている。
 *
 * 画像は Storage ではなく data URL のままサーバーに置くので、署名 URL の発行やダウンロードの往復が無い。
 * ログアウト時は clearUserLocalData が 'kw-' で始まるキーを消すので、ここに残した画像も消える。
 */
import { useSyncExternalStore } from 'react';
import { authedFetch } from './authedFetch';
import { projectId } from './supabase/info';

/** 保存する画像の 1 辺 (表示は最大 48px 程度なので、高精細な画面でもくっきり見える大きさ) */
export const ICON_EDGE = 192;
/** サーバーが受け付ける data URL の最大文字数 (migration 046 と同じ) */
export const ICON_MAX_CHARS = 200000;
const STORAGE_KEY = 'kw-org-icons:v1';

const apiBase = () => `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

/** 長方形の画像から真ん中の正方形を切り出す位置と大きさ */
export function centerSquare(width: number, height: number): { sx: number; sy: number; size: number } {
  const size = Math.max(0, Math.min(width, height));
  return { sx: Math.floor((width - size) / 2), sy: Math.floor((height - size) / 2), size };
}

/** サーバーに送れる形の画像か (形式と大きさ) */
export function isValidIconDataUrl(s: string): boolean {
  return s.length <= ICON_MAX_CHARS && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image decode failed')); };
    img.src = url;
  });
}

/**
 * 選んだ画像を、真ん中で正方形に切り抜いた小さな data URL にする。
 * 透明な部分を残せる WebP を優先し、端末が WebP を作れないときは白地の JPEG にする。
 * 読めない画像のときは例外を投げる (呼び出し側でメッセージを出す)。
 */
export async function makeOrgIconDataUrl(file: File): Promise<string> {
  const img = await loadImage(file);
  const { sx, sy, size } = centerSquare(img.naturalWidth, img.naturalHeight);
  if (!size) throw new Error('empty image');
  const edge = Math.min(ICON_EDGE, size);
  const canvas = document.createElement('canvas');
  canvas.width = edge;
  canvas.height = edge;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  ctx.imageSmoothingQuality = 'high';

  const draw = (withWhite: boolean) => {
    ctx.clearRect(0, 0, edge, edge);
    if (withWhite) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, edge, edge);
    }
    ctx.drawImage(img, sx, sy, size, size, 0, 0, edge, edge);
  };

  for (const quality of [0.86, 0.75, 0.6]) {
    draw(false);
    let url = canvas.toDataURL('image/webp', quality);
    if (!url.startsWith('data:image/webp')) {
      draw(true);
      url = canvas.toDataURL('image/jpeg', quality);
    }
    if (isValidIconDataUrl(url)) return url;
  }
  throw new Error('icon too large');
}

// ---------------------------------------------------------------------------
// 端末での保存 (団体ごとに { 版, 画像 })
// ---------------------------------------------------------------------------

type Entry = { v: string; data: string };
type Store = Record<string, Entry>;

let memory: Store | null = null;
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();

function readStore(): Store {
  if (memory) return memory;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    memory = raw ? (JSON.parse(raw) as Store) : {};
  } catch {
    memory = {};
  }
  return memory;
}

function writeStore(next: Store): void {
  memory = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 端末の保存領域が使えなくても、開いている間はメモリ上の画像で表示を続ける
  }
  listeners.forEach(l => l());
}

/** 端末に覚えている団体アイコン (無ければ '') */
export function getCachedOrgIcon(orgId: string | null | undefined): string {
  if (!orgId) return '';
  return readStore()[orgId]?.data || '';
}

/** 端末に覚えている画像を差し替える (設定した直後に、取り直さずすぐ出すため) */
export function setCachedOrgIcon(orgId: string, version: string, data: string): void {
  writeStore({ ...readStore(), [orgId]: { v: version, data } });
}

export function removeCachedOrgIcon(orgId: string): void {
  const store = readStore();
  if (!(orgId in store)) return;
  const next = { ...store };
  delete next[orgId];
  writeStore(next);
}

async function fetchOrgIcon(orgId: string): Promise<void> {
  const res = await authedFetch(`${apiBase()}/organizations/${encodeURIComponent(orgId)}/icon`);
  if (!res.ok) return;
  const json = await res.json().catch(() => null);
  if (json && typeof json.icon === 'string' && typeof json.version === 'string') {
    setCachedOrgIcon(orgId, json.version, json.icon);
  } else if (json && json.icon === null) {
    removeCachedOrgIcon(orgId);
  }
}

/**
 * サーバーから受け取った団体一覧の「版」と、端末に覚えている画像を突き合わせる。
 *   - iconVersion が null の団体 → アイコンなし。覚えている画像を消す。
 *   - 版が違う / 覚えていない → 裏で取りに行く (同じ団体を同時に 2 回は取りに行かない)。
 *   - iconVersion という項目自体が無い団体 (古い保存データなど) → 何もしない。
 */
export function syncOrgIconVersions(orgs: Array<{ id: string; iconVersion?: string | null }>): void {
  const store = readStore();
  for (const org of orgs) {
    if (!org || !org.id || !('iconVersion' in org) || org.iconVersion === undefined) continue;
    if (org.iconVersion === null) {
      removeCachedOrgIcon(org.id);
      continue;
    }
    if (store[org.id]?.v === org.iconVersion) continue;
    if (inflight.has(org.id)) continue;
    const p = fetchOrgIcon(org.id)
      .catch(e => console.warn('[orgIcon] 団体アイコンを取得できませんでした:', e))
      .finally(() => inflight.delete(org.id));
    inflight.set(org.id, p);
  }
}

/** 団体アイコンを保存する (管理者のみ)。成功したら端末の画像もすぐ差し替える */
export async function uploadOrgIcon(orgId: string, dataUrl: string): Promise<void> {
  const res = await authedFetch(`${apiBase()}/organizations/${encodeURIComponent(orgId)}/icon`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: dataUrl }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.error || '団体アイコンの保存に失敗しました');
  setCachedOrgIcon(orgId, String(json.version || Date.now()), dataUrl);
}

/** 団体アイコンを削除する (管理者のみ)。頭文字の表示に戻る */
export async function deleteOrgIcon(orgId: string): Promise<void> {
  const res = await authedFetch(`${apiBase()}/organizations/${encodeURIComponent(orgId)}/icon`, { method: 'DELETE' });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.error || '団体アイコンの削除に失敗しました');
  removeCachedOrgIcon(orgId);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 団体アイコンの画像 (data URL)。未設定・未取得なら ''。端末に覚えていれば最初の表示から出る */
export function useOrgIcon(orgId: string | null | undefined): string {
  return useSyncExternalStore(subscribe, () => getCachedOrgIcon(orgId), () => '');
}

/** メモリ上の内容を捨てる (ログアウト時。端末の保存分は clearUserLocalData が消す) */
export function resetOrgIconMemory(): void {
  memory = null;
  inflight.clear();
}
