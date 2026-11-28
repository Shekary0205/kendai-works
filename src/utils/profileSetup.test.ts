import { describe, expect, it } from 'vitest';
import { compareMemberName, normalizeNameKana, pendingGradePromotion, profileSetupMissing } from './profileSetup';
import { computeGradePromotion, currentAcademicYearJst } from '../../supabase/functions/make-server-04680042/grade.ts';
import { memberMatchesQuery } from './memberSearch';

describe('ふりがな', () => {
  it('ひらがな・カタカナを受け付け、空白と半角カナをそろえる', () => {
    expect(normalizeNameKana('  やまだ　 たろう ')).toBe('やまだ たろう');
    expect(normalizeNameKana('ﾔﾏﾀﾞ ﾀﾛｳ')).toBe('ヤマダ タロウ');
    expect(normalizeNameKana('すみす・じょーん')).toBe('すみす・じょーん');
    expect(normalizeNameKana('')).toBe('');
  });
  it('漢字や英字は受け付けない', () => {
    expect(normalizeNameKana('山田')).toBeNull();
    expect(normalizeNameKana('yamada')).toBeNull();
    expect(normalizeNameKana('あ'.repeat(41))).toBeNull();
  });
  it('ふりがなの順に並び、未入力の人は後ろ', () => {
    const list = [
      { name: '渡辺', nameKana: '' },
      { name: '山田', nameKana: 'やまだ' },
      { name: '阿部', nameKana: 'アベ' },
    ].sort(compareMemberName);
    expect(list.map(m => m.name)).toEqual(['阿部', '山田', '渡辺']);
  });
  it('ふりがなで検索できる', () => {
    expect(memberMatchesQuery({ id: 'u1', name: '山田太郎', nameKana: 'やまだ たろう' }, 'ヤマダ')).toBe(true);
    const lookup: any = new Map();
    lookup.kana = new Map([['u1', 'やまだたろう']]);
    expect(memberMatchesQuery({ id: 'u1', name: '山田太郎' }, 'たろう', lookup)).toBe(true);
    expect(memberMatchesQuery({ id: 'u1', name: '山田太郎' }, 'たろう')).toBe(false);
  });
  it('プロフィールの登録: ふりがな・学科・学年・LINE連携のうち済んでいないもの', () => {
    const full = { nameKana: 'やまだ', faculty: '薬学部', department: '薬学科', grade: '2' };
    expect(profileSetupMissing(full, { configured: true, linked: true })).toEqual([]);
    expect(profileSetupMissing({ ...full, nameKana: '' }).map(i => i.key)).toEqual(['nameKana']);
    expect(profileSetupMissing({ nameKana: '', faculty: '', department: '', grade: '' }, { configured: true, linked: false }).map(i => i.label))
      .toEqual(['ふりがな', '学部・学科', '学年', 'LINE連携']);
    expect(profileSetupMissing({ ...full, department: '' })[0].label).toBe('学科');
    // サーバーが古い (nameKana が無い)・LINEが使えない・取れないときは数えない
    expect(profileSetupMissing({ faculty: '薬学部', department: '薬学科', grade: '2' } as any)).toEqual([]);
    expect(profileSetupMissing(full, { configured: false, linked: false })).toEqual([]);
    expect(profileSetupMissing(full, null)).toEqual([]);
    expect(profileSetupMissing(null)).toEqual([]);
    expect(profileSetupMissing({ ...full, nameKana: '' }, { configured: true, linked: false }).map(i => i.page)).toEqual(['profile', 'line']);
  });
});

describe('学年の自動繰り上げ', () => {
  const jst = (s: string) => new Date(s + '+09:00').getTime();
  it('年度は日本時間の4月1日に変わる', () => {
    expect(currentAcademicYearJst(jst('2027-03-31T23:59:59'))).toBe(2026);
    expect(currentAcademicYearJst(jst('2027-04-01T00:00:00'))).toBe(2027);
  });
  it('年度が変わったら学年を上げる。上限は4年 (薬学部は6年)', () => {
    expect(computeGradePromotion({ grade: '2' }, 2026)).toBeNull(); // 今まで入力した人は2026年度の学年
    expect(computeGradePromotion({ grade: '2' }, 2027)).toEqual({ grade: '3', gradeYear: 2027, from: 2, to: 3 });
    expect(computeGradePromotion({ grade: '3', gradeYear: 2027 }, 2029)?.to).toBe(4);
    expect(computeGradePromotion({ grade: '4', gradeYear: 2026 }, 2027)).toEqual({ grade: '4', gradeYear: 2027, from: 4, to: 4 });
    expect(computeGradePromotion({ grade: '4', faculty: '薬学部', gradeYear: 2026 }, 2027)?.to).toBe(5);
    expect(computeGradePromotion({ grade: '', gradeYear: 2026 }, 2027)).toBeNull();
    expect(computeGradePromotion({ grade: '1', gradeYear: 2027 }, 2027)).toBeNull();
  });
  it('お知らせはまだ見ていないときだけ', () => {
    expect(pendingGradePromotion({ gradePromotion: { year: 2027, from: '2', to: '3' } })).toEqual({ year: 2027, from: '2', to: '3' });
    expect(pendingGradePromotion({ gradePromotion: null })).toBeNull();
    expect(pendingGradePromotion({})).toBeNull();
  });
});
