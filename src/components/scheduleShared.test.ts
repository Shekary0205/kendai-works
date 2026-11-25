import { describe, it, expect } from 'vitest';
import { buildCandidate, candidateDate, candidateTimes, bestCandidateIds, formatTimeRange, normalizeTimeText, timeSortKey } from './scheduleShared';

describe('日程調整の候補', () => {
  it('日付と時刻から候補を作り、日付と時刻を読み戻せる', () => {
    const c = buildCandidate('2026-12-05', '18:30', '20:00');
    expect(c.label).toBe('12/5(土)\n18:30〜20:00');
    expect(candidateDate(c)).toBe('2026-12-05');
    expect(candidateTimes(c)).toEqual({ start: '18:30', end: '20:00' });
  });

  it('時刻なしの候補は日付だけの表示になる', () => {
    const c = buildCandidate('2026-12-12');
    expect(c.label).toBe('12/12(土)');
    expect(candidateTimes(c)).toEqual({ start: '', end: '' });
  });

  it('以前の候補(日付・時刻の欄なし)は sortKey と表示から読む', () => {
    const old = { id: 'c1', label: '12/2(水)\n19時〜21時', sortKey: '2026-12-02T19:00 19時〜21時' };
    expect(candidateDate(old)).toBe('2026-12-02');
    expect(candidateTimes(old)).toEqual({ start: '19:00', end: '21:00' });
  });

  it('時間帯の文字の正規化と並び順', () => {
    expect(normalizeTimeText('１９：００-２１：００')).toBe('19:00〜21:00');
    expect(timeSortKey('午後7時〜9時')).toBe('19:00');
    expect(formatTimeRange('10:00', '')).toBe('10:00〜');
  });
});

describe('都合のよい候補', () => {
  const cands = [{ id: 'a', label: 'a' }, { id: 'b', label: 'b' }, { id: 'c', label: 'c' }];
  it('○を2点・△を1点で数え、同点はすべて選ぶ', () => {
    const res = [
      { id: '1', name: 'x', marks: { a: 'maru', b: 'sankaku', c: 'maru' } },
      { id: '2', name: 'y', marks: { a: 'sankaku', b: 'batsu', c: 'sankaku' } },
    ] as const;
    expect([...bestCandidateIds(cands, res as any)].sort()).toEqual(['a', 'c']);
  });
  it('回答がない、または全員×なら何も選ばない', () => {
    expect(bestCandidateIds(cands, []).size).toBe(0);
    expect(bestCandidateIds(cands, [{ id: '1', name: 'x', marks: { a: 'batsu' } }] as any).size).toBe(0);
  });
});
