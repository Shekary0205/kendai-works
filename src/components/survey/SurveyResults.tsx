/**
 * 結果画面シェル（UX 仕様 §4 / フロント契約 §5）
 *
 * 方針:
 *  - **非 fixed のカードビュー**。スクローラは Dashboard のオーバーレイなので window.scrollTo は使わない。
 *    ルート要素の padding / maxWidth / useScrollMemory は SurveyApp 側が持つ（ここは space-y-4 のみ）。
 *  - 戻るボタンの履歴登録は SurveyApp（`useBackButtonClose(view==='results', …)`）。ここでは登録しない。
 *    重ねる全画面（回答者詳細）は RespondentView が自前で `useBackButtonClose` を持つ。
 *  - チャートは results/Charts.tsx、回答者詳細は results/RespondentView.tsx、表は results/TableView.tsx。
 *  - クロスフィルタ: 設問どうし AND / 同一設問内 OR（aggregate.ts）。各カードは自設問の条件を除いた
 *    母集団で集計し、絞り込み前の分布をゴーストバーで重ねる。
 *  - タップできる面は <div role="button">（<button> + bg/border はテーマが筐体を描き直すため）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignLeft,
  BarChart3,
  Bell,
  Calendar,
  CalendarRange,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleDot,
  Clock,
  Columns,
  Copy,
  Download,
  ExternalLink,
  EyeOff,
  FileSpreadsheet,
  Grid3x3,
  LayoutGrid,
  Link as LinkIcon,
  Lock,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Star,
  Trash2,
  Type,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../ConfirmDialog';
import {
  ATTR_PREFIX,
  EMPTY_VALUE,
  applyFilters,
  applyFiltersExcept,
  attributeFilterGroups,
  channelLabel,
  dailyCounts,
  filterChoicesForItem,
  isFilterValid,
  makeAttrFilter,
  pct,
  searchResponses,
  type FilterChoice,
  type ResponseAttr,
  type ResponseFilter,
} from './aggregate';
import {
  ApiError,
  buildPublicUrl,
  closeSurvey,
  deleteResponse,
  listAllResponses,
  listNonRespondents,
  listResponses,
  remindNonRespondents,
  reopenSurvey,
  syncGoogleForm,
  updateSurvey,
} from './api';
import { exportCsv, exportXlsx, type ExportOptions } from './export';
import {
  ITEM_TYPE_META,
  allQuestions,
  defaultSettings,
  effectiveColumns,
  formatAnswer,
  formatDateAnswer,
  isAnswerEmpty,
  isEffectivelyClosed,
  questionNumbers,
  summarizeQuestion,
  type AnswerValue,
  type ChoiceCount,
  type FileAnswer,
  type GridColumn,
  type Survey,
  type SurveyItem,
  type SurveyResponse,
  type SurveySchema,
} from './schema';
import {
  Avatar,
  Badge,
  Banner,
  BottomSheet,
  Button,
  Card,
  Chip,
  EmptyState,
  IconButton,
  Segmented,
  SelectInput,
  Toggle,
  Spinner,
  TextInput,
  copyToClipboard,
  cx,
  deadlineLabel,
  formatDateTimeJa,
  openExternal,
  relativeTimeJa,
  toast,
} from './ui';
import { BarList, ColumnHistogram, DailyTrend, FileList, GridHeatmap, Histogram, LinkButton, TextAnswers } from './results/Charts';
import { RespondentView } from './results/RespondentView';
import { TableView } from './results/TableView';

// ============================================================
// 定数
// ============================================================

/** 表モードの値は Tailwind クラス検査の誤検知を避けるため table_view とする */
type Mode = 'summary' | 'individual' | 'table_view';
type SortKey = 'new' | 'old' | 'name';

const MODE_KEY = 'kw-survey-resultmode';
const POLL_MS = 30000;
const REMIND_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 比較軸（積み上げ）の系列色。トークンのみ */
const SERIES_COLORS = [
  'var(--color-blue-500)',
  'var(--color-indigo-500)',
  'var(--color-purple-500)',
  'var(--color-green-500)',
  'var(--color-yellow-500)',
  'var(--color-red-500)',
  'var(--color-pink-500)',
  'var(--color-gray-500)',
];
const MAX_SERIES = SERIES_COLORS.length;
const OTHER_SERIES = 'その他';

const CHANNEL_LABEL: Record<SurveyResponse['channel'], string> = {
  app: 'アプリ',
  public: '公開リンク',
  google_form: 'Google フォーム',
};

type IconComponent = React.ComponentType<{ className?: string }>;
const TYPE_ICON: Record<string, IconComponent> = {
  Type,
  AlignLeft,
  CircleDot,
  CheckSquare,
  ChevronDown,
  SlidersHorizontal,
  Star,
  Grid3x3,
  LayoutGrid,
  Calendar,
  Clock,
  Upload,
  CalendarRange,
};

/** 「絞り込み中」トーストはセッション内 1 回だけ */
let filterHintShown = false;

/** Google フォームの「メールアドレス」列（GoogleFormRegister と同じ判定） */
const GF_EMAIL_HEADER_RE = /^(メール\s?アドレス|email\s?address)$/i;

// ============================================================
// 純関数ヘルパー
// ============================================================

function shortText(s: string, max: number): string {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '(無題)';
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function filterKey(itemId: string, value: string | number): string {
  return JSON.stringify([itemId, String(value)]);
}

/**
 * サブ行の「最も多い日」は UX §4.3 のとおり `M/D`。
 * `formatDateAnswer` は値に年があると `YYYY/M/D` を返すので、ここで年だけ落とす
 * （サブ行は 1 行 truncate なので、年の分だけ後ろの情報が押し出されてしまう）。
 */
function shortDateAnswer(item: SurveyItem, v: string): string {
  return formatDateAnswer(item, v).replace(/^\d{4}\//, '');
}

/**
 * 条件チップに出す値の表示名。
 * グリッドの値は `${rowId}::${列ラベル}` なので、行 ID を行ラベルに解決する（UX §4.2）。
 */
function filterValueLabel(item: SurveyItem | undefined, value: string | number): string {
  const raw = String(value);
  if (raw === EMPTY_VALUE) return '未回答';
  if (item && item.type === 'date') return formatDateAnswer(item, raw);
  if (raw.indexOf('::') < 0) return raw;
  const [rowId, col] = raw.split('::');
  const row = item ? (item.rows || []).find((r) => r.id === rowId) : undefined;
  return `${row ? row.label : rowId} ${col}`.trim();
}

/** 回答者属性の見出し（aggregate 側の候補が消えたときの控え） */
const ATTR_NAME: Record<ResponseAttr, string> = {
  channel: '回答経路',
  organization: '所属団体',
  date: '回答日',
};

/** `__attr:<attr>` なら属性、設問 ID なら null */
function attrOfKey(itemId: string): ResponseAttr | null {
  if (itemId.indexOf(ATTR_PREFIX) !== 0) return null;
  const attr = itemId.slice(ATTR_PREFIX.length) as ResponseAttr;
  return ATTR_NAME[attr] ? attr : null;
}

/** 属性値の表示名（attributeFilterGroups と同じ整形。候補が消えていても読めるように） */
function attrValueLabel(attr: ResponseAttr, value: string | number): string {
  const raw = String(value);
  if (attr === 'channel') return channelLabel(raw as SurveyResponse['channel']);
  if (attr === 'date') {
    const [, m, d] = raw.split('-');
    return m && d ? `${Number(m)}/${Number(d)}` : raw;
  }
  return raw;
}

/** 絞り込みシート 1 段目の 1 行（回答者属性 または 設問） */
interface FilterGroup {
  /** フィルタの itemId（設問 ID または `__attr:<attr>`） */
  key: string;
  name: string;
  attr?: ResponseAttr;
  choices: FilterChoice[];
}

/** 選択系の回答がそのラベルを含むか */
function answerHasLabel(item: SurveyItem, value: AnswerValue | undefined, label: string): boolean {
  if (isAnswerEmpty(item, value)) return false;
  if (item.type === 'multiple') return (value as string[]).indexOf(label) >= 0;
  return String(value) === label;
}

/** 目盛・評価の取りうる値 */
function scaleRange(item: SurveyItem): { min: number; max: number } {
  if (item.type === 'rating') return { min: 1, max: item.rating_max ?? 5 };
  return { min: item.scale_min ?? 1, max: item.scale_max ?? 5 };
}

/** 比較軸の候補（1 回答＝1 値の設問のみ） */
function isAxisCandidate(item: SurveyItem): boolean {
  return item.type === 'single' || item.type === 'dropdown' || item.type === 'linear_scale' || item.type === 'rating';
}

/** 1 回答の比較軸の値（文字列化） */
function axisRawValue(axis: SurveyItem, r: SurveyResponse): string | null {
  const v = r.answers[axis.id];
  if (isAnswerEmpty(axis, v)) return null;
  if (Array.isArray(v)) return null;
  if (typeof v === 'object') return null;
  return String(v);
}

interface AxisSeries {
  keys: string[];
  /** 8 系列を超えた分は「その他」にまとめる */
  normalize: (raw: string | null) => string | null;
}

function buildAxisSeries(axis: SurveyItem, rows: SurveyResponse[]): AxisSeries {
  const known: string[] = [];
  if (axis.type === 'linear_scale' || axis.type === 'rating') {
    const { min, max } = scaleRange(axis);
    for (let i = min; i <= max; i++) known.push(String(i));
  } else {
    for (const o of axis.options || []) known.push(o.label);
  }
  const seen = new Set<string>();
  for (const r of rows) {
    const v = axisRawValue(axis, r);
    if (v !== null) seen.add(v);
  }
  const ordered: string[] = [];
  for (const k of known) if (seen.has(k)) ordered.push(k);
  seen.forEach((v) => { if (ordered.indexOf(v) < 0) ordered.push(v); });

  if (ordered.length <= MAX_SERIES) {
    return { keys: ordered, normalize: (raw) => raw };
  }
  const kept = ordered.slice(0, MAX_SERIES - 1);
  const keptSet = new Set(kept);
  return {
    keys: [...kept, OTHER_SERIES],
    normalize: (raw) => (raw === null ? null : (keptSet.has(raw) ? raw : OTHER_SERIES)),
  };
}

/** 日付・時刻の値ごとの件数（ラベルは表示用、フィルタは生値） */
function valueCounts(item: SurveyItem, rows: SurveyResponse[]): { counts: ChoiceCount[]; rawOf: Record<string, string> } {
  const map = new Map<string, number>();
  for (const r of rows) {
    const v = r.answers[item.id];
    if (isAnswerEmpty(item, v)) continue;
    const raw = String(v);
    map.set(raw, (map.get(raw) || 0) + 1);
  }
  const raws = Array.from(map.keys()).sort();
  const rawOf: Record<string, string> = {};
  const counts: ChoiceCount[] = raws.map((raw) => {
    const label = item.type === 'date' ? formatDateAnswer(item, raw) : raw;
    rawOf[label] = raw;
    return { label, count: map.get(raw) || 0 };
  });
  return { counts, rawOf };
}

/** Google フォームでメール列（回答者の突合に使う列）が対応付いているか（UX §4.5） */
function hasGoogleEmailMapping(survey: Survey, responses: SurveyResponse[]): boolean {
  const headers = survey.schema ? (survey.schema.gf_headers || []) : [];
  if (headers.some((h) => GF_EMAIL_HEADER_RE.test((h || '').trim()))) return true;
  // Forms API 由来はヘッダー行を持たないので、取り込んだ回答のメール／突合済みユーザーで判定する
  return responses.some((r) => !!r.respondent_email || !!r.user_id);
}

function sortResponses(rows: SurveyResponse[], key: SortKey): SurveyResponse[] {
  const arr = [...rows];
  if (key === 'old') {
    arr.sort((a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime());
  } else if (key === 'name') {
    arr.sort((a, b) => (a.respondent_name || '').localeCompare(b.respondent_name || '', 'ja'));
  } else {
    arr.sort((a, b) => new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime());
  }
  return arr;
}

function latestSubmittedAt(rows: SurveyResponse[]): string | null {
  let best: string | null = null;
  let bestTime = 0;
  for (const r of rows) {
    const t = new Date(r.submitted_at).getTime();
    if (!Number.isNaN(t) && t > bestTime) { bestTime = t; best = r.submitted_at; }
  }
  return best;
}

function errorMessage(e: unknown, fallback: string): string {
  const err = e as ApiError;
  return (err && err.message) ? err.message : fallback;
}

// ============================================================
// 小さな表示部品
// ============================================================

function Legend({ keys }: { keys: string[] }) {
  if (!keys.length) return null;
  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {keys.map((k, i) => (
        <span key={k} className="inline-flex items-center gap-1 text-xs text-gray-600">
          <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: SERIES_COLORS[i % SERIES_COLORS.length] }} />
          {shortText(k, 12)}
        </span>
      ))}
    </div>
  );
}

/** シートの行（UX §1.3 と同じ見た目） */
function MenuRow({ icon, label, onClick, tone }: { icon: React.ReactNode; label: string; onClick: () => void; tone?: 'red' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx('w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors', tone === 'red' ? 'text-red-600' : 'text-gray-900')}
      style={{ minHeight: 44 }}
    >
      <span className={tone === 'red' ? 'text-red-600 flex-shrink-0' : 'text-gray-500 flex-shrink-0'}>{icon}</span>
      <span className="text-sm">{label}</span>
    </button>
  );
}

/** 経過時間の統計セル（「1時間30分」形式） */
function DurationStat({ label, minutes }: { label: string; minutes: number }) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const text = h > 0 ? `${h}時間${m > 0 ? `${m}分` : ''}` : `${m}分`;
  return (
    <div className="text-center">
      <div className="text-gray-900" style={{ fontSize: 18, fontWeight: 700, lineHeight: '1.2' }}>{text}</div>
      <div className="text-xs text-gray-500">{label}</div>
    </div>
  );
}

interface StackedRow {
  label: string;
  count: number;
  segments: number[];
  /** 選択肢にない回答（「その他・選択肢にない回答」にまとめる） */
  other?: boolean;
}

function StackedBarList({
  rows, total, seriesKeys, onSelect, selectedLabels,
}: {
  rows: StackedRow[];
  total: number;
  seriesKeys: string[];
  onSelect?: (label: string) => void;
  selectedLabels: string[];
}) {
  const [byCount, setByCount] = useState(false);
  const main = useMemo(() => {
    const list = rows.filter((r) => !r.other);
    return byCount ? [...list].sort((a, b) => b.count - a.count) : list;
  }, [rows, byCount]);
  const others = useMemo(() => rows.filter((r) => r.other), [rows]);

  if (!rows.length) return <p className="text-sm text-gray-400">回答なし</p>;

  const renderRow = (row: StackedRow) => {
    const selected = selectedLabels.indexOf(row.label) >= 0;
    const width = pct(row.count, total);
    return (
      <div
        key={row.label}
        role={onSelect ? 'button' : undefined}
        tabIndex={onSelect ? 0 : undefined}
        aria-pressed={onSelect ? selected : undefined}
        className={cx('rounded-lg px-2 py-2 transition-colors', onSelect && 'cursor-pointer', selected && 'ring-2 ring-blue-500')}
        style={{ minHeight: 44 }}
        onClick={onSelect ? () => onSelect(row.label) : undefined}
        onKeyDown={onSelect ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(row.label); } } : undefined}
      >
        <div className="flex items-start justify-between gap-2">
          <span className="text-sm text-gray-900 line-clamp-2">{row.label}</span>
          <span className="text-sm text-gray-700 whitespace-nowrap">{row.count} ({width}%)</span>
        </div>
        <div className="relative rounded-full overflow-hidden mt-1" style={{ height: 8, backgroundColor: 'var(--color-gray-100)' }}>
          <div className="absolute inset-0 flex rounded-full overflow-hidden" style={{ width: `${width}%` }}>
            {row.segments.map((n, i) => (
              n > 0 ? (
                <span
                  key={seriesKeys[i] || i}
                  style={{ width: `${row.count ? (n / row.count) * 100 : 0}%`, backgroundColor: SERIES_COLORS[i % SERIES_COLORS.length] }}
                />
              ) : null
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div>
      <div className="space-y-1">{main.map(renderRow)}</div>
      {others.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <p className="text-xs text-gray-500 mb-1">その他・選択肢にない回答</p>
          <div className="space-y-1">{others.map(renderRow)}</div>
        </div>
      )}
      {main.length > 1 && (
        <div className="flex gap-3 mt-2">
          <LinkButton onClick={() => setByCount((v) => !v)}>{byCount ? '選択肢順' : '件数順'}</LinkButton>
        </div>
      )}
    </div>
  );
}

function AxisAverages({ item, rows, axis }: { item: SurveyItem; rows: SurveyResponse[]; axis: SurveyItem }) {
  const { min, max } = scaleRange(item);
  const series = buildAxisSeries(axis, rows);
  const stats = series.keys.map((k) => {
    let sum = 0;
    let n = 0;
    for (const r of rows) {
      if (series.normalize(axisRawValue(axis, r)) !== k) continue;
      const v = r.answers[item.id];
      if (isAnswerEmpty(item, v)) continue;
      const num = Number(v);
      if (Number.isNaN(num)) continue;
      sum += num;
      n += 1;
    }
    return { key: k, average: n ? Math.round((sum / n) * 100) / 100 : null, count: n };
  }).filter((s) => s.count > 0);

  if (!stats.length) return <p className="text-sm text-gray-400">比較できる回答がありません</p>;
  const span = Math.max(1, max - min);
  return (
    <div className="space-y-1">
      {stats.map((s, i) => (
        <div key={s.key} style={{ minHeight: 36 }}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-gray-600 truncate">{shortText(s.key, 16)}</span>
            <span className="text-xs text-gray-700 whitespace-nowrap">{s.average === null ? '—' : s.average.toFixed(1)}（{s.count}）</span>
          </div>
          <div className="relative rounded-full overflow-hidden mt-1" style={{ height: 8, backgroundColor: 'var(--color-gray-100)' }}>
            <div
              className="absolute inset-0 rounded-full"
              style={{
                width: `${s.average === null ? 0 : Math.max(2, Math.min(100, ((s.average - min) / span) * 100))}%`,
                backgroundColor: SERIES_COLORS[i % SERIES_COLORS.length],
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

// ============================================================
// 設問カード
// ============================================================

interface QuestionCardProps {
  item: SurveyItem;
  number: number | null;
  /** 自設問の条件を除いた母集団 */
  rows: SurveyResponse[];
  /** 絞り込み前の全回答（ゴーストバー用） */
  allRows: SurveyResponse[];
  selectedValues: (string | number)[];
  hasOwnFilter: boolean;
  axis: SurveyItem | null;
  anonymous: boolean;
  googleSourced: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onToggleFilter: (itemId: string, value: string | number, label?: string) => void;
  onOpenRespondent: (responseId: string) => void;
}

function QuestionCard({
  item, number, rows, allRows, selectedValues, hasOwnFilter, axis, anonymous, googleSourced,
  collapsed, onToggleCollapse, onToggleFilter, onOpenRespondent,
}: QuestionCardProps) {
  const meta = ITEM_TYPE_META[item.type];
  const Icon = TYPE_ICON[meta.icon] || CircleDot;

  const summary = useMemo(() => summarizeQuestion(item, rows, true), [item, rows]);
  const ghost = useMemo(() => summarizeQuestion(item, allRows, false), [item, allRows]);

  const selectedLabels = useMemo(() => selectedValues.map((v) => String(v)), [selectedValues]);
  const selectedNumbers = useMemo(
    () => selectedValues.map((v) => Number(v)).filter((n) => !Number.isNaN(n)),
    [selectedValues],
  );

  const dateCounts = useMemo(
    () => ((item.type === 'date' || item.type === 'time') ? valueCounts(item, rows) : null),
    [item, rows],
  );
  const dateGhost = useMemo(
    () => ((item.type === 'date' || item.type === 'time') ? valueCounts(item, allRows) : null),
    [item, allRows],
  );

  const textItems = useMemo(() => {
    if (item.type !== 'short_text' && item.type !== 'long_text') return [];
    return rows
      .filter((r) => !isAnswerEmpty(item, r.answers[item.id]))
      .map((r) => ({
        text: formatAnswer(item, r.answers[item.id]),
        respondent: anonymous ? null : (r.respondent_name || null),
        date: r.submitted_at,
        responseId: r.id,
      }));
  }, [item, rows, anonymous]);

  const files = useMemo(() => {
    if (item.type !== 'file') return [];
    const out: (FileAnswer & { respondent: string })[] = [];
    for (const r of rows) {
      const v = r.answers[item.id];
      if (isAnswerEmpty(item, v)) continue;
      for (const f of (v as FileAnswer[])) out.push({ ...f, respondent: anonymous ? '' : (r.respondent_name || '') });
    }
    return out;
  }, [item, rows, anonymous]);

  const stacked = useMemo(() => {
    if (!axis || !summary.counts) return null;
    const series = buildAxisSeries(axis, rows);
    const stackRows: StackedRow[] = summary.counts.map((c) => {
      const segments = series.keys.map(() => 0);
      for (const r of rows) {
        if (!answerHasLabel(item, r.answers[item.id], c.label)) continue;
        const key = series.normalize(axisRawValue(axis, r));
        if (key === null) continue;
        const idx = series.keys.indexOf(key);
        if (idx >= 0) segments[idx] += 1;
      }
      return { label: c.label, count: c.count, segments, other: c.other };
    });
    return { series, rows: stackRows };
  }, [axis, summary.counts, rows, item]);

  const answered = summary.answered;
  const skipped = Math.max(0, rows.length - answered);

  // ---- グリッド（legacy_schedule は列を持たないので ○/△/× を補う）
  const isGrid = item.type === 'grid_single' || item.type === 'grid_multiple' || item.type === 'legacy_schedule';
  const isMultiGrid = item.type === 'grid_multiple' || item.type === 'legacy_schedule';
  const gridColumns = useMemo<GridColumn[]>(() => effectiveColumns(item), [item]);

  /** 行ごとの「回答した人数」（複数選択グリッドの % 分母。UX §4.3） */
  const gridRespondentsByRow = useMemo<Record<string, number>>(() => {
    if (!isGrid) return {};
    const out: Record<string, number> = {};
    for (const r of item.rows || []) {
      let n = 0;
      for (const res of rows) {
        const v = res.answers[item.id];
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const cell = (v as Record<string, string | string[]>)[r.id];
        if (cell === undefined) continue;
        if (Array.isArray(cell) ? cell.length > 0 : !!cell) n += 1;
      }
      out[r.id] = n;
    }
    return out;
  }, [isGrid, item, rows]);

  // ---- 日付 / 時刻（UX §4.3）
  const dateStats = useMemo(() => {
    if (item.type !== 'date') return null;
    const byDay = new Map<string, number>();
    const byBucket = [0, 0, 0, 0];
    let withTime = 0;
    for (const r of rows) {
      const v = r.answers[item.id];
      if (isAnswerEmpty(item, v)) continue;
      const raw = String(v);
      const day = raw.split('T')[0];
      byDay.set(day, (byDay.get(day) || 0) + 1);
      const m = raw.match(/T(\d{2}):/);
      if (m) {
        withTime += 1;
        const h = Number(m[1]);
        byBucket[Math.min(3, Math.floor(h / 6))] += 1;
      }
    }
    let topDay = '';
    let topCount = 0;
    byDay.forEach((n, day) => { if (n > topCount) { topCount = n; topDay = day; } });
    return { topDay, topCount, withTime, byBucket };
  }, [item, rows]);

  const timeStats = useMemo(() => {
    if (item.type !== 'time' || item.time_mode === 'duration') return null;
    const hours = new Array<number>(24).fill(0);
    let any = false;
    for (const r of rows) {
      const v = r.answers[item.id];
      if (isAnswerEmpty(item, v)) continue;
      const m = String(v).match(/^(\d{1,2}):(\d{2})/);
      if (!m) continue;
      const h = Math.min(23, Math.max(0, Number(m[1])));
      hours[h] += 1;
      any = true;
    }
    if (!any) return null;
    let topHour = 0;
    for (let i = 1; i < 24; i++) if (hours[i] > hours[topHour]) topHour = i;
    return { hours, topHour };
  }, [item, rows]);

  const durationStats = useMemo(() => {
    if (item.type !== 'time' || item.time_mode !== 'duration') return null;
    const minutes: number[] = [];
    for (const r of rows) {
      const v = r.answers[item.id];
      if (isAnswerEmpty(item, v)) continue;
      const m = String(v).match(/^(\d{1,3}):(\d{2})/);
      if (!m) continue;
      minutes.push(Number(m[1]) * 60 + Number(m[2]));
    }
    if (!minutes.length) return null;
    const sum = minutes.reduce((s, n) => s + n, 0);
    return {
      average: Math.round(sum / minutes.length),
      min: Math.min(...minutes),
      max: Math.max(...minutes),
    };
  }, [item, rows]);

  const copyTexts = useCallback(() => {
    void copyToClipboard(textItems.map((t) => t.text).join('\n')).then((ok) => {
      toast(ok ? 'コピーしました' : 'コピーできませんでした', ok ? {} : { tone: 'error' });
    });
  }, [textItems]);

  let body: React.ReactNode = null;
  if (answered === 0 && item.type !== 'file') {
    body = <p className="text-sm text-gray-400">回答なし</p>;
  } else if (summary.counts) {
    body = stacked ? (
      <div>
        <Legend keys={stacked.series.keys} />
        <StackedBarList
          rows={stacked.rows}
          total={answered}
          seriesKeys={stacked.series.keys}
          selectedLabels={selectedLabels}
          onSelect={(label) => onToggleFilter(item.id, label, label)}
        />
      </div>
    ) : (
      <BarList
        counts={summary.counts}
        total={answered}
        ghost={ghost.counts}
        ghostTotal={ghost.answered}
        selected={selectedLabels}
        onSelect={(label) => onToggleFilter(item.id, label, label)}
      />
    );
  } else if (summary.distribution) {
    body = axis ? (
      <div>
        <Legend keys={buildAxisSeries(axis, rows).keys} />
        <AxisAverages item={item} rows={rows} axis={axis} />
      </div>
    ) : (
      <Histogram
        distribution={summary.distribution}
        average={summary.average ?? null}
        minLabel={item.scale_min_label}
        maxLabel={item.scale_max_label}
        icon={item.type === 'rating' ? (item.rating_icon || 'star') : null}
        selected={selectedNumbers}
        onSelect={(value) => onToggleFilter(item.id, value, String(value))}
      />
    );
  } else if (summary.grid) {
    body = (
      <GridHeatmap
        rows={item.rows || []}
        columns={gridColumns}
        grid={summary.grid}
        total={answered}
        multi={isMultiGrid}
        respondentsByRow={gridRespondentsByRow}
        selected={selectedLabels}
        onSelect={(rowId, columnLabel) => {
          const row = (item.rows || []).find((x) => x.id === rowId);
          onToggleFilter(item.id, `${rowId}::${columnLabel}`, `${row ? row.label : ''} ${columnLabel}`.trim());
        }}
      />
    );
  } else if (item.type === 'file') {
    body = <FileList files={files} googleSourced={googleSourced} />;
  } else if (dateCounts) {
    const valueBars = (
      <BarList
        counts={dateCounts.counts}
        total={answered}
        ghost={dateGhost ? dateGhost.counts : undefined}
        ghostTotal={dateGhost ? dateGhost.counts.reduce((s, c) => s + c.count, 0) : undefined}
        selected={selectedValues.map((v) => String(v))}
        defaultSort="option"
        onSelect={(label) => {
          const raw = dateCounts.rawOf[label];
          if (raw !== undefined) onToggleFilter(item.id, raw, label);
        }}
      />
    );
    if (timeStats) {
      // 時刻: 24 列の縦ヒストグラム（目盛は 0/6/12/18 のみ）＋最も多い時間帯（UX §4.3）
      body = (
        <ColumnHistogram
          bars={timeStats.hours.map((count, h) => ({
            key: String(h),
            label: String(h),
            count,
            tick: h % 6 === 0,
          }))}
          caption={`最も多い時間帯 ${timeStats.topHour}〜${timeStats.topHour + 1} 時`}
        />
      );
    } else if (durationStats) {
      body = (
        <div>
          <div className="grid grid-cols-3 gap-2">
            <DurationStat label="平均" minutes={durationStats.average} />
            <DurationStat label="最短" minutes={durationStats.min} />
            <DurationStat label="最長" minutes={durationStats.max} />
          </div>
          <div style={{ marginTop: 12 }}>{valueBars}</div>
        </div>
      );
    } else if (item.type === 'date' && dateStats && dateStats.withTime > 0) {
      body = (
        <div>
          {valueBars}
          <div style={{ marginTop: 12 }}>
            <p className="text-xs text-gray-500 mb-1">時間帯</p>
            <ColumnHistogram
              bars={['0-6', '6-12', '12-18', '18-24'].map((label, i) => ({
                key: label,
                label,
                count: dateStats.byBucket[i],
                tick: true,
              }))}
            />
          </div>
        </div>
      );
    } else {
      body = valueBars;
    }
  } else {
    body = (
      <TextAnswers
        texts={textItems.map((t) => t.text)}
        items={textItems}
        total={answered}
        clamp={item.type === 'long_text'}
        onOpenRespondent={onOpenRespondent}
      />
    );
  }

  const isText = item.type === 'short_text' || item.type === 'long_text';

  return (
    <Card>
      <div className="flex items-start gap-2">
        {number !== null && <Badge tone="blue">Q{number}</Badge>}
        <Icon className="w-4 h-4 text-gray-400 flex-shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-gray-900 break-words" style={{ fontSize: 15, fontWeight: 600 }}>{item.title || '(無題の設問)'}</p>
          <p className="text-xs text-gray-500 mt-1">
            回答 {answered} · 未回答 {skipped} · {meta.label}
            {dateStats && dateStats.topCount > 0
              ? ` · 最も多い日: ${shortDateAnswer(item, dateStats.topDay)}（${dateStats.topCount}）`
              : ''}
          </p>
          {hasOwnFilter && <p className="text-xs text-gray-400">（この設問の条件は除いて表示）</p>}
          {googleSourced && item.gf && !item.gf.manual && (
            <p className="text-xs text-gray-400">自動: {meta.short}</p>
          )}
        </div>
        <IconButton label={collapsed ? '開く' : '折りたたむ'} onClick={onToggleCollapse}>
          {collapsed ? <ChevronDown className="w-5 h-5" /> : <ChevronUp className="w-5 h-5" />}
        </IconButton>
      </div>

      {!collapsed && (
        <div style={{ marginTop: 12 }}>
          {body}
          {isText && textItems.length > 0 && (
            <div className="flex gap-3 mt-2">
              <LinkButton onClick={copyTexts}>回答をコピー</LinkButton>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// ============================================================
// 本体
// ============================================================

/** 「⋯ その他の操作」から親（SurveyApp）に委ねる操作（UX §4.1） */
export type SurveyResultsAction = 'duplicate' | 'delete' | 'googleMapping';

export interface SurveyResultsProps {
  organizationId: string;
  survey: Survey;
  currentUserId: string;
  canEdit: boolean;
  onBack: () => void;
  onEdit?: () => void;
  onShare?: () => void;
  onViewers?: () => void;
  onClosedChange?: (survey: Survey) => void;
  /** 複製 / 削除 / 列と設問の設定（SurveyApp の handleAction をそのまま渡せる） */
  onAction?: (action: SurveyResultsAction, survey: Survey) => void;
}

export function SurveyResults({
  organizationId,
  survey: surveyProp,
  currentUserId,
  canEdit,
  onBack,
  onEdit,
  onShare,
  onViewers,
  onClosedChange,
  onAction,
}: SurveyResultsProps) {
  const [survey, setSurvey] = useState<Survey>(surveyProp);
  const surveyId = surveyProp.id;

  // 親から新しい survey が来たら同期（同一内容での無限ループを避けるため id/更新時刻/状態で判定）
  const propStamp = `${surveyProp.id}:${surveyProp.updated_at}:${surveyProp.status}`;
  const propStampRef = useRef(propStamp);
  useEffect(() => {
    if (propStampRef.current !== propStamp) {
      propStampRef.current = propStamp;
      setSurvey(surveyProp);
    }
  }, [propStamp, surveyProp]);

  const schema: SurveySchema = survey.schema;
  const googleSourced = survey.source_type === 'google_form';
  const anonymous = !!(survey.settings && survey.settings.anonymous_results) && !canEdit;
  const closed = isEffectivelyClosed(survey);

  // ---- データ
  const [responses, setResponses] = useState<SurveyResponse[]>([]);
  const [loadedTotal, setLoadedTotal] = useState(0);
  const [serverTotal, setServerTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  // ---- 表示状態
  const [mode, setMode] = useState<Mode>(() => {
    try {
      const v = window.localStorage.getItem(MODE_KEY);
      if (v === 'summary' || v === 'individual' || v === 'table_view') return v;
    } catch { /* 参照できなくても既定で動く */ }
    return 'summary';
  });
  const [filters, setFilters] = useState<ResponseFilter[]>([]);
  const [search, setSearch] = useState('');
  const [axisId, setAxisId] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('new');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [detailIndex, setDetailIndex] = useState<number | null>(null);

  // ---- 操作状態
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncCooldown, setSyncCooldown] = useState(false);
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'csv' | 'xlsx'>('csv');
  const [exportScope, setExportScope] = useState<'all' | 'filtered'>('all');
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  /** 出力に回答者名・メールを含める（匿名フォームでは常に false。UX §4.8） */
  const [includeNamesPref, setIncludeNamesPref] = useState(true);
  /** Excel に集計シートを付ける（UX §4.8） */
  const [includeSummarySheetPref, setIncludeSummarySheetPref] = useState(true);
  /** Excel に未回答者シートを付ける（未回答者を取得できているときだけ選べる。UX §4.8） */
  const [includeNonRespSheetPref, setIncludeNonRespSheetPref] = useState(true);
  const [targets, setTargets] = useState<number | null>(null);
  const [nonRespondents, setNonRespondents] = useState<{ id: string; name: string }[]>([]);
  const [lastRemindedAt, setLastRemindedAt] = useState<string | null>(null);
  const [nonRespLoaded, setNonRespLoaded] = useState(false);
  const [remindConfirm, setRemindConfirm] = useState(false);
  const [reminding, setReminding] = useState(false);

  // ---- 絞り込みシート（UX §4.2）/ その他の操作シート（UX §4.1）
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  /** 2 段目で編集中のグループ（設問 ID または `__attr:<attr>`）。null なら 1 段目 */
  const [filterGroupKey, setFilterGroupKey] = useState<string | null>(null);
  /** 2 段目のチェック状態（「適用」を押すまで結果には反映しない） */
  const [draftValues, setDraftValues] = useState<(string | number)[]>([]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [summaryBusy, setSummaryBusy] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  // ---- 取得
  const load = useCallback(async (opts: { sync?: boolean; silent?: boolean } = {}) => {
    if (!opts.silent) setLoading(true);
    setError(null);
    try {
      const res = await listAllResponses(organizationId, surveyId, !!opts.sync);
      if (!mountedRef.current) return;
      setResponses(res.responses || []);
      setLoadedTotal(res.total || 0);
      setServerTotal(res.total || 0);
      if (res.survey) setSurvey(res.survey);
      setForbidden(false);
    } catch (e) {
      if (!mountedRef.current) return;
      const err = e as ApiError;
      if (err && err.status === 403) setForbidden(true);
      else setError(errorMessage(e, '集計を読み込めませんでした'));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [organizationId, surveyId]);

  // 初回取得（Google 型は最終同期から 60 秒以上なら 1 回だけ同期してから取得）
  const autoSyncedRef = useRef(false);
  const surveyRef = useRef(survey);
  surveyRef.current = survey;
  useEffect(() => {
    const current = surveyRef.current;
    const last = current.google_form ? current.google_form.last_synced_at : null;
    const stale = !last || (Date.now() - new Date(last).getTime()) > 60000;
    const shouldSync = current.source_type === 'google_form' && stale && !autoSyncedRef.current;
    if (shouldSync) autoSyncedRef.current = true;
    void load({ sync: shouldSync });
  }, [load]);

  // 未回答者（対象数はヘッダーの分母にも使う）
  useEffect(() => {
    let alive = true;
    listNonRespondents(organizationId, surveyId)
      .then((r) => {
        if (!alive) return;
        setTargets(typeof r.targets === 'number' ? r.targets : null);
        setNonRespondents(r.nonRespondents || []);
        setLastRemindedAt(r.lastRemindedAt || null);
        setNonRespLoaded(true);
      })
      .catch(() => { if (alive) setNonRespLoaded(true); });
    return () => { alive = false; };
  }, [organizationId, surveyId]);

  // 30 秒ポーリング（total の比較だけ。自動では差し替えない）
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      listResponses(organizationId, surveyId, { limit: 1 })
        .then((r) => { if (mountedRef.current) setServerTotal(r.total || 0); })
        .catch(() => { /* ポーリングの失敗は黙って無視 */ });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [organizationId, surveyId]);

  const newCount = Math.max(0, serverTotal - loadedTotal);

  // ---- 絞り込み
  const questions = useMemo(() => allQuestions(schema), [schema]);
  const numbers = useMemo(() => questionNumbers(schema), [schema]);
  const activeFilters = useMemo(() => filters.filter((f) => isFilterValid(schema, f)), [filters, schema]);
  const filtered = useMemo(() => applyFilters(schema, responses, activeFilters), [schema, responses, activeFilters]);
  const searched = useMemo(() => searchResponses(schema, filtered, search), [schema, filtered, search]);
  const sorted = useMemo(() => sortResponses(searched, sortKey), [searched, sortKey]);
  const detailList = mode === 'table_view' ? filtered : sorted;

  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const responsesRef = useRef(responses);
  responsesRef.current = responses;
  const schemaRef = useRef(schema);
  schemaRef.current = schema;

  const toggleFilter = useCallback((itemId: string, value: string | number, label?: string) => {
    const key = filterKey(itemId, value);
    const prev = filtersRef.current;
    const exists = prev.some((f) => filterKey(f.itemId, f.value) === key);
    const next = exists
      ? prev.filter((f) => filterKey(f.itemId, f.value) !== key)
      : [...prev, { itemId, value }];
    filtersRef.current = next;
    setFilters(next);
    if (!exists && !filterHintShown) {
      filterHintShown = true;
      const n = applyFilters(schemaRef.current, responsesRef.current, next).length;
      toast(`「${label || value}」で絞り込み中 — ${n} 件`, {
        actionLabel: '元に戻す',
        onAction: () => { filtersRef.current = prev; setFilters(prev); },
      });
    }
  }, []);

  const clearFilters = useCallback(() => {
    filtersRef.current = [];
    setFilters([]);
    setAxisId('');
  }, []);

  const clearItemFilter = useCallback((itemId: string) => {
    const next = filtersRef.current.filter((f) => f.itemId !== itemId);
    filtersRef.current = next;
    setFilters(next);
  }, []);

  // ---- 絞り込みシート（UX §4.2）: 1 段目＝条件の一覧 / 2 段目＝値のチェックリスト
  const openFilterSheet = useCallback(() => {
    setFilterGroupKey(null);
    setDraftValues([]);
    setFilterSheetOpen(true);
  }, []);

  const closeFilterSheet = useCallback(() => {
    setFilterSheetOpen(false);
    setFilterGroupKey(null);
    setDraftValues([]);
  }, []);

  /** 2 段目へ。今の条件をチェック済みとして持ち込む */
  const openFilterGroup = useCallback((key: string) => {
    setDraftValues(filtersRef.current.filter((f) => f.itemId === key).map((f) => f.value));
    setFilterGroupKey(key);
  }, []);

  /** 1 段目へ戻る（編集中のチェックは捨てる） */
  const backToFilterList = useCallback(() => {
    setFilterGroupKey(null);
    setDraftValues([]);
  }, []);

  const toggleDraftValue = useCallback((value: string | number) => {
    setDraftValues((prev) => (prev.some((v) => String(v) === String(value))
      ? prev.filter((v) => String(v) !== String(value))
      : [...prev, value]));
  }, []);

  /** そのグループの条件だけを置き換える（他の設問の条件はそのまま） */
  const applyFilterGroup = useCallback(() => {
    const key = filterGroupKey;
    if (!key) return;
    const attr = attrOfKey(key);
    const next: ResponseFilter[] = [
      ...filtersRef.current.filter((f) => f.itemId !== key),
      ...draftValues.map((v) => (attr ? makeAttrFilter(attr, String(v)) : { itemId: key, value: v })),
    ];
    filtersRef.current = next;
    setFilters(next);
    closeFilterSheet();
  }, [filterGroupKey, draftValues, closeFilterSheet]);

  // 各カードの母集団（自設問の条件は除く）
  const cardRows = useMemo(() => {
    const map: Record<string, SurveyResponse[]> = {};
    const hasSearch = !!search.trim();
    for (const q of questions) {
      const own = activeFilters.some((f) => f.itemId === q.id);
      if (!own) {
        map[q.id] = hasSearch ? searched : filtered;
      } else {
        const base = applyFiltersExcept(schema, responses, activeFilters, q.id);
        map[q.id] = hasSearch ? searchResponses(schema, base, search) : base;
      }
    }
    return map;
  }, [questions, activeFilters, schema, responses, filtered, searched, search]);

  const selectedByItem = useMemo(() => {
    const map: Record<string, (string | number)[]> = {};
    for (const f of activeFilters) {
      if (!map[f.itemId]) map[f.itemId] = [];
      map[f.itemId].push(f.value);
    }
    return map;
  }, [activeFilters]);

  const axisCandidates = useMemo(() => questions.filter(isAxisCandidate), [questions]);
  const axisItem = useMemo(() => axisCandidates.find((q) => q.id === axisId) || null, [axisCandidates, axisId]);

  // ---- 絞り込みシートの中身
  /** 回答者属性（回答経路 / 所属団体 / 回答日）。チップの表示名にも使うので常に計算する */
  const attrGroups = useMemo(() => attributeFilterGroups(responses), [responses]);

  /**
   * 1 段目の行: 属性グループ → 値を持つ設問。
   * 設問側は総当たりで数えるため、シートを開いている間だけ計算する。
   */
  const filterGroups = useMemo<FilterGroup[]>(() => {
    const groups: FilterGroup[] = attrGroups.map((g) => ({
      key: `${ATTR_PREFIX}${g.attr}`,
      name: g.label,
      attr: g.attr,
      choices: g.choices,
    }));
    if (!filterSheetOpen) return groups;
    for (const q of questions) {
      let choices = filterChoicesForItem(q, responses);
      if (q.type === 'date') {
        // 日付の候補は表示用に整形された値なので、そのままでは回答と一致しない。生値に置き換える
        const vc = valueCounts(q, responses);
        const empty = choices.filter((c) => c.value === EMPTY_VALUE);
        choices = [
          ...vc.counts.map((c) => ({ value: vc.rawOf[c.label], label: c.label, count: c.count })),
          ...empty,
        ];
      } else if (q.type === 'file') {
        // ファイルは値で一致判定できない（絞り込めるのは「未回答」だけ）
        choices = choices.filter((c) => c.value === EMPTY_VALUE);
      }
      if (!choices.length) continue;
      groups.push({
        key: q.id,
        name: `${numbers[q.id] ? `Q${numbers[q.id]} ` : ''}${q.title || '(無題の設問)'}`,
        choices,
      });
    }
    return groups;
  }, [attrGroups, filterSheetOpen, questions, responses, numbers]);

  const filterGroup = useMemo(
    () => (filterGroupKey ? filterGroups.find((g) => g.key === filterGroupKey) || null : null),
    [filterGroupKey, filterGroups],
  );

  /** 条件チップの表示名（「{設問名} = {値} 他{n}件」。属性は「回答経路 = アプリ」） */
  const chipLabelFor = useCallback((itemId: string, values: (string | number)[]): string => {
    const attr = attrOfKey(itemId);
    let name = '';
    let head = '';
    if (attr) {
      const g = attrGroups.find((x) => x.attr === attr);
      name = g ? g.label : ATTR_NAME[attr];
      const choice = g ? g.choices.find((c) => String(c.value) === String(values[0])) : undefined;
      head = choice ? choice.label : attrValueLabel(attr, values[0]);
    } else {
      const q = questions.find((x) => x.id === itemId);
      name = q ? q.title : '';
      head = filterValueLabel(q, values[0]);
    }
    const base = `${shortText(name, 10)} = ${shortText(head, 10)}`;
    return values.length > 1 ? `${base} 他${values.length - 1}件` : base;
  }, [attrGroups, questions]);

  const trend = useMemo(() => dailyCounts(searched), [searched]);
  const hasForeign = useMemo(
    () => responses.some((r) => !!r.respondent_organization_id && r.respondent_organization_id !== organizationId),
    [responses, organizationId],
  );
  const publicCount = useMemo(() => responses.filter((r) => r.channel === 'public').length, [responses]);

  /**
   * Google フォームの回答をメンバーに突合できるか（メール列の対応付けがあるか）。
   * false のときは全員が「未回答」に見えてしまうため、説明を出してリマインドを止める（UX §4.5）
   */
  const googleMatchable = useMemo(
    () => !googleSourced || hasGoogleEmailMapping(survey, responses),
    [googleSourced, survey, responses],
  );

  // ---- 操作
  const changeMode = useCallback((m: Mode) => {
    setMode(m);
    try { window.localStorage.setItem(MODE_KEY, m); } catch { /* 保存できなくても表示に影響しない */ }
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load({ silent: true });
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [load]);

  const runSync = useCallback(async () => {
    setSyncing(true);
    try {
      const r = await syncGoogleForm(organizationId, surveyId);
      if (!mountedRef.current) return;
      setSyncWarnings(r.warnings || []);
      if (r.imported > 0) {
        toast(`同期しました（新着 ${r.imported} 件）`, { tone: 'success' });
        await load({ silent: true });
      } else {
        toast('最新の状態です');
        const stamp = r.syncedAt || new Date().toISOString();
        setSurvey((prev) => (prev.google_form
          ? { ...prev, google_form: { ...prev.google_form, last_synced_at: stamp, last_sync_error: null } }
          : prev));
      }
    } catch (e) {
      if (!mountedRef.current) return;
      const err = e as ApiError;
      if (err && err.status === 429) {
        toast(err.retryAfter ? `同期は 20 秒に 1 回までです（あと ${err.retryAfter} 秒）` : (err.message || '同期は 20 秒に 1 回までです'), { tone: 'error' });
      } else {
        const message = errorMessage(e, 'Google から回答を取得できませんでした');
        setSurvey((prev) => (prev.google_form
          ? { ...prev, google_form: { ...prev.google_form, last_sync_error: message } }
          : prev));
        toast('同期できませんでした', { tone: 'error' });
      }
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
        setSyncCooldown(true);
        window.setTimeout(() => { if (mountedRef.current) setSyncCooldown(false); }, 5000);
      }
    }
  }, [organizationId, surveyId, load]);

  const runClose = useCallback(async () => {
    setCloseBusy(true);
    try {
      const r = await closeSurvey(organizationId, surveyId);
      if (!mountedRef.current) return;
      setSurvey(r.survey);
      if (onClosedChange) onClosedChange(r.survey);
      toast('締め切りました', { tone: 'success' });
    } catch (e) {
      toast(errorMessage(e, '通信できませんでした。しばらくしてからお試しください'), { tone: 'error' });
    } finally {
      // ConfirmDialog は自分で閉じないので、成功・失敗どちらでも必ず閉じる
      if (mountedRef.current) { setCloseBusy(false); setCloseConfirm(false); }
    }
  }, [organizationId, surveyId, onClosedChange]);

  const runReopen = useCallback(async () => {
    setCloseBusy(true);
    try {
      const r = await reopenSurvey(organizationId, surveyId);
      if (!mountedRef.current) return;
      setSurvey(r.survey);
      if (onClosedChange) onClosedChange(r.survey);
      toast('受付を再開しました', { tone: 'success' });
    } catch (e) {
      toast(errorMessage(e, '通信できませんでした。しばらくしてからお試しください'), { tone: 'error' });
    } finally {
      if (mountedRef.current) setCloseBusy(false);
    }
  }, [organizationId, surveyId, onClosedChange]);

  const runRemind = useCallback(async () => {
    setReminding(true);
    try {
      const r = await remindNonRespondents(organizationId, surveyId);
      if (!mountedRef.current) return;
      if (r.nextAllowedAt) setLastRemindedAt(new Date(new Date(r.nextAllowedAt).getTime() - REMIND_INTERVAL_MS).toISOString());
      else setLastRemindedAt(new Date().toISOString());
      toast(`未回答の ${r.notified} 人に通知しました`, { tone: 'success' });
    } catch (e) {
      toast(errorMessage(e, '通信できませんでした。しばらくしてからお試しください'), { tone: 'error' });
    } finally {
      if (mountedRef.current) { setReminding(false); setRemindConfirm(false); }
    }
  }, [organizationId, surveyId]);

  /** 回答者に集計を公開（UX §4.1 の ⋯ シート） */
  const toggleSummaryToRespondents = useCallback(async (on: boolean) => {
    if (summaryBusy) return;
    setSummaryBusy(true);
    const before = survey.settings;
    const settings = { ...defaultSettings(before), show_summary_to_respondents: on };
    setSurvey((prev) => ({ ...prev, settings }));
    try {
      const r = await updateSurvey(organizationId, surveyId, { settings });
      if (!mountedRef.current) return;
      setSurvey(r.survey);
      if (onClosedChange) onClosedChange(r.survey);
      toast('保存しました', { tone: 'success' });
    } catch (e) {
      if (mountedRef.current) setSurvey((prev) => ({ ...prev, settings: before }));
      toast(errorMessage(e, '通信できませんでした。しばらくしてからお試しください'), { tone: 'error' });
    } finally {
      if (mountedRef.current) setSummaryBusy(false);
    }
  }, [summaryBusy, survey.settings, organizationId, surveyId, onClosedChange]);

  /** 匿名集計のフォームは、作成者の出力でも回答者名・メールを出さない（UX §4.8 / §0.6） */
  const anonymousForm = !!(survey.settings && survey.settings.anonymous_results);
  const includeNames = includeNamesPref && !anonymousForm;

  /**
   * 未回答者シートを付けられるか（UX §4.8）。
   * 表示条件は「回答者ごと」の未回答セクション（§4.5）と揃える:
   * 非匿名 かつ 受付中 かつ 未回答者を取得できている とき だけ。
   * 匿名アンケートで未回答者名簿を出すと、送信先の補集合から回答者が特定できてしまう。
   */
  const canExportNonRespondents = nonRespLoaded && nonRespondents.length > 0 && !anonymousForm && !closed;

  const runExport = useCallback(async () => {
    setExporting(true);
    setExportFailed(false);
    try {
      const rows = exportScope === 'filtered' ? searched : responses;
      // 匿名フォーム／「回答者名・メール」を外したときの氏名の扱いは export.ts が受け持つ（UX §4.8）
      const opts: ExportOptions = {
        includeNames,
        includeSummarySheet: includeSummarySheetPref,
        nonRespondents: (canExportNonRespondents && includeNonRespSheetPref) ? nonRespondents : null,
      };
      if (exportFormat === 'csv') await exportCsv(survey, rows, opts);
      else await exportXlsx(survey, rows, opts);
      if (!mountedRef.current) return;
      setExportOpen(false);
      toast('ファイルを書き出しました', { tone: 'success' });
    } catch {
      if (mountedRef.current) setExportFailed(true);
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  }, [
    exportScope, exportFormat, includeNames, includeSummarySheetPref, includeNonRespSheetPref,
    canExportNonRespondents, nonRespondents, searched, responses, survey,
  ]);

  const removeResponse = useCallback(async (r: SurveyResponse) => {
    try {
      await deleteResponse(organizationId, surveyId, r.id);
      if (!mountedRef.current) return;
      setResponses((prev) => prev.filter((x) => x.id !== r.id));
      setLoadedTotal((t) => Math.max(0, t - 1));
      setServerTotal((t) => Math.max(0, t - 1));
      toast('削除しました', { tone: 'success' });
    } catch (e) {
      toast(errorMessage(e, '通信できませんでした。しばらくしてからお試しください'), { tone: 'error' });
    }
  }, [organizationId, surveyId]);

  const openRespondent = useCallback((responseId: string) => {
    const i = detailList.findIndex((r) => r.id === responseId);
    if (i >= 0) setDetailIndex(i);
  }, [detailList]);

  const copyLink = useCallback(() => {
    void copyToClipboard(buildPublicUrl(survey.public_token)).then((ok) => {
      toast(ok ? 'リンクをコピーしました' : 'コピーできませんでした', ok ? { tone: 'success' } : { tone: 'error' });
    });
  }, [survey.public_token]);

  const openExport = useCallback(() => {
    setExportScope(activeFilters.length || search.trim() ? 'filtered' : 'all');
    setExportFailed(false);
    setExportOpen(true);
  }, [activeFilters.length, search]);

  // ---- 表示用の値
  const deadline = deadlineLabel(survey.settings ? survey.settings.deadline : null);
  const lastAnswerAt = useMemo(() => latestSubmittedAt(responses), [responses]);
  const link = survey.google_form;
  const nextRemindAt = lastRemindedAt ? new Date(new Date(lastRemindedAt).getTime() + REMIND_INTERVAL_MS) : null;
  const remindCoolingDown = !!nextRemindAt && nextRemindAt.getTime() > Date.now();
  const visibleCount = mode === 'table_view' ? filtered.length : searched.length;
  const narrowed = activeFilters.length > 0 || !!search.trim();

  const stats: string[] = [];
  if (loading) {
    stats.push('読み込み中…');
  } else {
    // 分母（送信先の人数）と比べられるのは、対象者の回答だけで構成されているときに限る。
    // 公開リンク・他団体・Google 由来の回答が混ざると 100% を超えるので比率を出さない（UX §4.1）
    const mixed = publicCount > 0 || hasForeign || googleSourced;
    if (targets && targets > 0 && !mixed) {
      stats.push(`回答 ${responses.length} / ${targets} (${pct(responses.length, targets)}%)`);
    } else if (publicCount > 0) {
      stats.push(`回答 ${responses.length} 件（うちリンク ${publicCount} 件）`);
    } else {
      stats.push(`回答 ${responses.length} 件`);
    }
    if (lastAnswerAt) stats.push(`最終回答 ${relativeTimeJa(lastAnswerAt)}`);
    if (googleSourced && link && link.last_synced_at) stats.push(`最終同期 ${relativeTimeJa(link.last_synced_at)}`);
  }

  if (forbidden) {
    return (
      <div className="space-y-4">
        <EmptyState
          icon={<Lock className="w-16 h-16" />}
          title="この結果を見る権限がありません"
          action={<Button variant="secondary" onClick={onBack}>一覧に戻る</Button>}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ============ ヘッダーカード ============ */}
      <Card>
        <Button variant="ghost" size="sm" icon={<ChevronLeft className="w-4 h-4" />} onClick={onBack}>一覧に戻る</Button>

        <h2 className="text-gray-900 break-words" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>
          {survey.title || '(無題のアンケート)'}
        </h2>

        <div className="flex items-center flex-wrap gap-1 mt-1">
          {survey.status === 'draft' && <Badge tone="gray">下書き</Badge>}
          {survey.status !== 'draft' && (closed
            ? <Badge tone="gray" icon={<Lock className="w-3 h-3" />}>受付終了</Badge>
            : <Badge tone="green" icon={<CircleDot className="w-3 h-3" />}>受付中</Badge>)}
          {googleSourced && <Badge tone="purple" icon={<FileSpreadsheet className="w-3 h-3" />}>Google フォーム</Badge>}
          {survey.settings && survey.settings.anonymous_results && <Badge tone="gray" icon={<EyeOff className="w-3 h-3" />}>匿名</Badge>}
        </div>

        <p className="text-sm text-gray-600 truncate mt-1">
          {stats.join(' · ')}
          {deadline && (
            <span className={cx('ml-2', deadline.urgent ? 'text-red-600' : 'text-gray-600')}>· 締切 {deadline.text}</span>
          )}
        </p>

        <div className="flex gap-2 overflow-x-auto" style={{ marginTop: 12 }}>
          <Button size="sm" variant="subtle" icon={<RefreshCw className={cx('w-4 h-4', refreshing && 'animate-spin')} />} disabled={refreshing} onClick={() => { void refresh(); }}>
            更新
          </Button>
          <Button size="sm" variant="subtle" icon={<Download className="w-4 h-4" />} onClick={openExport}>出力</Button>
          {onShare && <Button size="sm" variant="subtle" icon={<LinkIcon className="w-4 h-4" />} onClick={onShare}>共有</Button>}
          {canEdit && onEdit && <Button size="sm" variant="subtle" icon={<Pencil className="w-4 h-4" />} onClick={onEdit}>編集</Button>}
          {canEdit && onViewers && <Button size="sm" variant="subtle" icon={<UserPlus className="w-4 h-4" />} onClick={onViewers}>閲覧者</Button>}
          {canEdit && survey.status !== 'draft' && (closed
            ? <Button size="sm" variant="subtle" icon={<RefreshCw className="w-4 h-4" />} disabled={closeBusy} onClick={() => { void runReopen(); }}>受付を再開</Button>
            : <Button size="sm" variant="subtle" icon={<Lock className="w-4 h-4" />} disabled={closeBusy} onClick={() => setCloseConfirm(true)}>締め切る</Button>)}
          <IconButton label="その他の操作" style={{ width: 44, height: 44 }} onClick={() => setMoreOpen(true)}>
            <MoreHorizontal className="w-5 h-5" />
          </IconButton>
        </div>
      </Card>

      {/* ============ Google 同期バー ============ */}
      {googleSourced && (
        <Card>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm text-gray-900" style={{ fontWeight: 600 }}>Google フォーム</p>
              <p className="text-xs text-gray-500 truncate">
                {link && link.last_synced_at ? `最終同期 ${relativeTimeJa(link.last_synced_at)}` : '未同期'}
                {link && link.mode === 'forms_api' ? ' · 取得方法: Forms API（設問定義あり）' : ''}
                {link && link.mode === 'sheets' ? ' · 取得方法: 回答スプレッドシート（列から推定）' : ''}
              </p>
            </div>
            <Button
              size="sm"
              variant="subtle"
              icon={<RefreshCw className={cx('w-4 h-4', syncing && 'animate-spin')} />}
              disabled={syncing || syncCooldown}
              onClick={() => { void runSync(); }}
            >
              {syncing ? '同期中…' : '同期'}
            </Button>
          </div>
          <div className="flex gap-2 overflow-x-auto" style={{ marginTop: 12 }}>
            {link && link.spreadsheet_url && (
              <Button size="sm" variant="subtle" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(link.spreadsheet_url as string)}>
                スプレッドシートを開く
              </Button>
            )}
            {link && link.form_url && (
              <Button size="sm" variant="subtle" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(link.form_url)}>
                フォームを開く
              </Button>
            )}
          </div>
          {link && link.last_sync_error && (
            <div className="mt-2">
              <Banner tone="warning" action={<Button size="sm" variant="secondary" disabled={syncing} onClick={() => { void runSync(); }}>もう一度同期</Button>}>
                Google から回答を取得できませんでした
                {link.last_synced_at ? `\n前回の同期（${formatDateTimeJa(link.last_synced_at)}）の内容を表示しています` : ''}
              </Banner>
            </div>
          )}
          {syncWarnings.length > 0 && (
            <div className="mt-2">
              <Banner tone="warning">{syncWarnings.join('\n')}</Banner>
            </div>
          )}
        </Card>
      )}

      {/* ============ モード切替 ============ */}
      <Segmented<Mode>
        options={[
          { value: 'summary', label: '質問ごと' },
          { value: 'individual', label: '回答者ごと' },
          { value: 'table_view', label: '表' },
        ]}
        value={mode}
        onChange={changeMode}
      />

      {/* ============ 検索・比較軸 ============ */}
      {mode !== 'table_view' && (
        <div className="relative">
          <Search className="w-4 h-4 text-gray-400 absolute" style={{ left: 12, top: '50%', transform: 'translateY(-50%)' }} />
          <TextInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={anonymous ? '回答を検索' : '回答者・回答を検索'}
            style={{ paddingLeft: 36 }}
          />
        </div>
      )}

      {/* ============ 条件チップ（先頭に「＋ 絞り込み」を常設） ============ */}
      {responses.length > 0 || activeFilters.length > 0 ? (
        <div className="flex items-center gap-2">
          <div className="flex gap-2 overflow-x-auto flex-1 min-w-0">
            <Chip onClick={openFilterSheet}>＋ 絞り込み</Chip>
            {Object.keys(selectedByItem).map((itemId) => (
              <Chip key={itemId} selected onClick={() => clearItemFilter(itemId)}>
                {chipLabelFor(itemId, selectedByItem[itemId])}
                <X className="w-3 h-3" />
              </Chip>
            ))}
            {axisItem && (
              <Chip selected onClick={() => setAxisId('')}>
                比較: {shortText(axisItem.title, 10)}
                <X className="w-3 h-3" />
              </Chip>
            )}
          </div>
          {(activeFilters.length > 0 || axisItem) && (
            <button type="button" className="text-xs text-gray-500 flex-shrink-0" style={{ minHeight: 44, minWidth: 44, padding: '0 8px' }} onClick={clearFilters}>
              解除
            </button>
          )}
        </div>
      ) : null}

      {narrowed && !loading && (
        <p className="text-xs text-gray-500">{responses.length} 件中 {visibleCount} 件を表示</p>
      )}

      {/* ============ 新着ピル ============ */}
      {newCount > 0 && (
        <div className="sticky top-0 z-10">
          <div
            role="button"
            tabIndex={0}
            className="w-full bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 flex items-center justify-between gap-2 cursor-pointer"
            style={{ minHeight: 44 }}
            onClick={() => { void refresh(); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void refresh(); } }}
          >
            <span className="text-sm text-blue-700">新しい回答が {newCount} 件あります</span>
            <span className="text-sm text-blue-700 whitespace-nowrap" style={{ fontWeight: 700 }}>反映する</span>
          </div>
        </div>
      )}

      {/* ============ エラー / 警告 ============ */}
      {error && (
        <Banner tone="error" action={<Button size="sm" variant="secondary" onClick={() => { void load(); }}>再試行</Button>}>
          集計を読み込めませんでした
        </Banner>
      )}
      {loadedTotal > 5000 && (
        <Banner tone="warning">回答が多いため、新しい順に 5,000 件を表示しています。全件は出力またはスプレッドシートでご確認ください。</Banner>
      )}

      {/* ============ 本文 ============ */}
      {loading && responses.length === 0 && <Spinner />}

      {!loading && responses.length === 0 && !error && (
        googleSourced ? (
          <EmptyState
            icon={<BarChart3 className="w-16 h-16" />}
            title="まだ回答がありません"
            text="フォームに回答が入ると、同期で反映されます"
            action={<Button variant="subtle" icon={<RefreshCw className="w-4 h-4" />} disabled={syncing} onClick={() => { void runSync(); }}>同期</Button>}
          />
        ) : (
          <EmptyState
            icon={<BarChart3 className="w-16 h-16" />}
            title="まだ回答がありません"
            text="リンクを共有して回答を集めましょう"
            action={<Button variant="subtle" icon={<LinkIcon className="w-4 h-4" />} onClick={copyLink}>回答リンクをコピー</Button>}
          />
        )
      )}

      {responses.length > 0 && visibleCount === 0 && (
        <Banner tone="info" action={<Button size="sm" variant="secondary" onClick={() => { clearFilters(); setSearch(''); }}>絞り込みを解除</Button>}>
          条件に一致する回答はありません
        </Banner>
      )}

      {responses.length > 0 && mode === 'summary' && (
        <>
          {trend.length > 1 && (
            <Card>
              <p className="text-sm text-gray-900 mb-2" style={{ fontWeight: 600 }}>回答の推移</p>
              <DailyTrend data={trend} />
            </Card>
          )}
          {(schema.sections || []).map((section, si) => {
            const sectionQuestions = (section.items || []).filter((it) => !!numbers[it.id]);
            if (!sectionQuestions.length) return null;
            return (
              <React.Fragment key={section.id}>
                {(schema.sections || []).length > 1 && (
                  <p className="text-xs text-gray-500">セクション {si + 1}: {shortText(section.title, 24)}</p>
                )}
                {sectionQuestions.map((item) => (
                  <QuestionCard
                    key={item.id}
                    item={item}
                    number={numbers[item.id] ?? null}
                    rows={cardRows[item.id] || []}
                    allRows={responses}
                    selectedValues={selectedByItem[item.id] || []}
                    hasOwnFilter={!!selectedByItem[item.id]}
                    axis={axisItem && axisItem.id !== item.id ? axisItem : null}
                    anonymous={anonymous}
                    googleSourced={googleSourced}
                    collapsed={!!collapsed[item.id]}
                    onToggleCollapse={() => setCollapsed((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                    onToggleFilter={toggleFilter}
                    onOpenRespondent={openRespondent}
                  />
                ))}
              </React.Fragment>
            );
          })}
        </>
      )}

      {responses.length > 0 && mode === 'individual' && (
        <>
          <div className="flex items-center gap-2">
            <SelectInput value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)} style={{ maxWidth: 160 }}>
              <option value="new">新しい順</option>
              <option value="old">古い順</option>
              {!anonymous && <option value="name">名前順</option>}
            </SelectInput>
            <span className="text-xs text-gray-500 flex-shrink-0">
              {narrowed ? `${sorted.length} / ${responses.length} 人` : `${sorted.length} 人`}
            </span>
          </div>

          <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
            <div className="divide-y divide-gray-200">
              {sorted.map((r, i) => {
                const name = anonymous ? `回答 #${i + 1}` : (r.respondent_name || `回答 #${i + 1}`);
                const foreign = !anonymous && !!r.respondent_organization_id && r.respondent_organization_id !== organizationId;
                const updated = !!r.updated_at && r.updated_at !== r.submitted_at;
                return (
                  <div
                    key={r.id}
                    role="button"
                    tabIndex={0}
                    className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors cursor-pointer"
                    style={{ minHeight: 56 }}
                    onClick={() => setDetailIndex(i)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setDetailIndex(i); } }}
                  >
                    <Avatar name={name} url={anonymous ? null : r.respondent_avatar_url} size={36} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1 flex-wrap">
                        <span className="text-sm text-gray-900 truncate">{name}</span>
                        {!anonymous && r.user_id && r.user_id === currentUserId && <Badge tone="blue">自分</Badge>}
                        {foreign && <Badge tone="purple">他団体</Badge>}
                        {r.channel === 'public' && <Badge tone="gray">リンク</Badge>}
                        {updated && <Badge tone="blue">更新済み</Badge>}
                      </div>
                      <p className="text-xs text-gray-500 truncate">
                        {[anonymous ? '' : (r.respondent_organization_name || ''), CHANNEL_LABEL[r.channel]].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                    <span className="text-xs text-gray-400 whitespace-nowrap flex-shrink-0">{formatDateTimeJa(r.submitted_at)}</span>
                    <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  </div>
                );
              })}
            </div>
          </div>

          {!anonymous && nonRespLoaded && !closed && (
            <Card>
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm text-gray-900" style={{ fontWeight: 600 }}>未回答 {nonRespondents.length} 人</p>
                {canEdit && nonRespondents.length > 0 && (
                  <Button
                    size="sm"
                    variant="subtle"
                    icon={<Bell className="w-4 h-4" />}
                    disabled={remindCoolingDown || reminding || !googleMatchable}
                    onClick={() => setRemindConfirm(true)}
                  >
                    リマインドを送る
                  </Button>
                )}
              </div>
              {nonRespondents.length === 0 ? (
                <p className="text-sm mt-1" style={{ color: '#16a34a' }}>全員が回答済みです</p>
              ) : (
                <div className="flex flex-wrap gap-1 mt-2">
                  {nonRespondents.map((m) => (
                    <span key={m.id} className="bg-gray-100 text-gray-700 rounded-full px-2 py-0.5 text-xs">{m.name}</span>
                  ))}
                </div>
              )}
              {remindCoolingDown && nextRemindAt && (
                <p className="text-xs text-gray-500 mt-2">次回は {formatDateTimeJa(nextRemindAt.toISOString())} 以降に送れます</p>
              )}
              {/* メール列が対応付いていない Google フォームは回答者を突合できない（UX §4.5） */}
              {!googleMatchable && (
                <p className="text-xs text-gray-500 mt-2">
                  メールアドレスの列を対応付けると未回答者を表示できます
                  {canEdit && onAction && (
                    <button
                      type="button"
                      className="text-blue-600"
                      style={{ minHeight: 44, padding: '0 4px' }}
                      onClick={() => onAction('googleMapping', survey)}
                    >
                      列と設問の設定
                    </button>
                  )}
                </p>
              )}
            </Card>
          )}
        </>
      )}

      {responses.length > 0 && mode === 'table_view' && (
        <TableView
          schema={schema}
          responses={filtered}
          surveyId={surveyId}
          anonymous={anonymous}
          showOrganization={hasForeign}
          search={search}
          onSearchChange={setSearch}
          onOpenRespondent={openRespondent}
        />
      )}

      {/* ============ 回答者詳細 ============ */}
      <RespondentView
        open={detailIndex !== null && !!detailList[detailIndex]}
        schema={schema}
        responses={detailList}
        index={detailIndex === null ? 0 : detailIndex}
        onIndexChange={setDetailIndex}
        onClose={() => setDetailIndex(null)}
        organizationId={organizationId}
        anonymous={anonymous}
        canDelete={canEdit}
        googleSourced={googleSourced}
        onDelete={removeResponse}
      />

      {/* ============ 絞り込みシート（UX §4.2） ============ */}
      <BottomSheet
        open={filterSheetOpen}
        onClose={closeFilterSheet}
        title="絞り込み"
        subtitle={filterGroup ? shortText(filterGroup.name, 20) : undefined}
        footer={filterGroup ? (
          <Button variant="primary" full onClick={applyFilterGroup}>適用</Button>
        ) : undefined}
      >
        {filterGroup ? (
          <div className="space-y-1">
            <div
              role="button"
              tabIndex={0}
              className="w-full flex items-center gap-2 px-2 py-2 text-left rounded-lg hover:bg-gray-50 transition-colors cursor-pointer"
              style={{ minHeight: 44 }}
              onClick={backToFilterList}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); backToFilterList(); } }}
            >
              <ChevronLeft className="w-4 h-4 text-gray-500 flex-shrink-0" />
              <span className="text-sm text-gray-700">戻る</span>
            </div>

            {/* subtitle は 1 行 truncate で切れるため、複数選択できることは本体に出す */}
            <p className="text-xs text-gray-500 px-2">当てはまる値をすべて選べます</p>

            <div className="flex gap-3 px-2">
              <LinkButton onClick={() => setDraftValues(filterGroup.choices.map((c) => c.value))}>すべて選択</LinkButton>
              <LinkButton onClick={() => setDraftValues([])}>クリア</LinkButton>
            </div>

            {filterGroup.choices.length === 0 && <p className="text-sm text-gray-400 px-2 py-3">選べる値がありません</p>}
            {filterGroup.choices.map((o) => {
              const on = draftValues.some((v) => String(v) === String(o.value));
              return (
                <div
                  key={`${o.value}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={on}
                  className="w-full flex items-center gap-3 px-2 py-2 text-left rounded-lg hover:bg-gray-50 transition-colors cursor-pointer"
                  style={{ minHeight: 44 }}
                  onClick={() => toggleDraftValue(o.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDraftValue(o.value); } }}
                >
                  <span className={cx('flex items-center justify-center rounded border flex-shrink-0', on ? 'bg-blue-500 border-blue-500' : 'bg-white border-gray-300')} style={{ width: 20, height: 20 }}>
                    {on && <Check className="w-3 h-3 text-white" />}
                  </span>
                  <span className="text-sm text-gray-900 flex-1 min-w-0 break-words">{o.label}</span>
                  <span className="text-sm text-gray-500 whitespace-nowrap flex-shrink-0">{o.count}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-1">
            <p className="text-xs text-gray-500 px-2">条件を選ぶと、質問ごと・回答者ごと・表のすべてに効きます</p>
            {filterGroups.length === 0 && <p className="text-sm text-gray-400 px-2 py-3">絞り込める条件がありません</p>}
            {filterGroups.map((g) => {
              const k = activeFilters.filter((f) => f.itemId === g.key).length;
              return (
                <div
                  key={g.key}
                  role="button"
                  tabIndex={0}
                  className="w-full flex items-center gap-3 px-2 py-2 text-left rounded-lg hover:bg-gray-50 transition-colors cursor-pointer"
                  style={{ minHeight: 44 }}
                  onClick={() => openFilterGroup(g.key)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFilterGroup(g.key); } }}
                >
                  <span className="text-sm text-gray-900 flex-1 min-w-0 break-words">{shortText(g.name, 24)}</span>
                  {k > 0 && <Badge tone="blue">{k} 件選択</Badge>}
                  <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                </div>
              );
            })}

            {axisCandidates.length > 0 && (
              <div className="px-2 py-3 border-t border-gray-200" style={{ marginTop: 12 }}>
                <p className="text-xs text-gray-500 mb-1">比較軸（バーを選択肢別に色分け）</p>
                <SelectInput value={axisId} onChange={(e) => setAxisId(e.target.value)}>
                  <option value="">なし（色分けしない）</option>
                  {axisCandidates.map((q) => (
                    <option key={q.id} value={q.id}>{`Q${numbers[q.id] || ''} ${shortText(q.title, 20)}`}</option>
                  ))}
                </SelectInput>
              </div>
            )}
          </div>
        )}
      </BottomSheet>

      {/* ============ その他の操作シート（UX §4.1） ============ */}
      <BottomSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="その他の操作">
        <div className="space-y-1">
          {canEdit && survey.status !== 'draft' && (closed ? (
            <MenuRow icon={<RefreshCw className="w-5 h-5" />} label="受付を再開" onClick={() => { setMoreOpen(false); void runReopen(); }} />
          ) : (
            <MenuRow icon={<Lock className="w-5 h-5" />} label="締め切る" onClick={() => { setMoreOpen(false); setCloseConfirm(true); }} />
          ))}
          {canEdit && !closed && !anonymous && (
            <MenuRow icon={<Bell className="w-5 h-5" />} label="未回答者にリマインド" onClick={() => { setMoreOpen(false); setRemindConfirm(true); }} />
          )}
          {canEdit && (
            <div className="px-4 py-2">
              <Toggle
                on={!!(survey.settings && survey.settings.show_summary_to_respondents)}
                disabled={summaryBusy}
                onChange={(v) => { void toggleSummaryToRespondents(v); }}
                label="回答者に集計を公開"
                hint="回答した人が質問ごとの集計だけを見られるようになります"
              />
            </div>
          )}
          {canEdit && onAction && (
            <MenuRow icon={<Copy className="w-5 h-5" />} label="複製" onClick={() => { setMoreOpen(false); onAction('duplicate', survey); }} />
          )}
          {canEdit && googleSourced && onAction && (
            <MenuRow icon={<Columns className="w-5 h-5" />} label="列と設問の設定" onClick={() => { setMoreOpen(false); onAction('googleMapping', survey); }} />
          )}
          {canEdit && onAction && (
            <MenuRow icon={<Trash2 className="w-5 h-5" />} tone="red" label="削除" onClick={() => { setMoreOpen(false); onAction('delete', survey); }} />
          )}
        </div>
      </BottomSheet>

      {/* ============ 出力シート ============ */}
      <BottomSheet
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        title="出力"
        footer={(
          <Button variant="primary" full loading={exporting} onClick={() => { void runExport(); }}>
            {exporting ? '作成しています…' : 'ダウンロード'}
          </Button>
        )}
      >
        <div className="space-y-4">
          <div>
            <p className="text-xs text-gray-500 mb-1">形式</p>
            <div className="flex gap-2">
              <Chip selected={exportFormat === 'csv'} onClick={() => setExportFormat('csv')}>CSV</Chip>
              <Chip selected={exportFormat === 'xlsx'} onClick={() => setExportFormat('xlsx')}>Excel</Chip>
            </div>
          </div>
          <div>
            <p className="text-xs text-gray-500 mb-1">対象</p>
            <div className="flex flex-wrap gap-2">
              <Chip selected={exportScope === 'all'} onClick={() => setExportScope('all')}>すべての回答（{responses.length} 件）</Chip>
              {narrowed && (
                <Chip selected={exportScope === 'filtered'} onClick={() => setExportScope('filtered')}>絞り込み結果のみ（{searched.length} 件）</Chip>
              )}
            </div>
          </div>
          {/* 含める（匿名フォームでは回答者名のトグル自体を出さない。UX §4.8） */}
          <div>
            <p className="text-xs text-gray-500 mb-1">含める</p>
            <div className="space-y-1">
              {!anonymousForm && (
                <Toggle
                  on={includeNamesPref}
                  onChange={setIncludeNamesPref}
                  label="回答者名・メール"
                  hint="外すと「回答 1」「回答 2」として書き出します"
                />
              )}
              <Toggle
                on={includeSummarySheetPref}
                onChange={setIncludeSummarySheetPref}
                disabled={exportFormat !== 'xlsx'}
                label="集計シート（Excel のみ）"
                hint="設問ごとの件数を別のシートにまとめます"
              />
              {canExportNonRespondents && (
                <Toggle
                  on={includeNonRespSheetPref}
                  onChange={setIncludeNonRespSheetPref}
                  disabled={exportFormat !== 'xlsx'}
                  label="未回答者シート（Excel のみ）"
                  hint={`未回答の ${nonRespondents.length} 人を別のシートに出します`}
                />
              )}
            </div>
            {anonymousForm && (
              <p className="text-xs text-gray-500 mt-1">匿名のアンケートのため、回答者名と未回答者シートは出力されません</p>
            )}
          </div>
          {exportFailed && (
            <Banner tone="error" action={<Button size="sm" variant="secondary" onClick={() => { void runExport(); }}>再試行</Button>}>
              ファイルを作成できませんでした
            </Banner>
          )}
        </div>
      </BottomSheet>

      {/* ============ 確認ダイアログ ============ */}
      <ConfirmDialog
        isOpen={closeConfirm}
        title="回答を締め切りますか？"
        message="締め切ると、これ以上の回答を受け付けません（受付はあとから再開できます）。"
        confirmText="締め切る"
        cancelText="キャンセル"
        onConfirm={() => { void runClose(); }}
        onCancel={() => setCloseConfirm(false)}
      />
      <ConfirmDialog
        isOpen={remindConfirm}
        title="未回答者にリマインドしますか？"
        message={`未回答の ${nonRespondents.length} 人に通知を送ります。リマインドは 24 時間に 1 回までです。`}
        confirmText="送る"
        cancelText="キャンセル"
        onConfirm={() => { void runRemind(); }}
        onCancel={() => setRemindConfirm(false)}
      />
    </div>
  );
}

export default SurveyResults;
