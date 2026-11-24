// リアクションの絵文字まわりの共通処理（ボード・全体通知で共用）。
// Edge (make-server-04680042/index.ts) の isReactionEmoji / MAX_REACTIONS_PER_USER と必ず揃える。

/** すぐ押せるように常に出しておく絵文字 */
export const QUICK_REACTION_EMOJIS = ['👍', '❤️', '😆', '😮', '🎉', '🙏'];

/** 1人が1つの投稿・通知に付けられる絵文字の種類の上限 */
export const MAX_REACTIONS_PER_USER = 10;

// 「1文字の絵文字」だけを通す。\p{RGI_Emoji} (v フラグ) が使える環境ではそれで判定し、
// 使えない古い環境では「1文字(書記素1つ)で、絵文字の部品だけでできている」ことで判定する。
let rgiEmoji: RegExp | null = null;
try {
  rgiEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
} catch {
  rgiEmoji = null;
}
const emojiParts = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{Emoji_Modifier}|‍|️|⃣)+$/u;
const hasPictograph = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

function graphemeCount(s: string): number {
  const Seg = (Intl as any).Segmenter;
  if (!Seg) return Array.from(s).length > 8 ? 2 : 1;
  let n = 0;
  for (const _ of new Seg('ja', { granularity: 'grapheme' }).segment(s)) n++;
  return n;
}

export function isReactionEmoji(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32) return false;
  if (rgiEmoji) return rgiEmoji.test(value);
  return emojiParts.test(value) && hasPictograph.test(value) && graphemeCount(value) === 1;
}

/** 入力欄の文字から最初の絵文字1つを取り出す（キーボードの絵文字を使うとき） */
export function firstEmojiIn(text: string): string | null {
  const Seg = (Intl as any).Segmenter;
  const parts: string[] = Seg
    ? Array.from(new Seg('ja', { granularity: 'grapheme' }).segment(text.trim()), (x: any) => x.segment as string)
    : Array.from(text.trim());
  for (const p of parts) {
    if (isReactionEmoji(p)) return p;
    // 端末によっては「❤」のように絵文字の印(U+FE0F)が付かずに入るので、付けて試す
    if (isReactionEmoji(p + '\ufe0f')) return p + '\ufe0f';
  }
  return null;
}

// 最近使った絵文字（この端末だけに覚える）
const RECENT_KEY = 'kw-recent-reaction-emojis';
const RECENT_MAX = 16;

export function getRecentEmojis(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter(isReactionEmoji).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function rememberEmoji(emoji: string) {
  try {
    const next = [emoji, ...getRecentEmojis().filter(e => e !== emoji)].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* 保存できなくても動作には影響しない */
  }
}

/**
 * 表示する絵文字の並び: よく使う6つ(件数があるか自分が押したもの、または always 指定時は全部)
 * → それ以外を件数の多い順（同数なら前回の並びを保つ）。
 */
export function orderReactionEmojis(
  counts: Record<string, number>,
  mine: Set<string>,
  opts: { alwaysQuick?: boolean; prevOrder?: string[] } = {},
): string[] {
  const used = (e: string) => (counts[e] || 0) > 0 || mine.has(e);
  const quick = QUICK_REACTION_EMOJIS.filter(e => opts.alwaysQuick || used(e));
  const prev = opts.prevOrder || [];
  const others = Array.from(new Set([...Object.keys(counts), ...mine]))
    .filter(e => !QUICK_REACTION_EMOJIS.includes(e) && used(e) && isReactionEmoji(e));
  others.sort((a, b) => {
    const pa = prev.indexOf(a), pb = prev.indexOf(b);
    if (pa >= 0 && pb >= 0) return pa - pb; // 一度並べたものは動かさない(押すたびに位置が変わらない)
    if (pa >= 0) return -1;
    if (pb >= 0) return 1;
    return (counts[b] || 0) - (counts[a] || 0);
  });
  return [...quick, ...others];
}
