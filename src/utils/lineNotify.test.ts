import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  buildMinuteText, buildReminderText, dueReminderKinds, extractLinkCode, jstToMs, reminderRefKey, verifyLineSignature,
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
    expect(t).toContain('?tab=calendar');
  });
  it('議事録は長い本文を切る', () => {
    const t = buildMinuteText({ title: '第3回', meeting_date: '2026-12-01T03:00:00Z', today_content: 'あ'.repeat(1000) }, '学友会', '山田');
    expect(t).toContain('【議事録】第3回');
    expect(t).toContain('12月1日(火)');
    expect(t.length).toBeLessThan(700);
    expect(t).toContain('…');
  });
});
