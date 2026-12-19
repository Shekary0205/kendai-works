// LINE 連携の計算部分 (index.ts から使う。テストしやすいよう別ファイルにしている)
//  - Webhook の署名の確認
//  - 予定のリマインドを送る時刻の判定
//  - 送る文面の組み立て

export const LINE_APP_URL = 'https://kendai-works.vercel.app/';

// LINE のトークから開くアプリのリンク。LINE の中のブラウザはログイン状態を持たずログイン画面になるため、
// openExternalBrowser=1 を付けて端末の標準ブラウザで開く (LINE の仕様)
export function lineAppUrl(path = '', query = ''): string {
  return `${LINE_APP_URL}${path}?${query ? `${query}&` : ''}openExternalBrowser=1`;
}

// 「アプリで見る」のリンク。/open/ はアプリ (iPhone・Android) が受け取る道なので、アプリが入っていればアプリで開く。
// l = 開く画面 (src/utils/notificationTarget.ts の書き方: accounting:<支出伺いID>、event:<予定ID>、members など)、o = 団体
export function lineOpenUrl(link: string, organizationId?: string | null): string {
  const q = new URLSearchParams();
  q.set('l', link);
  if (organizationId) q.set('o', organizationId);
  q.set('openExternalBrowser', '1');
  return `${LINE_APP_URL}open/?${q.toString()}`;
}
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
  ev: ReminderEvent & { title: string; end_date?: string | null; end_time?: string | null; location?: string | null; organization_id?: string | null },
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
  lines.push('', `アプリで見る: ${lineOpenUrl(`event:${ev.id}`, ev.organization_id)}`);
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

export function buildMinuteText(m: MinuteForLine, organizationName: string, senderName: string, pdfUrl?: string | null): string {
  const date = jstDate(new Date(m.meeting_date).getTime());
  const lines = [`【議事録】${clip(m.title, 100)}`];
  const meta = [formatJpDate(date), m.location ? clip(m.location, 60) : '', m.department ? clip(m.department, 40) : ''].filter(Boolean);
  lines.push(meta.join(' / '));
  if (organizationName) lines.push(`団体: ${clip(organizationName, 60)}`);
  if (senderName) lines.push(`送った人: ${clip(senderName, 40)}`);
  if (pdfUrl) {
    // 議事録の PDF をそのまま開けるリンク (LINE ではファイルを送れないため)
    lines.push('', `PDFを開く: ${pdfUrl}`);
    return clip(lines.join('\n'), LINE_TEXT_MAX);
  }
  if (!m.is_external) {
    if (m.today_content && m.today_content.trim()) lines.push('', '■ 内容', clip(m.today_content, 400));
    if (m.next_actions && m.next_actions.trim()) lines.push('', '■ 次にやること', clip(m.next_actions, 200));
    if (m.announcements && m.announcements.trim()) lines.push('', '■ 連絡事項', clip(m.announcements, 200));
  }
  lines.push('', `全文はアプリで: ${lineOpenUrl('minutes')}`);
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

// ---------------------------------------------------------------
// LINE のトークで送られた言葉への返事 (reply なので送信数に数えない)
// ---------------------------------------------------------------

export type LineCommand =
  | { kind: 'list'; range: 'today' | 'tomorrow' | 'week' }
  | { kind: 'unanswered' }
  | { kind: 'help' }
  | { kind: 'createHelp' }
  | { kind: 'create'; body: string };

// 全角の英数字・記号を半角に、空白をそろえる
export function normalizeLineText(text: string | null | undefined): string {
  return String(text ?? '')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[　\s]+/g, ' ')
    .trim();
}

export function parseLineCommand(text: string | null | undefined): LineCommand | null {
  const s = normalizeLineText(text);
  if (!s) return null;
  if (/^(今日の予定|きょうの予定|今日)$/.test(s)) return { kind: 'list', range: 'today' };
  if (/^(明日の予定|あしたの予定|明日)$/.test(s)) return { kind: 'list', range: 'tomorrow' };
  if (/^(今週の予定|こんしゅうの予定|今週|予定|予定一覧)$/.test(s)) return { kind: 'list', range: 'week' };
  if (/^(未回答|未回答のもの|未回答一覧)$/.test(s)) return { kind: 'unanswered' };
  if (/^(ヘルプ|help|使い方|つかいかた|メニュー)$/i.test(s)) return { kind: 'help' };
  if (/^(予定登録|予定追加|予定を登録|予定の登録|予定を追加)$/.test(s)) return { kind: 'createHelp' };
  const m = s.match(/^(?:予定登録|予定追加|予定を登録|予定)[ ::]?\s*(.+)$/s);
  if (m && m[1].trim()) return { kind: 'create', body: m[1].trim() };
  return null;
}

// 今日・明日・今週 (今日から7日間) の日付の範囲
export function listDateRange(range: 'today' | 'tomorrow' | 'week', nowMs: number): { from: string; to: string; label: string } {
  const today = jstDate(nowMs);
  if (range === 'today') return { from: today, to: today, label: '今日の予定' };
  if (range === 'tomorrow') { const t = addDays(today, 1); return { from: t, to: t, label: '明日の予定' }; }
  return { from: today, to: addDays(today, 6), label: '今週の予定' };
}

export type ListedEvent = {
  title: string; event_date: string; end_date?: string | null; start_time: string; end_time?: string | null;
  location?: string | null; orgName?: string; participant?: boolean;
};

export const LINE_LIST_MAX = 30;

export function buildEventListText(label: string, from: string, to: string, events: ListedEvent[]): string {
  const range = from === to ? formatJpDate(from) : `${formatJpDate(from)}〜${formatJpDate(to)}`;
  const lines = [`【${label}】${range}`];
  if (events.length === 0) {
    lines.push('', '予定はありません。');
  } else {
    const sorted = [...events].sort((a, b) => (a.event_date + a.start_time).localeCompare(b.event_date + b.start_time));
    let lastDate = '';
    for (const ev of sorted.slice(0, LINE_LIST_MAX)) {
      // 範囲より前から続く複数日の予定は、範囲の初日に並べる
      const day = ev.event_date < from ? from : ev.event_date;
      if (from !== to && day !== lastDate) { lines.push('', `■ ${formatJpDate(day)}`); lastDate = day; }
      else if (from === to && !lastDate) { lines.push(''); lastDate = day; }
      const start = String(ev.start_time).slice(0, 5);
      const end = ev.end_time ? String(ev.end_time).slice(0, 5) : '';
      const time = ev.end_date && ev.end_date !== ev.event_date
        ? `${start}〜${formatJpDate(ev.end_date)} ${end}`
        : `${start}${end ? `〜${end}` : ''}`;
      const extra = [ev.location ? clip(ev.location, 30) : '', ev.orgName ? clip(ev.orgName, 20) : ''].filter(Boolean).join(' / ');
      lines.push(`${ev.participant ? '◎' : '・'}${time} ${clip(ev.title, 50)}${extra ? `(${extra})` : ''}`);
    }
    if (sorted.length > LINE_LIST_MAX) lines.push(`ほか ${sorted.length - LINE_LIST_MAX}件`);
    if (sorted.some((e) => e.participant)) lines.push('', '◎ はあなたが参加者の予定です。');
  }
  lines.push('', `アプリで見る: ${lineOpenUrl('calendar')}`);
  return clip(lines.join('\n'), LINE_TEXT_MAX);
}

export const LINE_HELP_TEXT = [
  'このトークでは、次の言葉を送るとお返事します。',
  '',
  '・今日の予定 / 明日の予定 / 今週の予定',
  '・未回答(回答をお願いされている日程調整)',
  '・予定 12/5 18:00-20:00 練習 @部室',
  '  (予定を登録します。終了時刻と @場所 は省略できます)',
].join('\n');

export const LINE_CREATE_HELP_TEXT = [
  '予定を登録するには、次のように送ってください。',
  '',
  '予定 12/5 18:00-20:00 練習 @部室',
  '',
  '・日付は「12/5」「明日」なども使えます。',
  '・終了時刻を省くと、開始の1時間後になります。',
  '・@ のあとに場所を書けます(省略できます)。',
  '・登録したあと、参加者の追加などはアプリで行えます。',
].join('\n');

export type ParsedEventInput = { date: string; startTime: string; endTime: string; title: string; location: string };

const pad2 = (n: number) => String(n).padStart(2, '0');

function parseClock(s: string): { h: number; m: number } | null {
  const m = s.match(/^(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分?|半)?)?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? Number(m[3]) : /半$/.test(s) ? 30 : 0;
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

// 「12/5 18:00-20:00 練習 @部室」「明日 19時 ミーティング」などを読み取る。読めなければエラーの文を返す
export function parseEventInput(body: string, nowMs: number): ParsedEventInput | { error: string } {
  let s = normalizeLineText(body);
  let location = '';
  const at = s.match(/\s*(?:@|場所[::])\s*(.+)$/);
  if (at) { location = at[1].trim(); s = s.slice(0, at.index).trim(); }

  const today = jstDate(nowMs);
  let date = '';
  const rel = s.match(/^(今日|きょう|明日|あした|明後日|あさって)\s*/);
  const abs = s.match(/^(?:(\d{4})[\/\-.年])?(\d{1,2})[\/\-.月](\d{1,2})日?(?:\s*[((][^))]*[))])?\s*/);
  if (rel) {
    date = addDays(today, /^(今日|きょう)/.test(rel[1]) ? 0 : /^(明日|あした)/.test(rel[1]) ? 1 : 2);
    s = s.slice(rel[0].length);
  } else if (abs) {
    const [ty] = today.split('-').map(Number);
    const mo = Number(abs[2]); const d = Number(abs[3]);
    let y = abs[1] ? Number(abs[1]) : ty;
    const iso = (yy: number) => `${yy}-${pad2(mo)}-${pad2(d)}`;
    const valid = (v: string) => { const t = new Date(`${v}T00:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === v; };
    if (!valid(iso(y))) return { error: '日付が読み取れませんでした。「12/5」のように送ってください。' };
    // 年を書かずに過ぎた日付を指定したら来年とみなす
    if (!abs[1] && iso(y) < today) y += 1;
    date = iso(y);
    if (!valid(date)) return { error: '日付が読み取れませんでした。「12/5」のように送ってください。' };
    s = s.slice(abs[0].length);
  } else {
    return { error: '日付が読み取れませんでした。「予定 12/5 18:00 練習」のように、日付から送ってください。' };
  }
  if (date < today) return { error: '過ぎた日付には登録できません。' };

  const tm = s.match(/^(\S+?)(?:\s*[-~〜～ー]\s*(\S+?))?(?:\s+|$)/);
  const start = tm ? parseClock(tm[1]) : null;
  if (!tm || !start) return { error: '開始時刻が読み取れませんでした。「18:00」や「18時」のように送ってください。' };
  let end = tm[2] ? parseClock(tm[2]) : null;
  if (tm[2] && !end) return { error: '終了時刻が読み取れませんでした。「18:00-20:00」のように送ってください。' };
  if (!end) {
    // 終了時刻が無ければ1時間後 (日をまたぐときは 23:59 まで)
    end = start.h >= 23 ? { h: 23, m: 59 } : { h: start.h + 1, m: start.m };
  }
  const startTime = `${pad2(start.h)}:${pad2(start.m)}`;
  const endTime = `${pad2(end.h)}:${pad2(end.m)}`;
  if (endTime <= startTime) return { error: '終了時刻は開始時刻より後にしてください。' };
  const title = s.slice(tm[0].length).trim();
  if (!title) return { error: '予定の名前が読み取れませんでした。「予定 12/5 18:00 練習」のように、時刻のあとに名前を書いてください。' };
  if (title.length > 100) return { error: '予定の名前は100文字までにしてください。' };
  if (location.length > 100) return { error: '場所は100文字までにしてください。' };
  if (jstToMs(date, startTime) <= nowMs) return { error: '開始時刻が過ぎています。' };
  return { date, startTime, endTime, title, location };
}

export function buildEventConfirmText(p: ParsedEventInput, orgNames: string[]): string {
  const lines = [
    '次の予定を登録します。',
    '',
    `名前: ${p.title}`,
    `日時: ${formatJpDate(p.date)} ${p.startTime}〜${p.endTime}`,
  ];
  if (p.location) lines.push(`場所: ${p.location}`);
  lines.push('参加者: あなた', '');
  lines.push(orgNames.length > 1 ? '登録する団体を下から選んでください。' : `団体: ${orgNames[0] || ''}\nよろしければ「登録する」を押してください。`);
  lines.push('参加者の追加や公開範囲の変更は、登録したあとアプリで行えます。');
  return lines.join('\n');
}

// ボタン (postback) のデータ。「a=動作&k=下書きID&o=団体の番号」
export function parsePostbackData(data: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(data ?? '').split('&')) {
    const [k, v] = part.split('=');
    if (k && /^[a-z]{1,8}$/.test(k) && v !== undefined && /^[A-Za-z0-9_-]{0,64}$/.test(v)) out[k] = v;
  }
  return out;
}

// クイックリプライのボタンの文字は20文字まで
export function quickLabel(text: string): string {
  return clip(text, 20);
}

// ---------------------------------------------------------------
// アプリ内通知と同時に LINE でも送るもの (届く人が少ないものだけ。全員に届くものは送らない)
// ---------------------------------------------------------------

export type LineNotifyPref = 'approvals_enabled' | 'join_requests_enabled';

// 通知の種類 → LINE の設定の列。ここに無い種類は LINE では送らない
const LINE_NOTIFY_TYPES: Record<string, LineNotifyPref> = {
  expense_submitted: 'approvals_enabled', // 承認依頼 (会計・管理者へ) / 修正・再提出 (申請者へ)
  expense_approved: 'approvals_enabled',
  expense_rejected: 'approvals_enabled',
  expense_settlement_review: 'approvals_enabled', // 決算の承認依頼
  expense_settled: 'approvals_enabled',
  expense_settlement_rejected: 'approvals_enabled',
  join_request: 'join_requests_enabled',
};

export function lineNotifyPrefFor(type: string): LineNotifyPref | null {
  return Object.prototype.hasOwnProperty.call(LINE_NOTIFY_TYPES, type) ? LINE_NOTIFY_TYPES[type] : null;
}

// LINE で送る通知の種類 → アプリで開く画面 (src/utils/notificationTarget.ts と同じ書き方)
export function lineNotifyLink(type: string, relatedId?: string | null, link?: string | null): string {
  if (type === 'join_request') return 'members';
  if (type.startsWith('expense_') && type !== 'expense_deleted' && relatedId) return `accounting:${relatedId}`;
  const l = String(link ?? '').replace(/^\//, '');
  return l || 'home';
}

export function buildNotifyText(title: string, message: string, organizationName: string, url: string): string {
  const lines = [`【${clip(title, 60)}】`, clip(message, 1000)];
  if (organizationName) lines.push(`団体: ${clip(organizationName, 60)}`);
  lines.push('', `アプリで見る: ${url}`);
  return clip(lines.join('\n'), LINE_TEXT_MAX);
}

export type DueTask = { title: string; projectTitle: string; orgName?: string; location?: string | null };

// 明日が期限のタスクを 1 人 1 通にまとめる
export function buildTaskDueText(dueDate: string, tasks: DueTask[], url: string): string {
  const lines = [`【明日が期限のタスク】${formatJpDate(dueDate)}`, ''];
  for (const t of tasks.slice(0, 20)) {
    const extra = [t.projectTitle ? `案件: ${clip(t.projectTitle, 40)}` : '', t.orgName ? clip(t.orgName, 20) : ''].filter(Boolean).join(' / ');
    lines.push(`・${clip(t.title, 60)}${extra ? `(${extra})` : ''}`);
  }
  if (tasks.length > 20) lines.push(`ほか ${tasks.length - 20}件`);
  lines.push('', `アプリで見る: ${url}`);
  return clip(lines.join('\n'), LINE_TEXT_MAX);
}

// タスクの期限のお知らせは前日の 20 時 (日本時間) から日付が変わるまでに送る
export function isTaskDueWindow(nowMs: number): boolean {
  return jstHour(nowMs) >= DAY_BEFORE_HOUR_JST;
}

// ===== グループLINE =====
// グループのトークでは公式アカウントがすべての発言を受け取るので、呼び出されたときだけ返事をする。
// 呼び出し = 公式アカウントへのメンション (LINE が mention.isSelf で知らせる。プロフィールの利用に
// 同意していない人の発言には付かない)、または「@KENDAI WORKS」「@KENDAI」で始まる発言。

export const LINE_GROUP_CODE_TTL_MS = 10 * 60 * 1000;

export function isLineGroupId(v: unknown): v is string {
  return typeof v === 'string' && /^C[0-9a-f]{32}$/.test(v);
}

type Mentionee = { index?: number; length?: number; isSelf?: boolean };

/**
 * 呼び出されていれば、呼び出しの部分を除いた残りの言葉を返す (何も無ければ '')。呼び出されていなければ null。
 */
export function parseGroupInvocation(text: string | null | undefined, mentionees?: Mentionee[] | null): string | null {
  const raw = String(text ?? '');
  const self = (Array.isArray(mentionees) ? mentionees : []).filter((m) => m && m.isSelf === true
    && Number.isInteger(m.index) && Number.isInteger(m.length));
  if (self.length > 0) {
    // 後ろから消すと、前の位置がずれない
    let s = raw;
    for (const m of [...self].sort((a, b) => (b.index as number) - (a.index as number))) {
      s = s.slice(0, m.index as number) + ' ' + s.slice((m.index as number) + (m.length as number));
    }
    return normalizeLineText(s);
  }
  const s = normalizeLineText(raw);
  const m = s.match(/^@\s?KENDAI(?:\s?WORKS)?(?=\s|$)\s*(.*)$/is);
  return m ? m[1].trim() : null;
}

/** グループ用の確認コード (8桁の数字だけの発言) */
export function extractGroupCode(text: string | null | undefined): string | null {
  const s = normalizeLineText(text).replace(/[\s-]/g, '');
  return /^[0-9]{8}$/.test(s) ? s : null;
}

export const LINE_GROUP_JOIN_TEXT = [
  'KENDAI WORKS です。グループに招待いただきありがとうございます。',
  '',
  'このグループを団体と結び付けるには、団体のメンバーがアプリのメニューの「LINE連携」→「LINEグループ」で表示される8桁の確認コードを、このグループに送ってください。',
].join('\n');

export const LINE_GROUP_HELP_TEXT = [
  'このグループでは、次のことができます。',
  '',
  '・「@KENDAI WORKS イベント」と送ると、予定の登録フォームが開きます',
  '・「@KENDAI WORKS ノート」と送ると、ノートを作ったり見たりできます(日程・テキスト・選択の回答欄も付けられます)',
  '・予定が始まると、出席ボタンが届きます(予定ごとに設定したものだけ)',
  '・議事録が届きます',
].join('\n');

export const LINE_GROUP_UNLINKED_TEXT = [
  'このグループはまだ団体と結び付けられていません。',
  '団体のメンバーがアプリのメニューの「LINE連携」→「LINEグループ」で表示される8桁の確認コードを、このグループに送ってください。',
].join('\n');

/** グループでの呼び出しの言葉: 予定の登録 */
export function isGroupEventCommand(text: string): boolean {
  return /^(イベント|いべんと|予定|予定登録|予定を登録|イベント登録|登録)(\s|$)/.test(normalizeLineText(text));
}

// グループの出席ボタンを送る時間: 開始から 30 分の間 (cron は 10 分ごと。止まっていた分の送り遅れも拾う)
export const GROUP_ATTEND_WINDOW_MINUTES = 30;
export function isGroupAttendDue(ev: ReminderEvent & { end_date?: string | null; end_time?: string | null }, nowMs: number): boolean {
  const startMs = jstToMs(ev.event_date, ev.start_time);
  if (nowMs < startMs || nowMs - startMs > GROUP_ATTEND_WINDOW_MINUTES * 60 * 1000) return false;
  if (ev.end_time) {
    const endMs = jstToMs(ev.end_date || ev.event_date, ev.end_time);
    if (endMs > startMs && nowMs >= endMs) return false;
  }
  return true;
}

/** グループに送る出席ボタンの文 (ボタンのテンプレートの本文は 160 文字まで) */
export function buildGroupAttendText(
  ev: ReminderEvent & { title: string; end_time?: string | null; location?: string | null },
): string {
  const start = String(ev.start_time).slice(0, 5);
  const end = ev.end_time ? String(ev.end_time).slice(0, 5) : '';
  const lines = [
    `【出席】${clip(ev.title, 40)}`,
    `${formatJpDate(ev.event_date)} ${start}${end ? `〜${end}` : ''}`,
  ];
  if (ev.location) lines.push(`場所: ${clip(ev.location, 30)}`);
  lines.push('参加する人は下のボタンから出席してください。');
  return clip(lines.join('\n'), 160);
}
