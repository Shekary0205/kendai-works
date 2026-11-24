/**
 * リアクションの絵文字を選ぶ窓（ボード・全体通知で共用）。
 * 外部の部品は使わず、手で並べた一覧（utils/emojiData）と端末のキーボードの絵文字で選ぶ。
 * スマホは下から、PC(幅1024px以上)は画面の中央に出る（.kw-sheet の共通の見た目）。
 */
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { EMOJI_CATEGORIES } from '../utils/emojiData';
import { QUICK_REACTION_EMOJIS, firstEmojiIn, getRecentEmojis } from '../utils/emoji';

type Props = {
  open: boolean;
  onClose: () => void;
  /** 絵文字を選んだとき（窓はこの部品が閉じる） */
  onPick: (emoji: string) => void;
  /** 自分が付けている絵文字（色付きで示し、もう一度選ぶと外す） */
  selected: Set<string>;
  zIndex?: number;
};

export function EmojiPickerSheet({ open, onClose, onPick, selected, zIndex = 60 }: Props) {
  const modal = useAnimatedModal(open, onClose);
  const [tab, setTab] = useState('frequent');
  const [typed, setTyped] = useState('');
  // 開くたびに最近使ったものを読み直す
  const frequent = useMemo(() => {
    if (!open) return [];
    return Array.from(new Set([...getRecentEmojis(), ...QUICK_REACTION_EMOJIS])).slice(0, 24);
  }, [open]);

  if (!modal.render) return null;

  const pick = (emoji: string) => {
    setTyped('');
    onPick(emoji);
    onClose();
  };
  const typedEmoji = firstEmojiIn(typed);
  const current = tab === 'frequent' ? frequent : (EMOJI_CATEGORIES.find(c => c.key === tab)?.emojis || []);

  const cell = (emoji: string) => {
    const mine = selected.has(emoji);
    return (
      <button
        key={emoji}
        type="button"
        className="kw-emoji-cell kw-reaction"
        aria-label={emoji}
        aria-pressed={mine}
        onClick={() => pick(emoji)}
        style={{
          fontSize: 28, width: 46, height: 46, borderRadius: '50%', lineHeight: 1,
          display: 'grid', placeItems: 'center',
          background: mine ? 'var(--kw-p-soft)' : 'transparent',
          boxShadow: mine ? 'inset 0 0 0 1.5px var(--kw-p)' : 'none',
        }}
      >
        {emoji}
      </button>
    );
  };

  return createPortal(
    <div className={`kw${modal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={modal.requestClose} />
      <div className="kw-sheet" style={{ gap: 14, maxHeight: '85%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <h2>リアクション</h2>
        <div className="kw-chips is-scroll" role="tablist" aria-label="絵文字の種類" style={{ flex: 'none' }}>
          <button type="button" role="tab" aria-selected={tab === 'frequent'} className={`kw-chip${tab === 'frequent' ? ' is-on' : ''}`} onClick={() => setTab('frequent')}>よく使う</button>
          {EMOJI_CATEGORIES.map(c => (
            <button key={c.key} type="button" role="tab" aria-selected={tab === c.key} className={`kw-chip${tab === c.key ? ' is-on' : ''}`} onClick={() => setTab(c.key)}>
              <span style={{ fontSize: 16 }}>{c.icon}</span>{c.label}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          style={{
            display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(46px, 1fr))', justifyItems: 'center',
            alignContent: 'start', gap: 4, padding: 4, height: 'min(260px, 40dvh)', overflowY: 'auto', overscrollBehavior: 'contain', flex: 'none',
          }}
        >
          {current.map(cell)}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: 'none' }}>
          <input
            className="kw-input"
            style={{ flex: 1, minWidth: 0 }}
            value={typed}
            onChange={e => setTyped(e.target.value.slice(0, 40))}
            onKeyDown={e => { if (e.key === 'Enter' && typedEmoji) { e.preventDefault(); pick(typedEmoji); } }}
            placeholder="キーボードで絵文字を入力"
            aria-label="キーボードから絵文字を入力"
            inputMode="text"
          />
          <button type="button" className="kw-btn is-primary" style={{ flex: 'none' }} disabled={!typedEmoji} onClick={() => typedEmoji && pick(typedEmoji)}>
            {typedEmoji ? <><span style={{ fontSize: 18 }}>{typedEmoji}</span>で送る</> : '送る'}
          </button>
        </div>
        {typed.trim() && !typedEmoji && <p className="kw-sub" style={{ margin: 0, fontSize: 13 }}>絵文字を1つ入力してください</p>}
      </div>
    </div>,
    document.body,
  );
}
