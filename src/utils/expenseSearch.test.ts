import { describe, it, expect } from 'vitest';
import { matchesExpenseSearch } from './expenseSearch';

const expense = { title: '文化祭 ポスター印刷', budget_item_name: '広報費', created_by_name: '山田太郎', category_name: '印刷代' };

describe('matchesExpenseSearch', () => {
  it('件名・予算項目・申請者・カテゴリのいずれかに一致する', () => {
    expect(matchesExpenseSearch(expense, 'ポスター')).toBe(true);
    expect(matchesExpenseSearch(expense, '広報')).toBe(true);
    expect(matchesExpenseSearch(expense, '山田')).toBe(true);
    expect(matchesExpenseSearch(expense, '印刷代')).toBe(true);
  });
  it('スペース区切りの語はすべて含まれる必要がある(AND)', () => {
    expect(matchesExpenseSearch(expense, 'ポスター 山田')).toBe(true);
    expect(matchesExpenseSearch(expense, 'ポスター 佐藤')).toBe(false);
  });
  it('全角英数・大文字小文字を区別しない', () => {
    expect(matchesExpenseSearch({ title: 'Banner ABC' }, 'ＢＡＮＮＥＲ abc')).toBe(true);
  });
  it('空の検索語は全件一致', () => {
    expect(matchesExpenseSearch(expense, '')).toBe(true);
  });
  it('未設定の項目があっても落ちない', () => {
    expect(matchesExpenseSearch({ title: 'a' }, 'b')).toBe(false);
  });
});
