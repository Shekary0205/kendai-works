/**
 * スケジュールの予定を、端末のカレンダー(iPhone・Mac・Windows の標準カレンダー、Googleカレンダーなど)へ追加する。
 *
 * - 予定ファイル(.ics): iPhone・Mac・Windows・Outlook などで開くと、その端末のカレンダーに入る
 * - Googleカレンダーの追加用リンク: Google のログイン連携なしで、内容を入れた「予定を作成」画面を開く
 * - Android アプリ: アプリに入れた DeviceCalendar の処理で、端末のカレンダーの「新しい予定」画面を開く
 *   (古い版のアプリには無いので、その場合は上の2つから選んでもらう)
 *
 * 予定の日時はタイムゾーンを持たないので、日本時間として扱う。
 */
import { registerPlugin } from '@capacitor/core';

export interface CalendarEventInput {
  /** 予定の id。予定ファイルの UID に使い、同じ予定を入れ直したときに上書きされやすくする */
  id: string;
  title: string;
  /** 予定の日(端末の時刻で、その日の 0 時など。年月日だけ使う) */
  date: Date;
  /** 複数日の予定の最後の日。単日なら無し(または date と同じ日) */
  endDate?: Date;
  /** "HH:MM" または "HH:MM:SS" */
  startTime: string;
  endTime: string;
  location?: string;
  description?: string;
}

export const CALENDAR_TZ = 'Asia/Tokyo';
const JST_OFFSET_MIN = 9 * 60;

const pad = (n: number) => String(n).padStart(2, '0');

function parseTime(t: string): { h: number; m: number } {
  const [h, m] = (t || '').split(':').map(x => parseInt(x, 10));
  return { h: Number.isFinite(h) ? Math.min(Math.max(h, 0), 23) : 0, m: Number.isFinite(m) ? Math.min(Math.max(m, 0), 59) : 0 };
}

/**
 * 予定の開始と終了を、日本時間の年月日時分にする。
 * 終了日があれば、終了はその日の終了時刻。
 * 単日の予定で終了が開始より前なら翌日の終了とみなし、同じなら開始の1時間後にする(カレンダーが長さ0の予定を嫌うため)。
 */
export function eventRange(ev: CalendarEventInput): { start: Date; end: Date } {
  const y = ev.date.getFullYear();
  const mo = ev.date.getMonth();
  const d = ev.date.getDate();
  const s = parseTime(ev.startTime);
  const e = parseTime(ev.endTime);
  // 「日本時間の y-mo-d h:m」を UTC の時刻にする
  const start = new Date(Date.UTC(y, mo, d, s.h, s.m) - JST_OFFSET_MIN * 60000);
  const ed = ev.endDate || ev.date;
  let end = new Date(Date.UTC(ed.getFullYear(), ed.getMonth(), ed.getDate(), e.h, e.m) - JST_OFFSET_MIN * 60000);
  if (end.getTime() < start.getTime()) end = new Date(Date.UTC(y, mo, d, e.h, e.m) - JST_OFFSET_MIN * 60000 + 24 * 3600000);
  if (end.getTime() === start.getTime()) end = new Date(start.getTime() + 3600000);
  return { start, end };
}

/** 日本時間の「YYYYMMDDTHHMMSS」(タイムゾーンの印なし) */
function jstStamp(dt: Date): string {
  const j = new Date(dt.getTime() + JST_OFFSET_MIN * 60000);
  return `${j.getUTCFullYear()}${pad(j.getUTCMonth() + 1)}${pad(j.getUTCDate())}T${pad(j.getUTCHours())}${pad(j.getUTCMinutes())}00`;
}

/** UTC の「YYYYMMDDTHHMMSSZ」 */
function utcStamp(dt: Date): string {
  return `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(dt.getUTCDate())}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}${pad(dt.getUTCSeconds())}Z`;
}

/** 予定ファイルの文字の決まりに合わせて、\ ; , 改行 を書き換える */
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
    const limit = out.length === 0 ? 75 : 74; // 2行目以降は先頭の空白1バイトぶん短く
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

/** 1件の予定の予定ファイル(.ics)の中身 */
export function buildIcs(ev: CalendarEventInput, now: Date = new Date()): string {
  const { start, end } = eventRange(ev);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KENDAI WORKS//Schedule//JA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE',
    `TZID:${CALENDAR_TZ}`,
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0900',
    'TZOFFSETTO:+0900',
    'TZNAME:JST',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${ev.id}@kendai-works`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART;TZID=${CALENDAR_TZ}:${jstStamp(start)}`,
    `DTEND;TZID=${CALENDAR_TZ}:${jstStamp(end)}`,
    `SUMMARY:${icsText(ev.title || '予定')}`,
  ];
  if (ev.location) lines.push(`LOCATION:${icsText(ev.location)}`);
  if (ev.description) lines.push(`DESCRIPTION:${icsText(ev.description)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** Googleカレンダーの「予定を作成」画面を、内容を入れた状態で開くリンク */
export function googleCalendarUrl(ev: CalendarEventInput): string {
  const { start, end } = eventRange(ev);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: ev.title || '予定',
    dates: `${jstStamp(start)}/${jstStamp(end)}`,
    ctz: CALENDAR_TZ,
  });
  if (ev.location) params.set('location', ev.location);
  if (ev.description) params.set('details', ev.description);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

/** 予定を人に送るときの文 (題名・日時・場所)。説明は団体の中向けのことが多いので入れない */
export function eventShareText(ev: CalendarEventInput): string {
  const week = ['日', '月', '火', '水', '木', '金', '土'];
  const day = (d: Date) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日(${week[d.getDay()]})`;
  const st = ev.startTime.slice(0, 5);
  const et = ev.endTime.slice(0, 5);
  const multi = ev.endDate && ev.endDate.toDateString() !== ev.date.toDateString();
  const when = multi ? `${day(ev.date)} ${st} 〜 ${day(ev.endDate!)} ${et}` : `${day(ev.date)} ${st}〜${et}`;
  const lines = [ev.title || '予定', `日時: ${when}`];
  if (ev.location) lines.push(`場所: ${ev.location}`);
  return lines.join('\n');
}

/** 予定ファイルの名前。日本語の名前は端末によって「download」に変わるので、日付の英数字にする */
export function icsFileName(ev: CalendarEventInput): string {
  const d = ev.date;
  return `kendai-works-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.ics`;
}

// ─── 端末ごとの動き ───

interface DeviceCalendarPlugin {
  addEvent(opts: { title: string; description?: string; location?: string; begin: number; end: number }): Promise<void>;
}
const DeviceCalendar = registerPlugin<DeviceCalendarPlugin>('DeviceCalendar');

function cap(): any {
  return (window as any).Capacitor;
}

export function isNativeApp(): boolean {
  const c = cap();
  return !!(c && (
    (typeof c.isNativePlatform === 'function' && c.isNativePlatform()) ||
    c.platform === 'android' || c.platform === 'ios'
  ));
}

/** アプリ (Android 1.2.0 以降・iPhone) に、端末のカレンダーを開く処理が入っているか */
export function canOpenDeviceCalendar(): boolean {
  const c = cap();
  if (!isNativeApp() || !c) return false;
  if (typeof c.isPluginAvailable === 'function') return !!c.isPluginAvailable('DeviceCalendar');
  return false;
}

/** アプリ (Android・iPhone) で、端末のカレンダーの「新しい予定」画面を開く */
export async function openDeviceCalendar(ev: CalendarEventInput): Promise<void> {
  const { start, end } = eventRange(ev);
  await DeviceCalendar.addEvent({
    title: ev.title || '予定',
    description: ev.description || undefined,
    location: ev.location || undefined,
    begin: start.getTime(),
    end: end.getTime(),
  });
}

/** Googleカレンダーの追加用リンクを開く(Android アプリでは中のブラウザ、iPhone アプリでは Safari で開く) */
export async function openGoogleCalendar(ev: CalendarEventInput): Promise<void> {
  const url = googleCalendarUrl(ev);
  // iPhone アプリの中のブラウザは Safari とログインを共有しないので、Google のログイン画面で止まる。
  // window.open はアプリ (Capacitor) が Safari (または Google カレンダーのアプリ) に渡すので、ログイン済みで開ける
  if (cap()?.platform === 'ios' || (typeof cap()?.getPlatform === 'function' && cap().getPlatform() === 'ios')) {
    window.open(url, '_blank');
    return;
  }
  if (isNativeApp()) {
    try {
      const m: any = await import('@capacitor/browser');
      if (m?.Browser?.open) { await m.Browser.open({ url }); return; }
    } catch { /* 下へ */ }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** 予定ファイル(.ics)を渡す。ブラウザでは保存、アプリでは共有の画面から開くアプリを選んでもらう */
export async function downloadIcs(ev: CalendarEventInput): Promise<void> {
  const text = buildIcs(ev);
  const name = icsFileName(ev);
  if (isNativeApp()) {
    const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'),
      import('@capacitor/share'),
    ]);
    const written = await Filesystem.writeFile({ path: name, data: text, directory: Directory.Cache, encoding: Encoding.UTF8 });
    try {
      await Share.share({ title: name, url: written.uri, dialogTitle: 'カレンダーで開く' });
    } catch (e: any) {
      if (String(e?.message || '').toLowerCase().includes('cancel')) return;
      throw e;
    }
    return;
  }
  const blob = new Blob([text], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
}
