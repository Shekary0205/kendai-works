// LINE 連携の計算部分 (index.ts から使う。テストしやすいよう別ファイルにしている)
//  - Webhook の署名の確認
//  - 予定のリマインドを送る時刻の判定
//  - 送る文面の組み立て

export const LINE_APP_URL = 'https://kendai-works.vercel.app/';
// LINE のテキストメッセージは 5,000 文字まで。読みやすさのため本文はもっと短く切る
export const LINE_TEXT_MAX = 5000;
// 前日のリマインドを送り始める時刻 (日本時間)
export const DAY_BEFORE_HOUR_JST = 20;
// 開始の何分前から「1時間前」のリマインドを送るか
export const HOUR_BEFORE_MINUTES = 60;
// 連携の確認コードの有効時間
export const LINK_CODE_TTL_MS = 10 * 60 * 1000;

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// Webhook の署名 (X-Line-Signature) を確かめる。本文の HMAC-SHA256 (鍵はチャネルシークレット) を Base64 にしたもの
export async function verifyLineSignature(body: string, signature: string | null | undefined, channelSecret: string): Promise<boolean> {
  if (!signature || !channelSecret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(channelSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  let bin = '';
  for (const b of mac) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// 日本時間の日付 (YYYY-MM-DD)
export function jstDate(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}
export function jstHour(ms: number): number {
  return new Date(ms + JST_OFFSET_MS).getUTCHours();
}
// 日本時間の日付と時刻 (HH:MM[:SS]) を UTC のミリ秒に
export function jstToMs(date: string, time: string): number {
  const [h, m] = time.split(':').map((v) => Number(v) || 0);
  const [y, mo, d] = date.split('-').map(Number);
  return Date.UTC(y, mo - 1, d, h, m) - JST_OFFSET_MS;
}
export function addDays(date: string, days: number): string {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
}

export type ReminderKind = 'remind_day' | 'remind_hour';
export type ReminderEvent = { id: string; event_date: string; start_time: string };

// 同じ予定でも日付・開始時刻を変えたら新しい予定として送り直す
export function reminderRefKey(ev: ReminderEvent): string {
  return `${ev.id}|${ev.event_date}|${String(ev.start_time).slice(0, 5)}`;
}

// 今この時点で送るべきリマインドの種類 (無ければ空)
//  - 前日: 予定の前日の 20 時 (日本時間) から日付が変わるまで
//  - 1時間前: 開始の 60 分前から開始まで
export function dueReminderKinds(ev: ReminderEvent, nowMs: number): ReminderKind[] {
  const kinds: ReminderKind[] = [];
  const startMs = jstToMs(ev.event_date, ev.start_time);
  if (startMs <= nowMs) return kinds;
  if (ev.event_date === addDays(jstDate(nowMs), 1) && jstHour(nowMs) >= DAY_BEFORE_HOUR_JST) kinds.push('remind_day');
  if (startMs - nowMs <= HOUR_BEFORE_MINUTES * 60 * 1000) kinds.push('remind_hour');
  return kinds;
}

// cron が確認する予定の日付の範囲 (今日と明日)
export function reminderDateRange(nowMs: number): { from: string; to: string } {
  const today = jstDate(nowMs);
  return { from: today, to: addDays(today, 1) };
}

export function clip(text: string | null | undefined, max: number): string {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
export function formatJpDate(date: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  const w = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return `${mo}月${d}日(${WEEK[w]})`;
}

export function buildReminderText(
  kind: ReminderKind,
  ev: ReminderEvent & { title: string; end_date?: string | null; end_time?: string | null; location?: string | null },
  organizationName: string,
): string {
  const head = kind === 'remind_day' ? '【明日の予定】' : '【まもなく始まります】';
  const start = String(ev.start_time).slice(0, 5);
  const end = ev.end_time ? String(ev.end_time).slice(0, 5) : '';
  const when = ev.end_date && ev.end_date !== ev.event_date
    ? `${formatJpDate(ev.event_date)} ${start} 〜 ${formatJpDate(ev.end_date)} ${end}`
    : `${formatJpDate(ev.event_date)} ${start}${end ? `〜${end}` : ''}`;
  const lines = [
    `${head}${clip(ev.title, 100)}`,
    `日時: ${when}`,
  ];
  if (ev.location && String(ev.location).trim()) lines.push(`場所: ${clip(ev.location, 100)}`);
  if (organizationName) lines.push(`団体: ${clip(organizationName, 60)}`);
  lines.push('', `アプリで見る: ${LINE_APP_URL}?tab=calendar`);
  return clip(lines.join('\n'), LINE_TEXT_MAX);
}

export type MinuteForLine = {
  title: string;
  meeting_date: string;
  location?: string | null;
  department?: string | null;
  today_content?: string | null;
  next_actions?: string | null;
  announcements?: string | null;
  is_external?: boolean | null;
};

export function buildMinuteText(m: MinuteForLine, organizationName: string, senderName: string): string {
  const date = jstDate(new Date(m.meeting_date).getTime());
  const lines = [`【議事録】${clip(m.title, 100)}`];
  const meta = [formatJpDate(date), m.location ? clip(m.location, 60) : '', m.department ? clip(m.department, 40) : ''].filter(Boolean);
  lines.push(meta.join(' / '));
  if (organizationName) lines.push(`団体: ${clip(organizationName, 60)}`);
  if (!m.is_external) {
    if (m.today_content && m.today_content.trim()) lines.push('', '■ 内容', clip(m.today_content, 400));
    if (m.next_actions && m.next_actions.trim()) lines.push('', '■ 次にやること', clip(m.next_actions, 200));
    if (m.announcements && m.announcements.trim()) lines.push('', '■ 連絡事項', clip(m.announcements, 200));
  }
  if (senderName) lines.push('', `送った人: ${clip(senderName, 40)}`);
  lines.push(`全文はアプリで: ${LINE_APP_URL}`);
  return clip(lines.join('\n'), LINE_TEXT_MAX);
}

// LINE で送られてきた文から確認コード (6 桁) を取り出す。全角数字も受け付ける
export function extractLinkCode(text: string | null | undefined): string | null {
  const s = String(text ?? '').replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const m = s.match(/(?:^|\D)(\d{6})(?:\D|$)/);
  return m ? m[1] : null;
}

export function isLineUserId(v: unknown): v is string {
  return typeof v === 'string' && /^U[0-9a-f]{32}$/.test(v);
}
