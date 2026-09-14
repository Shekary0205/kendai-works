/**
 * 集計ユーティリティ（フロント専用。純関数）
 *  - クロスフィルタ（別の設問の回答で絞り込む）
 *  - 回答者検索
 *  - 日別の回答数推移
 *  - 表形式（回答者 × 設問）の行生成
 */
import {
  allQuestions,
  formatAnswer,
  isAnswerEmpty,
  summarizeQuestion,
  type Answers,
  type QuestionSummary,
  type SurveyItem,
  type SurveyResponse,
  type SurveySchema,
} from './schema';

/** 回答者属性（設問ではなく回答レコードそのもので絞り込む） */
export type ResponseAttr = 'channel' | 'organization' | 'date';

/** 属性フィルタの itemId 接頭辞。設問 ID と衝突しない */
export const ATTR_PREFIX = '__attr:';
/** 「この設問に未回答」を表す番兵値 */
export const EMPTY_VALUE = '__empty__';

/** フィルタ条件: 指定設問の回答が value を含む、または回答者属性が value と一致する */
export interface ResponseFilter {
  /** 設問 ID、または属性の場合 `__attr:<attr>` */
  itemId: string;
  /** 選択系: ラベル / 目盛・評価: 数値 / グリッド: `${rowId}::${columnLabel}` / 未回答: EMPTY_VALUE */
  value: string | number;
  /** 指定すると回答者属性による絞り込みになる */
  attr?: ResponseAttr;
}

export const makeAttrFilter = (attr: ResponseAttr, value: string): ResponseFilter => ({ itemId: `${ATTR_PREFIX}${attr}`, value, attr });
export const isAttrFilter = (f: ResponseFilter): boolean => !!f.attr || f.itemId.startsWith(ATTR_PREFIX);

const CHANNEL_LABELS: Record<SurveyResponse['channel'], string> = { app: 'アプリ', public: '公開リンク', google_form: 'Google フォーム' };
export const channelLabel = (c: SurveyResponse['channel']): string => CHANNEL_LABELS[c] || c;

/** 回答日（ローカル日付 'YYYY-MM-DD'） */
export function responseDateKey(r: SurveyResponse): string {
  const d = new Date(r.submitted_at);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function attrValue(r: SurveyResponse, attr: ResponseAttr): string {
  switch (attr) {
    case 'channel': return r.channel;
    case 'organization': return r.respondent_organization_name || r.respondent_organization_id || '（所属なし）';
    case 'date': return responseDateKey(r);
    default: return '';
  }
}

function attrMatches(r: SurveyResponse, f: ResponseFilter): boolean {
  const attr = (f.attr || f.itemId.slice(ATTR_PREFIX.length)) as ResponseAttr;
  return attrValue(r, attr) === String(f.value);
}

function answerMatches(item: SurveyItem, value: Answers[string] | undefined, f: ResponseFilter): boolean {
  // 「未回答」で絞り込む
  if (f.value === EMPTY_VALUE) return isAnswerEmpty(item, value);
  if (isAnswerEmpty(item, value)) return false;
  switch (item.type) {
    case 'single':
    case 'dropdown':
    case 'short_text':
    case 'long_text':
    case 'date':
    case 'time':
      return String(value) === String(f.value);
    case 'multiple':
      return (value as string[]).includes(String(f.value));
    case 'linear_scale':
    case 'rating':
      return Number(value) === Number(f.value);
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      const [rowId, col] = String(f.value).split('::');
      const cell = (value as Record<string, string | string[]>)[rowId];
      if (cell === undefined) return false;
      return Array.isArray(cell) ? cell.includes(col) : cell === col;
    }
    default:
      return false;
  }
}

/**
 * 絞り込み。**同一設問内の条件は OR、設問をまたぐ条件は AND**
 * （「学年=1年 または 2年」かつ「満足度=5」のように Google フォームより細かく絞れる）。
 */
export function applyFilters(schema: SurveySchema, responses: SurveyResponse[], filters: ResponseFilter[]): SurveyResponse[] {
  if (!filters.length) return responses;
  const byId = new Map(allQuestions(schema).map((q) => [q.id, q] as const));
  // 設問ごとにグループ化
  const groups = new Map<string, ResponseFilter[]>();
  for (const f of filters) {
    const g = groups.get(f.itemId);
    if (g) g.push(f);
    else groups.set(f.itemId, [f]);
  }
  const entries = Array.from(groups.entries());
  return responses.filter((r) => entries.every(([itemId, fs]) => {
    if (itemId.startsWith(ATTR_PREFIX)) return fs.some((f) => attrMatches(r, f));
    const item = byId.get(itemId);
    if (!item) return true; // 削除された設問の条件は無視
    const value = r.answers[itemId];
    return fs.some((f) => answerMatches(item, value, f));
  }));
}

/** 指定設問の条件を除いた絞り込み（その設問自身のカードは常にフル分布を出すため） */
export function applyFiltersExcept(schema: SurveySchema, responses: SurveyResponse[], filters: ResponseFilter[], exceptItemId: string): SurveyResponse[] {
  return applyFilters(schema, responses, filters.filter((f) => f.itemId !== exceptItemId));
}

/** 条件が有効か（削除済み設問を指していないか） */
export function isFilterValid(schema: SurveySchema, f: ResponseFilter): boolean {
  if (isAttrFilter(f)) return true;
  return allQuestions(schema).some((q) => q.id === f.itemId);
}

/** 絞り込みシートの 1 行（値と件数） */
export interface FilterChoice { value: string | number; label: string; count: number }

/** 指定設問で選べる絞り込み値と件数（フィルタ前の全回答で数える） */
export function filterChoicesForItem(item: SurveyItem, responses: SurveyResponse[]): FilterChoice[] {
  const out: FilterChoice[] = [];
  const add = (value: string | number, label: string) => {
    const count = responses.filter((r) => answerMatches(item, r.answers[item.id], { itemId: item.id, value })).length;
    if (count > 0) out.push({ value, label, count });
  };
  switch (item.type) {
    case 'single':
    case 'dropdown':
    case 'multiple': {
      for (const o of item.options || []) add(o.label, o.label);
      // 選択肢に無い値（その他・Google 由来の未知ラベル）
      const known = new Set((item.options || []).map((o) => o.label));
      const others = new Map<string, number>();
      for (const r of responses) {
        const v = r.answers[item.id];
        if (isAnswerEmpty(item, v)) continue;
        const arr = Array.isArray(v) ? (v as string[]) : [String(v)];
        for (const x of arr) if (!known.has(x)) others.set(x, (others.get(x) || 0) + 1);
      }
      for (const [label, count] of Array.from(others.entries()).sort((a, b) => b[1] - a[1])) out.push({ value: label, label, count });
      break;
    }
    case 'linear_scale':
    case 'rating': {
      const min = item.type === 'rating' ? 1 : (item.scale_min ?? 1);
      const max = item.type === 'rating' ? (item.rating_max ?? 5) : (item.scale_max ?? 5);
      for (let i = min; i <= max; i++) add(i, String(i));
      break;
    }
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': {
      const cols = (item.columns && item.columns.length) ? item.columns : (item.type === 'legacy_schedule' ? [{ id: '○', label: '○' }, { id: '△', label: '△' }, { id: '×', label: '×' }] : []);
      for (const row of item.rows || []) {
        for (const col of cols) add(`${row.id}::${col.label}`, `${row.label} / ${col.label}`);
      }
      break;
    }
    default: {
      // 記述式・日付・時刻・ファイルは値そのものを候補にする（多すぎる場合は上位のみ）
      const counts = new Map<string, number>();
      for (const r of responses) {
        const v = r.answers[item.id];
        if (isAnswerEmpty(item, v)) continue;
        const key = formatAnswer(item, v);
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const [label, count] of Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 30)) out.push({ value: label, label, count });
      break;
    }
  }
  const empty = responses.filter((r) => isAnswerEmpty(item, r.answers[item.id])).length;
  if (empty > 0) out.push({ value: EMPTY_VALUE, label: '未回答', count: empty });
  return out;
}

/** 回答者属性で選べる絞り込み値と件数（候補が 2 種類以上ある属性のみ返す） */
export function attributeFilterGroups(responses: SurveyResponse[]): { attr: ResponseAttr; label: string; choices: FilterChoice[] }[] {
  const groups: { attr: ResponseAttr; label: string; choices: FilterChoice[] }[] = [];
  const build = (attr: ResponseAttr, label: string, toLabel: (v: string) => string) => {
    const counts = new Map<string, number>();
    for (const r of responses) {
      const v = attrValue(r, attr);
      if (!v) continue;
      counts.set(v, (counts.get(v) || 0) + 1);
    }
    if (counts.size < 2) return;
    const choices = Array.from(counts.entries())
      .sort((a, b) => (attr === 'date' ? (a[0] < b[0] ? 1 : -1) : b[1] - a[1]))
      .map(([value, count]) => ({ value, label: toLabel(value), count }));
    groups.push({ attr, label, choices });
  };
  build('channel', '回答経路', (v) => channelLabel(v as SurveyResponse['channel']));
  build('organization', '所属団体', (v) => v);
  build('date', '回答日', (v) => {
    const [, m, d] = v.split('-');
    return m && d ? `${Number(m)}/${Number(d)}` : v;
  });
  return groups;
}

/** 回答者名・メール・自由記述の全文検索（部分一致、大文字小文字無視） */
export function searchResponses(schema: SurveySchema, responses: SurveyResponse[], query: string): SurveyResponse[] {
  const q = query.trim().toLowerCase();
  if (!q) return responses;
  const questions = allQuestions(schema);
  return responses.filter((r) => {
    if ((r.respondent_name || '').toLowerCase().includes(q)) return true;
    if ((r.respondent_email || '').toLowerCase().includes(q)) return true;
    for (const item of questions) {
      const text = formatAnswer(item, r.answers[item.id]);
      if (text && text.toLowerCase().includes(q)) return true;
    }
    return false;
  });
}

/** 設問ごとの集計（フィルタ後の回答に対して） */
export function summarize(schema: SurveySchema, responses: SurveyResponse[], includeTexts = true): QuestionSummary[] {
  return allQuestions(schema).map((q) => summarizeQuestion(q, responses, includeTexts));
}

/** 日別回答数（submitted_at をローカル日付で集計、古い順） */
export function dailyCounts(responses: SurveyResponse[]): { date: string; count: number }[] {
  const map = new Map<string, number>();
  for (const r of responses) {
    const d = new Date(r.submitted_at);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, count]) => ({ date, count }));
}

/** 表形式の 1 行 */
export interface TableRow {
  responseId: string;
  submittedAt: string;
  respondent: string;
  email: string;
  channel: SurveyResponse['channel'];
  cells: string[]; // questions と同じ順
}

export function buildTableRows(schema: SurveySchema, responses: SurveyResponse[], anonymous = false): { questions: SurveyItem[]; rows: TableRow[] } {
  const questions = allQuestions(schema);
  const rows = responses.map((r) => ({
    responseId: r.id,
    submittedAt: r.submitted_at,
    respondent: anonymous ? '匿名' : (r.respondent_name || ''),
    email: anonymous ? '' : (r.respondent_email || ''),
    channel: r.channel,
    cells: questions.map((q) => formatAnswer(q, r.answers[q.id])),
  }));
  return { questions, rows };
}

/** パーセント（0-100、整数） */
export function pct(n: number, total: number): number {
  if (!total) return 0;
  return Math.round((n / total) * 100);
}

/** 目盛/評価の分布から中央値 */
export function medianOfDistribution(dist: { value: number; count: number }[]): number | null {
  const total = dist.reduce((s, d) => s + d.count, 0);
  if (!total) return null;
  let acc = 0;
  const mid = total / 2;
  for (const d of dist) {
    acc += d.count;
    if (acc >= mid) return d.value;
  }
  return dist[dist.length - 1]?.value ?? null;
}

/** NPS 風: 0-10 目盛のとき（推奨者 9-10 / 中立 7-8 / 批判者 0-6） */
export function npsFromDistribution(dist: { value: number; count: number }[]): number | null {
  const total = dist.reduce((s, d) => s + d.count, 0);
  if (!total) return null;
  const max = Math.max(...dist.map((d) => d.value));
  if (max !== 10) return null;
  const promoters = dist.filter((d) => d.value >= 9).reduce((s, d) => s + d.count, 0);
  const detractors = dist.filter((d) => d.value <= 6).reduce((s, d) => s + d.count, 0);
  return Math.round(((promoters - detractors) / total) * 100);
}
