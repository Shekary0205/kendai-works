import { describe, it, expect } from 'vitest';
import { memberMatchesQuery, normalizeForSearch, studentIdFromEmail } from './memberSearch';

describe('memberSearch', () => {
  const taro = { id: 'u1', name: '山田 太郎' };

  it('空の検索語は全員に合う', () => {
    expect(memberMatchesQuery(taro, '')).toBe(true);
    expect(memberMatchesQuery(taro, '   ')).toBe(true);
  });

  it('姓と名の間の空白(半角・全角・無し)を問わない', () => {
    expect(memberMatchesQuery(taro, '山田太郎')).toBe(true);
    expect(memberMatchesQuery(taro, '山田　太郎')).toBe(true);
    expect(memberMatchesQuery({ id: 'u2', name: '山田太郎' }, '山田 太郎')).toBe(true);
    expect(memberMatchesQuery(taro, '太郎')).toBe(true);
    expect(memberMatchesQuery(taro, '花子')).toBe(false);
  });

  it('ひらがなとカタカナ、全角と半角、大文字と小文字を同じに扱う', () => {
    expect(memberMatchesQuery({ id: 'u3', name: 'タナカ ハナコ' }, 'たなか')).toBe(true);
    expect(memberMatchesQuery({ id: 'u3', name: 'ｽｽﾞｷ' }, 'すずき')).toBe(true);
    expect(memberMatchesQuery({ id: 'u4', name: 'John Smith' }, 'ｊｏｈｎ')).toBe(true);
    expect(normalizeForSearch('Ａｂ　ぁ')).toBe('abァ');
  });

  it('学籍番号でも見つかる', () => {
    expect(studentIdFromEmail('1234567@example.ac.jp')).toBe('1234567');
    expect(memberMatchesQuery({ ...taro, email: '1234567@example.ac.jp' }, '12345')).toBe(true);
    expect(memberMatchesQuery(taro, '1234', new Map([['u1', '1234567']]))).toBe(true);
    expect(memberMatchesQuery(taro, '9999', new Map([['u1', '1234567']]))).toBe(false);
    // メールのドメインには合わせない
    expect(memberMatchesQuery({ ...taro, email: '1234567@example.ac.jp' }, 'example')).toBe(false);
  });
});
