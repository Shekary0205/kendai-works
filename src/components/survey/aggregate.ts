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

/** フィルタ条件: 指定設問の回答が value を含む（選択系・グリッド・目盛）*/
export interface ResponseFilter {
  itemId: string;
  /** 選択系: ラベル / 目盛・評価: 数値 / グリッド: `${rowId}::${columnLabel}` */
  value: string | number;
}

function answerMatches(item: SurveyItem, value: Answers[string] | undefined, f: ResponseFilter): boolean {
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
  return allQuestions(schema).some((q) => q.id === f.itemId);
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
