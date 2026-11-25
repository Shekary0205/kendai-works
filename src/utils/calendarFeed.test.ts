import { describe, it, expect } from 'vitest';
import {
  buildFeedIcs,
  feedEventStamps,
  isFeedEventVisible,
  parseFeedFile,
} from '../../supabase/functions/make-server-04680042/calendar_feed';

const TOKEN = 'a'.repeat(43);

describe('parseFeedFile', () => {
  it('.ics の有無どちらでも鍵を取り出す', () => {
    expect(parseFeedFile(`${TOKEN}.ics`)).toBe(TOKEN);
    expect(parseFeedFile(TOKEN)).toBe(TOKEN);
  });
  it('形の違うものは受け付けない', () => {
    expect(parseFeedFile('settings')).toBeNull();
    expect(parseFeedFile('abc.ics')).toBeNull();
    expect(parseFeedFile(`${'a'.repeat(42)}!.ics`)).toBeNull();
  });
});

describe('feedEventStamps', () => {
  it('日本時間のまま書く', () => {
    expect(feedEventStamps({ event_date: '2026-12-05', start_time: '18:30:00', end_time: '20:00:00' }))
      .toEqual({ start: '20261205T183000', end: '20261205T200000' });
  });
  it('終了が前なら翌日、同じなら1時間後', () => {
    expect(feedEventStamps({ event_date: '2026-12-31', start_time: '23:00', end_time: '01:00' })?.end).toBe('20270101T010000');
    expect(feedEventStamps({ event_date: '2026-12-05', start_time: '10:00', end_time: '10:00' })?.end).toBe('20261205T110000');
    // 終了日がある複数日の予定は、終了日の終了時刻まで
    expect(feedEventStamps({ event_date: '2026-12-05', end_date: '2026-12-07', start_time: '10:00', end_time: '09:00' }))
      .toEqual({ start: '20261205T100000', end: '20261207T090000' });
  });
  it('日付が無ければ null', () => {
    expect(feedEventStamps({ event_date: '', start_time: '10:00', end_time: '11:00' })).toBeNull();
  });
});

describe('isFeedEventVisible', () => {
  const me = new Set(['u1']);
  it('限定公開は参加者と作成者だけ', () => {
    expect(isFeedEventVisible({ participants_only: true, created_by: 'u2' }, 'u1', undefined, false)).toBe(false);
    expect(isFeedEventVisible({ participants_only: true, created_by: 'u2' }, 'u1', me, false)).toBe(true);
    expect(isFeedEventVisible({ participants_only: true, created_by: 'u1' }, 'u1', undefined, false)).toBe(true);
    expect(isFeedEventVisible({ participants_only: false, created_by: 'u2' }, 'u1', undefined, false)).toBe(true);
  });
  it('参加する予定だけのときは、参加か作成した予定だけ', () => {
    expect(isFeedEventVisible({ participants_only: false, created_by: 'u2' }, 'u1', undefined, true)).toBe(false);
    expect(isFeedEventVisible({ participants_only: false, created_by: 'u2' }, 'u1', me, true)).toBe(true);
  });
});

describe('buildFeedIcs', () => {
  const ev = {
    id: 'e1', organization_id: 'o1', title: '定例会', description: '説明', event_date: '2026-12-05',
    start_time: '18:30:00', end_time: '20:00:00', location: '部室', updated_at: '2026-11-20T03:00:00Z',
  };
  it('予定ごとに VEVENT を書き、団体名を頭に付けられる', () => {
    const ics = buildFeedIcs([ev, { ...ev, id: 'e2', event_date: 'x' }], {
      calendarName: 'KENDAI WORKS', orgNameById: new Map([['o1', '写真部']]),
    });
    expect(ics.match(/BEGIN:VEVENT/g)?.length).toBe(1);
    expect(ics).toContain('UID:e1@kendai-works');
    expect(ics).toContain('SUMMARY:[写真部] 定例会');
    expect(ics).toContain('LAST-MODIFIED:20261120T030000Z');
    expect(ics).toContain('DTSTART;TZID=Asia/Tokyo:20261205T183000');
    expect(ics).toContain('X-WR-CALNAME:KENDAI WORKS');
  });
  it('予定が無くてもカレンダーとして読める形にする', () => {
    const ics = buildFeedIcs([], { calendarName: '写真部 (KENDAI WORKS)' });
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });
});

describe('calendarFeedUrls', () => {
  it('本番の /cal/ を指す3種類の URL を作る', async () => {
    const { calendarFeedUrls } = await import('./calendarFeed');
    const u = calendarFeedUrls(TOKEN);
    expect(u.https).toBe(`https://kendai-works.vercel.app/cal/${TOKEN}.ics`);
    expect(u.webcal).toBe(`webcal://kendai-works.vercel.app/cal/${TOKEN}.ics`);
    expect(new URL(u.google).searchParams.get('cid')).toBe(u.webcal);
  });
});
