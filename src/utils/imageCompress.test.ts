import { describe, it, expect } from 'vitest';
import { fitWithin, shouldCompress, SKIP_BELOW_BYTES, AVATAR_OPTIONS, RECEIPT_OPTIONS } from './imageCompress';

describe('imageCompress', () => {
  it('長い辺を 1600px に収める', () => {
    expect(fitWithin(4032, 3024)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3024, 4032)).toEqual({ width: 1200, height: 1600 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
  it('GIF・SVG・小さいファイルは縮めない', () => {
    expect(shouldCompress({ type: 'image/gif', size: 5e6 })).toBe(false);
    expect(shouldCompress({ type: 'image/svg+xml', size: 5e6 })).toBe(false);
    expect(shouldCompress({ type: 'image/jpeg', size: SKIP_BELOW_BYTES - 1 })).toBe(false);
    expect(shouldCompress({ type: 'image/jpeg', size: 3e6 })).toBe(true);
    expect(shouldCompress({ type: 'image/png', size: 1e6 })).toBe(true);
  });
  it('プロフィール画像は 512px、領収書は 2000px に収める', () => {
    expect(fitWithin(4032, 3024, AVATAR_OPTIONS.maxEdge)).toEqual({ width: 512, height: 384 });
    expect(fitWithin(3024, 4032, RECEIPT_OPTIONS.maxEdge)).toEqual({ width: 1500, height: 2000 });
  });
  it('プロフィール画像は小さめのファイルでも縮める', () => {
    expect(shouldCompress({ type: 'image/jpeg', size: 200 * 1024 }, AVATAR_OPTIONS.skipBelowBytes)).toBe(true);
    expect(shouldCompress({ type: 'image/jpeg', size: 200 * 1024 })).toBe(false);
  });
});
