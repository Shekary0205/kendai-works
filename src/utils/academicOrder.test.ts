import { describe, it, expect } from 'vitest';
import { academicRank, compareAcademic } from './academicOrder';

describe('academicRank', () => {
  it('一覧にある学科は並び順どおりのランクになる', () => {
    expect(academicRank('医療情報学科')).toBe(0);
    expect(academicRank('心理学科')).toBe(8);
  });
  it('一覧外は900、未設定は1000(最後)', () => {
    expect(academicRank('未知の学科')).toBe(900);
    expect(academicRank('')).toBe(1000);
    expect(academicRank(undefined)).toBe(1000);
  });
  it('前後の空白は無視する', () => {
    expect(academicRank(' 薬学科 ')).toBe(academicRank('薬学科'));
  });
});

describe('compareAcademic', () => {
  it('学科順に並ぶ', () => {
    const sorted = ['心理学科', '未設定?', '', '医療情報学科'].sort(compareAcademic);
    expect(sorted).toEqual(['医療情報学科', '心理学科', '未設定?', '']);
  });
});
