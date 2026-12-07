import { describe, expect, it } from 'vitest';
import { THEMES, getAvailableThemes, getThemeDefinition, isThemeAvailable } from './theme';

describe('チカチカネオン (ゆるっとIT部限定)', () => {
  const neon = getThemeDefinition('neon');

  it('テーマとして登録されている', () => {
    expect(neon.id).toBe('neon');
    expect(neon.name).toBe('チカチカネオン');
    expect(neon.stylesheets).toEqual(['/fonts/neon-fonts.css']);
  });

  it('ゆるっとIT部の団体に所属していれば選べる', () => {
    expect(isThemeAvailable(neon, ['org-10e5c455'])).toBe(true);
    expect(isThemeAvailable(neon, ['org-001', 'org-10e5c455'])).toBe(true);
  });

  it('所属していなければ選べず、一覧にも出ない', () => {
    expect(isThemeAvailable(neon, ['org-001', 'org-004'])).toBe(false);
    expect(getAvailableThemes(['org-001']).some(t => t.id === 'neon')).toBe(false);
    expect(getAvailableThemes(['org-10e5c455']).some(t => t.id === 'neon')).toBe(true);
  });

  it('プロフィールの外部団体名でも選べる (全角のかっこ・空白は無視)', () => {
    expect(isThemeAvailable(neon, [], ['ゆるっとIT部（サークル）'])).toBe(true);
    expect(isThemeAvailable(neon, [], ['ゆるっと ＩＴ部'])).toBe(true);
    expect(isThemeAvailable(neon, [], ['IT部'])).toBe(false);
  });

  it('ほかの団体限定テーマの条件は変わらない', () => {
    expect(THEMES.filter(t => t.restrictedLabel).map(t => t.id)).toEqual(['kpal', 'touryu', 'gakuyu', 'neon']);
  });
});
