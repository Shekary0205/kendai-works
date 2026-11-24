import { describe, it, expect } from 'vitest';
import { isReactionEmoji, firstEmojiIn, orderReactionEmojis } from './emoji';
import { EMOJI_CATEGORIES } from './emojiData';

describe('isReactionEmoji', () => {
  it('絵文字1つだけを通す', () => {
    for (const e of ['👍', '❤️', '👨‍👩‍👧‍👦', '🇯🇵', '1️⃣', '👍🏽', '🏳️‍🌈']) expect(isReactionEmoji(e)).toBe(true);
    for (const e of ['', 'a', '1', 'あ', '👍👍', '<b>', 'x'.repeat(40), null, 3]) expect(isReactionEmoji(e)).toBe(false);
  });
  it('一覧の絵文字はすべて受け付けられ、重複しない', () => {
    const all = EMOJI_CATEGORIES.flatMap(c => c.emojis);
    expect(all.every(isReactionEmoji)).toBe(true);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('firstEmojiIn', () => {
  it('入力から最初の絵文字を取り出す', () => {
    expect(firstEmojiIn(' 😀やあ')).toBe('😀');
    expect(firstEmojiIn('❤')).toBe('❤️');
    expect(firstEmojiIn('abc')).toBeNull();
  });
});

describe('orderReactionEmojis', () => {
  it('よく使う6つ→ほかを件数順、一度並べた位置は保つ', () => {
    const counts = { '🔥': 1, '👍': 2, '🐱': 3 };
    const first = orderReactionEmojis(counts, new Set());
    expect(first).toEqual(['👍', '🐱', '🔥']);
    const later = orderReactionEmojis({ ...counts, '🔥': 5, '🍣': 1 }, new Set(['🍣']), { prevOrder: first });
    expect(later).toEqual(['👍', '🐱', '🔥', '🍣']);
    expect(orderReactionEmojis({}, new Set(), { alwaysQuick: true })).toHaveLength(6);
  });
});
