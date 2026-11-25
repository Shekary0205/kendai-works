import { describe, expect, it } from 'vitest';
import { coversDate, eventTimeText, isMultiDay, lastDayOf, layoutWeek, parseEndDate, visibleRuns } from './eventSpan';

const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);

describe('終了日', () => {
  it('開始日より後の日だけを終了日として扱う', () => {
    expect(parseEndDate('2026-11-26', d(2026, 11, 24))?.getDate()).toBe(26);
    expect(parseEndDate('2026-11-24', d(2026, 11, 24))).toBeUndefined();
    expect(parseEndDate('2026-11-20', d(2026, 11, 24))).toBeUndefined();
    expect(parseEndDate(null, d(2026, 11, 24))).toBeUndefined();
  });
  it('期間の毎日にかかる', () => {
    const ev = { date: d(2026, 11, 30), endDate: d(2026, 12, 2) };
    expect(isMultiDay(ev)).toBe(true);
    expect(lastDayOf(ev).getDate()).toBe(2);
    expect(coversDate(ev, d(2026, 12, 1))).toBe(true);
    expect(coversDate(ev, d(2026, 12, 3))).toBe(false);
    expect(coversDate({ date: d(2026, 12, 1) }, d(2026, 12, 1))).toBe(true);
  });
  it('一覧の時間の文字', () => {
    expect(eventTimeText({ date: d(2026, 11, 24), startTime: '10:00', endTime: '12:00' })).toBe('10:00〜12:00');
    expect(eventTimeText({ date: d(2026, 11, 24), endDate: d(2026, 11, 26), startTime: '10:00', endTime: '17:00' }))
      .toBe('11/24(火) 10:00〜11/26(木) 17:00');
  });
});

describe('月の表の段', () => {
  const week = d(2026, 11, 22); // 日曜
  it('複数日の予定を上の段に置き、単日の予定は空いた段に詰める', () => {
    const placed = layoutWeek(week, [
      { key: 's1', start: d(2026, 11, 24), end: d(2026, 11, 24), data: 1 },
      { key: 'm1', start: d(2026, 11, 23), end: d(2026, 11, 25), data: 2 },
      { key: 's2', start: d(2026, 11, 26), end: d(2026, 11, 26), data: 3 },
    ]);
    const by = Object.fromEntries(placed.map(p => [p.key, p]));
    expect(by.m1).toMatchObject({ lane: 0, col0: 1, col1: 3, multi: true, fromPrev: false, toNext: false });
    expect(by.s1.lane).toBe(1);
    expect(by.s2.lane).toBe(0);
  });
  it('週をまたぐ予定は端で切り、続きの印を付ける', () => {
    const placed = layoutWeek(week, [{ key: 'm', start: d(2026, 11, 20), end: d(2026, 12, 1), data: 0 }]);
    expect(placed[0]).toMatchObject({ col0: 0, col1: 6, fromPrev: true, toNext: true });
  });
  it('重なる複数日の予定は別の段', () => {
    const placed = layoutWeek(week, [
      { key: 'a', start: d(2026, 11, 22), end: d(2026, 11, 24), data: 0 },
      { key: 'b', start: d(2026, 11, 24), end: d(2026, 11, 27), data: 0 },
      { key: 'c', start: d(2026, 11, 25), end: d(2026, 11, 26), data: 0 },
    ]);
    expect(placed.map(p => [p.key, p.lane])).toEqual([['a', 0], ['b', 1], ['c', 0]]);
  });
  it('見せられない段の日で帯を切る', () => {
    expect(visibleRuns({ lane: 1, col0: 0, col1: 4 }, c => (c === 2 ? 1 : 2))).toEqual([[0, 1], [3, 4]]);
    expect(visibleRuns({ lane: 0, col0: 2, col1: 5 }, () => 2)).toEqual([[2, 5]]);
  });
});
