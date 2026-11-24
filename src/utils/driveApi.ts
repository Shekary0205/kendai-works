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
): Promise<{ blob: Blob; name: string; type: string }> {
  const res = await driveRaw(organizationId, `/drive-file/${encodeURIComponent(fileId)}/content?mode=${mode}`, { signal });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json?.error || 'ファイルを取り出せませんでした');
  }
  const type = (res.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const rawName = res.headers.get('X-File-Name');
  let name = 'file';
  try { if (rawName) name = decodeURIComponent(rawName); } catch { /* そのまま */ }
  const blob = await res.blob();
  return { blob, name, type };
}

/** 端末に保存する (中身をページとして開かせないよう、種類は「ただのデータ」にして渡す) */
export function saveBlobAs(blob: Blob, name: string) {
  const safe = new Blob([blob], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(safe);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
export function requestDriveNewFilesCheck(organizationId: string) {
  driveRaw(organizationId, '/drive-new-files/check', { method: 'POST', body: '{}' }).catch(() => { /* 失敗しても画面には関係ない */ });
}
