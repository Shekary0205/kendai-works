/**
 * アンケート機能 共有スキーマ（フロント / Edge 共通）
 *
 * このファイルは純粋な型と純関数だけで構成し、import を一切持たない。
 * 同一内容を次の 2 箇所に置く（scripts/check-survey-schema-sync.mjs で差分検査）:
 *   - supabase/functions/make-server-04680042/survey_schema.ts  (Edge: Deno)
 *   - src/components/survey/schema.ts                            (フロント: Vite)
 *
 * 設計方針:
 *   - Google フォームの全設問タイプを網羅し、回答値の JSON 形状をタイプごとに固定する。
 *   - 外部 Google フォーム（Forms API / 回答スプレッドシート）から取り込んだ回答も
 *     同じ SurveyItem / Answers の形に正規化して、同一の集計コードで扱う。
 *   - 旧 KV 形式（text/single/multiple、日程調整 JSON 文字列）は normalizeLegacy* で吸収する。
 */

// ============================================================
// 設問タイプ
// ============================================================

/** 回答を持つ設問タイプ（Google フォーム互換＋α） */
export type QuestionType =
  | 'short_text'      // 記述式（1 行）
  | 'long_text'       // 段落
  | 'single'          // ラジオボタン（その他あり）
  | 'multiple'        // チェックボックス（その他あり・最小/最大選択数）
  | 'dropdown'        // プルダウン
  | 'linear_scale'    // 均等目盛（0/1 〜 2..10、両端ラベル）
  | 'rating'          // 評価（星など 3〜10）
  | 'grid_single'     // 選択式グリッド（各行 1 つ）
  | 'grid_multiple'   // チェックボックスグリッド
  | 'date'            // 日付（年あり/なし、時刻あり/なし）
  | 'time'            // 時刻 / 経過時間
  | 'file'            // ファイルのアップロード
  | 'legacy_schedule'; // 旧「日程調整」セクション（読み取り専用。○△×）

/** 回答を持たない表示アイテム */
export type BlockType = 'title_block' | 'image_block' | 'video_block';

export type ItemType = QuestionType | BlockType;

export const QUESTION_TYPES: readonly QuestionType[] = [
  'short_text', 'long_text', 'single', 'multiple', 'dropdown',
  'linear_scale', 'rating', 'grid_single', 'grid_multiple',
  'date', 'time', 'file', 'legacy_schedule',
] as const;

export const BLOCK_TYPES: readonly BlockType[] = ['title_block', 'image_block', 'video_block'] as const;

/** ビルダーで新規追加できるタイプ（legacy_schedule は不可） */
export const CREATABLE_QUESTION_TYPES: readonly QuestionType[] = [
  'short_text', 'long_text', 'single', 'multiple', 'dropdown',
  'linear_scale', 'rating', 'grid_single', 'grid_multiple',
  'date', 'time', 'file',
] as const;

export interface QuestionTypeMeta {
  label: string;          // 日本語ラベル（Google フォームと同じ語彙）
  short: string;          // 一覧/バッジ用の短い語
  /** lucide-react のアイコン名（フロントで解決） */
  icon: string;
  group: 'text' | 'choice' | 'scale' | 'grid' | 'datetime' | 'file' | 'block';
}

export const ITEM_TYPE_META: Record<ItemType, QuestionTypeMeta> = {
  short_text:     { label: '記述式',             short: '記述',     icon: 'Type',            group: 'text' },
  long_text:      { label: '段落',               short: '段落',     icon: 'AlignLeft',       group: 'text' },
  single:         { label: 'ラジオボタン',       short: '単一選択', icon: 'CircleDot',       group: 'choice' },
  multiple:       { label: 'チェックボックス',   short: '複数選択', icon: 'CheckSquare',     group: 'choice' },
  dropdown:       { label: 'プルダウン',         short: 'プルダウン', icon: 'ChevronDown',   group: 'choice' },
  linear_scale:   { label: '均等目盛',           short: '目盛',     icon: 'SlidersHorizontal', group: 'scale' },
  rating:         { label: '評価',               short: '評価',     icon: 'Star',            group: 'scale' },
  grid_single:    { label: '選択式グリッド',     short: 'グリッド', icon: 'Grid3x3',         group: 'grid' },
  grid_multiple:  { label: 'チェックボックス グリッド', short: 'チェックグリッド', icon: 'LayoutGrid', group: 'grid' },
  date:           { label: '日付',               short: '日付',     icon: 'Calendar',        group: 'datetime' },
  time:           { label: '時刻',               short: '時刻',     icon: 'Clock',           group: 'datetime' },
  file:           { label: 'ファイルのアップロード', short: 'ファイル', icon: 'Upload',      group: 'file' },
  legacy_schedule:{ label: '日程調整（旧）',     short: '日程',     icon: 'CalendarRange',   group: 'grid' },
  title_block:    { label: 'タイトルと説明',     short: 'タイトル', icon: 'Heading',         group: 'block' },
  image_block:    { label: '画像',               short: '画像',     icon: 'Image',           group: 'block' },
  video_block:    { label: '動画',               short: '動画',     icon: 'Video',           group: 'block' },
};

export function isQuestionType(t: string): t is QuestionType {
  return (QUESTION_TYPES as readonly string[]).includes(t);
}
export function isBlockType(t: string): t is BlockType {
  return (BLOCK_TYPES as readonly string[]).includes(t);
}

// ============================================================
// 設問定義
// ============================================================

/** 分岐先: 'next' = 次のセクション / 'submit' = フォームを送信 / それ以外 = セクション ID */
export type GotoTarget = 'next' | 'submit' | string;

export interface Option {
  id: string;
  label: string;
  /** single / dropdown のみ: この選択肢を選んだときの移動先（セクション分岐） */
  goto?: GotoTarget;
}

export interface GridRow { id: string; label: string }
export interface GridColumn { id: string; label: string }

export type ValidationKind = 'length' | 'number' | 'email' | 'url' | 'regex';

export interface ValidationRule {
  kind: ValidationKind;
  /** length: 文字数の下限/上限、number: 数値の下限/上限 */
  min?: number;
  max?: number;
  /** number: 'integer' なら整数のみ */
  integer?: boolean;
  /** regex: JavaScript の正規表現（フラグ無し） */
  pattern?: string;
  /** 独自エラーメッセージ */
  message?: string;
}

export type FileAcceptGroup = 'image' | 'pdf' | 'document' | 'spreadsheet' | 'presentation' | 'video' | 'audio' | 'any';

export interface SurveyItem {
  id: string;
  type: ItemType;
  /** 設問文 / ブロックのタイトル */
  title: string;
  description?: string;
  required?: boolean;

  // --- 選択系 (single / multiple / dropdown)
  options?: Option[];
  /** 「その他」（自由記述）を許可 */
  allow_other?: boolean;
  shuffle_options?: boolean;
  // multiple のみ
  min_select?: number;
  max_select?: number;

  // --- linear_scale
  scale_min?: 0 | 1;            // 既定 1
  scale_max?: number;           // 2..10、既定 5
  scale_min_label?: string;
  scale_max_label?: string;

  // --- rating
  rating_max?: number;          // 3..10、既定 5
  rating_icon?: 'star' | 'heart' | 'thumb';

  // --- grid_single / grid_multiple / legacy_schedule
  rows?: GridRow[];
  columns?: GridColumn[];
  /** 各行で 1 つ以上の回答を必須にする（required と同義で扱う） */
  require_each_row?: boolean;
  /** 各列につき 1 回答まで */
  one_per_column?: boolean;

  // --- date
  include_year?: boolean;       // 既定 true
  include_time?: boolean;       // 既定 false

  // --- time
  time_mode?: 'time' | 'duration'; // 既定 'time'

  // --- file
  file_max_count?: number;      // 1..10、既定 1
  file_max_mb?: number;         // 1..10、既定 10
  file_accept?: FileAcceptGroup[]; // 既定 ['any']

  // --- text
  validation?: ValidationRule;
  placeholder?: string;

  // --- image_block / video_block
  image_path?: string;          // Storage 上のパス（survey-files バケット）
  image_url?: string;           // 読み取り時に付与される署名 URL（保存しない）
  image_alt?: string;
  video_url?: string;           // YouTube URL

  // --- Google フォーム由来の対応付け情報
  gf?: {
    /** Forms API の item.itemId / questionId */
    forms_item_id?: string;
    forms_question_id?: string;
    /** 回答スプレッドシートのヘッダー文字列（グリッドは行ごとに header を持つ） */
    header?: string;
    /** グリッド行 → ヘッダーの対応（row.id -> header） */
    row_headers?: Record<string, string>;
    /** 作成者が列設定で手動指定した場合 true（自動推定を上書き） */
    manual?: boolean;
  };
}

export interface SurveySection {
  id: string;
  title: string;
  description?: string;
  items: SurveyItem[];
  /** このセクションの末尾での移動先（既定 'next'）。設問の分岐が優先される */
  next?: GotoTarget;
}

export interface SurveySchema {
  version: 2;
  sections: SurveySection[];
  /** Google フォーム（シート取り込み）時の生ヘッダー行（再マッピング用） */
  gf_headers?: string[];
}

// ============================================================
// フォーム設定 / Google フォーム連携情報
// ============================================================

export interface SurveySettings {
  /** 回答を受け付ける（締切ボタンで false。deadline も併用） */
  accepting_responses: boolean;
  /** 自動締切日時（ISO）。null なら無期限 */
  deadline: string | null;
  /** アプリ内から回答できる */
  allow_app_response: boolean;
  /** 公開リンク（ログイン不要）から回答できる */
  allow_public_response: boolean;
  /** 1 人 1 回（アプリ: ユーザー単位 / 公開: 端末キー＋メール） */
  limit_one_response: boolean;
  /** 送信後の編集を許可 */
  allow_edit_after_submit: boolean;
  /** 公開回答でメールアドレスを収集する */
  collect_email: boolean;
  /** 進捗バーを表示 */
  show_progress: boolean;
  /** 設問の順序をシャッフル（セクション内） */
  shuffle_questions: boolean;
  /** 送信完了メッセージ */
  confirmation_message: string;
  /** 表示先 */
  target_type: 'all' | 'members';
  target_members: string[];
  /** 結果閲覧者（user_id。接続団体のメンバーも可） */
  result_viewers: string[];
  /** 集計で回答者名を表示しない */
  anonymous_results: boolean;
  /** 回答者に集計（件数のみ）を公開 */
  show_summary_to_respondents: boolean;
  /** 新着回答を作成者・閲覧者に通知 */
  notify_on_response: boolean;
  /** 公開時（Google フォーム登録時を含む）に送信先へ通知する。既定 true */
  notify_on_publish: boolean;
}

export const DEFAULT_CONFIRMATION_MESSAGE = '回答を送信しました。ありがとうございました。';

export function defaultSettings(partial?: Partial<SurveySettings>): SurveySettings {
  return {
    accepting_responses: true,
    deadline: null,
    allow_app_response: true,
    allow_public_response: true,
    limit_one_response: true,
    allow_edit_after_submit: true,
    collect_email: false,
    show_progress: true,
    shuffle_questions: false,
    confirmation_message: DEFAULT_CONFIRMATION_MESSAGE,
    target_type: 'all',
    target_members: [],
    result_viewers: [],
    anonymous_results: false,
    show_summary_to_respondents: false,
    notify_on_response: false,
    notify_on_publish: true,
    ...(partial || {}),
  };
}

/** 外部 Google フォームの連携情報（source_type === 'google_form' のときのみ） */
export interface GoogleFormLink {
  /** 回答用 URL（正規化済み: /viewform または forms.gle） */
  form_url: string;
  /** 編集 URL の formId（Forms API 用）。不明なら null */
  form_id: string | null;
  spreadsheet_id: string | null;
  spreadsheet_url: string | null;
  sheet_title: string | null;
  sheet_id: number | null;
  /** 回答の取り込み方法 */
  mode: 'forms_api' | 'sheets' | 'none';
  last_synced_at: string | null;
  last_sync_error: string | null;
  /** 取り込み時に列（ヘッダー）ごとに作成者が上書きする設定。キーはヘッダー文字列 */
  column_overrides: Record<string, ColumnOverride>;
}

export interface ColumnOverride {
  type?: QuestionType;
  hidden?: boolean;
  /** 複数選択の分割に使う既知の選択肢（選択肢内カンマ対策） */
  options?: string[];
  /**
   * 非表示にした時点の設問名。hidden の設問は取り込み結果のスキーマから外れるため、
   * これが無いと登録済みフォームを編集する画面で「何を隠したのか」を表示できない。
   */
  label?: string;
}

// ============================================================
// アンケート本体 / 回答
// ============================================================

export type SurveyStatus = 'draft' | 'active' | 'closed';
export type SurveySourceType = 'native' | 'google_form';

export interface Survey {
  id: string;
  organization_id: string;
  title: string;
  description: string;
  source_type: SurveySourceType;
  schema: SurveySchema;
  settings: SurveySettings;
  google_form: GoogleFormLink | null;
  status: SurveyStatus;
  closed_at: string | null;
  published_at: string | null;
  public_token: string;
  response_count: number;
  created_by: string | null;
  created_by_name: string;
  created_at: string;
  updated_at: string;

  // ---- 一覧 API が付与する派生値（DB には無い）
  /** 呼び出しユーザーが回答済みか（アプリ内回答のみ判定） */
  has_responded?: boolean;
  my_response_id?: string | null;
  /** 編集・公開・締切・削除ができる（作成者 or 団体管理者） */
  can_edit?: boolean;
  /** 結果を閲覧できる（作成者 / 閲覧者 / 団体管理者） */
  can_view_results?: boolean;
  /** 締切済み扱い（status / accepting_responses / deadline を総合） */
  is_effectively_closed?: boolean;
  /** 他団体のアンケート（result_viewers として参照している） */
  is_foreign?: boolean;
  organization_name?: string;
}

export interface FileAnswer {
  path: string;
  name: string;
  size: number;
  type: string;
  /** 読み取り時に付与される署名 URL（保存しない） */
  url?: string;
}

/**
 * 設問タイプごとの回答値の形:
 *   short_text / long_text / dropdown / date / time : string
 *   single        : string（選択肢ラベル。「その他」は自由記述そのもの）
 *   multiple      : string[]（選択肢ラベル。「その他」は自由記述そのもの）
 *   linear_scale / rating : number
 *   grid_single   : { [rowId]: columnLabel }
 *   grid_multiple : { [rowId]: columnLabel[] }
 *   legacy_schedule : { [rowId]: '○' | '△' | '×' }
 *   file          : FileAnswer[]
 *   date は 'YYYY-MM-DD' / 'YYYY-MM-DDTHH:mm' / 年なし 'MM-DD' / 年なし+時刻 'MM-DDTHH:mm'
 *   time は 'HH:mm'（time）/ 'HH:mm:ss'（duration）
 */
export type AnswerValue =
  | string
  | string[]
  | number
  | Record<string, string>
  | Record<string, string[]>
  | FileAnswer[];

export type Answers = Record<string, AnswerValue>;

export type ResponseChannel = 'app' | 'public' | 'google_form';

export interface SurveyResponse {
  id: string;
  survey_id: string;
  user_id: string | null;
  respondent_name: string;
  respondent_email: string | null;
  respondent_organization_id: string | null;
  respondent_organization_name: string | null;
  /** 読み取り時に付与（アバター署名 URL） */
  respondent_avatar_url?: string | null;
  channel: ResponseChannel;
  answers: Answers;
  submitted_at: string;
  updated_at: string;
  external_response_id?: string | null;
}

// ============================================================
// ID 生成 / 既定値
// ============================================================

let _idCounter = 0;
export function newId(prefix: string): string {
  _idCounter = (_idCounter + 1) % 1000;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${_idCounter.toString(36)}${rand}`;
}

export function defaultOption(label = ''): Option {
  return { id: newId('opt'), label };
}

export function defaultItem(type: ItemType): SurveyItem {
  const base: SurveyItem = { id: newId('q'), type, title: '', required: false };
  switch (type) {
    case 'single':
    case 'multiple':
    case 'dropdown':
      return { ...base, options: [defaultOption('選択肢 1')] };
    case 'linear_scale':
      return { ...base, scale_min: 1, scale_max: 5 };
    case 'rating':
      return { ...base, rating_max: 5, rating_icon: 'star' };
    case 'grid_single':
    case 'grid_multiple':
      return {
        ...base,
        rows: [{ id: newId('row'), label: '行 1' }],
        columns: [{ id: newId('col'), label: '列 1' }],
      };
    case 'date':
      return { ...base, include_year: true, include_time: false };
    case 'time':
      return { ...base, time_mode: 'time' };
    case 'file':
      return { ...base, file_max_count: 1, file_max_mb: 10, file_accept: ['any'] };
    case 'title_block':
    case 'image_block':
    case 'video_block':
      return { ...base, required: false };
    default:
      return base;
  }
}

export function defaultSection(index: number): SurveySection {
  return { id: newId('sec'), title: index === 0 ? '' : `セクション ${index + 1}`, items: [], next: 'next' };
}

export function emptySchema(): SurveySchema {
  return { version: 2, sections: [{ ...defaultSection(0), items: [] }] };
}

// ============================================================
// 走査ヘルパー
// ============================================================

/**
 * legacy_schedule の暗黙の列（○△×）。
 * 旧 KV からの移行以外の経路で作られた legacy_schedule は columns を持たないことがあるため、
 * グリッド系の描画・集計・書き出しは必ず effectiveColumns() を通す。
 */
export const SCHEDULE_COLUMNS: GridColumn[] = [
  { id: '○', label: '○' },
  { id: '△', label: '△' },
  { id: '×', label: '×' },
];

/** グリッド系設問の実効列（legacy_schedule で columns が空なら ○△× を補う） */
export function effectiveColumns(item: SurveyItem): GridColumn[] {
  if (item.columns && item.columns.length) return item.columns;
  return item.type === 'legacy_schedule' ? SCHEDULE_COLUMNS : [];
}

export function allItems(schema: SurveySchema): SurveyItem[] {
  const out: SurveyItem[] = [];
  for (const s of schema.sections || []) for (const it of s.items || []) out.push(it);
  return out;
}

export function allQuestions(schema: SurveySchema): SurveyItem[] {
  return allItems(schema).filter((it) => isQuestionType(it.type));
}

export function findItem(schema: SurveySchema, itemId: string): SurveyItem | undefined {
  return allItems(schema).find((it) => it.id === itemId);
}

/** 設問番号（Q1, Q2 ...）。ブロックは数えない */
export function questionNumbers(schema: SurveySchema): Record<string, number> {
  const map: Record<string, number> = {};
  let n = 0;
  for (const it of allItems(schema)) {
    if (isQuestionType(it.type)) { n += 1; map[it.id] = n; }
  }
  return map;
}

// ============================================================
// 回答値の判定 / 検証
// ============================================================

export function isAnswerEmpty(item: SurveyItem, value: AnswerValue | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  switch (item.type) {
    case 'short_text':
    case 'long_text':
    case 'single':
    case 'dropdown':
    case 'date':
    case 'time':
      return typeof value !== 'string' || value.trim() === '';
    case 'multiple':
      return !Array.isArray(value) || value.length === 0;
    case 'linear_scale':
    case 'rating':
      return typeof value !== 'number' || Number.isNaN(value);
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      if (typeof value !== 'object' || Array.isArray(value)) return true;
      const rec = value as Record<string, unknown>;
      return Object.keys(rec).every((k) => {
        const v = rec[k];
        return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
      });
    }
    case 'file':
      return !Array.isArray(value) || value.length === 0;
    default:
      return true;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_RE = /^https?:\/\/[^\s]+$/i;

/**
 * 1 設問の回答を検証する。問題なければ null、あればエラーメッセージ（日本語）。
 * 必須チェックも含む。
 */
export function validateAnswer(item: SurveyItem, value: AnswerValue | undefined | null): string | null {
  if (!isQuestionType(item.type)) return null;
  const empty = isAnswerEmpty(item, value);
  const requiredLike = !!item.required || ((item.type === 'grid_single' || item.type === 'grid_multiple') && !!item.require_each_row);
  if (empty) return requiredLike ? 'この質問は必須です' : null;

  switch (item.type) {
    case 'short_text':
    case 'long_text': {
      const s = String(value);
      const v = item.validation;
      if (!v) return null;
      const msg = v.message || null;
      if (v.kind === 'length') {
        if (v.min !== undefined && s.length < v.min) return msg || `${v.min}文字以上で入力してください`;
        if (v.max !== undefined && s.length > v.max) return msg || `${v.max}文字以内で入力してください`;
      } else if (v.kind === 'number') {
        const n = Number(s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)));
        if (s.trim() === '' || Number.isNaN(n)) return msg || '数値を入力してください';
        if (v.integer && !Number.isInteger(n)) return msg || '整数を入力してください';
        if (v.min !== undefined && n < v.min) return msg || `${v.min}以上の数値を入力してください`;
        if (v.max !== undefined && n > v.max) return msg || `${v.max}以下の数値を入力してください`;
      } else if (v.kind === 'email') {
        if (!EMAIL_RE.test(s.trim())) return msg || 'メールアドレスの形式で入力してください';
      } else if (v.kind === 'url') {
        if (!URL_RE.test(s.trim())) return msg || 'URL の形式で入力してください';
      } else if (v.kind === 'regex' && v.pattern) {
        try {
          if (!new RegExp(v.pattern).test(s)) return msg || '入力形式が正しくありません';
        } catch { /* 不正な正規表現は無視 */ }
      }
      return null;
    }
    case 'multiple': {
      const arr = value as string[];
      if (item.min_select !== undefined && item.min_select > 0 && arr.length < item.min_select) return `${item.min_select}個以上選択してください`;
      if (item.max_select !== undefined && item.max_select > 0 && arr.length > item.max_select) return `選択できるのは${item.max_select}個までです`;
      return null;
    }
    case 'linear_scale': {
      const n = value as number;
      const min = item.scale_min ?? 1;
      const max = item.scale_max ?? 5;
      if (n < min || n > max) return '範囲外の値です';
      return null;
    }
    case 'rating': {
      const n = value as number;
      const max = item.rating_max ?? 5;
      if (n < 1 || n > max) return '範囲外の値です';
      return null;
    }
    case 'grid_single':
    case 'grid_multiple': {
      const rec = value as Record<string, string | string[]>;
      const rows = item.rows || [];
      if (requiredLike) {
        for (const r of rows) {
          const v = rec[r.id];
          if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) return 'すべての行に回答してください';
        }
      }
      if (item.one_per_column && item.type === 'grid_single') {
        const used = new Set<string>();
        for (const r of rows) {
          const v = rec[r.id];
          if (typeof v === 'string' && v) {
            if (used.has(v)) return '各列につき 1 回のみ選択できます';
            used.add(v);
          }
        }
      }
      return null;
    }
    case 'file': {
      const files = value as FileAnswer[];
      const maxCount = item.file_max_count ?? 1;
      if (files.length > maxCount) return `ファイルは${maxCount}個までです`;
      return null;
    }
    default:
      return null;
  }
}

/** 複数の設問をまとめて検証。{ [itemId]: message } を返す（空なら合格） */
export function validateAnswers(items: SurveyItem[], answers: Answers): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const it of items) {
    const msg = validateAnswer(it, answers[it.id]);
    if (msg) errors[it.id] = msg;
  }
  return errors;
}

// ============================================================
// セクション分岐（ページ遷移）
// ============================================================

/**
 * 回答内容に基づいて、指定セクションの「次」を決める。
 * 戻り値: 'submit' | セクション ID | null（末尾で次が無い＝送信）
 */
export function resolveNextSection(schema: SurveySchema, sectionId: string, answers: Answers): GotoTarget | null {
  const sections = schema.sections || [];
  const idx = sections.findIndex((s) => s.id === sectionId);
  if (idx < 0) return null;
  const sec = sections[idx];
  let target: GotoTarget | undefined;
  // 設問の分岐（後の設問ほど優先: Google フォームと同じく最後に評価された分岐が勝つ）
  for (const it of sec.items || []) {
    if (it.type !== 'single' && it.type !== 'dropdown') continue;
    const v = answers[it.id];
    if (typeof v !== 'string' || !v) continue;
    const opt = (it.options || []).find((o) => o.label === v);
    if (opt && opt.goto) target = opt.goto;
  }
  if (!target) target = sec.next || 'next';
  if (target === 'next') {
    return idx + 1 < sections.length ? sections[idx + 1].id : 'submit';
  }
  if (target === 'submit') return 'submit';
  // 存在しないセクション ID は 'next' 扱い
  if (!sections.some((s) => s.id === target)) {
    return idx + 1 < sections.length ? sections[idx + 1].id : 'submit';
  }
  return target;
}

/** 回答に基づいて実際に表示されるセクションの経路（先頭から submit まで）。循環は打ち切る */
export function visibleSectionPath(schema: SurveySchema, answers: Answers): SurveySection[] {
  const sections = schema.sections || [];
  const path: SurveySection[] = [];
  const seen = new Set<string>();
  let cur: string | null = sections[0]?.id ?? null;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const sec = sections.find((s) => s.id === cur);
    if (!sec) break;
    path.push(sec);
    const next = resolveNextSection(schema, cur, answers);
    if (!next || next === 'submit') break;
    cur = next;
  }
  return path;
}

/** 表示経路上の設問だけを返す（送信時の必須検証はこの集合に対して行う） */
export function visibleQuestions(schema: SurveySchema, answers: Answers): SurveyItem[] {
  const out: SurveyItem[] = [];
  for (const sec of visibleSectionPath(schema, answers)) {
    for (const it of sec.items || []) if (isQuestionType(it.type)) out.push(it);
  }
  return out;
}

// ============================================================
// 状態の判定
// ============================================================

export function isEffectivelyClosed(survey: Pick<Survey, 'status' | 'settings'>, now: Date = new Date()): boolean {
  if (survey.status === 'closed' || survey.status === 'draft') return true;
  const st = survey.settings;
  if (st && st.accepting_responses === false) return true;
  if (st && st.deadline) {
    const t = Date.parse(st.deadline);
    if (!Number.isNaN(t) && t <= now.getTime()) return true;
  }
  return false;
}

// ============================================================
// 回答値の正規化（未知の形を吸収）
// ============================================================

/** 設問タイプに合わせて回答値を安全な形へ寄せる。変換不能なら undefined */
export function coerceAnswer(item: SurveyItem, raw: unknown): AnswerValue | undefined {
  if (raw === undefined || raw === null) return undefined;
  switch (item.type) {
    case 'short_text':
    case 'long_text':
    case 'dropdown':
    case 'date':
    case 'time':
    case 'single': {
      if (typeof raw === 'string') return raw;
      if (typeof raw === 'number') return String(raw);
      if (Array.isArray(raw)) return raw.length ? String(raw[0]) : undefined;
      return undefined;
    }
    case 'multiple': {
      if (Array.isArray(raw)) return raw.map((v) => String(v)).filter((v) => v !== '');
      if (typeof raw === 'string') return raw ? [raw] : [];
      return undefined;
    }
    case 'linear_scale':
    case 'rating': {
      if (typeof raw === 'number') return raw;
      if (typeof raw === 'string' && raw.trim() !== '' && !Number.isNaN(Number(raw))) return Number(raw);
      return undefined;
    }
    case 'grid_single': {
      if (typeof raw === 'object' && !Array.isArray(raw)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof v === 'string' && v) out[k] = v;
          else if (Array.isArray(v) && v.length) out[k] = String(v[0]);
        }
        return out;
      }
      return undefined;
    }
    case 'grid_multiple': {
      if (typeof raw === 'object' && !Array.isArray(raw)) {
        const out: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (Array.isArray(v)) out[k] = v.map((x) => String(x));
          else if (typeof v === 'string' && v) out[k] = [v];
        }
        return out;
      }
      return undefined;
    }
    case 'legacy_schedule': {
      let obj: unknown = raw;
      if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        try { obj = JSON.parse(raw); } catch { return undefined; }
      }
      if (typeof obj === 'object' && obj && !Array.isArray(obj)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (v === '○' || v === '△' || v === '×') out[k] = v;
        }
        return out;
      }
      return undefined;
    }
    case 'file': {
      if (Array.isArray(raw)) {
        return raw
          .filter((f) => f && typeof f === 'object' && typeof (f as FileAnswer).path === 'string')
          .map((f) => {
            const x = f as FileAnswer;
            return { path: x.path, name: String(x.name || ''), size: Number(x.size || 0), type: String(x.type || '') };
          });
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** 全回答を設問定義に照らして正規化。未知の設問 ID はそのまま残す（旧設問の保全） */
export function coerceAnswers(schema: SurveySchema, raw: Record<string, unknown>): Answers {
  const out: Answers = {};
  const byId = new Map(allQuestions(schema).map((q) => [q.id, q] as const));
  for (const [k, v] of Object.entries(raw || {})) {
    const item = byId.get(k);
    if (!item) {
      if (typeof v === 'string' || typeof v === 'number' || Array.isArray(v)) out[k] = v as AnswerValue;
      continue;
    }
    const c = coerceAnswer(item, v);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

// ============================================================
// 旧 KV 形式（Survey.tsx 旧実装）からの正規化
// ============================================================

export interface LegacyQuestion { id: string; type: string; question?: string; options?: string[]; required?: boolean }
export interface LegacySection { id: string; title?: string; type?: string; questions?: LegacyQuestion[]; schedule_slots?: string[] }

export function normalizeLegacySections(sections: LegacySection[] | undefined | null): SurveySchema {
  const out: SurveySection[] = [];
  for (const sec of sections || []) {
    const items: SurveyItem[] = [];
    if (sec.type === 'schedule') {
      const q = (sec.questions || [])[0];
      const labels = (q && q.options) || [];
      items.push({
        id: q ? q.id : newId('q'),
        type: 'legacy_schedule',
        title: (q && q.question) || '参加可能な日程',
        required: false,
        rows: labels.map((label) => ({ id: label, label })),
        columns: [
          { id: '○', label: '○' },
          { id: '△', label: '△' },
          { id: '×', label: '×' },
        ],
      });
    } else {
      for (const q of sec.questions || []) {
        const type: QuestionType = q.type === 'single' ? 'single' : q.type === 'multiple' ? 'multiple' : 'long_text';
        const item: SurveyItem = { id: q.id, type, title: q.question || '', required: !!q.required };
        if (type !== 'long_text') {
          // 旧データは選択肢ラベルのみ。ID にラベルを使い、回答（ラベル文字列）との対応を保つ
          item.options = (q.options || []).map((label) => ({ id: `legacy:${label}`, label }));
        }
        items.push(item);
      }
    }
    out.push({ id: sec.id, title: sec.title || '', items, next: 'next' });
  }
  if (out.length === 0) out.push(defaultSection(0));
  return { version: 2, sections: out };
}

// ============================================================
// 集計（フロント/Edge 共通の純関数）
// ============================================================

export interface ChoiceCount { label: string; count: number; /** 選択肢に無い自由記述（その他） */ other?: boolean }

export interface QuestionSummary {
  itemId: string;
  type: QuestionType;
  /** この設問に（空でない）回答した件数 */
  answered: number;
  /** 選択系: ラベルごとの件数（その他は個別テキストで集計） */
  counts?: ChoiceCount[];
  /** 目盛/評価: 値ごとの件数と平均 */
  distribution?: { value: number; count: number }[];
  average?: number | null;
  /** グリッド: rowId -> columnLabel -> count */
  grid?: Record<string, Record<string, number>>;
  /** 記述式/日付/時刻: 生の値（anonymized で返すかは呼び出し側で決める） */
  texts?: string[];
  /** ファイル: 件数のみ */
  fileCount?: number;
}

/**
 * 1 設問を集計する。texts を含めるか（自由記述の公開可否）は includeTexts で制御。
 */
export function summarizeQuestion(item: SurveyItem, responses: { answers: Answers }[], includeTexts = true): QuestionSummary {
  const type = item.type as QuestionType;
  const s: QuestionSummary = { itemId: item.id, type, answered: 0 };
  const values = responses.map((r) => r.answers[item.id]).filter((v) => !isAnswerEmpty(item, v));
  s.answered = values.length;

  switch (type) {
    case 'single':
    case 'dropdown':
    case 'multiple': {
      const labels = (item.options || []).map((o) => o.label);
      const map = new Map<string, number>();
      for (const l of labels) map.set(l, 0);
      const others = new Map<string, number>();
      for (const v of values) {
        const arr = Array.isArray(v) ? (v as string[]) : [String(v)];
        for (const x of arr) {
          if (map.has(x)) map.set(x, (map.get(x) || 0) + 1);
          else others.set(x, (others.get(x) || 0) + 1);
        }
      }
      s.counts = [
        ...labels.map((label) => ({ label, count: map.get(label) || 0 })),
        ...Array.from(others.entries()).sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count, other: true })),
      ];
      return s;
    }
    case 'linear_scale':
    case 'rating': {
      const min = type === 'rating' ? 1 : (item.scale_min ?? 1);
      const max = type === 'rating' ? (item.rating_max ?? 5) : (item.scale_max ?? 5);
      const dist: { value: number; count: number }[] = [];
      for (let i = min; i <= max; i++) dist.push({ value: i, count: 0 });
      let sum = 0;
      let n = 0;
      for (const v of values) {
        const num = Number(v);
        const d = dist.find((x) => x.value === num);
        if (d) { d.count += 1; sum += num; n += 1; }
      }
      s.distribution = dist;
      s.average = n ? Math.round((sum / n) * 100) / 100 : null;
      return s;
    }
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      const grid: Record<string, Record<string, number>> = {};
      const cols = effectiveColumns(item);
      for (const r of item.rows || []) {
        grid[r.id] = {};
        for (const c of cols) grid[r.id][c.label] = 0;
      }
      for (const v of values) {
        const rec = v as Record<string, string | string[]>;
        for (const [rowId, cell] of Object.entries(rec)) {
          if (!grid[rowId]) grid[rowId] = {};
          const cells = Array.isArray(cell) ? cell : [cell];
          for (const c of cells) {
            if (!c) continue;
            grid[rowId][c] = (grid[rowId][c] || 0) + 1;
          }
        }
      }
      s.grid = grid;
      return s;
    }
    case 'file': {
      let n = 0;
      for (const v of values) n += (v as FileAnswer[]).length;
      s.fileCount = n;
      return s;
    }
    default: {
      if (includeTexts) s.texts = values.map((v) => String(v));
      return s;
    }
  }
}

export function summarizeAll(schema: SurveySchema, responses: { answers: Answers }[], includeTexts = true): QuestionSummary[] {
  return allQuestions(schema).map((q) => summarizeQuestion(q, responses, includeTexts));
}

// ============================================================
// 表示用フォーマット
// ============================================================

/** 回答値を 1 行テキストに整形（回答者ごと表示 / CSV 用） */
export function formatAnswer(item: SurveyItem, value: AnswerValue | undefined | null): string {
  if (isAnswerEmpty(item, value)) return '';
  switch (item.type) {
    case 'multiple':
      return (value as string[]).join(', ');
    case 'linear_scale':
    case 'rating':
      return String(value);
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      const rec = value as Record<string, string | string[]>;
      const rows = item.rows || [];
      return rows
        .filter((r) => rec[r.id] !== undefined && rec[r.id] !== '' && !(Array.isArray(rec[r.id]) && (rec[r.id] as string[]).length === 0))
        .map((r) => `${r.label}: ${Array.isArray(rec[r.id]) ? (rec[r.id] as string[]).join(', ') : rec[r.id]}`)
        .join(' / ');
    }
    case 'file':
      return (value as FileAnswer[]).map((f) => f.name).join(', ');
    case 'date':
      return formatDateAnswer(item, String(value));
    default:
      return String(value);
  }
}

export function formatDateAnswer(item: SurveyItem, v: string): string {
  // 'YYYY-MM-DD' | 'YYYY-MM-DDTHH:mm' | 'MM-DD' | 'MM-DDTHH:mm'
  const m = v.match(/^(?:(\d{4})-)?(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/);
  if (!m) return v;
  const [, y, mo, d, hh, mm] = m;
  let s = y ? `${y}/${Number(mo)}/${Number(d)}` : `${Number(mo)}/${Number(d)}`;
  if (hh !== undefined) s += ` ${hh}:${mm}`;
  void item;
  return s;
}

// ============================================================
// Google フォーム URL 解析
// ============================================================

export interface ParsedFormUrl { form_url: string; form_id: string | null }

/**
 * 受け付ける形式:
 *   https://forms.gle/xxxx
 *   https://docs.google.com/forms/d/e/<pubId>/viewform
 *   https://docs.google.com/forms/d/<formId>/edit | /viewform
 * 戻り値の form_url は回答用に正規化（/edit → /viewform、クエリ除去）。
 */
export function parseGoogleFormUrl(input: string): ParsedFormUrl | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  let m = raw.match(/^https?:\/\/forms\.gle\/([A-Za-z0-9_-]+)/);
  if (m) return { form_url: `https://forms.gle/${m[1]}`, form_id: null };
  m = raw.match(/^https?:\/\/docs\.google\.com\/forms\/(?:u\/\d+\/)?d\/e\/([A-Za-z0-9_-]+)\/(viewform|formResponse)/);
  if (m) return { form_url: `https://docs.google.com/forms/d/e/${m[1]}/viewform`, form_id: null };
  m = raw.match(/^https?:\/\/docs\.google\.com\/forms\/(?:u\/\d+\/)?d\/(?!e\/)([A-Za-z0-9_-]+)(?:\/(edit|viewform|prefill))?/);
  if (m) return { form_url: `https://docs.google.com/forms/d/${m[1]}/viewform`, form_id: m[1] };
  return null;
}

export interface ParsedSheetUrl { spreadsheet_id: string; sheet_id: number | null }

export function parseSpreadsheetUrl(input: string): ParsedSheetUrl | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const m = raw.match(/^https?:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)/);
  if (!m) {
    // ID 単体
    if (/^[A-Za-z0-9_-]{20,}$/.test(raw)) return { spreadsheet_id: raw, sheet_id: null };
    return null;
  }
  const g = raw.match(/[#&?]gid=(\d+)/);
  return { spreadsheet_id: m[1], sheet_id: g ? Number(g[1]) : null };
}

/** YouTube URL → 埋め込み用 videoId */
export function parseYouTubeId(input: string): string | null {
  const raw = (input || '').trim();
  const m = raw.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/))([A-Za-z0-9_-]{6,})/);
  return m ? m[1] : null;
}
