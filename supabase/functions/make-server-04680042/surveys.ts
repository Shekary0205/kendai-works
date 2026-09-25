/**
 * アンケート機能（再構築版）— Edge Function のルート定義
 *
 * 仕様: docs/specs/survey-rebuild-api.md（§0-§8）
 * 共有型 / 純関数: ./survey_schema.ts（編集禁止）
 * Google 取り込み: ./survey_google.ts
 * DB: supabase/migrations/028_survey_forms.sql（survey_forms / survey_form_responses / バケット survey-files）
 *
 * 設計メモ:
 *   - 旧実装は KV に配列を丸ごと read-modify-write していたため同時回答で消失した。
 *     本実装は回答を 1 行ずつ INSERT し、重複は UNIQUE (survey_id, dedupe_key) で弾く。
 *   - 認可はすべて Edge（service_role シングルトン）で行う。RLS には依存しない。
 *   - index.ts からは registerSurveyRoutes(app, deps) / deleteOrganizationSurveys() のみを呼ぶ。
 */
import type { Hono } from "npm:hono";
import {
  DEFAULT_CONFIRMATION_MESSAGE,
  allQuestions,
  coerceAnswers,
  defaultSettings,
  isBlockType,
  isEffectivelyClosed,
  isQuestionType,
  newId,
  normalizeLegacySections,
  parseGoogleFormUrl,
  parseSpreadsheetUrl,
  summarizeAll,
  validateAnswers,
  visibleQuestions,
} from "./survey_schema.ts";
import type {
  Answers,
  ColumnOverride,
  FileAcceptGroup,
  GoogleFormLink,
  Option,
  SurveyItem,
  SurveySchema,
  SurveySection,
  SurveySettings,
  ValidationRule,
} from "./survey_schema.ts";
import {
  fetchGoogleResponses,
  googleErrorToHttp,
  previewGoogleForm,
  stripGoogleUserSegment,
} from "./survey_google.ts";
import type { GoogleApiDeps } from "./survey_google.ts";

// ============================================================
// deps（index.ts から注入）
// ============================================================

export interface SurveyDeps {
  /** service_role シングルトン（引数は無視される） */
  createClient: () => any;
  createNotification: (
    supabase: any,
    userId: string,
    organizationId: string,
    type: string,
    title: string,
    message: string,
    senderId?: string,
    senderName?: string,
    relatedId?: string,
    link?: string,
  ) => Promise<void>;
  getGoogleAccessToken: () => Promise<string | null>;
  getGoogleServiceAccount: () => { client_email: string; private_key: string; token_uri?: string } | null;
  /** アクセストークンのキャッシュ破棄（任意）。401 の再試行に使う */
  resetGoogleToken?: () => void;
  fetchProfilesMap: (supabase: any, ids: (string | null | undefined)[]) => Promise<Map<string, any>>;
}

/** Hono のコンテキスト。パスを動的に組み立てるため型推論には頼らない */
type Ctx = any;

// ============================================================
// 定数
// ============================================================

/** ルートの prefix（既存の全 API と同じ） */
const P = "/make-server-04680042";

/** 設問画像・ファイル回答の保存先バケット（private） */
const BUCKET = 'survey-files';
/** アバター（プロフィール画像）の保存先バケット */
const AVATAR_BUCKET = 'chat-files';
/** 署名 URL の有効期限（秒） */
const SIGN_TTL = 3600;

// §7 サニタイズの上限
const MAX_SECTIONS = 50;
const MAX_ITEMS = 200;
const MAX_OPTIONS = 100;
const MAX_ROWS = 30;
const MAX_STR = 2000;
const MAX_SHORT_STR = 500;
const MAX_ID_LEN = 200;
const MAX_ID_LIST = 5000;
const MAX_GF_HEADERS = 500;

/** ファイル設問の上限（MB） */
const FILE_MAX_MB = 10;
/** 設問画像の上限（MB） */
const MEDIA_MAX_MB = 10;

/** Google 同期のスロットル（ミリ秒） */
const SYNC_THROTTLE_MS = 20_000;
/** リマインドの間隔（ミリ秒） */
const REMIND_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 通知ファンアウトの並列数 */
const FANOUT_CONCURRENCY = 8;

/** 回答一覧 1 ページの上限 */
const RESPONSE_LIMIT_MAX = 1000;
/** 集計・未回答者計算で読む回答の上限 */
const RESPONSE_SCAN_MAX = 20_000;
/** 一覧で読むアンケートの上限 */
const SURVEY_LIST_MAX = 500;

const SURVEY_COLS =
  'id, organization_id, title, description, source_type, schema, settings, google_form, status, closed_at, published_at, public_token, response_count, created_by, created_by_name, created_at, updated_at';

const RESPONSE_COLS =
  'id, survey_id, user_id, respondent_name, respondent_email, respondent_organization_id, respondent_organization_name, channel, answers, submitted_at, updated_at, external_response_id';

/** 通知タイプ */
const NOTIFY_SURVEY = 'survey';
const NOTIFY_SURVEY_RESPONSE = 'survey_response';

/** ファイル種別の判定表（§7） */
const FILE_ACCEPT_TABLE: Record<FileAcceptGroup, { mime: string[]; ext: string[] }> = {
  image: {
    mime: ['image/'],
    ext: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'svg', 'avif'],
  },
  pdf: { mime: ['application/pdf'], ext: ['pdf'] },
  document: {
    mime: [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.oasis.opendocument.text',
      'application/rtf',
      'text/plain',
    ],
    ext: ['doc', 'docx', 'txt', 'odt', 'rtf'],
  },
  spreadsheet: {
    mime: [
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.oasis.opendocument.spreadsheet',
      'text/csv',
    ],
    ext: ['xls', 'xlsx', 'csv', 'ods'],
  },
  presentation: {
    mime: [
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.oasis.opendocument.presentation',
    ],
    ext: ['ppt', 'pptx', 'odp'],
  },
  video: { mime: ['video/'], ext: ['mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v'] },
  audio: { mime: ['audio/'], ext: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'] },
  any: { mime: [], ext: [] },
};

const FILE_ACCEPT_GROUPS: FileAcceptGroup[] = [
  'image', 'pdf', 'document', 'spreadsheet', 'presentation', 'video', 'audio', 'any',
];

const VALIDATION_KINDS = ['length', 'number', 'email', 'url', 'regex'];

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// ============================================================
// 汎用ユーティリティ
// ============================================================

function nowIso(): string {
  return new Date().toISOString();
}

function isUuid(v: unknown): boolean {
  return typeof v === 'string' && UUID_RE.test(v);
}

function str(v: unknown, max = MAX_STR): string {
  if (v === undefined || v === null) return '';
  const s = typeof v === 'string' ? v : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

function optStr(v: unknown, max = MAX_STR): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = str(v, max);
  return s === '' ? undefined : s;
}

function toNum(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function clampInt(v: unknown, min: number, max: number, fallback?: number): number | undefined {
  const n = toNum(v);
  if (n === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString();
}

function uniqStrings(v: unknown, max = MAX_ID_LIST): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const s = x.trim();
    if (!s || s.length > MAX_ID_LEN || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** 並列数を絞ってすべて await する（通知のファンアウト用） */
async function runWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (const group of chunk(items, Math.max(1, limit))) {
    await Promise.all(group.map(async (it) => {
      try {
        await fn(it);
      } catch (e) {
        console.error('[surveys] fan-out task failed:', e);
      }
    }));
  }
}

function errMessage(e: unknown): string {
  if (!e) return 'unknown';
  if (typeof e === 'string') return e;
  const anyE = e as any;
  return anyE?.message || anyE?.error_description || anyE?.error || String(e);
}

// ============================================================
// Storage path の検証（§7 / 越境読み取りの防止）
//
// 回答 JSON の file 回答（`path`）と設問画像（`image_path`）はクライアント由来の
// 文字列なので、そのまま署名 URL を発行すると survey-files バケットの任意オブジェクトを
// 読めてしまう。保存時（write）に弾き、署名時（read）にも同じ前置詞で二重に確認する。
// ============================================================

/** バケット内の path として不正でないか（絶対パス / .. を含むものを除く） */
function isSafeStoragePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > MAX_SHORT_STR) return false;
  if (path.startsWith('/')) return false;
  return !path.split('/').includes('..');
}

/** 回答ファイルの保存先として許可する path か */
function isAllowedResponseFilePath(
  path: unknown,
  organizationId: string,
  surveyId: string,
  sourceType: string,
): boolean {
  if (typeof path !== 'string' || !path || path.length > MAX_SHORT_STR) return false;
  // Google ドライブ参照は Google フォーム型のみ
  if (path.startsWith('gdrive:')) return sourceType === 'google_form';
  if (!isSafeStoragePath(path)) return false;
  return path.startsWith(`${organizationId}/${surveyId}/responses/`);
}

/** 設問画像（image_block）の保存先として許可する path か（団体配下のみ） */
function isAllowedMediaPath(path: unknown, organizationId: string): boolean {
  if (!isSafeStoragePath(path)) return false;
  return path.startsWith(`${organizationId}/`);
}

/** 拡張子を安全な形で取り出す */
function safeExt(name: string, fallback = 'bin'): string {
  const base = (name || '').split('?')[0];
  const idx = base.lastIndexOf('.');
  if (idx < 0) return fallback;
  const ext = base.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  return ext || fallback;
}

// ============================================================
// 認証 / 認可
// ============================================================

/**
 * Authorization: Bearer <token> からユーザーを解決。匿名キーや無効トークンなら null。
 * index.ts の singleton は getUser をトークンのローカル検証に差し替えている (Auth サーバーに往復しない)。
 * そのため user_metadata はトークン発行時点の値 (最大 1 時間古い)。本人の名前などを記録するルートは getUserFresh を使う。
 */
async function getUser(c: Ctx, supabase: any): Promise<any | null> {
  try {
    const raw = c.req.header('Authorization') || '';
    const token = raw.split(' ')[1];
    if (!token) return null;
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user;
  } catch {
    return null;
  }
}

/**
 * getUser と同じだが、Auth サーバーに問い合わせて最新の user_metadata (名前など) を得る。
 * Auth サーバーの障害 (5xx / timeout) は例外のまま呼び出し元に投げる (ルートの catch で 500 になる)。
 * null (= 401 や匿名扱い) にすると、フロントがトークン更新と再送を繰り返したり、
 * ログイン中のメンバーの回答が匿名回答として保存されたりするため。
 */
async function getUserFresh(c: Ctx, supabase: any): Promise<any | null> {
  const raw = c.req.header('Authorization') || '';
  const token = raw.split(' ')[1];
  if (!token) return null;
  const lookup = supabase.auth.getUserFromAuthServer ?? supabase.auth.getUser.bind(supabase.auth);
  const { data, error } = await lookup(token);
  if (error || !data?.user) return null;
  return data.user;
}

/** 団体メンバーシップ（role / organization_name）。メンバーでなければ null */
async function getMembership(supabase: any, userId: string, organizationId: string): Promise<{ role: string; organization_name: string } | null> {
  if (!userId || !organizationId) return null;
  try {
    const { data, error } = await supabase
      .from('organization_members')
      .select('role, organization_name')
      .eq('user_id', userId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) {
      console.error('[surveys] getMembership error:', error);
      return null;
    }
    if (!data) return null;
    return { role: data.role || 'member', organization_name: data.organization_name || '' };
  } catch (e) {
    console.error('[surveys] getMembership exception:', e);
    return null;
  }
}

/** アンケート 1 件をロード（organization の突き合わせは呼び出し側） */
async function loadSurvey(supabase: any, surveyId: string): Promise<any | null> {
  if (!isUuid(surveyId)) return null;
  try {
    const { data, error } = await supabase
      .from('survey_forms')
      .select(SURVEY_COLS)
      .eq('id', surveyId)
      .maybeSingle();
    if (error) {
      console.error('[surveys] loadSurvey error:', error);
      return null;
    }
    return data || null;
  } catch (e) {
    console.error('[surveys] loadSurvey exception:', e);
    return null;
  }
}

/** public_token からアンケートをロード */
async function loadSurveyByToken(supabase: any, token: string): Promise<any | null> {
  if (!isUuid(token)) return null;
  try {
    const { data, error } = await supabase
      .from('survey_forms')
      .select(SURVEY_COLS)
      .eq('public_token', token)
      .maybeSingle();
    if (error) {
      console.error('[surveys] loadSurveyByToken error:', error);
      return null;
    }
    return data || null;
  } catch (e) {
    console.error('[surveys] loadSurveyByToken exception:', e);
    return null;
  }
}

/** 編集権限: 作成者 または 団体管理者 */
function canEdit(row: any, userId: string | null, role: string | null): boolean {
  if (!userId) return false;
  if (row?.created_by && row.created_by === userId) return true;
  return role === 'admin';
}

/** 結果閲覧: 作成者 / result_viewers / 団体管理者 */
function canViewResults(row: any, settings: StoredSettings, userId: string | null, role: string | null): boolean {
  if (!userId) return false;
  if (canEdit(row, userId, role)) return true;
  return (settings.result_viewers || []).includes(userId);
}

/** 送信先に含まれるか（target_type==='members' のとき） */
function isTargeted(row: any, settings: StoredSettings, userId: string | null): boolean {
  if (!userId) return false;
  if (settings.target_type !== 'members') return true;
  if (row?.created_by === userId) return true;
  return (settings.target_members || []).includes(userId);
}

/** アプリ内から回答できるか（§0） */
function canRespond(row: any, settings: StoredSettings, userId: string | null, isMember: boolean): boolean {
  if (!userId || !isMember) return false;
  if (!settings.allow_app_response) return false;
  if (isEffectivelyClosed({ status: row.status, settings } as any)) return false;
  return isTargeted(row, settings, userId);
}

/**
 * ホームの「未回答」バッジに数えるか。
 * Google フォーム型は回答が Google 側なので allow_app_response=false だが、
 * 「まだ回答していないアンケート」としては数えたいので対象に含める。
 */
function countsAsUnanswered(row: any, settings: StoredSettings, userId: string | null, isMember: boolean): boolean {
  if (!userId || !isMember) return false;
  if (isEffectivelyClosed({ status: row.status, settings } as any)) return false;
  if (!isTargeted(row, settings, userId)) return false;
  if (row.source_type === 'google_form') return true;
  return !!settings.allow_app_response;
}

// ============================================================
// schema / settings のサニタイズ（§7）
// ============================================================

export type StoredSettings = SurveySettings & { last_reminded_at?: string | null };

/** 保存済み schema を読む。version 2 でなければ旧形式として正規化（防御的） */
function readSchema(raw: any): SurveySchema {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.version === 2 && Array.isArray(raw.sections)) {
    return raw as SurveySchema;
  }
  const legacySections = raw && typeof raw === 'object' && Array.isArray(raw.sections)
    ? raw.sections
    : Array.isArray(raw) ? raw : [];
  try {
    return normalizeLegacySections(legacySections);
  } catch (e) {
    console.error('[surveys] normalizeLegacySections failed:', e);
    return { version: 2, sections: [] };
  }
}

/** 保存済み settings を読む（既知キーのみ、既定値にマージ） */
function readSettings(raw: any): StoredSettings {
  return sanitizeSettings(raw, null);
}

function sanitizeGoto(v: unknown): string | undefined {
  const s = optStr(v, MAX_ID_LEN);
  if (!s) return undefined;
  return s;
}

function sanitizeOption(raw: any): Option {
  const opt: Option = {
    id: str(raw?.id, MAX_ID_LEN) || newId('opt'),
    label: str(raw?.label, MAX_STR),
  };
  const goto = sanitizeGoto(raw?.goto);
  if (goto) opt.goto = goto;
  return opt;
}

function sanitizeValidation(raw: any): ValidationRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const kind = String(raw.kind || '');
  if (!VALIDATION_KINDS.includes(kind)) return undefined;
  const v: ValidationRule = { kind: kind as ValidationRule['kind'] };
  const min = toNum(raw.min);
  const max = toNum(raw.max);
  if (min !== undefined) v.min = min;
  if (max !== undefined) v.max = max;
  if (raw.integer === true) v.integer = true;
  const pattern = optStr(raw.pattern, MAX_SHORT_STR);
  if (pattern) v.pattern = pattern;
  const message = optStr(raw.message, MAX_SHORT_STR);
  if (message) v.message = message;
  return v;
}

function sanitizeGf(raw: any): SurveyItem['gf'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const gf: NonNullable<SurveyItem['gf']> = {};
  const formsItemId = optStr(raw.forms_item_id, MAX_ID_LEN);
  const formsQuestionId = optStr(raw.forms_question_id, MAX_ID_LEN);
  const header = optStr(raw.header, MAX_SHORT_STR);
  if (formsItemId) gf.forms_item_id = formsItemId;
  if (formsQuestionId) gf.forms_question_id = formsQuestionId;
  if (header) gf.header = header;
  if (raw.row_headers && typeof raw.row_headers === 'object' && !Array.isArray(raw.row_headers)) {
    const rh: Record<string, string> = {};
    let n = 0;
    for (const [k, v] of Object.entries(raw.row_headers as Record<string, unknown>)) {
      if (n >= MAX_ROWS * 2) break;
      if (typeof v !== 'string') continue;
      rh[str(k, MAX_ID_LEN)] = str(v, MAX_SHORT_STR);
      n += 1;
    }
    if (Object.keys(rh).length) gf.row_headers = rh;
  }
  if (raw.manual === true) gf.manual = true;
  return Object.keys(gf).length ? gf : undefined;
}

function sanitizeItem(raw: any, organizationId: string): SurveyItem | null {
  const type = String(raw?.type || '');
  if (!isQuestionType(type) && !isBlockType(type)) return null;

  const item: SurveyItem = {
    id: str(raw?.id, MAX_ID_LEN) || newId('q'),
    type: type as SurveyItem['type'],
    title: str(raw?.title, MAX_STR),
  };
  const description = optStr(raw?.description, MAX_STR);
  if (description) item.description = description;
  if (raw?.required === true) item.required = true;

  switch (type) {
    case 'single':
    case 'multiple':
    case 'dropdown': {
      const options = Array.isArray(raw?.options) ? raw.options.slice(0, MAX_OPTIONS) : [];
      item.options = options.map((o: any) => sanitizeOption(o));
      if (raw?.allow_other === true) item.allow_other = true;
      if (raw?.shuffle_options === true) item.shuffle_options = true;
      if (type === 'multiple') {
        const minSel = clampInt(raw?.min_select, 0, MAX_OPTIONS);
        const maxSel = clampInt(raw?.max_select, 0, MAX_OPTIONS);
        if (minSel !== undefined) item.min_select = minSel;
        if (maxSel !== undefined) item.max_select = maxSel;
      }
      break;
    }
    case 'linear_scale': {
      item.scale_min = toNum(raw?.scale_min) === 0 ? 0 : 1;
      item.scale_max = clampInt(raw?.scale_max, 2, 10, 5) as number;
      const lo = optStr(raw?.scale_min_label, MAX_SHORT_STR);
      const hi = optStr(raw?.scale_max_label, MAX_SHORT_STR);
      if (lo) item.scale_min_label = lo;
      if (hi) item.scale_max_label = hi;
      break;
    }
    case 'rating': {
      item.rating_max = clampInt(raw?.rating_max, 3, 10, 5) as number;
      const icon = String(raw?.rating_icon || 'star');
      item.rating_icon = icon === 'heart' || icon === 'thumb' ? icon : 'star';
      break;
    }
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      const rows = Array.isArray(raw?.rows) ? raw.rows.slice(0, MAX_ROWS) : [];
      const columns = Array.isArray(raw?.columns) ? raw.columns.slice(0, MAX_ROWS) : [];
      item.rows = rows.map((r: any) => ({
        id: str(r?.id, MAX_ID_LEN) || newId('row'),
        label: str(r?.label, MAX_STR),
      }));
      item.columns = columns.map((col: any) => ({
        id: str(col?.id, MAX_ID_LEN) || newId('col'),
        label: str(col?.label, MAX_STR),
      }));
      if (raw?.require_each_row === true) item.require_each_row = true;
      if (raw?.one_per_column === true) item.one_per_column = true;
      break;
    }
    case 'date': {
      item.include_year = raw?.include_year !== false;
      item.include_time = raw?.include_time === true;
      break;
    }
    case 'time': {
      item.time_mode = raw?.time_mode === 'duration' ? 'duration' : 'time';
      break;
    }
    case 'file': {
      item.file_max_count = clampInt(raw?.file_max_count, 1, 10, 1) as number;
      item.file_max_mb = clampInt(raw?.file_max_mb, 1, FILE_MAX_MB, FILE_MAX_MB) as number;
      const accept = Array.isArray(raw?.file_accept)
        ? raw.file_accept.filter((g: any) => FILE_ACCEPT_GROUPS.includes(g))
        : [];
      item.file_accept = (accept.length ? accept : ['any']) as FileAcceptGroup[];
      break;
    }
    case 'image_block': {
      const path = optStr(raw?.image_path, MAX_SHORT_STR);
      const alt = optStr(raw?.image_alt, MAX_SHORT_STR);
      // 他団体のオブジェクトを指す image_path は落とす（公開ページ経由の越境読み取り防止）
      if (path && isAllowedMediaPath(path, organizationId)) item.image_path = path;
      if (alt) item.image_alt = alt;
      // image_url は保存しない（読み取り時に署名 URL を付与する）
      break;
    }
    case 'video_block': {
      const videoUrl = optStr(raw?.video_url, MAX_SHORT_STR);
      if (videoUrl) item.video_url = videoUrl;
      break;
    }
    default:
      break;
  }

  if (type === 'short_text' || type === 'long_text') {
    const validation = sanitizeValidation(raw?.validation);
    if (validation) item.validation = validation;
    const placeholder = optStr(raw?.placeholder, MAX_SHORT_STR);
    if (placeholder) item.placeholder = placeholder;
  }

  const gf = sanitizeGf(raw?.gf);
  if (gf) item.gf = gf;

  return item;
}

function sanitizeSection(raw: any, index: number, organizationId: string): SurveySection {
  const items: SurveyItem[] = [];
  const srcItems = Array.isArray(raw?.items) ? raw.items.slice(0, MAX_ITEMS) : [];
  for (const it of srcItems) {
    const sanitized = sanitizeItem(it, organizationId);
    if (sanitized) items.push(sanitized);
  }
  const section: SurveySection = {
    id: str(raw?.id, MAX_ID_LEN) || newId('sec'),
    title: str(raw?.title, MAX_STR),
    items,
  };
  const description = optStr(raw?.description, MAX_STR);
  if (description) section.description = description;
  const next = sanitizeGoto(raw?.next);
  section.next = next || 'next';
  void index;
  return section;
}

/**
 * 保存前の schema サニタイズ（§7）。
 * organizationId は image_block の image_path 検証に使う（他団体のオブジェクトは落とす）。
 */
function sanitizeSchema(raw: any, organizationId: string): SurveySchema {
  const src = readSchema(raw);
  const sections = (src.sections || []).slice(0, MAX_SECTIONS).map((s, i) => sanitizeSection(s, i, organizationId));
  if (sections.length === 0) {
    sections.push({ id: newId('sec'), title: '', items: [], next: 'next' });
  }
  const out: SurveySchema = { version: 2, sections };
  if (Array.isArray(src.gf_headers)) {
    out.gf_headers = src.gf_headers.slice(0, MAX_GF_HEADERS).map((h) => str(h, MAX_SHORT_STR));
  }
  return out;
}

/** Google 連携の列設定（キーはヘッダー文字列）のサニタイズ。google_form に保存されるため上限を課す */
const MAX_COLUMN_OVERRIDES = 200;

function sanitizeColumnOverrides(raw: any): Record<string, ColumnOverride> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, ColumnOverride> = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_COLUMN_OVERRIDES) break;
    const key = str(k, MAX_SHORT_STR);
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const src = v as Record<string, unknown>;
    const ov: ColumnOverride = {};
    const type = String(src.type || '');
    if (isQuestionType(type)) ov.type = type as ColumnOverride['type'];
    if (src.hidden === true) ov.hidden = true;
    // 非表示にした設問を編集画面で復元表示するためのラベル
    const label = str(src.label, MAX_SHORT_STR);
    if (label) ov.label = label;
    if (Array.isArray(src.options)) {
      const options: string[] = [];
      const seen = new Set<string>();
      for (const o of src.options as unknown[]) {
        if (typeof o !== 'string') continue;
        const val = str(o, MAX_SHORT_STR);
        if (!val || seen.has(val)) continue;
        seen.add(val);
        options.push(val);
        if (options.length >= MAX_OPTIONS) break;
      }
      if (options.length) ov.options = options;
    }
    if (!ov.type && !ov.hidden && !ov.options) continue;
    out[key] = ov;
    n += 1;
  }
  return out;
}

/** 保存前の settings サニタイズ。base（既存値）にマージしてから既知キーだけ採用 */
function sanitizeSettings(raw: any, base: StoredSettings | null): StoredSettings {
  const merged: any = { ...(base || {}), ...(raw && typeof raw === 'object' ? raw : {}) };
  const d = defaultSettings();
  const out: StoredSettings = {
    accepting_responses: bool(merged.accepting_responses, d.accepting_responses),
    deadline: isoOrNull(merged.deadline),
    allow_app_response: bool(merged.allow_app_response, d.allow_app_response),
    allow_public_response: bool(merged.allow_public_response, d.allow_public_response),
    limit_one_response: bool(merged.limit_one_response, d.limit_one_response),
    allow_edit_after_submit: bool(merged.allow_edit_after_submit, d.allow_edit_after_submit),
    collect_email: bool(merged.collect_email, d.collect_email),
    show_progress: bool(merged.show_progress, d.show_progress),
    shuffle_questions: bool(merged.shuffle_questions, d.shuffle_questions),
    confirmation_message: str(merged.confirmation_message || DEFAULT_CONFIRMATION_MESSAGE, MAX_STR),
    target_type: merged.target_type === 'members' ? 'members' : 'all',
    target_members: uniqStrings(merged.target_members),
    result_viewers: uniqStrings(merged.result_viewers),
    anonymous_results: bool(merged.anonymous_results, d.anonymous_results),
    show_summary_to_respondents: bool(merged.show_summary_to_respondents, d.show_summary_to_respondents),
    notify_on_response: bool(merged.notify_on_response, d.notify_on_response),
    notify_on_publish: bool(merged.notify_on_publish, d.notify_on_publish),
  };
  const reminded = isoOrNull(merged.last_reminded_at);
  if (reminded) out.last_reminded_at = reminded;
  return out;
}

// ============================================================
// Storage（survey-files）
// ============================================================

/** 署名 URL をまとめて取得（path -> url） */
async function signPaths(supabase: any, paths: string[], bucket = BUCKET, expires = SIGN_TTL): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const uniq = Array.from(new Set(paths.filter((p) => typeof p === 'string' && p && !p.startsWith('gdrive:'))));
  for (const group of chunk(uniq, 100)) {
    try {
      const { data, error } = await supabase.storage.from(bucket).createSignedUrls(group, expires);
      if (error) {
        console.error('[surveys] createSignedUrls error:', error);
        continue;
      }
      for (const s of data || []) {
        if (s?.path && s?.signedUrl) map.set(s.path, s.signedUrl);
      }
    } catch (e) {
      console.error('[surveys] createSignedUrls exception:', e);
    }
  }
  return map;
}

/** 指定 prefix 配下のオブジェクトパスを再帰的に列挙 */
async function listStoragePaths(supabase: any, prefix: string, depth = 0): Promise<string[]> {
  if (depth > 5) return [];
  const folder = prefix.replace(/\/+$/, '');
  const out: string[] = [];
  let offset = 0;
  for (;;) {
    let entries: any[] = [];
    try {
      const { data, error } = await supabase.storage.from(BUCKET).list(folder, { limit: 100, offset });
      if (error) {
        console.error('[surveys] storage list error:', error);
        break;
      }
      entries = data || [];
    } catch (e) {
      console.error('[surveys] storage list exception:', e);
      break;
    }
    for (const e of entries) {
      const name = e?.name;
      if (!name) continue;
      const full = folder ? `${folder}/${name}` : name;
      const isFolder = e.id === null || e.id === undefined;
      if (isFolder) {
        out.push(...(await listStoragePaths(supabase, `${full}/`, depth + 1)));
      } else {
        out.push(full);
      }
    }
    if (entries.length < 100) break;
    offset += entries.length;
    if (offset > 5000) break;
  }
  return out;
}

/** 指定 prefix 配下を削除（best effort） */
async function removeStoragePrefix(supabase: any, prefix: string): Promise<number> {
  let removed = 0;
  try {
    const paths = await listStoragePaths(supabase, prefix);
    for (const group of chunk(paths, 100)) {
      try {
        const { error } = await supabase.storage.from(BUCKET).remove(group);
        if (error) console.error('[surveys] storage remove error:', error);
        else removed += group.length;
      } catch (e) {
        console.error('[surveys] storage remove exception:', e);
      }
    }
  } catch (e) {
    console.error('[surveys] removeStoragePrefix exception:', e);
  }
  return removed;
}

/**
 * 設問画像（image_block）に署名 URL を付ける。schema は破壊的に書き換えないようコピーする。
 * organizationId 配下でない path には署名しない（保存済み行を踏み台にされないための多層防御）。
 */
async function withSignedImages(supabase: any, schema: SurveySchema, organizationId: string): Promise<SurveySchema> {
  const paths: string[] = [];
  for (const sec of schema.sections || []) {
    for (const it of sec.items || []) {
      if (it.type === 'image_block' && isAllowedMediaPath(it.image_path, organizationId)) {
        paths.push(it.image_path as string);
      }
    }
  }
  if (paths.length === 0) return schema;
  const map = await signPaths(supabase, paths);
  return {
    ...schema,
    sections: (schema.sections || []).map((sec) => ({
      ...sec,
      items: (sec.items || []).map((it) => {
        if (it.type !== 'image_block' || !isAllowedMediaPath(it.image_path, organizationId)) return it;
        const url = map.get(it.image_path as string);
        return url ? { ...it, image_url: url } : it;
      }),
    })),
  };
}

/**
 * 匿名集計のとき、ファイル回答から回答者を特定できる情報を落とす。
 * アプリ内アップロードの path は `<org>/<survey>/responses/<user_id>/<uuid>.<ext>` で
 * 回答者の auth user_id がそのまま入っており、署名 URL にも同じパスが載るため、
 * name / size / type だけを残す（ダウンロードは不可になる）。
 */
function stripFileIdentity(answers: any): any {
  if (!answers || typeof answers !== 'object') return answers;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(answers as Record<string, unknown>)) {
    if (Array.isArray(value) && value.some((x) => x && typeof x === 'object' && typeof (x as any).path === 'string')) {
      out[key] = (value as any[]).map((f) => (f && typeof f === 'object')
        ? { name: str(f.name, MAX_SHORT_STR), size: toNum(f.size) ?? 0, type: str(f.type, MAX_SHORT_STR) }
        : f);
      continue;
    }
    out[key] = value;
  }
  return out;
}

function looksLikeFileArray(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && typeof (x as any).path === 'string');
}

/**
 * ファイル回答に署名 URL を付ける（responses の answers を直接書き換える）。
 * このアンケート配下（または Google フォーム型の gdrive:）以外の path には署名しない
 * （保存時にも弾いているが、旧データを踏み台にされないための多層防御）。
 */
async function signAnswerFiles(
  supabase: any,
  schema: SurveySchema,
  responses: any[],
  ctx: { organizationId: string; surveyId: string; sourceType: string },
): Promise<void> {
  const fileItemIds = new Set(allQuestions(schema).filter((q) => q.type === 'file').map((q) => q.id));
  const refs: any[] = [];
  for (const r of responses) {
    const answers = r?.answers;
    if (!answers || typeof answers !== 'object') continue;
    for (const [key, value] of Object.entries(answers as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      if (!fileItemIds.has(key) && !looksLikeFileArray(value)) continue;
      for (const f of value as any[]) {
        if (!f || typeof f !== 'object' || typeof f.path !== 'string' || !f.path) continue;
        if (!isAllowedResponseFilePath(f.path, ctx.organizationId, ctx.surveyId, ctx.sourceType)) continue;
        refs.push(f);
      }
    }
  }
  if (refs.length === 0) return;
  const storagePaths = refs.filter((f) => !String(f.path).startsWith('gdrive:')).map((f) => String(f.path));
  const map = await signPaths(supabase, storagePaths);
  for (const f of refs) {
    const path = String(f.path);
    if (path.startsWith('gdrive:')) {
      f.url = `https://drive.google.com/open?id=${path.slice('gdrive:'.length)}`;
    } else {
      const url = map.get(path);
      if (url) f.url = url;
    }
  }
}

// ============================================================
// アバター解決（プロフィール画像 → 署名 URL）
// ============================================================

/**
 * profile_image_url は auth のメタデータに入っている「発行済み URL」なので、
 * chat-files バケットのオブジェクトパスを取り出して 1 時間の署名 URL に貼り替える
 * （index.ts 旧実装の profileImagePath → chat-files 署名と同じ考え方）。
 */
function extractChatFilePath(url: string): string | null {
  if (!url) return null;
  const m = url.match(/\/storage\/v1\/object\/(?:sign|public|authenticated)\/chat-files\/([^?]+)/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

/** 回答者 user_id -> アバター署名 URL（無い場合は含めない） */
async function resolveAvatars(supabase: any, deps: SurveyDeps, responses: any[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = Array.from(new Set(responses.map((r) => r?.user_id).filter(Boolean))) as string[];
  if (ids.length === 0) return out;

  let profiles = new Map<string, any>();
  try {
    profiles = await deps.fetchProfilesMap(supabase, ids);
  } catch (e) {
    console.error('[surveys] fetchProfilesMap error:', e);
    return out;
  }

  const direct: Array<{ id: string; url: string }> = [];
  const needSign: Array<{ id: string; path: string }> = [];
  for (const id of ids) {
    const p = profiles.get(id);
    const raw: string = p?.user_metadata?.profileImageUrl || p?.user_metadata?.profile_image_url || '';
    if (!raw) continue;
    const path = extractChatFilePath(raw);
    if (path) needSign.push({ id, path });
    else if (/^https?:\/\//i.test(raw)) direct.push({ id, url: raw });
  }
  for (const d of direct) out.set(d.id, d.url);
  if (needSign.length) {
    const map = await signPaths(supabase, needSign.map((n) => n.path), AVATAR_BUCKET);
    for (const n of needSign) {
      const url = map.get(n.path);
      if (url) out.set(n.id, url);
    }
  }
  return out;
}

// ============================================================
// Survey 行 → API 形（派生値の付与）
// ============================================================

interface DecorateCtx {
  userId: string | null;
  /** survey の団体における呼び出しユーザーの role（メンバーでなければ null） */
  role: string | null;
  includeSchema?: boolean;
  schema?: SurveySchema;
  hasResponded?: boolean;
  myResponseId?: string | null;
  isForeign?: boolean;
  organizationName?: string;
}

function decorate(row: any, ctx: DecorateCtx): any {
  const settings = readSettings(row.settings);
  const schema = ctx.schema || readSchema(row.schema);
  const out: any = {
    id: row.id,
    organization_id: row.organization_id,
    title: row.title || '',
    description: row.description || '',
    source_type: row.source_type || 'native',
    settings,
    google_form: row.google_form || null,
    status: row.status,
    closed_at: row.closed_at || null,
    published_at: row.published_at || null,
    public_token: row.public_token,
    response_count: row.response_count || 0,
    created_by: row.created_by || null,
    created_by_name: row.created_by_name || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    question_count: allQuestions(schema).length,
    can_edit: canEdit(row, ctx.userId, ctx.role),
    can_view_results: canViewResults(row, settings, ctx.userId, ctx.role),
    is_effectively_closed: isEffectivelyClosed({ status: row.status, settings } as any),
  };
  if (ctx.includeSchema) out.schema = schema;
  if (ctx.hasResponded !== undefined) out.has_responded = ctx.hasResponded;
  if (ctx.myResponseId !== undefined) out.my_response_id = ctx.myResponseId;
  if (ctx.isForeign) out.is_foreign = true;
  if (ctx.organizationName !== undefined) out.organization_name = ctx.organizationName;
  return out;
}

function toResponsePayload(row: any): any {
  return {
    id: row.id,
    survey_id: row.survey_id,
    user_id: row.user_id || null,
    respondent_name: row.respondent_name || '',
    respondent_email: row.respondent_email || null,
    respondent_organization_id: row.respondent_organization_id || null,
    respondent_organization_name: row.respondent_organization_name || null,
    channel: row.channel || 'app',
    answers: row.answers || {},
    submitted_at: row.submitted_at,
    updated_at: row.updated_at,
    external_response_id: row.external_response_id || null,
  };
}

// ============================================================
// 回答の検証 / 保存
// ============================================================

interface ValidatedAnswers {
  ok: true;
  answers: Answers;
}
interface InvalidAnswers {
  ok: false;
  fieldErrors: Record<string, string>;
}

/** 回答 JSON 内のファイル参照を、このアンケート配下の path だけに絞る（§7 / 越境読み取り防止） */
function filterAnswerFilePaths(answers: Answers, ctx: SubmissionCtx): Answers {
  for (const [key, value] of Object.entries(answers)) {
    if (!Array.isArray(value)) continue;
    const arr = value as unknown[];
    // ファイル参照らしき配列だけを対象にする（multiple などの string[] は触らない）
    if (!arr.some((x) => x && typeof x === 'object' && typeof (x as any).path === 'string')) continue;
    const kept = arr.filter((x) =>
      x && typeof x === 'object' &&
      isAllowedResponseFilePath((x as any).path, ctx.organizationId, ctx.surveyId, ctx.sourceType)
    );
    if (kept.length) (answers as Record<string, unknown>)[key] = kept;
    else delete (answers as Record<string, unknown>)[key];
  }
  return answers;
}

interface SubmissionCtx {
  organizationId: string;
  surveyId: string;
  sourceType: string;
}

/** coerceAnswers → ファイル path の検証 → visibleQuestions → validateAnswers（§3） */
function validateSubmission(schema: SurveySchema, rawAnswers: unknown, ctx: SubmissionCtx): ValidatedAnswers | InvalidAnswers {
  const source = (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers))
    ? rawAnswers as Record<string, unknown>
    : {};
  const answers = filterAnswerFilePaths(coerceAnswers(schema, source), ctx);
  const items = visibleQuestions(schema, answers);
  const fieldErrors = validateAnswers(items, answers);
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return { ok: true, answers };
}

/** UNIQUE 違反のときに既存回答の ID を引く */
async function findExistingResponseId(supabase: any, surveyId: string, dedupeKey: string): Promise<string | null> {
  try {
    const { data } = await supabase
      .from('survey_form_responses')
      .select('id')
      .eq('survey_id', surveyId)
      .eq('dedupe_key', dedupeKey)
      .maybeSingle();
    return data?.id || null;
  } catch {
    return null;
  }
}

/** 回答総数 */
async function countResponses(supabase: any, surveyId: string): Promise<number> {
  try {
    const { count, error } = await supabase
      .from('survey_form_responses')
      .select('id', { count: 'exact', head: true })
      .eq('survey_id', surveyId);
    if (error) {
      console.error('[surveys] countResponses error:', error);
      return 0;
    }
    return count || 0;
  } catch (e) {
    console.error('[surveys] countResponses exception:', e);
    return 0;
  }
}

/** 回答をページングで全件読む（集計・未回答者算出用） */
async function fetchAllResponses(supabase: any, surveyId: string, columns = RESPONSE_COLS): Promise<any[]> {
  const out: any[] = [];
  let from = 0;
  const page = 1000;
  for (;;) {
    const { data, error } = await supabase
      .from('survey_form_responses')
      .select(columns)
      .eq('survey_id', surveyId)
      .order('submitted_at', { ascending: true })
      .range(from, from + page - 1);
    if (error) {
      console.error('[surveys] fetchAllResponses error:', error);
      break;
    }
    const rows = data || [];
    out.push(...rows);
    if (rows.length < page || out.length >= RESPONSE_SCAN_MAX) break;
    from += rows.length;
  }
  return out;
}

// ============================================================
// 通知（§6）
// ============================================================

/** 団体の全メンバー user_id */
async function listOrgMemberIds(supabase: any, organizationId: string): Promise<string[]> {
  const out: string[] = [];
  let from = 0;
  const page = 1000;
  for (;;) {
    const { data, error } = await supabase
      .from('organization_members')
      .select('user_id')
      .eq('organization_id', organizationId)
      .range(from, from + page - 1);
    if (error) {
      console.error('[surveys] listOrgMemberIds error:', error);
      break;
    }
    const rows = data || [];
    for (const r of rows) if (r?.user_id) out.push(r.user_id);
    if (rows.length < page) break;
    from += rows.length;
  }
  return Array.from(new Set(out));
}

/**
 * ids のうち指定団体のメンバーだけを（元の順序で）返す。
 * settings.target_members はクライアント由来なので、通知・プッシュのファンアウト直前に
 * 必ずここを通す（他団体のユーザーへ任意の文面のプッシュを送れてしまうため）。
 */
async function filterOrgMembers(supabase: any, organizationId: string, ids: string[]): Promise<string[]> {
  const candidates = ids.filter((id) => isUuid(id));
  if (candidates.length === 0) return [];
  const allowed = new Set<string>();
  for (const group of chunk(candidates, 200)) {
    try {
      const { data, error } = await supabase
        .from('organization_members')
        .select('user_id')
        .eq('organization_id', organizationId)
        .in('user_id', group);
      if (error) {
        console.error('[surveys] filterOrgMembers error:', error);
        continue;
      }
      for (const r of data || []) if (r?.user_id) allowed.add(r.user_id);
    } catch (e) {
      console.error('[surveys] filterOrgMembers exception:', e);
    }
  }
  return candidates.filter((id) => allowed.has(id));
}

/** ids のうち、どこかの団体に所属している実在ユーザーだけを返す（result_viewers 用） */
async function filterKnownUsers(supabase: any, ids: string[]): Promise<string[]> {
  const candidates = ids.filter((id) => isUuid(id));
  if (candidates.length === 0) return [];
  const known = new Set<string>();
  let queried = false;
  for (const group of chunk(candidates, 200)) {
    try {
      const { data, error } = await supabase
        .from('organization_members')
        .select('user_id')
        .in('user_id', group);
      if (error) {
        console.error('[surveys] filterKnownUsers error:', error);
        continue;
      }
      queried = true;
      for (const r of data || []) if (r?.user_id) known.add(r.user_id);
    } catch (e) {
      console.error('[surveys] filterKnownUsers exception:', e);
    }
  }
  // 全クエリが失敗したときに閲覧者を空にしてしまわない
  if (!queried) return candidates;
  return candidates.filter((id) => known.has(id));
}

/** 公開通知の送信先（target_type に応じて）。target_members は団体メンバーに絞る */
async function resolveNotifyTargets(supabase: any, row: any, settings: StoredSettings): Promise<string[]> {
  const ids = settings.target_type === 'members'
    ? await filterOrgMembers(supabase, row.organization_id, uniqStrings(settings.target_members))
    : await listOrgMemberIds(supabase, row.organization_id);
  return ids.filter((id) => id && id !== row.created_by);
}

/** 公開時のファンアウト通知（レスポンス前に await する） */
async function notifyPublished(
  supabase: any,
  deps: SurveyDeps,
  row: any,
  settings: StoredSettings,
  actor: { id?: string; name?: string },
): Promise<number> {
  try {
    // 既に周知済みの Google フォームを登録する場合など、通知を止めたいことがある
    if (settings.notify_on_publish === false) return 0;
    const targets = await resolveNotifyTargets(supabase, row, settings);
    if (targets.length === 0) return 0;
    const title = '新しいアンケート';
    const message = `「${row.title || '無題のアンケート'}」が公開されました`;
    await runWithConcurrency(targets, FANOUT_CONCURRENCY, async (uid) => {
      await deps.createNotification(
        supabase,
        uid,
        row.organization_id,
        NOTIFY_SURVEY,
        title,
        message,
        actor.id,
        actor.name,
        row.id,
        `survey:${row.id}`,
      );
    });
    return targets.length;
  } catch (e) {
    console.error('[surveys] notifyPublished error:', e);
    return 0;
  }
}

/**
 * 新着回答の通知（§6）。
 * 同じ (user_id, type, related_id) の未読があれば message / created_at を更新して増やさない。
 */
async function notifyNewResponse(
  supabase: any,
  deps: SurveyDeps,
  row: any,
  settings: StoredSettings,
  responderUserId: string | null,
  count: number,
): Promise<void> {
  try {
    if (!settings.notify_on_response) return;
    const recipients = Array.from(new Set([
      row.created_by,
      ...(settings.result_viewers || []),
    ].filter(Boolean) as string[])).filter((id) => id !== responderUserId);
    if (recipients.length === 0) return;

    const title = '新しい回答';
    const message = `「${row.title || '無題のアンケート'}」に回答がありました（${count}件）`;
    const link = `survey-results:${row.id}`;

    await runWithConcurrency(recipients, FANOUT_CONCURRENCY, async (uid) => {
      const { data: existing, error } = await supabase
        .from('notifications')
        .select('id')
        .eq('user_id', uid)
        .eq('type', NOTIFY_SURVEY_RESPONSE)
        .eq('related_id', row.id)
        .eq('is_read', false)
        .limit(1)
        .maybeSingle();
      if (error) console.error('[surveys] notifyNewResponse lookup error:', error);
      if (existing?.id) {
        const { error: upErr } = await supabase
          .from('notifications')
          .update({ title, message, link, created_at: nowIso() })
          .eq('id', existing.id);
        if (upErr) console.error('[surveys] notifyNewResponse update error:', upErr);
        return;
      }
      await deps.createNotification(
        supabase,
        uid,
        row.organization_id,
        NOTIFY_SURVEY_RESPONSE,
        title,
        message,
        undefined,
        undefined,
        row.id,
        link,
      );
    });
  } catch (e) {
    console.error('[surveys] notifyNewResponse error:', e);
  }
}

// ============================================================
// 未回答者
// ============================================================

interface NonRespondentResult {
  targets: string[];
  nonRespondents: Array<{ id: string; name: string }>;
}

/** 送信先メンバー − 回答者（Google 型はメールでも突合） */
async function computeNonRespondents(
  supabase: any,
  deps: SurveyDeps,
  row: any,
  settings: StoredSettings,
): Promise<NonRespondentResult> {
  // target_members はクライアント由来のため、団体メンバーに絞ってから未回答者を数える
  const targets = settings.target_type === 'members'
    ? await filterOrgMembers(supabase, row.organization_id, uniqStrings(settings.target_members))
    : await listOrgMemberIds(supabase, row.organization_id);

  const responses = await fetchAllResponses(supabase, row.id, 'id, user_id, respondent_email');
  const respondedIds = new Set<string>();
  const respondedEmails = new Set<string>();
  for (const r of responses) {
    if (r.user_id) respondedIds.add(r.user_id);
    if (r.respondent_email) respondedEmails.add(String(r.respondent_email).trim().toLowerCase());
  }

  let profiles = new Map<string, any>();
  try {
    profiles = await deps.fetchProfilesMap(supabase, targets);
  } catch (e) {
    console.error('[surveys] computeNonRespondents profiles error:', e);
  }

  const nonRespondents: Array<{ id: string; name: string }> = [];
  for (const id of targets) {
    if (respondedIds.has(id)) continue;
    const p = profiles.get(id);
    const email = String(p?.email || '').trim().toLowerCase();
    if (email && respondedEmails.has(email)) continue;
    nonRespondents.push({ id, name: p?.user_metadata?.name || p?.email || '' });
  }
  nonRespondents.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  return { targets, nonRespondents };
}

// ============================================================
// アップロード（multipart）
// ============================================================

interface UploadedFile {
  file: File;
  ext: string;
  sizeMb: number;
}

async function readMultipartFile(c: Ctx): Promise<{ file: File | null; fields: Record<string, string> }> {
  const fields: Record<string, string> = {};
  try {
    const fd = await c.req.formData();
    let file: File | null = null;
    for (const [key, value] of (fd as any).entries()) {
      if (value && typeof value === 'object' && typeof (value as any).arrayBuffer === 'function') {
        if (key === 'file' && !file) file = value as File;
      } else {
        fields[key] = String(value);
      }
    }
    return { file, fields };
  } catch (e) {
    console.error('[surveys] readMultipartFile error:', e);
    return { file: null, fields };
  }
}

/**
 * file_accept グループに合致するか。
 * MIME が申告されていれば MIME だけで判定し、拡張子は MIME が無い（または octet-stream の）
 * ときのフォールバックに限定する。OR 判定にすると `x.png` + `text/html` が通ってしまう。
 */
function isFileAccepted(file: File, groups: FileAcceptGroup[] | undefined): boolean {
  const accept = (groups && groups.length ? groups : ['any']) as FileAcceptGroup[];
  if (accept.includes('any')) return true;
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const useMime = !!mime && mime !== 'application/octet-stream';
  const ext = safeExt(file.name || '', '');
  for (const g of accept) {
    const table = FILE_ACCEPT_TABLE[g];
    if (!table) continue;
    if (useMime) {
      if (table.mime.some((m) => (m.endsWith('/') ? mime.startsWith(m) : mime === m))) return true;
      continue;
    }
    if (ext && table.ext.includes(ext)) return true;
  }
  return false;
}

/**
 * 保存する Content-Type は拡張子から引いた許可リスト値に正規化する。
 * クライアント申告値をそのまま保存すると、署名 URL 経由で Supabase のドメイン上に
 * 任意の HTML/JS をホストできてしまう（フィッシング・ストアド XSS の踏み台）。
 * SVG はスクリプトを含められるため、あえてダウンロード扱い（octet-stream）にする。
 */
const EXT_CONTENT_TYPE: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain', csv: 'text/csv', rtf: 'application/rtf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  mp4: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo', mkv: 'video/x-matroska',
  webm: 'video/webm', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  ogg: 'audio/ogg', flac: 'audio/flac',
};

function safeContentType(ext: string): string {
  return EXT_CONTENT_TYPE[(ext || '').toLowerCase()] || 'application/octet-stream';
}

/** 設問画像として受け付ける MIME か（SVG はスクリプトを含められるため除外） */
function isSafeImageUpload(file: File): boolean {
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  if (!mime.startsWith('image/')) return false;
  return mime !== 'image/svg+xml';
}

function describeAccept(groups: FileAcceptGroup[] | undefined): string {
  const labels: Record<FileAcceptGroup, string> = {
    image: '画像', pdf: 'PDF', document: '文書', spreadsheet: 'スプレッドシート',
    presentation: 'プレゼンテーション', video: '動画', audio: '音声', any: 'すべて',
  };
  const accept = (groups && groups.length ? groups : ['any']) as FileAcceptGroup[];
  return accept.map((g) => labels[g] || g).join('・');
}

/** 拡張子の無いファイル（iOS のカメラ等）向けに MIME から拡張子を補う */
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/heic': 'heic', 'image/heif': 'heif', 'image/bmp': 'bmp', 'image/avif': 'avif',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
};

function prepareUpload(file: File | null, maxMb: number): { ok: true; value: UploadedFile } | { ok: false; error: string } {
  if (!file || !file.size) return { ok: false, error: 'ファイルが選択されていません' };
  const sizeMb = file.size / (1024 * 1024);
  if (sizeMb > maxMb) return { ok: false, error: `ファイルサイズは ${maxMb}MB までです` };
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  const ext = safeExt(file.name || '', '') || MIME_TO_EXT[mime] || 'bin';
  return { ok: true, value: { file, ext, sizeMb } };
}

async function uploadToBucket(supabase: any, path: string, file: File, ext: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const { error } = await supabase.storage.from(BUCKET).upload(path, buf, {
      // クライアント申告の Content-Type は保存しない（任意 HTML のホスティング防止）
      contentType: safeContentType(ext),
      upsert: false,
    });
    if (error) {
      console.error('[surveys] upload error:', error);
      return { ok: false, error: 'ファイルのアップロードに失敗しました' };
    }
    return { ok: true };
  } catch (e) {
    console.error('[surveys] upload exception:', e);
    return { ok: false, error: 'ファイルのアップロードに失敗しました' };
  }
}

// ============================================================
// 一覧の収集（GET /surveys/:organizationId と /summary で共有）
// ============================================================

interface CollectedSurvey {
  row: any;
  settings: StoredSettings;
  schema: SurveySchema;
  isForeign: boolean;
  /** survey の団体における呼び出しユーザーの role */
  role: string | null;
  organizationName: string;
}

interface CollectResult {
  items: CollectedSurvey[];
  /** survey_id -> 自分の最新回答 ID */
  responded: Map<string, string>;
}

/**
 * Google フォーム型アンケートの「回答者メール突合」（§2）。
 * survey_id -> 自分の回答 ID。
 *
 * `.ilike()` は `_` / `%` がワイルドカードとして効いてしまう（`a_b@example.com` が
 * `axb@example.com` に一致する）ため、JS 側で小文字の完全一致にする
 * （computeNonRespondents と同じ判定）。
 */
async function findGoogleFormResponsesByEmail(
  supabase: any,
  surveyIds: string[],
  email: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const target = String(email || '').trim();
  if (!target || surveyIds.length === 0) return out;
  // LIKE のメタ文字（\ % _）をエスケープしてから ilike に渡す
  const pattern = target.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  for (const group of chunk(surveyIds, 100)) {
    try {
      const { data, error } = await supabase
        .from('survey_form_responses')
        .select('id, survey_id, respondent_email, submitted_at')
        .in('survey_id', group)
        .ilike('respondent_email', pattern)
        .order('submitted_at', { ascending: false })
        .limit(RESPONSE_LIMIT_MAX);
      if (error) {
        console.error('[surveys] gf responded lookup error:', error);
        continue;
      }
      const lower = target.toLowerCase();
      for (const r of data || []) {
        // ilike の結果を JS 側でも確認する（computeNonRespondents と同じ判定）
        if (String(r?.respondent_email || '').trim().toLowerCase() !== lower) continue;
        if (!out.has(r.survey_id)) out.set(r.survey_id, r.id);
      }
    } catch (e) {
      console.error('[surveys] gf responded lookup exception:', e);
    }
  }
  return out;
}

async function collectSurveysForUser(
  supabase: any,
  user: any,
  organizationId: string,
  membership: { role: string; organization_name: string },
): Promise<CollectResult> {
  const items: CollectedSurvey[] = [];

  // 自団体
  const { data: ownRows, error: ownErr } = await supabase
    .from('survey_forms')
    .select(SURVEY_COLS)
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: false })
    .limit(SURVEY_LIST_MAX);
  if (ownErr) console.error('[surveys] list own error:', ownErr);

  for (const row of ownRows || []) {
    const settings = readSettings(row.settings);
    const role = membership.role;
    // 下書きは作成者と管理者のみ
    if (row.status === 'draft' && !canEdit(row, user.id, role)) continue;
    // メンバー指定は対象者 / 作成者 / 管理者のみ
    if (settings.target_type === 'members' && !isTargeted(row, settings, user.id) && role !== 'admin') continue;
    items.push({
      row,
      settings,
      schema: readSchema(row.schema),
      isForeign: false,
      role,
      organizationName: membership.organization_name,
    });
  }

  // 他団体で結果閲覧者に指定されているもの
  try {
    const { data: foreignRows, error: foreignErr } = await supabase
      .from('survey_forms')
      .select(SURVEY_COLS)
      .contains('settings', { result_viewers: [user.id] })
      .neq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(200);
    if (foreignErr) console.error('[surveys] list foreign error:', foreignErr);

    const foreign = (foreignRows || []).filter((row: any) => row.status !== 'draft' || row.created_by === user.id);
    if (foreign.length > 0) {
      const orgIds = Array.from(new Set(foreign.map((r: any) => r.organization_id))) as string[];
      const orgNames = new Map<string, string>();
      // メンバー行をページングすると 1 団体で 1000 行を埋め尽くし他団体の名前が引けないため、
      // 団体ごとに 1 行だけ引く（orgIds は数件）
      await Promise.all(orgIds.map(async (id) => {
        try {
          const { data } = await supabase
            .from('organization_members')
            .select('organization_name')
            .eq('organization_id', id)
            .limit(1)
            .maybeSingle();
          orgNames.set(id, data?.organization_name || id);
        } catch (e) {
          console.error('[surveys] foreign org name error:', e);
          orgNames.set(id, id);
        }
      }));
      for (const row of foreign) {
        const settings = readSettings(row.settings);
        items.push({
          row,
          settings,
          schema: readSchema(row.schema),
          isForeign: true,
          role: null,
          organizationName: orgNames.get(row.organization_id) || row.organization_id,
        });
      }
    }
  } catch (e) {
    console.error('[surveys] list foreign exception:', e);
  }

  items.sort((a, b) => new Date(b.row.created_at).getTime() - new Date(a.row.created_at).getTime());

  // 自分の回答（1 クエリ）
  const responded = new Map<string, string>();
  const ids = items.map((i) => i.row.id);
  if (ids.length > 0) {
    try {
      const { data, error } = await supabase
        .from('survey_form_responses')
        .select('id, survey_id, submitted_at')
        .in('survey_id', ids)
        .eq('user_id', user.id)
        .order('submitted_at', { ascending: false });
      if (error) console.error('[surveys] list responded error:', error);
      for (const r of data || []) {
        if (!responded.has(r.survey_id)) responded.set(r.survey_id, r.id);
      }
    } catch (e) {
      console.error('[surveys] list responded exception:', e);
    }

    // Google フォーム型は回答者メールで突合（§2）
    const gfIds = items.filter((i) => i.row.source_type === 'google_form').map((i) => i.row.id);
    const byEmail = await findGoogleFormResponsesByEmail(supabase, gfIds, String(user.email || ''));
    for (const [surveyId, responseId] of byEmail) {
      if (!responded.has(surveyId)) responded.set(surveyId, responseId);
    }
  }

  return { items, responded };
}

// ============================================================
// 公開バリデーション / 複製
// ============================================================

function cleanSchemaForPublish(schema: SurveySchema): SurveySchema {
  return {
    ...schema,
    sections: (schema.sections || []).map((sec) => ({
      ...sec,
      items: (sec.items || []).map((it) => {
        const copy: SurveyItem = { ...it };
        if (Array.isArray(copy.options)) copy.options = copy.options.filter((o) => (o.label || '').trim() !== '');
        if (Array.isArray(copy.rows)) copy.rows = copy.rows.filter((r) => (r.label || '').trim() !== '');
        if (Array.isArray(copy.columns)) copy.columns = copy.columns.filter((col) => (col.label || '').trim() !== '');
        return copy;
      }),
    })),
  };
}

function validateForPublish(schema: SurveySchema, title: string): { ok: true; schema: SurveySchema } | { ok: false; error: string } {
  if (!String(title || '').trim()) return { ok: false, error: 'タイトルを入力してください' };
  const cleaned = cleanSchemaForPublish(schema);
  const questions = allQuestions(cleaned);
  if (questions.length === 0) return { ok: false, error: '設問を 1 つ以上追加してください' };
  for (const q of questions) {
    const label = (q.title || '').trim() ? `「${(q.title || '').trim()}」` : '無題の設問';
    if (q.type === 'single' || q.type === 'multiple' || q.type === 'dropdown') {
      if (!q.options || q.options.length === 0) {
        return { ok: false, error: `${label}の選択肢を 1 つ以上入力してください` };
      }
    }
    if (q.type === 'grid_single' || q.type === 'grid_multiple') {
      if (!q.rows || q.rows.length === 0 || !q.columns || q.columns.length === 0) {
        return { ok: false, error: `${label}の行と列を 1 つ以上入力してください` };
      }
    }
  }
  return { ok: true, schema: cleaned };
}

/** 設問 ID を振り直した複製を作る（セクション分岐も貼り替える） */
function duplicateSchema(schema: SurveySchema): SurveySchema {
  const sectionIdMap = new Map<string, string>();
  for (const sec of schema.sections || []) sectionIdMap.set(sec.id, newId('sec'));
  const remapGoto = (g?: string): string | undefined => {
    if (!g) return undefined;
    if (g === 'next' || g === 'submit') return g;
    return sectionIdMap.get(g) || 'next';
  };
  const sections: SurveySection[] = (schema.sections || []).map((sec) => ({
    id: sectionIdMap.get(sec.id) || newId('sec'),
    title: sec.title,
    description: sec.description,
    next: remapGoto(sec.next) || 'next',
    items: (sec.items || []).map((it) => {
      const copy: any = { ...it, id: newId('q') };
      if (Array.isArray(it.options)) {
        copy.options = it.options.map((o: Option) => {
          const opt: Option = { id: newId('opt'), label: o.label };
          const goto = remapGoto(o.goto);
          if (goto) opt.goto = goto;
          return opt;
        });
      }
      if (Array.isArray(it.rows)) copy.rows = it.rows.map((r) => ({ id: newId('row'), label: r.label }));
      if (Array.isArray(it.columns)) copy.columns = it.columns.map((col) => ({ id: newId('col'), label: col.label }));
      delete copy.gf;
      delete copy.image_url;
      return copy as SurveyItem;
    }),
  }));
  return { version: 2, sections };
}

// ============================================================
// Google リソースの帰属チェック（confused deputy 対策）
//
// サービスアカウントは全団体共通で、各団体の共有ドライブに共有されている。
// そのため団体 A のメンバーが団体 B の共有ドライブ上のフォーム / スプレッドシート ID を
// 渡すと、そのまま読み取って自団体に取り込めてしまう。
// 「共有ドライブ上にあり、かつ別の団体の共有ドライブに属する」ものだけを拒否する
// （個人ドライブのフォームは通常運用なので許可する）。
// ============================================================

/** 団体 → 共有ドライブ ID のキャッシュ（10 分） */
const DRIVE_ID_TTL_MS = 10 * 60 * 1000;
const _orgDriveIds = new Map<string, { driveId: string | null; exp: number }>();

/** Drive のファイルが属する共有ドライブ ID（個人ドライブなら null） */
async function driveFileDriveId(deps: SurveyDeps, fileId: string): Promise<{ ok: true; driveId: string | null } | { ok: false }> {
  try {
    const token = await deps.getGoogleAccessToken();
    if (!token) return { ok: false };
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,driveId&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) {
      await res.text().catch(() => '');
      return { ok: false };
    }
    const data = await res.json();
    return { ok: true, driveId: data?.driveId ? String(data.driveId) : null };
  } catch (e) {
    console.error('[surveys] driveFileDriveId error:', e);
    return { ok: false };
  }
}

async function orgDriveId(supabase: any, deps: SurveyDeps, organizationId: string): Promise<string | null> {
  const cached = _orgDriveIds.get(organizationId);
  if (cached && cached.exp > Date.now()) return cached.driveId;
  let driveId: string | null = null;
  try {
    const { data } = await supabase
      .from('organization_drive_settings')
      .select('root_folder_id')
      .eq('organization_id', organizationId)
      .maybeSingle();
    const root = data?.root_folder_id ? String(data.root_folder_id) : '';
    if (root) {
      const meta = await driveFileDriveId(deps, root);
      if (meta.ok) driveId = meta.driveId;
    }
  } catch (e) {
    console.error('[surveys] orgDriveId error:', e);
  }
  _orgDriveIds.set(organizationId, { driveId, exp: Date.now() + DRIVE_ID_TTL_MS });
  return driveId;
}

/** driveId を共有ドライブに持つ「別の団体」を探す */
async function findOtherOrgByDriveId(
  supabase: any,
  deps: SurveyDeps,
  driveId: string,
  exceptOrganizationId: string,
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('organization_drive_settings')
      .select('organization_id')
      .neq('organization_id', exceptOrganizationId)
      .limit(200);
    if (error) {
      console.error('[surveys] findOtherOrgByDriveId error:', error);
      return null;
    }
    for (const r of data || []) {
      const otherId = r?.organization_id ? String(r.organization_id) : '';
      if (!otherId) continue;
      if ((await orgDriveId(supabase, deps, otherId)) === driveId) return otherId;
    }
  } catch (e) {
    console.error('[surveys] findOtherOrgByDriveId exception:', e);
  }
  return null;
}

/** 取り込み対象が他団体の共有ドライブのものでないか確認する */
async function assertGoogleResourceAllowed(
  supabase: any,
  deps: SurveyDeps,
  organizationId: string,
  fileIds: Array<string | null | undefined>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ids = Array.from(new Set(fileIds.filter((v): v is string => !!v)));
  if (ids.length === 0) return { ok: true };
  const own = await orgDriveId(supabase, deps, organizationId);
  // 自団体の共有ドライブが分からない（Drive 連携未設定）ときは帰属を判定できないので通す。
  // ここで弾くと、共有ドライブ上のフォームを使う未設定の団体を壊してしまう。
  if (!own) return { ok: true };
  for (const id of ids) {
    const meta = await driveFileDriveId(deps, id);
    // 判定不能（Drive API エラー）と個人ドライブは許可（実際の読み取りは Forms/Sheets 側で検証される）
    if (!meta.ok || !meta.driveId) continue;
    if (own === meta.driveId) continue;
    const other = await findOtherOrgByDriveId(supabase, deps, meta.driveId, organizationId);
    if (other) {
      return {
        ok: false,
        error: 'ほかの団体の共有ドライブにあるフォーム / スプレッドシートは取り込めません',
      };
    }
  }
  return { ok: true };
}

// ============================================================
// Google 同期（§5.3）
// ============================================================

interface SyncOk {
  ok: true;
  imported: number;
  total: number;
  syncedAt: string;
  warnings: string[];
}
interface SyncFail {
  ok: false;
  status: number;
  error: string;
  retryAfter?: number;
}

async function updateGoogleLink(supabase: any, surveyId: string, link: GoogleFormLink): Promise<void> {
  try {
    const { error } = await supabase
      .from('survey_forms')
      .update({ google_form: link, updated_at: nowIso() })
      .eq('id', surveyId);
    if (error) console.error('[surveys] updateGoogleLink error:', error);
  } catch (e) {
    console.error('[surveys] updateGoogleLink exception:', e);
  }
}

async function runGoogleSync(
  supabase: any,
  deps: SurveyDeps,
  row: any,
  opts: { force?: boolean } = {},
): Promise<SyncOk | SyncFail> {
  const link: GoogleFormLink | null = row.google_form || null;
  if (row.source_type !== 'google_form' || !link) {
    return { ok: false, status: 400, error: 'Google フォーム連携が設定されていません' };
  }

  // 20 秒スロットル
  if (!opts.force && link.last_synced_at) {
    const last = Date.parse(link.last_synced_at);
    if (!Number.isNaN(last)) {
      const elapsed = Date.now() - last;
      if (elapsed < SYNC_THROTTLE_MS) {
        return {
          ok: false,
          status: 429,
          error: '同期は 20 秒に 1 回までです',
          retryAfter: Math.max(1, Math.ceil((SYNC_THROTTLE_MS - elapsed) / 1000)),
        };
      }
    }
  }

  const schema = readSchema(row.schema);
  const gdeps: GoogleApiDeps = {
    getGoogleAccessToken: deps.getGoogleAccessToken,
    getGoogleServiceAccount: deps.getGoogleServiceAccount,
    resetGoogleToken: deps.resetGoogleToken,
  };
  const sa = deps.getGoogleServiceAccount();
  const saEmail = sa?.client_email || null;

  const result = await fetchGoogleResponses(gdeps, link, schema);
  const syncedAt = nowIso();

  if (!result.ok) {
    const mapped = googleErrorToHttp(result, saEmail);
    await updateGoogleLink(supabase, row.id, { ...link, last_synced_at: syncedAt, last_sync_error: mapped.error });
    return { ok: false, status: mapped.status, error: mapped.error };
  }

  const before = await countResponses(supabase, row.id);
  const rows = result.responses
    .filter((r) => r && r.external_response_id)
    .map((r) => ({
      survey_id: row.id,
      organization_id: row.organization_id,
      user_id: null,
      respondent_name: str(r.respondent_name, MAX_SHORT_STR),
      respondent_email: r.respondent_email ? str(r.respondent_email, MAX_SHORT_STR) : null,
      channel: 'google_form',
      dedupe_key: `gf:${r.external_response_id}`,
      external_response_id: str(r.external_response_id, MAX_ID_LEN),
      answers: r.answers || {},
      submitted_at: isoOrNull(r.submitted_at) || syncedAt,
      updated_at: syncedAt,
    }));

  const warnings = [...(result.warnings || [])];

  // 同一バッチ内に同じ dedupe_key があると PostgreSQL が
  // «ON CONFLICT DO UPDATE command cannot affect row a second time»（21000）を投げ、
  // その INSERT 文全体（最大 500 件）がロールバックする。後勝ちで 1 件に畳む。
  const byKey = new Map<string, any>();
  for (const r of rows) byKey.set(r.dedupe_key, r);
  const deduped = Array.from(byKey.values());
  if (deduped.length !== rows.length) {
    warnings.push(`重複する回答 ${rows.length - deduped.length} 件をまとめました`);
  }

  for (const group of chunk(deduped, 500)) {
    try {
      const { error } = await supabase
        .from('survey_form_responses')
        .upsert(group, { onConflict: 'survey_id,dedupe_key' });
      if (error) {
        console.error('[surveys] google sync upsert error:', error);
        warnings.push(`一部の回答を保存できませんでした: ${error.message || error.code || 'unknown'}`);
      }
    } catch (e) {
      console.error('[surveys] google sync upsert exception:', e);
      warnings.push('一部の回答を保存できませんでした');
    }
  }

  const after = await countResponses(supabase, row.id);

  // Google 側で削除された回答（＝今回取得したキー集合に無い既存行）は DB に残り続ける。
  // 勝手に消すと上限件数で切り詰めた分まで消えるため、件数を警告するに留める。
  const truncated = warnings.some((w) => w.includes('のみ取り込みました'));
  if (!truncated && deduped.length > 0) {
    try {
      const { data: existingKeys, error: keyErr } = await supabase
        .from('survey_form_responses')
        .select('dedupe_key')
        .eq('survey_id', row.id)
        .eq('channel', 'google_form')
        .limit(5000);
      if (keyErr) console.error('[surveys] google sync stale check error:', keyErr);
      const fetched = new Set(deduped.map((r) => r.dedupe_key));
      const stale = (existingKeys || []).filter((r: any) => r?.dedupe_key && !fetched.has(r.dedupe_key)).length;
      if (stale > 0) {
        warnings.push(`Google 側に見つからない回答が ${stale} 件あります（Google 側で削除された可能性があります）`);
      }
    } catch (e) {
      console.error('[surveys] google sync stale check exception:', e);
    }
  }

  await updateGoogleLink(supabase, row.id, { ...link, last_synced_at: syncedAt, last_sync_error: null });

  return {
    ok: true,
    imported: Math.max(0, after - before),
    total: deduped.length,
    syncedAt,
    warnings,
  };
}

// ============================================================
// ルート登録
// ============================================================

export function registerSurveyRoutes(app: Hono, deps: SurveyDeps): void {
  const gdeps = (): GoogleApiDeps => ({
    getGoogleAccessToken: deps.getGoogleAccessToken,
    getGoogleServiceAccount: deps.getGoogleServiceAccount,
    resetGoogleToken: deps.resetGoogleToken,
  });

  // ----------------------------------------------------------
  // §2 一覧（静的セグメントを :surveyId より先に登録する）
  // ----------------------------------------------------------

  // ホームカード用の軽量サマリ
  app.get(`${P}/surveys/:organizationId/summary`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const { items, responded } = await collectSurveysForUser(supabase, user, organizationId, membership);
      const pending = items.filter((i) =>
        !responded.has(i.row.id) && countsAsUnanswered(i.row, i.settings, user.id, !i.isForeign)
      );
      return c.json({
        success: true,
        unansweredCount: pending.length,
        items: pending.slice(0, 5).map((i) => ({
          id: i.row.id,
          title: i.row.title || '',
          deadline: i.settings.deadline || null,
        })),
      });
    } catch (error) {
      console.error('[surveys] summary error:', error);
      return c.json({ error: `アンケートの取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // Google サービスアカウントの設定状況
  app.get(`${P}/surveys/:organizationId/google-config`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const sa = deps.getGoogleServiceAccount();
      return c.json({
        success: true,
        configured: !!sa,
        serviceAccountEmail: sa?.client_email || null,
      });
    } catch (error) {
      console.error('[surveys] google-config error:', error);
      return c.json({ error: `設定の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // Google フォームのプレビュー（§5）
  app.post(`${P}/surveys/:organizationId/google-form/preview`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const body = await c.req.json().catch(() => ({}));
      const formUrl = str(body?.formUrl, 1000).trim();
      if (!formUrl) return c.json({ error: 'Google フォームの URL を入力してください' }, 400);
      const spreadsheetUrl = optStr(body?.spreadsheetUrl, 1000) || null;
      const columnOverrides = sanitizeColumnOverrides(body?.columnOverrides);

      // 取り込み対象がほかの団体の共有ドライブのものでないか確認する（§5 / confused deputy 対策）
      const guard = await assertGoogleResourceAllowed(supabase, deps, organizationId, [
        parseGoogleFormUrl(stripGoogleUserSegment(formUrl))?.form_id,
        spreadsheetUrl ? parseSpreadsheetUrl(stripGoogleUserSegment(spreadsheetUrl))?.spreadsheet_id : null,
      ]);
      if (!guard.ok) return c.json({ error: guard.error }, 403);
      const sa = deps.getGoogleServiceAccount();
      const preview = await previewGoogleForm(gdeps(), { formUrl, spreadsheetUrl, columnOverrides });
      if (!preview.ok) {
        const mapped = googleErrorToHttp(preview, sa?.client_email || null);
        return c.json({ error: mapped.error }, mapped.status);
      }

      return c.json({
        success: true,
        preview: {
          title: preview.title,
          description: preview.description,
          link: preview.link,
          schema: preview.schema,
          mode: preview.mode,
          warnings: preview.warnings || [],
          responseCount: preview.responseCount,
        },
      });
    } catch (error) {
      console.error('[surveys] google preview error:', error);
      return c.json({ error: `Google フォームの読み込みに失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // Google フォームを登録（＝公開）（§5）
  app.post(`${P}/surveys/:organizationId/google-form`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const body = await c.req.json().catch(() => ({}));
      const formUrl = str(body?.formUrl, 1000).trim();
      if (!formUrl) return c.json({ error: 'Google フォームの URL を入力してください' }, 400);
      const spreadsheetUrl = optStr(body?.spreadsheetUrl, 1000) || null;
      const columnOverrides = sanitizeColumnOverrides(body?.columnOverrides);

      // 取り込み対象がほかの団体の共有ドライブのものでないか確認する（§5 / confused deputy 対策）
      const guard = await assertGoogleResourceAllowed(supabase, deps, organizationId, [
        parseGoogleFormUrl(stripGoogleUserSegment(formUrl))?.form_id,
        spreadsheetUrl ? parseSpreadsheetUrl(stripGoogleUserSegment(spreadsheetUrl))?.spreadsheet_id : null,
      ]);
      if (!guard.ok) return c.json({ error: guard.error }, 403);
      const sa = deps.getGoogleServiceAccount();
      const preview = await previewGoogleForm(gdeps(), { formUrl, spreadsheetUrl, columnOverrides });
      if (!preview.ok) {
        const mapped = googleErrorToHttp(preview, sa?.client_email || null);
        return c.json({ error: mapped.error }, mapped.status);
      }

      const settings = sanitizeSettings({
        ...(body?.settings && typeof body.settings === 'object' ? body.settings : {}),
        // 回答は Google 側で行う
        allow_app_response: false,
        allow_public_response: false,
      }, null);

      const now = nowIso();
      const insertRow = {
        organization_id: organizationId,
        title: str(body?.title, MAX_STR) || str(preview.title, MAX_STR) || 'Google フォーム',
        description: str(body?.description, MAX_STR) || str(preview.description, MAX_STR),
        source_type: 'google_form',
        schema: sanitizeSchema(preview.schema, organizationId),
        settings,
        google_form: preview.link,
        status: 'active',
        published_at: now,
        created_by: user.id,
        created_by_name: user.user_metadata?.name || user.email || '',
        updated_at: now,
      };

      const { data: created, error: insErr } = await supabase
        .from('survey_forms')
        .insert(insertRow)
        .select(SURVEY_COLS)
        .single();
      if (insErr || !created) {
        console.error('[surveys] google-form insert error:', insErr);
        return c.json({ error: 'アンケートの作成に失敗しました' }, 500);
      }

      // 登録直後に 1 回同期
      const sync = await runGoogleSync(supabase, deps, created, { force: true });
      const syncPayload = sync.ok
        ? { imported: sync.imported, total: sync.total, syncedAt: sync.syncedAt, warnings: sync.warnings }
        : { imported: 0, total: 0, warnings: [sync.error] };

      // 公開通知（settings.notify_on_publish が false なら 0 件）
      const notified = await notifyPublished(supabase, deps, created, settings, {
        id: user.id,
        name: user.user_metadata?.name || user.email || '',
      });

      const fresh = (await loadSurvey(supabase, created.id)) || created;
      return c.json({
        success: true,
        notified,
        survey: decorate(fresh, { userId: user.id, role: membership.role, includeSchema: true }),
        sync: syncPayload,
      });
    } catch (error) {
      console.error('[surveys] google-form register error:', error);
      return c.json({ error: `Google フォームの登録に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // アンケート一覧
  app.get(`${P}/surveys/:organizationId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const { items, responded } = await collectSurveysForUser(supabase, user, organizationId, membership);

      let unansweredCount = 0;
      const surveys = items.map((i) => {
        const myResponseId = responded.get(i.row.id) || null;
        if (!myResponseId && countsAsUnanswered(i.row, i.settings, user.id, !i.isForeign)) unansweredCount += 1;
        return decorate(i.row, {
          userId: user.id,
          role: i.role,
          includeSchema: false,
          schema: i.schema,
          hasResponded: !!myResponseId,
          myResponseId,
          isForeign: i.isForeign,
          organizationName: i.organizationName,
        });
      });

      return c.json({ success: true, surveys, unansweredCount });
    } catch (error) {
      console.error('[surveys] list error:', error);
      return c.json({ error: `アンケート一覧の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // アンケート作成（下書き）
  app.post(`${P}/surveys/:organizationId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const body = await c.req.json().catch(() => ({}));
      const now = nowIso();
      const insertRow = {
        organization_id: organizationId,
        title: str(body?.title, MAX_STR),
        description: str(body?.description, MAX_STR),
        source_type: body?.source_type === 'google_form' ? 'google_form' : 'native',
        schema: sanitizeSchema(body?.schema, organizationId),
        settings: sanitizeSettings(body?.settings, null),
        status: 'draft',
        created_by: user.id,
        created_by_name: user.user_metadata?.name || user.email || '',
        updated_at: now,
      };

      const { data: created, error: insErr } = await supabase
        .from('survey_forms')
        .insert(insertRow)
        .select(SURVEY_COLS)
        .single();
      if (insErr || !created) {
        console.error('[surveys] create error:', insErr);
        return c.json({ error: 'アンケートの作成に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        survey: decorate(created, { userId: user.id, role: membership.role, includeSchema: true }),
      });
    } catch (error) {
      console.error('[surveys] create error:', error);
      return c.json({ error: `アンケートの作成に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // ----------------------------------------------------------
  // §2 本体（:surveyId 配下）
  // ----------------------------------------------------------

  // 1 件取得
  app.get(`${P}/surveys/:organizationId/:surveyId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const callerMembership = await getMembership(supabase, user.id, organizationId);
      if (!callerMembership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);

      const settings = readSettings(row.settings);
      const isForeign = row.organization_id !== organizationId;
      let role: string | null = callerMembership.role;
      let organizationName = callerMembership.organization_name;
      if (isForeign) {
        const ownerMembership = await getMembership(supabase, user.id, row.organization_id);
        role = ownerMembership?.role || null;
        organizationName = ownerMembership?.organization_name || '';
        if (!organizationName) {
          const { data: om } = await supabase
            .from('organization_members')
            .select('organization_name')
            .eq('organization_id', row.organization_id)
            .limit(1)
            .maybeSingle();
          organizationName = om?.organization_name || row.organization_id;
        }
        // 他団体のものは結果閲覧者 / 作成者 / その団体のメンバーだけが見られる
        if (!role && !canViewResults(row, settings, user.id, role)) {
          return c.json({ error: 'このアンケートを閲覧する権限がありません' }, 403);
        }
      }

      if (row.status === 'draft' && !canEdit(row, user.id, role)) {
        return c.json({ error: 'アンケートが見つかりません' }, 404);
      }
      if (settings.target_type === 'members' && !isTargeted(row, settings, user.id)
        && !canViewResults(row, settings, user.id, role)) {
        return c.json({ error: 'このアンケートの対象者ではありません' }, 403);
      }

      const schema = await withSignedImages(supabase, readSchema(row.schema), row.organization_id);

      // 自分の回答
      let myResponseId: string | null = null;
      try {
        const { data } = await supabase
          .from('survey_form_responses')
          .select('id')
          .eq('survey_id', row.id)
          .eq('user_id', user.id)
          .order('submitted_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        myResponseId = data?.id || null;
      } catch { /* ignore */ }

      // Google フォーム型の回答は user_id が NULL なので、一覧と同じくメールでも突合する（§2）
      if (!myResponseId && row.source_type === 'google_form') {
        const byEmail = await findGoogleFormResponsesByEmail(supabase, [row.id], String(user.email || ''));
        myResponseId = byEmail.get(row.id) || null;
      }

      return c.json({
        success: true,
        survey: decorate(row, {
          userId: user.id,
          role,
          includeSchema: true,
          schema,
          hasResponded: !!myResponseId,
          myResponseId,
          isForeign,
          organizationName,
        }),
      });
    } catch (error) {
      console.error('[surveys] get error:', error);
      return c.json({ error: `アンケートの取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 部分更新（ビルダーの自動保存）
  app.put(`${P}/surveys/:organizationId/:surveyId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを編集する権限がありません' }, 403);
      }

      const body = await c.req.json().catch(() => ({}));
      const patch: any = { updated_at: nowIso() };
      if (body?.title !== undefined) patch.title = str(body.title, MAX_STR);
      if (body?.description !== undefined) patch.description = str(body.description, MAX_STR);
      if (body?.schema !== undefined) patch.schema = sanitizeSchema(body.schema, row.organization_id);
      if (body?.settings !== undefined) patch.settings = sanitizeSettings(body.settings, readSettings(row.settings));

      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update(patch)
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] update error:', upErr);
        return c.json({ error: 'アンケートの保存に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: true }),
        updated_at: updated.updated_at,
      });
    } catch (error) {
      console.error('[surveys] update error:', error);
      return c.json({ error: `アンケートの保存に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 削除
  app.delete(`${P}/surveys/:organizationId/:surveyId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを削除する権限がありません' }, 403);
      }

      // Storage（best effort）
      await removeStoragePrefix(supabase, `${row.organization_id}/${row.id}/`);

      // 関連通知
      try {
        const { error: nErr } = await supabase.from('notifications').delete().eq('related_id', row.id);
        if (nErr) console.error('[surveys] delete notifications error:', nErr);
      } catch (e) {
        console.error('[surveys] delete notifications exception:', e);
      }

      const { error: delErr } = await supabase.from('survey_forms').delete().eq('id', row.id);
      if (delErr) {
        console.error('[surveys] delete error:', delErr);
        return c.json({ error: 'アンケートの削除に失敗しました' }, 500);
      }
      return c.json({ success: true });
    } catch (error) {
      console.error('[surveys] delete error:', error);
      return c.json({ error: `アンケートの削除に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開
  app.post(`${P}/surveys/:organizationId/:surveyId/publish`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを公開する権限がありません' }, 403);
      }

      const schema = readSchema(row.schema);
      const validation = validateForPublish(schema, row.title || '');
      if (!validation.ok) return c.json({ error: validation.error }, 400);

      const settings = readSettings(row.settings);
      const isFirstPublish = !row.published_at;
      const now = nowIso();
      const patch: any = {
        status: 'active',
        schema: validation.schema,
        settings: { ...settings, accepting_responses: true },
        closed_at: null,
        updated_at: now,
      };
      if (isFirstPublish) patch.published_at = now;

      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update(patch)
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] publish error:', upErr);
        return c.json({ error: 'アンケートの公開に失敗しました' }, 500);
      }

      let notified = 0;
      if (isFirstPublish) {
        notified = await notifyPublished(supabase, deps, updated, readSettings(updated.settings), {
          id: user.id,
          name: user.user_metadata?.name || user.email || '',
        });
      }

      return c.json({
        success: true,
        notified,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: true }),
      });
    } catch (error) {
      console.error('[surveys] publish error:', error);
      return c.json({ error: `アンケートの公開に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 締切
  app.post(`${P}/surveys/:organizationId/:surveyId/close`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを締め切る権限がありません' }, 403);
      }

      const settings = readSettings(row.settings);
      const now = nowIso();
      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update({
          status: 'closed',
          closed_at: now,
          settings: { ...settings, accepting_responses: false },
          updated_at: now,
        })
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] close error:', upErr);
        return c.json({ error: 'アンケートの締切に失敗しました' }, 500);
      }

      // 締切済みアンケートの未読通知を既読化（既存挙動踏襲）
      try {
        const { error: nErr } = await supabase
          .from('notifications')
          .update({ is_read: true })
          .in('type', [NOTIFY_SURVEY])
          .eq('related_id', row.id)
          .eq('is_read', false);
        if (nErr) console.error('[surveys] close notifications error:', nErr);
      } catch (e) {
        console.error('[surveys] close notifications exception:', e);
      }

      return c.json({
        success: true,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: true }),
      });
    } catch (error) {
      console.error('[surveys] close error:', error);
      return c.json({ error: `アンケートの締切に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 再開
  app.post(`${P}/surveys/:organizationId/:surveyId/reopen`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを再開する権限がありません' }, 403);
      }

      const settings = readSettings(row.settings);
      const now = nowIso();
      const nextSettings: StoredSettings = { ...settings, accepting_responses: true };
      // 期限切れのまま再開しても締切扱いになるため、過去の deadline は解除する
      if (nextSettings.deadline && Date.parse(nextSettings.deadline) <= Date.now()) nextSettings.deadline = null;

      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update({ status: 'active', closed_at: null, settings: nextSettings, updated_at: now })
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] reopen error:', upErr);
        return c.json({ error: 'アンケートの再開に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: true }),
      });
    } catch (error) {
      console.error('[surveys] reopen error:', error);
      return c.json({ error: `アンケートの再開に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 複製（テンプレート）
  app.post(`${P}/surveys/:organizationId/:surveyId/duplicate`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const surveyId = c.req.param('surveyId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);
      const membership = await getMembership(supabase, user.id, organizationId);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const settingsForCheck = readSettings(row.settings);
      if (row.organization_id !== organizationId) {
        const ownerMembership = await getMembership(supabase, user.id, row.organization_id);
        if (!canViewResults(row, settingsForCheck, user.id, ownerMembership?.role || null)) {
          return c.json({ error: 'このアンケートを複製する権限がありません' }, 403);
        }
      } else {
        // 同一団体でも GET と同じ可視性ゲートを通す
        // （複製結果は全設問を含めて返るため、見られない下書き / 非対象を読めてしまう）
        if (row.status === 'draft' && !canEdit(row, user.id, membership.role)) {
          return c.json({ error: 'アンケートが見つかりません' }, 404);
        }
        if (settingsForCheck.target_type === 'members'
          && !isTargeted(row, settingsForCheck, user.id)
          && !canViewResults(row, settingsForCheck, user.id, membership.role)) {
          return c.json({ error: 'このアンケートを複製する権限がありません' }, 403);
        }
      }

      const settings = readSettings(row.settings);
      const nextSettings = sanitizeSettings({
        ...settings,
        accepting_responses: true,
        last_reminded_at: null,
      }, null);

      const now = nowIso();
      const insertRow = {
        organization_id: organizationId,
        title: `${row.title || '無題のアンケート'}のコピー`.slice(0, MAX_STR),
        description: row.description || '',
        source_type: 'native',
        schema: sanitizeSchema(duplicateSchema(readSchema(row.schema)), organizationId),
        settings: nextSettings,
        google_form: null,
        status: 'draft',
        created_by: user.id,
        created_by_name: user.user_metadata?.name || user.email || '',
        updated_at: now,
      };

      const { data: created, error: insErr } = await supabase
        .from('survey_forms')
        .insert(insertRow)
        .select(SURVEY_COLS)
        .single();
      if (insErr || !created) {
        console.error('[surveys] duplicate error:', insErr);
        return c.json({ error: 'アンケートの複製に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        survey: decorate(created, { userId: user.id, role: membership.role, includeSchema: true }),
      });
    } catch (error) {
      console.error('[surveys] duplicate error:', error);
      return c.json({ error: `アンケートの複製に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 結果閲覧者の更新
  app.put(`${P}/surveys/:organizationId/:surveyId/viewers`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: '閲覧者を変更する権限がありません' }, 403);
      }

      const body = await c.req.json().catch(() => ({}));
      // 他団体横断は仕様だが、実在しない / 形式不正な user_id は弾く（通知の踏み台防止）
      const viewerIds = await filterKnownUsers(supabase, uniqStrings(body?.viewerIds));
      const settings = readSettings(row.settings);
      const nextSettings: StoredSettings = { ...settings, result_viewers: viewerIds };

      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update({ settings: nextSettings, updated_at: nowIso() })
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] viewers error:', upErr);
        return c.json({ error: '閲覧者の更新に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        result_viewers: viewerIds,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: false }),
      });
    } catch (error) {
      console.error('[surveys] viewers error:', error);
      return c.json({ error: `閲覧者の更新に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開リンク（トークン）
  app.post(`${P}/surveys/:organizationId/:surveyId/share-link`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      // 他団体のアンケート ID を投げて public_token を抜き取れないよう、パスの団体と突き合わせる
      if (row.organization_id !== organizationId) {
        return c.json({ error: 'アンケートが見つかりません' }, 404);
      }
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      // GET /surveys/:organizationId/:surveyId と同じ可視性ゲート
      const settings = readSettings(row.settings);
      if (row.status === 'draft' && !canEdit(row, user.id, membership.role)) {
        return c.json({ error: 'アンケートが見つかりません' }, 404);
      }
      if (settings.target_type === 'members' && !isTargeted(row, settings, user.id)
        && !canViewResults(row, settings, user.id, membership.role)) {
        return c.json({ error: 'このアンケートの対象者ではありません' }, 403);
      }

      return c.json({ success: true, token: row.public_token, url: null });
    } catch (error) {
      console.error('[surveys] share-link error:', error);
      return c.json({ error: `共有リンクの取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 未回答者一覧
  app.get(`${P}/surveys/:organizationId/:surveyId/non-respondents`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      const settings = readSettings(row.settings);
      if (!canViewResults(row, settings, user.id, membership?.role || null)) {
        return c.json({ error: '結果を閲覧する権限がありません' }, 403);
      }

      const { targets, nonRespondents } = await computeNonRespondents(supabase, deps, row, settings);
      return c.json({
        success: true,
        targets: targets.length,
        nonRespondents,
        lastRemindedAt: settings.last_reminded_at || null,
      });
    } catch (error) {
      console.error('[surveys] non-respondents error:', error);
      return c.json({ error: `未回答者の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // リマインド送信
  app.post(`${P}/surveys/:organizationId/:surveyId/remind`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'リマインドを送る権限がありません' }, 403);
      }

      const settings = readSettings(row.settings);
      if (row.status === 'draft') return c.json({ error: '公開前のアンケートにはリマインドを送れません' }, 400);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: '締め切られたアンケートにはリマインドを送れません' }, 400);
      }

      const lastReminded = settings.last_reminded_at ? Date.parse(settings.last_reminded_at) : NaN;
      if (!Number.isNaN(lastReminded) && Date.now() - lastReminded < REMIND_INTERVAL_MS) {
        return c.json({
          error: 'リマインドは 24 時間に 1 回までです',
          nextAllowedAt: new Date(lastReminded + REMIND_INTERVAL_MS).toISOString(),
        }, 429);
      }

      const { nonRespondents } = await computeNonRespondents(supabase, deps, row, settings);
      const targetIds = nonRespondents.map((n) => n.id).filter((id) => id !== row.created_by);

      const title = '回答のお願い';
      const message = `「${row.title || '無題のアンケート'}」がまだ未回答です`;
      await runWithConcurrency(targetIds, FANOUT_CONCURRENCY, async (uid) => {
        await deps.createNotification(
          supabase,
          uid,
          row.organization_id,
          NOTIFY_SURVEY,
          title,
          message,
          user.id,
          user.user_metadata?.name || user.email || '',
          row.id,
          `survey:${row.id}`,
        );
      });

      const remindedAt = nowIso();
      const nextSettings: StoredSettings = { ...settings, last_reminded_at: remindedAt };
      const { error: upErr } = await supabase
        .from('survey_forms')
        .update({ settings: nextSettings, updated_at: remindedAt })
        .eq('id', row.id);
      if (upErr) console.error('[surveys] remind settings update error:', upErr);

      return c.json({
        success: true,
        notified: targetIds.length,
        nextAllowedAt: new Date(Date.parse(remindedAt) + REMIND_INTERVAL_MS).toISOString(),
      });
    } catch (error) {
      console.error('[surveys] remind error:', error);
      return c.json({ error: `リマインドの送信に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 設問画像のアップロード
  app.post(`${P}/surveys/:organizationId/:surveyId/media`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを編集する権限がありません' }, 403);
      }

      const { file } = await readMultipartFile(c);
      const prepared = prepareUpload(file, MEDIA_MAX_MB);
      if (!prepared.ok) return c.json({ error: prepared.error }, 400);
      // MIME を必須にする（拡張子フォールバックだと x.png + text/html が通る）
      if (!isSafeImageUpload(prepared.value.file)) {
        return c.json({ error: '画像ファイル（SVG を除く）を選択してください' }, 400);
      }

      const path = `${row.organization_id}/${row.id}/media/${crypto.randomUUID()}.${prepared.value.ext}`;
      const uploaded = await uploadToBucket(supabase, path, prepared.value.file, prepared.value.ext);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 500);

      const signed = await signPaths(supabase, [path]);
      return c.json({ success: true, path, url: signed.get(path) || null });
    } catch (error) {
      console.error('[surveys] media upload error:', error);
      return c.json({ error: `画像のアップロードに失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // ----------------------------------------------------------
  // §3 回答（アプリ内）
  // ----------------------------------------------------------

  // 回答の送信
  app.post(`${P}/surveys/:organizationId/:surveyId/respond`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const organizationId = c.req.param('organizationId');
      const surveyId = c.req.param('surveyId');
      const user = await getUserFresh(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const settings = readSettings(row.settings);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: 'このアンケートは締め切られています' }, 400);
      }
      if (!settings.allow_app_response) {
        return c.json({ error: 'このアンケートはアプリ内から回答できません' }, 403);
      }
      if (!isTargeted(row, settings, user.id)) {
        return c.json({ error: 'このアンケートの回答対象者ではありません' }, 403);
      }

      const body = await c.req.json().catch(() => ({}));
      const schema = readSchema(row.schema);
      const validated = validateSubmission(schema, body?.answers, {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      if (!validated.ok) {
        return c.json({ error: '入力内容を確認してください', fieldErrors: validated.fieldErrors }, 400);
      }

      // 回答者の所属団体（§3: organization_members から解決する。自称は採用しない）
      const claimedOrgId = str(body?.respondentOrganizationId, MAX_ID_LEN) || organizationId || row.organization_id;
      let respondentOrgId = row.organization_id;
      let respondentOrgName: string | null = membership.organization_name || null;
      if (claimedOrgId !== row.organization_id) {
        const m = await getMembership(supabase, user.id, claimedOrgId);
        if (m) {
          respondentOrgId = claimedOrgId;
          respondentOrgName = m.organization_name || null;
        }
      }

      const dedupeKey = settings.limit_one_response ? `user:${user.id}` : `id:${crypto.randomUUID()}`;
      const now = nowIso();
      const payload = {
        survey_id: row.id,
        organization_id: row.organization_id,
        user_id: user.id,
        respondent_name: str(user.user_metadata?.name || user.email || '', MAX_SHORT_STR),
        respondent_email: user.email || null,
        respondent_organization_id: respondentOrgId,
        respondent_organization_name: respondentOrgName,
        channel: 'app',
        dedupe_key: dedupeKey,
        answers: validated.answers,
        submitted_at: now,
        updated_at: now,
      };

      const { data: created, error: insErr } = await supabase
        .from('survey_form_responses')
        .insert(payload)
        .select('id')
        .single();
      if (insErr) {
        if (insErr.code === '23505') {
          const responseId = await findExistingResponseId(supabase, row.id, dedupeKey);
          return c.json({ error: '既に回答済みです', responseId }, 409);
        }
        console.error('[surveys] respond insert error:', insErr);
        return c.json({ error: '回答の送信に失敗しました' }, 500);
      }

      const count = await countResponses(supabase, row.id);
      await notifyNewResponse(supabase, deps, row, settings, user.id, count);

      return c.json({ success: true, responseId: created?.id });
    } catch (error) {
      console.error('[surveys] respond error:', error);
      return c.json({ error: `回答の送信に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 自分の回答（編集画面の初期値）
  app.get(`${P}/surveys/:organizationId/:surveyId/my-response`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const { data, error } = await supabase
        .from('survey_form_responses')
        .select(RESPONSE_COLS)
        .eq('survey_id', row.id)
        .eq('user_id', user.id)
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        console.error('[surveys] my-response error:', error);
        return c.json({ error: '回答の取得に失敗しました' }, 500);
      }
      if (!data) return c.json({ success: true, response: null });

      const response = toResponsePayload(data);
      await signAnswerFiles(supabase, readSchema(row.schema), [response], {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      return c.json({ success: true, response });
    } catch (error) {
      console.error('[surveys] my-response error:', error);
      return c.json({ error: `回答の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 回答一覧（結果画面）
  app.get(`${P}/surveys/:organizationId/:surveyId/responses`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      let row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      const settings = readSettings(row.settings);
      if (!canViewResults(row, settings, user.id, membership?.role || null)) {
        return c.json({ error: '結果を閲覧する権限がありません' }, 403);
      }

      const limit = Math.min(RESPONSE_LIMIT_MAX, Math.max(1, clampInt(c.req.query('limit'), 1, RESPONSE_LIMIT_MAX, 200) as number));
      const offset = Math.max(0, clampInt(c.req.query('offset'), 0, 1_000_000, 0) as number);

      // Google フォーム型は ?sync=1 で同期してから返す（20 秒スロットル込み）
      const warnings: string[] = [];
      if (c.req.query('sync') === '1' && row.source_type === 'google_form') {
        const sync = await runGoogleSync(supabase, deps, row, {});
        if (sync.ok) warnings.push(...sync.warnings);
        else if (sync.status !== 429) warnings.push(sync.error);
        row = (await loadSurvey(supabase, surveyId)) || row;
      }

      const { data, error, count } = await supabase
        .from('survey_form_responses')
        .select(RESPONSE_COLS, { count: 'exact' })
        .eq('survey_id', row.id)
        .order('submitted_at', { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) {
        console.error('[surveys] responses error:', error);
        return c.json({ error: '回答一覧の取得に失敗しました' }, 500);
      }

      const schema = await withSignedImages(supabase, readSchema(row.schema), row.organization_id);
      const responses = (data || []).map(toResponsePayload);
      await signAnswerFiles(supabase, schema, responses, {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });

      const isOwnerOrAdmin = canEdit(row, user.id, membership?.role || null);
      if (settings.anonymous_results && !isOwnerOrAdmin) {
        for (const r of responses) {
          r.respondent_name = '匿名';
          r.respondent_email = null;
          r.user_id = null;
          r.respondent_avatar_url = null;
          // 所属からの絞り込みを防ぐ
          r.respondent_organization_id = null;
          r.respondent_organization_name = null;
          // Google 型の外部 ID はメール由来のハッシュなので伏せる
          r.external_response_id = null;
          // ファイル回答の path / 署名 URL には回答者の user_id が入る（.../responses/<uid>/...）
          r.answers = stripFileIdentity(r.answers);
        }
      } else {
        const avatars = await resolveAvatars(supabase, deps, responses);
        for (const r of responses) {
          r.respondent_avatar_url = (r.user_id && avatars.get(r.user_id)) || null;
        }
      }

      return c.json({
        success: true,
        survey: decorate(row, {
          userId: user.id,
          role: membership?.role || null,
          includeSchema: true,
          schema,
        }),
        responses,
        total: count || 0,
        warnings,
      });
    } catch (error) {
      console.error('[surveys] responses error:', error);
      return c.json({ error: `回答一覧の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 自分の回答を更新
  app.put(`${P}/surveys/:organizationId/:surveyId/responses/:responseId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const responseId = c.req.param('responseId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!membership) return c.json({ error: 'この団体のメンバーではありません' }, 403);

      const settings = readSettings(row.settings);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: 'このアンケートは締め切られています' }, 400);
      }
      if (!settings.allow_edit_after_submit) {
        return c.json({ error: '送信後の編集は許可されていません' }, 403);
      }
      if (!isUuid(responseId)) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const { data: existing, error: findErr } = await supabase
        .from('survey_form_responses')
        .select('id')
        .eq('id', responseId)
        .eq('survey_id', row.id)
        .eq('user_id', user.id)
        .maybeSingle();
      if (findErr) console.error('[surveys] response update lookup error:', findErr);
      if (!existing) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const body = await c.req.json().catch(() => ({}));
      const validated = validateSubmission(readSchema(row.schema), body?.answers, {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      if (!validated.ok) {
        return c.json({ error: '入力内容を確認してください', fieldErrors: validated.fieldErrors }, 400);
      }

      const { error: upErr } = await supabase
        .from('survey_form_responses')
        .update({ answers: validated.answers, updated_at: nowIso() })
        .eq('id', responseId)
        .eq('survey_id', row.id)
        .eq('user_id', user.id);
      if (upErr) {
        console.error('[surveys] response update error:', upErr);
        return c.json({ error: '回答の更新に失敗しました' }, 500);
      }
      return c.json({ success: true });
    } catch (error) {
      console.error('[surveys] response update error:', error);
      return c.json({ error: `回答の更新に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 回答の削除（作成者 or 管理者）
  app.delete(`${P}/surveys/:organizationId/:surveyId/responses/:responseId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const responseId = c.req.param('responseId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: '回答を削除する権限がありません' }, 403);
      }
      if (!isUuid(responseId)) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const { error: delErr } = await supabase
        .from('survey_form_responses')
        .delete()
        .eq('id', responseId)
        .eq('survey_id', row.id);
      if (delErr) {
        console.error('[surveys] response delete error:', delErr);
        return c.json({ error: '回答の削除に失敗しました' }, 500);
      }
      return c.json({ success: true });
    } catch (error) {
      console.error('[surveys] response delete error:', error);
      return c.json({ error: `回答の削除に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // ファイル設問のアップロード（アプリ内）
  app.post(`${P}/surveys/:organizationId/:surveyId/upload`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      const settings = readSettings(row.settings);
      if (!canRespond(row, settings, user.id, !!membership)) {
        return c.json({ error: 'このアンケートには回答できません' }, 403);
      }

      const { file, fields } = await readMultipartFile(c);
      const schema = readSchema(row.schema);
      const item = allQuestions(schema).find((q) => q.id === fields.itemId);
      if (!item || item.type !== 'file') return c.json({ error: '対象の設問が見つかりません' }, 400);

      const maxMb = Math.min(FILE_MAX_MB, item.file_max_mb ?? FILE_MAX_MB);
      const prepared = prepareUpload(file, maxMb);
      if (!prepared.ok) return c.json({ error: prepared.error }, 400);
      if (!isFileAccepted(prepared.value.file, item.file_accept)) {
        return c.json({ error: `${describeAccept(item.file_accept)}のファイルを選択してください` }, 400);
      }

      const path = `${row.organization_id}/${row.id}/responses/${user.id}/${crypto.randomUUID()}.${prepared.value.ext}`;
      const uploaded = await uploadToBucket(supabase, path, prepared.value.file, prepared.value.ext);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 500);

      return c.json({
        success: true,
        file: {
          path,
          name: str(prepared.value.file.name || 'file', MAX_SHORT_STR),
          size: prepared.value.file.size,
          type: prepared.value.file.type || '',
        },
      });
    } catch (error) {
      console.error('[surveys] upload error:', error);
      return c.json({ error: `ファイルのアップロードに失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // ----------------------------------------------------------
  // §5 Google フォーム連携（:surveyId 配下）
  // ----------------------------------------------------------

  // 同期
  app.post(`${P}/surveys/:organizationId/:surveyId/google-form/sync`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      const settings = readSettings(row.settings);
      if (!membership && !canViewResults(row, settings, user.id, null)) {
        return c.json({ error: 'この団体のメンバーではありません' }, 403);
      }

      const sync = await runGoogleSync(supabase, deps, row, {});
      if (!sync.ok) {
        const body: any = { error: sync.error };
        if (sync.retryAfter !== undefined) body.retryAfter = sync.retryAfter;
        return c.json(body, sync.status);
      }
      return c.json({
        success: true,
        imported: sync.imported,
        total: sync.total,
        syncedAt: sync.syncedAt,
        warnings: sync.warnings,
      });
    } catch (error) {
      console.error('[surveys] google sync error:', error);
      return c.json({ error: `同期に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 連携設定の更新（URL / 列設定）
  app.put(`${P}/surveys/:organizationId/:surveyId/google-form`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const surveyId = c.req.param('surveyId');
      const user = await getUser(c, supabase);
      if (!user) return c.json({ error: 'Unauthorized: 認証に失敗しました' }, 401);

      const row = await loadSurvey(supabase, surveyId);
      if (!row) return c.json({ error: 'アンケートが見つかりません' }, 404);
      const membership = await getMembership(supabase, user.id, row.organization_id);
      if (!canEdit(row, user.id, membership?.role || null)) {
        return c.json({ error: 'このアンケートを編集する権限がありません' }, 403);
      }
      if (row.source_type !== 'google_form' || !row.google_form) {
        return c.json({ error: 'Google フォーム連携のアンケートではありません' }, 400);
      }

      const link: GoogleFormLink = row.google_form;
      const body = await c.req.json().catch(() => ({}));
      const formUrl = str(body?.formUrl, 1000).trim() || link.form_url;
      const spreadsheetUrl = body?.spreadsheetUrl !== undefined
        ? (optStr(body.spreadsheetUrl, 1000) || null)
        : link.spreadsheet_url;
      const columnOverrides = sanitizeColumnOverrides(body?.columnOverrides) ?? (link.column_overrides || {});

      const changed = formUrl !== link.form_url
        || spreadsheetUrl !== link.spreadsheet_url
        || JSON.stringify(columnOverrides || {}) !== JSON.stringify(link.column_overrides || {});

      if (!changed) {
        return c.json({
          success: true,
          survey: decorate(row, { userId: user.id, role: membership?.role || null, includeSchema: true }),
        });
      }

      // 取り込み対象がほかの団体の共有ドライブのものでないか確認する（§5 / confused deputy 対策）
      const guard = await assertGoogleResourceAllowed(supabase, deps, row.organization_id, [
        parseGoogleFormUrl(stripGoogleUserSegment(formUrl))?.form_id,
        spreadsheetUrl ? parseSpreadsheetUrl(stripGoogleUserSegment(spreadsheetUrl))?.spreadsheet_id : null,
      ]);
      if (!guard.ok) return c.json({ error: guard.error }, 403);
      const sa = deps.getGoogleServiceAccount();
      const preview = await previewGoogleForm(gdeps(), { formUrl, spreadsheetUrl, columnOverrides });
      if (!preview.ok) {
        const mapped = googleErrorToHttp(preview, sa?.client_email || null);
        return c.json({ error: mapped.error }, mapped.status);
      }

      const nextLink: GoogleFormLink = {
        ...preview.link,
        last_synced_at: link.last_synced_at || null,
        last_sync_error: link.last_sync_error || null,
      };
      const { data: updated, error: upErr } = await supabase
        .from('survey_forms')
        .update({
          schema: sanitizeSchema(preview.schema, row.organization_id),
          google_form: nextLink,
          updated_at: nowIso(),
        })
        .eq('id', row.id)
        .select(SURVEY_COLS)
        .single();
      if (upErr || !updated) {
        console.error('[surveys] google-form update error:', upErr);
        return c.json({ error: 'Google フォーム連携の更新に失敗しました' }, 500);
      }

      return c.json({
        success: true,
        survey: decorate(updated, { userId: user.id, role: membership?.role || null, includeSchema: true }),
        warnings: preview.warnings || [],
      });
    } catch (error) {
      console.error('[surveys] google-form update error:', error);
      return c.json({ error: `Google フォーム連携の更新に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // ----------------------------------------------------------
  // §4 公開回答（認証不要。ログイン中ならアプリ回答として保存）
  // ----------------------------------------------------------

  // 公開アンケートの取得
  app.get(`${P}/public-survey/:token`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const row = await loadSurveyByToken(supabase, token);
      if (!row || row.status === 'draft') return c.json({ valid: false, error: '無効なリンクです' }, 404);

      const settings = readSettings(row.settings);
      const user = await getUser(c, supabase);
      const membership = user ? await getMembership(supabase, user.id, row.organization_id) : null;

      let organizationName = membership?.organization_name || '';
      if (!organizationName) {
        const { data: om } = await supabase
          .from('organization_members')
          .select('organization_name')
          .eq('organization_id', row.organization_id)
          .limit(1)
          .maybeSingle();
        organizationName = om?.organization_name || '';
      }

      const schema = stripGoogleMeta(await withSignedImages(supabase, readSchema(row.schema), row.organization_id));
      const payload = {
        valid: true,
        survey: {
          id: row.id,
          title: row.title || '',
          description: row.description || '',
          schema,
          settings: publicSettings(settings),
          status: row.status,
          is_effectively_closed: isEffectivelyClosed({ status: row.status, settings } as any),
          organizationName,
          createdByName: row.created_by_name || '',
        },
        viewer: {
          loggedIn: !!user,
          name: user ? (user.user_metadata?.name || user.email || '') : undefined,
          isMember: !!membership,
        },
      } as any;

      if (!settings.allow_public_response && !membership) payload.publicDisabled = true;
      return c.json(payload);
    } catch (error) {
      console.error('[surveys] public get error:', error);
      return c.json({ valid: false, error: 'アンケートの取得に失敗しました' }, 500);
    }
  });

  // 公開回答の送信
  app.post(`${P}/public-survey/:token/respond`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const row = await loadSurveyByToken(supabase, token);
      if (!row || row.status === 'draft') return c.json({ error: '無効なリンクです' }, 404);

      const settings = readSettings(row.settings);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: 'このアンケートは締め切られています' }, 400);
      }

      const user = await getUserFresh(c, supabase);
      const membership = user ? await getMembership(supabase, user.id, row.organization_id) : null;
      const asApp = !!(user && membership);

      if (!asApp && !settings.allow_public_response) {
        return c.json({ error: 'このアンケートはアプリ内でのみ回答できます' }, 403);
      }
      // アプリ回答・公開回答の両方が無効（Google フォーム型など）は受け付けない
      if (asApp && !settings.allow_app_response && !settings.allow_public_response) {
        return c.json({ error: 'このアンケートには回答できません' }, 403);
      }
      if (asApp && !isTargeted(row, settings, user.id)) {
        return c.json({ error: 'このアンケートの回答対象者ではありません' }, 403);
      }

      const body = await c.req.json().catch(() => ({}));
      const providedName = str(body?.respondentName, MAX_SHORT_STR).trim();
      const respondentName = asApp
        ? (str(user.user_metadata?.name || user.email || '', MAX_SHORT_STR) || providedName)
        : providedName;
      if (!respondentName) return c.json({ error: 'お名前を入力してください' }, 400);

      const email = asApp
        ? (user.email || null)
        : (optStr(body?.respondentEmail, MAX_SHORT_STR)?.trim() || null);
      if (!asApp && settings.collect_email && !email) {
        return c.json({ error: 'メールアドレスを入力してください' }, 400);
      }

      const validated = validateSubmission(readSchema(row.schema), body?.answers, {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      if (!validated.ok) {
        return c.json({ error: '入力内容を確認してください', fieldErrors: validated.fieldErrors }, 400);
      }

      const deviceKey = str(body?.deviceKey, MAX_ID_LEN).trim();
      let dedupeKey: string;
      if (asApp) {
        dedupeKey = settings.limit_one_response ? `user:${user.id}` : `id:${crypto.randomUUID()}`;
      } else if (settings.limit_one_response) {
        if (settings.collect_email && email) dedupeKey = `email:${email.toLowerCase()}`;
        else if (deviceKey) dedupeKey = `device:${deviceKey}`;
        else dedupeKey = `id:${crypto.randomUUID()}`;
      } else {
        dedupeKey = `id:${crypto.randomUUID()}`;
      }

      const now = nowIso();
      const payload: any = {
        survey_id: row.id,
        organization_id: row.organization_id,
        user_id: asApp ? user.id : null,
        respondent_name: respondentName,
        respondent_email: email,
        respondent_organization_id: asApp ? row.organization_id : null,
        respondent_organization_name: asApp ? (membership?.organization_name || null) : null,
        channel: asApp ? 'app' : 'public',
        dedupe_key: dedupeKey,
        answers: validated.answers,
        submitted_at: now,
        updated_at: now,
      };

      const { data: created, error: insErr } = await supabase
        .from('survey_form_responses')
        .insert(payload)
        .select('id, edit_token')
        .single();
      if (insErr) {
        if (insErr.code === '23505') {
          const responseId = await findExistingResponseId(supabase, row.id, dedupeKey);
          return c.json({ error: '既に回答済みです', responseId }, 409);
        }
        console.error('[surveys] public respond insert error:', insErr);
        return c.json({ error: '回答の送信に失敗しました' }, 500);
      }

      const count = await countResponses(supabase, row.id);
      await notifyNewResponse(supabase, deps, row, settings, asApp ? user.id : null, count);

      return c.json({
        success: true,
        responseId: created?.id,
        editToken: asApp ? null : (created?.edit_token || null),
      });
    } catch (error) {
      console.error('[surveys] public respond error:', error);
      return c.json({ error: `回答の送信に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開回答の集計（回答者向け）
  app.get(`${P}/public-survey/:token/summary`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const row = await loadSurveyByToken(supabase, token);
      if (!row || row.status === 'draft') return c.json({ error: '無効なリンクです' }, 404);

      const settings = readSettings(row.settings);
      if (!settings.show_summary_to_respondents) {
        return c.json({ error: '集計は公開されていません' }, 403);
      }

      const schema = readSchema(row.schema);
      const responses = await fetchAllResponses(supabase, row.id, 'id, answers');
      const summaries = summarizeAll(schema, responses.map((r) => ({ answers: r.answers || {} })), false);
      return c.json({ success: true, total: responses.length, summaries });
    } catch (error) {
      console.error('[surveys] public summary error:', error);
      return c.json({ error: `集計の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開回答のファイルアップロード
  app.post(`${P}/public-survey/:token/upload`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const row = await loadSurveyByToken(supabase, token);
      if (!row || row.status === 'draft') return c.json({ error: '無効なリンクです' }, 404);

      const settings = readSettings(row.settings);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: 'このアンケートは締め切られています' }, 400);
      }

      const user = await getUser(c, supabase);
      const membership = user ? await getMembership(supabase, user.id, row.organization_id) : null;
      if (!membership && !settings.allow_public_response) {
        return c.json({ error: 'このアンケートはアプリ内でのみ回答できます' }, 403);
      }

      const { file, fields } = await readMultipartFile(c);
      const schema = readSchema(row.schema);
      const item = allQuestions(schema).find((q) => q.id === fields.itemId);
      if (!item || item.type !== 'file') return c.json({ error: '対象の設問が見つかりません' }, 400);

      const maxMb = Math.min(FILE_MAX_MB, item.file_max_mb ?? FILE_MAX_MB);
      const prepared = prepareUpload(file, maxMb);
      if (!prepared.ok) return c.json({ error: prepared.error }, 400);
      if (!isFileAccepted(prepared.value.file, item.file_accept)) {
        return c.json({ error: `${describeAccept(item.file_accept)}のファイルを選択してください` }, 400);
      }

      const owner = membership && user ? user.id : 'anon';
      const path = `${row.organization_id}/${row.id}/responses/${owner}/${crypto.randomUUID()}.${prepared.value.ext}`;
      const uploaded = await uploadToBucket(supabase, path, prepared.value.file, prepared.value.ext);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 500);

      return c.json({
        success: true,
        file: {
          path,
          name: str(prepared.value.file.name || 'file', MAX_SHORT_STR),
          size: prepared.value.file.size,
          type: prepared.value.file.type || '',
        },
      });
    } catch (error) {
      console.error('[surveys] public upload error:', error);
      return c.json({ error: `ファイルのアップロードに失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開回答の取得（編集トークン）
  app.get(`${P}/public-survey/:token/responses/:responseId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const responseId = c.req.param('responseId');
      const editToken = str(c.req.query('editToken'), MAX_ID_LEN).trim();
      const row = await loadSurveyByToken(supabase, token);
      if (!row) return c.json({ error: '無効なリンクです' }, 404);
      if (!editToken || !isUuid(responseId)) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const { data, error } = await supabase
        .from('survey_form_responses')
        .select(RESPONSE_COLS)
        .eq('id', responseId)
        .eq('survey_id', row.id)
        .eq('edit_token', editToken)
        .maybeSingle();
      if (error) {
        console.error('[surveys] public response get error:', error);
        return c.json({ error: '回答の取得に失敗しました' }, 500);
      }
      if (!data) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const response = toResponsePayload(data);
      await signAnswerFiles(supabase, readSchema(row.schema), [response], {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      return c.json({ success: true, response });
    } catch (error) {
      console.error('[surveys] public response get error:', error);
      return c.json({ error: `回答の取得に失敗しました: ${errMessage(error)}` }, 500);
    }
  });

  // 公開回答の更新（編集トークン）
  app.put(`${P}/public-survey/:token/responses/:responseId`, async (c: Ctx) => {
    try {
      const supabase = deps.createClient();
      const token = c.req.param('token');
      const responseId = c.req.param('responseId');
      const row = await loadSurveyByToken(supabase, token);
      if (!row || row.status === 'draft') return c.json({ error: '無効なリンクです' }, 404);

      const settings = readSettings(row.settings);
      if (isEffectivelyClosed({ status: row.status, settings } as any)) {
        return c.json({ error: 'このアンケートは締め切られています' }, 400);
      }
      if (!settings.allow_edit_after_submit) {
        return c.json({ error: '送信後の編集は許可されていません' }, 403);
      }

      const body = await c.req.json().catch(() => ({}));
      const editToken = str(body?.editToken, MAX_ID_LEN).trim();
      if (!editToken || !isUuid(responseId)) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const { data: existing, error: findErr } = await supabase
        .from('survey_form_responses')
        .select('id, respondent_name, respondent_email')
        .eq('id', responseId)
        .eq('survey_id', row.id)
        .eq('edit_token', editToken)
        .maybeSingle();
      if (findErr) console.error('[surveys] public response update lookup error:', findErr);
      if (!existing) return c.json({ error: '対象の回答が見つかりません' }, 404);

      const validated = validateSubmission(readSchema(row.schema), body?.answers, {
        organizationId: row.organization_id,
        surveyId: row.id,
        sourceType: row.source_type || 'native',
      });
      if (!validated.ok) {
        return c.json({ error: '入力内容を確認してください', fieldErrors: validated.fieldErrors }, 400);
      }

      const patch: any = { answers: validated.answers, updated_at: nowIso() };
      if (body?.respondentName !== undefined) {
        const name = str(body.respondentName, MAX_SHORT_STR).trim();
        if (!name) return c.json({ error: 'お名前を入力してください' }, 400);
        patch.respondent_name = name;
      }
      if (body?.respondentEmail !== undefined) {
        patch.respondent_email = optStr(body.respondentEmail, MAX_SHORT_STR)?.trim() || null;
      }

      const { error: upErr } = await supabase
        .from('survey_form_responses')
        .update(patch)
        .eq('id', responseId)
        .eq('survey_id', row.id)
        .eq('edit_token', editToken);
      if (upErr) {
        console.error('[surveys] public response update error:', upErr);
        return c.json({ error: '回答の更新に失敗しました' }, 500);
      }
      return c.json({ success: true });
    } catch (error) {
      console.error('[surveys] public response update error:', error);
      return c.json({ error: `回答の更新に失敗しました: ${errMessage(error)}` }, 500);
    }
  });
}

// ============================================================
// 公開ペイロードのヘルパー
// ============================================================

function publicSettings(settings: StoredSettings): Record<string, unknown> {
  return {
    show_progress: settings.show_progress,
    shuffle_questions: settings.shuffle_questions,
    confirmation_message: settings.confirmation_message,
    collect_email: settings.collect_email,
    limit_one_response: settings.limit_one_response,
    allow_edit_after_submit: settings.allow_edit_after_submit,
    show_summary_to_respondents: settings.show_summary_to_respondents,
    allow_public_response: settings.allow_public_response,
    deadline: settings.deadline,
  };
}

/** 公開ページには Google 由来の対応付け情報を出さない */
function stripGoogleMeta(schema: SurveySchema): SurveySchema {
  return {
    version: 2,
    sections: (schema.sections || []).map((sec) => ({
      ...sec,
      items: (sec.items || []).map((it) => {
        if (!it.gf) return it;
        const copy: any = { ...it };
        delete copy.gf;
        return copy as SurveyItem;
      }),
    })),
  };
}

// ============================================================
// §8 団体削除
// ============================================================

/** 団体のアンケートを Storage ごと削除する（index.ts の delete-execute から呼ぶ） */
export async function deleteOrganizationSurveys(supabase: any, organizationId: string): Promise<void> {
  if (!organizationId) return;
  try {
    await removeStoragePrefix(supabase, `${organizationId}/`);
  } catch (e) {
    console.error('[surveys] deleteOrganizationSurveys storage error:', e);
  }
  try {
    const { error } = await supabase.from('survey_forms').delete().eq('organization_id', organizationId);
    if (error) console.error('[surveys] deleteOrganizationSurveys delete error:', error);
  } catch (e) {
    console.error('[surveys] deleteOrganizationSurveys exception:', e);
  }
}
