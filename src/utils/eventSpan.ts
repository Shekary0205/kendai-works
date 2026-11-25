/**
 * 複数日にまたがる予定(終了日つき)の扱い。
 *
 * - 予定の終了日は DB の events.end_date。単日の予定は NULL(画面では undefined)。
 * - 時刻は開始日の開始時刻から、終了日の終了時刻まで。単日の予定で終了 < 開始なら翌日に終わる(従来どおり)。
 * - 月の表では、週ごとに「段」を決めて、複数日の予定を1本の帯で横につなぐ。
 */

/** 予定の長さの上限(開始日から数えて何日後まで終了日にできるか)。サーバーと DB の CHECK と同じ */
export const EVENT_MAX_SPAN_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 端末の時刻で、その日の 0 時 */
export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** a から b まで何日か(暦の日数。夏時間があっても丸める) */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / DAY_MS);
}

export function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

export interface SpanLike {
  date: Date;
  endDate?: Date;
}

/** 予定の最後の日(単日なら開始日) */
export function lastDayOf(ev: SpanLike): Date {
  return ev.endDate && daysBetween(ev.date, ev.endDate) > 0 ? startOfDay(ev.endDate) : startOfDay(ev.date);
}

/** 2日以上にまたがる予定か */
export function isMultiDay(ev: SpanLike): boolean {
  return !!ev.endDate && daysBetween(ev.date, ev.endDate) > 0;
}

/** その日に予定がかかっているか */
export function coversDate(ev: SpanLike, day: Date): boolean {
  const d = startOfDay(day).getTime();
  return d >= startOfDay(ev.date).getTime() && d <= lastDayOf(ev).getTime();
}

/** 期間 [from, to](両端の日を含む)と重なるか */
export function overlapsRange(ev: SpanLike, from: Date, to: Date): boolean {
  return startOfDay(ev.date).getTime() <= startOfDay(to).getTime()
    && lastDayOf(ev).getTime() >= startOfDay(from).getTime();
}

/** DB の end_date の値(文字列か null)を、開始日と比べて画面用の値にする。開始日以前なら単日 */
export function parseEndDate(endDate: string | null | undefined, start: Date): Date | undefined {
  if (!endDate) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(endDate);
  if (!m) return undefined;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return daysBetween(start, d) > 0 ? d : undefined;
}

// ─── 月の表の帯 ───

export interface WeekItem<T> {
  key: string;
  start: Date;
  /** 最後の日(含む)。単日なら start と同じ */
  end: Date;
  data: T;
}

export interface PlacedItem<T> extends WeekItem<T> {
  lane: number;
  /** この週で何列目から何列目まで(0=日曜, 6=土曜。両端を含む) */
  col0: number;
  col1: number;
  /** 前の週から続いている / 次の週へ続く */
  fromPrev: boolean;
  toNext: boolean;
  multi: boolean;
}

/**
 * 1週間(weekStart から7日)に出す予定に段を割り当てる。
 * 複数日の予定を先に(開始が早い順、同じなら長い順)上の段へ置き、残りの単日の予定を
 * その日の空いている段へ順に詰める。単日の予定どうしの順番は渡された順のまま。
 */
export function layoutWeek<T>(weekStart: Date, items: WeekItem<T>[]): PlacedItem<T>[] {
  const ws = startOfDay(weekStart);
  const we = addDays(ws, 6);
  const inWeek = items.filter(it => startOfDay(it.start) <= we && startOfDay(it.end) >= ws);
  const multi = inWeek.filter(it => daysBetween(it.start, it.end) > 0)
    .sort((a, b) => startOfDay(a.start).getTime() - startOfDay(b.start).getTime()
      || daysBetween(b.start, b.end) - daysBetween(a.start, a.end));
  const single = inWeek.filter(it => daysBetween(it.start, it.end) <= 0);
  const used: boolean[][] = [];
  const free = (lane: number, c0: number, c1: number) => {
    const row = used[lane];
    if (!row) return true;
    for (let c = c0; c <= c1; c++) if (row[c]) return false;
    return true;
  };
  const take = (lane: number, c0: number, c1: number) => {
    if (!used[lane]) used[lane] = Array(7).fill(false);
    for (let c = c0; c <= c1; c++) used[lane][c] = true;
  };
  const out: PlacedItem<T>[] = [];
  for (const it of [...multi, ...single]) {
    const fromPrev = startOfDay(it.start) < ws;
    const toNext = startOfDay(it.end) > we;
    const col0 = fromPrev ? 0 : daysBetween(ws, it.start);
    const col1 = toNext ? 6 : daysBetween(ws, it.end);
    let lane = 0;
    while (!free(lane, col0, col1)) lane++;
    take(lane, col0, col1);
    out.push({ ...it, lane, col0, col1, fromPrev, toNext, multi: daysBetween(it.start, it.end) > 0 });
  }
  return out;
}

/**
 * 複数日の帯を、見せる段に収まる列ごとの切れ目に分ける。
 * visible(col) がその列で見せられる段の数。段がその列で隠れるなら、帯はそこで途切れる。
 */
export function visibleRuns(item: { lane: number; col0: number; col1: number }, visible: (col: number) => number): [number, number][] {
  const runs: [number, number][] = [];
  let s = -1;
  for (let c = item.col0; c <= item.col1; c++) {
    const ok = item.lane < visible(c);
    if (ok && s < 0) s = c;
    if (!ok && s >= 0) { runs.push([s, c - 1]); s = -1; }
  }
  if (s >= 0) runs.push([s, item.col1]);
  return runs;
}

// ─── 文字 ───

const WD = ['日', '月', '火', '水', '木', '金', '土'];

/** 一覧の2行目などに出す時間。複数日なら「11/24(月) 10:00〜11/26(水) 17:00」 */
export function eventTimeText(ev: SpanLike & { startTime: string; endTime: string }): string {
  if (!isMultiDay(ev)) return `${ev.startTime}〜${ev.endTime}`;
  const e = lastDayOf(ev);
  const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`;
  return `${md(ev.date)} ${ev.startTime}〜${md(e)} ${ev.endTime}`;
}
