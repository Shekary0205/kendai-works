import { describe, it, expect } from 'vitest';
import { isDockOverlapping } from './stickyDock';

// node 環境なので、要素は「前の兄弟」と「位置」だけを持つ最小の偽物で表す
type R = { top: number; bottom: number; width: number; height: number };
const el = (r: R, prev: unknown = null) => ({ getBoundingClientRect: () => r, previousElementSibling: prev });
const box = (top: number, bottom: number): R => ({ top, bottom, width: 300, height: bottom - top });

describe('isDockOverlapping', () => {
  it('一覧が短く、置き場が中身のすぐ後ろにあるときは重なっていない', () => {
    const main = el(box(0, 400));
    expect(isDockOverlapping(el(box(400, 480), main) as unknown as Element)).toBe(false);
  });
  it('画面の下に留まり、後ろを一覧が流れているときは重なっている', () => {
    const main = el(box(0, 1600));
    expect(isDockOverlapping(el(box(760, 844), main) as unknown as Element)).toBe(true);
  });
  it('大きさのない要素 (隠した入力欄など) は数えず、その前の中身で判定する', () => {
    const main = el(box(0, 1600));
    const hidden = el({ top: 2000, bottom: 2000, width: 0, height: 0 }, main);
    expect(isDockOverlapping(el(box(760, 844), hidden) as unknown as Element)).toBe(true);
  });
  it('前に何もなければ重なっていない', () => {
    expect(isDockOverlapping(el(box(760, 844)) as unknown as Element)).toBe(false);
  });
});
