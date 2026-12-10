import { describe, it, expect } from 'vitest';
import { buildIcs, eventRange, eventShareText, googleCalendarUrl, icsFileName } from './calendarExport';

const base = {
  id: 'abc-123',
  title: '定例会議, 第3回; 打合せ',
  date: new Date(2026, 11, 5),
  startTime: '18:30',
  endTime: '20:00:00',
  location: '本館 101',
  description: '持ち物\nノートPC',
};

describe('eventRange', () => {
  it('日本時間として UTC に直す', () => {
    const { start, end } = eventRange(base);
    expect(start.toISOString()).toBe('2026-12-05T09:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-05T11:00:00.000Z');
  });
  it('終了が開始より前なら翌日、同じなら1時間後', () => {
    expect(eventRange({ ...base, startTime: '23:00', endTime: '01:00' }).end.toISOString()).toBe('2026-12-05T16:00:00.000Z');
    expect(eventRange({ ...base, startTime: '10:00', endTime: '10:00' }).end.toISOString()).toBe('2026-12-05T02:00:00.000Z');
  });
  it('終了日があれば、その日の終了時刻まで(終了時刻が開始より前・同じでもよい)', () => {
    expect(eventRange({ ...base, endDate: new Date(2026, 11, 7), startTime: '10:00', endTime: '09:00' }).end.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(eventRange({ ...base, endDate: new Date(2026, 11, 7), startTime: '10:00', endTime: '10:00' }).end.toISOString()).toBe('2026-12-07T01:00:00.000Z');
  });
});

describe('buildIcs', () => {
  const ics = buildIcs(base, new Date(Date.UTC(2026, 10, 24, 6, 0, 0)));
  it('必要な項目と日本時間の日時を持つ', () => {
    expect(ics).toContain('UID:abc-123@kendai-works');
    expect(ics).toContain('DTSTART;TZID=Asia/Tokyo:20261205T183000');
    expect(ics).toContain('DTEND;TZID=Asia/Tokyo:20261205T200000');
    expect(ics).toContain('DTSTAMP:20261124T060000Z');
    expect(ics).toContain('SUMMARY:定例会議\\, 第3回\\; 打合せ');
    expect(ics).toContain('DESCRIPTION:持ち物\\nノートPC');
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });
  it('長い行は75バイトで折り返す', () => {
    const long = buildIcs({ ...base, description: 'あ'.repeat(100) });
    const enc = new TextEncoder();
    for (const line of long.split('\r\n')) expect(enc.encode(line).length).toBeLessThanOrEqual(75);
    const unfolded = long.replace(/\r\n /g, '');
    expect(unfolded).toContain('DESCRIPTION:' + 'あ'.repeat(100));
  });
});

describe('googleCalendarUrl', () => {
  it('日時と内容を入れる', () => {
    const u = new URL(googleCalendarUrl(base));
    expect(u.hostname).toBe('calendar.google.com');
    expect(u.searchParams.get('action')).toBe('TEMPLATE');
    expect(u.searchParams.get('dates')).toBe('20261205T183000/20261205T200000');
    expect(u.searchParams.get('ctz')).toBe('Asia/Tokyo');
    expect(u.searchParams.get('location')).toBe('本館 101');
    expect(u.searchParams.get('details')).toBe('持ち物\nノートPC');
  });
});

describe('icsFileName', () => {
  it('日付の英数字にする', () => {
    expect(icsFileName(base)).toBe('kendai-works-20261205.ics');
  });
});

describe('eventShareText', () => {
  it('題名・日時・場所を並べ、説明は入れない', () => {
    const t = eventShareText({ id: 'e1', title: '定例会', date: new Date(2026, 11, 10), startTime: '18:00:00', endTime: '19:30', location: '3号館', description: '内部メモ' });
    expect(t).toBe('定例会\n日時: 2026年12月10日(木) 18:00〜19:30\n場所: 3号館');
  });
  it('複数日の予定は終わりの日も書く', () => {
    const t = eventShareText({ id: 'e2', title: '合宿', date: new Date(2026, 11, 10), endDate: new Date(2026, 11, 12), startTime: '09:00', endTime: '17:00' });
    expect(t).toBe('合宿\n日時: 2026年12月10日(木) 09:00 〜 2026年12月12日(土) 17:00');
  });
});
