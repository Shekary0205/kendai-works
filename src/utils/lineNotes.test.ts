import { describe, expect, it } from 'vitest';
import {
  buildNoteAnnounceText, countNoteChoices, isGroupNoteCommand, normalizeNoteFields, validateNoteAnswers,
} from '../../supabase/functions/make-server-04680042/line_notes.ts';
import { buildNoteAnnounceMessage, checkNoteAnswers, checkNoteInput, formatNoteAnswer } from './lineNotes';

const fields = [
  { id: 'd1', type: 'date', label: '日程', required: true },
  { id: 't1', type: 'text', label: 'ひとこと', required: false },
  { id: 'c1', type: 'choice', label: '参加', required: true, options: ['参加', '不参加'], multiple: false },
  { id: 'c2', type: 'choice', label: '持ち物', required: false, options: ['A', 'B', 'C'], multiple: true },
] as const;

describe('isGroupNoteCommand', () => {
  it('「ノート」で始まれば反応する', () => {
    expect(isGroupNoteCommand('ノート')).toBe(true);
    expect(isGroupNoteCommand('ノート 一覧')).toBe(true);
    expect(isGroupNoteCommand('ｎｏｔｅ')).toBe(true);
    expect(isGroupNoteCommand('ノートブック')).toBe(false);
    expect(isGroupNoteCommand('イベント')).toBe(false);
  });
});

describe('normalizeNoteFields', () => {
  it('正しい欄は残し、選択の空の項目と重複は捨てる', () => {
    const r = normalizeNoteFields([
      { id: 'a', type: 'choice', label: ' 参加 ', options: ['はい', '', 'はい', 'いいえ'], multiple: 'yes' },
      { id: 'a', type: 'text', label: '重複' },
      { id: 'b', type: 'unknown', label: 'x' },
      { id: 'c', type: 'date', label: '日', required: true },
    ]);
    expect(r.error).toBeUndefined();
    expect(r.fields).toEqual([
      { id: 'a', type: 'choice', label: '参加', required: false, options: ['はい', 'いいえ'], multiple: false },
      { id: 'c', type: 'date', label: '日', required: true },
    ]);
  });
  it('選択の項目が2つ未満・名前が空ならエラー', () => {
    expect(normalizeNoteFields([{ id: 'a', type: 'choice', label: 'x', options: ['1'] }]).error).toMatch('2つ以上');
    expect(normalizeNoteFields([{ id: 'a', type: 'text', label: '  ' }]).error).toMatch('名前');
  });
  it('配列でなければエラー、無ければ空', () => {
    expect(normalizeNoteFields({}).error).toBeTruthy();
    expect(normalizeNoteFields(undefined)).toEqual({ fields: [] });
  });
});

describe('validateNoteAnswers', () => {
  it('入力欄に合わせて整える', () => {
    const r = validateNoteAnswers([...fields] as any, { d1: '2026-12-24', t1: ' よろしく\r\n ', c1: '参加', c2: ['A', 'Z', 'A', 'C'], extra: 'x' });
    expect(r.error).toBeUndefined();
    expect(r.answers).toEqual({ d1: '2026-12-24', t1: 'よろしく', c1: ['参加'], c2: ['A', 'C'] });
  });
  it('必須が空・日付が正しくない・1つだけの選択に2つはエラー', () => {
    expect(validateNoteAnswers([...fields] as any, { c1: ['参加'] }).error).toMatch('日程');
    expect(validateNoteAnswers([...fields] as any, { d1: '2026-02-30', c1: '参加' }).error).toMatch('日付');
    expect(validateNoteAnswers([...fields] as any, { d1: '2026-12-01', c1: ['参加', '不参加'] }).error).toMatch('1つだけ');
  });
});

describe('countNoteChoices', () => {
  it('項目ごとの人数', () => {
    const c = countNoteChoices([...fields] as any, [{ answers: { c1: ['参加'], c2: ['A', 'B'] } }, { answers: { c1: ['参加'] } }, { answers: null }]);
    expect(c).toEqual({ c1: { 参加: 2, 不参加: 0 }, c2: { A: 1, B: 1, C: 0 } });
  });
});

describe('知らせの文面', () => {
  it('160文字に収める (サーバーと画面で同じ)', () => {
    const long = 'あ'.repeat(300);
    const t = buildNoteAnnounceText('山田', long, true);
    expect(t.length).toBeLessThanOrEqual(160);
    expect(t.startsWith('山田さんがノートを投稿しました')).toBe(true);
    const m = buildNoteAnnounceMessage('', long, true, 'https://liff.line.me/x?a=note&n=1');
    expect(m.template.text.length).toBeLessThanOrEqual(160);
    expect(m.template.text).toBe(buildNoteAnnounceText('', long, true));
  });
});

describe('画面側の確かめ', () => {
  it('作成', () => {
    expect(checkNoteInput({ title: ' ', body: '', fields: [], responsesPublic: true })).toMatch('タイトル');
    expect(checkNoteInput({ title: 'a', body: '', fields: [{ id: 'x', type: 'choice', label: 'q', required: false, options: ['a', 'a'] }], responsesPublic: true })).toMatch('2つ以上');
    expect(checkNoteInput({ title: 'a', body: '', fields: [], responsesPublic: true })).toBeNull();
  });
  it('回答', () => {
    expect(checkNoteAnswers([...fields] as any, { c1: ['参加'] })).toMatch('日程');
    expect(checkNoteAnswers([...fields] as any, { d1: '2026-12-01', c1: ['参加'] })).toBeNull();
    expect(formatNoteAnswer(fields[0] as any, '2026-12-24')).toBe('12月24日(木)');
    expect(formatNoteAnswer(fields[3] as any, ['A', 'C'])).toBe('A、C');
  });
});
