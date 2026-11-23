import { describe, it, expect } from 'vitest';
import {
  buildFiscalIntroPatch, buildFiscalYearPatch, decideYearNotice, followedYear,
  getFiscalYearSeen, isFiscalIntroSeen, localNoticeKey,
} from './accountNotice';

describe('user_metadata の読み取り', () => {
  it('案内の既読は true のときだけ既読', () => {
    expect(isFiscalIntroSeen(null)).toBe(false);
    expect(isFiscalIntroSeen({})).toBe(false);
    expect(isFiscalIntroSeen({ kw_notice_fiscal_intro_seen: 'yes' })).toBe(false);
    expect(isFiscalIntroSeen({ kw_notice_fiscal_intro_seen: true })).toBe(true);
  });

  it('団体ごとの見た年度を読む。壊れた値は無いものとして扱う', () => {
    const meta = { kw_notice_fiscal_year_seen: { o1: 2026, o2: 'x' } };
    expect(getFiscalYearSeen(meta, 'o1')).toBe(2026);
    expect(getFiscalYearSeen(meta, 'o2')).toBeNull();
    expect(getFiscalYearSeen(meta, 'o3')).toBeNull();
    expect(getFiscalYearSeen({ kw_notice_fiscal_year_seen: [1] }, 'o1')).toBeNull();
    expect(getFiscalYearSeen(undefined, 'o1')).toBeNull();
  });
});

describe('書き込む差分', () => {
  it('案内の差分はほかのキーを含まない', () => {
    expect(buildFiscalIntroPatch()).toEqual({ kw_notice_fiscal_intro_seen: true });
  });

  it('ほかの団体の記録を残して足す', () => {
    const meta = { name: 'a', kw_notice_fiscal_year_seen: { o1: 2026 } };
    expect(buildFiscalYearPatch(meta, 'o2', 2026)).toEqual({ kw_notice_fiscal_year_seen: { o1: 2026, o2: 2026 } });
    expect(buildFiscalYearPatch(meta, 'o1', 2027)).toEqual({ kw_notice_fiscal_year_seen: { o1: 2027 } });
  });

  it('記録を古い年度に戻さない', () => {
    const meta = { kw_notice_fiscal_year_seen: { o1: 2027 } };
    expect(buildFiscalYearPatch(meta, 'o1', 2026)).toEqual({ kw_notice_fiscal_year_seen: { o1: 2027 } });
  });
});

describe('年度のお知らせの出し方', () => {
  const base = { available: true, currentYear: 2027, introSeen: true };
  it('年度が分かるまで待つ', () => {
    expect(decideYearNotice({ ...base, available: false, seen: null })).toBe('wait');
    expect(decideYearNotice({ ...base, currentYear: null, seen: null })).toBe('wait');
  });
  it('記録が無ければ記録するだけ', () => {
    expect(decideYearNotice({ ...base, seen: null })).toBe('record');
  });
  it('今の年度が新しければお知らせ、同じなら何もしない', () => {
    expect(decideYearNotice({ ...base, seen: 2026 })).toBe('notice');
    expect(decideYearNotice({ ...base, seen: 2027 })).toBe('none');
    expect(decideYearNotice({ ...base, seen: 2028 })).toBe('none');
  });
  it('案内を先に出すときは、年度は記録するだけ', () => {
    expect(decideYearNotice({ ...base, introSeen: false, seen: 2026 })).toBe('record');
  });
});

describe('年度が上がったときの見る年度', () => {
  it('古い今年度を見ていたら新しい今年度に合わせる', () => {
    expect(followedYear(2026, 2027, 2026)).toBe(2027);
  });
  it('過去の年度を選んでいるときや、上がっていないときはそのまま', () => {
    expect(followedYear(2026, 2027, 2025)).toBeNull();
    expect(followedYear(2026, 2026, 2026)).toBeNull();
    expect(followedYear(null, 2027, 2027)).toBeNull();
  });
});

describe('控えのキー', () => {
  it('アカウントごとに分かれる', () => {
    expect(localNoticeKey('u1', 'fiscal_intro')).not.toBe(localNoticeKey('u2', 'fiscal_intro'));
  });
});
