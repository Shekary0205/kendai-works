/**
 * アカウントごとに「1回だけ出すお知らせ」の既読を、Supabase Auth の user_metadata に持つための純粋関数。
 * （端末ごとではなくアカウントごとに1回。書き込めなかったときは localStorage に控える）
 *
 * - kw_notice_fiscal_intro_seen: true                       … 「年度を切り替えられます」の案内
 * - kw_notice_fiscal_year_seen: { [団体ID]: 年度 }          … 「○○年度になりました」を見た年度
 *
 * updateUser({ data }) は user_metadata の最上位のキーごとに上書きするため、
 * 団体ごとの入れ物(kw_notice_fiscal_year_seen)は読み直した最新の中身に足してから書く。
 */

export const FISCAL_INTRO_KEY = 'kw_notice_fiscal_intro_seen';
export const FISCAL_YEAR_KEY = 'kw_notice_fiscal_year_seen';

type Meta = Record<string, unknown> | null | undefined;

export function isFiscalIntroSeen(meta: Meta): boolean {
  return !!meta && meta[FISCAL_INTRO_KEY] === true;
}

function yearMap(meta: Meta): Record<string, number> {
  const raw = meta ? meta[FISCAL_YEAR_KEY] : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** その団体で、最後にお知らせを見た(記録した)年度。記録が無ければ null */
export function getFiscalYearSeen(meta: Meta, organizationId: string): number | null {
  const v = yearMap(meta)[organizationId];
  return v === undefined ? null : v;
}

/** updateUser({ data }) に渡す差分。ほかのキーは含めない */
export function buildFiscalIntroPatch(): Record<string, unknown> {
  return { [FISCAL_INTRO_KEY]: true };
}

/** ほかの団体の記録を残して足す。記録を古い年度に戻さない */
export function buildFiscalYearPatch(meta: Meta, organizationId: string, year: number): Record<string, unknown> {
  const map = yearMap(meta);
  map[organizationId] = Math.max(year, map[organizationId] ?? year);
  return { [FISCAL_YEAR_KEY]: map };
}

export type YearNoticeAction = 'wait' | 'record' | 'notice' | 'none';

/**
 * 年度のお知らせをどうするか
 * - wait   : まだ年度が分からない
 * - record : 記録が無い、または案内(intro)を先に出す → 今の年度を記録するだけ
 * - notice : 記録より今の年度が新しい → 「○○年度になりました」を出す
 * - none   : 何もしない
 */
export function decideYearNotice(opts: { available: boolean; currentYear: number | null; seen: number | null; introSeen: boolean }): YearNoticeAction {
  if (!opts.available || opts.currentYear === null) return 'wait';
  if (opts.seen === null) return 'record';
  if (opts.seen >= opts.currentYear) return 'none';
  return opts.introSeen ? 'notice' : 'record';
}

/**
 * 年度が上がったとき、いま見ている年度が「前の今年度」のままなら今年度に合わせる。
 * 過去の年度を自分で選んでいるときはそのままにする。戻り値は合わせ先の年度、不要なら null。
 */
export function followedYear(prevCurrent: number | null, nextCurrent: number | null, viewYear: number | null): number | null {
  if (prevCurrent === null || nextCurrent === null || nextCurrent <= prevCurrent) return null;
  return viewYear === prevCurrent ? nextCurrent : null;
}

/** 書き込めなかったときの控え（同じ端末で繰り返し出さない） */
export function localNoticeKey(userId: string, name: string): string {
  return `kw_notice_${name}_${userId}`;
}
