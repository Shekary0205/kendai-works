import { describe, expect, it } from 'vitest';
import { compareMemberName, normalizeNameKana, profileSetupMissing } from './profileSetup';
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
  it('やること: ふりがな未入力のときだけ。サーバーが古い (項目なし) ときは出さない', () => {
    expect(profileSetupMissing({ nameKana: '' }).map(i => i.key)).toEqual(['nameKana']);
    expect(profileSetupMissing({ nameKana: 'やまだ' })).toEqual([]);
    expect(profileSetupMissing({} as any)).toEqual([]);
    expect(profileSetupMissing(null)).toEqual([]);
  });
});
