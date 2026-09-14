/**
 * Google フォーム取り込みモジュール（Edge Function / Deno）
 *
 * 仕様: docs/specs/survey-rebuild-api.md §5（5.1 Forms API / 5.2 Sheets 推定 / 5.3 回答取り込み）
 *
 * 方針:
 *   - このファイルは Supabase / Hono に依存しない。Google API 呼び出しと純粋な変換のみ。
 *   - アクセストークンの取得とキャッシュは index.ts 側（deps 経由で受け取る）。
 *   - エラーは GoogleErr（内部向けの診断文字列 + 正規化した reason）で返し、
 *     ユーザー向け日本語文言への変換は googleErrorToHttp() に集約する。
 */

import { allItems, parseGoogleFormUrl, parseSpreadsheetUrl } from "./survey_schema.ts";
import type {
  Answers,
  AnswerValue,
  ColumnOverride,
  FileAcceptGroup,
  FileAnswer,
  GoogleFormLink,
  GridColumn,
  GridRow,
  Option,
  QuestionType,
  SurveyItem,
  SurveySchema,
  SurveySection,
} from "./survey_schema.ts";

// ============================================================
// 公開インターフェース
// ============================================================

export interface GoogleApiDeps {
  getGoogleAccessToken: () => Promise<string | null>;
  getGoogleServiceAccount: () => { client_email: string; private_key: string; token_uri?: string } | null;
  /**
   * アクセストークンのキャッシュを破棄する（任意）。
   * 401 が返ったときに再取得させるために呼ぶ。未提供なら 401 の再試行は行わない
   * （同じ失効トークンで叩き直しても必ず 401 になるため往復の無駄）。
   */
  resetGoogleToken?: () => void;
}

export interface GoogleErr {
  ok: false;
  /** 内部診断用（ログ向け）。synthetic な reason のときはユーザー向け日本語そのもの */
  error: string;
  status: number;
  reason?: string;
}

export interface PreviewInput {
  formUrl: string;
  spreadsheetUrl?: string | null;
  columnOverrides?: Record<string, ColumnOverride>;
}

export interface PreviewResult {
  ok: true;
  title: string;
  description: string;
  link: GoogleFormLink;
  schema: SurveySchema;
  mode: 'forms_api' | 'sheets';
  warnings: string[];
  responseCount: number | null;
}

export interface ImportedResponse {
  external_response_id: string;
  respondent_name: string;
  respondent_email: string | null;
  submitted_at: string;
  answers: Answers;
}

export interface FetchResult {
  ok: true;
  responses: ImportedResponse[];
  warnings: string[];
}

// ============================================================
// 定数
// ============================================================

const TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 1000;
/** 取り込みの上限行数（超過分は末尾＝最新のみ） */
const MAX_ROWS = 5000;
/** 型推定に使うサンプル行数 */
const SAMPLE_ROWS = 200;
const FORMS_PAGE_SIZE = 5000;
const MAX_OPTIONS = 100;
const MAX_GRID_ROWS = 30;
const MAX_GRID_COLS = 30;

/** googleErrorToHttp が error をそのまま返す（＝すでに日本語文言）reason */
const SYNTHETIC_REASONS = new Set([
  'BAD_URL',
  'BAD_SHEET_URL',
  'NEED_SPREADSHEET',
  'NO_SHEET',
  'NO_HEADER',
  'NO_SOURCE',
]);

// ============================================================
// 小さなユーティリティ
// ============================================================

function str(v: unknown): string {
  return v === undefined || v === null ? '' : String(v);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function p2(v: string | number): string {
  return String(v).padStart(2, '0');
}

function userErr(status: number, reason: string, message: string): GoogleErr {
  return { ok: false, error: message, status, reason };
}

/** SHA-1 の 16 進文字列（Web Crypto） */
async function sha1Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ============================================================
// Google API 呼び出し（タイムアウト 15 秒 / 429・5xx は 1 秒後に 1 回だけ再試行）
// ============================================================

type GoogleApiName = 'forms' | 'sheets';
type ApiResult<T> = { ok: true; data: T } | GoogleErr;

/** Google のエラー JSON（error.status / details[].reason / errors[].reason）を正規化する */
function classifyGoogleError(api: GoogleApiName, status: number, bodyText: string): GoogleErr {
  let message = (bodyText || '').slice(0, 600);
  let rawReason = '';
  try {
    const parsed = JSON.parse(bodyText);
    const e = parsed && parsed.error;
    if (e && typeof e === 'object') {
      if (typeof e.message === 'string' && e.message) message = e.message;
      const details = Array.isArray(e.details) ? e.details : [];
      for (const d of details) {
        if (!rawReason && d && typeof d.reason === 'string') rawReason = d.reason;
      }
      const errors = Array.isArray(e.errors) ? e.errors : [];
      for (const d of errors) {
        if (!rawReason && d && typeof d.reason === 'string') rawReason = d.reason;
      }
      if (!rawReason && typeof e.status === 'string') rawReason = e.status;
    }
  } catch {
    // HTML などが返ることがある（message は本文の先頭を使う）
  }

  const r = rawReason.toUpperCase();
  const disabled = r === 'SERVICE_DISABLED' || r === 'ACCESSNOTCONFIGURED' ||
    /has not been used in project|api is disabled|enable it by visiting/i.test(message);

  let reason: string;
  if (disabled) reason = 'SERVICE_DISABLED';
  else if (status === 401 || r === 'UNAUTHENTICATED') reason = 'UNAUTHENTICATED';
  else if (status === 403 || r === 'PERMISSION_DENIED' || r === 'FORBIDDEN') reason = 'PERMISSION_DENIED';
  else if (status === 404 || r === 'NOT_FOUND' || r === 'NOTFOUND') reason = 'NOT_FOUND';
  else if (status === 429 || r === 'RESOURCE_EXHAUSTED' || r === 'RATELIMITEXCEEDED') reason = 'RATE_LIMIT';
  else if (status >= 500) reason = 'SERVER_ERROR';
  else reason = 'BAD_REQUEST';

  return { ok: false, error: `[${api}] ${status} ${reason}: ${message}`, status, reason };
}

async function googleApiFetch<T>(deps: GoogleApiDeps, api: GoogleApiName, url: string): Promise<ApiResult<T>> {
  if (!deps.getGoogleServiceAccount()) {
    return { ok: false, error: '[core] GOOGLE_SERVICE_ACCOUNT_JSON が未設定です', status: 500, reason: 'SA_MISSING' };
  }
  let last: GoogleErr | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await deps.getGoogleAccessToken();
    if (!token) {
      return { ok: false, error: '[core] Google アクセストークンを取得できませんでした', status: 500, reason: 'SA_MISSING' };
    }
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name || '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return { ok: false, error: `[${api}] タイムアウト (${TIMEOUT_MS}ms)`, status: 504, reason: 'TIMEOUT' };
      }
      last = {
        ok: false,
        error: `[${api}] network: ${(e as { message?: string } | null)?.message || String(e)}`,
        status: 503,
        reason: 'NETWORK',
      };
      if (attempt === 0) { await sleep(RETRY_DELAY_MS); continue; }
      return last;
    }

    if (res.ok) {
      try {
        return { ok: true, data: (await res.json()) as T };
      } catch (e) {
        return {
          ok: false,
          error: `[${api}] JSON 解析に失敗: ${(e as { message?: string } | null)?.message || String(e)}`,
          status: 502,
          reason: 'SERVER_ERROR',
        };
      }
    }

    const text = await res.text().catch(() => '');
    const err = classifyGoogleError(api, res.status, text);
    if (attempt === 0 && (err.reason === 'RATE_LIMIT' || err.reason === 'SERVER_ERROR')) {
      last = err;
      await sleep(RETRY_DELAY_MS);
      continue;
    }
    // 401 はトークンが失効している可能性があるので、キャッシュを破棄して 1 回だけ再試行する。
    // resetGoogleToken が無い場合は同じトークンで叩き直すだけなので再試行しない。
    if (attempt === 0 && err.reason === 'UNAUTHENTICATED' && typeof deps.resetGoogleToken === 'function') {
      deps.resetGoogleToken();
      last = err;
      continue;
    }
    return err;
  }
  return last as GoogleErr;
}

function formsFetch<T>(deps: GoogleApiDeps, path: string): Promise<ApiResult<T>> {
  return googleApiFetch<T>(deps, 'forms', `https://forms.googleapis.com/v1${path}`);
}

function sheetsFetch<T>(deps: GoogleApiDeps, path: string): Promise<ApiResult<T>> {
  return googleApiFetch<T>(deps, 'sheets', `https://sheets.googleapis.com/v4${path}`);
}

// ============================================================
// エラー → HTTP（API 仕様 §5 の文言）
// ============================================================

export function googleErrorToHttp(err: GoogleErr, serviceAccountEmail: string | null): { status: number; error: string } {
  const email = serviceAccountEmail || 'サービスアカウント';
  const reason = err.reason || '';
  if (SYNTHETIC_REASONS.has(reason)) return { status: err.status || 400, error: err.error };

  const apiLabel = err.error.startsWith('[forms]') ? 'Forms' : 'Sheets';
  switch (reason) {
    case 'SA_MISSING':
      return { status: 500, error: 'Google サービスアカウントが Edge Function に設定されていません' };
    case 'SERVICE_DISABLED':
      return { status: 500, error: `Google ${apiLabel} API が有効化されていません（GCP 側の設定）。管理者に連絡してください` };
    case 'UNAUTHENTICATED':
      return { status: 500, error: 'Google の認証に失敗しました。サービスアカウントの設定を確認してください' };
    case 'PERMISSION_DENIED':
      return {
        status: 400,
        error: `アクセスできません。\n"${email}" に閲覧者として共有してください。\n共有直後は反映まで数分かかることがあります`,
      };
    case 'NOT_FOUND':
      return { status: 400, error: `見つかりません。URL を確認し、"${email}" に閲覧者として共有してください` };
    case 'RATE_LIMIT':
    case 'SERVER_ERROR':
    case 'NETWORK':
      return { status: 503, error: 'Google API の利用制限に達しました。しばらくしてから再度お試しください' };
    case 'TIMEOUT':
      return { status: 504, error: 'Google への接続がタイムアウトしました' };
    default:
      return { status: 400, error: 'Google からデータを取得できませんでした。URL と共有設定を確認してください' };
  }
}

// ============================================================
// §5.1 Forms API → SurveySchema
// ============================================================

const FILE_TYPE_MAP: Record<string, FileAcceptGroup> = {
  ANY: 'any',
  DOCUMENT: 'document',
  PRESENTATION: 'presentation',
  SPREADSHEET: 'spreadsheet',
  PDF: 'pdf',
  IMAGE: 'image',
  VIDEO: 'video',
  AUDIO: 'audio',
  DRAWING: 'any',
};

function gotoFromOption(o: Record<string, unknown>): string | undefined {
  const action = str(o.goToAction);
  if (action === 'SUBMIT_FORM') return 'submit';
  if (action === 'NEXT_SECTION' || action === 'RESTART_FORM') return 'next';
  const sectionId = str(o.goToSectionId);
  if (sectionId) return `gfs_${sectionId}`;
  return undefined;
}

function mapFormsQuestion(item: Record<string, any>, warnings: string[]): SurveyItem {
  const q = (item.questionItem && item.questionItem.question) || {};
  const qid = str(q.questionId) || str(item.itemId);
  const base: SurveyItem = {
    id: `gfq_${qid}`,
    type: 'short_text',
    title: str(item.title),
    required: !!q.required,
    gf: { forms_item_id: str(item.itemId), forms_question_id: qid },
  };
  const desc = str(item.description);
  if (desc) base.description = desc;

  if (q.textQuestion) {
    base.type = q.textQuestion.paragraph ? 'long_text' : 'short_text';
    return base;
  }
  if (q.choiceQuestion) {
    const cq = q.choiceQuestion;
    const t = str(cq.type);
    base.type = t === 'CHECKBOX' ? 'multiple' : t === 'DROP_DOWN' ? 'dropdown' : 'single';
    const options: Option[] = [];
    let allowOther = false;
    const rawOptions = Array.isArray(cq.options) ? cq.options : [];
    rawOptions.slice(0, MAX_OPTIONS).forEach((o: Record<string, unknown>, i: number) => {
      if (o && o.isOther) { allowOther = true; return; }
      const opt: Option = { id: `gfo_${qid}_${i}`, label: str(o && o.value) };
      const goto = gotoFromOption(o || {});
      if (goto) opt.goto = goto;
      options.push(opt);
    });
    base.options = options;
    if (allowOther) base.allow_other = true;
    if (cq.shuffle) base.shuffle_options = true;
    return base;
  }
  if (q.scaleQuestion) {
    const sq = q.scaleQuestion;
    base.type = 'linear_scale';
    base.scale_min = Number(sq.low) === 0 ? 0 : 1;
    base.scale_max = clamp(Number(sq.high ?? 5), 2, 10);
    if (sq.lowLabel) base.scale_min_label = str(sq.lowLabel);
    if (sq.highLabel) base.scale_max_label = str(sq.highLabel);
    return base;
  }
  if (q.ratingQuestion) {
    const rq = q.ratingQuestion;
    base.type = 'rating';
    base.rating_max = clamp(Number(rq.ratingScaleLevel ?? 5), 3, 10);
    const icon = str(rq.iconType);
    base.rating_icon = icon === 'HEART' ? 'heart' : icon === 'THUMB_UP' ? 'thumb' : 'star';
    return base;
  }
  if (q.dateQuestion) {
    base.type = 'date';
    base.include_year = !!q.dateQuestion.includeYear;
    base.include_time = !!q.dateQuestion.includeTime;
    return base;
  }
  if (q.timeQuestion) {
    base.type = 'time';
    base.time_mode = q.timeQuestion.duration ? 'duration' : 'time';
    return base;
  }
  if (q.fileUploadQuestion) {
    const fq = q.fileUploadQuestion;
    base.type = 'file';
    base.file_max_count = clamp(Number(fq.maxFiles ?? 1), 1, 10);
    const bytes = Number(fq.maxFileSize ?? 0);
    base.file_max_mb = bytes > 0 ? clamp(bytes / (1024 * 1024), 1, 10) : 10;
    const groups = new Set<FileAcceptGroup>();
    for (const t of Array.isArray(fq.types) ? fq.types : []) {
      const g = FILE_TYPE_MAP[str(t).toUpperCase()];
      if (g) groups.add(g);
    }
    base.file_accept = groups.size ? Array.from(groups) : ['any'];
    return base;
  }
  warnings.push(`未対応の設問「${base.title || qid}」は記述式として取り込みました`);
  return base;
}

function mapFormsGrid(item: Record<string, any>): SurveyItem {
  const group = item.questionGroupItem || {};
  const grid = group.grid || {};
  const columnsDef = grid.columns || {};
  const type: QuestionType = str(columnsDef.type) === 'CHECKBOX' ? 'grid_multiple' : 'grid_single';
  const questions: Record<string, any>[] = Array.isArray(group.questions) ? group.questions : [];
  const rows: GridRow[] = questions.slice(0, MAX_GRID_ROWS).map((qq) => ({
    id: str(qq.questionId),
    label: str(qq.rowQuestion && qq.rowQuestion.title),
  }));
  const rawCols: Record<string, unknown>[] = Array.isArray(columnsDef.options) ? columnsDef.options : [];
  const columns: GridColumn[] = rawCols.slice(0, MAX_GRID_COLS).map((o, i) => ({
    id: `gfcol_${str(item.itemId)}_${i}`,
    label: str(o && o.value),
  }));
  const required = questions.length > 0 && questions.every((qq) => !!qq.required);
  const out: SurveyItem = {
    id: `gfg_${str(item.itemId)}`,
    type,
    title: str(item.title),
    required,
    rows,
    columns,
    gf: { forms_item_id: str(item.itemId) },
  };
  if (required) out.require_each_row = true;
  const desc = str(item.description);
  if (desc) out.description = desc;
  return out;
}

/** forms.get のレスポンスから title / description / SurveySchema を作る（§5.1） */
export function formsSchemaFromForm(form: Record<string, any>): {
  title: string;
  description: string;
  schema: SurveySchema;
  warnings: string[];
} {
  const warnings: string[] = [];
  const first: SurveySection = { id: 'gfs_root', title: '', items: [], next: 'next' };
  const sections: SurveySection[] = [first];
  let cur = first;

  for (const item of Array.isArray(form.items) ? form.items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.pageBreakItem) {
      cur = { id: `gfs_${str(item.itemId)}`, title: str(item.title), items: [], next: 'next' };
      const d = str(item.description);
      if (d) cur.description = d;
      sections.push(cur);
      continue;
    }
    if (item.questionItem && item.questionItem.question) {
      cur.items.push(mapFormsQuestion(item, warnings));
      continue;
    }
    if (item.questionGroupItem) {
      cur.items.push(mapFormsGrid(item));
      continue;
    }
    if (item.imageItem) {
      const img = item.imageItem.image || {};
      const block: SurveyItem = {
        id: `gfb_${str(item.itemId)}`,
        type: 'image_block',
        title: str(item.title),
        required: false,
        gf: { forms_item_id: str(item.itemId) },
      };
      // contentUri は期限付き URL。保存はせず、プレビュー表示用に image_url へ入れる
      if (img.contentUri) block.image_url = str(img.contentUri);
      if (img.altText) block.image_alt = str(img.altText);
      const d = str(item.description);
      if (d) block.description = d;
      cur.items.push(block);
      continue;
    }
    if (item.videoItem) {
      const video = item.videoItem.video || {};
      const block: SurveyItem = {
        id: `gfb_${str(item.itemId)}`,
        type: 'video_block',
        title: str(item.title),
        required: false,
        video_url: str(video.youtubeUri),
        gf: { forms_item_id: str(item.itemId) },
      };
      const caption = str(item.videoItem.caption) || str(item.description);
      if (caption) block.description = caption;
      cur.items.push(block);
      continue;
    }
    if (item.textItem) {
      const block: SurveyItem = {
        id: `gfb_${str(item.itemId)}`,
        type: 'title_block',
        title: str(item.title),
        required: false,
        gf: { forms_item_id: str(item.itemId) },
      };
      const d = str(item.description);
      if (d) block.description = d;
      cur.items.push(block);
      continue;
    }
  }

  // 先頭セクションが空（いきなりページ区切り）なら落とす
  const cleaned = sections.filter((s, i) => i === 0 ? s.items.length > 0 || sections.length === 1 : true);
  const info = form.info || {};
  return {
    title: str(info.title) || str(info.documentTitle),
    description: str(info.description),
    schema: { version: 2, sections: cleaned.length ? cleaned : [first] },
    warnings,
  };
}

// ============================================================
// §5.2 Sheets → SurveySchema（ヘッダー / グリッド / 型推定）
// ============================================================

const TIMESTAMP_HEADER_RE = /^(タイムスタンプ|timestamp|送信日時|回答日時|受付日時)$/i;
const EMAIL_HEADER_RE = /^(メールアドレス|メール\s*アドレス|メール|email\s*address|e-?mail|email)$/i;
/** 「X [row]」「X［row］」「X（row）」 */
const GRID_HEADER_RE = /^(.*?\S)\s*(?:\[([^\[\]]+)\]|［([^［］]+)］|（([^（）]+)）)\s*$/;

const INT_RE = /^\d+$/;
const SHEET_DATE_RE = /^\d{4}[\/-]\d{1,2}[\/-]\d{1,2}$/;
const SHEET_TIME_RE = /^\d{1,2}:\d{2}(:\d{2})?$/;
const MULTI_SEP = ', ';

export function detectTimestampColumn(headers: string[]): number | null {
  for (let i = 0; i < headers.length; i++) {
    if (TIMESTAMP_HEADER_RE.test(str(headers[i]).trim())) return i;
  }
  return null;
}

export function detectEmailColumn(headers: string[]): number | null {
  for (let i = 0; i < headers.length; i++) {
    if (EMAIL_HEADER_RE.test(str(headers[i]).trim())) return i;
  }
  return null;
}

/** ヘッダーから「X [row]」の接頭辞と行ラベルを取り出す */
function splitGridHeader(header: string): { prefix: string; row: string } | null {
  const m = header.match(GRID_HEADER_RE);
  if (!m) return null;
  const prefix = (m[1] || '').trim();
  const row = (m[2] || m[3] || m[4] || '').trim();
  if (!prefix || !row) return null;
  return { prefix, row };
}

/**
 * 複数選択セルの分割。
 * options が与えられていれば「長い選択肢優先」の最長一致で分割し（選択肢内カンマ対策）、
 * 完全に消費できなければ ", " 分割にフォールバックする。
 */
export function splitMultiple(raw: string, options?: string[]): string[] {
  const s = str(raw).trim();
  if (!s) return [];
  const known = (options || []).filter((o) => typeof o === 'string' && o.length > 0);
  if (known.length) {
    const sorted = [...known].sort((a, b) => b.length - a.length);
    const out: string[] = [];
    let rest = s;
    let guard = 0;
    let ok = true;
    while (rest.length > 0 && guard++ < 500) {
      const hit = sorted.find((o) => rest.startsWith(o));
      if (!hit) { ok = false; break; }
      out.push(hit);
      rest = rest.slice(hit.length);
      if (rest.length === 0) break;
      if (rest.startsWith(MULTI_SEP)) rest = rest.slice(MULTI_SEP.length);
      else if (rest.startsWith(',')) rest = rest.slice(1);
      else { ok = false; break; }
    }
    if (ok && rest.length === 0 && out.length > 0) return out;
  }
  return s.split(MULTI_SEP).map((x) => x.trim()).filter((x) => x !== '');
}

function distinctInOrder(values: string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (v === '' || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= cap) break;
  }
  return out;
}

interface InferredColumn {
  type: QuestionType;
  options?: string[];
  scale_min?: 0 | 1;
  scale_max?: number;
}

/** §5.2 の型推定（1 列ぶん）。values は空を除いた非空値 */
function inferColumnType(values: string[], override?: ColumnOverride): InferredColumn {
  // 0. 明示指定が最優先
  if (override && override.type) {
    // グリッド系 / 旧日程調整は 1 列だけでは成立しないので単一選択に落とす
    const t: QuestionType =
      override.type === 'grid_single' || override.type === 'grid_multiple' || override.type === 'legacy_schedule'
        ? 'single'
        : override.type;
    if (t === 'multiple') {
      const split = values.flatMap((v) => splitMultiple(v, override.options));
      return { type: 'multiple', options: override.options && override.options.length ? override.options.slice(0, MAX_OPTIONS) : distinctInOrder(split, MAX_OPTIONS) };
    }
    if (t === 'single' || t === 'dropdown') {
      return { type: t, options: override.options && override.options.length ? override.options.slice(0, MAX_OPTIONS) : distinctInOrder(values, MAX_OPTIONS) };
    }
    if (t === 'linear_scale') {
      const nums = values.map((v) => Number(v)).filter((n) => Number.isFinite(n));
      const lo = nums.length ? Math.min(...nums) : 1;
      const hi = nums.length ? Math.max(...nums) : 5;
      return { type: 'linear_scale', scale_min: lo <= 0 ? 0 : 1, scale_max: clamp(hi, 2, 10) };
    }
    return { type: t };
  }

  // 1. 非空 3 件未満
  if (values.length < 3) return { type: 'short_text' };

  // 2. 全て整数 かつ 異なり数 ≤ 10 かつ 最大 ≤ 10 → linear_scale
  if (values.every((v) => INT_RE.test(v))) {
    const nums = values.map((v) => Number(v));
    const distinct = new Set(nums);
    const max = Math.max(...nums);
    const min = Math.min(...nums);
    if (distinct.size <= 10 && max <= 10) {
      return { type: 'linear_scale', scale_min: min <= 0 ? 0 : 1, scale_max: clamp(max, 2, 10) };
    }
  }

  // 3. 日付 / 時刻
  if (values.every((v) => SHEET_DATE_RE.test(v))) return { type: 'date' };
  if (values.every((v) => SHEET_TIME_RE.test(v))) return { type: 'time' };

  // 4. 30% 以上に ", " を含み、分割で異なり数が減る → multiple
  const withSep = values.filter((v) => v.includes(MULTI_SEP)).length;
  if (withSep / values.length >= 0.3) {
    const before = new Set(values).size;
    const split = values.flatMap((v) => splitMultiple(v));
    const after = new Set(split).size;
    if (after < before) return { type: 'multiple', options: distinctInOrder(split, MAX_OPTIONS) };
  }

  // 5. 異なり数 ≤ 15 かつ 異なり/件数 ≤ 0.6 → single
  const distinctVals = Array.from(new Set(values));
  if (distinctVals.length <= 15 && distinctVals.length / values.length <= 0.6) {
    return { type: 'single', options: distinctInOrder(values, MAX_OPTIONS) };
  }

  // 6. 平均長 > 40 → long_text
  const avg = values.reduce((a, v) => a + v.length, 0) / values.length;
  return { type: avg > 40 ? 'long_text' : 'short_text' };
}

function applyInferred(item: SurveyItem, inferred: InferredColumn, idPrefix: string): void {
  item.type = inferred.type;
  if (inferred.options) {
    item.options = inferred.options.map((label, i) => ({ id: `${idPrefix}_${i}`, label }));
  }
  if (inferred.type === 'linear_scale') {
    item.scale_min = inferred.scale_min ?? 1;
    item.scale_max = inferred.scale_max ?? 5;
  }
  if (inferred.type === 'rating') {
    item.rating_max = 5;
    item.rating_icon = 'star';
  }
  if (inferred.type === 'date') {
    item.include_year = true;
    item.include_time = false;
  }
  if (inferred.type === 'time') {
    item.time_mode = 'time';
  }
  if (inferred.type === 'file') {
    item.file_max_count = 10;
    item.file_max_mb = 10;
    item.file_accept = ['any'];
  }
}

/**
 * 回答スプレッドシートのヘッダー行（＋サンプル行）から SurveySchema を推定する（§5.2）。
 * 純関数。ネットワークアクセスなし。
 */
export function inferSchemaFromHeaders(
  headers: string[],
  rows: string[][],
  overrides?: Record<string, ColumnOverride>,
): { schema: SurveySchema; emailColumn: number | null; timestampColumn: number | null; warnings: string[] } {
  const ov = overrides || {};
  const warnings: string[] = [];
  const raw = (headers || []).map((h) => str(h));
  const trimmed = raw.map((h) => h.trim());
  const n = raw.length;
  const sample = (rows || []).slice(0, SAMPLE_ROWS);

  const columnValues = (i: number): string[] =>
    sample.map((r) => str((r || [])[i]).trim()).filter((v) => v !== '');

  const timestampColumn = detectTimestampColumn(trimmed);
  const emailColumn = detectEmailColumn(trimmed);

  // 重複ヘッダーの注意（column_overrides はヘッダー文字列がキーのため）
  const dupes = new Set<string>();
  const seenHeader = new Set<string>();
  for (const h of trimmed) {
    if (!h) continue;
    if (seenHeader.has(h)) dupes.add(h);
    seenHeader.add(h);
  }
  if (dupes.size) {
    warnings.push(`同じ見出しの列が複数あります（${Array.from(dupes).slice(0, 3).join(' / ')}）。列設定は先頭の列にのみ適用されます`);
  }

  // 対象列を決める
  const usable: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i === timestampColumn || i === emailColumn) continue;
    if (!trimmed[i]) {
      if (columnValues(i).length > 0) warnings.push(`${i + 1} 列目は見出しが空のため取り込みませんでした`);
      continue;
    }
    if (ov[trimmed[i]] && ov[trimmed[i]].hidden) continue;
    usable.push(i);
  }

  // グリッド検出（接頭辞が同じ列が 2 つ以上）。型を手動指定した列はグリッドに入れない
  const manualTyped = new Set(usable.filter((i) => !!(ov[trimmed[i]] && ov[trimmed[i]].type)));
  const groups = new Map<string, number[]>();
  for (const i of usable) {
    if (manualTyped.has(i)) continue;
    const g = splitGridHeader(trimmed[i]);
    if (!g) continue;
    const list = groups.get(g.prefix);
    if (list) list.push(i);
    else groups.set(g.prefix, [i]);
  }
  const gridColumns = new Map<number, string>(); // colIndex -> prefix
  for (const [prefix, list] of groups) {
    if (list.length < 2) continue;
    for (const i of list) gridColumns.set(i, prefix);
  }

  const items: SurveyItem[] = [];
  const handled = new Set<number>();

  for (const i of usable) {
    if (handled.has(i)) continue;
    const header = trimmed[i];
    const prefix = gridColumns.get(i);

    if (prefix) {
      const members = (groups.get(prefix) || []).filter((idx) => gridColumns.has(idx));
      for (const idx of members) handled.add(idx);

      const prefixOverride = ov[prefix];
      // 接頭辞キーで hidden を指定されたらグリッドごと取り込まない
      // （構成列を handled に入れてから continue しないと個別設問として復活する）
      if (prefixOverride && prefixOverride.hidden) continue;

      const memberCells: string[] = [];
      for (const idx of members) memberCells.push(...columnValues(idx));
      let gridType: QuestionType = 'grid_single';
      if (prefixOverride && (prefixOverride.type === 'grid_multiple' || prefixOverride.type === 'grid_single')) {
        gridType = prefixOverride.type;
      } else if (memberCells.length && memberCells.filter((v) => v.includes(MULTI_SEP)).length / memberCells.length >= 0.3) {
        gridType = 'grid_multiple';
      }

      const rowHeaders: Record<string, string> = {};
      const gridRows: GridRow[] = [];
      for (const idx of members.slice(0, MAX_GRID_ROWS)) {
        const g = splitGridHeader(trimmed[idx]);
        const rowId = `gfr_${idx}`;
        gridRows.push({ id: rowId, label: g ? g.row : trimmed[idx] });
        rowHeaders[rowId] = raw[idx];
      }
      const cellValues = gridType === 'grid_multiple'
        ? memberCells.flatMap((v) => splitMultiple(v, prefixOverride && prefixOverride.options))
        : memberCells;
      const colLabels = distinctInOrder(cellValues, MAX_GRID_COLS);
      const gridCols: GridColumn[] = colLabels.map((label, k) => ({ id: `gfcol_${i}_${k}`, label }));

      const item: SurveyItem = {
        id: `gfc_${i}`,
        type: gridType,
        title: prefix,
        required: false,
        rows: gridRows,
        columns: gridCols,
        gf: { header: prefix, row_headers: rowHeaders },
      };
      if (prefixOverride && prefixOverride.type) item.gf!.manual = true;
      items.push(item);
      continue;
    }

    handled.add(i);
    const override = ov[header];
    const inferred = inferColumnType(columnValues(i), override);
    const item: SurveyItem = {
      id: `gfc_${i}`,
      type: inferred.type,
      title: header,
      required: false,
      // 取り込み時の column_overrides 参照キーと揃えるため trim 済みヘッダーを保存する
      gf: { header: trimmed[i] },
    };
    if (override && override.type) item.gf!.manual = true;
    applyInferred(item, inferred, `gfo_${i}`);
    items.push(item);
  }

  if (items.length === 0) warnings.push('設問として取り込める列が見つかりませんでした');

  const schema: SurveySchema = {
    version: 2,
    sections: [{ id: 'gfs_sheet', title: '', items, next: 'next' }],
    gf_headers: raw,
  };
  return { schema, emailColumn, timestampColumn, warnings };
}

// ============================================================
// シート選択 / values 取得
// ============================================================

interface SheetInfo { sheetId: number; title: string; index: number; rowCount: number | null }

function chooseSheet(sheets: Record<string, any>[], gid: number | null): SheetInfo | null {
  const list: SheetInfo[] = (sheets || [])
    .map((s) => (s && s.properties) || {})
    .map((p: Record<string, any>) => {
      const rows = Number(p.gridProperties && p.gridProperties.rowCount);
      return {
        sheetId: Number(p.sheetId ?? 0),
        title: str(p.title),
        index: Number(p.index ?? 0),
        rowCount: Number.isFinite(rows) && rows > 0 ? rows : null,
      };
    })
    .filter((s) => s.title !== '');
  if (!list.length) return null;
  if (gid !== null && gid !== undefined) {
    const byGid = list.find((s) => s.sheetId === gid);
    if (byGid) return byGid;
  }
  const byName = list.find((s) => /^(フォームの回答|Form\s*Responses)/i.test(s.title));
  if (byName) return byName;
  return list[0];
}

/**
 * 'シート名' をシングルクォートで囲んで A1 記法にする（クォートは 2 重化）。
 * maxRows を渡すと「ヘッダー + maxRows 行」だけを要求する（プレビュー用）。
 */
function a1Range(sheetTitle: string, maxRows?: number): string {
  const last = maxRows && maxRows > 0 ? String(maxRows + 1) : '';
  return `'${sheetTitle.replace(/'/g, "''")}'!A1:ZZ${last}`;
}

function sheetsValues(
  deps: GoogleApiDeps,
  spreadsheetId: string,
  sheetTitle: string,
  maxRows?: number,
): Promise<ApiResult<{ values?: unknown[][] }>> {
  const range = encodeURIComponent(a1Range(sheetTitle, maxRows));
  return sheetsFetch<{ values?: unknown[][] }>(
    deps,
    `/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}` +
      `?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING&majorDimension=ROWS`,
  );
}

function normalizeRows(values: unknown[][] | undefined, width: number): string[][] {
  return (values || []).map((r) => {
    const row = (Array.isArray(r) ? r : []).map((c) => str(c));
    while (row.length < width) row.push('');
    return row;
  });
}

function buildSheetUrl(ref: { spreadsheet_id: string; sheet_id: number | null }): string {
  const base = `https://docs.google.com/spreadsheets/d/${ref.spreadsheet_id}/edit`;
  return ref.sheet_id !== null && ref.sheet_id !== undefined ? `${base}#gid=${ref.sheet_id}` : base;
}

function cleanSheetTitle(title: string): string {
  return title.replace(/\s*(（回答）|\(Responses\)|（回答\s*\d+）)\s*$/i, '').trim();
}

/**
 * 複数の Google アカウントでログインしていると URL に `/u/<n>/` が入る
 * （例: https://docs.google.com/forms/u/1/d/<id>/edit）。
 * survey_schema.ts の parseGoogleFormUrl / parseSpreadsheetUrl は共有ファイルで
 * 変更できないため、パース前にここで取り除く。
 */
export function stripGoogleUserSegment(url: string): string {
  return str(url)
    .trim()
    .replace(
      /^(https?:\/\/docs\.google\.com\/(?:forms|spreadsheets))\/u\/\d+\//i,
      '$1/',
    );
}

// ============================================================
// §5 プレビュー
// ============================================================

/**
 * Forms API 由来のスキーマに column_overrides を適用する。
 * Forms 経路のアイテムは gf.header を持たないので、キーは
 * gf.forms_question_id → gf.forms_item_id → item.id の順で照合する。
 * 設問の種類・選択肢は Google 側が正なので hidden（表示しない）だけを尊重する。
 */
export function applyFormsOverrides(schema: SurveySchema, overrides: Record<string, ColumnOverride>): void {
  const keys = Object.keys(overrides || {});
  if (!keys.length) return;
  for (const sec of schema.sections || []) {
    sec.items = (sec.items || []).filter((it) => {
      const cands = [it.gf?.forms_question_id, it.gf?.forms_item_id, it.id].filter(Boolean) as string[];
      for (const k of cands) {
        if (overrides[k]?.hidden) return false;
      }
      return true;
    });
  }
}

export async function previewGoogleForm(deps: GoogleApiDeps, input: PreviewInput): Promise<PreviewResult | GoogleErr> {
  const warnings: string[] = [];
  const overrides = input.columnOverrides || {};

  if (!deps.getGoogleServiceAccount()) {
    return { ok: false, error: '[core] GOOGLE_SERVICE_ACCOUNT_JSON が未設定です', status: 500, reason: 'SA_MISSING' };
  }

  const parsed = parseGoogleFormUrl(stripGoogleUserSegment(input.formUrl || ''));
  if (!parsed) return userErr(400, 'BAD_URL', 'Google フォームの URL 形式が正しくありません');

  const sheetUrlRaw = stripGoogleUserSegment(str(input.spreadsheetUrl));
  let sheetRef: { spreadsheet_id: string; sheet_id: number | null } | null = null;
  if (sheetUrlRaw) {
    sheetRef = parseSpreadsheetUrl(sheetUrlRaw);
    if (!sheetRef) return userErr(400, 'BAD_SHEET_URL', '回答スプレッドシートの URL 形式が正しくありません');
  }

  const link: GoogleFormLink = {
    form_url: parsed.form_url,
    form_id: parsed.form_id,
    spreadsheet_id: sheetRef ? sheetRef.spreadsheet_id : null,
    spreadsheet_url: sheetRef ? buildSheetUrl(sheetRef) : null,
    sheet_title: null,
    sheet_id: sheetRef ? sheetRef.sheet_id : null,
    mode: 'none',
    last_synced_at: null,
    last_sync_error: null,
    column_overrides: overrides,
  };

  // --- Forms API を試す
  if (parsed.form_id) {
    const res = await formsFetch<Record<string, any>>(deps, `/forms/${encodeURIComponent(parsed.form_id)}`);
    if (res.ok) {
      const built = formsSchemaFromForm(res.data);
      warnings.push(...built.warnings);
      link.mode = 'forms_api';
      // Forms API 由来の設問は gf.header を持たないため、上書きは
      // gf.forms_question_id / gf.forms_item_id をキーに引く。
      // 設問定義は Google 側が正なので、尊重するのは「表示しない」だけ。
      applyFormsOverrides(built.schema, overrides);
      return {
        ok: true,
        title: built.title,
        description: built.description,
        link,
        schema: built.schema,
        mode: 'forms_api',
        warnings,
        responseCount: null,
      };
    }
    const canFallback = res.reason === 'PERMISSION_DENIED' || res.reason === 'NOT_FOUND' || res.reason === 'SERVICE_DISABLED';
    if (!canFallback) return res;
    if (!sheetRef) {
      // Forms API 自体が無効なら「有効化してください」を返す。共有漏れならシート入力を促す
      if (res.reason === 'SERVICE_DISABLED') return res;
      return userErr(
        400,
        'NEED_SPREADSHEET',
        '回答スプレッドシートの URL を入力してください（フォームがサービスアカウントに共有されていないため）',
      );
    }
    warnings.push(
      res.reason === 'SERVICE_DISABLED'
        ? 'Google Forms API が有効化されていないため、回答スプレッドシートから設問を推定しました'
        : 'フォーム本体を読み取れなかったため、回答スプレッドシートから設問を推定しました',
    );
  } else if (!sheetRef) {
    return userErr(
      400,
      'NEED_SPREADSHEET',
      '回答スプレッドシートの URL を入力してください（フォームがサービスアカウントに共有されていないため）',
    );
  }

  // --- Sheets フォールバック
  const spreadsheetId = sheetRef!.spreadsheet_id;
  const meta = await sheetsFetch<Record<string, any>>(
    deps,
    `/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties`,
  );
  if (!meta.ok) return meta;

  const chosen = chooseSheet(Array.isArray(meta.data.sheets) ? meta.data.sheets : [], sheetRef!.sheet_id);
  if (!chosen) return userErr(400, 'NO_SHEET', '回答シートが見つかりません。スプレッドシートの URL を確認してください');
  link.sheet_title = chosen.title;
  link.sheet_id = chosen.sheetId;

  // プレビューはヘッダー + 先頭 SAMPLE_ROWS 行しか使わないので、その範囲だけ取得する
  // （数万行のシートで全件取得するとタイムアウトする）
  const vals = await sheetsValues(deps, spreadsheetId, chosen.title, SAMPLE_ROWS);
  if (!vals.ok) return vals;

  const rawValues = vals.data.values || [];
  const headerRow = (Array.isArray(rawValues[0]) ? rawValues[0] : []).map((c) => str(c));
  if (!headerRow.some((h) => h.trim() !== '')) {
    return userErr(400, 'NO_HEADER', '回答シートにヘッダー行が見つかりません。フォームと連携したスプレッドシートを指定してください');
  }
  const dataRows = normalizeRows(rawValues.slice(1), headerRow.length).filter((r) => r.some((c) => c.trim() !== ''));

  const inferred = inferSchemaFromHeaders(headerRow, dataRows, overrides);
  warnings.push(...inferred.warnings);
  link.mode = 'sheets';

  // SAMPLE_ROWS 未満なら実数。それ以上はシートの行数からの概算（不明なら null）
  const responseCount = dataRows.length < SAMPLE_ROWS
    ? dataRows.length
    : (chosen.rowCount !== null ? Math.max(dataRows.length, chosen.rowCount - 1) : null);

  return {
    ok: true,
    title: cleanSheetTitle(str(meta.data.properties && meta.data.properties.title)),
    description: '',
    link,
    schema: inferred.schema,
    mode: 'sheets',
    warnings,
    responseCount,
  };
}

// ============================================================
// §5.3 回答取り込み — 値の正規化
// ============================================================

const DATE_PARTS_RE = /^(?:(\d{4})[\/-])?(\d{1,2})[\/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const TIME_PARTS_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** 日付文字列を schema の 'YYYY-MM-DD' / 'MM-DD'（+ 'THH:mm'）へ正規化 */
export function normalizeDateValue(raw: string, item: SurveyItem): string {
  const s = str(raw).trim();
  if (!s) return '';
  const m = s.match(DATE_PARTS_RE);
  if (!m) return s;
  const withYear = item.include_year !== false;
  const withTime = item.include_time === true;
  let out = '';
  if (withYear && m[1]) out += `${m[1]}-`;
  out += `${p2(m[2])}-${p2(m[3])}`;
  if (withTime && m[4] !== undefined) out += `T${p2(m[4])}:${m[5]}`;
  return out;
}

/** 時刻文字列を 'HH:mm'（duration は 'HH:mm:ss'）へ正規化 */
export function normalizeTimeValue(raw: string, item: SurveyItem): string {
  const s = str(raw).trim();
  if (!s) return '';
  const m = s.match(TIME_PARTS_RE);
  if (!m) return s;
  const duration = item.time_mode === 'duration';
  return duration ? `${p2(m[1])}:${m[2]}:${m[3] ? p2(m[3]) : '00'}` : `${p2(m[1])}:${m[2]}`;
}

/** スプレッドシートのタイムスタンプ（'2026/09/10 12:34:56' = JST）を ISO へ */
export function parseSheetTimestamp(raw: string): string | null {
  const s = str(raw).trim();
  if (!s) return null;
  const m = s.match(DATE_PARTS_RE);
  if (m && m[1]) {
    const iso = `${m[1]}-${p2(m[2])}-${p2(m[3])}T${m[4] !== undefined ? `${p2(m[4])}:${m[5]}:${m[6] ? p2(m[6]) : '00'}` : '00:00:00'}+09:00`;
    const t = Date.parse(iso);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  const t2 = Date.parse(s);
  return Number.isNaN(t2) ? null : new Date(t2).toISOString();
}

function normalizeIso(raw: string): string {
  const t = Date.parse(str(raw));
  return Number.isNaN(t) ? new Date().toISOString() : new Date(t).toISOString();
}

function driveFileAnswers(raw: string): FileAnswer[] {
  return splitMultiple(raw)
    .map((url) => {
      const m = url.match(/[-\w]{25,}/);
      const id = m ? m[0] : '';
      return { path: id ? `gdrive:${id}` : url, name: url, size: 0, type: '' } as FileAnswer;
    })
    .filter((f) => f.path !== '');
}

// ============================================================
// §5.3 回答取り込み — Forms API
// ============================================================

interface FormsQuestionRef { item: SurveyItem; rowId?: string }

function buildFormsQuestionIndex(schema: SurveySchema): Map<string, FormsQuestionRef> {
  const map = new Map<string, FormsQuestionRef>();
  for (const item of allItems(schema)) {
    if (item.type === 'grid_single' || item.type === 'grid_multiple') {
      if (!item.gf || !item.gf.forms_item_id) continue;
      for (const r of item.rows || []) {
        if (r.id) map.set(r.id, { item, rowId: r.id });
      }
      continue;
    }
    const qid = item.gf && item.gf.forms_question_id;
    if (qid) map.set(qid, { item });
  }
  return map;
}

function applyFormsAnswer(
  answers: Answers,
  ref: FormsQuestionRef,
  values: string[],
  files: FileAnswer[],
): void {
  const item = ref.item;
  if (ref.rowId) {
    const rec = (answers[item.id] as Record<string, unknown> | undefined) || {};
    if (item.type === 'grid_multiple') (rec as Record<string, string[]>)[ref.rowId] = values;
    else if (values.length) (rec as Record<string, string>)[ref.rowId] = values[0];
    answers[item.id] = rec as AnswerValue;
    return;
  }
  switch (item.type) {
    case 'multiple':
      answers[item.id] = values;
      return;
    case 'linear_scale':
    case 'rating': {
      const n = Number(values[0]);
      if (Number.isFinite(n)) answers[item.id] = n;
      return;
    }
    case 'date':
      if (values.length) answers[item.id] = normalizeDateValue(values[0], item);
      return;
    case 'time':
      if (values.length) answers[item.id] = normalizeTimeValue(values[0], item);
      return;
    case 'file':
      if (files.length) answers[item.id] = files;
      return;
    default:
      if (values.length) answers[item.id] = values.join(', ');
      return;
  }
}

function mapFormsResponse(resp: Record<string, any>, index: Map<string, FormsQuestionRef>, ordinal: number): ImportedResponse {
  const answers: Answers = {};
  const raw = resp.answers && typeof resp.answers === 'object' ? resp.answers : {};
  for (const key of Object.keys(raw)) {
    const a = raw[key];
    if (!a || typeof a !== 'object') continue;
    const qid = str(a.questionId) || key;
    const ref = index.get(qid);
    if (!ref) continue;
    const values: string[] = ((a.textAnswers && a.textAnswers.answers) || []).map((x: Record<string, unknown>) => str(x && x.value));
    const files: FileAnswer[] = ((a.fileUploadAnswers && a.fileUploadAnswers.answers) || []).map((f: Record<string, unknown>) => ({
      path: `gdrive:${str(f && f.fileId)}`,
      name: str(f && f.fileName),
      size: 0,
      type: str(f && f.mimeType),
      url: `https://drive.google.com/open?id=${str(f && f.fileId)}`,
    }));
    applyFormsAnswer(answers, ref, values, files);
  }
  const email = str(resp.respondentEmail).trim();
  return {
    external_response_id: str(resp.responseId),
    respondent_name: email ? email.split('@')[0] : `回答 #${ordinal}`,
    respondent_email: email || null,
    submitted_at: normalizeIso(str(resp.lastSubmittedTime) || str(resp.createTime)),
    answers,
  };
}

async function fetchFormsResponses(deps: GoogleApiDeps, link: GoogleFormLink, schema: SurveySchema): Promise<FetchResult | GoogleErr> {
  const warnings: string[] = [];
  const index = buildFormsQuestionIndex(schema);
  const responses: ImportedResponse[] = [];
  // 全ページをメモリに積むと最大 10 万件になるため、ページごとに末尾 MAX_ROWS 件へ切り詰める
  let totalSeen = 0;
  let pageToken = '';
  for (let page = 0; page < 20; page++) {
    const qs = `?pageSize=${FORMS_PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await formsFetch<Record<string, any>>(
      deps,
      `/forms/${encodeURIComponent(str(link.form_id))}/responses${qs}`,
    );
    if (!res.ok) return res;
    const list: Record<string, any>[] = Array.isArray(res.data.responses) ? res.data.responses : [];
    for (const r of list) {
      totalSeen += 1;
      responses.push(mapFormsResponse(r, index, totalSeen));
    }
    if (responses.length > MAX_ROWS) responses.splice(0, responses.length - MAX_ROWS);
    pageToken = str(res.data.nextPageToken);
    if (!pageToken) break;
  }
  if (totalSeen > MAX_ROWS) {
    warnings.push(`回答が ${totalSeen} 件あるため、最新 ${MAX_ROWS} 件のみ取り込みました`);
  }
  return { ok: true, responses, warnings };
}

// ============================================================
// §5.3 回答取り込み — Sheets
// ============================================================

function parseColIndex(id: string, prefix: 'gfc_' | 'gfr_'): number | null {
  if (!id.startsWith(prefix)) return null;
  const n = Number(id.slice(prefix.length));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 列対応表。null は「登録時と同じ並び（恒等）」 */
type ColumnMap = Map<number, number> | null;

interface ColumnMapResult {
  map: ColumnMap;
  /** 登録時と並びが変わったか */
  changed: boolean;
  /** 現在のシートに見つからなかった見出し */
  missing: string[];
}

/**
 * 登録時のヘッダー（schema.gf_headers）と現在のヘッダー行を突き合わせ、
 * 旧列番号 → 新列番号の対応表を作る（§5.3）。
 * 見出し文字列の一致で解決し、重複見出しは出現順（先頭優先）で割り当てる。
 */
function buildColumnMap(savedHeaders: string[] | undefined, currentHeaders: string[]): ColumnMapResult {
  const saved = (savedHeaders || []).map((h) => str(h).trim());
  const current = currentHeaders.map((h) => str(h).trim());
  if (saved.length === 0) return { map: null, changed: false, missing: [] };

  // 見出し -> 現在の列番号（重複は出現順のキュー）
  const byHeader = new Map<string, number[]>();
  current.forEach((h, i) => {
    if (!h) return;
    const list = byHeader.get(h);
    if (list) list.push(i);
    else byHeader.set(h, [i]);
  });

  const map = new Map<number, number>();
  const missing: string[] = [];
  let changed = false;
  for (let i = 0; i < saved.length; i++) {
    const h = saved[i];
    if (!h) continue;
    const list = byHeader.get(h);
    if (!list || list.length === 0) {
      missing.push(h);
      changed = true;
      continue;
    }
    const j = list.shift() as number;
    map.set(i, j);
    if (i !== j) changed = true;
  }
  return { map, changed, missing };
}

function mapColumn(map: ColumnMap, index: number): number | null {
  if (!map) return index;
  const mapped = map.get(index);
  return mapped === undefined ? null : mapped;
}

function sheetAnswersForRow(
  schema: SurveySchema,
  cells: string[],
  overrides: Record<string, ColumnOverride>,
  colMap: ColumnMap = null,
): Answers {
  const answers: Answers = {};
  for (const item of allItems(schema)) {
    if (item.type === 'grid_single' || item.type === 'grid_multiple') {
      const headerKey = (item.gf && item.gf.header) || item.title;
      const ov = overrides[headerKey];
      const rec: Record<string, string | string[]> = {};
      let any = false;
      for (const r of item.rows || []) {
        const rawIdx = parseColIndex(r.id, 'gfr_');
        if (rawIdx === null) continue;
        const idx = mapColumn(colMap, rawIdx);
        if (idx === null) continue;
        const cell = str(cells[idx]).trim();
        if (!cell) continue;
        any = true;
        if (item.type === 'grid_multiple') rec[r.id] = splitMultiple(cell, ov && ov.options);
        else rec[r.id] = cell;
      }
      if (any) answers[item.id] = rec as AnswerValue;
      continue;
    }
    const rawIdx = parseColIndex(item.id, 'gfc_');
    if (rawIdx === null) continue;
    const idx = mapColumn(colMap, rawIdx);
    if (idx === null) continue;
    const cell = str(cells[idx]).trim();
    if (!cell) continue;
    const headerKey = (item.gf && item.gf.header) || item.title;
    const ov = overrides[headerKey];
    switch (item.type) {
      case 'multiple':
        answers[item.id] = splitMultiple(cell, ov && ov.options);
        break;
      case 'linear_scale':
      case 'rating': {
        const n = Number(cell);
        if (Number.isFinite(n)) answers[item.id] = n;
        break;
      }
      case 'date':
        answers[item.id] = normalizeDateValue(cell, item);
        break;
      case 'time':
        answers[item.id] = normalizeTimeValue(cell, item);
        break;
      case 'file': {
        const files = driveFileAnswers(cell);
        if (files.length) answers[item.id] = files;
        break;
      }
      default:
        answers[item.id] = cell;
        break;
    }
  }
  return answers;
}

async function fetchSheetResponses(deps: GoogleApiDeps, link: GoogleFormLink, schema: SurveySchema): Promise<FetchResult | GoogleErr> {
  const warnings: string[] = [];
  const spreadsheetId = str(link.spreadsheet_id);
  let sheetTitle = str(link.sheet_title);

  /** メタデータからタブを選び直す（gid 優先） */
  const reselectSheet = async (): Promise<SheetInfo | GoogleErr | null> => {
    const meta = await sheetsFetch<Record<string, any>>(
      deps,
      `/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties`,
    );
    if (!meta.ok) return meta;
    return chooseSheet(Array.isArray(meta.data.sheets) ? meta.data.sheets : [], link.sheet_id);
  };

  if (!sheetTitle) {
    const chosen = await reselectSheet();
    if (chosen && 'ok' in chosen) return chosen;
    if (!chosen) return userErr(400, 'NO_SHEET', '回答シートが見つかりません。スプレッドシートの URL を確認してください');
    sheetTitle = chosen.title;
  }

  let vals = await sheetsValues(deps, spreadsheetId, sheetTitle);
  // タブ名が変更されると values.get は 400 «Unable to parse range» を返す。
  // 保存済みの gid からタブを選び直して 1 回だけやり直す（成功したら link を更新）。
  if (!vals.ok && (vals.reason === 'BAD_REQUEST' || vals.reason === 'NOT_FOUND')) {
    const chosen = await reselectSheet();
    if (chosen && !('ok' in chosen) && chosen.title && chosen.title !== sheetTitle) {
      const retry = await sheetsValues(deps, spreadsheetId, chosen.title);
      if (retry.ok) {
        warnings.push(`回答シート（タブ）名が「${chosen.title}」に変更されていたため、新しいタブ名で取り込みました`);
        sheetTitle = chosen.title;
        link.sheet_title = chosen.title;
        link.sheet_id = chosen.sheetId;
        vals = retry;
      }
    }
    if (!vals.ok) {
      return userErr(400, 'NO_SHEET', '回答シート（タブ）が見つかりません。タブ名が変更された可能性があります');
    }
  }
  if (!vals.ok) return vals;

  const rawValues = vals.data.values || [];
  const headerRow = (Array.isArray(rawValues[0]) ? rawValues[0] : []).map((c) => str(c));
  if (!headerRow.some((h) => h.trim() !== '')) {
    return userErr(400, 'NO_HEADER', '回答シートにヘッダー行が見つかりません。フォームと連携したスプレッドシートを指定してください');
  }
  const width = headerRow.length;
  const timestampColumn = detectTimestampColumn(headerRow.map((h) => h.trim()));
  const emailColumn = detectEmailColumn(headerRow.map((h) => h.trim()));
  const overrides = link.column_overrides || {};

  // 登録時のヘッダーと突き合わせて列のずれを吸収する（列の挿入・削除・並べ替え対策）
  const { map: colMap, changed: columnsChanged, missing: missingHeaders } =
    buildColumnMap(schema.gf_headers, headerRow);
  if (columnsChanged) {
    warnings.push('回答シートの列構成が変わりました。見出し名で対応付けて取り込みました');
    if (missingHeaders.length) {
      warnings.push(
        `次の列が見つからないため取り込めませんでした: ${missingHeaders.slice(0, 5).join(' / ')}` +
          (missingHeaders.length > 5 ? ` ほか ${missingHeaders.length - 5} 件` : ''),
      );
    }
  }

  // シート上の行番号（ヘッダーが 1 行目）を保ったまま空行を除く
  let rows = normalizeRows(rawValues.slice(1), width)
    .map((cells, i) => ({ cells, sheetRow: i + 2 }))
    .filter((r) => r.cells.some((c) => c.trim() !== ''));

  if (rows.length > MAX_ROWS) {
    warnings.push(`回答が ${rows.length} 件あるため、最新 ${MAX_ROWS} 件のみ取り込みました`);
    rows = rows.slice(rows.length - MAX_ROWS);
  }

  let timestampFallbacks = 0;
  const responses: ImportedResponse[] = [];
  for (const { cells, sheetRow } of rows) {
    const timestamp = timestampColumn !== null ? str(cells[timestampColumn]).trim() : '';
    const email = emailColumn !== null ? str(cells[emailColumn]).trim() : '';
    // 行キーは内容非依存にする。内容をキーにすると Google 側で回答が編集されたときに
    // 別 ID になり、古い回答が残ったまま重複行が増えるため。
    const keySource = timestamp && email
      ? `${timestamp}|${email.toLowerCase()}`
      : `row:${sheetRow}|${timestamp}`;
    const hash = await sha1Hex(keySource);
    const submitted = parseSheetTimestamp(timestamp);
    if (!submitted) timestampFallbacks += 1;
    responses.push({
      external_response_id: hash.slice(0, 24),
      respondent_name: email ? email.split('@')[0] : `回答 #${sheetRow}`,
      respondent_email: email || null,
      submitted_at: submitted || new Date().toISOString(),
      answers: sheetAnswersForRow(schema, cells, overrides, colMap),
    });
  }
  if (timestampFallbacks > 0) {
    warnings.push(`${timestampFallbacks} 件の回答でタイムスタンプを読み取れず、取り込み時刻を使用しました`);
  }

  return { ok: true, responses, warnings };
}

// ============================================================
// 回答取り込み（エントリポイント）
// ============================================================

export async function fetchGoogleResponses(
  deps: GoogleApiDeps,
  link: GoogleFormLink,
  schema: SurveySchema,
): Promise<FetchResult | GoogleErr> {
  if (!deps.getGoogleServiceAccount()) {
    return { ok: false, error: '[core] GOOGLE_SERVICE_ACCOUNT_JSON が未設定です', status: 500, reason: 'SA_MISSING' };
  }
  if (link && link.mode === 'forms_api' && link.form_id) return await fetchFormsResponses(deps, link, schema);
  if (link && link.spreadsheet_id) return await fetchSheetResponses(deps, link, schema);
  return userErr(400, 'NO_SOURCE', '回答の取得方法が設定されていません。フォームまたはスプレッドシートの URL を登録してください');
}

// ============================================================
// 自己テスト（deno run survey_google.ts）
// ============================================================

if (import.meta.main) {
  const headers = [
    'タイムスタンプ',
    'メールアドレス',
    '学年',
    '参加希望日',
    '満足度 [料理]',
    '満足度 [会場]',
    'おすすめ度',
    '希望日',
    'ご意見',
  ];
  const longs = [
    '会場の雰囲気がとても良く、料理も美味しかったので次回もぜひ参加したいと思います。ありがとうございました。',
    '受付の案内が分かりやすく、待ち時間もほとんどありませんでした。全体として満足度の高い催しでした。',
    '開始時間が少し遅れていたのが気になりましたが、内容そのものはとても充実していたと感じています。',
    'music の音量がやや大きかったので、次回はもう少し抑えていただけると会話しやすいと思いました。',
    '友人を誘って参加しましたが、初めてでも溶け込みやすい雰囲気で安心しました。また参加します。',
    '写真撮影のコーナーがあると、参加者同士の交流がもっと生まれるのではないかと感じました。',
  ];
  const rows: string[][] = [
    ['2026/09/10 12:34:56', 'aoki@example.com', '1年', '9/20, 9/21', '5', '4', '5', '2026/09/20', longs[0]],
    ['2026/09/10 12:40:01', 'baba@example.com', '2年', '9/20', '4', '5', '4', '2026/09/21', longs[1]],
    ['2026/09/10 13:02:11', 'chiba@example.com', '1年', '9/21, 9/22', '3', '3', '5', '2026/09/22', longs[2]],
    ['2026/09/10 13:20:44', 'doi@example.com', '3年', '9/20, 9/22', '5', '5', '3', '2026/09/20', longs[3]],
    ['2026/09/10 14:05:09', 'endo@example.com', '2年', '9/21', '4', '4', '4', '2026/09/21', longs[4]],
    ['2026/09/10 14:55:30', 'fuji@example.com', '1年', '9/20, 9/21, 9/22', '5', '5', '5', '2026/09/22', longs[5]],
  ];

  const { schema, emailColumn, timestampColumn, warnings } = inferSchemaFromHeaders(headers, rows);
  console.log('timestampColumn =', timestampColumn, '(expect 0)');
  console.log('emailColumn     =', emailColumn, '(expect 1)');
  console.log('warnings        =', JSON.stringify(warnings));
  console.log('--- inferred items ---');
  const expected: Record<string, string> = {
    gfc_2: 'single',
    gfc_3: 'multiple',
    gfc_4: 'grid_single',
    gfc_6: 'linear_scale',
    gfc_7: 'date',
    gfc_8: 'long_text',
  };
  let failures = 0;
  for (const item of schema.sections[0].items) {
    const want = expected[item.id];
    const okMark = want === item.type ? 'OK ' : 'NG ';
    if (want !== item.type) failures += 1;
    const detail = item.type === 'grid_single' || item.type === 'grid_multiple'
      ? `rows=${JSON.stringify((item.rows || []).map((r) => r.label))} cols=${JSON.stringify((item.columns || []).map((c) => c.label))}`
      : item.type === 'linear_scale'
      ? `scale=${item.scale_min}..${item.scale_max}`
      : item.options
      ? `options=${JSON.stringify(item.options.map((o) => o.label))}`
      : '';
    console.log(`${okMark}${item.id.padEnd(7)} ${String(item.type).padEnd(13)} "${item.title}" ${detail}`);
  }
  console.log('gf_headers count =', (schema.gf_headers || []).length, '(expect 9)');

  // splitMultiple の最長一致（選択肢内カンマ）
  const opts = ['りんご, みかん', 'りんご', 'みかん', 'ぶどう'];
  const split = splitMultiple('りんご, みかん, ぶどう', opts);
  console.log('splitMultiple(longest) =', JSON.stringify(split), '(expect ["りんご, みかん","ぶどう"])');
  if (JSON.stringify(split) !== JSON.stringify(['りんご, みかん', 'ぶどう'])) failures += 1;
  const plain = splitMultiple('9/20, 9/21');
  console.log('splitMultiple(plain)   =', JSON.stringify(plain), '(expect ["9/20","9/21"])');
  if (JSON.stringify(plain) !== JSON.stringify(['9/20', '9/21'])) failures += 1;

  // タイムスタンプ（JST → ISO）
  const ts = parseSheetTimestamp('2026/09/10 12:34:56');
  console.log('parseSheetTimestamp    =', ts, '(expect 2026-09-10T03:34:56.000Z)');
  if (ts !== '2026-09-10T03:34:56.000Z') failures += 1;

  // 全角括弧のグリッド
  const g2 = inferSchemaFromHeaders(
    ['タイムスタンプ', '評価（味）', '評価（価格）'],
    [['x', 'A', 'B'], ['x', 'B', 'A'], ['x', 'A', 'A']],
  );
  const g2type = g2.schema.sections[0].items[0]?.type;
  console.log('fullwidth grid type    =', g2type, '(expect grid_single)');
  if (g2type !== 'grid_single') failures += 1;

  // 列の挿入に追従する（gf_headers との突き合わせ）
  const driftHeaders = ['タイムスタンプ', 'メールアドレス', '学年', '参加希望日', '満足度 [料理]', '満足度 [会場]', 'おすすめ度', '希望日', 'ご意見'];
  const shifted = ['タイムスタンプ', '新しい列', 'メールアドレス', '学年', '参加希望日', '満足度 [料理]', '満足度 [会場]', 'おすすめ度', '希望日', 'ご意見'];
  const cm = buildColumnMap(driftHeaders, shifted);
  console.log('columnMap changed      =', cm.changed, '(expect true)');
  console.log('columnMap 2 -> ', cm.map?.get(2), '(expect 3)');
  if (!cm.changed || cm.map?.get(2) !== 3 || cm.missing.length !== 0) failures += 1;
  const driftRow = ['2026/09/10 12:34:56', 'x', 'aoki@example.com', '1年', '9/20', '5', '4', '5', '2026/09/20', longs[0]];
  const remapped = sheetAnswersForRow(schema, driftRow, {}, cm.map);
  console.log('remapped gfc_2         =', JSON.stringify(remapped['gfc_2']), '(expect "1年")');
  if (remapped['gfc_2'] !== '1年') failures += 1;
  const identity = buildColumnMap(driftHeaders, driftHeaders);
  console.log('columnMap identity     =', identity.changed, '(expect false)');
  if (identity.changed) failures += 1;

  // gf.header は trim 済み（column_overrides の参照キーと一致させる）
  const spaced = inferSchemaFromHeaders(
    ['タイムスタンプ', '好きな果物 '],
    [['x', 'りんご, みかん'], ['x', 'ぶどう'], ['x', 'りんご, みかん']],
    { '好きな果物': { type: 'multiple', options: ['りんご, みかん', 'ぶどう'] } },
  );
  const spacedItem = spaced.schema.sections[0].items[0];
  console.log('trimmed gf.header      =', JSON.stringify(spacedItem?.gf?.header), '(expect "好きな果物")');
  if (spacedItem?.gf?.header !== '好きな果物') failures += 1;

  // 接頭辞キーの hidden でグリッドごと除外できる
  const hiddenGrid = inferSchemaFromHeaders(
    ['タイムスタンプ', '満足度 [料理]', '満足度 [会場]', 'ご意見'],
    [['x', '5', '4', 'a'], ['x', '4', '5', 'b'], ['x', '3', '3', 'c']],
    { '満足度': { hidden: true } },
  );
  const hiddenIds = hiddenGrid.schema.sections[0].items.map((i) => i.id);
  console.log('hidden grid items      =', JSON.stringify(hiddenIds), '(expect ["gfc_3"])');
  if (JSON.stringify(hiddenIds) !== JSON.stringify(['gfc_3'])) failures += 1;

  // 複数アカウントの /u/<n>/ 付き URL
  const uForm = parseGoogleFormUrl(stripGoogleUserSegment('https://docs.google.com/forms/u/1/d/1AbC_defGHIjklMNopQRstuVWxyz012345/edit'));
  const uSheet = parseSpreadsheetUrl(stripGoogleUserSegment('https://docs.google.com/spreadsheets/u/0/d/1AbC_defGHIjklMNopQRstuVWxyz012345/edit#gid=1234'));
  console.log('u-segment form_id      =', uForm?.form_id, '(expect 1AbC_defGHIjklMNopQRstuVWxyz012345)');
  console.log('u-segment sheet gid    =', uSheet?.sheet_id, '(expect 1234)');
  if (uForm?.form_id !== '1AbC_defGHIjklMNopQRstuVWxyz012345') failures += 1;
  if (uSheet?.spreadsheet_id !== '1AbC_defGHIjklMNopQRstuVWxyz012345' || uSheet?.sheet_id !== 1234) failures += 1;

  console.log(failures === 0 ? '\nALL OK' : `\n${failures} FAILURE(S)`);
}
