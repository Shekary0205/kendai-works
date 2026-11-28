/**
 * Google Drive 連携の画面から Edge Function を呼ぶための小さな道具。
 * ファイルの中身はサーバーがサービスアカウントで取り出して渡すので、
 * メンバー本人の Google アカウントに共有がなくてもアプリ内で見たり保存したりできる。
 */
import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
  modifiedTime?: string;
  createdTime?: string;
  size?: string;
  parentId?: string | null;
  /** 検索・最近の一覧で「どのフォルダにあるか」 */
  folderName?: string | null;
  /** Drive で最後に編集した人 (Google アカウントの表示名) */
  modifiedBy?: string | null;
  /** アプリから追加した人 */
  uploadedBy?: string | null;
}

export interface DrivePin {
  drive_file_id: string;
  name: string;
  mime_type: string;
  web_view_link?: string | null;
  pinned_at?: string;
}

export const pinToFile = (p: DrivePin): DriveFile => ({
  id: p.drive_file_id,
  name: p.name || '',
  mimeType: p.mime_type || '',
  webViewLink: p.web_view_link || undefined,
});

const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

/** 団体の Drive API を呼ぶ。失敗したときはサーバーの文を message に入れて投げる */
export async function driveApi<T = any>(organizationId: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await driveRaw(organizationId, path, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error || '通信に失敗しました');
  return json as T;
}

export async function driveRaw(organizationId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('ログインし直してください');
  const headers: Record<string, string> = { Authorization: `Bearer ${session.access_token}`, ...(init.headers as Record<string, string> || {}) };
  if (init.body && typeof init.body === 'string') headers['Content-Type'] = 'application/json';
  return fetch(`${apiBase}/organizations/${organizationId}${path}`, { ...init, headers });
}

/** ファイルの中身を受け取る (view: 見る用。Google ドキュメント類は PDF / download: 保存用) */
export async function fetchDriveContent(
  organizationId: string,
  fileId: string,
  mode: 'view' | 'download',
  signal?: AbortSignal,
  /** 一覧で分かっているファイル名 (サーバーの名前が読めないときに使う) */
  knownName?: string,
): Promise<{ blob: Blob; name: string; type: string }> {
  const hit = getCachedDriveContent(organizationId, fileId, mode);
  if (hit) return { blob: hit.blob, name: driveFileName(hit.name, knownName, hit.type), type: hit.type };
  const res = await driveRaw(organizationId, `/drive-file/${encodeURIComponent(fileId)}/content?mode=${mode}`, { signal });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json?.error || 'ファイルを取り出せませんでした');
  }
  const type = (res.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const rawName = res.headers.get('X-File-Name');
  let headerName = '';
  try { if (rawName) headerName = decodeURIComponent(rawName); } catch { /* そのまま */ }
  const blob = await res.blob();
  // 覚えておくのはサーバーの名前のまま (呼ぶ側ごとに一覧の名前で補う)
  putCachedDriveContent(organizationId, fileId, mode, { blob, name: headerName, type });
  return { blob, name: driveFileName(headerName, knownName, type), type };
}

const EXT_BY_TYPE: Record<string, string[]> = {
  'application/pdf': ['pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'application/msword': ['doc'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/heic': ['heic'],
  'video/mp4': ['mp4'],
  'video/quicktime': ['mov'],
  'audio/mpeg': ['mp3'],
  'audio/mp4': ['m4a'],
  'audio/x-m4a': ['m4a'],
  'text/plain': ['txt'],
  'text/csv': ['csv'],
  'application/zip': ['zip'],
};

/**
 * 保存・共有するときのファイル名。サーバーが付けた名前 (X-File-Name) が読めないとき
 * (ブラウザに見せる許可がサーバーの設定で上書きされている) は、一覧の名前に種類から拡張子を補う。
 * 拡張子が無いと iPhone などで「file」という開けないファイルになってしまう。
 */
export function driveFileName(headerName: string | null | undefined, knownName: string | null | undefined, type: string): string {
  const fromHeader = (headerName || '').trim();
  if (fromHeader && fromHeader !== 'file') return fromHeader;
  const base = (knownName || '').trim() || 'ファイル';
  const exts = EXT_BY_TYPE[(type || '').toLowerCase()];
  if (!exts) return base;
  const lower = base.toLowerCase();
  if (exts.some(e => lower.endsWith(`.${e}`))) return base;
  // 別のよく知られた拡張子が付いていれば (写真の .jpg と実際の種類の違いなど) そのまま
  const own = lower.match(/\.([a-z0-9]{2,5})$/)?.[1];
  if (own && Object.values(EXT_BY_TYPE).some(list => list.includes(own))) return base;
  return `${base}.${exts[0]}`;
}

/** Google のページで開く (フォームなど、アプリ内で開けないもの)。Google フォームは回答の画面で開く */
export function openInGoogle(file: DriveFile) {
  let url = file.webViewLink;
  if (!url || !(url.startsWith('https://docs.google.com/') || url.startsWith('https://drive.google.com/'))) return;
  if (file.mimeType === 'application/vnd.google-apps.form') url = url.replace(/\/edit(?=$|[?#])/, '/viewform');
  // window.open(…, 'noopener') は開けても null を返すので、戻り値では判定しない
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export type DriveKind = 'folder' | 'image' | 'pdf' | 'doc' | 'sheet' | 'slide' | 'video' | 'audio' | 'text' | 'form' | 'archive' | 'other';

export function driveKind(mime: string, name = ''): DriveKind {
  const m = (mime || '').toLowerCase();
  const n = name.toLowerCase();
  if (m === DRIVE_FOLDER_MIME) return 'folder';
  if (m === 'application/vnd.google-apps.form') return 'form';
  if (m === 'application/vnd.google-apps.document' || m.includes('wordprocessingml') || m === 'application/msword') return 'doc';
  if (m === 'application/vnd.google-apps.spreadsheet' || m.includes('spreadsheetml') || m === 'application/vnd.ms-excel' || m === 'text/csv') return 'sheet';
  if (m === 'application/vnd.google-apps.presentation' || m.includes('presentationml') || m === 'application/vnd.ms-powerpoint') return 'slide';
  if (m === 'application/pdf') return 'pdf';
  if (m.startsWith('image/') || m === 'application/vnd.google-apps.drawing') return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || /\.(txt|md|json|log)$/.test(n)) return 'text';
  if (/zip|rar|7z|tar|gzip/.test(m)) return 'archive';
  return 'other';
}

/** アプリ内でどう見せるか */
export type DriveViewMode = 'image' | 'pdf' | 'text' | 'video' | 'audio' | 'none' | 'google';

const SAFE_IMAGE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif'];
const SAFE_VIDEO = ['video/mp4', 'video/webm', 'video/quicktime'];
const SAFE_AUDIO = ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/ogg', 'audio/x-m4a'];

export function driveViewMode(file: DriveFile): DriveViewMode {
  const m = (file.mimeType || '').toLowerCase();
  if (m === 'application/vnd.google-apps.form' || m === 'application/vnd.google-apps.site' || m === 'application/vnd.google-apps.shortcut') return 'google';
  if (m === 'application/vnd.google-apps.document' || m === 'application/vnd.google-apps.spreadsheet'
    || m === 'application/vnd.google-apps.presentation' || m === 'application/vnd.google-apps.drawing') return 'pdf';
  if (m.startsWith('application/vnd.google-apps.')) return 'google';
  if (m === 'application/pdf') return 'pdf';
  if (SAFE_IMAGE.includes(m)) return 'image';
  if (SAFE_VIDEO.includes(m)) return 'video';
  if (SAFE_AUDIO.includes(m)) return 'audio';
  if (driveKind(m, file.name) === 'text' && m !== 'text/html' && m !== 'image/svg+xml') return 'text';
  return 'none';
}

/** 見る用に受け取った中身を、表示してよい種類の Blob に作り直す (HTML・SVG などは通さない) */
export function safePreviewBlob(blob: Blob, mode: DriveViewMode, type: string): Blob | null {
  const t = (type || '').toLowerCase();
  if (mode === 'image') return SAFE_IMAGE.includes(t) ? new Blob([blob], { type: t }) : null;
  if (mode === 'video') return SAFE_VIDEO.includes(t) ? new Blob([blob], { type: t }) : null;
  if (mode === 'audio') return SAFE_AUDIO.includes(t) ? new Blob([blob], { type: t }) : null;
  if (mode === 'pdf') return t === 'application/pdf' ? blob : null;
  return blob;
}

export function formatDriveSize(size?: string): string {
  if (!size) return '';
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

export function formatDriveDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return `今日 ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨日 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** フォルダID の取り出し (URL でも ID でもよい) */
export function extractDriveFolderId(input: string): string {
  const trimmed = input.trim();
  const m = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  const m2 = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m2) return m2[1];
  const m3 = trimmed.match(/\/drive\/u\/\d+\/folders\/([a-zA-Z0-9_-]+)/);
  if (m3) return m3[1];
  return /^[a-zA-Z0-9_-]+$/.test(trimmed) ? trimmed : '';
}

/** 新着ファイルの確認をサーバーに頼む (サーバー側で 10 分に 1 回までに絞る。結果は待たない) */
const _newFilesCheckedAt = new Map<string, number>();
export function requestDriveNewFilesCheck(organizationId: string) {
  // 同じ端末から何度も頼まない (ホームと Drive の画面の両方から呼ばれるため)
  const last = _newFilesCheckedAt.get(organizationId) || 0;
  if (Date.now() - last < 10 * 60_000) return;
  _newFilesCheckedAt.set(organizationId, Date.now());
  driveRaw(organizationId, '/drive-new-files/check', { method: 'POST', body: '{}' }).catch(() => { /* 失敗しても画面には関係ない */ });
}

// ===== 端末に覚えておく分 (開いたフォルダの中身・設定・道すじ・見たファイル) =====
// フォルダの中身は、一度読んだら (または先読みしたら) 次からはすぐ出し、古くなっていれば裏で取り直す。
// 画面を閉じても残るよう、メモリに加えて localStorage にも置く (団体・フォルダ・並び順ごと)。

export type DriveSort = 'name' | 'modified';
export interface DriveListEntry { files: DriveFile[]; next: string | null; at: number }

/** これより新しい中身は、開いても取り直さない (先読み直後の二重取得を避ける) */
export const DRIVE_LIST_FRESH_MS = 60_000;
const LS_LIST_PREFIX = 'kw-drive-cache2:';
const LS_LIST_INDEX = 'kw-drive-cache2-index';
const LS_LIST_MAX = 60;

const _listMem = new Map<string, DriveListEntry>();
const listKey = (org: string, folderId: string, sort: DriveSort) => `${org}:${folderId}:${sort}`;

function readIndex(): string[] {
  try { const v = JSON.parse(localStorage.getItem(LS_LIST_INDEX) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
function writeIndex(keys: string[]) {
  try { localStorage.setItem(LS_LIST_INDEX, JSON.stringify(keys)); } catch { /* ignore */ }
}

export function getDriveListCache(org: string, folderId: string, sort: DriveSort): DriveListEntry | null {
  const k = listKey(org, folderId, sort);
  const mem = _listMem.get(k);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(LS_LIST_PREFIX + k);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || !Array.isArray(v.files)) return null;
    // localStorage の分は「続き」の印を持たない (古い印は使えないことがあるため)。取り直しで付く
    const entry: DriveListEntry = { files: v.files, next: null, at: Number(v.at) || 0 };
    _listMem.set(k, entry);
    return entry;
  } catch { return null; }
}

export function setDriveListCache(org: string, folderId: string, sort: DriveSort, files: DriveFile[], next: string | null) {
  const k = listKey(org, folderId, sort);
  const at = Date.now();
  _listMem.set(k, { files, next, at });
  try {
    localStorage.setItem(LS_LIST_PREFIX + k, JSON.stringify({ files: files.slice(0, 200), at }));
    // 古いものから捨てて、置く数を抑える
    const idx = readIndex().filter(x => x !== k);
    idx.push(k);
    while (idx.length > LS_LIST_MAX) {
      const old = idx.shift();
      if (old) localStorage.removeItem(LS_LIST_PREFIX + old);
    }
    writeIndex(idx);
  } catch { /* 容量超過など。メモリの分は使える */ }
}

/** フォルダの中身が変わったとき (追加したとき) に、そのフォルダの覚えを捨てる */
export function dropDriveListCache(org: string, folderId: string) {
  for (const s of ['name', 'modified'] as DriveSort[]) {
    const k = listKey(org, folderId, s);
    _listMem.delete(k);
    try { localStorage.removeItem(LS_LIST_PREFIX + k); } catch { /* ignore */ }
  }
}

/** 団体の覚えを全部捨てる (更新ボタン・連携先の変更) */
export function clearDriveCache(org: string) {
  for (const k of Array.from(_listMem.keys())) if (k.startsWith(`${org}:`)) _listMem.delete(k);
  _contentMem.forEach((_, k) => { if (k.startsWith(`${org}:`)) _contentMem.delete(k); });
  _contentBytes = Array.from(_contentMem.values()).reduce((a, b) => a + b.blob.size, 0);
  try {
    const idx = readIndex();
    const keep = idx.filter(k => !k.startsWith(`${org}:`));
    idx.filter(k => k.startsWith(`${org}:`)).forEach(k => localStorage.removeItem(LS_LIST_PREFIX + k));
    writeIndex(keep);
    localStorage.removeItem(`kw-drive-paths:${org}`);
    // 前の版の覚え
    Object.keys(localStorage).filter(k => k.startsWith(`kw-drive-cache:${org}:`)).forEach(k => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

/** 連携の設定 (開いたときにすぐ一覧を出すため。中身は裏で確かめ直す) */
export function readDriveSettingsCache<T = any>(org: string): T | null {
  try { const raw = localStorage.getItem(`kw-drive-settings:${org}`); return raw ? JSON.parse(raw) as T : null; } catch { return null; }
}
export function writeDriveSettingsCache(org: string, value: unknown | null) {
  try {
    if (value == null) localStorage.removeItem(`kw-drive-settings:${org}`);
    else localStorage.setItem(`kw-drive-settings:${org}`, JSON.stringify(value));
  } catch { /* ignore */ }
}

/** フォルダまでの道すじ (ホームのピンからフォルダを開くとき、ルートを経由せずにすぐ出すため) */
type Crumb = { id: string; name: string };
export function readDrivePath(org: string, folderId: string): Crumb[] | null {
  try {
    const m = JSON.parse(localStorage.getItem(`kw-drive-paths:${org}`) || '{}');
    const v = m?.[folderId];
    return Array.isArray(v) && v.length > 0 ? v : null;
  } catch { return null; }
}
export function writeDrivePath(org: string, crumbs: Crumb[]) {
  if (crumbs.length === 0) return;
  const id = crumbs[crumbs.length - 1].id;
  try {
    const key = `kw-drive-paths:${org}`;
    const m = JSON.parse(localStorage.getItem(key) || '{}') || {};
    delete m[id];
    m[id] = crumbs;
    const keys = Object.keys(m);
    for (let i = 0; i < keys.length - 200; i++) delete m[keys[i]];
    localStorage.setItem(key, JSON.stringify(m));
  } catch { /* ignore */ }
}

/** 中のフォルダを先読みする (まとめて 1 回の通信)。覚えが新しいものは読まない */
const _prefetching = new Set<string>();
export async function prefetchDriveFolders(org: string, folderIds: string[], sort: DriveSort) {
  const now = Date.now();
  const ids = folderIds.filter(id => {
    const c = getDriveListCache(org, id, sort);
    return !(c && now - c.at < 5 * 60_000) && !_prefetching.has(listKey(org, id, sort));
  }).slice(0, 8);
  if (ids.length === 0) return;
  ids.forEach(id => _prefetching.add(listKey(org, id, sort)));
  try {
    const json = await driveApi<{ lists: Record<string, { files: DriveFile[]; nextPageToken: string | null }> }>(
      org, `/drive-list-batch?${new URLSearchParams({ folderIds: ids.join(','), sort })}`,
    );
    for (const [id, l] of Object.entries(json.lists || {})) {
      // 先読みしている間に開いて取り直した分があれば、そちらを優先する
      const cur = _listMem.get(listKey(org, id, sort));
      if (cur && cur.at > now) continue;
      setDriveListCache(org, id, sort, l.files || [], l.nextPageToken || null);
    }
  } catch { /* 先読みは失敗しても困らない (開いたときに読む) */ } finally {
    ids.forEach(id => _prefetching.delete(listKey(org, id, sort)));
  }
}

// 見たファイルの中身 (同じファイルをもう一度開いたときにすぐ出す)。メモリだけ、合計 60MB・10 分まで
const CONTENT_MEM_MAX_BYTES = 60 * 1024 * 1024;
const CONTENT_TTL_MS = 10 * 60_000;
const _contentMem = new Map<string, { blob: Blob; name: string; type: string; at: number }>();
let _contentBytes = 0;
export function getCachedDriveContent(org: string, fileId: string, mode: string) {
  const k = `${org}:${fileId}:${mode}`;
  const v = _contentMem.get(k);
  if (!v) return null;
  if (Date.now() - v.at > CONTENT_TTL_MS) { _contentMem.delete(k); _contentBytes -= v.blob.size; return null; }
  return v;
}
export function putCachedDriveContent(org: string, fileId: string, mode: string, v: { blob: Blob; name: string; type: string }) {
  if (v.blob.size > CONTENT_MEM_MAX_BYTES / 3) return;
  const k = `${org}:${fileId}:${mode}`;
  const old = _contentMem.get(k);
  if (old) { _contentMem.delete(k); _contentBytes -= old.blob.size; }
  _contentMem.set(k, { ...v, at: Date.now() });
  _contentBytes += v.blob.size;
  while (_contentBytes > CONTENT_MEM_MAX_BYTES && _contentMem.size > 0) {
    const [ok, ov] = _contentMem.entries().next().value as [string, { blob: Blob }];
    _contentMem.delete(ok);
    _contentBytes -= ov.blob.size;
  }
}

// 前の版の覚え (kw-drive-cache:…) は使わなくなったので、一度だけ片付ける
try {
  if (typeof localStorage !== 'undefined' && !localStorage.getItem('kw-drive-cache-v1-cleared')) {
    Object.keys(localStorage).filter(k => k.startsWith('kw-drive-cache:')).forEach(k => localStorage.removeItem(k));
    localStorage.setItem('kw-drive-cache-v1-cleared', '1');
  }
} catch { /* ignore */ }
