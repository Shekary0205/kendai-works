import { beforeEach, describe, expect, it } from 'vitest';

// ブラウザの代わり (location・history・sessionStorage・イベントだけ)
const store = new Map<string, string>();
let href = 'https://kendai-works.vercel.app/';
const fakeWindow = {
  get location() { return new URL(href); },
  history: { replaceState: (_s: unknown, _t: string, url: string) => { href = new URL(url, href).href; } },
  dispatchEvent: () => true,
};
(globalThis as any).window = fakeWindow;
(globalThis as any).sessionStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
import {
  resolveNotificationLink, queueNotificationTap, takeNotificationTapFor, peekNotificationTap,
  parseOpenUrl, consumeNotificationLaunchUrl, clearNotificationTap,
} from './notificationTarget';

describe('通知の行き先', () => {
  it('メンバーの加入は、加入した人のプロフィール', () => {
    expect(resolveNotificationLink({ type: 'new_member', senderId: 'u1', link: '/members' })).toBe('member:u1');
    expect(resolveNotificationLink({ type: 'new_member', link: '/members' })).toBe('members');
  });
  it('支出伺いはその支出伺いの詳細、削除されたものは会計', () => {
    for (const type of ['expense_submitted', 'expense_approved', 'expense_rejected', 'expense_settled', 'expense_settlement_review', 'expense_settlement_rejected', 'expense_delete_requested', 'expense_delete_rejected']) {
      expect(resolveNotificationLink({ type, relatedId: 'e1', link: 'accounting' })).toBe('accounting:e1');
    }
    expect(resolveNotificationLink({ type: 'expense_deleted', link: 'accounting' })).toBe('accounting');
  });
  it('予算・収入・そのほかの種類', () => {
    expect(resolveNotificationLink({ type: 'budget_pending', relatedId: 'b1', link: 'accounting' })).toBe('budget:b1');
    expect(resolveNotificationLink({ type: 'budget_deleted', link: 'accounting' })).toBe('accounting');
    expect(resolveNotificationLink({ type: 'income_confirmed', relatedId: 'i1' })).toBe('income:i1');
    expect(resolveNotificationLink({ type: 'join_request', link: '/members' })).toBe('members');
    expect(resolveNotificationLink({ type: 'join_approved', link: '/' })).toBe('home');
    expect(resolveNotificationLink({ type: 'role_changed', link: '/settings' })).toBe('member:me');
    expect(resolveNotificationLink({ type: 'grade_promoted' })).toBe('settings:profile');
    expect(resolveNotificationLink({ type: 'board_post', relatedId: 'p1', link: 'board:p1' })).toBe('board:p1');
    expect(resolveNotificationLink({ type: 'event_participant', relatedId: 'ev1', link: 'calendar' })).toBe('event:ev1');
    expect(resolveNotificationLink({ type: 'project_assigned', relatedId: 'pr1', link: 'projects' })).toBe('project:pr1');
    expect(resolveNotificationLink({ type: 'task_assigned', relatedId: 't1', link: 'todo' })).toBe('task:t1');
    expect(resolveNotificationLink({ type: 'task_comment', relatedId: 't1', link: 'todo' })).toBe('task:t1');
    expect(resolveNotificationLink({ type: 'manual_added', relatedId: 'm1', link: '/manuals' })).toBe('manual:m1');
    expect(resolveNotificationLink({ type: 'announcement', relatedId: 'a1' })).toBe('announcement:a1');
    expect(resolveNotificationLink({ type: 'survey', relatedId: 's1', link: 'survey:s1' })).toBe('survey:s1');
    expect(resolveNotificationLink({ type: 'schedule_poll', relatedId: 'sp1' })).toBe('schedulePoll:sp1');
    expect(resolveNotificationLink({ type: 'drive_file', link: 'drive:abcdef' })).toBe('drive:abcdef');
    expect(resolveNotificationLink({ type: 'google_login', relatedId: 'r1', link: 'googleAuth:records' })).toBe('googleAuth:records');
  });
  it('種類が分からないときは link をそのまま使う', () => {
    expect(resolveNotificationLink({ link: 'accounting:e9' })).toBe('accounting:e9');
    expect(resolveNotificationLink({ link: '/manuals' })).toBe('manual');
    expect(resolveNotificationLink({})).toBeNull();
  });
});

describe('タップの受け渡し', () => {
  beforeEach(() => { clearNotificationTap(); window.history.replaceState(null, '', '/'); });
  it('団体が違うものは残し、同じ団体の画面が受け取る', () => {
    queueNotificationTap({ type: 'new_member', senderId: 'u1', organizationId: 'orgB' });
    expect(takeNotificationTapFor('orgA')).toBeNull();
    expect(peekNotificationTap()?.senderId).toBe('u1');
    expect(takeNotificationTapFor('orgB')?.senderId).toBe('u1');
    expect(peekNotificationTap()).toBeNull();
  });
  it('/open/ のリンクを読む', () => {
    expect(parseOpenUrl('https://kendai-works.vercel.app/open/?l=accounting%3Ae1&o=org1&openExternalBrowser=1'))
      .toEqual({ link: 'accounting:e1', organizationId: 'org1' });
    expect(parseOpenUrl('https://kendai-works.vercel.app/join/abc')).toBeNull();
  });
  it('開いた URL から預けて、URL を戻す', () => {
    window.history.replaceState(null, '', '/open/?l=members&o=org1&openExternalBrowser=1');
    consumeNotificationLaunchUrl();
    expect(window.location.pathname).toBe('/');
    expect(takeNotificationTapFor('org1')?.link).toBe('members');

    window.history.replaceState(null, '', '/?tab=home&nt=new_member&ns=u2&notificationOrgId=org1');
    consumeNotificationLaunchUrl();
    expect(window.location.search).toBe('?tab=home');
    const tap = takeNotificationTapFor('org1');
    expect(tap && resolveNotificationLink(tap)).toBe('member:u2');
  });
});
