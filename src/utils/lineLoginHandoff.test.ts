import { describe, expect, it } from 'vitest';
import { buildLineState, handoffFromState, inviteFromState, nonceFromState } from './lineLogin';

describe('LINEログインの引き継ぎ (state)', () => {
  const r = '0123456789abcdef';
  const n = 'a'.repeat(48);
  const h = { id: 'b'.repeat(32), num: '37' };
  const inv = '12345678-1234-1234-1234-123456789abc';
  it('引き継ぎを入れても nonce と招待を読める', () => {
    const s = buildLineState(r, n, inv, h);
    expect(nonceFromState(s)).toBe(n);
    expect(inviteFromState(s)).toBe(inv);
    expect(handoffFromState(s)).toEqual({ id: h.id, num: '37' });
  });
  it('招待なし・引き継ぎなし', () => {
    expect(handoffFromState(buildLineState(r, n, null, h))).toEqual({ id: h.id, num: '37' });
    expect(handoffFromState(buildLineState(r, n, null))).toBeNull();
    expect(nonceFromState(buildLineState(r, n, null))).toBe(n);
  });
  it('形が違えば読まない', () => {
    expect(handoffFromState(`${r}.${n}.p${'b'.repeat(31)}37`)).toBeNull();
    expect(handoffFromState(`${r}.${n}.p${'b'.repeat(32)}07`)).toBeNull();
  });
});
