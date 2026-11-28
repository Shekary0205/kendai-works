import { describe, it, expect } from 'vitest';
import { formatExpenseNumber, parseExpenseNumberInput, searchWordAsExpenseNumber } from './expenseNumber';

describe('expenseNumber', () => {
  it('表示は No.番号、番号が無ければ null', () => {
    expect(formatExpenseNumber(12)).toBe('No.12');
    expect(formatExpenseNumber(null)).toBeNull();
    expect(formatExpenseNumber(undefined)).toBeNull();
  });
  it('入力は 1〜99999 の整数（全角も可）', () => {
    expect(parseExpenseNumberInput(' １２ ')).toBe(12);
    expect(parseExpenseNumberInput('99999')).toBe(99999);
    expect(parseExpenseNumberInput('0')).toBeNull();
    expect(parseExpenseNumberInput('100000')).toBeNull();
    expect(parseExpenseNumberInput('1.5')).toBeNull();
    expect(parseExpenseNumberInput('')).toBeNull();
    expect(parseExpenseNumberInput('-3')).toBeNull();
  });
  it('検索語の番号', () => {
    expect(searchWordAsExpenseNumber('no.7')).toBe(7);
    expect(searchWordAsExpenseNumber('#7')).toBe(7);
    expect(searchWordAsExpenseNumber('７')).toBe(7);
    expect(searchWordAsExpenseNumber('印刷')).toBeNull();
  });
});
