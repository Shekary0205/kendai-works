import { describe, expect, it } from 'vitest';
import { authEmailErrorMessage, isEmailRateLimited } from './authEmailError';

describe('authEmailError', () => {
  it('送信数の上限を見分ける', () => {
    expect(isEmailRateLimited({ status: 429, message: 'email rate limit exceeded', code: 'over_email_send_rate_limit' })).toBe(true);
    expect(isEmailRateLimited({ message: 'Email rate limit exceeded' })).toBe(true);
    expect(isEmailRateLimited({ status: 400, message: 'Invalid email' })).toBe(false);
    expect(isEmailRateLimited(null)).toBe(false);
  });

  it('英語の原文を出さない', () => {
    const msg = authEmailErrorMessage({ status: 429, message: 'email rate limit exceeded' }, 'メールの送信');
    expect(msg).toContain('しばらく');
    expect(msg).not.toContain('rate');
    expect(authEmailErrorMessage({ message: 'boom' }, 'メールの送信')).not.toContain('boom');
  });
});
