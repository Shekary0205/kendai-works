import { describe, it, expect } from 'vitest';
import { appLinkTarget } from './appLinks';

const CUR = 'https://kendai-works.vercel.app/';

describe('appLinkTarget', () => {
  it('このサイトの招待リンクなら移り先にする', () => {
    const url = 'https://kendai-works.vercel.app/join/abc12345?openExternalBrowser=1';
    expect(appLinkTarget(url, CUR)).toBe(url);
  });
  it('ほかのサイト・http・アプリの独自の URL は無視する', () => {
    expect(appLinkTarget('https://example.com/join/abc12345', CUR)).toBeNull();
    expect(appLinkTarget('http://kendai-works.vercel.app/join/abc12345', CUR)).toBeNull();
    expect(appLinkTarget('line3rdp.com.kendaiworks.app://authorize?code=x', CUR)).toBeNull();
  });
  it('トップだけ・今と同じ URL・空なら移らない', () => {
    expect(appLinkTarget('https://kendai-works.vercel.app/', CUR)).toBeNull();
    expect(appLinkTarget(CUR + 'join/x1', CUR + 'join/x1')).toBeNull();
    expect(appLinkTarget(undefined, CUR)).toBeNull();
  });
});
