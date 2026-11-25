import { describe, it, expect } from 'vitest';
import { detectInstallPlatform } from './installPrompt';

const base = { maxTouchPoints: 0, standalone: false, native: false };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

describe('detectInstallPlatform', () => {
  it('Android アプリの中は native(ほかより優先)', () => {
    expect(detectInstallPlatform({ ...base, userAgent: ANDROID, native: true, standalone: true })).toBe('native');
  });
  it('ホーム画面から開いているときは standalone', () => {
    expect(detectInstallPlatform({ ...base, userAgent: IPHONE, standalone: true })).toBe('standalone');
  });
  it('iPhone と、Mac を名乗る iPad は ios', () => {
    expect(detectInstallPlatform({ ...base, userAgent: IPHONE })).toBe('ios');
    expect(detectInstallPlatform({ ...base, userAgent: IPAD_DESKTOP_UA, maxTouchPoints: 5 })).toBe('ios');
  });
  it('タッチの無い Mac は desktop', () => {
    expect(detectInstallPlatform({ ...base, userAgent: IPAD_DESKTOP_UA })).toBe('desktop');
  });
  it('Android と Windows', () => {
    expect(detectInstallPlatform({ ...base, userAgent: ANDROID })).toBe('android');
    expect(detectInstallPlatform({ ...base, userAgent: WIN })).toBe('desktop');
  });
});
