// =====================================================
// カレンダーの購読用URL の中身 (純粋関数のみ。Deno / DB に依存しない)
// =====================================================
// index.ts の GET /calendar-feed/:file から使う。vitest (src/utils/calendarFeed.test.ts) で単体テストする。
// 予定の日時はタイムゾーンを持たないので、日本時間として書く (画面の「カレンダーに追加」と同じ扱い)。

export interface FeedEventRow {
  id: string;
  organization_id: string;
  title: string;
  description?: string | null;
  event_date: string; // YYYY-MM-DD
  end_date?: string | null; // 複数日の予定の最後の日 (YYYY-MM-DD)。単日は NULL
  start_time: string; // HH:MM[:SS]
  end_time: string;
  location?: string | null;
  created_by?: string | null;
  participants_only?: boolean | null;
  updated_at?: string | null;
  created_at?: string | null;
}

export const FEED_TZ = 'Asia/Tokyo';

const pad = (n: number) => String(n).padStart(2, '0');

/** 購読用の鍵の形 (表の CHECK と同じ) */
export const FEED_TOKEN_RE = /^[A-Za-z0-9_-]{40,64}$/;

/** URL の最後の部分 ("<鍵>.ics" または "<鍵>") から鍵を取り出す。形が違えば null */
export function parseFeedFile(file: string): string | null {
  const token = file.endsWith('.ics') ? file.slice(0, -4) : file;
  return FEED_TOKEN_RE.test(token) ? token : null;
}

function parseTime(t: string): { h: number; m: number } {
  const [h, m] = String(t || '').split(':').map(x => parseInt(x, 10));
  return { h: Number.isFinite(h) ? Math.min(Math.max(h, 0), 23) : 0, m: Number.isFinite(m) ? Math.min(Math.max(m, 0), 59) : 0 };
}

/**
 * 日本時間の「YYYYMMDDTHHMMSS」を、開始と終了について作る。終了日があればその日の終了時刻。
 * 単日の予定で終了が前なら翌日、同じなら1時間後
 */
export function feedEventStamps(ev: Pick<FeedEventRow, 'event_date' | 'start_time' | 'end_time'> & { end_date?: string | null }): { start: string; end: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ev.event_date || '');
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  const s = parseTime(ev.start_time);
  const e = parseTime(ev.end_time);
  // 日本時間をそのまま UTC の数として扱って計算する (書き出しもその数のまま)
  const startMs = Date.UTC(y, mo, d, s.h, s.m);
  const em = /^(\d{4})-(\d{2})-(\d{2})/.exec(ev.end_date || '');
  let endMs = em ? Date.UTC(+em[1], +em[2] - 1, +em[3], e.h, e.m) : Date.UTC(y, mo, d, e.h, e.m);
  if (endMs < startMs) endMs = Date.UTC(y, mo, d, e.h, e.m) + 24 * 3600000;
  if (endMs === startMs) endMs = startMs + 3600000;
  const fmt = (ms: number) => {
    const t = new Date(ms);
    return `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}T${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}00`;
  };
  return { start: fmt(startMs), end: fmt(endMs) };
}

function utcStamp(dt: Date): string {
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}${pad(dt.getUTCSeconds())}Z`;
}

function icsText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

/** 1行を75バイトまでで折り返す(日本語の文字の途中では切らない) */
function foldLine(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    const limit = out.length === 0 ? 75 : 74;
    if (bytes + b > limit) {
      out.push(cur);
      cur = '';
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/**
 * 購読する人に見せてよい予定か。アプリの一覧と同じく、限定公開は参加者と作成者だけ。
 * onlyParticipating なら、参加者に入っている予定と自分が作った予定だけ。
 */
export function isFeedEventVisible(
  ev: Pick<FeedEventRow, 'participants_only' | 'created_by'>,
  userId: string,
  participantIds: ReadonlySet<string> | undefined,
  onlyParticipating: boolean,
): boolean {
  const mine = ev.created_by === userId || !!participantIds?.has(userId);
  if (onlyParticipating) return mine;
  return !ev.participants_only || mine;
}

export interface BuildFeedOptions {
  /** カレンダーの名前 */
  calendarName: string;
  /** 予定名の頭に団体名を付けるか (2つ以上の団体に入っているとき) */
  orgNameById?: ReadonlyMap<string, string>;
  now?: Date;
}

/** 購読用の予定ファイル(.ics)全体 */
export function buildFeedIcs(events: FeedEventRow[], opts: BuildFeedOptions): string {
  const now = opts.now || new Date();
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KENDAI WORKS//Schedule Feed//JA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(opts.calendarName)}`,
    `X-WR-TIMEZONE:${FEED_TZ}`,
    // 更新の間隔の希望 (1時間)。実際の間隔はカレンダーのアプリが決める (Google は数時間〜1日)
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
    'BEGIN:VTIMEZONE',
    `TZID:${FEED_TZ}`,
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0900',
    'TZOFFSETTO:+0900',
    'TZNAME:JST',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];
  for (const ev of events) {
    const st = feedEventStamps(ev);
    if (!st) continue;
    const orgName = opts.orgNameById?.get(ev.organization_id);
    const title = (ev.title || '予定').trim() || '予定';
    const changed = ev.updated_at || ev.created_at;
    const changedDate = changed ? new Date(changed) : now;
    const stamp = Number.isNaN(changedDate.getTime()) ? now : changedDate;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${ev.id}@kendai-works`,
      `DTSTAMP:${utcStamp(stamp)}`,
      `LAST-MODIFIED:${utcStamp(stamp)}`,
      `DTSTART;TZID=${FEED_TZ}:${st.start}`,
      `DTEND;TZID=${FEED_TZ}:${st.end}`,
      `SUMMARY:${icsText(orgName ? `[${orgName}] ${title}` : title)}`,
    );
    if (ev.location) lines.push(`LOCATION:${icsText(ev.location)}`);
    if (ev.description) lines.push(`DESCRIPTION:${icsText(ev.description)}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}
