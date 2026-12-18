import { describe, it, expect } from 'vitest';
import { pickEveryoneEventIds } from '../../supabase/functions/make-server-04680042/everyone_events';

const today = '2026-12-18';
const parts = (eventId: string, users: string[]) => users.map((u) => ({ event_id: eventId, user_id: u }));

describe('pickEveryoneEventIds', () => {
  it('既存メンバー全員が参加者の予定にだけ加える', () => {
    const events = [
      { id: 'all', event_date: '2026-12-20' },
      { id: 'some', event_date: '2026-12-20' },
    ];
    const p = [...parts('all', ['a', 'b', 'c']), ...parts('some', ['a', 'b'])];
    expect(pickEveryoneEventIds(events, p, ['a', 'b', 'c', 'new'], 'new', today)).toEqual(['all']);
  });

  it('過去の予定には加えないが、今日の予定と今日まで続く複数日の予定には加える', () => {
    const events = [
      { id: 'past', event_date: '2026-12-17' },
      { id: 'today', event_date: '2026-12-18' },
      { id: 'span', event_date: '2026-12-16', end_date: '2026-12-19' },
    ];
    const p = [...parts('past', ['a']), ...parts('today', ['a']), ...parts('span', ['a'])];
    expect(pickEveryoneEventIds(events, p, ['a', 'new'], 'new', today)).toEqual(['today', 'span']);
  });

  it('すでに参加者なら加えない', () => {
    const events = [{ id: 'e', event_date: '2026-12-20' }];
    expect(pickEveryoneEventIds(events, parts('e', ['a', 'new']), ['a', 'new'], 'new', today)).toEqual([]);
  });

  it('参加者がいない予定や、ほかのメンバーがいない団体では何もしない', () => {
    const events = [{ id: 'e', event_date: '2026-12-20' }];
    expect(pickEveryoneEventIds(events, [], ['a', 'new'], 'new', today)).toEqual([]);
    expect(pickEveryoneEventIds(events, parts('e', ['x']), ['new'], 'new', today)).toEqual([]);
  });

  it('参加者に団体外の人 (退会した人など) が残っていても、全員がそろっていれば加える', () => {
    const events = [{ id: 'e', event_date: '2026-12-20' }];
    expect(pickEveryoneEventIds(events, parts('e', ['a', 'b', 'left']), ['a', 'b', 'new'], 'new', today)).toEqual(['e']);
  });
});
