import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  buildEventListText, buildMinuteText, buildReminderText, dueReminderKinds, extractLinkCode, jstToMs, lineAppUrl, listDateRange,
  buildNotifyText, buildTaskDueText, isTaskDueWindow, lineNotifyPrefFor, lineNotifyLink, lineOpenUrl,
  parseEventInput, parseLineCommand, parsePostbackData, reminderRefKey, verifyLineSignature,
  extractGroupCode, isLineGroupId, parseGroupInvocation,
  buildGroupAttendText, isGroupAttendDue,
} from '../../supabase/functions/make-server-04680042/line.ts';

const ev = { id: 'e1', event_date: '2026-12-02', start_time: '18:00:00' };
const at = (date: string, time: string) => jstToMs(date, time);

describe('dueReminderKinds', () => {
  it('前日の20時より前は送らない', () => {
    expect(dueReminderKinds(ev, at('2026-12-01', '19:59'))).toEqual([]);
  });
  it('前日の20時から送る', () => {
    expect(dueReminderKinds(ev, at('2026-12-01', '20:00'))).toEqual(['remind_day']);
    expect(dueReminderKinds(ev, at('2026-12-01', '23:50'))).toEqual(['remind_day']);
  });
  it('当日は前日の分を送らない', () => {
    expect(dueReminderKinds(ev, at('2026-12-02', '09:00'))).toEqual([]);
  });
  it('開始1時間前から開始まで', () => {
    expect(dueReminderKinds(ev, at('2026-12-02', '16:59'))).toEqual([]);
    expect(dueReminderKinds(ev, at('2026-12-02', '17:00'))).toEqual(['remind_hour']);
    expect(dueReminderKinds(ev, at('2026-12-02', '18:00'))).toEqual([]);
  });
  it('深夜0時台の予定は前日の夜に両方', () => {
    const late = { id: 'e2', event_date: '2026-12-02', start_time: '00:30' };
    expect(dueReminderKinds(late, at('2026-12-01', '23:40'))).toEqual(['remind_day', 'remind_hour']);
  });
  it('日時を変えると別の記録になる', () => {
    expect(reminderRefKey(ev)).toBe('e1|2026-12-02|18:00');
    expect(reminderRefKey({ ...ev, start_time: '19:00' })).not.toBe(reminderRefKey(ev));
  });
});

describe('verifyLineSignature', () => {
  it('チャネルシークレットの HMAC-SHA256 と一致するときだけ通す', async () => {
    const body = '{"events":[]}';
    const sig = createHmac('sha256', 'secret').update(body).digest('base64');
    expect(await verifyLineSignature(body, sig, 'secret')).toBe(true);
    expect(await verifyLineSignature(body, sig, 'other')).toBe(false);
    expect(await verifyLineSignature(`${body} `, sig, 'secret')).toBe(false);
    expect(await verifyLineSignature(body, null, 'secret')).toBe(false);
    expect(await verifyLineSignature(body, sig, '')).toBe(false);
  });
});

describe('extractLinkCode', () => {
  it('6桁を取り出す (全角も可)', () => {
    expect(extractLinkCode('連携コード 012345')).toBe('012345');
    expect(extractLinkCode('０１２３４５')).toBe('012345');
    expect(extractLinkCode('1234567')).toBeNull();
    expect(extractLinkCode('こんにちは')).toBeNull();
  });
});

describe('文面', () => {
  it('リマインド', () => {
    const t = buildReminderText('remind_day', { ...ev, title: '定例会', end_time: '19:30', location: '3号館' }, '学友会');
    expect(t).toContain('【明日の予定】定例会');
    expect(t).toContain('12月2日(水) 18:00〜19:30');
    expect(t).toContain('場所: 3号館');
    expect(t).toContain('https://kendai-works.vercel.app/open/?l=event%3A');
  });
  it('議事録は長い本文を切る', () => {
    const t = buildMinuteText({ title: '第3回', meeting_date: '2026-12-01T03:00:00Z', today_content: 'あ'.repeat(1000) }, '学友会', '山田');
    expect(t).toContain('【議事録】第3回');
    expect(t).toContain('12月1日(火)');
    expect(t.length).toBeLessThan(700);
    expect(t).toContain('…');
  });
});

describe('parseLineCommand', () => {
  it('予定の一覧の言葉を読む', () => {
    expect(parseLineCommand('今週の予定')).toEqual({ kind: 'list', range: 'week' });
    expect(parseLineCommand(' 今日の予定 ')).toEqual({ kind: 'list', range: 'today' });
    expect(parseLineCommand('明日')).toEqual({ kind: 'list', range: 'tomorrow' });
    expect(parseLineCommand('予定')).toEqual({ kind: 'list', range: 'week' });
    expect(parseLineCommand('未回答')).toEqual({ kind: 'unanswered' });
  });
  it('予定の登録を読む', () => {
    expect(parseLineCommand('予定 12/5 18:00 練習')).toEqual({ kind: 'create', body: '12/5 18:00 練習' });
    expect(parseLineCommand('予定登録：明日 19時 会議')).toEqual({ kind: 'create', body: '明日 19時 会議' });
    expect(parseLineCommand('予定を登録')).toEqual({ kind: 'createHelp' });
  });
  it('関係ない文や確認コードは対象外', () => {
    expect(parseLineCommand('123456')).toBeNull();
    expect(parseLineCommand('こんにちは')).toBeNull();
  });
});

describe('parseEventInput', () => {
  const now = jstToMs('2026-11-28', '10:00');
  it('日付・時刻・名前・場所を読む', () => {
    expect(parseEventInput('12/5 18:00-20:00 練習 @部室', now)).toEqual({ date: '2026-12-05', startTime: '18:00', endTime: '20:00', title: '練習', location: '部室' });
  });
  it('全角や「時」、終了時刻なしを受け付ける', () => {
    expect(parseEventInput('１２／５　１８時半　定例会', now)).toEqual({ date: '2026-12-05', startTime: '18:30', endTime: '19:30', title: '定例会', location: '' });
    expect(parseEventInput('明日 9:00〜12:00 清掃 場所:中庭', now)).toEqual({ date: '2026-11-29', startTime: '09:00', endTime: '12:00', title: '清掃', location: '中庭' });
  });
  it('年を省いて過ぎた日付は来年にする', () => {
    expect(parseEventInput('1/10 10:00 新年会', now)).toMatchObject({ date: '2027-01-10' });
  });
  it('読めないものはエラー', () => {
    expect(parseEventInput('練習 18:00', now)).toHaveProperty('error');
    expect(parseEventInput('12/5 練習', now)).toHaveProperty('error');
    expect(parseEventInput('12/5 18:00', now)).toHaveProperty('error');
    expect(parseEventInput('12/5 20:00-18:00 練習', now)).toHaveProperty('error');
    expect(parseEventInput('2/30 10:00 練習', now)).toHaveProperty('error');
    expect(parseEventInput('今日 9:00 朝練', now)).toHaveProperty('error');
  });
});

describe('buildEventListText', () => {
  it('日ごとに並べ、参加する予定に印を付ける', () => {
    const r = listDateRange('week', jstToMs('2026-11-28', '10:00'));
    expect(r).toMatchObject({ from: '2026-11-28', to: '2026-12-04' });
    const text = buildEventListText(r.label, r.from, r.to, [
      { title: '定例会', event_date: '2026-11-30', start_time: '18:00:00', end_time: '19:00:00', participant: true },
      { title: '合宿', event_date: '2026-11-27', end_date: '2026-11-29', start_time: '09:00:00', end_time: '17:00:00', location: '山' },
    ]);
    expect(text).toContain('【今週の予定】11月28日(土)〜12月4日(金)');
    expect(text.indexOf('合宿')).toBeLessThan(text.indexOf('定例会'));
    expect(text).toContain('◎18:00〜19:00 定例会');
    expect(text).toContain('・09:00〜11月29日(日) 17:00 合宿(山)');
  });
  it('予定が無いとき', () => {
    expect(buildEventListText('今日の予定', '2026-11-28', '2026-11-28', [])).toContain('予定はありません');
  });
});

describe('parsePostbackData', () => {
  it('決まった形だけを受け付ける', () => {
    expect(parsePostbackData('a=evadd&k=abc123&o=2')).toEqual({ a: 'evadd', k: 'abc123', o: '2' });
    expect(parsePostbackData('a=att&e=1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed')).toEqual({ a: 'att', e: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' });
    expect(parsePostbackData('a=x;drop&k=<s>')).toEqual({});
  });
});

describe('lineAppUrl', () => {
  it('LINE の外の標準ブラウザで開く印を付ける', () => {
    expect(lineAppUrl()).toBe('https://kendai-works.vercel.app/?openExternalBrowser=1');
    expect(lineAppUrl('', 'tab=calendar')).toBe('https://kendai-works.vercel.app/?tab=calendar&openExternalBrowser=1');
    expect(lineAppUrl('s/abc')).toBe('https://kendai-works.vercel.app/s/abc?openExternalBrowser=1');
  });
});

describe('アプリ内通知と同時に LINE で送るもの', () => {
  it('届く人が少ない種類だけを送る', () => {
    expect(lineNotifyPrefFor('expense_submitted')).toBe('approvals_enabled');
    expect(lineNotifyPrefFor('expense_settled')).toBe('approvals_enabled');
    expect(lineNotifyPrefFor('join_request')).toBe('join_requests_enabled');
    expect(lineNotifyPrefFor('announcement')).toBeNull();
    expect(lineNotifyPrefFor('board_post')).toBeNull();
    expect(lineNotifyPrefFor('toString')).toBeNull();
  });
  it('開く場所と文面', () => {
    expect(lineNotifyLink('expense_submitted', 'e1', 'accounting')).toBe('accounting:e1');
    expect(lineNotifyLink('expense_settled', 'e2', 'accounting')).toBe('accounting:e2');
    expect(lineNotifyLink('join_request', undefined, '/members')).toBe('members');
    expect(lineNotifyLink('expense_submitted', undefined, 'accounting')).toBe('accounting');
    expect(lineOpenUrl('accounting:e1', 'org1')).toBe('https://kendai-works.vercel.app/open/?l=accounting%3Ae1&o=org1&openExternalBrowser=1');
    expect(lineOpenUrl('calendar')).toBe('https://kendai-works.vercel.app/open/?l=calendar&openExternalBrowser=1');
    const text = buildNotifyText('支出伺いの承認依頼', '山田さんが「備品」を提出しました', '剣道部', 'https://x/');
    expect(text).toBe('【支出伺いの承認依頼】\n山田さんが「備品」を提出しました\n団体: 剣道部\n\nアプリで見る: https://x/');
  });
  it('タスクの期限は1通にまとめ、前日20時から送る', () => {
    const text = buildTaskDueText('2026-12-02', [
      { title: '会場予約', projectTitle: '冬合宿' },
      { title: '名簿提出', projectTitle: '', orgName: '剣道部' },
    ], 'https://x/');
    expect(text).toContain('【明日が期限のタスク】12月2日(水)');
    expect(text).toContain('・会場予約(案件: 冬合宿)');
    expect(text).toContain('・名簿提出(剣道部)');
    expect(isTaskDueWindow(jstToMs('2026-12-01', '19:59'))).toBe(false);
    expect(isTaskDueWindow(jstToMs('2026-12-01', '20:00'))).toBe(true);
  });
});

describe('グループLINE', () => {
  it('「@KENDAI WORKS」で始まる発言だけを呼び出しとみなす', () => {
    expect(parseGroupInvocation('@KENDAI WORKS 今週の予定')).toBe('今週の予定');
    expect(parseGroupInvocation('＠ＫＥＮＤＡＩ　今日')).toBe('今日');
    expect(parseGroupInvocation('@KENDAI WORKS')).toBe('');
    expect(parseGroupInvocation('今週の予定')).toBeNull();
    expect(parseGroupInvocation('@KENDAIWORKSX')).toBeNull();
  });

  it('メンション (isSelf) があれば、その部分を除いた言葉を返す', () => {
    expect(parseGroupInvocation('@ケンダイ 明日の予定', [{ index: 0, length: 5, isSelf: true }])).toBe('明日の予定');
    // ほかの人へのメンションは呼び出しではない
    expect(parseGroupInvocation('@たろう 明日', [{ index: 0, length: 4, isSelf: false }])).toBeNull();
  });

  it('確認コードは8桁の数字だけ', () => {
    expect(extractGroupCode('1234 5678')).toBe('12345678');
    expect(extractGroupCode('１２３４５６７８')).toBe('12345678');
    expect(extractGroupCode('123456')).toBeNull();
    expect(extractGroupCode('コード12345678')).toBeNull();
  });

  it('グループ ID の形', () => {
    expect(isLineGroupId(`C${'a'.repeat(32)}`)).toBe(true);
    expect(isLineGroupId(`U${'a'.repeat(32)}`)).toBe(false);
  });
});

describe('グループの出席ボタン', () => {
  const ev = { id: 'e1', event_date: '2026-12-05', start_time: '18:00', end_time: '20:00', title: '練習', location: '部室' };
  const at = (hm: string) => Date.parse(`2026-12-05T${hm}:00+09:00`);
  it('開始から30分の間だけ送る', () => {
    expect(isGroupAttendDue(ev, at('17:59'))).toBe(false);
    expect(isGroupAttendDue(ev, at('18:00'))).toBe(true);
    expect(isGroupAttendDue(ev, at('18:25'))).toBe(true);
    expect(isGroupAttendDue(ev, at('18:31'))).toBe(false);
  });
  it('終わった予定には送らない', () => {
    expect(isGroupAttendDue({ ...ev, end_time: '18:10' }, at('18:15'))).toBe(false);
  });
  it('文は160文字以内で、予定名・日時・場所を含む', () => {
    const t = buildGroupAttendText(ev);
    expect(t).toContain('【出席】練習');
    expect(t).toContain('12月5日(土) 18:00〜20:00');
    expect(t).toContain('場所: 部室');
    expect(buildGroupAttendText({ ...ev, title: 'あ'.repeat(200), location: 'い'.repeat(200) }).length).toBeLessThanOrEqual(160);
  });
});

describe('議事録のPDFリンク', () => {
  it('PDFのリンクがあるときは本文を載せずリンクを出す', () => {
    const t = buildMinuteText({ id: 'm1', title: '定例会', content: '本文です', meeting_date: '2026-12-05' } as any, '剣道部', '山田', 'https://x.example/line/m/m1.sig');
    expect(t).toContain('PDFを開く: https://x.example/line/m/m1.sig');
    expect(t).not.toContain('本文です');
  });
});
