import { describe, expect, it } from 'vitest';
import {
  isPastFiscalYear,
  isPastYearOperationAllowed,
  isSameFiscalYearForBudgetMove,
  matchFiscalGuardTarget,
  receiptFiscalYear,
} from '../../supabase/functions/make-server-04680042/fiscal_guard.ts';
import { describeExpenseItems } from './accountingArchive';
import { withExplicitFiscalYear } from '../components/FiscalYear';

const ID = '11111111-2222-3333-4444-555555555555';
const P = '/make-server-04680042';

describe('matchFiscalGuardTarget', () => {
  it('読み取りは対象外', () => {
    expect(matchFiscalGuardTarget('GET', `${P}/accounting/org/budget-items/${ID}`)).toBeNull();
    expect(matchFiscalGuardTarget('OPTIONS', `${P}/accounting/org/incomes/${ID}`)).toBeNull();
  });
  it('予算項目の操作を取り出す', () => {
    expect(matchFiscalGuardTarget('POST', `${P}/accounting/org/budget-items/${ID}/approve`))
      .toEqual({ table: 'budget_items', id: ID, action: 'approve', statusAware: true });
  });
  it('収入報告の削除は action なし', () => {
    expect(matchFiscalGuardTarget('DELETE', `${P}/accounting/org/incomes/${ID}`))
      .toEqual({ table: 'income_reports', id: ID, action: null, statusAware: true });
  });
  it('新規登録 (ID なし) は対象外', () => {
    expect(matchFiscalGuardTarget('POST', `${P}/accounting/org/budget-items`)).toBeNull();
    expect(matchFiscalGuardTarget('POST', `${P}/accounting/org/incomes`)).toBeNull();
  });
  it('領収書の取り消しと支出伺いは対象外', () => {
    expect(matchFiscalGuardTarget('POST', `${P}/accounting/org/receipts/${ID}/void`)).toBeNull();
    expect(matchFiscalGuardTarget('PUT', `${P}/accounting/org/expenses/${ID}`)).toBeNull();
  });
  it('案件・議事録・予定・ボードはこれまでどおり', () => {
    expect(matchFiscalGuardTarget('PUT', `${P}/projects/org/${ID}/tasks/x`)?.table).toBe('projects');
    expect(matchFiscalGuardTarget('DELETE', `${P}/meeting-minutes/org/${ID}`)?.table).toBe('meeting_minutes');
    expect(matchFiscalGuardTarget('POST', `${P}/events/org/${ID}/attendance`)?.table).toBe('events');
    expect(matchFiscalGuardTarget('POST', `${P}/board/org/${ID}/pin`)?.statusAware).toBe(false);
  });
});

describe('isPastYearOperationAllowed', () => {
  const b = (action: string | null, status: string, method = 'POST') => isPastYearOperationAllowed('budget_items', method, action, status);
  const i = (action: string | null, status: string, method = 'POST') => isPastYearOperationAllowed('income_reports', method, action, status);

  it('予算項目: 承認待ちの承認・却下はできる', () => {
    expect(b('approve', 'pending')).toBe(true);
    expect(b('reject', 'pending')).toBe(true);
    expect(b('approve', 'approved')).toBe(false);
  });
  it('予算項目: 削除申請は却下済みだけ', () => {
    expect(b('request-delete', 'rejected')).toBe(true);
    expect(b('request-delete', 'approved')).toBe(false);
    expect(b('request-delete', 'pending')).toBe(false);
  });
  it('予算項目: 削除申請中の削除承認・却下はできる', () => {
    expect(b('approve-delete', 'delete_requested')).toBe(true);
    expect(b('reject-delete', 'delete_requested')).toBe(true);
    expect(b('approve-delete', 'approved')).toBe(false);
  });
  it('予算項目: 内容の変更・削除・知らない操作はできない', () => {
    expect(b(null, 'pending', 'PUT')).toBe(false);
    expect(b(null, 'rejected', 'DELETE')).toBe(false);
    expect(b('something', 'pending')).toBe(false);
  });
  it('収入報告: 入金確認・取り消し・領収書の発行', () => {
    expect(i('confirm', 'pending')).toBe(true);
    expect(i('confirm', 'confirmed')).toBe(false);
    expect(i('unconfirm', 'confirmed')).toBe(true);
    expect(i('unconfirm', 'pending')).toBe(false);
    expect(i('receipts', 'confirmed')).toBe(true);
    expect(i('receipts', 'pending')).toBe(false);
  });
  it('収入報告: 編集はできず、削除は入金確認待ちだけ', () => {
    expect(i(null, 'pending', 'PUT')).toBe(false);
    expect(i(null, 'confirmed', 'PUT')).toBe(false);
    expect(i(null, 'pending', 'DELETE')).toBe(true);
    expect(i(null, 'confirmed', 'DELETE')).toBe(false);
  });
  it('ほかの表は過去の年度ではすべて不可', () => {
    expect(isPastYearOperationAllowed('projects', 'PUT', null, 'pending')).toBe(false);
    expect(isPastYearOperationAllowed('events', 'POST', 'attendance', null)).toBe(false);
  });
});

describe('isPastFiscalYear', () => {
  it('今の年度より前だけ過去', () => {
    expect(isPastFiscalYear(2025, 2026)).toBe(true);
    expect(isPastFiscalYear(2026, 2026)).toBe(false);
    expect(isPastFiscalYear('2025', 2026)).toBe(true);
  });
  it('年度の無い行は過去扱いにしない', () => {
    expect(isPastFiscalYear(null, 2026)).toBe(false);
    expect(isPastFiscalYear(undefined, 2026)).toBe(false);
  });
});

describe('isSameFiscalYearForBudgetMove', () => {
  it('同じ年度なら付け替えられる', () => {
    expect(isSameFiscalYearForBudgetMove(2025, 2025)).toBe(true);
    expect(isSameFiscalYearForBudgetMove('2025', 2025)).toBe(true);
  });
  it('年度が違えば付け替えられない', () => {
    expect(isSameFiscalYearForBudgetMove(2025, 2026)).toBe(false);
    expect(isSameFiscalYearForBudgetMove(2026, 2025)).toBe(false);
  });
  it('年度が分からなければ従来どおり許す', () => {
    expect(isSameFiscalYearForBudgetMove(null, 2026)).toBe(true);
    expect(isSameFiscalYearForBudgetMove(2025, undefined)).toBe(true);
  });
});

describe('receiptFiscalYear', () => {
  it('収入報告の年度を使う (発行日が暦の上で次の年度でも)', () => {
    expect(receiptFiscalYear(2025, '2026-04-10')).toBe(2025);
    expect(receiptFiscalYear(2026, '2027-03-31')).toBe(2026);
  });
  it('年度の無い古い行は発行日の 4 月始まり', () => {
    expect(receiptFiscalYear(null, '2026-03-31')).toBe(2025);
    expect(receiptFiscalYear(undefined, '2026-04-01')).toBe(2026);
  });
});

describe('describeExpenseItems', () => {
  it('内訳の JSON を 1 セルの文字にする', () => {
    const items = JSON.stringify([{ name: '紙', quantity: 2, amount: 600 }, { name: 'ペン', quantity: 1, amount: 120 }]);
    expect(describeExpenseItems(items)).toBe('紙 ×2 ¥600\nペン ¥120');
  });
  it('旧データの文字はそのまま', () => {
    expect(describeExpenseItems('テープ 300円')).toBe('テープ 300円');
  });
});

describe('withExplicitFiscalYear', () => {
  it('今の年度でも年度を数字で付ける (キャッシュのキーを年度ごとに分ける)', () => {
    expect(withExplicitFiscalYear('https://x/budget-items', { available: true, viewYear: 2026 })).toBe('https://x/budget-items?fiscalYear=2026');
    expect(withExplicitFiscalYear('https://x/expenses?a=1', { available: true, viewYear: 2025 })).toBe('https://x/expenses?a=1&fiscalYear=2025');
  });
  it('年度が分からないときは付けない', () => {
    expect(withExplicitFiscalYear('https://x/incomes', { available: false, viewYear: null })).toBe('https://x/incomes');
    expect(withExplicitFiscalYear('https://x/incomes', null)).toBe('https://x/incomes');
  });
});
